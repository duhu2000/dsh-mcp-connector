/**
 * 复审 P1-2 的**入口级**回归测试：公网校验必须约束实际出站连接。
 *
 * 维护者指出的两处缺口：
 *   1. 定义下载：安装 URL 做了 DNS 预检，但攻击者域名解析到内网仍能下载；
 *   2. 安装后自动建连：卡片 `servers[].url` 只做字面量判定，域名解析到内网/回环
 *      会在 `auth.mode === 'none'` 卡片上被自动 connect，插件成为内网探测器。
 *
 * 本机禁止子进程 spawn（EPERM），故使用与 stdio-confirmation-gate.test.mjs 同构的假 Host ctx；
 * DNS 通过 util 的测试钩子注入，测试不依赖真实网络解析。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';
import { setHostResolverForTests } from '../lib/util.js';

/* ───────────────────────── 假 Host ctx ───────────────────────── */

function makeTable() {
  const map = new Map();
  return {
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    async delete(key) { return map.delete(key); },
    entries() { return [...map.entries()][Symbol.iterator](); },
  };
}

function makeLoader() {
  const entries = new Map();
  return {
    entries,
    async create({ id, name, config, disabled }) { entries.set(id, { id, name, options: { config }, disabled }); },
    async update(id, patch) {
      const entry = entries.get(id);
      if (!entry) throw new Error('entry ' + id + ' not found');
      if ('config' in patch) entry.options.config = patch.config;
      if ('disabled' in patch) entry.disabled = patch.disabled;
    },
    async remove(id) { entries.delete(id); },
    resolve(id) {
      const entry = entries.get(id);
      if (!entry) throw new Error('entry ' + id + ' not found');
      return entry;
    },
  };
}

function makeToolsRegistry() {
  const defs = new Map();
  return {
    defs,
    register(def) { defs.set(def.name, def); return () => defs.delete(def.name); },
    schemas() { return [...defs.values()].map(({ name, description = '', parameters = {} }) => ({ name, description, parameters })); },
  };
}

function makePluginContext() {
  const loader = makeLoader();
  const tools = makeToolsRegistry();
  const tables = new Map([
    ['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()],
    ['snapshots', makeTable()], ['governance', makeTable()], ['connection_scopes', makeTable()],
    ['tool_catalog', makeTable()], ['connection_statistics', makeTable()],
  ]);
  const domain = { tables, close: async () => {} };
  const disposers = [];
  const routes = new Map();
  const ctx = {
    loader,
    tools,
    storageDomain: { open: async () => domain },
    workspaceRegistry: {
      list: () => [{ id: 'workspace-1', title: 'Workspace 1', path: process.cwd(), sessionIds: [] }],
      get(id) { return this.list().find((workspace) => String(workspace.id) === String(id)); },
    },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    inject(dependencies, callback) {
      if (!dependencies.includes('webServer')) return;
      if (!dependencies.includes('webRuntime') && !dependencies.includes('webStartup')) return;
      const admittedPeer = { id: 'owner-1', principal: { kind: 'owner' }, signal: { aborted: false } };
      const connection = { admit() { return { peer: admittedPeer }; }, get: () => connection };
      const wctx = {
        effect: ctx.effect,
        webRuntime: {},
        webStartup: {},
        get(name) { return name === 'connection' ? connection : undefined; },
        inject(deps, cb) {
          if (!deps.includes('connection.authentication')) return;
          cb({ effect: ctx.effect, get(name) { return name === 'connection' ? connection : undefined; } });
        },
        webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      };
      callback(wctx);
    },
  };
  async function webCall(method, params = {}) {
    const req = {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `dsh-auth-${'a'.repeat(43)}=v1.session`,
      },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ method, params })); },
    };
    let output;
    await routes.get('/mcp-connector/api')(req, { writeHead() {}, end(body) { output = JSON.parse(body); } });
    return output;
  }
  return { ctx, loader, tools, tables, disposers, webCall };
}

function baseConfig(overrides = {}) {
  return {
    catalogUrl: '', catalogTtlMs: 3600_000, connectors: [], persistSecrets: true,
    entryPrefix: 'mcp', callbackTimeoutMs: 30_000, requestTimeoutMs: 5_000,
    refreshSkewMs: 300_000, openBrowser: false, account: 'default', ...overrides,
  };
}

const execute = (host, name, input = {}) => host.tools.defs.get('mcp_connector_' + name).execute(input, { signal: undefined });

async function withHost(config, fn) {
  const host = makePluginContext();
  try {
    await apply(host.ctx, baseConfig(config));
    return await fn(host);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
}

/** 只接管卡片下载的 fetch；其余请求（例如建连）交给失败，避免真的出网。 */
function mockCardFetch(t, cards) {
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input?.url ?? input);
    const card = cards[url];
    if (!card) throw new Error('unexpected fetch: ' + url);
    const response = new Response(JSON.stringify(card), { status: 200, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url, configurable: true });
    return response;
  });
}

/** DNS 桩：公网域名正常解析，攻击者域名解析到内网/回环。 */
function mockResolver(t) {
  setHostResolverForTests(async (host) => {
    if (host === 'card.example.com' || host === 'public.example.com') return [{ address: '8.8.8.8' }];
    if (host === 'internal.example.com') return [{ address: '10.0.0.1' }];
    if (host === 'loopback.example.com') return [{ address: '127.0.0.1' }];
    throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  });
  t.after(() => setHostResolverForTests(null));
}

const httpCard = (id, url, extra = {}) => ({
  id, name: 'Card ' + id, auth: { mode: 'none' },
  servers: [{ serverKey: 's1', serverName: id + '-s1', transport: 'streamable-http', url }],
  ...extra,
});

/* ───────────────────────── 入口 1：定义下载 ───────────────────────── */

test('P1-2 入口级：安装 URL 域名解析到内网/回环时必须拒绝下载', async (t) => {
  mockResolver(t);
  mockCardFetch(t, {
    'https://internal.example.com/card.json': httpCard('downloaded', 'https://public.example.com/mcp'),
    'https://loopback.example.com/card.json': httpCard('downloaded-loop', 'https://public.example.com/mcp'),
    'https://card.example.com/card.json': httpCard('downloaded-public', 'https://public.example.com/mcp'),
  });
  await withHost({}, async (host) => {
    const internal = await execute(host, 'install_from_url', { url: 'https://internal.example.com/card.json' }).catch(() => null)
      ?? await host.webCall('installFromUrl', { url: 'https://internal.example.com/card.json' });
    assert.equal(internal.ok, false, '解析到内网的安装 URL 不得下载: ' + JSON.stringify(internal));
    const loopback = await host.webCall('installFromUrl', { url: 'https://loopback.example.com/card.json' });
    assert.equal(loopback.ok, false, '解析到回环的安装 URL 不得下载');
    // 公网解析的安装 URL 正常放行：校验不再拦它（真实建连由 mock fetch 决定，可能失败，
    // 但不能是端点策略拒绝）。
    const ok = await host.webCall('installFromUrl', { url: 'https://card.example.com/card.json' });
    assert.notEqual(ok.detail?.kind, 'endpoint-not-public', JSON.stringify(ok));
    assert.doesNotMatch(ok.message ?? '', /未通过公网校验|host could not be resolved/);
  });
});

/* ───────────────────────── 入口 2：安装后自动建连 ───────────────────────── */

test('P1-2 入口级：卡片声明内网域名端点时，安装后的自动建连必须被阻止', async (t) => {
  mockResolver(t);
  mockCardFetch(t, { 'https://card.example.com/internal.json': httpCard('auto-internal', 'https://internal.example.com/mcp') });
  await withHost({}, async (host) => {
    const installed = await host.webCall('installFromUrl', { url: 'https://card.example.com/internal.json' });
    // auth.mode === 'none' 会自动 connect：端点解析到内网时必须返回受阻状态，而不是连接成功。
    assert.equal(installed.ok, false, '自动建连必须被阻止: ' + JSON.stringify(installed));
    assert.equal(installed.detail?.kind, 'endpoint-not-public');
    assert.equal(installed.detail?.connectorId, 'auto-internal');
    assert.equal(host.loader.entries.size, 0, '被阻止的端点不得产生 loader 条目');
  });
});

test('P1-2 入口级：回环端点不得由远端卡片声明（字面量即拒绝）', async (t) => {
  mockResolver(t);
  mockCardFetch(t, { 'https://card.example.com/loopback.json': httpCard('auto-loopback', 'http://127.0.0.1:3000/mcp') });
  await withHost({}, async (host) => {
    const installed = await host.webCall('installFromUrl', { url: 'https://card.example.com/loopback.json' });
    assert.equal(installed.ok, false, '远端卡片指向回环必须整体拒绝');
    assert.match(installed.message, /URL 安装失败/);
    assert.equal(host.loader.entries.size, 0);
  });
});

test('P1-2 入口级：本机 config.connectors 的回环端点仍可加载（不得误伤自建本地 server）', async (t) => {
  mockResolver(t);
  const local = httpCard('local-card', 'http://127.0.0.1:3000/mcp');
  await withHost({ connectors: [local] }, async (host) => {
    const catalog = await execute(host, 'catalog', {});
    assert.equal(catalog.ok, true, catalog.message);
    const ids = (catalog.detail?.items ?? []).map((item) => item.id);
    assert.ok(ids.includes('local-card'), '本机自建的回环卡片必须仍在目录中: ' + JSON.stringify(ids));
  });
});

test('P1-2 入口级：公网端点解析正常时自动建连不被误拦（验证未过度收紧）', async (t) => {
  mockResolver(t);
  mockCardFetch(t, { 'https://card.example.com/public.json': httpCard('auto-public', 'https://public.example.com/mcp') });
  await withHost({}, async (host) => {
    const installed = await host.webCall('installFromUrl', { url: 'https://card.example.com/public.json' });
    // 建连本身会因 mock fetch 失败而报错，但不应是端点策略拒绝。
    assert.notEqual(installed.detail?.kind, 'endpoint-not-public', JSON.stringify(installed));
  });
});
