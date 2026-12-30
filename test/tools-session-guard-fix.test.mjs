import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTools } from '../lib/tools.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { normalizeScopeDocument } from '../lib/connection-scopes.js';

function captureTools(api = {}, options = {}) {
  const registered = new Map();
  const dispose = registerTools({ tools: { register(def) {
    registered.set(def.name, def);
    return () => registered.delete(def.name);
  } } }, api, options);
  return { tools: registered, dispose };
}

test('P0-1: session tool rejects non-allowlisted actions at runtime before calling api.sessionTools', async () => {
  const calls = [];
  const api = { sessionTools: async (args, exec) => { calls.push([args, exec]); return { ok: true, message: 'forwarded' }; } };
  const { tools, dispose } = captureTools(api);
  const tool = tools.get('mcp_connector_session_tools');
  const invalidInputs = [
    { action: 'wake', confirmed: true },
    { action: 'wake' },
    { action: '' },
    { action: 42 },
    { action: undefined },
    {},
    null,
    { action: ['status'] },
  ];
  for (const input of invalidInputs) {
    const result = await tool.execute(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.message, /不支持的会话工具操作/, JSON.stringify(input));
    assert.doesNotThrow(() => tool.output.render(input, result));
  }
  const badOffset = await tool.execute({ action: 'status', offset: 1 });
  assert.equal(badOffset.ok, false);
  assert.match(badOffset.message, /offset/);
  assert.equal(calls.length, 0, 'rejected actions must never reach api.sessionTools');
  dispose();
});

test('P0-1: allowlisted session actions still forward args and exec context unchanged', async () => {
  const calls = [];
  const api = { sessionTools: async (args, exec) => { calls.push([args, exec]); return { ok: true, message: 'forwarded' }; } };
  const { tools, dispose } = captureTools(api);
  const tool = tools.get('mcp_connector_session_tools');
  const exec = { agent: { id: 'agent-1' } };
  const inputs = [
    { action: 'status' },
    { action: 'search', connectionKey: 'reports', offset: 10 },
    { action: 'preview-activate', connectionKey: 'reports', publicNames: ['mcp__reports__read'] },
    { action: 'activate', connectionKey: 'reports', publicNames: ['mcp__reports__read'], expectedRevision: 0, confirmed: true },
    { action: 'deactivate', connectionKey: 'reports' },
  ];
  for (const input of inputs) {
    const result = await tool.execute(input, exec);
    assert.equal(result.ok, true);
    assert.equal(calls.at(-1)[0], input);
    assert.equal(calls.at(-1)[1], exec);
  }
  assert.equal(calls.length, inputs.length);
  dispose();
});

function sessionHost(initialNames) {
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
  function makeAgent(id, workspaceId = 'workspace-a') {
    const restrictions = new Set();
    const agent = { id, workspaceId, restrictions, ctx: { tools: {
      restrict({ deny }) { const layer = new Set(deny); restrictions.add(layer); return () => restrictions.delete(layer); },
    } } };
    agents.push(agent);
    return agent;
  }
  return { ctx, agentCtx, guards, emit, makeAgent, setNames(next) { names = [...next]; emit('tools/change'); } };
}

const reportsRecord = { key: 'reports', name: 'Reports', serverName: 'reports', enabled: true, injectionMode: 'session' };
const reportsTool = 'mcp__reports__read';

function scopedController(host, extra = {}) {
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [reportsRecord],
    ...extra,
  });
  controller.mountAgents(host.agentCtx);
  return controller;
}

test('P1: corrupt bindings fail closed instead of legacy-global fallback', () => {
  for (const corrupt of ['not-an-array', { connectionKey: 'legacy' }, 42, true]) {
    assert.throws(() => normalizeScopeDocument({ bindings: corrupt }), /作用域 bindings 格式无效，必须为数组/);
  }
  assert.throws(() => normalizeScopeDocument([]), TypeError);
  assert.deepEqual(normalizeScopeDocument({ bindings: undefined }).bindings, []);
  assert.deepEqual(normalizeScopeDocument({ bindings: null }).bindings, []);
});

test('P0-2: lazy activation block is enforced by search availability, preview and activate', () => {
  const host = sessionHost([reportsTool]);
  const agent = host.makeAgent('A');
  const seen = [];
  const controller = scopedController(host, {
    checkLazyActivationBlock: (record, publicNames) => {
      seen.push([record.key, [...publicNames]]);
      return { reason: 'pre-existing-same-name', message: '同名冲突' };
    },
  });
  const scope = { visibleKeys: new Set([reportsRecord.key]) };
  const request = { connectionKey: reportsRecord.key, publicNames: [reportsTool] };
  assert.deepEqual(controller.activationAvailabilityMany(agent, [request], scope), [
    { activatable: false, hostObserved: true, unavailableReason: 'pre-existing-same-name' },
  ]);
  assert.throws(() => controller.previewActivation(agent, request, scope), /同名冲突/);
  assert.throws(() => controller.activate(agent, { ...request, confirmed: true, expectedRevision: 0 }, scope), /同名冲突/);
  assert.equal(controller.status(agent).activeCount, 0, 'blocked activation must not create state');
  assert.ok(seen.length >= 3);
  for (const [key, names] of seen) {
    assert.equal(key, reportsRecord.key);
    assert.deepEqual(names, [reportsTool]);
  }
  controller.dispose();
});

test('P0-2: throwing lazy check fails closed in availability, preview and activate', () => {
  const host = sessionHost([reportsTool]);
  const agent = host.makeAgent('A');
  const controller = scopedController(host, {
    checkLazyActivationBlock: () => { throw new Error('boom'); },
  });
  const scope = { visibleKeys: new Set([reportsRecord.key]) };
  const request = { connectionKey: reportsRecord.key, publicNames: [reportsTool] };
  assert.deepEqual(controller.activationAvailabilityMany(agent, [request], scope), [
    { activatable: false, hostObserved: true, unavailableReason: 'lazy-guard-error' },
  ]);
  assert.throws(() => controller.previewActivation(agent, request, scope), /冷启动安全校验失败/);
  assert.throws(() => controller.activate(agent, { ...request, confirmed: true, expectedRevision: 0 }, scope), /冷启动安全校验失败/);
  assert.equal(controller.status(agent).activeCount, 0);
  controller.dispose();
});

test('P0-2: omitted checkLazyActivationBlock keeps existing behavior unchanged', () => {
  const host = sessionHost([reportsTool]);
  const agent = host.makeAgent('A');
  const controller = scopedController(host);
  const scope = { visibleKeys: new Set([reportsRecord.key]) };
  const request = { connectionKey: reportsRecord.key, publicNames: [reportsTool] };
  assert.deepEqual(controller.activationAvailabilityMany(agent, [request], scope), [
    { activatable: true, hostObserved: true },
  ]);
  const plan = controller.previewActivation(agent, request, scope);
  assert.equal(plan.connectionKey, reportsRecord.key);
  assert.deepEqual(plan.publicNames, [reportsTool]);
  const activated = controller.activate(agent, { ...request, confirmed: true, expectedRevision: plan.baseRevision }, scope);
  assert.equal(activated.revision, 1);
  assert.equal(controller.status(agent).activeCount, 1);
  controller.dispose();
});

test('P0-2: non-object lazy check result does not block activation', () => {
  const host = sessionHost([reportsTool]);
  const agent = host.makeAgent('A');
  const controller = scopedController(host, {
    checkLazyActivationBlock: () => true,
  });
  const scope = { visibleKeys: new Set([reportsRecord.key]) };
  const request = { connectionKey: reportsRecord.key, publicNames: [reportsTool] };
  assert.deepEqual(controller.activationAvailabilityMany(agent, [request], scope), [
    { activatable: true, hostObserved: true },
  ]);
  assert.doesNotThrow(() => controller.previewActivation(agent, request, scope));
  controller.dispose();
});
