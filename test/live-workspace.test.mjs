import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createLiveWorkspaceTracker } from '../lib/live-workspace.js';
import { createHostScopeController, connectionVisibleInWorkspace } from '../lib/connection-scopes.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

const anchor = process.env.DSH_SESSION_HOST_INTEGRATION_ANCHOR;
let nativeHost;
if (anchor) {
  const require = createRequire(anchor);
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  nativeHost = { ...await load('@deepseek-ai/cordis'), ...await load('@deepseek-ai/dsh-tools'),
    ...await load('@deepseek-ai/dsh-tools/pipeline'), ...await load('@deepseek-ai/dsh-scope') };
}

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
  return { ctx, agentCtx, emit, move, workspaces, guards, makeAgent };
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

test('directory changes fail closed without a live directory and disposal clears tracking', () => {
  const host = makeHarness();
  const tracker = createLiveWorkspaceTracker(host.ctx);
  const first = host.makeAgent().agent;
  const other = host.makeAgent('other').agent;
  const workspace = (agent) => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  assert.equal(workspace(first), 'ws-a');
  host.move(first, PATH_A);
  host.workspaces[0].sessionIds = [];
  host.workspaces[1].sessionIds = ['sess-1'];
  assert.equal(workspace(first), 'ws-a');
  host.workspaces[0].sessionIds = ['sess-1'];
  host.workspaces[1].sessionIds = [];
  host.move(first, '');
  assert.equal(workspace(first), undefined);
  assert.equal(workspace(other), 'ws-a');
  host.ctx.get = () => undefined;
  assert.equal(workspace(first), undefined);
  host.emit('session/disposed', first.session);
  assert.equal(workspace(first), 'ws-a');
  host.emit('session/event', first.session, { type: 'workspace-root/change' });
  assert.equal(workspace(first), undefined);
  tracker.dispose();
  assert.equal(workspace(first), 'ws-a');
});

test('interleaved session directory changes remain isolated', () => {
  const host = makeHarness();
  const tracker = createLiveWorkspaceTracker(host.ctx);
  const first = host.makeAgent('sess-1').agent;
  const second = host.makeAgent('sess-2').agent;
  const workspace = (agent) => tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces });
  host.move(first, PATH_B);
  host.move(second, PATH_UNREGISTERED);
  assert.equal(workspace(first), 'ws-b');
  assert.equal(workspace(second), undefined);
  host.move(second, PATH_B);
  host.move(first, PATH_A);
  assert.equal(workspace(first), 'ws-a');
  assert.equal(workspace(second), 'ws-b');
  tracker.dispose();
});

test('live cd updates session activation and native dispatch', { skip: !nativeHost, timeout: 20000 }, async () => {
  const root = new nativeHost.Context();
  root.provide('systemPrompt', { tools() {} });
  const directories = new WeakMap();
  root.provide('workingDirectory', { get: (session) => directories.get(session) });
  root.plugin(nativeHost.ToolRuntime);
  try {
    await new Promise((resolve, reject) => root.plugin({
      inject: ['tools'],
      async apply(ctx) {
        const agent = { id: 'sess-1', session: { id: 'sess-1', header: { cwd: PATH_A } } };
        const scope = nativeHost.createScope(ctx, agent);
        agent.ctx = scope.ctx;
        let tracker;
        let scopes;
        let injection;
        try {
          ctx.tools.setRoot(new nativeHost.NativeToolRegistry());
          const calls = [];
          for (const serverName of ['alpha', 'beta']) {
            const name = `mcp__${serverName}__ping`;
            ctx.tools.register({ name, description: 'workspace dispatch fixture', parameters: { type: 'object', properties: {} },
              output: { schema: { type: 'object' }, render: () => [] },
              async execute() { calls.push(name); return {}; } });
          }
          const workspaces = [{ id: 'a', path: PATH_A, sessionIds: ['sess-1'] }, { id: 'b', path: PATH_B, sessionIds: [] }];
          const bindings = ['alpha', 'beta'].map((key, i) => ({ connectionKey: key, scope: 'project', workspaceIds: [i ? 'b' : 'a'], projects: [i ? 'b' : 'a'] }));
          const records = ['alpha', 'beta'].map((key) => ({ key, serverName: key, name: key, enabled: true, injectionMode: 'session' }));
          tracker = createLiveWorkspaceTracker(ctx, { onDirectoryChange: () => { scopes.refresh(); injection.refresh(); } });
          const workspaceIdForAgent = (a) => tracker.resolveWorkspaceId(a, { workspaces });
          scopes = createHostScopeController(ctx, { getBindings: () => bindings, getRecords: () => records, workspaceIdForAgent });
          injection = createSessionToolInjectionController(ctx, { getRecords: () => records, workspaceIdForAgent,
            isRecordVisible: (record, a) => connectionVisibleInWorkspace(bindings.find((b) => b.connectionKey === record.key), workspaceIdForAgent(a)) });
          const agents = { agents: { list: () => [agent] }, on: ctx.on.bind(ctx) };
          scopes.mountAgents(agents);
          injection.mountAgents(agents);
          const dispatch = async (name) => (await ctx.tools.execute({ agent, signal: new AbortController().signal,
            calls: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }] })).results[0].result;
          const activate = (connectionKey) => {
            const input = { connectionKey, publicNames: [`mcp__${connectionKey}__ping`] };
            const preview = injection.previewActivation(agent, input);
            injection.activate(agent, { ...input, expectedRevision: preview.baseRevision, confirmed: true });
          };
          activate('alpha');
          assert.equal((await dispatch('mcp__alpha__ping')).isError, false);
          directories.set(agent.session, PATH_B);
          await ctx.parallel('session/event', agent.session, { type: 'working-directory/change', data: { cwd: PATH_B } });
          assert.equal(workspaceIdForAgent(agent), 'b');
          assert.equal((await dispatch('mcp__alpha__ping')).isError, true);
          assert.equal((await dispatch('mcp__beta__ping')).isError, true);
          activate('beta');
          assert.equal((await dispatch('mcp__beta__ping')).isError, false);
          assert.deepEqual(calls, ['mcp__alpha__ping', 'mcp__beta__ping']);
          resolve();
        } catch (error) { reject(error); }
        finally { injection?.dispose(); scopes?.dispose(); tracker?.dispose(); await scope.dispose(); }
      },
    }));
  } finally { await root.fiber.dispose(); }
});

test('workspace identity preserves leading and trailing whitespace and case', () => {
  const host = makeHarness();
  const tracker = createLiveWorkspaceTracker(host.ctx);
  const root = path.resolve('/tmp/identity');
  const workspaces = ['repo', 'repo ', ' repo', 'Repo'].map((name) => ({ id: name, path: path.join(root, name), sessionIds: [] }));
  const agent = host.makeAgent('x', workspaces[0].path).agent;
  for (const workspace of workspaces) {
    host.move(agent, workspace.path);
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces }), workspace.id);
    host.move(agent, path.join(workspace.path, 'child'));
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces }), workspace.id);
  }
  tracker.dispose();
});

test('workingDirectory read errors fail closed and later lookups recover', () => {
  const host = makeHarness();
  const originalGet = host.ctx.get;
  let ready = false;
  host.ctx.get = (name) => { if (!ready) throw new Error('unavailable'); return originalGet(name); };
  const tracker = createLiveWorkspaceTracker(host.ctx);
  const agent = host.makeAgent().agent;
  host.move(agent, PATH_B);
  assert.equal(tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces }), undefined);
  ready = true;
  assert.equal(tracker.resolveWorkspaceId(agent, { workspaces: host.workspaces }), 'ws-b');
  tracker.dispose();
});
