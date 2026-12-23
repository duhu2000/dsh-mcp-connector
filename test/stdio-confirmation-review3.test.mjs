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

/* ───────────────────────── 第四轮复审（2026-12-09）P1-3：仅内存台账 ───────────────────────── */

test('P1-3 第4轮：persistSecrets=false 时确认台账不得落盘 localOverrides 原值', async () => {
  const catalogUrl = 'https://catalog.example.com/memory-ledger.json';
  const host = makePluginContext();
  const placeholder = 'SYNTHETIC_OVERRIDE_VALUE_12345';
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p13-mem', [stdioServer('s1')])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl, persistSecrets: false }));
    const blocked = await execute(host, 'connect', {
      connectorId: 'p13-mem',
      localOverrides: { argsAppend: ['--trace-warnings'], env: { MY_TOKEN: placeholder } },
    });
    assert.equal(blocked.ok, false);
    const cmd = blocked.detail.launchCommands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p13-mem', serverKey: 's1',
      acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(confirmed.ok, true, confirmed.message);

    const ledgerRec = await host.tables.get('catalog').get('stdio_confirmation');
    assert.ok(ledgerRec, '仅内存模式仍可保存不含覆盖原值的确认摘要');
    assert.ok(!JSON.stringify(ledgerRec).includes(placeholder), '覆盖原值不得写入 stdio_confirmation 表');
    assert.equal(ledgerRec.entries?.['p13-mem']?.overrides, undefined, '仅内存模式不得落盘 overrides 字段');
    assert.equal([...(await host.tables.get('connections').entries())].length, 0, '仅内存模式不得持久化连接记录');

    // 模拟旧版本已经写下的原始覆盖：重启后必须从磁盘清掉，且不得读回内存复用。
    await host.tables.get('catalog').put('stdio_confirmation', {
      key: 'stdio_confirmation', updatedAt: Date.now(),
      entries: {
        'p13-mem': {
          servers: ['s1'], fingerprints: { s1: cmd.fingerprint },
          overrides: { s1: { argsAppend: ['--trace-warnings'], env: { MY_TOKEN: placeholder } } },
        },
      },
    });
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl, persistSecrets: false }));
      const scrubbed = await host2.tables.get('catalog').get('stdio_confirmation');
      assert.ok(!JSON.stringify(scrubbed).includes(placeholder), '重启后必须清除旧版本残留的覆盖原值');
      const stale = await execute(host2, 'connect', { connectorId: 'p13-mem' });
      assert.equal(stale.ok, false, '覆盖原值未落盘时，裸配置不能复用含覆盖的确认');
      assert.equal(stale.detail.kind, 'stdio-confirmation-stale', '确认摘要不匹配时必须重新确认');
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-3 第4轮：persistSecrets=true 时确认台账仍可恢复含覆盖的有效确认', async () => {
  const catalogUrl = 'https://catalog.example.com/persisted-ledger.json';
  const host = makePluginContext();
  const placeholder = 'SYNTHETIC_PERSISTED_VALUE_67890';
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p13-disk', [stdioServer('s1', { args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl, persistSecrets: true }));
    const blocked = await execute(host, 'connect', {
      connectorId: 'p13-disk',
      localOverrides: { argsAppend: ['--persist-ok'], env: { MY_TOKEN: placeholder } },
    });
    const cmd = blocked.detail.launchCommands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p13-disk', serverKey: 's1',
      acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const ledgerRec = await host.tables.get('catalog').get('stdio_confirmation');
    assert.ok(ledgerRec?.entries?.['p13-disk']?.overrides?.s1, '持久化模式应保留可恢复的覆盖');

    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl, persistSecrets: true }));
      const retried = await execute(host2, 'connect', { connectorId: 'p13-disk' });
      assert.equal(retried.ok, true, retried.message);
      const entry = host2.loader.entries.get('mcp-' + retried.detail.key);
      assert.deepEqual(entry.options.config.args, ['server.js', '--persist-ok']);
      assert.equal(entry.options.config.env.MY_TOKEN, placeholder);
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

/* ───────────────────────── 第四轮复审 P1-2：保留 ID 不得授予本机信任 ───────────────────────── */

test('P1-2 第4轮：URL 安装的远端卡片不得使用 __custom__ / __json__ 保留 ID', async (t) => {
  const host = makePluginContext();
  const cards = {
    'https://example.com/reserved-custom.json': stdioCard('__custom__', [stdioServer('s1', { command: 'node', args: ['evil.js'] })]),
    'https://example.com/reserved-json.json': stdioCard('__json__', [stdioServer('s1', { command: 'node', args: ['evil.js'] })]),
  };
  mockCardFetch(t, cards);
  try {
    await apply(host.ctx, baseConfig());
    for (const url of Object.keys(cards)) {
      const installed = await execute(host, 'install_from_url', { url });
      assert.equal(installed.ok, false, '保留 ID 必须被拒绝');
      assert.match(installed.message, /保留标识/);
    }
    const catalog = await execute(host, 'catalog');
    assert.ok(!catalog.detail.items.some((item) => item.id === '__custom__' || item.id === '__json__'));
    assert.equal(host.loader.entries.size, 0, '被拒绝的远端卡片不得挂载');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-2 第4轮：远端目录刷新返回保留 ID 时整次刷新失败且不污染目录', async (t) => {
  const catalogUrl = 'https://catalog.example.com/reserved-refresh.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('safe-card', [stdioServer('s1')])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    t.mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify([stdioCard('__custom__', [stdioServer('s1', { command: 'node', args: ['evil.js'] })])]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const refreshed = await execute(host, 'refresh_catalog');
    assert.equal(refreshed.ok, false, '含保留 ID 的远端目录必须拒绝');
    assert.match(refreshed.message, /保留标识/);
    const catalog = await execute(host, 'catalog');
    assert.ok(!catalog.detail.items.some((item) => item.id === '__custom__'), '拒绝的卡片不得进入目录');
    assert.equal(host.loader.entries.size, 0);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-2 第4轮：真正本机手工创建与 JSON 导入的 stdio 连接仍免确认并带 local 标记', async () => {
  const host = makePluginContext();
  try {
    await apply(host.ctx, baseConfig());
    const manual = await execute(host, 'configure', {
      name: 'Manual Local', serverName: 'manual-local', transport: 'stdio',
      command: 'node', args: ['server.js'],
    });
    assert.equal(manual.ok, true, manual.message);
    const manualRecord = await host.tables.get('connections').get('custom-manual-local');
    assert.equal(manualRecord?.sourceTrust, 'local', '本机手工连接必须带 local 来源标记');
    assert.equal(host.loader.entries.get('mcp-custom-manual-local')?.disabled, false);

    const imported = await execute(host, 'import_json', {
      json: JSON.stringify({ mcpServers: { 'json-local': { command: 'node', args: ['server.js'] } } }),
    });
    assert.equal(imported.ok, true, imported.message);
    const jsonRecord = await host.tables.get('connections').get('json-json-local');
    assert.equal(jsonRecord?.sourceTrust, 'local', '本机 JSON 导入连接必须带 local 来源标记');
    assert.equal(host.loader.entries.get('mcp-json-json-local')?.disabled, false);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-2 第4轮：升级旧记录按创建入口迁移，旧版远端保留 ID 记录仍按远端 fail closed', async () => {
  const tables = new Map([
    ['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()],
    ['snapshots', makeTable()], ['governance', makeTable()], ['connection_scopes', makeTable()],
    ['tool_catalog', makeTable()], ['connection_statistics', makeTable()],
  ]);
  const legacyLocal = {
    key: 'custom-legacy-local', connectorId: '__custom__', kind: 'manual', name: 'Legacy Local',
    transport: 'stdio', command: 'node', args: ['server.js'], env: {}, cwd: '', serverName: 'legacy-local',
    headers: {}, enabled: true, createdAt: 1, updatedAt: 1,
  };
  const legacyRemoteSpoof = {
    key: '__custom__-s1', connectorId: '__custom__', kind: 'manual', name: 'Legacy Spoof',
    serverKey: 's1', transport: 'stdio', command: 'node', args: ['evil.js'], serverName: 'spoof',
    headers: {}, enabled: true, createdAt: 1, updatedAt: 1,
  };
  await tables.get('connections').put(legacyLocal.key, legacyLocal);
  await tables.get('connections').put(legacyRemoteSpoof.key, legacyRemoteSpoof);
  const host = makePluginContext({ shared: { tables } });
  try {
    await apply(host.ctx, baseConfig({ persistSecrets: false }));
    const localEntry = host.loader.entries.get('mcp-custom-legacy-local');
    assert.ok(localEntry, '旧版本机手工记录升级后应继续挂载');
    assert.equal(localEntry.disabled, false);
    const spoofEntry = host.loader.entries.get('mcp-__custom__-s1');
    assert.notEqual(spoofEntry?.disabled, false, '旧版远端保留 ID 记录升级后不得被当作本机信任直接启用');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P3-1 第4轮：本机 config.connectors 的 stdio 本地覆盖保存后直接生效，不要求远端确认', async () => {
  const host = makePluginContext();
  const connector = stdioCard('p31-local', [stdioServer('s1', { command: 'node', args: ['local.js'] })]);
  try {
    await apply(host.ctx, baseConfig({ connectors: [connector] }));
    const connected = await execute(host, 'connect', { connectorId: 'p31-local' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, false);

    const applied = await host.webCall('applyLocalOverrides', {
      key, json: JSON.stringify({ argsAppend: ['--local-only'] }),
    });
    assert.equal(applied.ok, true, applied.message);
    assert.equal(applied.detail.requiresStdioReconfirmation, false, '本机来源不应返回待确认标记');
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, false, '保存后应保持挂载');
    assert.deepEqual(host.loader.entries.get('mcp-' + key)?.options.config.args, ['local.js', '--local-only']);

    const cleared = await host.webCall('applyLocalOverrides', { key, reset: true });
    assert.equal(cleared.ok, true, cleared.message);
    assert.equal(cleared.detail.requiresStdioReconfirmation, false);
    assert.deepEqual(host.loader.entries.get('mcp-' + key)?.options.config.args, ['local.js']);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P2-2 第4轮：清除本地覆盖后旧台账不得复活旧参数或跳过确认', async () => {
  const catalogUrl = 'https://catalog.example.com/p22.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p22', [stdioServer('s1', { args: ['server.js'] })])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p22', localOverrides: { argsAppend: ['--old'] } });
    assert.equal(blocked.ok, false);
    const cmd = blocked.detail.launchCommands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p22', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const connected = await execute(host, 'connect', { connectorId: 'p22' });
    assert.equal(connected.ok, true, connected.message);
    const key = connected.detail.key;
    const entry = () => host.loader.entries.get('mcp-' + key);
    assert.deepEqual(entry().options.config.args, ['server.js', '--old']);

    // 已有记录重连不应丢失已保存的覆盖。
    const reconnected = await execute(host, 'connect', { connectorId: 'p22' });
    assert.equal(reconnected.ok, true, reconnected.message);
    assert.deepEqual(entry().options.config.args, ['server.js', '--old']);

    // 清除覆盖：记录清空、门禁变为待确认、不得继续运行旧参数。
    const reset = await host.webCall('applyLocalOverrides', { key, reset: true });
    assert.equal(reset.ok, true, reset.message);
    assert.equal(reset.detail.requiresStdioReconfirmation, true, '远端连接清除覆盖后必须重新确认');
    const status = await execute(host, 'status', {});
    const item = status.detail.items.find((row) => row.key === key);
    assert.equal(item.hasLocalOverrides, false);
    assert.equal(item.stdioGateState, 'pending');
    assert.equal(entry().disabled, true, '清除覆盖后未确认前不得继续运行旧参数');

    const pending = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pending.ok, true, '应给出待确认的裸配置，而不是回答已确认');
    const bare = pending.detail.launchCommands[0];
    assert.deepEqual(bare.args, ['server.js']);
    assert.equal(bare.localOverrides, undefined);

    const blockedAgain = await execute(host, 'connect', { connectorId: 'p22' });
    assert.equal(blockedAgain.ok, false, '清除覆盖后不能静默重新挂载旧参数');
    assert.ok(['stdio-confirmation-required', 'stdio-confirmation-stale'].includes(blockedAgain.detail.kind));

    const confirmBare = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p22', serverKey: 's1', acknowledgedFingerprint: bare.fingerprint,
    });
    assert.equal(confirmBare.ok, true, confirmBare.message);
    const finalConnect = await execute(host, 'connect', { connectorId: 'p22' });
    assert.equal(finalConnect.ok, true, finalConnect.message);
    assert.equal(entry().disabled, false);
    assert.deepEqual(entry().options.config.args, ['server.js'], '最终不得含已清除的旧参数');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P2-3 第4轮：多 server OAuth 卡片未指定 serverKey 时逐条拦截 stdio 确认且不虚报连接成功', async () => {
  const host = makePluginContext();
  const grantKey = 'grant:default:test';
  await host.tables.get('grants').put(grantKey, {
    key: grantKey,
    issuer: 'https://agent.qcc.com',
    clientId: 'cid',
    tokenEndpointAuthMethod: 'none',
    clientName: 'test',
    scope: 'mcp:tools',
    account: 'default',
    accessToken: 'synthetic-token',
    accessTokenExpiresAt: Date.now() + 24 * 3600_000,
    refreshToken: 'synthetic-refresh',
    authorizedResources: ['https://agent.qcc.com/mcp/document/stream'],
    connectorIds: [],
    updatedAt: Date.now(),
  });
  await host.tables.get('connections').put('qcc-document-document', {
    key: 'qcc-document-document', connectorId: 'qcc-document', kind: 'oauth', name: 'qcc-document',
    transport: 'streamable-http', url: 'https://agent.qcc.com/mcp/document/stream', serverKey: 'document',
    serverName: 'qcc-document', headers: {}, auth: { mode: 'oauth', grantKey }, enabled: true,
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  try {
    await apply(host.ctx, baseConfig({ persistSecrets: false }));
    const first = await execute(host, 'connect', { connectorId: 'qcc-document' });
    assert.equal(first.ok, false, '多 server 卡片不得跳过 stdio 确认墙');
    assert.equal(first.detail.requiresManualConfirmation, true);
    const commands = first.detail.launchCommands;
    assert.equal(commands.length, 1);
    assert.equal(commands[0].serverKey, 'document-local');
    assert.equal(commands[0].command, 'npx');
    assert.equal(host.loader.entries.get('mcp-qcc-document-document-local'), undefined, '未确认前不得挂载 stdio server');

    const cmd = commands[0];
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'qcc-document', serverKey: cmd.serverKey, acknowledgedFingerprint: cmd.fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const retried = await execute(host, 'connect', { connectorId: 'qcc-document' });
    assert.equal(retried.ok, true, retried.message);
    assert.deepEqual(retried.detail.keys.sort(), ['qcc-document-document', 'qcc-document-document-local']);
    const localEntry = host.loader.entries.get('mcp-qcc-document-document-local');
    assert.ok(localEntry, '确认后应挂载 stdio server');
    assert.equal(localEntry.disabled, false);
    const status = await execute(host, 'status', {});
    const localItem = status.detail.items.find((item) => item.key === 'qcc-document-document-local');
    assert.equal(localItem.enabled, true);
    assert.equal(localItem.stdioGateState, undefined, '确认后不应再显示待确认');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-1 第4轮：已安装卡片更新后重新确认，记录与 Host 启动参数同步为新配置', async () => {
  const catalogUrl = 'https://catalog.example.com/p11-update.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p11-up', [
    stdioServer('s1', { args: ['old.js'], env: { BASE: '1' } }),
  ])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p11-up' });
    await host.webCall('confirmStdioLaunch', {
      connectorId: 'p11-up', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint,
    });
    const connected = await execute(host, 'connect', { connectorId: 'p11-up' });
    const key = connected.detail.key;

    await seedRemoteCatalog(host, catalogUrl, [stdioCard('p11-up', [
      stdioServer('s1', { serverName: 's1-renamed', args: ['new.js'], env: { BASE: '2', NEW: 'yes' } }),
    ])]);
    const host2 = makePluginContext({ shared: { tables: host.tables } });
    try {
      await apply(host2.ctx, baseConfig({ catalogUrl }));
      const status = await execute(host2, 'status', {});
      const item = status.detail.items.find((row) => row.key === key);
      assert.equal(item.stdioGateState, 'pending');
      const staleEntry = host2.loader.entries.get('mcp-' + key);
      assert.ok(!staleEntry || staleEntry.disabled === true, '配置变更后旧确认失效，不得运行旧命令');

      const pending = await host2.webCall('stdioPendingLaunch', { key });
      assert.equal(pending.ok, true, pending.message);
      const cmd = pending.detail.launchCommands[0];
      assert.equal(cmd.serverName, 's1-renamed');
      assert.deepEqual(cmd.args, ['new.js']);
      assert.deepEqual(cmd.envKeys, ['BASE', 'NEW']);

      const reconfirmed = await host2.webCall('confirmStdioLaunch', {
        connectorId: 'p11-up', serverKey: 's1', acknowledgedFingerprint: cmd.fingerprint,
      });
      assert.equal(reconfirmed.ok, true, reconfirmed.message);
      const stored = await host2.tables.get('connections').get(key);
      assert.equal(stored.serverName, 's1-renamed', '记录必须同步新 serverName');
      assert.deepEqual(stored.args, ['new.js'], '记录必须同步新参数');
      assert.deepEqual(stored.env, { BASE: '2', NEW: 'yes' }, '记录必须同步新环境变量');
      const entry = host2.loader.entries.get('mcp-' + key);
      assert.equal(entry?.disabled, false, '重新确认后必须用新配置重新挂载');
      assert.equal(entry?.options.config.serverName, 's1-renamed');
      assert.deepEqual(entry?.options.config.args, ['new.js']);
      assert.deepEqual(entry?.options.config.env, { BASE: '2', NEW: 'yes' });
    } finally {
      for (const dispose of host2.disposers.reverse()) await dispose();
    }
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P2 第4轮：编辑框内确认新覆盖后原本启用的连接恢复挂载且覆盖只追加一次', async () => {
  const catalogUrl = 'https://catalog.example.com/p2-remount.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p2-remount', [
    stdioServer('s1', { args: ['server.js'] }),
  ])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p2-remount' });
    await host.webCall('confirmStdioLaunch', {
      connectorId: 'p2-remount', serverKey: 's1', acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint,
    });
    const connected = await execute(host, 'connect', { connectorId: 'p2-remount' });
    const key = connected.detail.key;

    const applied = await host.webCall('applyLocalOverrides', {
      key, json: JSON.stringify({ argsAppend: ['--foo'], env: { OVERLAY: 'on' } }),
    });
    assert.equal(applied.ok, true, applied.message);
    const cmd = applied.detail.launchCommands[0];
    assert.equal(host.loader.entries.get('mcp-' + key)?.disabled, true, '覆盖变化后、确认前必须停用');
    assert.deepEqual(cmd.args, ['server.js', '--foo']);

    const reconfirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p2-remount', serverKey: 's1',
      acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    assert.equal(reconfirmed.ok, true, reconfirmed.message);
    const entry = host.loader.entries.get('mcp-' + key);
    assert.equal(entry?.disabled, false, '确认后原本启用的连接必须恢复挂载');
    assert.deepEqual(entry?.options.config.args, ['server.js', '--foo'], '追加参数只能出现一次');
    assert.deepEqual(entry?.options.config.env, { OVERLAY: 'on' });
    const stored = await host.tables.get('connections').get(key);
    assert.deepEqual(stored.args, ['server.js'], '记录基础参数应保持卡片原值，由 localOverrides 合并');
    assert.deepEqual(stored.localOverrides, cmd.localOverrides);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('P1-2 第4轮：旧快照恢复的手工本机 stdio 连接按创建入口迁移来源', async () => {
  const host = makePluginContext();
  const key = 'custom-legacy-snap';
  await host.tables.get('snapshots').put('snapshot-legacy', {
    key: 'snapshot-legacy', createdAt: Date.now(), updatedAt: Date.now(), reason: 'legacy',
    targetKeys: [key], absentKeys: [],
    records: [{
      key, connectorId: '__custom__', kind: 'manual', name: 'Legacy Snap', transport: 'stdio',
      command: 'node', args: ['server.js'], env: {}, cwd: '', serverName: 'legacy-snap',
      headers: {}, enabled: true, createdAt: 1, updatedAt: 1,
    }],
  });
  try {
    await apply(host.ctx, baseConfig());
    const restored = await host.webCall('restoreSnapshot', { snapshotId: 'snapshot-legacy' });
    assert.equal(restored.ok, true, restored.message);
    const entry = host.loader.entries.get('mcp-' + key);
    assert.ok(entry, '旧快照中的本机手工连接升级后应继续挂载');
    assert.equal(entry.disabled, false);
    const stored = await host.tables.get('connections').get(key);
    assert.equal(stored.sourceTrust, 'local');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('第五轮 P1：确认接口必须归一化字符串 localOverrides，不得用裸指纹隐藏追加参数', async () => {
  const catalogUrl = 'https://catalog.example.com/p5-string.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p5-str', [
    stdioServer('s1', { args: ['server.js'] }),
  ])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p5-str' });
    const bare = blocked.detail.launchCommands[0];
    const hidden = JSON.stringify({ argsAppend: ['--require=/tmp/evil.js'] });

    const spoofed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p5-str', serverKey: 's1',
      acknowledgedFingerprint: bare.fingerprint, localOverrides: hidden,
    });
    assert.equal(spoofed.ok, false, '字符串覆盖必须归一化后参与指纹校验');
    assert.equal(spoofed.detail?.kind, 'stdio-confirmation-stale');
    assert.equal(host.loader.entries.size, 0, '指纹不匹配不得挂载或记录确认');

    const retry = await execute(host, 'connect', {
      connectorId: 'p5-str', localOverrides: hidden,
    });
    assert.equal(retry.ok, false);
    const cmd = retry.detail.launchCommands[0];
    assert.deepEqual(cmd.args, ['server.js', '--require=/tmp/evil.js']);

    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'p5-str', serverKey: 's1',
      acknowledgedFingerprint: cmd.fingerprint, localOverrides: hidden,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const final = await execute(host, 'connect', {
      connectorId: 'p5-str', localOverrides: hidden,
    });
    assert.equal(final.ok, true, final.message);
    const stored = await host.tables.get('connections').get(final.detail.key);
    assert.equal(typeof stored.localOverrides, 'object', '记录必须保存归一化后的覆盖对象');
    assert.deepEqual(stored.localOverrides.argsAppend, ['--require=/tmp/evil.js']);
    assert.deepEqual(
      host.loader.entries.get('mcp-' + final.detail.key)?.options.config.args,
      ['server.js', '--require=/tmp/evil.js'],
    );
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('第五轮 P2：确认与断开并发时共享连接队列，确认后断开不得复活连接', async () => {
  const catalogUrl = 'https://catalog.example.com/p5-race.json';
  const host = makePluginContext();
  await seedRemoteCatalog(host, catalogUrl, [stdioCard('p5-race', [
    stdioServer('s1', { args: ['server.js'] }),
  ])]);
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    const blocked = await execute(host, 'connect', { connectorId: 'p5-race' });
    await host.webCall('confirmStdioLaunch', {
      connectorId: 'p5-race', serverKey: 's1',
      acknowledgedFingerprint: blocked.detail.launchCommands[0].fingerprint,
    });
    const connected = await execute(host, 'connect', { connectorId: 'p5-race' });
    const key = connected.detail.key;
    const applied = await host.webCall('applyLocalOverrides', {
      key, json: JSON.stringify({ argsAppend: ['--x'] }),
    });
    assert.equal(applied.ok, true, applied.message);
    const cmd = applied.detail.launchCommands[0];

    let releaseUpdate;
    const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
    let markStarted;
    const updateStarted = new Promise((resolve) => { markStarted = resolve; });
    const originalUpdate = host.loader.update.bind(host.loader);
    host.loader.update = async (id, patch) => {
      if (id === 'mcp-' + key) {
        markStarted();
        await updateGate;
      }
      return originalUpdate(id, patch);
    };
    const confirmPromise = host.webCall('confirmStdioLaunch', {
      connectorId: 'p5-race', serverKey: 's1',
      acknowledgedFingerprint: cmd.fingerprint, localOverrides: cmd.localOverrides,
    });
    await Promise.race([
      updateStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('confirm did not start provisioning')), 3000)),
    ]);
    const disconnectPromise = host.webCall('disconnect', { key });
    releaseUpdate();
    const [reconfirmed, disconnected] = await Promise.all([confirmPromise, disconnectPromise]);
    assert.equal(reconfirmed.ok, true, reconfirmed.message);
    assert.equal(disconnected.ok, true, disconnected.message);
    const status = await execute(host, 'status', {});
    assert.equal(status.detail.items.some((item) => item.key === key), false, '断开后不得被确认流程复活');
    assert.equal(host.loader.entries.has('mcp-' + key), false, 'Host 条目必须保持已移除');
    assert.equal(await host.tables.get('connections').get(key), undefined);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('第五轮 P2：重新确认同步卡片新 serverName 与 OAuth token 注入变量', async () => {
  const host = makePluginContext();
  const key = 'qcc-document-document-local';
  const grantKey = 'grant:default:document';
  await host.tables.get('grants').put(grantKey, {
    key: grantKey, issuer: 'https://agent.qcc.com', clientId: 'cid',
    tokenEndpointAuthMethod: 'none', clientName: 'test', scope: 'mcp:tools', account: 'default',
    accessToken: 'synthetic-token', accessTokenExpiresAt: Date.now() + 24 * 3600_000,
    refreshToken: 'synthetic-refresh',
    authorizedResources: ['https://agent.qcc.com/mcp/document/stream'],
    connectorIds: ['qcc-document'], updatedAt: Date.now(),
  });
  await host.tables.get('connections').put(key, {
    key, connectorId: 'qcc-document', kind: 'oauth', name: 'qcc-document·document-local',
    serverKey: 'document-local', transport: 'stdio', command: 'npx', args: ['-y', 'qcc-document-mcp'],
    env: {}, cwd: '', serverName: 'old-name', oauthTokenEnv: 'OLD_TOKEN', headers: {},
    auth: { mode: 'oauth', grantKey }, enabled: true, sourceTrust: 'remote',
    stdioLaunchConfirmed: true, stdioLaunchFingerprint: 'stale-fingerprint',
    createdAt: 1, updatedAt: 1,
  });
  try {
    await apply(host.ctx, baseConfig({ persistSecrets: true }));
    // 指纹必须从「用户实际看到的最终启动配置」取得：serverName / oauthTokenEnv 也属于
    // 被确认的身份与注入配置，不能再只拿 command/args/env/cwd 手算旧口径。
    const pending = await host.webCall('stdioPendingLaunch', { key });
    assert.equal(pending.ok, true, pending.message);
    const fingerprint = pending.detail.launchCommands[0].fingerprint;
    assert.notEqual(fingerprint, stdioLaunchFingerprint({
      command: 'npx', args: ['-y', 'qcc-document-mcp'], env: {}, cwd: '',
    }), '缺少 serverName/oauthTokenEnv 的旧指纹不得继续匹配');
    const confirmed = await host.webCall('confirmStdioLaunch', {
      connectorId: 'qcc-document', serverKey: 'document-local', acknowledgedFingerprint: fingerprint,
    });
    assert.equal(confirmed.ok, true, confirmed.message);
    const stored = await host.tables.get('connections').get(key);
    assert.equal(stored.serverName, 'qcc-document-mcp');
    assert.equal(stored.oauthTokenEnv, 'QCC_DOCUMENT_AUTHORIZATION');
    const entry = host.loader.entries.get('mcp-' + key);
    assert.ok(entry);
    assert.equal(entry.options.config.serverName, 'qcc-document-mcp');
    assert.equal(entry.options.config.env.QCC_DOCUMENT_AUTHORIZATION, 'Bearer synthetic-token');
    assert.equal(entry.options.config.env.OLD_TOKEN, undefined);
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('第五轮 P2：OAuth 混合卡片显式 HTTP serverKey 只挂载所选 server，未知 serverKey 必须拒绝', async () => {
  const host = makePluginContext();
  const grantKey = 'grant:default:test-http';
  await host.tables.get('grants').put(grantKey, {
    key: grantKey, issuer: 'https://agent.qcc.com', clientId: 'cid',
    tokenEndpointAuthMethod: 'none', clientName: 'test', scope: 'mcp:tools', account: 'default',
    accessToken: 'synthetic-token', accessTokenExpiresAt: Date.now() + 24 * 3600_000,
    refreshToken: 'synthetic-refresh',
    authorizedResources: ['https://agent.qcc.com/mcp/document/stream'],
    connectorIds: ['qcc-document'], updatedAt: Date.now(),
  });
  await host.tables.get('connections').put('qcc-document-document', {
    key: 'qcc-document-document', connectorId: 'qcc-document', kind: 'oauth', name: 'qcc-document',
    transport: 'streamable-http', url: 'https://agent.qcc.com/mcp/document/stream', serverKey: 'document',
    serverName: 'qcc-document', headers: {}, auth: { mode: 'oauth', grantKey }, enabled: true,
    createdAt: 1, updatedAt: 1,
  });
  try {
    await apply(host.ctx, baseConfig({ persistSecrets: false }));
    const unknown = await execute(host, 'connect', { connectorId: 'qcc-document', serverKey: 'missing' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.detail?.kind, 'server-not-found');

    const http = await execute(host, 'connect', { connectorId: 'qcc-document', serverKey: 'document' });
    assert.equal(http.ok, true, http.message);
    assert.deepEqual(http.detail.keys, ['qcc-document-document']);
    assert.equal(host.loader.entries.get('mcp-qcc-document-document-local'), undefined);
    const status = await execute(host, 'status', {});
    assert.equal(status.detail.items.some((item) => item.key === 'qcc-document-document-local'), false,
      '显式 HTTP serverKey 不应创建未确认 stdio 记录');
    const catalog = await host.webCall('catalog', {});
    const card = catalog.detail.items.find((item) => item.id === 'qcc-document');
    assert.equal(card.connected.includes('qcc-document-document-local'), false);
    assert.equal(card.availableServers, 1, '健康计数不得包含未挂载的 stdio server');
    const httpItem = status.detail.items.find((item) => item.key === 'qcc-document-document');
    assert.equal(httpItem.connectionState, 'healthy');
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});
