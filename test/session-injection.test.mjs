import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionToolInjectionController,
  normalizeInjectionMode,
} from '../lib/session-injection.js';
import { isSessionAllowed } from '../lib/session-allowlist.js';
import { publicToolName } from '../lib/governance.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sessionHost(initialNames) {
  let names = [...initialNames];
  let definitionsCalls = 0;
  const guards = new Set();
  const listeners = new Map();
  const agents = [];
  const emit = (event, payload = {}) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  const ctx = { tools: {
    definitions() { definitionsCalls += 1; return names.map((name) => ({ name })); },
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
  function makeAgent(id, workspaceId = 'workspace-a') {
    const restrictions = new Set();
    const agent = { id, workspaceId, restrictions, ctx: { tools: {
      restrict({ deny }) {
        const layer = new Set(deny);
        restrictions.add(layer);
        return () => restrictions.delete(layer);
      },
    } } };
    agents.push(agent);
    return agent;
  }
  return {
    ctx, agentCtx, agents, guards, emit, makeAgent,
    denied(agent) { return new Set([...agent.restrictions].flatMap((layer) => [...layer])); },
    setNames(next) { names = [...next]; emit('tools/change'); },
    get definitionsCalls() { return definitionsCalls; },
    resetDefinitionsCalls() { definitionsCalls = 0; },
  };
}

test('empty allowlists deny long tool names at every supported length and stale truncated aliases', () => {
  const records = Array.from({ length: 32 }, (_, i) => 's'.repeat(i + 1)).concat(['x'.repeat(45), 'x'.repeat(46), 'y'.repeat(55), 'z'.repeat(63)])
    .map(serverName => ({ key: serverName, serverName, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } }));
  const names = records.map(({ serverName }) => publicToolName(serverName, 'tool'.repeat(32)));
  const other = 'mcp__other__lookup';
  const host = sessionHost([...names, other]);
  const agent = host.makeAgent('A');
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => records });
  controller.mountAgents(host.agentCtx);
  try {
    const [guard] = host.guards;
    for (const [index, name] of names.entries()) {
      assert.equal(name.length, 64);
      // At 45 the hash separator supplies the second underscore.
      const serverName = records[index].serverName;
      assert.equal(name.startsWith('mcp__' + serverName + '__'), serverName.length <= 45);
      assert.ok(host.denied(agent).has(name), name);
      assert.ok(guard({ name, agent }), name);
    }
    assert.equal(host.denied(agent).has(other), false);
    assert.ok(!guard({ name: other, agent }));
  } finally { controller.dispose(); }
});

test('injectionMode 旧连接默认 always，未知值拒绝', () => {
  assert.equal(normalizeInjectionMode(), 'always');
  assert.equal(normalizeInjectionMode('session'), 'session');
  assert.equal(normalizeInjectionMode('session-allowlist'), 'session-allowlist');
  for (const mode of ['keyword', null, '', false]) assert.throws(() => normalizeInjectionMode(mode), /不支持/);
});

test('allowlist matches only an exact Host identity, including on cold resume', () => {
  const record = { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['A'] } };
  const header = { id: 'A', title: 'same name', cwd: '/project', pinned: true };
  const existing = { id: 'A', session: { id: 'A', header } };
  assert.equal(isSessionAllowed(record, existing), true);
  assert.equal(isSessionAllowed(record, structuredClone(existing)), true);
  for (const agent of [
    undefined, {}, { session: { id: 'A' } }, { id: 'a' }, { id: 'A ' }, { id: ['A'] },
    { id: 'A', session: { id: 'B' } }, { id: 'A', session: { id: 'A', header: { id: 'B' } } },
    { get id() { throw new Error('no identity'); } },
    ...['ordinary', 'side', 'fork', 'subagent'].map(id => ({
      id, session: { id, header: { ...header, id, origin: id, parentSession: 'A', isSeeded: true } },
    })),
  ]) assert.equal(isSessionAllowed(record, agent), false);
  for (const sessionIds of [undefined, null, [], 'A', [42, 'A'], ['', 'A'], ['A ', 'A'], ['A', ,]]) {
    assert.equal(isSessionAllowed({ ...record, sessionAllowlist: { sessionIds } }, existing), false);
  }
  for (const injectionMode of ['always', 'session', undefined, 'future', null]) {
    assert.equal(isSessionAllowed({ ...record, injectionMode }, existing), false);
  }
});

test('allowlist masks new tools synchronously, never uses TTL and revokes live Agents', () => {
  const read = 'mcp__reports__read', write = 'mcp__reports__write';
  const host = sessionHost([read]);
  const a = host.makeAgent('A'), b = host.makeAgent('B');
  const record = { key: 'reports', name: 'Reports', serverName: 'reports',
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['A'] } };
  let time = 1_000, visible = true, permitted = true;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record], now: () => time,
    isRecordVisible: () => visible, isToolAllowed: () => permitted,
  });
  const guard = [...host.guards][0];
  assert.match(guard({ name: read, agent: a }), /仅限指定会话/);
  controller.mountAgents(host.agentCtx);
  assert.deepEqual([...host.denied(a)], []);
  assert.deepEqual([...host.denied(b)], [read]);
  assert.match(guard({ name: read }), /仅限指定会话/);
  assert.match(guard({ name: read, agent: b }), /仅限指定会话/);
  time += 100 * 24 * 60 * 60_000;
  host.setNames([read, write]);
  assert.deepEqual([...host.denied(b)], [read, write]);
  assert.deepEqual([...host.denied(a)], []);
  assert.equal(guard({ name: write, agent: a }), undefined);
  assert.equal(controller.status(a).activeCount, 0);
  const forged = { connectionKey: record.key, publicNames: [read], sessionId: 'A', confirmed: true, expectedRevision: 0 };
  assert.throws(() => controller.previewActivation(b, forged), /未设为/);
  assert.throws(() => controller.activate(b, forged), /未设为/);
  visible = false;
  assert.match(guard({ name: read, agent: a }), /工作区/);
  visible = true;
  permitted = false;
  assert.match(guard({ name: read, agent: a }), /治理/);
  permitted = true;
  record.sessionAllowlist.sessionIds = ['B'];
  assert.match(guard({ name: read, agent: a }), /仅限指定会话/, 'stale schema cannot authorize dispatch');
  controller.refresh();
  assert.deepEqual([...host.denied(a)], [read, write]);
  assert.deepEqual([...host.denied(b)], []);
  record.enabled = false;
  controller.refresh();
  assert.deepEqual([...host.denied(b)], [read, write]);
  assert.ok(guard({ name: read, agent: b }));
  controller.dispose();
});

test('visibility pending tracks the affected connection while dispatch stays guarded until retry', () => {
  const read = 'mcp__reports__read', other = 'mcp__reports2__write';
  const host = sessionHost([read, other]);
  const a = host.makeAgent('A'), b = host.makeAgent('B');
  const record = { key: 'reports', serverName: 'reports', injectionMode: 'always' };
  const previous = { key: 'other', serverName: 'reports2', injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const changes = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record, previous],
    onVisibilityChange: (...args) => changes.push(args),
  });
  controller.mountAgents(host.agentCtx);
  const restrict = b.ctx.tools.restrict;
  b.ctx.tools.restrict = () => { throw new Error('Host cannot install a layer'); };
  Object.assign(record, { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } });
  controller.refresh();
  assert.deepEqual([...host.denied(a)].sort(), [read, other].sort());
  assert.deepEqual([...host.denied(b)], [other], 'retain the previous restriction');
  assert.ok([...host.guards][0]({ name: read, agent: b }));
  assert.equal(controller.visibilityPending(record), true);
  assert.equal(controller.visibilityPending(previous), false);
  assert.doesNotThrow(() => controller.assertAvailable());
  controller.refresh();
  assert.deepEqual(changes, [[]], 'same unresolved issue does not notify again or disclose identity');
  b.ctx.tools.restrict = restrict;
  controller.refresh();
  assert.deepEqual([...host.denied(b)].sort(), [read, other].sort());
  assert.equal(controller.visibilityPending(record), false);
  assert.deepEqual(changes, [[], []]);
  controller.dispose();
});

test('visibility pending retries failed removal of an old mask after switching to always', () => {
  const name = 'mcp__reports__read';
  const host = sessionHost([name]);
  const agent = host.makeAgent('A');
  let blocked = true;
  const restrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = filter => {
    const remove = restrict(filter);
    return () => {
      if (blocked) throw new Error('cannot remove');
      remove();
    };
  };
  const record = { key: 'reports', serverName: 'reports', injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  record.injectionMode = 'always';
  delete record.sessionAllowlist;
  controller.refresh();
  assert.equal(controller.visibilityPending(record), true);
  assert.deepEqual([...host.denied(agent)], [name]);
  blocked = false;
  controller.refresh();
  assert.equal(controller.visibilityPending(record), false);
  assert.deepEqual([...host.denied(agent)], []);
  controller.dispose();
});

test('visibility pending clears on disposal of the last affected Agent and on tool removal', () => {
  const name = 'mcp__reports__read';
  const host = sessionHost([name]);
  const agents = [host.makeAgent('A'), host.makeAgent('B')];
  for (const agent of agents) agent.ctx.tools.restrict = () => { throw new Error('unavailable'); };
  const record = { key: 'reports', serverName: 'reports', injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  assert.equal(controller.visibilityPending(record), true);
  host.setNames([]);
  assert.equal(controller.visibilityPending(record), false);
  host.setNames([name]);
  for (const agent of agents) {
    assert.equal(controller.visibilityPending(record), true);
    host.agents.splice(host.agents.indexOf(agent), 1);
    host.emit('agent/disposed', { agent });
  }
  assert.equal(controller.visibilityPending(record), false);
  controller.dispose();
});

test('visibility pending distinguishes failed exact restrictions from temporary registration masks', async () => {
  const name = 'mcp__reports__read';
  const host = sessionHost([]);
  host.ctx.tools.names = () => ({ restrictable: new Set([name]) });
  const agent = host.makeAgent('A');
  const record = { key: 'reports', serverName: 'reports', injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  const restrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = filter => {
    if (!filter.allow) throw new Error('exact restriction failed');
    return restrict(filter);
  };
  host.setNames([name]);
  await Promise.resolve();
  assert.equal(controller.visibilityPending(record), true);
  assert.deepEqual([...host.denied(agent)], [name], 'temporary mask remains until a successful retry');
  agent.ctx.tools.restrict = restrict;
  controller.refresh();
  assert.equal(controller.visibilityPending(record), false);
  assert.equal(agent.restrictions.size, 1);
  controller.dispose();
});

test('visibility pending reports unavailable Host names without dropping existing layers or blocking unrelated records', () => {
  const read = 'mcp__reports__read';
  const host = sessionHost([read, 'mcp__other__search']);
  const agent = host.makeAgent('A');
  const record = { key: 'reports', serverName: 'reports', injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const other = { key: 'other', serverName: 'other', injectionMode: 'always' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record, other] });
  controller.mountAgents(host.agentCtx);
  const definitions = host.ctx.tools.definitions;
  host.ctx.tools.definitions = () => { throw new Error('temporary failure'); };
  controller.refresh();
  assert.deepEqual([...host.denied(agent)], [read]);
  assert.equal(controller.visibilityPending(record), true);
  assert.equal(controller.visibilityPending(other), false);
  host.ctx.tools.definitions = definitions;
  controller.refresh();
  assert.equal(controller.visibilityPending(record), false);
  controller.dispose();
});

test('corrupt or unreadable policies and ambiguous server prefixes fail closed', () => {
  const name = 'mcp__reports__region__read';
  const host = sessionHost([name]);
  const agent = host.makeAgent('A');
  const record = { key: 'reports', serverName: 'reports', injectionMode: 'session-allowlist' };
  let records = [record];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords() { if (!records) throw new Error('storage unavailable'); return records; },
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  const denied = () => {
    controller.refresh();
    assert.deepEqual([...host.denied(agent)], [name]);
    assert.ok(guard({ name, agent }));
  };
  denied();
  record.sessionAllowlist = { sessionIds: ['A'] };
  controller.refresh();
  assert.equal(guard({ name, agent }), undefined);
  assert.deepEqual([...host.denied(agent)], []);
  records.push({ key: 'other', serverName: 'reports__region', injectionMode: 'always' });
  denied();
  records = [{ ...record, injectionMode: 'future' }];
  denied();
  records = [{ ...record, get sessionAllowlist() { throw new Error('unreadable'); } }];
  denied();
  records = null;
  denied();
  controller.dispose();
});

test('按会话连接默认隐藏，精确激活仅影响当前 Agent', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const always = 'mcp__global__search';
  const host = sessionHost([read, write, always]);
  const first = host.makeAgent('first');
  const second = host.makeAgent('second');
  const records = [
    { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' },
    { key: 'global', name: 'Global', serverName: 'global', enabled: true, injectionMode: 'always' },
  ];
  let clock = 1_000;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent.workspaceId,
    now: () => clock,
  });
  controller.mountAgents(host.agentCtx);

  assert.deepEqual([...host.denied(first)].sort(), [read, write]);
  assert.deepEqual([...host.denied(second)].sort(), [read, write]);
  const preview = controller.previewActivation(first, {
    connectionKey: 'acme', publicNames: [read], ttlMinutes: 5,
  });
  assert.equal(preview.baseRevision, 0);
  assert.equal(preview.nextInferenceBoundary, true);
  assert.equal(controller.status(first).activeCount, 0, 'preview 不修改状态');

  const activated = controller.activate(first, {
    connectionKey: 'acme', publicNames: [read], ttlMinutes: 5,
    expectedRevision: preview.baseRevision, confirmed: true,
  });
  assert.equal(activated.revision, 1);
  assert.deepEqual([...host.denied(first)], [write]);
  assert.deepEqual([...host.denied(second)].sort(), [read, write]);

  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent: first }), undefined);
  assert.match(guard({ name: write, agent: first }), /未在当前会话激活/);
  assert.match(guard({ name: read, agent: second }), /未在当前会话激活/);
  assert.match(guard({ name: read }), /需要当前会话/);
  assert.equal(guard({ name: always }), undefined);

  clock += 5 * 60_000 + 1;
  controller.refresh();
  assert.deepEqual([...host.denied(first)].sort(), [read, write]);
  assert.equal(controller.status(first).activeCount, 0);
  assert.equal(controller.status(first).revision, 2, '过期是一次显式状态变更');
  controller.dispose();
});

test('激活需要确认和最新 revision，且不能越过作用域或治理拒绝', () => {
  const allowed = 'mcp__acme__read';
  const governed = 'mcp__acme__delete';
  const host = sessionHost([allowed, governed]);
  const agent = host.makeAgent('agent', 'workspace-b');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  let visible = false;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    isRecordVisible: () => visible,
    isToolAllowed: (name) => name !== governed,
  });
  controller.mountAgents(host.agentCtx);

  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [allowed],
  }), /不属于当前工作区/);
  visible = true;
  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [governed],
  }), /治理策略拒绝/);
  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: ['mcp__acme__unknown'],
  }), /尚未观察/);
  const preview = controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [allowed],
  });
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [allowed], expectedRevision: 0,
  }), /明确确认/);
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [allowed], expectedRevision: 9, confirmed: true,
  }), /revision=0/);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [allowed], expectedRevision: preview.baseRevision, confirmed: true,
  });
  assert.throws(() => controller.deactivate(agent, { expectedRevision: 0 }), /revision=1/);
  const cleared = controller.deactivate(agent, { expectedRevision: 1 });
  assert.equal(cleared.activeCount, 0);
  controller.dispose();
});

test('tools/change 新工具保持隐藏、消失工具清理激活，不同 restriction 始终取交集', async () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const upstreamDeny = agent.ctx.tools.restrict({ deny: [read] });
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [read], '释放会话层不能释放上游拒绝');

  host.setNames([read, write]);
  // tools/change 走 50ms 固定窗口合并：窗口到期前可见性保持旧状态。
  assert.deepEqual([...host.denied(agent)], [read], '合并窗口内不做同步刷新');
  await sleep(120);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], '新工具不继承旧激活');
  upstreamDeny();
  assert.deepEqual([...host.denied(agent)], [write]);

  host.setNames([write]);
  await sleep(120);
  const status = controller.status(agent);
  assert.equal(status.activeCount, 0);
  assert.equal(status.revision, 2, '已消失的精确工具激活被清理');
  controller.dispose();
});

test('Agent disposed 立即清理 restriction 与内存激活', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  host.agents.splice(host.agents.indexOf(agent), 1);
  host.emit('agent/disposed', { agent });
  assert.equal(agent.restrictions.size, 0);
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 1, confirmed: true,
  }), /revision=0/, '销毁后不继承原会话 revision');
  controller.dispose();
});

test('tools/change 突发在 50ms 固定窗口内只刷新一次，窗口后重新武装', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  // 模拟冷启动 syncTools() 逐个注册：20 个事件同步到达。
  for (let i = 0; i < 20; i += 1) host.setNames([read, `mcp__acme__tool${i}`]);
  assert.equal(host.definitionsCalls, 0, '突发期间不做同步刷新');
  assert.deepEqual([...host.denied(agent)], [read], '窗口到期前可见性保持旧状态');
  // Fail-closed 不变量：合并窗口内 guard 仍在工具执行前同步拦截未激活工具。
  const guard = [...host.guards][0];
  assert.match(guard({ name: 'mcp__acme__tool0', agent }), /未在当前会话激活/);

  const deadline = Date.now() + 1000;
  while (host.definitionsCalls === 0 && Date.now() < deadline) await sleep(10);
  assert.equal(host.definitionsCalls, 1, '一次突发只触发一次合并刷新');
  assert.deepEqual([...host.denied(agent)].sort(), [read, 'mcp__acme__tool19'].sort());
  await sleep(120);
  assert.equal(host.definitionsCalls, 1, '窗口外无重复刷新');

  // 第二次突发在窗口结束后重新武装。
  host.resetDefinitionsCalls();
  host.setNames([read, 'mcp__acme__tool19', 'mcp__acme__tool20']);
  assert.equal(host.definitionsCalls, 0, '新窗口内不做同步刷新');
  const secondDeadline = Date.now() + 1000;
  while (host.definitionsCalls === 0 && Date.now() < secondDeadline) await sleep(10);
  assert.equal(host.definitionsCalls, 1, '第二次突发触发一次合并刷新');
  assert.deepEqual(
    [...host.denied(agent)].sort(),
    [read, 'mcp__acme__tool19', 'mcp__acme__tool20'].sort(),
  );
  controller.dispose();
});

test('窗口内持续到来的 tools/change 不会饿死刷新', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  // 每 30ms 到达一个事件，持续 300ms：固定窗口仍按窗口到期刷新，
  // trailing debounce 会在持续突发期间一次也不刷新。
  for (let i = 0; i < 10; i += 1) {
    host.setNames([read, `mcp__acme__tool${i}`]);
    await sleep(30);
  }
  assert.ok(host.definitionsCalls >= 2, `持续突发期间仍刷新，实际 ${host.definitionsCalls} 次`);
  controller.dispose();
});

test('显式 refresh 会消费待触发的合并窗口，不产生重复刷新', async () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  host.setNames([read, write]);
  assert.equal(host.definitionsCalls, 0, 'tools/change 只排队不刷新');
  controller.refresh();
  assert.equal(host.definitionsCalls, 1, '显式变更同步刷新');
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  await sleep(120);
  assert.equal(host.definitionsCalls, 1, '显式刷新后窗口不再触发第二次刷新');
  controller.dispose();
});

test('dispose 清理待触发的 tools/change 合并窗口', async () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  host.setNames([read, write]);
  controller.dispose();
  await sleep(120);
  assert.equal(host.definitionsCalls, 0, 'dispose 后窗口不再刷新');
  assert.deepEqual([...host.denied(agent)], [], 'dispose 释放 restriction');
});

test('窗口内工具消失后以同名重注册，旧激活失效（#292 回归）', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [], '激活后工具可见');

  // 同一个 50ms 合并窗口内注销又重注册：窗口结束时工具名又出现，
  // 但旧激活不得继承给重注册后的工具。
  host.setNames([]);
  host.setNames([read]);
  await sleep(120);
  assert.deepEqual([...host.denied(agent)], [read], '窗口内消失重注册后旧激活失效');
  assert.equal(controller.status(agent).activeCount, 0);
  const guard = [...host.guards][0];
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  controller.dispose();
});

test('窗口内无关 tools/change 不影响已激活工具', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });

  for (let i = 0; i < 10; i += 1) host.setNames([read, `mcp__acme__tool${i}`]);
  await sleep(120);
  assert.deepEqual([...host.denied(agent)].sort(), ['mcp__acme__tool9']);
  assert.equal(controller.status(agent).activeCount, 1, '已激活工具在突发中保持激活');
  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent }), undefined);
  controller.dispose();
});

test('窗口内工具消失后重注册，旧激活在定时器触发前已失效（#294 跟进）', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent }), undefined, '激活后 guard 放行');

  // 同一个 50ms 合并窗口内注销又重注册：定时器尚未触发。
  host.setNames([]);
  host.setNames([read]);
  // 旧激活必须已经失效，guard 立即拦截；可见性仍按窗口批量，restriction
  // 要等窗口到期后才更新。
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  assert.equal(controller.status(agent).activeCount, 0);
  assert.deepEqual([...host.denied(agent)], [], '窗口内可见性尚未刷新');
  await sleep(120);
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  assert.deepEqual([...host.denied(agent)], [read], '窗口到期后可见性也收回');
  assert.equal(controller.status(agent).activeCount, 0);
  controller.dispose();
});

test('窗口内用最新 revision 重新激活，刷新后新激活仍有效（#294 跟进）', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];

  host.setNames([]);
  host.setNames([read]);
  // 旧激活已立即失效。
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  // 用最新 revision 重新确认激活（定时器尚未触发）：返回的 activated 与
  // activeCount 必须一致，不得出现 activated 含工具但 activeCount 为 0。
  const result = controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read],
    expectedRevision: controller.status(agent).revision, confirmed: true,
  });
  assert.deepEqual(result.activated, [read]);
  assert.equal(result.activeCount, 1);
  assert.equal(controller.status(agent).activeCount, 1);
  assert.equal(guard({ name: read, agent }), undefined);
  await sleep(120);
  assert.equal(controller.status(agent).activeCount, 1, '窗口到期后新激活仍有效');
  assert.deepEqual([...host.denied(agent)], []);
  assert.equal(guard({ name: read, agent }), undefined);
  controller.dispose();
});
