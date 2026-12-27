import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createLiveWorkspaceTracker } from '../lib/live-workspace.js';
import { createHostScopeController, connectionVisibleInWorkspace } from '../lib/connection-scopes.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

const PATH_A = path.resolve('/tmp/live-ws-a');
const PATH_B = path.resolve('/tmp/live-ws-b');
const PATH_UNREGISTERED = path.resolve('/tmp/live-ws-unknown');

function makeHarness() {
  const listeners = new Map();
  const guards = new Set();
  const agents = [];
  const currentDirectories = new WeakMap();
  const workspaces = [
    { id: 'ws-a', title: 'Workspace A', path: PATH_A, sessionIds: ['sess-1'] },
    { id: 'ws-b', title: 'Workspace B', path: PATH_B, sessionIds: [] },
  ];
  const toolNames = ['mcp__alpha__ping', 'mcp__beta__ping'];
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { get: (session) => currentDirectories.get(session) };
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    tools: {
      definitions: () => toolNames.map((name) => ({ name })),
      guard(fn) {
        guards.add(fn);
        return () => guards.delete(fn);
      },
      restrict() {},
    },
  };
  const agentCtx = {
    agents: { list: () => [...agents] },
    on(event, fn) {
      return ctx.on(event, fn);
    },
  };
  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args);
  };
  function makeAgent(id = 'sess-1', headerCwd = PATH_A) {
    const scopeLayers = new Set();
    const sessionLayers = new Set();
    let mode = 'scope';
    const agent = {
      id,
      session: {
        id,
        header: { cwd: headerCwd },
        events: [],
      },
      ctx: {
        tools: {
          restrict({ deny }) {
            const layer = new Set(deny);
            const target = mode === 'session' ? sessionLayers : scopeLayers;
            target.add(layer);
            return () => target.delete(layer);
          },
        },
      },
    };
    agents.push(agent);
    return {
      agent,
      setRestrictMode(next) { mode = next; },
      scopeDenied: () => new Set([...scopeLayers].flatMap((l) => [...l])),
      sessionDenied: () => new Set([...sessionLayers].flatMap((l) => [...l])),
    };
  }
  function move(agent, cwd) {
    currentDirectories.set(agent.session, cwd);
    emit('session/event', agent.session, { type: 'working-directory/change', data: { cwd } });
  }
  return { ctx, agentCtx, move, workspaces, guards, makeAgent, emit };
}

test('working-directory/change overrides creation sessionIds and refreshes scopes + injection', () => {
  const host = makeHarness();
  const bindings = [
    { connectionKey: 'alpha', scope: 'project', workspaceIds: ['ws-a'], projects: ['ws-a'] },
    { connectionKey: 'beta', scope: 'project', workspaceIds: ['ws-b'], projects: ['ws-b'] },
  ];
  const records = [
    { key: 'alpha', name: 'Alpha', serverName: 'alpha', enabled: true, injectionMode: 'always' },
    { key: 'beta', name: 'Beta', serverName: 'beta', enabled: true, injectionMode: 'always' },
  ];

  let hostScopes;
  let hostInjection;
  const tracker = createLiveWorkspaceTracker(host.ctx, {
    onDirectoryChange: () => {
      hostScopes?.refresh();
      hostInjection?.refresh();
    },
  });
  const workspaceIdForAgent = (agent) => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });

  hostScopes = createHostScopeController(host.ctx, {
    getBindings: () => bindings,
    getRecords: () => records,
    workspaceIdForAgent,
  });
  hostInjection = createSessionToolInjectionController(host.ctx, {
    getRecords: () => records,
    workspaceIdForAgent,
    isRecordVisible: (record, agent) => connectionVisibleInWorkspace(
      bindings.find((b) => b.connectionKey === record.key),
      workspaceIdForAgent(agent),
    ),
  });

  const handle = host.makeAgent('sess-1', PATH_A);
  hostScopes.mountAgents(host.agentCtx);
  handle.setRestrictMode('session');
  hostInjection.mountAgents(host.agentCtx);

  assert.equal(workspaceIdForAgent(handle.agent), 'ws-a');
  assert.deepEqual([...handle.scopeDenied()], ['mcp__beta__ping']);

  // Switch working directory to Workspace B: creation-time sessionIds still says ws-a,
  // but live cwd must override it to ws-b and re-compute scope restrictions immediately.
  handle.setRestrictMode('scope');
  host.move(handle.agent, PATH_B);
  assert.equal(workspaceIdForAgent(handle.agent), 'ws-b');
  assert.deepEqual([...handle.scopeDenied()], ['mcp__alpha__ping']);

  // Guard blocks alpha tool after switching to ws-b.
  let blockedReason = null;
  for (const guard of host.guards) {
    const res = guard({ name: 'mcp__alpha__ping', agent: handle.agent });
    if (res && typeof res === 'string') blockedReason = res;
  }
  assert.ok(blockedReason, 'tools.guard must reject previous workspace tool after cd');

  // Moving to an unregistered directory fails closed (undefined), never falling back to ws-a.
  host.move(handle.agent, PATH_UNREGISTERED);
  assert.equal(workspaceIdForAgent(handle.agent), undefined);
  assert.deepEqual([...handle.scopeDenied()].sort(), ['mcp__alpha__ping', 'mcp__beta__ping']);

  tracker.dispose();
  hostScopes.dispose();
  hostInjection.dispose();
});

test('falls back to creation-time sessionIds / header.cwd without a directory service', () => {
  const host = makeHarness();
  const tracker = createLiveWorkspaceTracker({});
  const { agent } = host.makeAgent('sess-1', PATH_A);

  assert.equal(tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces }), 'ws-a');

  // Unbound session falls back to header.cwd (including nested subdirectory prefix).
  const nested = host.makeAgent('sess-unlisted', path.join(PATH_B, 'packages', 'sub'));
  assert.equal(tracker.resolveWorkspaceId(nested.agent, { workspaces: host.workspaces }), 'ws-b');

  tracker.dispose();
});

test('environment workspaces require both explicit ownership and a live directory in that environment', () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  const a = { id: 'a', defaultEnvironmentId: 'env-a', sessionIds: [agent.id] };
  const b = { id: 'b', defaultEnvironmentId: 'env-b', sessionIds: [] };
  const resources = [{ kind: 'dir', path: PATH_A }, { kind: 'dir', path: PATH_UNREGISTERED }];
  let owner = a;
  const registry = host.ctx.workspaceRegistry = {
    resolveBySession: id => id === agent.id ? owner : undefined,
    environments: { get: id => id === 'env-a' ? { resources } : { resources: [{ kind: 'dir', path: PATH_A }] } },
    list: () => [b, a],
  };
  const tracker = createLiveWorkspaceTracker(host.ctx);
  const resolve = () => tracker.resolveWorkspaceId(agent, { workspaces: registry.list() });
  assert.equal(resolve(), undefined, 'no live directory');
  host.move(agent, path.join(PATH_A, 'sub'));
  assert.equal(resolve(), 'a');
  owner = b;
  assert.equal(resolve(), 'b', 'the registry decides between identical roots');
  owner = undefined;
  host.move(agent, PATH_A);
  assert.equal(resolve(), undefined, 'neither the old session list nor the directory establishes ownership');
  owner = a;
  host.move(agent, path.join(PATH_UNREGISTERED, 'sub'));
  assert.equal(resolve(), 'a');
  host.move(agent, PATH_A + '-other');
  assert.equal(resolve(), undefined);
  host.move(agent, PATH_B);
  assert.equal(resolve(), undefined);
  host.move(agent, PATH_A);
  registry.environments.get = () => undefined;
  assert.equal(resolve(), undefined);
  registry.resolveBySession = () => { throw new Error('unavailable'); };
  assert.equal(resolve(), undefined);
  tracker.dispose();
});

test('incomplete notifications coalesce and a pending refresh cannot outlive the tracker', async () => {
  const host = makeHarness();
  host.ctx.workspaceRegistry = { resolveBySession: () => undefined, environments: {} };
  let refreshes = 0;
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange: () => { refreshes++; } });
  const changed = (domain, table) => host.emit('domain/changed', { domain, table });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  changed('other', 'workspaces');
  changed('workspace', '');
  await settle();
  assert.equal(refreshes, 0);
  changed('workspace', 'workspaces');
  changed('workspace', 'environments');
  await Promise.resolve();
  assert.equal(refreshes, 0, 'the registry still holds the previous record during the write');
  await settle();
  assert.equal(refreshes, 1);
  changed('workspace', 'workspaces');
  tracker.dispose();
  changed('workspace', 'environments');
  await settle();
  assert.equal(refreshes, 1);
});

test('keyed workspace notices skip reorders, inactive sessions and unrelated directory updates', async () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  const owner = { id: 'a', defaultEnvironmentId: 'env-a', sessionIds: [agent.id, 'idle'] };
  host.ctx.workspaceRegistry = {
    get: id => id === owner.id ? owner : undefined,
    resolveBySession: id => owner.sessionIds.includes(id) ? owner : undefined,
    environments: {},
  };
  const get = host.ctx.get;
  host.ctx.get = name => name === 'agents' ? host.agentCtx.agents : get(name);
  let count = 0;
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange: () => count++ });
  const changed = (table, key, value) => host.emit('domain/changed', {
    domain: 'workspace', table, key, operation: 'put', value,
  });
  const write = sessionIds => {
    changed('workspaces', owner.id, { ...owner, sessionIds });
    owner.sessionIds = sessionIds;
  };
  write(['idle', agent.id]);
  write([agent.id]);
  changed('environments', 'env-b', { resources: [{ kind: 'dir', path: PATH_A }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 0);
  changed('environments', 'env-a', { resources: [{ kind: 'dir', path: PATH_B }] });
  assert.equal(count, 1);
  write([]);
  assert.equal(count, 2, 'removal takes effect before the registry catches up');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 2, 'settling a removal should not repeat the refresh');
  write([agent.id]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 3, 'new access waits for registry ownership');
  host.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: owner.id, operation: 'deleted' });
  assert.equal(count, 4);
  tracker.dispose();
});

test('scope refresh resolves the workspace once per agent and execution guards always read it live', () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  host.makeAgent('other');
  host.ctx.tools.definitions = () => Array.from({ length: 100 }, (_, i) => ({ name: 'mcp__alpha__read' + i }));
  const reads = [];
  let id = 'ws-a';
  const scopes = createHostScopeController(host.ctx, {
    getRecords: () => [{ key: 'alpha', serverName: 'alpha' }],
    getBindings: () => [{ connectionKey: 'alpha', global: false, projects: ['ws-a'] }],
    workspaceIdForAgent(current) { reads.push(current.id); return id; },
  });
  scopes.mountAgents(host.agentCtx);
  assert.equal(reads.length, 2);
  assert.deepEqual(reads, ['sess-1', 'other']);
  const [guard] = host.guards;
  id = 'ws-b';
  assert.ok(guard({ name: 'mcp__alpha__read0', agent }));
  id = 'ws-a';
  assert.equal(guard({ name: 'mcp__alpha__read0', agent }), undefined);
  assert.equal(reads.length, 4);
  scopes.dispose();
});

test('committed membership can immediately revoke but cannot grant ahead of registry ownership', async () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  const owner = { id: 'a', defaultEnvironmentId: 'env-a', sessionIds: [agent.id] };
  host.ctx.workspaceRegistry = {
    get: () => owner,
    resolveBySession: id => owner.sessionIds.includes(id) ? owner : undefined,
    environments: { get: () => ({ resources: [{ kind: 'dir', path: PATH_A }] }) },
  };
  host.move(agent, PATH_A);
  const resolve = () => tracker.resolveWorkspaceId(agent);
  let shown = owner.id;
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange: () => { shown = resolve(); } });
  const publish = sessionIds => host.emit('domain/changed', {
    domain: 'workspace', table: 'workspaces', key: owner.id, operation: 'put', value: { sessionIds },
  });
  publish([]);
  assert.equal(resolve(), undefined);
  assert.equal(shown, undefined);
  owner.sessionIds = [];
  publish([agent.id]);
  assert.equal(resolve(), undefined);
  assert.equal(shown, undefined);
  await Promise.resolve();
  owner.sessionIds = [agent.id];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown, owner.id);
  tracker.dispose();
});

test('legacy directory service loss cannot restore the creation workspace, even on a later refresh', () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  const tracker = createLiveWorkspaceTracker(host.ctx);
  const resolve = () => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  host.move(agent, PATH_B);
  assert.equal(resolve(), 'ws-b');
  host.ctx.get = () => undefined;
  host.emit('internal/service', 'workingDirectory', undefined);
  assert.equal(resolve(), undefined);
  host.emit('session/event', agent.session, { type: 'turn/start' });
  assert.equal(resolve(), undefined);
  host.ctx.get = () => ({ get: () => PATH_B });
  host.emit('internal/service', 'workingDirectory', host.ctx.get());
  assert.equal(resolve(), 'ws-b');
  tracker.dispose();
});

test('a fresh tracker denies stale directory state and unverified history without granting from the log', async () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  const tracker = createLiveWorkspaceTracker({ on: host.ctx.on });
  const resolve = () => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  agent.session.readonlyView = () => ({ getState: key => key === 'workingDirectory'
    ? { value: PATH_B, meta: { registered: false } } : undefined });
  assert.equal(resolve(), undefined);
  agent.session = { id: agent.id, header: { cwd: PATH_A }, readEvents: async () => [
    { type: 'workspace-root/change', data: { cwd: PATH_B } },
  ] };
  assert.equal(resolve(), undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolve(), undefined);
  agent.session = { id: agent.id, header: { cwd: PATH_A }, readEvents: async () => [{ type: 'turn/start' }] };
  resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolve(), 'ws-a');
  host.emit('session/event', agent.session, { type: 'workspace-root/change' });
  assert.equal(resolve(), undefined);
  tracker.dispose();
});

test('legacy fallback stays closed for ambiguous or failed directory history reads', async () => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  const tracker = createLiveWorkspaceTracker({ get: name => name === 'sessionProjections' ? { register() {} } : undefined });
  const resolve = () => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  for (const readEvents of [undefined, async () => [{ type: 'working-directory/change' }], async () => { throw Error('offline'); }]) {
    agent.session = { id: agent.id, seq: 1, header: { cwd: PATH_A }, readEvents };
    assert.equal(resolve(), undefined);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolve(), undefined);
  }
  tracker.dispose();
});

test('legacy snapshots prove an unmoved history once and cannot supply a new project', () => {
  const host = makeHarness();
  const tracker = createLiveWorkspaceTracker({ on: host.ctx.on,
    get: name => name === 'sessionProjections' ? { register() {} } : undefined });
  const { agent } = host.makeAgent();
  const resolve = () => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  let reads = 0;
  const history = snapshotEvents => ({ id: agent.id, header: { cwd: PATH_A }, seq: 1, snapshotEvents });
  agent.session = history(() => { reads++; return [{ type: 'turn/start' }]; });
  assert.equal(resolve(), 'ws-a');
  assert.equal(resolve(), 'ws-a');
  assert.equal(reads, 1);
  for (const read of [
    () => [{ type: 'working-directory/change', data: { cwd: PATH_B } }],
    () => [{ type: 'workspace-root/change', data: { cwd: PATH_B } }],
    () => [], () => { throw Error('unavailable'); },
  ]) {
    agent.session = history(read);
    assert.equal(resolve(), undefined);
  }
  tracker.dispose();
});

test('a move during a pending history read only invalidates its own session', async () => {
  const host = makeHarness();
  const tracker = createLiveWorkspaceTracker({ on: host.ctx.on });
  const { agent } = host.makeAgent();
  const other = host.makeAgent('second', PATH_B).agent;
  const resolve = current => tracker.resolveWorkspaceId(current, { workspaces: host.workspaces });
  let finish;
  agent.session.readEvents = () => new Promise(done => { finish = done; });
  assert.equal(resolve(agent), undefined);
  host.emit('session/event', agent.session, { type: 'workspace-root/change' });
  finish([{ type: 'turn/start' }]);
  await new Promise(done => setImmediate(done));
  assert.equal(resolve(agent), undefined);
  assert.equal(resolve(other), 'ws-b');
  tracker.dispose();
});

test('unavailable history retries on a later turn, but a confirmed move stays denied', async t => {
  const host = makeHarness();
  const { agent } = host.makeAgent();
  let reads = 0;
  agent.session.seq = 1;
  agent.session.readEvents = async () => {
    if (++reads === 1) throw Error('offline');
    return reads === 2 ? [] : [{ type: 'turn/start' }];
  };
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange: () => resolve() });
  t.after(() => tracker.dispose());
  const resolve = () => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  const turn = async () => {
    host.emit('session/event', agent.session, { type: 'turn/start' });
    await new Promise(done => setImmediate(done));
  };
  assert.equal(resolve(), undefined);
  await new Promise(done => setImmediate(done));
  assert.equal(resolve(), undefined);
  assert.equal(reads, 1);
  await turn();
  assert.equal(resolve(), undefined);
  assert.equal(reads, 2);
  await turn();
  assert.equal(resolve(), 'ws-a');
  host.emit('session/event', agent.session, { type: 'workspace-root/change' });
  await turn();
  assert.equal(resolve(), undefined);
  assert.equal(reads, 3);
});

test('concurrent verified histories publish one refresh and never delay a move', async t => {
  const host = makeHarness();
  let count = 0;
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange() { count++; } });
  t.after(() => tracker.dispose());
  const agents = Array.from({ length: 12 }, (_, i) => host.makeAgent('peer-' + i).agent);
  const resolve = agent => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  for (const agent of agents) {
    agent.session.readEvents = async () => [{ type: 'turn/start' }];
    assert.equal(resolve(agent), undefined);
  }
  await new Promise(done => setImmediate(done));
  assert.equal(count, 1);
  assert.ok(agents.every(agent => resolve(agent) === 'ws-a'));
  host.emit('session/event', agents[0].session, { type: 'working-directory/change' });
  assert.equal(count, 2);
  assert.equal(resolve(agents[0]), undefined);
});

test('a guard lookup or failed installation cannot hide a pending workspace deletion', () => {
  const host = makeHarness();
  const { agent, scopeDenied } = host.makeAgent();
  const root = path.join(PATH_A, 'child');
  const child = { id: 'child', path: root, sessionIds: [] };
  host.workspaces.push(child);
  host.move(agent, root);
  const get = host.ctx.get;
  host.ctx.get = key => key === 'agents' ? host.agentCtx.agents : get(key);
  host.ctx.workspaceRegistry = { list: () => host.workspaces };
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange: () => scopes.refresh() });
  const scopes = createHostScopeController(host.ctx, {
    getRecords: () => [{ key: 'alpha', serverName: 'alpha' }],
    getBindings: () => [{ connectionKey: 'alpha', global: false, projects: [child.id] }],
    workspaceIdForAgent: tracker.resolveWorkspaceId,
    onScopeApplied: tracker.recordScope,
  });
  scopes.mountAgents(host.agentCtx);
  const name = 'mcp__alpha__ping';
  assert.ok(!scopeDenied().has(name));
  host.workspaces.pop();
  assert.ok([...host.guards][0]({ name, agent }));
  const restrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = () => { throw Error('one failed installation'); };
  host.emit('tools/change');
  agent.ctx.tools.restrict = restrict;
  assert.ok(!scopeDenied().has(name));
  host.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: child.id, operation: 'deleted' });
  assert.ok(scopeDenied().has(name));
  tracker.dispose();
  scopes.dispose();
});

for (const trigger of ['tools/change', 'binding change', 'release']) {
  test('scope controller retries one failure after ' + trigger, async t => {
    const host = makeHarness();
    const { agent, scopeDenied } = host.makeAgent();
    const restrict = agent.ctx.tools.restrict;
    let releaseFailed = false;
    agent.ctx.tools.restrict = filter => {
      const dispose = restrict(filter);
      return () => {
        if (trigger === 'release' && !releaseFailed) {
          releaseFailed = true;
          throw Error('release unavailable');
        }
        dispose();
      };
    };
    const bindings = ['alpha', 'beta'].map(connectionKey => ({
      connectionKey, global: false, projects: [connectionKey === 'alpha' ? 'a' : 'b'],
    }));
    const scopes = createHostScopeController(host.ctx, {
      getRecords: () => bindings.map(({ connectionKey: key }) => ({ key, serverName: key })),
      getBindings: () => bindings, workspaceIdForAgent: () => 'a',
    });
    t.after(() => scopes.dispose());
    scopes.mountAgents(host.agentCtx);
    assert.deepEqual([...scopeDenied()], ['mcp__beta__ping']);
    bindings[0].projects = ['b'];
    bindings[1].projects = ['a'];
    let attempts = 0;
    const names = host.ctx.tools.definitions;
    host.ctx.tools.definitions = () => {
      if (++attempts === 1 && trigger !== 'release') throw Error('temporarily offline');
      return names();
    };
    if (trigger === 'tools/change') host.emit('tools/change');
    else scopes.refresh();
    await new Promise(done => setImmediate(done));
    assert.deepEqual([...scopeDenied()], ['mcp__alpha__ping']);
    assert.equal(attempts, 2);
    if (trigger === 'tools/change') {
      // A successful intervening event cancels the first pending retry.
      attempts = 0;
      host.ctx.tools.definitions = () => {
        if (++attempts !== 2) throw Error('offline');
        return names();
      };
      for (let i = 0; i < 3; i++) host.emit('tools/change');
      await new Promise(done => setImmediate(done));
      assert.equal(attempts, 4, 'only the last failure needs compensation');
    }
  });
}

for (const failure of ['names', 'restrict', 'persistent']) {
  test('membership revocation recovers from a failed scope refresh: ' + failure, async t => {
    const host = makeHarness();
    const { agent, scopeDenied } = host.makeAgent();
    const owner = { id: 'a', defaultEnvironmentId: 'env-a', sessionIds: [agent.id] };
    host.ctx.workspaceRegistry = {
      get: () => owner,
      resolveBySession: id => owner.sessionIds.includes(id) ? owner : undefined,
      environments: { get: () => ({ resources: [{ kind: 'dir', path: PATH_A }] }) },
    };
    host.move(agent, PATH_A);
    const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange: () => scopes.refresh() });
    const scopes = createHostScopeController(host.ctx, {
      getRecords: () => [{ key: 'alpha', serverName: 'alpha' }],
      getBindings: () => [{ connectionKey: 'alpha', global: false, projects: ['a'] }],
      workspaceIdForAgent: current => tracker.resolveWorkspaceId(current),
    });
    t.after(() => { tracker.dispose(); scopes.dispose(); });
    scopes.mountAgents(host.agentCtx);
    let attempts = 0;
    const tools = failure === 'restrict' ? agent.ctx.tools : host.ctx.tools;
    const method = failure === 'restrict' ? 'restrict' : 'definitions';
    const original = tools[method];
    tools[method] = (...args) => {
      if (++attempts === 1 || (failure === 'persistent' && attempts <= 2)) throw Error('temporarily unavailable');
      return original(...args);
    };
    host.emit('domain/changed', { domain: 'workspace', table: 'workspaces', key: 'a',
      operation: 'put', value: { sessionIds: [] } });
    const name = 'mcp__alpha__ping';
    assert.ok([...host.guards][0]({ name, agent }));
    owner.sessionIds = [];
    await new Promise(done => setImmediate(done));
    assert.equal(attempts, 2);
    const turn = () => host.emit('session/event', agent.session, { type: 'turn/start' });
    turn();
    assert.ok(scopeDenied().has(name));
    turn();
    assert.equal(attempts, failure === 'persistent' ? 3 : 2);
  });
}

test('a delayed membership update stops triggering refreshes once the registry catches up', async () => {
  const host = makeHarness();
  const owner = { id: 'a', sessionIds: [] };
  host.ctx.workspaceRegistry = { get: () => owner, environments: {} };
  let refreshes = 0;
  const tracker = createLiveWorkspaceTracker(host.ctx, { onDirectoryChange() { refreshes++; } });
  host.emit('domain/changed', {
    domain: 'workspace', table: 'workspaces', key: owner.id, operation: 'put', value: { sessionIds: ['s'] },
  });
  await new Promise(resolve => setImmediate(resolve));
  owner.sessionIds = ['s'];
  const turn = () => host.emit('session/event', { id: 's' }, { type: 'turn/start' });
  turn();
  const settled = refreshes;
  assert.ok(settled > 0);
  turn();
  assert.equal(refreshes, settled);
  tracker.dispose();
});
