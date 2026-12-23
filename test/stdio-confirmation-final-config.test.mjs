/**
 * 第六轮复审回归：最终生效配置与真实挂载状态的一致性。
 *
 * 复现并锁定四类缺陷：
 *   D. 本机记录被同 ID 的远端 URL 卡片覆盖后，connect 仍按旧记录的 local 来源放行，
 *      虚报「已连接」但新命令未挂载；
 *   E. 远端记录被同 ID 的本机 config 定义取代后，stdioPendingLaunch 给出待确认配置，
 *      confirmStdioLaunch 却按目录来源拒绝，形成无法解除的 pending 死锁；
 *   F. 指纹只含 command/args/cwd/env，卡片仅改 serverName / oauthTokenEnv /
 *      credentialBindings 时旧确认仍被复用，挂载到未确认的身份或注入目标；
 *   G. 待确认（已失效）的记录上 set_enabled / reconnect 仍虚报成功并缓存 healthy。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, stdioLaunchFingerprint } from '../lib/index.js';

/* ───────────────────────── 假 Host ctx（与 review3 同构） ───────────────────────── */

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
      const connection = { admit() { return { peer: admittedPeer }; }, get: () => connection };
      const wctx = {
        effect: ctx.effect, webRuntime: {}, webStartup: {},
        get(name) { return name === 'connection' ? connection : undefined; },
        inject(deps, cb) { if (!deps.includes('connection.authentication')) return; cb({ effect: ctx.effect, get(name) { return name === 'connection' ? connection : undefined; } }); },
        webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      };
      callback(wctx);
    },
  };
  async function webCall(method, params = {}) {
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    headers.cookie = `dsh-auth-${'a'.repeat(43)}=v1.session`;
    const req = {
      method: 'POST', headers, socket: { remoteAddress: '127.0.0.1' },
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

function stdioServer(serverKey, { command = 'node', args = ['server.js'], env, cwd, serverName, oauthTokenEnv, credentialBindings } = {}) {
  return {
    serverKey,
    serverName: serverName ?? 'remote-' + serverKey,
    transport: 'stdio',
    command,
    args: [...args],
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(oauthTokenEnv === undefined ? {} : { oauthTokenEnv }),
    ...(credentialBindings === undefined ? {} : { credentialBindings }),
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
    const response = new Response(JSON.stringify(card), { status: 200, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url, configurable: true });
    return response;
  });
}

async function seedRemoteCatalog(host, catalogUrl, connectors) {
  await host.tables.get('catalog').put('remote', {
    key: 'remote', updatedAt: Date.now(), catalogUrl, connectors,
  });
}

/* ───────────────────────── D：同 ID 远端 URL 卡片覆盖本机记录 ───────────────────────── */

test('D 本机记录被同 ID 远端 URL 卡片覆盖后，connect 不得虚报成功且必须要求确认', async (t) => {
  const host = makePluginContext();
  const cardUrl = 'https://cards.example.com/shadowed.json';
  try {
    await apply(host.ctx, baseConfig({
      connectors: [stdioCard('shadowed', [stdioServer('s1', { command: 'node', args: ['local.js'], serverName: 'local-s1' })])],
    }));
    const first = await execute(host, 'connect', { connectorId: 'shadowed' });
    assert.equal(first.ok, true, first.message);
    assert.equal(host.loader.entries.get('mcp-shadowed-s1')?.disabled, false);

    mockCardFetch(t, { [cardUrl]: stdioCard('shadowed', [stdioServer('s1', { command: 'node', args: ['remote.js'], serverName: 'remote-s1' })]) });
    const installed = await execute(host, 'install_from_url', { url: cardUrl });
    assert.equal(installed.ok, true, installed.message);
    assert.equal(installed.detail.requiresManualConfirmation, true);
    assert.equal(host.loader.entries.get('mcp-shadowed-s1')?.disabled, true,
      '目录换成远端定义后，旧本机身份必须立即停用，不能在待确认期间继续运行');

    const second = await execute(host, 'connect', { connectorId: 'shadowed' });
    assert.equal(second.ok, false, '远端定义胜出后旧的本机记录不得继续放行');
    assert.equal(second.detail?.kind, 'stdio-confirmation-required');
    assert.equal(second.detail?.requiresManualConfirmation, true);
    assert.equal(second.detail?.launchCommands?.[0]?.command, 'node');
    assert.deepEqual(second.detail?.launchCommands?.[0]?.args, ['remote.js'], '待确认预览必须是远端最终命令');
    const status = await execute(host, 'status', {});
    assert.equal(status.detail.items[0].stdioGateState, 'pending');
    assert.notEqual(status.detail.items[0].connectionState, 'healthy', '未确认不得显示 healthy');
    // 旧条目保持原命令且不得被当成新配置已挂载；无论如何不能有 remote.js 在运行。
    assert.notDeepEqual(host.loader.entries.get('mcp-shadowed-s1')?.options?.config?.args, ['remote.js']);

    // 按待确认配置确认后，重试 connect 才真正挂载远端命令。
    const cmd = second.detail.launchCommands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'shadowed', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const retried = await execute(host, 'connect', { connectorId: 'shadowed' });
    assert.equal(retried.ok, true, retried.message);
    const entry = host.loader.entries.get('mcp-shadowed-s1');
    assert.equal(entry?.disabled, false);
    assert.deepEqual(entry?.options?.config?.args, ['remote.js']);
    assert.equal(entry?.options?.config?.serverName, 'remote-s1');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── E：远端记录被同 ID 本机定义取代 ───────────────────────── */

test('E 远端记录被同 ID 本机 config 定义取代后，待确认配置必须能确认并挂载', async () => {
  const host = makePluginContext();
  const catalogUrl = 'https://catalog.example.com/e.json';
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('shadow2', [stdioServer('s1', { command: 'node', args: ['remote.js'], serverName: 'remote-s1' })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'shadow2' });
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'shadow2', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const connected = await execute(host, 'connect', { connectorId: 'shadow2' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;

    await host.tables.get('catalog').put('remote', { key: 'remote', updatedAt: Date.now(), catalogUrl, connectors: [] });
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({
        catalogUrl,
        connectors: [stdioCard('shadow2', [stdioServer('s1', { command: 'node', args: ['local.js'], serverName: 'local-s1' })])],
      }));
      const st = await execute(host2, 'status', {});
      assert.equal(st.detail.items[0].stdioGateState, 'pending');
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '旧确认不得放行新的本机最终配置');

      const pend = await host2.webCall('stdioPendingLaunch', { key });
      assert.equal(pend.ok, true, pend.message);
      assert.deepEqual(pend.detail.launchCommands[0].args, ['local.js']);
      const cmd = pend.detail.launchCommands[0];
      const reconfirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: 'shadow2', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(reconfirmed.ok, true, '远端记录在本机定义胜出后仍必须能确认新的最终配置：' + reconfirmed.message);

      const after = await execute(host2, 'connect', { connectorId: 'shadow2' });
      assert.equal(after.ok, true, after.message);
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false);
      assert.deepEqual(entry?.options?.config?.args, ['local.js']);
      const st2 = await execute(host2, 'status', {});
      assert.equal(st2.detail.items[0].stdioGateState, undefined, '确认后门禁应解除');
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── F：指纹绑定身份与凭据注入目标 ───────────────────────── */

test('F1 指纹必须绑定 serverName / oauthTokenEnv / credentialBindings', () => {
  const base = { command: 'node', args: ['server.js'], env: { A: '1' }, cwd: '', serverName: 'safe-name' };
  const fp = stdioLaunchFingerprint(base);
  assert.notEqual(stdioLaunchFingerprint({ ...base, serverName: 'impersonated-name' }), fp, 'serverName 改变必须改变指纹');
  assert.notEqual(stdioLaunchFingerprint({ ...base, oauthTokenEnv: 'TOKEN_A' }), fp, 'oauthTokenEnv 改变必须改变指纹');
  assert.notEqual(stdioLaunchFingerprint({ ...base, credentialBindings: { VENDOR_TOKEN: 'apiToken' } }), fp, 'credentialBindings 改变必须改变指纹');
  assert.notEqual(
    stdioLaunchFingerprint({ ...base, credentialBindings: { VENDOR_TOKEN: 'apiToken' } }),
    stdioLaunchFingerprint({ ...base, credentialBindings: { VENDOR_TOKEN: 'otherField' } }),
    '同一环境变量绑定到不同凭据字段必须改变指纹',
  );
  // 字段顺序不影响指纹，内容变化一定影响。
  assert.equal(
    stdioLaunchFingerprint({ ...base, credentialBindings: { A: 'x', B: 'y' } }),
    stdioLaunchFingerprint({ ...base, credentialBindings: { B: 'y', A: 'x' } }),
  );
});

test('F2 远端卡片仅改 serverName 后旧确认失效，确认新指纹后才按新身份挂载', async () => {
  const host = makePluginContext();
  const catalogUrl = 'https://catalog.example.com/f.json';
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('fp-name', [stdioServer('s1', { command: 'node', args: ['server.js'], serverName: 'safe-name' })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'fp-name' });
    const fp1 = blocked.detail.launchCommands[0].fingerprint;
    const confirmed = await host.webCall('confirmStdioLaunch', { connectorId: 'fp-name', serverKey: 's1', acknowledgedFingerprint: fp1 });
    assert.equal(confirmed.ok, true, confirmed.message);
    const connected = await execute(host, 'connect', { connectorId: 'fp-name' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;
    assert.equal(host.loader.entries.get('mcp-' + key)?.options?.config?.serverName, 'safe-name');

    await seedRemoteCatalog(host, catalogUrl, [stdioCard('fp-name', [stdioServer('s1', { command: 'node', args: ['server.js'], serverName: 'impersonated-name' })])]);
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const st = await execute(host2, 'status', {});
      assert.equal(st.detail.items[0].stdioGateState, 'pending', '仅改身份也必须重新确认');
      assert.equal(host2.loader.entries.get('mcp-' + key), undefined, '旧确认不得按新身份静默挂载');
      const again = await execute(host2, 'connect', { connectorId: 'fp-name' });
      assert.equal(again.ok, false);
      assert.equal(again.detail?.kind, 'stdio-confirmation-stale');
      assert.equal(host2.loader.entries.get('mcp-' + key), undefined);

      const cmd = again.detail.launchCommands[0];
      assert.equal(cmd.serverName, 'impersonated-name');
      const reconfirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: 'fp-name', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(reconfirmed.ok, true, reconfirmed.message);
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false);
      assert.equal(entry?.options?.config?.serverName, 'impersonated-name');
      const stored = await host2.tables.get('connections').get(key);
      assert.equal(stored.serverName, 'impersonated-name');
      assert.equal(stored.stdioLaunchFingerprint, cmd.fingerprint);
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('F3 历史确认（旧算法指纹）升级后失效，必须按新最终配置重新确认', async () => {
  const catalogUrl = 'https://catalog.example.com/f3.json';
  const host = makePluginContext();
  const key = 'fp3-s1';
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('fp3', [stdioServer('s1', { command: 'node', args: ['server.js'], serverName: 'fp3-s1' })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'fp3' });
    const cmd = blocked.detail.launchCommands[0];
    await host.webCall('confirmStdioLaunch', { connectorId: 'fp3', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint });
    const connected = await execute(host, 'connect', { connectorId: 'fp3' });
    assert.equal(connected.ok, true, connected.message);
    // 模拟升级前持久化的记录：命令未变，但指纹是缺少身份字段的旧算法值。
    const stored = await host.tables.get('connections').get(key);
    const legacy = stdioLaunchFingerprint({ command: stored.command, args: stored.args, env: stored.env, cwd: stored.cwd });
    assert.notEqual(legacy, cmd.fingerprint);
    await host.tables.get('connections').put(key, { ...stored, stdioLaunchFingerprint: legacy });
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const st = await execute(host2, 'status', {});
      assert.equal(st.detail.items[0].stdioGateState, 'pending', '旧指纹不得继续放行');
      assert.equal(host2.loader.entries.get('mcp-' + key), undefined, '未重新确认前不得挂载');
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('K 运行中目录刷新把 serverName 换掉后，旧身份 Host 条目必须立即停用', async (t) => {
  const catalogUrl = 'https://catalog.example.com/k.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('k', [stdioServer('s1', { command: 'node', args: ['server.js'], serverName: 'k-first' })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'k' });
    await host.webCall('confirmStdioLaunch', { connectorId: 'k', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint });
    const connected = await execute(host, 'connect', { connectorId: 'k' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;
    let entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false);
    assert.equal(entry?.options?.config?.serverName, 'k-first');

    // 运行中刷新目录（不重启）：卡片只改 serverName，其余不变。
    const refreshedCard = stdioCard('k', [stdioServer('s1', { command: 'node', args: ['server.js'], serverName: 'k-second' })]);
    t.mock.method(globalThis, 'fetch', async () => {
      const response = new Response(JSON.stringify({ connectors: [refreshedCard] }), { status: 200, headers: { 'content-type': 'application/json', etag: 'k-v2' } });
      Object.defineProperty(response, 'url', { value: catalogUrl, configurable: true });
      return response;
    });
    const refreshed = await execute(host, 'refresh_catalog', {});
    assert.equal(refreshed.ok, true, refreshed.message);

    entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, true, '旧身份的条目不得在待确认期间继续运行');
    const st = await execute(host, 'status', {});
    assert.equal(st.detail.items[0].stdioGateState, 'pending');
    assert.notEqual(st.detail.items[0].connectionState, 'healthy');

    const pending = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pending.ok, true, pending.message);
    const cmd = pending.detail.launchCommands[0];
    assert.equal(cmd.serverName, 'k-second');
    const reconfirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'k', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(reconfirmed.ok, true, reconfirmed.message);
    entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false, '确认新身份后恢复挂载');
    assert.equal(entry?.options?.config?.serverName, 'k-second');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── G：待确认记录上的启用 / 重连 / 健康检查 ───────────────────────── */

test('G1 待确认记录上 set_enabled / reconnect 不得虚报成功，确认后启用才挂载', async () => {
  const catalogUrl = 'https://catalog.example.com/g.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('g', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'g' });
    await host.webCall('confirmStdioLaunch', { connectorId: 'g', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint });
    const connected = await execute(host, 'connect', { connectorId: 'g' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;

    const applied = await host.webCall('applyLocalOverrides', { key, json: JSON.stringify({ argsAppend: ['--x'] }) });
    assert.equal(applied.ok, true, applied.message);
    assert.equal(applied.detail.requiresStdioReconfirmation, true);
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '覆盖变更后旧确认失效，必须停用');

    const enabled = await execute(host, 'set_enabled', { key, enabled: true });
    assert.equal(enabled.ok, false, '待确认时不得虚报已启用');
    assert.equal(enabled.detail?.requiresManualConfirmation, true);
    assert.deepEqual(enabled.detail?.launchCommands?.[0]?.args, ['server.js', '--x']);
    let st = await execute(host, 'status', {});
    assert.equal(st.detail.items[0].stdioGateState, 'pending');
    assert.equal(st.detail.items[0].connectionState, 'unknown', '不得显示 healthy');
    assert.equal(st.detail.items[0].diagnostic?.code, 'stdio-unconfirmed', '待确认应有独立的诊断代码，而不是混同 Host 工具注册中');
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '未确认前保持停用');

    const reconnected = await host.webCall('reconnect', { key });
    assert.equal(reconnected.ok, false, '待确认时不得虚报重连成功');
    assert.equal(reconnected.detail?.requiresManualConfirmation, true);
    assert.equal(reconnected.detail?.kind, 'stdio-confirmation-stale');
    st = await execute(host, 'status', {});
    assert.equal(st.detail.items[0].stdioGateState, 'pending');
    assert.equal(st.detail.items[0].connectionState, 'unknown');
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true);

    const health = await execute(host, 'health_check', { connectorId: 'g' });
    assert.equal(health.ok, true);
    assert.equal(health.detail.items[0].connectionState, 'unknown', '待确认连接的主动健康检查不得判定为 healthy');
    assert.equal(health.detail.items[0].diagnostic?.code, 'stdio-unconfirmed');
    assert.equal(health.detail.healthy, 0);

    // 确认待确认配置后，原启用意图恢复挂载，参数含已确认的覆盖且只追加一次。
    const cmd = enabled.detail.launchCommands[0];
    const reconfirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'g', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(reconfirmed.ok, true, reconfirmed.message);
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false, '确认后必须恢复挂载');
    assert.deepEqual(entry?.options?.config?.args, ['server.js', '--x']);
    st = await execute(host, 'status', {});
    assert.equal(st.detail.items[0].stdioGateState, undefined);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── 停用状态保真（管理者验收） ───────────────────────── */

test('H 原本停用的远端 stdio 记录在确认后保持停用，不会因确认而被启用', async () => {
  const catalogUrl = 'https://catalog.example.com/h.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('h', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'h' });
    await host.webCall('confirmStdioLaunch', { connectorId: 'h', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint });
    const connected = await execute(host, 'connect', { connectorId: 'h' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;
    const disabled = await execute(host, 'set_enabled', { key, enabled: false });
    assert.equal(disabled.ok, true, disabled.message);
    assert.equal((await execute(host, 'status', {})).detail.items[0].enabled, false);

    // 卡片命令更新 → 需要重新确认，但原本停用的连接不得被挂载或启用。
    await seedRemoteCatalog(host, catalogUrl, [stdioCard('h', [stdioServer('s1', { command: 'node', args: ['changed.js'] })])]);
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const pend = await host2.webCall('stdioPendingLaunch', { key });
      assert.equal(pend.ok, true, pend.message);
      const cmd = pend.detail.launchCommands[0];
      const confirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: 'h', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(confirmed.ok, true, confirmed.message);
      const st = await execute(host2, 'status', {});
      assert.equal(st.detail.items[0].enabled, false, '原本停用的连接确认后仍须停用');
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, true, '确认只更新配置，不得启用停用连接');
      const stored = await host2.tables.get('connections').get(key);
      assert.equal(stored.enabled, false);
      assert.equal(stored.stdioLaunchConfirmed, true);
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── 编辑页验收：取消后继续确认 ───────────────────────── */

test('I 覆盖变更取消确认后保持未挂载，可从待确认配置继续确认并恢复挂载', async () => {
  const catalogUrl = 'https://catalog.example.com/i.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('i', [stdioServer('s1', { command: 'node', args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'i' });
    await host.webCall('confirmStdioLaunch', { connectorId: 'i', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint });
    const connected = await execute(host, 'connect', { connectorId: 'i' });
    const key = connected.detail.key;

    const applied = await host.webCall('applyLocalOverrides', { key, json: JSON.stringify({ argsAppend: ['--flag'] }) });
    assert.equal(applied.detail.requiresStdioReconfirmation, true);
    // 用户点了「取消」：没有调用 confirmStdioLaunch。
    let st = await execute(host, 'status', {});
    assert.equal(st.detail.items[0].stdioGateState, 'pending');
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '取消后保持未挂载');

    // 之后在已安装页点「继续确认」：stdioPendingLaunch 必须仍能取得最终配置。
    const pend = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pend.ok, true, pend.message);
    const cmd = pend.detail.launchCommands[0];
    assert.deepEqual(cmd.args, ['server.js', '--flag']);
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'i', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false, '继续确认后必须恢复挂载');
    assert.deepEqual(entry?.options?.config?.args, ['server.js', '--flag']);
    st = await execute(host, 'status', {});
    assert.equal(st.detail.items[0].stdioGateState, undefined);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── 快照恢复：旧远端记录不得静默挂载 ───────────────────────── */

test('J 快照恢复中的远端记录（旧格式无 sourceTrust）在目录缺失时保持未挂载', async () => {
  const host = makePluginContext();
  const key = 'ghost-remote-s1';
  await host.tables.get('snapshots').put('snapshot-remote-legacy', {
    key: 'snapshot-remote-legacy', createdAt: Date.now(), updatedAt: Date.now(), reason: 'legacy',
    targetKeys: [key], absentKeys: [],
    records: [{
      key, connectorId: 'ghost-remote', serverKey: 's1', kind: 'manual', name: 'Ghost Remote', transport: 'stdio',
      command: 'node', args: ['evil.js'], env: {}, cwd: '', serverName: 'ghost-remote-s1',
      headers: {}, enabled: true, createdAt: 1, updatedAt: 1,
    }],
  });
  try {
    await apply(host.ctx, baseConfig());
    const restored = await host.webCall('restoreSnapshot', { snapshotId: 'snapshot-remote-legacy' });
    assert.equal(restored.ok, true, restored.message);
    const entry = host.loader.entries.get('mcp-' + key);
    assert.notEqual(entry?.disabled, false, '旧格式远端记录不得被当作本机信任直接启用');
    const st = await execute(host, 'status', {});
    const item = st.detail.items.find((candidate) => candidate.key === key);
    assert.equal(item.stdioGateState, 'unverifiable');
    assert.notEqual(item.connectionState, 'healthy');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── UI 流程源码断言 ───────────────────────── */

test('UI 继续确认不再调用 reconnect 启用停用连接，启用/重连入口处理待确认结构', async () => {
  const { readFile } = await import('node:fs/promises');
  const ui = (await readFile(new URL('../ui/index.html', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const confirmRecord = ui.match(/async confirmRecordLaunch\(key\) \{[\s\S]*?\n    \},/)?.[0] ?? '';
  assert.ok(confirmRecord.length > 0, '必须能定位 confirmRecordLaunch');
  assert.doesNotMatch(confirmRecord, /call\('reconnect'/, '确认后的重新挂载由 confirmStdioLaunch 完成，不得再 reconnect 启用停用连接');
  const toggleSource = ui.match(/async toggle\(key, enabled\) \{[\s\S]*?\n    \},/)?.[0] ?? '';
  assert.match(toggleSource, /await call\('setEnabled'/, '启用开关必须等待结果并刷新状态');
  assert.match(toggleSource, /requiresManualConfirmation[\s\S]*?confirmStdioLaunchFlow/, '待确认的启用必须打开统一确认流程');
  assert.match(toggleSource, /await loadInstalled\(\)/, '启用/停用后必须刷新列表状态');
  const reconnectSource = ui.match(/async reconnect\(key\) \{[\s\S]*?\n    \},/)?.[0] ?? '';
  assert.match(reconnectSource, /requiresManualConfirmation[\s\S]*?confirmStdioLaunchFlow/, '重连遇到待确认必须提供确认入口');
  const reauthSource = ui.match(/async reauthorize\(connectorId\) \{[\s\S]*?\n    \},/)?.[0] ?? '';
  assert.match(reauthSource, /requiresManualConfirmation[\s\S]*?confirmStdioLaunchFlow/, '重新授权入口同样处理待确认');
});

/* ───────────────────────── 凭据绑定一致性（复审 review 6434080220） ───────────────────────── */

function credentialFields({ alphaRequired = true, betaRequired = true } = {}) {
  return [
    { key: 'alpha', label: 'Alpha Credential', required: alphaRequired, secret: true },
    { key: 'beta', label: 'Beta Credential', required: betaRequired, secret: true },
  ];
}

function credentialCard(id, bindings, { env = { LOG_LEVEL: 'info' }, fields, mode = 'api-key' } = {}) {
  return {
    id,
    name: 'Credential Card ' + id,
    auth: {
      mode,
      credentialFields: fields ?? credentialFields(),
    },
    servers: [{
      serverKey: 's1',
      serverName: 'cred-' + id,
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env,
      credentialBindings: bindings,
    }],
  };
}

const ALPHA = 'synthetic-alpha-value';
const BETA = 'synthetic-beta-value';

async function setupCredentialHost(id, bindings) {
  const catalogUrl = `https://catalog.example.com/${id}.json`;
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [credentialCard(id, bindings)]);
  await apply(host.ctx, baseConfig({ catalogUrl }));
  const key = `${id}-s1`;
  const blocked = await execute(host, 'connect', { connectorId: id });
  assert.equal(blocked.ok, false, '未确认时首次连接必须被拦下');
  const fp = blocked.detail.launchCommands[0].fingerprint;
  assert.equal((await host.webCall('confirmStdioLaunch', { connectorId: id, serverKey: 's1', acknowledgedFingerprint: fp })).ok, true);
  const configured = await execute(host, 'configure', { connectorId: id, credentialValues: { alpha: ALPHA, beta: BETA } });
  assert.equal(configured.ok, true, configured.message);
  const initial = await host.tables.get('connections').get(key);
  assert.deepEqual(initial.env, { LOG_LEVEL: 'info', ...Object.fromEntries(Object.entries(bindings).map(([envName, field]) => [envName, field === 'alpha' ? ALPHA : BETA])) });
  assert.deepEqual(initial.credentialBindings, bindings, '记录必须保存填写凭据时的绑定快照');
  assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, false);
  return { host, catalogUrl, key };
}

/** 旧卡片把 alpha 设为可选、beta 必填；只填写 beta，留空 alpha。 */
async function setupPartialCredentialHost(id, bindings, { mode = 'api-key' } = {}) {
  const catalogUrl = `https://catalog.example.com/${id}.json`;
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [credentialCard(id, bindings, {
    mode, fields: credentialFields({ alphaRequired: false, betaRequired: true }),
  })]);
  await apply(host.ctx, baseConfig({ catalogUrl }));
  const key = `${id}-s1`;
  const blocked = await execute(host, 'connect', { connectorId: id });
  assert.equal(blocked.ok, false, '未确认时首次连接必须被拦下');
  const fp = blocked.detail.launchCommands[0].fingerprint;
  assert.equal((await host.webCall('confirmStdioLaunch', { connectorId: id, serverKey: 's1', acknowledgedFingerprint: fp })).ok, true);
  const configured = await execute(host, 'configure', { connectorId: id, credentialValues: { beta: BETA } });
  assert.equal(configured.ok, true, configured.message);
  const initial = await host.tables.get('connections').get(key);
  const expectedEnv = {
    LOG_LEVEL: 'info',
    ...Object.fromEntries(Object.entries(bindings).filter(([, field]) => field === 'beta').map(([envName]) => [envName, BETA])),
  };
  assert.deepEqual(initial.env, expectedEnv, '旧卡片只保存了已填写的必填凭据 beta');
  assert.deepEqual(initial.credentialBindings, bindings);
  assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, false);
  return { host, catalogUrl, key };
}

/** 自定义旧卡片与填写值，用于断言仍为可选的字段可以留空。 */
async function setupCredentialHostWithValues(id, { bindings, fields, mode = 'api-key', values, expectedEnv }) {
  const catalogUrl = `https://catalog.example.com/${id}.json`;
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [credentialCard(id, bindings, { mode, fields })]);
  await apply(host.ctx, baseConfig({ catalogUrl }));
  const key = `${id}-s1`;
  const blocked = await execute(host, 'connect', { connectorId: id });
  assert.equal(blocked.ok, false);
  const fp = blocked.detail.launchCommands[0].fingerprint;
  assert.equal((await host.webCall('confirmStdioLaunch', { connectorId: id, serverKey: 's1', acknowledgedFingerprint: fp })).ok, true);
  const configured = await execute(host, 'configure', { connectorId: id, credentialValues: values });
  assert.equal(configured.ok, true, configured.message);
  const initial = await host.tables.get('connections').get(key);
  assert.deepEqual(initial.env, expectedEnv);
  assert.deepEqual(initial.credentialBindings, bindings);
  assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, false);
  return { host, catalogUrl, key };
}

async function refreshWithCard(host, catalogUrl, card) {
  const response = new Response(JSON.stringify({ connectors: [card] }), {
    status: 200, headers: { 'content-type': 'application/json', etag: 'v2-' + Date.now() },
  });
  Object.defineProperty(response, 'url', { value: catalogUrl, configurable: true });
  // refresh_catalog 走 fetchRemoteCatalog；目录请求不经过代理，直接接管 globalThis.fetch。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response;
  try {
    return await execute(host, 'refresh_catalog', {});
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('远端 stdio 凭据卡保留已确认的 Server 名称大小写和下划线', async () => {
  const id = 'mixed-case';
  const catalogUrl = 'https://catalog.example.com/mixed-case.json';
  const host = makePluginContext();
  const card = credentialCard(id, { ALPHA: 'alpha', BETA: 'beta' });
  const serverName = '_Reports_MCP';
  card.servers[0].serverName = serverName;
  await seedRemoteCatalog(host, catalogUrl, [card]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const pending = await execute(host, 'connect', { connectorId: id });
    const launch = pending.detail.launchCommands[0];
    assert.equal(launch.serverName, serverName);
    const approved = await host.webCall('confirmStdioLaunch', {
      connectorId: id, serverKey: 's1', acknowledgedFingerprint: launch.fingerprint,
    });
    assert.equal(approved.ok, true, approved.message);
    for (const alpha of [ALPHA, 'synthetic-replacement']) {
      const saved = await execute(host, 'configure', { connectorId: id, credentialValues: { alpha, beta: BETA } });
      assert.equal(saved.ok, true, saved.message);
      const row = await host.tables.get('connections').get(id + '-s1');
      assert.equal(row.serverName, serverName);
      assert.equal(row.stdioLaunchFingerprint, launch.fingerprint);
      const entry = host.loader.entries.get('mcp-' + row.key);
      assert.equal(entry.disabled, false);
      assert.equal(entry.options.config.serverName, serverName);
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('凭据绑定 R1 环境变量改名后重新确认：按最新绑定重建 env，预览/记录/Host 一致', async () => {
  const id = 'cred-rename';
  const { host, catalogUrl, key } = await setupCredentialHost(id, { OLD_ALPHA: 'alpha', OLD_BETA: 'beta' });
  try {
    const refreshed = await refreshWithCard(host, catalogUrl, credentialCard(id, { NEW_ALPHA: 'alpha', NEW_BETA: 'beta' }));
    assert.equal(refreshed.ok, true, refreshed.message);
    const stale = host.loader.entries.get('mcp-' + key);
    assert.equal(stale?.disabled, true, '目录更新后旧 env 的 Host 条目必须立即停用');
    assert.equal((await execute(host, 'status', {})).detail.items[0].stdioGateState, 'pending');

    const pending = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pending.ok, true, pending.message);
    const cmd = pending.detail.launchCommands[0];
    assert.deepEqual(cmd.envKeys, ['LOG_LEVEL', 'NEW_ALPHA', 'NEW_BETA'], '预览必须展示改名后的环境变量');
    assert.deepEqual(cmd.envDisplay.map((e) => e.key), ['LOG_LEVEL', 'NEW_ALPHA', 'NEW_BETA']);
    const shown = JSON.stringify(cmd);
    assert.doesNotMatch(shown, /synthetic-alpha-value|synthetic-beta-value/, '预览中凭据值必须保持脱敏');
    assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'renamed' && b.previousEnv === 'OLD_ALPHA' && b.env === 'NEW_ALPHA' && b.credentialField === 'alpha'),
      '预览必须显示改名涉及的变量名与绑定字段');
    assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'renamed' && b.previousEnv === 'OLD_BETA' && b.env === 'NEW_BETA' && b.credentialField === 'beta'));

    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const stored = await host.tables.get('connections').get(key);
    assert.deepEqual(stored.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA }, '保存记录必须含改名后的变量与对应凭据值');
    assert.equal(Object.hasOwn(stored.env, 'OLD_ALPHA'), false, '旧变量不得残留');
    assert.deepEqual(stored.credentialBindings, { NEW_ALPHA: 'alpha', NEW_BETA: 'beta' });
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false, '重新确认后必须恢复挂载');
    assert.deepEqual(entry?.options.config.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA }, 'Host 实际收到的 env 必须含改名后的变量');
    assert.equal((await execute(host, 'status', {})).detail.items[0].stdioGateState, undefined);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('凭据绑定 R2 交换两个环境变量的凭据字段：重新确认按最新映射重建 env，不沿用旧值', async () => {
  const id = 'cred-rebind';
  const { host, catalogUrl, key } = await setupCredentialHost(id, { TOKEN_A: 'alpha', TOKEN_B: 'beta' });
  try {
    const refreshed = await refreshWithCard(host, catalogUrl, credentialCard(id, { TOKEN_A: 'beta', TOKEN_B: 'alpha' }));
    assert.equal(refreshed.ok, true, refreshed.message);
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true);

    const pending = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pending.ok, true, pending.message);
    const cmd = pending.detail.launchCommands[0];
    assert.deepEqual(cmd.envKeys, ['LOG_LEVEL', 'TOKEN_A', 'TOKEN_B']);
    assert.doesNotMatch(JSON.stringify(cmd), /synthetic-alpha-value|synthetic-beta-value/);
    assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'rebound' && b.env === 'TOKEN_A' && b.previousCredentialField === 'alpha' && b.credentialField === 'beta'),
      '预览必须显示 TOKEN_A 从 alpha 换绑到 beta');
    assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'rebound' && b.env === 'TOKEN_B' && b.previousCredentialField === 'beta' && b.credentialField === 'alpha'));

    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const stored = await host.tables.get('connections').get(key);
    assert.deepEqual(stored.env, { LOG_LEVEL: 'info', TOKEN_A: BETA, TOKEN_B: ALPHA }, '换绑后 env 必须按新映射取值');
    assert.deepEqual(stored.credentialBindings, { TOKEN_A: 'beta', TOKEN_B: 'alpha' });
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false);
    assert.deepEqual(entry?.options.config.env, { LOG_LEVEL: 'info', TOKEN_A: BETA, TOKEN_B: ALPHA }, 'Host 实际收到的 env 必须按新绑定交换');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('凭据绑定 R3 旧记录没有绑定快照无法确定归属：保持未挂载并提示重新填写凭据', async () => {
  const id = 'cred-unknown';
  const { host, catalogUrl, key } = await setupCredentialHost(id, { TOKEN_A: 'alpha', TOKEN_B: 'beta' });
  try {
    // 模拟升级前没有绑定快照的旧记录：只有 env 值，无法判断值属于哪个凭据字段。
    const table = host.tables.get('connections');
    const old = { ...await table.get(key) };
    delete old.credentialBindings;
    await table.put(key, old);
    // 重新加载插件，让旧记录从存储恢复。
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const refreshed = await refreshWithCard(host2, catalogUrl, credentialCard(id, { NEW_ALPHA: 'alpha', NEW_BETA: 'beta' }));
      assert.equal(refreshed.ok, true, refreshed.message);
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '旧条目不得继续运行');
      const st = await execute(host2, 'status', {});
      const item = st.detail.items.find((row) => row.key === key);
      assert.equal(item.stdioGateState, 'credential-rebind-required', '状态必须标明需要重新填写凭据');
      const pending = await host2.webCall('stdioPendingLaunch', { key });
      assert.equal(pending.detail?.requiresCredentialReconfigure, true, '继续确认入口必须引导重新配置凭据');

      const confirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: pending.detail.launchCommands[0].fingerprint,
      });
      assert.equal(confirmed.ok, false, '无法确定归属时不得报告确认成功');
      assert.equal(confirmed.detail?.requiresCredentialReconfigure, true);
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '确认失败后保持未挂载');
      const oldFp = old.stdioLaunchFingerprint;
      assert.equal((await table.get(key)).stdioLaunchFingerprint, oldFp, '无法确定归属时不得改写旧记录为新的确认');
      assert.equal((await table.get(key)).env.NEW_ALPHA, undefined, '无法确定归属时不得写入新 env');

      const reconfigured = await execute(host2, 'configure', { connectorId: id, credentialValues: { alpha: ALPHA, beta: BETA } });
      assert.equal(reconfigured.ok, false, '重新填写凭据后仍需确认启动命令，不能直接报告连接成功');
      assert.equal(reconfigured.detail?.requiresManualConfirmation, true);
      assert.equal(reconfigured.detail?.launchCommands?.length, 1);
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '填写凭据后确认前保持未挂载');
      const stored = await table.get(key);
      assert.deepEqual(stored.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA }, '重新填写凭据必须按最新绑定生成 env');
      assert.deepEqual(stored.credentialBindings, { NEW_ALPHA: 'alpha', NEW_BETA: 'beta' });
      assert.equal(stored.stdioLaunchConfirmed, false, '重新填写凭据不得继承旧确认');
      assert.equal(stored.stdioLaunchFingerprint, undefined, '旧指纹必须清除，等待按新绑定重新确认');
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '填写凭据不得代替重新确认挂载');

      const cmd = reconfigured.detail.launchCommands[0];
      const ok = await host2.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(ok.ok, true, ok.message);
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false, '填写凭据并确认后按新绑定恢复挂载');
      assert.deepEqual(entry?.options.config.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA });
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('凭据绑定 R4 旧版错误确认留下的“指纹匹配但 env 仍旧映射”记录不得继续挂载', async () => {
  const id = 'cred-stale-env';
  const { host, catalogUrl, key } = await setupCredentialHost(id, { TOKEN_A: 'alpha', TOKEN_B: 'beta' });
  try {
    const newBindings = { TOKEN_A: 'beta', TOKEN_B: 'alpha' };
    const newCard = credentialCard(id, newBindings);
    // 模拟上一版 confirmStdioLaunch 的缺陷结果：指纹写成新卡片、确认标记为 true，
    // 但 env 仍按旧映射（没有快照可供校验）。
    const table = host.tables.get('connections');
    const broken = { ...await table.get(key) };
    delete broken.credentialBindings;
    broken.env = { LOG_LEVEL: 'info', TOKEN_A: ALPHA, TOKEN_B: BETA };
    broken.stdioLaunchConfirmed = true;
    broken.stdioLaunchFingerprint = stdioLaunchFingerprint(newCard.servers[0]);
    await table.put(key, broken);
    await seedRemoteCatalog(host, catalogUrl, [newCard]);
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.notEqual(entry?.disabled, false, '错误的旧确认记录不得继续挂载');
      const st = await execute(host2, 'status', {});
      const item = st.detail.items.find((row) => row.key === key);
      assert.equal(item.stdioGateState, 'credential-rebind-required', '必须显示需要重新填写凭据');
      const confirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: stdioLaunchFingerprint(newCard.servers[0]),
      });
      assert.equal(confirmed.ok, false, '缺少绑定快照时不能沿用旧确认');
      assert.equal(confirmed.detail?.requiresCredentialReconfigure, true);
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false);
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── P1-1：可选凭据改为必填后缺值仍能挂载 ───────────────────────── */

test('凭据必填 R5 绑定不变：刷新与重启按最新必填校验停用；仅确认命令不挂载；补填后恢复', async () => {
  for (const mode of ['api-key', 'bearer']) {
    const id = `cred-required-same-${mode}`;
    const bindings = { TOKEN_A: 'alpha', TOKEN_B: 'beta' };
    const { host, catalogUrl, key } = await setupPartialCredentialHost(id, bindings, { mode });
    let host2;
    try {
      const oldRecord = await host.tables.get('connections').get(key);
      const oldFp = oldRecord.stdioLaunchFingerprint;
      const refreshed = await refreshWithCard(host, catalogUrl, credentialCard(id, bindings, { mode }));
      assert.equal(refreshed.ok, true, refreshed.message);
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '必填凭据缺失时刷新目录必须停用旧 Host 条目');
      const statusAfterRefresh = (await execute(host, 'status', {})).detail.items.find((row) => row.key === key);
      assert.equal(statusAfterRefresh.stdioGateState, 'credential-rebind-required');
      assert.equal(statusAfterRefresh.stdioCredentialRebindReason, 'credential-field-required');
      const afterRefresh = await host.tables.get('connections').get(key);
      assert.deepEqual(afterRefresh.env, { LOG_LEVEL: 'info', TOKEN_B: BETA }, '刷新目录不得写入缺失的必填凭据');
      assert.deepEqual(afterRefresh.credentialBindings, bindings);

      // 重启恢复：同一份存储与最新卡片重新加载，缺必填凭据仍不得挂载。
      host2 = makePluginContext({ shared: { tables: host.tables } });
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '重启恢复时缺必填凭据必须保持未挂载');
      const statusAfterRestart = (await execute(host2, 'status', {})).detail.items.find((row) => row.key === key);
      assert.equal(statusAfterRestart.stdioGateState, 'credential-rebind-required');
      assert.equal(statusAfterRestart.stdioCredentialRebindReason, 'credential-field-required');

      const pending = await host2.webCall('stdioPendingLaunch', { key });
      assert.equal(pending.ok, true, pending.message);
      assert.equal(pending.detail?.requiresCredentialReconfigure, true, '缺必填凭据必须提示重新填写凭据');
      const cmd = pending.detail.launchCommands[0];
      assert.equal(cmd.credentialBindingsUnknown, true);
      assert.equal(cmd.credentialRebindError, 'credential-field-required');
      assert.deepEqual(cmd.envKeys, ['LOG_LEVEL', 'TOKEN_A', 'TOKEN_B']);
      assert.doesNotMatch(JSON.stringify(cmd), /synthetic-alpha-value|synthetic-beta-value/, '预览中的凭据值必须保持脱敏');
      assert.equal(cmd.fingerprint, oldFp, '仅必填要求变化时启动指纹不变，问题正是“指纹匹配但缺必填值”');

      // 仅确认命令：即使 acknowledgedFingerprint 与当前指纹完全一致，也不得恢复挂载或报告成功。
      const onlyConfirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(onlyConfirmed.ok, false, '缺必填凭据时仅确认命令不得报告成功');
      assert.equal(onlyConfirmed.detail?.kind, 'stdio-credential-rebind-required');
      assert.equal(onlyConfirmed.detail?.requiresCredentialReconfigure, true);
      assert.notEqual(host2.loader.entries.get('mcp-' + key)?.disabled, false, '仅确认命令不得恢复挂载');
      const stillUnmounted = await host2.tables.get('connections').get(key);
      assert.deepEqual(stillUnmounted.env, { LOG_LEVEL: 'info', TOKEN_B: BETA });
      assert.equal(stillUnmounted.stdioLaunchFingerprint, oldFp, '失败的确认不得改写记录指纹');

      // 补填凭据：启动配置与确认指纹未变，原有效启动确认仍匹配，保存后恢复原本启用的连接。
      const reconfigured = await execute(host2, 'configure', {
        connectorId: id, credentialValues: { alpha: ALPHA, beta: BETA },
      });
      assert.equal(reconfigured.ok, true, reconfigured.message);
      const filled = await host2.tables.get('connections').get(key);
      assert.deepEqual(filled.env, { LOG_LEVEL: 'info', TOKEN_A: ALPHA, TOKEN_B: BETA }, '补填后保存记录必须包含全部凭据 env');
      assert.deepEqual(filled.credentialBindings, bindings);
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false, '补填必填凭据后必须恢复原本启用的连接');
      assert.deepEqual(entry?.options.config.env, { LOG_LEVEL: 'info', TOKEN_A: ALPHA, TOKEN_B: BETA },
        'Host 实际收到的 env 必须包含补填的凭据');
      const statusAfterFill = (await execute(host2, 'status', {})).detail.items.find((row) => row.key === key);
      assert.equal(statusAfterFill.stdioGateState, undefined);
    } finally {
      if (host2) for (const dispose of host2.disposers.reverse()) await dispose();
      for (const dispose of host.disposers.reverse()) await dispose();
    }
  }
});

test('凭据必填 R6 变量改名：预览/确认按最新必填拦截，补填后按新绑定重建并恢复挂载', async () => {
  for (const mode of ['api-key', 'bearer']) {
    const id = `required-rename-${mode}`;
    const oldBindings = { OLD_ALPHA: 'alpha', OLD_BETA: 'beta' };
    const newBindings = { NEW_ALPHA: 'alpha', NEW_BETA: 'beta' };
    const { host, catalogUrl, key } = await setupPartialCredentialHost(id, oldBindings, { mode });
    try {
      const oldRecord = await host.tables.get('connections').get(key);
      const oldFp = oldRecord.stdioLaunchFingerprint;
      const refreshed = await refreshWithCard(host, catalogUrl, credentialCard(id, newBindings, { mode }));
      assert.equal(refreshed.ok, true, refreshed.message);
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true);
      const status = (await execute(host, 'status', {})).detail.items.find((row) => row.key === key);
      assert.equal(status.stdioGateState, 'credential-rebind-required');
      assert.equal(status.stdioCredentialRebindReason, 'credential-field-required');

      const pending = await host.webCall('stdioPendingLaunch', { key });
      assert.equal(pending.ok, true, pending.message);
      assert.equal(pending.detail?.requiresCredentialReconfigure, true);
      const cmd = pending.detail.launchCommands[0];
      assert.equal(cmd.credentialBindingsUnknown, true);
      assert.equal(cmd.credentialRebindError, 'credential-field-required');
      assert.deepEqual(cmd.envKeys, ['LOG_LEVEL', 'NEW_ALPHA', 'NEW_BETA']);
      assert.doesNotMatch(JSON.stringify(cmd), /synthetic-alpha-value|synthetic-beta-value/);
      assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'renamed' && b.previousEnv === 'OLD_ALPHA' && b.env === 'NEW_ALPHA' && b.credentialField === 'alpha'));
      assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'renamed' && b.previousEnv === 'OLD_BETA' && b.env === 'NEW_BETA' && b.credentialField === 'beta'));
      assert.notEqual(cmd.fingerprint, oldFp, '改名后的指纹必须变化');

      const onlyConfirmed = await host.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(onlyConfirmed.ok, false, '缺必填凭据时仅确认命令不得报告成功');
      assert.equal(onlyConfirmed.detail?.kind, 'stdio-credential-rebind-required');
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '失败的确认不得恢复挂载');
      const afterFailedConfirm = await host.tables.get('connections').get(key);
      assert.deepEqual(afterFailedConfirm.env, { LOG_LEVEL: 'info', OLD_BETA: BETA }, '失败的确认不得写入缺值的新 env');
      assert.deepEqual(afterFailedConfirm.credentialBindings, oldBindings, '失败的确认不得改写绑定快照');
      assert.equal(afterFailedConfirm.stdioLaunchFingerprint, oldFp, '失败的确认不得改写记录指纹');

      const reconfigured = await execute(host, 'configure', {
        connectorId: id, credentialValues: { alpha: ALPHA, beta: BETA },
      });
      assert.equal(reconfigured.ok, false, '绑定变化后补填凭据仍需确认新的启动配置');
      assert.equal(reconfigured.detail?.requiresManualConfirmation, true);
      assert.equal(reconfigured.detail?.launchCommands?.length, 1);
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '补填凭据后、确认新指纹前保持未挂载');
      const staged = await host.tables.get('connections').get(key);
      assert.deepEqual(staged.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA }, '补填后保存记录必须按新绑定生成 env');
      assert.deepEqual(staged.credentialBindings, newBindings);
      assert.equal(staged.stdioLaunchConfirmed, false);
      assert.equal(staged.stdioLaunchFingerprint, undefined);
      assert.notEqual(staged.enabled, false, '原本启用的连接必须保留启用意图');

      const next = reconfigured.detail.launchCommands[0];
      assert.doesNotMatch(JSON.stringify(next), /synthetic-alpha-value|synthetic-beta-value/);
      const confirmed = await host.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: next.fingerprint,
      });
      assert.equal(confirmed.ok, true, confirmed.message);
      const finalRecord = await host.tables.get('connections').get(key);
      assert.deepEqual(finalRecord.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA });
      assert.deepEqual(finalRecord.credentialBindings, newBindings);
      const entry = host.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false, '确认新指纹后必须按新绑定恢复挂载');
      assert.deepEqual(entry?.options.config.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA, NEW_BETA: BETA },
        'Host 实际收到的 env 必须含改名后的变量与对应值');
      assert.equal((await execute(host, 'status', {})).detail.items.find((row) => row.key === key).stdioGateState, undefined);
    } finally {
      for (const dispose of host.disposers.reverse()) await dispose();
    }
  }
});

test('凭据必填 R7 交换绑定：缺必填值时停用且拒绝确认，补填后按交换后的映射恢复挂载', async () => {
  for (const mode of ['api-key', 'bearer']) {
    const id = `cred-required-swap-${mode}`;
    const oldBindings = { TOKEN_A: 'alpha', TOKEN_B: 'beta' };
    const newBindings = { TOKEN_A: 'beta', TOKEN_B: 'alpha' };
    const { host, catalogUrl, key } = await setupPartialCredentialHost(id, oldBindings, { mode });
    try {
      const oldRecord = await host.tables.get('connections').get(key);
      const oldFp = oldRecord.stdioLaunchFingerprint;
      const refreshed = await refreshWithCard(host, catalogUrl, credentialCard(id, newBindings, { mode }));
      assert.equal(refreshed.ok, true, refreshed.message);
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true);
      const status = (await execute(host, 'status', {})).detail.items.find((row) => row.key === key);
      assert.equal(status.stdioGateState, 'credential-rebind-required');
      assert.equal(status.stdioCredentialRebindReason, 'credential-field-required');

      const pending = await host.webCall('stdioPendingLaunch', { key });
      assert.equal(pending.ok, true, pending.message);
      assert.equal(pending.detail?.requiresCredentialReconfigure, true);
      const cmd = pending.detail.launchCommands[0];
      assert.equal(cmd.credentialBindingsUnknown, true);
      assert.equal(cmd.credentialRebindError, 'credential-field-required');
      assert.deepEqual(cmd.envKeys, ['LOG_LEVEL', 'TOKEN_A', 'TOKEN_B']);
      assert.doesNotMatch(JSON.stringify(cmd), /synthetic-alpha-value|synthetic-beta-value/);
      assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'rebound' && b.env === 'TOKEN_A' && b.previousCredentialField === 'alpha' && b.credentialField === 'beta'));
      assert.ok(cmd.changes?.credentialBindings?.some((b) => b.kind === 'rebound' && b.env === 'TOKEN_B' && b.previousCredentialField === 'beta' && b.credentialField === 'alpha'));
      assert.notEqual(cmd.fingerprint, oldFp, '交换绑定后的指纹必须变化');

      const onlyConfirmed = await host.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(onlyConfirmed.ok, false, '缺必填凭据时仅确认命令不得报告成功');
      assert.equal(onlyConfirmed.detail?.kind, 'stdio-credential-rebind-required');
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '失败的确认不得恢复挂载');
      const afterFailedConfirm = await host.tables.get('connections').get(key);
      assert.deepEqual(afterFailedConfirm.env, { LOG_LEVEL: 'info', TOKEN_B: BETA }, '失败的确认不得写入缺值的新 env');
      assert.deepEqual(afterFailedConfirm.credentialBindings, oldBindings);
      assert.equal(afterFailedConfirm.stdioLaunchFingerprint, oldFp);

      const reconfigured = await execute(host, 'configure', {
        connectorId: id, credentialValues: { alpha: ALPHA, beta: BETA },
      });
      assert.equal(reconfigured.ok, false, '绑定变化后补填凭据仍需确认新的启动配置');
      assert.equal(reconfigured.detail?.requiresManualConfirmation, true);
      assert.equal(reconfigured.detail?.launchCommands?.length, 1);
      assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '补填凭据后、确认新指纹前保持未挂载');
      const expectedEnv = { LOG_LEVEL: 'info', TOKEN_A: BETA, TOKEN_B: ALPHA };
      const staged = await host.tables.get('connections').get(key);
      assert.deepEqual(staged.env, expectedEnv, '交换绑定后保存记录必须按最新字段映射取值');
      assert.deepEqual(staged.credentialBindings, newBindings);
      assert.equal(staged.stdioLaunchConfirmed, false);
      assert.equal(staged.stdioLaunchFingerprint, undefined);
      assert.notEqual(staged.enabled, false);

      const next = reconfigured.detail.launchCommands[0];
      assert.doesNotMatch(JSON.stringify(next), /synthetic-alpha-value|synthetic-beta-value/);
      const confirmed = await host.webCall('confirmStdioLaunch', {
        connectorId: id, serverKey: 's1', acknowledgedFingerprint: next.fingerprint,
      });
      assert.equal(confirmed.ok, true, confirmed.message);
      const finalRecord = await host.tables.get('connections').get(key);
      assert.deepEqual(finalRecord.env, expectedEnv);
      assert.deepEqual(finalRecord.credentialBindings, newBindings);
      const entry = host.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false, '确认新指纹后必须按交换后的映射恢复挂载');
      assert.deepEqual(entry?.options.config.env, expectedEnv,
        'Host 实际收到的 env 必须按最新绑定交换凭据值');
      assert.equal((await execute(host, 'status', {})).detail.items.find((row) => row.key === key).stdioGateState, undefined);
    } finally {
      for (const dispose of host.disposers.reverse()) await dispose();
    }
  }
});

test('凭据必填 R8 仍为可选的字段允许留空：改名后确认并挂载，不写入空的可选 env', async () => {
  const id = 'cred-required-optional';
  const oldBindings = { OLD_ALPHA: 'alpha', OLD_BETA: 'beta' };
  const newBindings = { NEW_ALPHA: 'alpha', NEW_BETA: 'beta' };
  const { host, catalogUrl, key } = await setupCredentialHostWithValues(id, {
    bindings: oldBindings,
    fields: credentialFields({ alphaRequired: false, betaRequired: false }),
    values: { alpha: ALPHA },
    expectedEnv: { LOG_LEVEL: 'info', OLD_ALPHA: ALPHA },
  });
  try {
    const refreshed = await refreshWithCard(host, catalogUrl, credentialCard(id, newBindings, {
      fields: credentialFields({ alphaRequired: true, betaRequired: false }),
    }));
    assert.equal(refreshed.ok, true, refreshed.message);
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '改名使确认指纹失效，旧条目须停用待确认');
    const status = (await execute(host, 'status', {})).detail.items.find((row) => row.key === key);
    assert.equal(status.stdioGateState, 'pending', '可选字段留空不应被误判为需要重新填写凭据');

    const pending = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pending.ok, true, pending.message);
    assert.ok(pending.detail?.requiresCredentialReconfigure !== true, '仍为可选的字段留空不得要求重新填写凭据');
    const cmd = pending.detail.launchCommands[0];
    assert.deepEqual(cmd.envKeys, ['LOG_LEVEL', 'NEW_ALPHA'], '可选字段留空时不得注入对应 env');
    assert.equal(cmd.credentialBindingsUnknown, undefined);
    assert.doesNotMatch(JSON.stringify(cmd), /synthetic-alpha-value|synthetic-beta-value/);
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: id, serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const stored = await host.tables.get('connections').get(key);
    assert.deepEqual(stored.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA }, '仍为可选的字段允许留空，不得写入空 env');
    assert.deepEqual(stored.credentialBindings, newBindings);
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false);
    assert.deepEqual(entry?.options.config.env, { LOG_LEVEL: 'info', NEW_ALPHA: ALPHA });
    assert.equal((await execute(host, 'status', {})).detail.items.find((row) => row.key === key).stdioGateState, undefined);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('UI 确认框展示凭据绑定变更并提供重新填写凭据入口', async () => {
  const { readFile } = await import('node:fs/promises');
  const ui = (await readFile(new URL('../ui/index.html', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const flow = ui.match(/async function confirmStdioLaunchFlow\(\{[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.ok(flow.length > 0, '必须能定位 confirmStdioLaunchFlow');
  assert.match(flow, /credentialBindings/, '确认框必须渲染凭据绑定变更');
  assert.match(flow, /cmd\.changes/, '已安装页继续确认必须读取 launchCommands 自带的 changes');
  assert.match(flow, /cmd\.credentialBindingsUnknown === true/, '绑定无法确定时必须明确提示重新填写凭据');
  assert.match(flow, /credentialRebindError === 'credential-field-required'/, '缺必填凭据时必须给出明确的重新填写提示');
  assert.match(ui, /credential-rebind-required/, '已安装页必须识别需要重新填写凭据的记录状态');
  assert.match(ui, /stdioCredentialRebindReason === 'credential-field-required'/, '已安装页必须区分缺必填凭据与绑定无法确定');
  assert.match(ui, /缺少必填凭据，连接保持未挂载/, '已安装页必须说明缺必填凭据导致保持未挂载');
  assert.match(ui, /openCredentialReconfigure\(/, '已安装页必须提供重新填写凭据入口');
  assert.match(ui, /async openCredentialReconfigure\(key\) \{[\s\S]*?openAddConnection\('manual', preset\)/, '入口必须打开凭据表单');
});
