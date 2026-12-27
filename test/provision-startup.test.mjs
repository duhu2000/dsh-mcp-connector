import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bindClientLifetime, buildEntryConfig, provision } from '../lib/mcp-provision.js';

const guard = fileURLToPath(new URL('../lib/stdio-startup-guard.js', import.meta.url));
const record = { key: 'json-fixture', serverName: 'fixture', transport: 'stdio', command: 'fixture-node', args: ['server.js', '--flag'], cwd: '/fixture-workspace', env: { TEST_TOKEN: 'synthetic-token' }, enabled: true };

test('restored stdio entries bound startup work without changing the saved connection', () => {
  const original = structuredClone(record);
  const entry = buildEntryConfig(record, new Map(), { startupRequestTimeoutMs: 800 });
  assert.equal(entry.command, process.execPath);
  assert.deepEqual(entry.args, [guard, '--timeout-ms', '800', '--', record.command, ...record.args]);
  assert.equal(entry.cwd, record.cwd);
  // 显式声明的 env 原样保留；另加内部标记让守卫区分「继承值 vs 连接级显式值」。
  assert.equal(entry.env.TEST_TOKEN, record.env.TEST_TOKEN);
  assert.equal(entry.env.DSH_STDIO_EXPLICIT_ENV, 'TEST_TOKEN');
  assert.equal(entry.failOnStartupError, false);
  assert.deepEqual(record, original);
});

test('normal and strict provisioning preserve their existing transport contract', () => {
  for (const failOnStartupError of [false, true]) {
    const entry = buildEntryConfig(record, new Map(), { failOnStartupError });
    assert.equal(entry.command, record.command);
    assert.deepEqual(entry.args, record.args);
    assert.equal(entry.failOnStartupError, failOnStartupError);
  }
});

test('HTTP records do not acquire a stdio wrapper', () => {
  const entry = buildEntryConfig({ transport: 'streamable-http', serverName: 'remote', url: 'https://mcp.example.invalid', headers: { Authorization: 'synthetic' } }, new Map(), { startupRequestTimeoutMs: 800 });
  assert.equal(entry.command, undefined);
  assert.equal(entry.args, undefined);
  assert.equal(entry.url, 'https://mcp.example.invalid');
});

test('provision forwards the startup guard to the actual loader entry and keeps enabled state', async () => {
  let created;
  const ctx = { loader: { resolve() { throw new Error('missing'); }, async create(entry) { created = entry; } } };
  await provision(ctx, { entryPrefix: 'mcp' }, record, new Map(), { startupRequestTimeoutMs: 800 });
  assert.equal(created.id, 'mcp-json-fixture');
  assert.equal(created.disabled, false);
  assert.equal(created.config.args[0], guard);
});

test('adopting a restricted stdio client binds its lifetime before starting the sanitized final configuration', async () => {
  const id = 'mcp-json-fixture';
  const entry = { options: { name: '@deepseek-ai/dsh-mcp-client', inject: ['loader'],
    config: { transport: 'stdio', env: { OLD: 'obsolete' } } } };
  const updates = [];
  let dispose, removed;
  const ctx = {
    provide() {},
    effect(fn) { dispose = fn(); },
    loader: {
      resolve: key => key === id ? entry : undefined,
      async update(key, patch) {
        assert.equal(key, id);
        updates.push(patch);
        Object.assign(entry.options, patch);
      },
      async remove(key) { removed = key; },
    },
  };
  const lifetime = bindClientLifetime(ctx, console);
  const options = { lifetime, startupRequestTimeoutMs: 800 };
  const restricted = {
    ...record, connectorId: 'market-stdio', serverName: 'a'.repeat(32),
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['synthetic-session'] },
    localOverrides: { argsAppend: ['--extra'], env: { Node_Options: 'discard', MODE: 'read' } },
  };
  const mount = row => provision(ctx, { entryPrefix: 'mcp' }, row, new Map(), options);
  await assert.rejects(mount({ ...restricted, serverName: restricted.serverName + 'x' }), /serverName.*32/);
  assert.equal(updates.length, 0);
  assert.equal(lifetime.ids.size, 0);
  assert.equal(await mount(restricted), id);
  assert.deepEqual(updates[0], { disabled: true, inject: { loader: null, [lifetime.name]: null } });
  assert.equal(updates[1].disabled, false);
  const { config } = updates[1];
  assert.equal(config.serverName, restricted.serverName);
  assert.deepEqual(config.args, [guard, '--timeout-ms', '800', '--', record.command, ...record.args, '--extra']);
  assert.deepEqual(config.env, { TEST_TOKEN: record.env.TEST_TOKEN, MODE: 'read', DSH_STDIO_EXPLICIT_ENV: 'TEST_TOKEN,MODE' });
  assert.ok(!JSON.stringify(config).includes('synthetic-session'));
  await dispose();
  assert.equal(removed, id);
  await assert.rejects(mount(restricted), /unloaded/);
  assert.equal(updates.length, 2);
});

test('guarded OAuth stdio tokens remain runtime-only and request budgets fail closed', () => {
  const oauth = { ...record, auth: { mode: 'oauth', grantKey: 'synthetic-grant' }, oauthTokenEnv: 'MCP_TOKEN' };
  const entry = buildEntryConfig(oauth, new Map([['synthetic-grant', { accessToken: 'synthetic-access' }]]), { startupRequestTimeoutMs: 800 });
  assert.equal(entry.env.MCP_TOKEN, 'Bearer synthetic-access');
  assert.equal(oauth.env.MCP_TOKEN, undefined);
  for (const timeout of [0, 99, Infinity, 2_147_483_648]) assert.throws(() => buildEntryConfig(record, new Map(), { startupRequestTimeoutMs: timeout }), RangeError);
});

test('desktop hosts start the guard as Node without leaking the switch to the server', () => {
  const original = structuredClone(record);
  process.versions.electron = '44.0.0';
  try {
    const guarded = buildEntryConfig(record, new Map(), { startupRequestTimeoutMs: 800 });
    assert.equal(guarded.command, process.execPath);
    assert.equal(guarded.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(guarded.env.TEST_TOKEN, 'synthetic-token');
    assert.notEqual(guarded.env, record.env);
    // 未加 guard 的路径不需要该变量，避免把它交给用户配置的 server
    assert.equal(buildEntryConfig(record, new Map(), {}).env.ELECTRON_RUN_AS_NODE, undefined);
    assert.deepEqual(record, original);
  } finally {
    delete process.versions.electron;
  }
  // CLI 宿主（node 进程）行为不变
  const cli = buildEntryConfig(record, new Map(), { startupRequestTimeoutMs: 800 });
  assert.equal(cli.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cli.env.TEST_TOKEN, record.env.TEST_TOKEN);
  assert.equal(cli.env.DSH_STDIO_EXPLICIT_ENV, 'TEST_TOKEN');
});

test('危险加载器变量在交给 loader 之前就被剥离（策略前移到进程启动前）', () => {
  // 复审 P2-3：守卫是独立子进程，先带着 NODE_OPTIONS / LD_PRELOAD 启动守卫、再在守卫内部剥离，
  // 危险变量已经进入守卫进程的运行时环境，等于「先污染再清理」。
  // 现在统一在 buildEntryConfig（所有启动路径的唯一入口）净化，守卫侧仍会再判一次做双保险。
  const explicit = {
    ...record,
    env: {
      ...record.env,
      PYTHONPATH: '/opt/custom-python',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      BASH_ENV: '/tmp/evil.sh',
    },
  };
  const entry = buildEntryConfig(explicit, new Map(), { startupRequestTimeoutMs: 800 });
  // 危险键根本不会出现在交给 loader 的 env 里（守卫进程也拿不到）。
  for (const key of ['PYTHONPATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV']) {
    assert.equal(entry.env[key], undefined, key + ' 不得进入启动 env');
    assert.equal(entry.env.DSH_STDIO_EXPLICIT_ENV.includes(key), false, key + ' 不得被列为豁免键');
  }
  // 普通业务变量（连接级显式声明）仍然保留。
  assert.equal(entry.env.TEST_TOKEN, record.env.TEST_TOKEN);
  assert.equal(entry.env.DSH_STDIO_EXPLICIT_ENV, 'TEST_TOKEN');
});

test('未经启动守卫的路径（首次连接 / 运行中重连）同样执行环境策略', () => {
  // startupRequestTimeoutMs 未定义时不套守卫，直接把 record.command 交给 loader；
  // 这条路径此前完全不经过守卫，危险变量会直接进入真实 server 进程。
  const explicit = {
    ...record,
    env: { ...record.env, NODE_OPTIONS: '--require=/tmp/evil.js', LD_PRELOAD: '/tmp/evil.so' },
  };
  const entry = buildEntryConfig(explicit, new Map());
  assert.equal(entry.command, record.command, '未套守卫时应直接执行原命令');
  assert.equal(entry.env.NODE_OPTIONS, undefined);
  assert.equal(entry.env.LD_PRELOAD, undefined);
  assert.equal(entry.env.TEST_TOKEN, record.env.TEST_TOKEN);
});

test('本地参数覆盖里的危险 env 也在启动前被剥离（确认后改覆盖不能绕过）', () => {
  const withOverrides = {
    ...record,
    // 本地参数覆盖只对「无凭据的市场 stdio 连接」开放（supportsLocalOverrides 的门槛）。
    connectorId: 'market-stdio',
    auth: undefined,
    localOverrides: { env: { NODE_OPTIONS: '--require=/tmp/evil.js' } },
  };
  const entry = buildEntryConfig(withOverrides, new Map(), { startupRequestTimeoutMs: 800 });
  assert.equal(entry.env.NODE_OPTIONS, undefined, 'localOverrides 注入的危险变量不得进入启动 env');
  assert.equal(entry.env.TEST_TOKEN, record.env.TEST_TOKEN);
});
