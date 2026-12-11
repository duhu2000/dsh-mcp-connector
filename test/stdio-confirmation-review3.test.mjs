/**
 * 第三轮复审（review 6184092505）三项 P1 的回归测试。
 *
 * 维护者实测指出的缺陷：
 *   P1-1 首次连接追加普通参数时：
 *        a) 页面确认框漏掉该参数（预览只展示卡片原值）；
 *        b) 点确认后接口返回 stdio-confirmation-stale；
 *        c) 另走 API 显式确认后重试连接，接口成功、Host 也建了条目，
 *           但持久化记录与 Host 启动参数都缺刚确认的追加项。
 *   P1-2 本机显式配置与同 ID 的 Registry 卡片并存、且目录最终选中本机命令时，
 *        连接仍被判为「远端来源，需确认」。
 *   P1-3 a) 卡片下架后已安装页（status）没有「不可验证」状态；
 *        b) URL 卡片本机确认后、首次连接前重启，相同配置仍被要求再次确认。
 *
 * 本机禁止 child_process.spawn（EPERM），沿用 gate 测试的假 Host ctx。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, stdioLaunchFingerprint } from '../lib/index.js';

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

function makePluginContext({ shared } = {}) {
  const loader = makeLoader();
  const tools = makeToolsRegistry();
  const tables = shared?.tables ?? new Map([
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
      const connection = {
        admit() { return { peer: admittedPeer }; },
        get: () => connection,
      };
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
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    headers.cookie = `dsh-auth-${'a'.repeat(43)}=v1.session`;
    const req = {
      method: 'POST',
      headers,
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

function stdioServer(serverKey, { command = 'node', args = ['server.js'], env, cwd, serverName } = {}) {
  return {
    serverKey,
    serverName: serverName ?? 'remote-' + serverKey,
    transport: 'stdio',
    command,
    args: [...args],
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

function stdioCard(id, servers, extra = {}) {
  return { id, name: 'Card ' + id, auth: { mode: 'none' }, servers, ...extra };
}

/** 让 installFromUrl 拿到指定卡片：只接管 globalThis.fetch 的卡片下载。 */
function mockCardFetch(t, cards) {
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input?.url ?? input);
    const card = cards[url];
    if (!card) throw new Error('unexpected fetch: ' + url);
    const response = new Response(JSON.stringify(card), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    Object.defineProperty(response, 'url', { value: url, configurable: true });
    return response;
  });
}

/** 预置远端目录缓存，避免真实网络请求。 */
async function seedRemoteCatalog(host, catalogUrl, connectors) {
  await host.tables.get('catalog').put('remote', {
    key: 'remote', updatedAt: Date.now(), catalogUrl, connectors,
  });
}

/* ───────────────────────── P1-1：所见 / 所确认 / 所执行一致 ───────────────────────── */

test('P1-1a 首次连接追加普通参数时，待确认预览必须展示该参数', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p11', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const r = await execute(host, 'connect', { connectorId: 'p11', localOverrides: { argsAppend: ['--trace-warnings'] } });
    assert.equal(r.ok, false, '未确认时必须被拦下');
    assert.equal(r.detail.kind, 'stdio-confirmation-required');
    const cmd = r.detail.launchCommands[0];
    assert.deepEqual(cmd.args, ['server.js', '--trace-warnings'], '预览必须包含本次追加的参数');
    // 预览回传的覆盖必须能让确认接口复算出同一个指纹。
    const previewFp = cmd.fingerprint;
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p11', serverKey: 's1', acknowledgedFingerprint: previewFp, localOverrides: cmd.localOverrides,
    });
    assert.equal(confirmed.ok, true, '按预览指纹确认必须成功，不能判 stale');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-1b 确认含覆盖的最终配置后，记录与 Host 启动参数都必须含该覆盖', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p11b', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p11b', localOverrides: { argsAppend: ['--trace-warnings'] } });
    assert.equal(blocked.ok, false);
    const cmd = blocked.detail.launchCommands[0];

    // 走 API 显式确认（维护者实测的路径）。
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p11b', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(confirmed.ok, true);

    // 重试连接时不带覆盖参数：必须仍沿用已确认的覆盖。
    const retried = await execute(host, 'connect', { connectorId: 'p11b' });
    assert.equal(retried.ok, true, '确认后重试连接应成功');

    const entry = host.loader.entries.get('mcp-' + retried.detail.key);
    assert.ok(entry, 'Host 应建立条目');
    assert.deepEqual(entry.options.config.args, ['server.js', '--trace-warnings'], 'Host 启动参数必须含已确认的追加项');

    const status = await execute(host, 'status', {});
    assert.equal(status.detail.items.length, 1);
    assert.equal(status.detail.items[0].hasLocalOverrides, true, '持久化记录必须保留已确认的覆盖');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── P1-2：来源随实际选中定义 ───────────────────────── */

test('P1-2a 本机 config 定义胜出时，同 ID 远端卡片不得让它被判为远端', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  // 远端也有同 ID 卡片，但 config.connectors 在 sources 中优先级更高 → 实际采用本机定义。
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('same-id', [stdioServer('s1', { command: 'remote-cmd', args: ['remote.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({
      catalogUrl,
      connectors: [stdioCard('same-id', [stdioServer('s1', { command: 'node', args: ['local.js'] })])],
    }));
    const r = await execute(host, 'connect', { connectorId: 'same-id' });
    assert.equal(r.ok, true, '本机定义胜出时应走本机流程，不设确认墙');
    const entry = host.loader.entries.get('mcp-' + r.detail.key);
    assert.equal(entry.options.config.command, 'node', '实际选中的应是本机命令');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-2b 远端定义胜出时，同 ID 的本机卡片不得替它取得信任', async (t) => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  // 优先级顺序是 [bundled, remote, config, dynamic]：dynamic（URL 安装）排在 config 之后，
  // 因此同 id 时实际采用的是**远端安装的动态定义**，本机 config 卡片不得替它取得信任。
  await seedRemoteCatalog(host, catalogUrl, []);
  try {
    await apply(host.ctx, baseConfig({
      catalogUrl,
      connectors: [stdioCard('same-id2', [stdioServer('s1', { command: 'node', args: ['local.js'] })])],
    }));
    // 通过 URL 安装同 ID 的远端卡片：dynamic 层排在 config 之后 → 实际采用远端定义。
    const cardUrl = 'https://cards.example.com/same-id2.json';
    mockCardFetch(t, { [cardUrl]: stdioCard('same-id2', [stdioServer('s1', { command: 'node', args: ['remote.js'] })]) });
    await execute(host, 'install_from_url', { url: cardUrl });

    const cat = await execute(host, 'catalog', {});
    const chosen = cat.detail.items.find((i) => i.id === 'same-id2');
    assert.deepEqual(chosen.servers[0].args, ['remote.js'], '目录应采用远端安装的动态定义');

    const r = await execute(host, 'connect', { connectorId: 'same-id2' });
    assert.equal(r.ok, false, '远端定义胜出时必须要求确认');
    assert.equal(r.detail.kind, 'stdio-confirmation-required');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── P1-3：状态可读 + 重启复用确认 ───────────────────────── */

test('P1-3a 卡片整张下架后，status 必须给出「不可验证」而不是静默停用', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p13', [stdioServer('s1')])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p13' });
    assert.equal(blocked.ok, false);
    // 被拦下的连接不产生记录，先建立一条「已确认但命令已变」的记录来观察状态：
    // 直接用 configure 之外的方式建立记录不可行，这里改为确认后再改覆盖，
    // 使记录存在且门禁为 pending。
    const cmd = blocked.detail.launchCommands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p13', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true);
    const connected = await execute(host, 'connect', { connectorId: 'p13' });
    assert.equal(connected.ok, true, '确认后应能连接');

    // 连接存在且已确认 → 无门禁状态。
    const okStatus = await execute(host, 'status', {});
    assert.equal(okStatus.detail.items[0].stdioGateState, undefined, '已确认连接不应有门禁状态');

    // 真正的「卡片下架」：远端目录里已没有该卡片，重启后记录仍在但无法复算指纹。
    // 用同一份持久化表新建 Host 模拟重启，并把远端缓存清空。
    await host.tables.get('catalog').put('remote', {
      key: 'remote', updatedAt: Date.now(), catalogUrl, connectors: [],
    });
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const after = await execute(host2, 'status', {});
      assert.equal(after.detail.items.length, 1, '连接记录仍在');
      const rec = after.detail.items.find((i) => i.connectorId === 'p13');
      assert.ok(rec, '记录仍应出现在 status 中');
      assert.equal(rec.stdioGateState, 'unverifiable', '卡片下架后必须标记为不可验证');
      assert.deepEqual(rec.stdioUnverifiableServers, ['s1'], '必须指出哪条 server 不可验证');
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-3b 重启后相同配置可复用已确认的 URL 卡片确认', async (t) => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, []);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    // 走真实 URL 安装路径，与管理员操作一致。
    const cardUrl = 'https://cards.example.com/url-card.json';
    mockCardFetch(t, { [cardUrl]: stdioCard('url-card', [stdioServer('s1', { command: 'node', args: ['server.js'] })]) });
    const installed = await execute(host, 'install_from_url', { url: cardUrl });
    assert.equal(installed.ok, true);
    const cmd = installed.detail.launchCommands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'url-card', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true, '确认应成功');

    // 重启：用同一份持久化表新建 Host。
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const r = await execute(host2, 'connect', { connectorId: 'url-card' });
      assert.equal(r.ok, true, '重启后相同配置应能复用确认直接连接');
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── 实机验证发现的三处缺陷（回归） ───────────────────────── */

test('P1-4a 首连带覆盖时确认框必须标出本次变更（changes）', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p14', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const r = await execute(host, 'connect', {
      connectorId: 'p14',
      localOverrides: { argsAppend: ['--trace-warnings'], env: { BAR: '2' }, cwd: '/tmp/w' },
    });
    assert.equal(r.ok, false);
    const cmd = r.detail.launchCommands[0];
    assert.ok(cmd.changes, '首连带覆盖必须给出 changes');
    assert.deepEqual(cmd.changes.argsAppend, ['--trace-warnings']);
    assert.deepEqual(cmd.changes.env, ['BAR']);
    assert.equal(cmd.changes.cwd, '/tmp/w');
    // 预览本身也必须体现最终配置（参数、env、工作目录）。
    assert.deepEqual(cmd.args, ['server.js', '--trace-warnings']);
    assert.ok(cmd.envKeys.includes('BAR'));
    assert.equal(cmd.cwd, '/tmp/w');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-4b 已安装页「继续确认」必须能取到待确认配置（stdioPendingLaunch ok:true）', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p14b', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p14b' });
    const fp = blocked.detail.launchCommands[0].fingerprint;
    await host.webCall('confirmStdioLaunch', { connectorId: 'p14b', serverKey: 's1', acknowledgedFingerprint: fp });
    const connected = await execute(host, 'connect', { connectorId: 'p14b' });
    assert.equal(connected.ok, true);
    const key = connected.detail.key;

    // 改覆盖 → 旧确认失效，记录仍在
    await host.webCall('applyLocalOverrides', { key, json: JSON.stringify({ argsAppend: ['--evil'] }) });
    // 已安装页据 status 显示 pending
    const st = await execute(host, 'status', {});
    const rec = st.detail.items.find((item) => item.key === key);
    assert.equal(rec.stdioGateState, 'pending');

    // 「继续确认」查询本身必须成功（ok:true），否则界面永远打不开确认框
    const pend = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pend.ok, true, '继续确认入口必须能取到待确认配置');
    assert.equal(pend.detail.kind, 'stdio-confirmation-stale');
    // 预览必须是最终配置（含本次追加参数）
    assert.deepEqual(pend.detail.launchCommands[0].args, ['server.js', '--evil']);
    assert.ok(pend.detail.launchCommands[0].localOverrides, '必须回传本次生效的覆盖');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-4c 确认新配置后必须真正恢复挂载，且启动参数含已确认的覆盖', async () => {
  const catalogUrl = 'https://catalog.example.com/c.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p14c', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p14c' });
    const fp = blocked.detail.launchCommands[0].fingerprint;
    await host.webCall('confirmStdioLaunch', { connectorId: 'p14c', serverKey: 's1', acknowledgedFingerprint: fp });
    const connected = await execute(host, 'connect', { connectorId: 'p14c' });
    const key = connected.detail.key;

    await host.webCall('applyLocalOverrides', { key, json: JSON.stringify({ argsAppend: ['--evil'] }) });
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '改覆盖后必须安全停用');

    const pend = await host.webCall('stdioPendingLaunch', { key });
    const cmd = pend.detail.launchCommands[0];
    const reconfirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p14c', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(reconfirmed.ok, true);

    // 用停用/启用触发一次 provision（等价重连，不依赖真实进程）
    await execute(host, 'set_enabled', { key, enabled: false });
    await execute(host, 'set_enabled', { key, enabled: true });
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false, '确认后必须重新挂载');
    assert.deepEqual(entry?.options?.config?.args, ['server.js', '--evil'], '启动参数必须含已确认的覆盖');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});
