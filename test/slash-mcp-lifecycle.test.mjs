import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { parseSlashInput, registerSlashMcp } from '../lib/slash-mcp.js';

function createSessionHost(initialNames) {
  let names = [...initialNames];
  const guards = new Set();
  const listeners = new Map();
  const agents = [];
  const emit = (event, payload = {}) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  const ctx = { tools: {
    definitions() { return names.map((name) => ({ name })); },
    guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    restrict() {},
  } };
  const agentCtx = {
    agents: { list: () => [...agents] },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event).delete(listener);
    },
  };
  function makeAgent(id) {
    const restrictions = new Set();
    const agent = { id, workspaceId: 'ws-1', restrictions, ctx: { tools: {
      restrict({ deny }) {
        const layer = new Set(deny);
        restrictions.add(layer);
        return () => restrictions.delete(layer);
      },
    } } };
    agents.push(agent);
    return agent;
  }
  return { ctx, agentCtx, guards, emit, makeAgent, setNames(next) { names = [...next]; emit('tools/change'); } };
}

function activateTool(controller, agent, connectionKey, publicNames, ttlMinutes = 30) {
  const input = { connectionKey, publicNames, ttlMinutes };
  const plan = controller.previewActivation(agent, input);
  return controller.activate(agent, { ...input, expectedRevision: plan.baseRevision, confirmed: true });
}

const crmRecord = () => ({ key: 'k-crm', name: 'CRM', serverName: 'crm', enabled: true, injectionMode: 'session' });

test('session-injection: checkLazyActivationBlock fails closed for object and throwing guards', () => {
  const host = createSessionHost(['mcp__crm__read']);
  const agent = host.makeAgent('A');
  let mode = 'allow';
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [crmRecord()],
    checkLazyActivationBlock: () => {
      if (mode === 'block') return { reason: 'cold-start', message: '冷启动中，暂不能激活' };
      if (mode === 'throw') throw new Error('boom');
      return null;
    },
  });
  controller.mountAgents(host.agentCtx);
  try {
    const input = { connectionKey: 'k-crm', publicNames: ['mcp__crm__read'], ttlMinutes: 30 };
    mode = 'block';
    assert.throws(() => controller.previewActivation(agent, input), /冷启动中，暂不能激活/);
    const blocked = controller.activationAvailabilityMany(agent, [input])[0];
    assert.equal(blocked.activatable, false);
    assert.equal(blocked.unavailableReason, 'cold-start');
    assert.equal(blocked.hostObserved, true);
    assert.throws(() => controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true }), /冷启动中，暂不能激活/);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 0);
    mode = 'throw';
    assert.throws(() => controller.previewActivation(agent, input), /冷启动安全校验失败/);
    const guarded = controller.activationAvailabilityMany(agent, [input])[0];
    assert.equal(guarded.activatable, false);
    assert.equal(guarded.unavailableReason, 'lazy-guard-error');
    assert.throws(() => controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true }), /冷启动安全校验失败/);
    mode = 'allow';
    const res = activateTool(controller, agent, 'k-crm', ['mcp__crm__read']);
    assert.equal(res.activeCount, 1);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 1);
  } finally { controller.dispose(); }
});

test('session-injection: countActiveSessionsForConnection tracks agents, expiry, deactivate and dispose', () => {
  let time = 1_000_000;
  const host = createSessionHost(['mcp__crm__read', 'mcp__crm__write']);
  const a = host.makeAgent('A');
  const b = host.makeAgent('B');
  const events = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [crmRecord()],
    now: () => time,
    onConsumersChanged: (key) => events.push(key),
  });
  controller.mountAgents(host.agentCtx);
  try {
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 0);
    assert.equal(controller.countActiveSessionsForConnection('other'), 0);
    activateTool(controller, a, 'k-crm', ['mcp__crm__read', 'mcp__crm__write']);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 1);
    assert.ok(events.includes('k-crm'));
    activateTool(controller, b, 'k-crm', ['mcp__crm__read']);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 2);
    // Two tools held by the same Agent still count as one session.
    activateTool(controller, a, 'k-crm', ['mcp__crm__read', 'mcp__crm__write']);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 2);
    // Expiry purges grants on read without leaving stale counts.
    time += 31 * 60_000;
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 0);
    events.length = 0;
    activateTool(controller, a, 'k-crm', ['mcp__crm__read']);
    activateTool(controller, b, 'k-crm', ['mcp__crm__read']);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 2);
    const de = controller.deactivate(a, {
      expectedRevision: controller.status(a).revision,
      connectionKey: 'k-crm',
    });
    assert.equal(de.changed, true);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 1);
    assert.ok(events.includes('k-crm'));
    host.emit('agent/disposed', { agent: b });
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 0);
    activateTool(controller, a, 'k-crm', ['mcp__crm__read']);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 1);
    events.length = 0;
    controller.dispose();
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), null);
    assert.ok(events.includes('k-crm'));
  } finally { controller.dispose(); }
});

test('session-injection: throwing onConsumersChanged never breaks grant commit', () => {
  const host = createSessionHost(['mcp__crm__read']);
  const agent = host.makeAgent('A');
  let calls = 0;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [crmRecord()],
    onConsumersChanged: () => { calls += 1; throw new Error('consumer failed'); },
  });
  controller.mountAgents(host.agentCtx);
  try {
    assert.doesNotThrow(() => activateTool(controller, agent, 'k-crm', ['mcp__crm__read']));
    assert.equal(controller.status(agent).activeCount, 1);
    assert.ok(calls >= 1);
    assert.equal(controller.countActiveSessionsForConnection('k-crm'), 1);
  } finally { assert.doesNotThrow(() => controller.dispose()); }
});

function createLifecycleHarness({ records = [], toolNames = [], groups = [], hooks = {} } = {}) {
  const registered = new Map();
  const agent = { id: 'agent-1', workspaceId: 'ws-1', ctx: { tools: { restrict: () => () => {} } } };
  const ctx = {
    tools: {
      definitions: () => toolNames.map((name) => ({ name })),
      guard: () => () => {},
      restrict: () => () => {},
    },
    inject(deps, callback) {
      if (!deps.includes('commands')) return () => {};
      const dispose = callback({ commands: { register(def) { registered.set(def.name, def); return () => registered.delete(def.name); } } });
      return typeof dispose === 'function' ? dispose : () => {};
    },
  };
  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    isRecordVisible: () => true,
    isToolAllowed: () => true,
  });
  sessionInjection.mountAgents({ agents: { list: () => [agent] }, on: () => () => {} });
  const disposeSlash = registerSlashMcp(ctx, {
    getRecords: () => records,
    getDomainGroups: () => groups,
    sessionInjection,
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    ...hooks,
  });
  return {
    agent, sessionInjection, registered,
    async run(line) {
      const cmd = registered.get('mcp');
      assert.ok(cmd, '/mcp command should be registered');
      const raw = line.startsWith('/mcp') ? line.slice(4) : line;
      return cmd.handler({ rawInput: raw, agent });
    },
    dispose() { disposeSlash(); sessionInjection.dispose(); },
  };
}

test('slash-mcp: a stop without exit proof cannot advertise dormancy or wake again', async () => {
  const record = { ...crmRecord(), transport: 'stdio', processMode: 'on-demand' };
  let starts = 0;
  const controller = createLazySpawnController({
    getLatestRecord: () => record,
    getAllRecords: () => [record],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isStdioConfirmed: () => true,
    readRegisteredTools: () => ({ supported: true, tools: [{ name: 'read' }] }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    provisionRecord: async () => { starts += 1; return { status: 'mounted' }; },
  });
  const harness = createLifecycleHarness({
    records: [record],
    toolNames: ['mcp__crm__read'],
    hooks: {
      stopConnection: controller.stop,
      getLifecycleStatus: controller.getStatusView,
      ensureWoken: controller.wake,
    },
  });
  try {
    assert.equal((await controller.wake(record, { agent: harness.agent })).ok, true);
    const stop = await harness.run('/mcp stop crm');
    assert.match(stop.text, /进程退出未验证/);
    const list = await harness.run('/mcp');
    assert.match(list.text, /stop-unconfirmed/);
    assert.doesNotMatch(stop.text + list.text, /休眠|0\s*进程|已释放进程/);
    const add = await harness.run('/mcp add crm');
    assert.match(add.text, /stop-unconfirmed/);
    assert.equal(starts, 1);
  } finally {
    harness.dispose();
    controller.dispose();
  }
});

test('slash-mcp: /mcp add wakes sleeping session connections and isolates per-target wake failures', async () => {
  const records = [
    { key: 'k-crm', name: 'CRM', serverName: 'crm', enabled: true, injectionMode: 'session' },
    { key: 'k-skip', name: 'Skip', serverName: 'skip', enabled: true, injectionMode: 'session' },
    { key: 'k-docs', name: 'Docs', serverName: 'docs', enabled: true, injectionMode: 'session' },
    { key: 'k-bad', name: 'Bad', serverName: 'bad', enabled: true, injectionMode: 'session' },
  ];
  const toolNames = ['mcp__crm__read', 'mcp__skip__ping', 'mcp__docs__search', 'mcp__bad__x'];
  const wakeCalls = [];
  const harness = createLifecycleHarness({
    records, toolNames,
    groups: [{ alias: '@grp', servers: ['crm', 'skip', 'docs', 'bad'] }],
    hooks: {
      ensureWoken: async (record, options) => {
        wakeCalls.push({ serverName: record.serverName, options });
        if (record.serverName === 'docs') return { ok: false, reason: '启动超时' };
        if (record.serverName === 'bad') throw new Error('spawn ENOENT');
        if (record.serverName === 'skip') return { skipped: true };
        return { ok: true };
      },
    },
  });
  try {
    const res = await harness.run('/mcp add @grp');
    assert.equal(res.kind, 'success');
    assert.ok(res.text.includes('已为当前会话激活：crm(1工具), skip(1工具)'), res.text);
    assert.ok(res.text.includes('✗ Docs 启动失败：启动超时'), res.text);
    assert.ok(res.text.includes('✗ Bad 启动失败：spawn ENOENT'), res.text);
    assert.deepEqual(wakeCalls.map((call) => call.serverName), ['crm', 'skip', 'docs', 'bad']);
    assert.equal(wakeCalls[0].options.agent.id, 'agent-1');
    // A failing target never rolls back or stops the peers that already woke.
    assert.deepEqual(
      harness.sessionInjection.status(harness.agent).active.map((item) => item.publicName).sort(),
      ['mcp__crm__read', 'mcp__skip__ping'],
    );
  } finally { harness.dispose(); }
});

test('slash-mcp: /mcp stop calls stopConnection, reports blocked results honestly, and honors quoted "stop"', async () => {
  const records = [
    { key: 'k-crm', name: 'CRM', serverName: 'crm', enabled: true, injectionMode: 'session' },
    { key: 'k-docs', name: 'Docs', serverName: 'docs', enabled: true, injectionMode: 'session' },
    { key: 'k-stop', name: 'Stop', serverName: 'stop', enabled: true, injectionMode: 'session' },
  ];
  const toolNames = ['mcp__crm__read', 'mcp__docs__search', 'mcp__stop__run'];
  const stopCalls = [];
  const harness = createLifecycleHarness({
    records, toolNames,
    hooks: {
      stopConnection: async (record, options) => {
        stopCalls.push({ serverName: record.serverName, options });
        if (record.serverName === 'docs') return { ok: false, reason: '仍有 2 个活跃会话' };
        return { ok: true, verified: true, processReleased: true };
      },
    },
  });
  try {
    assert.equal(parseSlashInput('stop crm').action, 'stop');
    assert.deepEqual(parseSlashInput('"stop"'), { action: 'activate', targets: [{ value: 'stop', quoted: true }] });
    const mixed = await harness.run('/mcp stop crm docs');
    assert.equal(mixed.kind, 'success');
    assert.ok(mixed.text.includes('✓ CRM 已停止并休眠（已释放进程）'), mixed.text);
    assert.ok(mixed.text.includes('✗ Docs 未停止：仍有 2 个活跃会话'), mixed.text);
    assert.deepEqual(stopCalls.map((call) => call.serverName), ['crm', 'docs']);
    assert.deepEqual(stopCalls[0].options, { reason: 'manual' });
    const blocked = await harness.run('/mcp stop docs');
    assert.equal(blocked.kind, 'error');
    assert.ok(blocked.text.includes('✗ Docs 未停止：仍有 2 个活跃会话'), blocked.text);
    const beforeQuoted = stopCalls.length;
    const quoted = await harness.run('/mcp "stop"');
    assert.equal(quoted.kind, 'success', quoted.text);
    assert.ok(quoted.text.includes('stop(1工具)'), quoted.text);
    assert.equal(stopCalls.length, beforeQuoted);
    assert.deepEqual(
      harness.sessionInjection.status(harness.agent).active.map((item) => item.publicName),
      ['mcp__stop__run'],
    );
    const missing = await harness.run('/mcp stop');
    assert.equal(missing.kind, 'error');
    assert.ok(missing.text.includes('未指定要停止的目标'), missing.text);
    const ghost = await harness.run('/mcp stop server:ghost');
    assert.equal(ghost.kind, 'error');
    assert.ok(ghost.text.includes('✗ ghost 未停止：未找到连接'), ghost.text);
  } finally { harness.dispose(); }

  const noHook = createLifecycleHarness({ records, toolNames });
  try {
    const res = await noHook.run('/mcp stop crm');
    assert.equal(res.kind, 'error');
    assert.ok(res.text.includes('未配置进程停止接口'), res.text);
    // Without lifecycle hooks the rest of /mcp keeps working unchanged.
    const list = await noHook.run('/mcp');
    assert.equal(list.kind, 'success');
    assert.ok(!list.text.includes('[常驻]') && !list.text.includes('[休眠·0进程]') && !list.text.includes('[运行中'), list.text);
    const add = await noHook.run('/mcp add crm');
    assert.equal(add.kind, 'success', add.text);
  } finally { noHook.dispose(); }
});

test('slash-mcp: /mcp drop notifies onConsumersChanged after revoking', async () => {
  const notifications = [];
  const harness = createLifecycleHarness({
    records: [crmRecord()],
    toolNames: ['mcp__crm__read'],
    hooks: { onConsumersChanged: (key) => notifications.push(key) },
  });
  try {
    const add = await harness.run('/mcp add crm');
    assert.equal(add.kind, 'success', add.text);
    notifications.length = 0;
    const dropOne = await harness.run('/mcp drop crm');
    assert.equal(dropOne.kind, 'success', dropOne.text);
    assert.deepEqual(notifications, ['k-crm']);
    notifications.length = 0;
    const dropEmpty = await harness.run('/mcp drop');
    assert.equal(dropEmpty.kind, 'success');
    assert.deepEqual(notifications, []);
    await harness.run('/mcp add crm');
    notifications.length = 0;
    const dropAll = await harness.run('/mcp drop');
    assert.equal(dropAll.kind, 'success', dropAll.text);
    assert.deepEqual(notifications, ['k-crm']);
  } finally { harness.dispose(); }
});

test('slash-mcp: /mcp status renders all lifecycle badges alongside injection mode', async () => {
  const names = ['persist', 'deferred', 'dormant', 'waking', 'active', 'idle', 'blocked', 'unknown'];
  const records = names.map((serverName) => ({
    key: 'k-' + serverName, name: serverName.toUpperCase(), serverName,
    enabled: true, injectionMode: 'session',
  }));
  const statuses = {
    persist: { processMode: 'persistent' },
    deferred: { state: 'deferred' },
    dormant: { dormant: true, state: 'running', activeSessions: 0 },
    waking: { state: 'waking' },
    active: { state: 'running', activeSessions: 2 },
    idle: { state: 'running', activeSessions: 0 },
    blocked: { state: 'failed', lastBlockReason: '活跃会话未到期' },
    unknown: {},
  };
  const harness = createLifecycleHarness({
    records,
    hooks: { getLifecycleStatus: async (record) => statuses[record.serverName] },
  });
  try {
    const list = await harness.run('/mcp');
    assert.equal(list.kind, 'success', list.text);
    const expectations = [
      '[会话·未开] [常驻] server:persist',
      '[会话·未开] [休眠·0进程] server:deferred',
      '[会话·未开] [休眠·0进程] server:dormant',
      '[会话·未开] [启动中] server:waking',
      '[会话·未开] [运行中·2会话] server:active',
      '[会话·未开] [运行中] server:idle',
      '[会话·未开] [未知/拒绝回收: 活跃会话未到期] server:blocked',
      '[会话·未开] [未知/拒绝回收: unknown] server:unknown',
    ];
    for (const expected of expectations) assert.ok(list.text.includes(expected), expected + ' not found in: ' + list.text);
  } finally { harness.dispose(); }
});

test('astra regression: pure-read count, dormant availability, mounted/persistent-failed badges, and honest HTTP stop', async () => {
  const host = createSessionHost(['mcp__srv__a']);
  const agent = host.makeAgent('a1');
  let tNow = 1000;
  const ctrl = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'k1', serverName: 'srv', name: 'srv', enabled: true, injectionMode: 'session' }],
    workspaceIdForAgent: () => 'ws-1',
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    now: () => tNow,
  });
  const disposeMount = ctrl.mountAgents(host.agentCtx);
  const st0 = ctrl.status(agent);
  ctrl.activate(agent, { connectionKey: 'k1', publicNames: ['mcp__srv__a'], ttlMinutes: 1, expectedRevision: st0.revision, confirmed: true });
  tNow += 2 * 60_000;
  assert.equal(ctrl.countActiveSessionsForConnection('k1'), 0);
  // Pure read must NOT have deleted the expired record or bumped revision yet
  const stBeforePurge = ctrl.status(agent);
  assert.equal(stBeforePurge.activeCount, 0);
  disposeMount();
  ctrl.dispose();

  const host2 = createSessionHost([]);
  const ctrl2 = createSessionToolInjectionController(host2.ctx, {
    getRecords: () => [{ key: 'k2', serverName: 'dorm', name: 'dorm', enabled: true, injectionMode: 'session' }],
    workspaceIdForAgent: () => 'ws-1',
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    checkLazyActivationBlock: () => ({ reason: 'connection-deferred', message: 'dormant' }),
  });
  const dispose2 = ctrl2.mountAgents(host2.agentCtx);
  const avail = ctrl2.activationAvailabilityMany(agent, [{ connectionKey: 'k2', publicNames: ['mcp__dorm__x'] }]);
  dispose2();
  assert.equal(avail[0].unavailableReason, 'connection-deferred');
  ctrl2.dispose();

  // Slash badges: mounted/ready show 运行中, persistent+failed MUST NOT mask failure, HTTP stop says 已解除挂载, wake always re-reads tools
  let handler = null;
  let reads = 0;
  const ctx = {
    tools: {
      definitions: () => {
        reads += 1;
        return reads <= 1 ? [{ name: 'mcp__m1__old' }] : [{ name: 'mcp__m1__old' }, { name: 'mcp__m1__new' }];
      },
    },
    inject: (_deps, fn) => fn({ commands: { register: (def) => { handler = def.handler; return () => {}; } } }),
  };
  const recs = [
    { key: 'm1', serverName: 'm1', name: 'm1', enabled: true, injectionMode: 'session' },
    { key: 'p1', serverName: 'p1', name: 'p1', enabled: true, injectionMode: 'always' },
  ];
  const activated = [];
  const dispose = registerSlashMcp(ctx, {
    getRecords: () => recs,
    getDescriptors: () => [],
    sessionInjection: {
      status: () => ({ revision: 0, activeCount: 0, active: [] }),
      activate: (_a, args) => { activated.push(args.publicNames); },
      deactivate: () => ({ changed: false, activeCount: 0 }),
    },
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    ensureWoken: async () => ({ ok: true }),
    getLifecycleStatus: (r) => r.key === 'm1'
      ? { processMode: 'on-demand', state: 'mounted', activeSessions: 2 }
      : { processMode: 'persistent', state: 'failed', lastBlockReason: 'boom' },
    stopConnection: async () => ({ ok: true, processReleased: false }),
  });
  const listRes = await handler({ rawInput: '', agent });
  assert.match(listRes.text, /\[运行中·2会话\]/);
  assert.doesNotMatch(listRes.text, /mounted/);
  assert.match(listRes.text, /\[未知\/拒绝回收: boom\]/);
  const stopRes = await handler({ rawInput: 'stop server:m1', agent });
  assert.match(stopRes.text, /已解除挂载/);
  assert.doesNotMatch(stopRes.text, /已释放进程/);
  // Reset reads so add sees 1 tool before wake and 2 tools after wake
  reads = 0;
  await handler({ rawInput: 'add server:m1', agent });
  assert.deepEqual(activated[0], ['mcp__m1__new', 'mcp__m1__old']);
  dispose();
});
