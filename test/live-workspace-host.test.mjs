import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHostScopeController, connectionVisibleInWorkspace } from '../lib/connection-scopes.js';
import { createLiveWorkspaceTracker } from '../lib/live-workspace.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

// Point the anchor at packages/session/working-directory/package.json in a
// built DSH source checkout. The runtime, filesystem and JSONL backend are real.
// No model, credentials, profile or network connections are used.
const anchor = process.env.DSH_WORKSPACE_HOST_INTEGRATION_ANCHOR;
const options = { skip: !anchor, timeout: 20_000 };
const toolA = 'mcp__fixture_a__read';
const toolB = 'mcp__fixture_b__read';

async function fixture(t) {
  const require = createRequire(anchor);
  const load = (name, from = require) => import(pathToFileURL(from.resolve(name)).href);
  const { Context } = await load('@deepseek-ai/cordis');
  const { default: LocalFileSystem } = await load('@deepseek-ai/dsh-fs-local');
  const { default: WorkingDirectory } = await load('@deepseek-ai/dsh-working-directory');
  const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load('@deepseek-ai/dsh-agent-loop-testkit');
  const fromTestkit = createRequire(require.resolve('@deepseek-ai/dsh-agent-loop-testkit'));
  const fromLoop = createRequire(fromTestkit.resolve('@deepseek-ai/dsh-agent-loop'));
  const persistence = await load('@deepseek-ai/dsh-session-persistence-jsonl', fromLoop);

  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-live-workspace-')));
  const ctx = new Context();
  t.after(async () => {
    try {
      await ctx.fiber.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const a = join(root, 'a');
  const b = join(root, 'b');
  const nested = join(b, 'nested');
  const outside = join(root, 'outside');
  for (const path of [a, nested, outside]) await mkdir(path, { recursive: true });
  await mountAgentLoopTestDependencies(ctx);
  await ctx.plugin(LocalFileSystem, { cwd: root });
  await ctx.plugin(WorkingDirectory, {});
  await ctx.plugin(persistence, { root: join(root, 'logs'), compression: 'none' });
  const harness = await mountAgentLoopTestHarness(ctx);

  const workspaces = [
    { id: 'a', path: a, sessionIds: [] },
    { id: 'b', path: b, sessionIds: [] },
  ];
  const bindings = workspaces.map(({ id }) => ({ connectionKey: id, scope: 'project', workspaceIds: [id], projects: [id] }));
  const records = workspaces.map(({ id }) => ({
    key: id, name: id, serverName: 'fixture_' + id, enabled: true, injectionMode: id === 'a' ? 'session' : 'always',
  }));
  let scope;
  let injection;
  let workspaceIdForAgent;
  await ctx.plugin({
    inject: ['tools', 'agents'],
    apply(pluginCtx) {
      const tracker = createLiveWorkspaceTracker(pluginCtx, {
        onDirectoryChange() {
          scope.refresh();
          injection.refresh();
        },
      });
      workspaceIdForAgent = (agent) => tracker.resolveWorkspaceId(agent, { workspaces });
      const shared = { getRecords: () => records, workspaceIdForAgent };
      scope = createHostScopeController(pluginCtx, { ...shared, getBindings: () => bindings });
      injection = createSessionToolInjectionController(pluginCtx, {
        ...shared,
        isRecordVisible: (record, agent) => connectionVisibleInWorkspace(
          bindings.find((binding) => binding.connectionKey === record.key),
          workspaceIdForAgent(agent),
        ),
      });
      for (const name of [toolA, toolB]) {
        pluginCtx.tools.register({
          name, description: 'Fixture tool', parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object' }, render: () => [] },
          async execute() { return {}; },
        });
      }
      scope.mountAgents(pluginCtx);
      injection.mountAgents(pluginCtx);
      return () => {
        tracker.dispose();
        scope.dispose();
        injection.dispose();
      };
    },
  });

  const visible = (agent, name) => Boolean(agent.ctx.tools.get(name, agent));
  const denied = (agent, name) => Boolean(ctx.tools.checkGuards({ agent, name }));
  return { a, b, nested, outside, ctx, harness, workspaces, injection, workspaceIdForAgent, visible, denied };
}

test('real DSH updates scoped visibility and guards when the workspace root changes', options, async (t) => {
  const f = await fixture(t);
  const agent = await f.harness.create('live-directory', {}, { cwd: f.a });
  f.workspaces[0].sessionIds.push(agent.id);
  const activation = { connectionKey: 'a', publicNames: [toolA], confirmed: true, expectedRevision: 0 };
  f.injection.activate(agent, activation);
  assert.equal(f.visible(agent, toolA), true);
  assert.equal(f.denied(agent, toolA), false);
  assert.equal(f.visible(agent, toolB), false);

  await f.ctx.workingDirectory.set(agent, f.nested);
  assert.equal(agent.session.header.cwd, f.a);
  assert.equal(f.workspaceIdForAgent(agent), 'b');
  assert.equal(f.injection.status(agent).workspaceId, 'b');
  assert.equal(f.visible(agent, toolA), false);
  assert.equal(f.denied(agent, toolA), true);
  assert.equal(f.visible(agent, toolB), true);
  assert.equal(f.denied(agent, toolB), false);

  await f.ctx.workingDirectory.set(agent, f.outside);
  assert.equal(f.workspaceIdForAgent(agent), undefined);
  for (const name of [toolA, toolB]) {
    assert.equal(f.visible(agent, name), false);
    assert.equal(f.denied(agent, name), true);
  }

  await f.ctx.workingDirectory.set(agent, f.a);
  assert.equal(f.workspaceIdForAgent(agent), 'a');
  assert.equal(f.visible(agent, toolA), true);
  assert.equal(f.denied(agent, toolA), false);
});

test('real DSH resumes saved sessions using the host interpretation of old directory events', options, async (t) => {
  const f = await fixture(t);
  const cases = [
    ['legacy-only', [['working-directory/change', f.b]], f.a, 'a'],
    ['modern-move', [['workspace-root/change', f.b], ['working-directory/change', f.a]], f.b, 'b'],
  ];
  for (const [id, changes, cwd, workspace] of cases) {
    const seed = f.ctx.sessions.prepare(id, { meta: { cwd: f.a } });
    const writer = await f.ctx.sessionPersistence.create(seed.header);
    try {
      await writer.append(changes.map(([type, cwd], seq) => ({ type, data: { cwd }, seq, time: seq + 1 })));
    } finally {
      await writer.close();
    }
    f.workspaces[0].sessionIds.push(id);
    const handle = await f.ctx.agents.resume({ resumeSessionId: id });
    const agent = handle.agent;
    assert.equal(f.ctx.workingDirectory.get(agent.session), cwd);
    assert.equal(f.workspaceIdForAgent(agent), workspace);
    assert.equal(f.visible(agent, toolB), workspace === 'b');
    assert.equal(f.denied(agent, toolB), workspace !== 'b');
  }
});

test('real DSH keeps a resumed workspace closed when the live directory service is unavailable', options, async (t) => {
  const f = await fixture(t);
  const id = 'resumed-moved-directory';
  const seed = f.ctx.sessions.prepare(id, { meta: { cwd: f.a } });
  const writer = await f.ctx.sessionPersistence.create(seed.header);
  try {
    await writer.append([{ type: 'workspace-root/change', data: { cwd: f.b }, seq: 0, time: 1 }]);
  } finally {
    await writer.close();
  }
  f.workspaces[0].sessionIds.push(id);
  const handle = await f.ctx.agents.resume({ resumeSessionId: id });
  const agent = handle.agent;
  assert.equal(f.ctx.workingDirectory.get(agent.session), f.b);
  assert.equal(f.workspaceIdForAgent(agent), 'b');

  // 插件重载后的新跟踪器没有目录事件可依，只剩宿主投影；服务不可用时
  // 创建期 sessionIds（a）不能重新授予工作区 a 的工具。
  const tracker = createLiveWorkspaceTracker({
    get: (name) => (name === 'workingDirectory' ? undefined : f.ctx.get(name)),
    on: f.ctx.on.bind(f.ctx),
  });
  try {
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces: f.workspaces }), undefined);
  } finally {
    tracker.dispose();
  }
});

test('real DSH keeps a resumed workspace closed when the directory service reports an empty directory', options, async (t) => {
  const f = await fixture(t);
  const id = 'resumed-empty-directory';
  const seed = f.ctx.sessions.prepare(id, { meta: { cwd: f.a } });
  const writer = await f.ctx.sessionPersistence.create(seed.header);
  try {
    await writer.append([{ type: 'workspace-root/change', data: { cwd: f.b }, seq: 0, time: 1 }]);
  } finally {
    await writer.close();
  }
  f.workspaces[0].sessionIds.push(id);
  const handle = await f.ctx.agents.resume({ resumeSessionId: id });
  const agent = handle.agent;
  assert.equal(agent.session.header.cwd, f.a);

  // 目录服务还在，却对这个会话返回空目录；sessionProjections 仍是真实宿主投影。
  // 服务可用期间读到过实时目录、插件重载后读到空目录，都不能退回创建期 sessionIds（a）。
  const tracker = createLiveWorkspaceTracker({
    get: (name) => (name === 'workingDirectory' ? { get: () => '' } : f.ctx.get(name)),
    on: f.ctx.on.bind(f.ctx),
  });
  try {
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces: f.workspaces }), undefined);
  } finally {
    tracker.dispose();
  }
});

test('real DSH keeps creation membership when the host confirms the original directory', options, async (t) => {
  const f = await fixture(t);
  const agent = await f.harness.create('empty-directory-same-root', {}, { cwd: f.a });
  f.workspaces[0].sessionIds.push(agent.id);

  // 目录服务返回空目录，但权威投影确认会话仍在创建期目录 a：此时创建期归属仍然成立，
  // 不能因为一次读不到就把工作区 a 的工具也藏起来。
  const tracker = createLiveWorkspaceTracker({
    get: (name) => (name === 'workingDirectory' ? { get: () => '' } : f.ctx.get(name)),
    on: f.ctx.on.bind(f.ctx),
  });
  try {
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces: f.workspaces }), 'a');
  } finally {
    tracker.dispose();
  }
});
