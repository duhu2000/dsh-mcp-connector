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
  return { ctx, agentCtx, move, workspaces, guards, makeAgent };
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
