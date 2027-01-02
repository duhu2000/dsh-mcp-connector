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

// Anchor at an isolated npm install of @deepseek-ai/dsh. Use the host's actual
// registry, JSON storage, AgentLoop, tool dispatcher and JSONL session log.
const anchor = process.env.DSH_WORKSPACE_HOST_INTEGRATION_ANCHOR;
const options = { skip: !anchor, timeout: 20_000 };
const toolA = 'mcp__fixture_a__read';
const toolB = 'mcp__fixture_b__read';
const sessionTool = 'mcp__fixture_session__read';
const globalTool = 'mcp__fixture_global__read';
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { withDirectory = true, nestedProject = false } = {}) {
  const require = createRequire(anchor);
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const version = require('@deepseek-ai/dsh-workspace/package.json').version;
  if (process.env.DSH_SESSION_HOST_VERSION) assert.equal(version, process.env.DSH_SESSION_HOST_VERSION);
  const { Context } = await load('cordis');
  const { DomainFacility } = await load('dsh-storage-domain');
  const { JsonStorageBackend } = await load('dsh-storage-json');
  const legacy = version === '0.2.2-rc.1';
  const { ToolStep } = legacy ? {} : await load('dsh-tools/pipeline');
  const { createUserMessage, LlmAdapter } = await load('dsh-llm');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-live-workspace-')));
  const ctx = new Context();
  const storage = new JsonStorageBackend(join(root, 'storages'));
  t.after(async () => {
    try {
      await ctx.fiber.dispose();
    } finally {
      await storage.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  const [a, b, sub, nested, outside, extra] = ['a', 'b', 'a/sub', 'b/nested', 'outside', 'extra'].map(p => join(root, p));
  for (const path of [sub, nested, outside, extra]) await mkdir(path, { recursive: true });
  ctx.provide('storage', { backend: { get: () => storage } });
  ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'json', routes: {} }));
  async function install(name, config = {}) {
    const pkg = await load('dsh-' + name);
    const fiber = ctx.plugin(pkg.default ?? pkg, config);
    await fiber.await();
    // Newer Cordis fibers are thenable, so returning one here would yield the plugin instance.
    return { dispose: () => fiber.dispose() };
  }
  const sessions = legacy ? ['session'] : ['session-store', 'session-data-persisted'];
  for (const name of ['llm', ...sessions, 'session-projection', 'system-prompt']) await install(name);
  await install('fs-local', { cwd: root });
  const directory = withDirectory ? await install('working-directory') : undefined;
  await install('session-persistence-jsonl', { root: join(root, 'logs'), compression: 'none' });
  const native = legacy ? 'tool-executor-native' : 'tool-registry-native';
  for (const name of ['tools', native, 'agent', 'agent-loop', 'workspace']) await install(name);
  const registry = ctx.workspaceRegistry;
  const projectA = await registry.create(a, 'A');
  const projectB = await registry.create(nestedProject ? sub : b, 'B');
  const modern = typeof registry.resolveBySession === 'function';
  if (version.split('.', 2).join('.') === '0.4') {
    assert.equal(modern, true);
    assert.equal(typeof registry.environments?.setResources, 'function');
    assert.equal(typeof projectA.detachSession, 'function');
    assert.equal('path' in projectA, false);
  }
  if (modern) {
    await install('sandbox-policy');
    await install('session-environment');
  }
  const records = ['a', 'b', 'session', 'global'].map(key => ({
    key, name: key, serverName: 'fixture_' + key, enabled: true, injectionMode: key === 'session' ? 'session' : 'always',
  }));
  const bindings = records.map(({ key }) => ({
    connectionKey: key, global: key === 'global', projects: key === 'global' ? [] : [key === 'b' ? projectB.id : projectA.id],
  }));
  const tools = [toolA, toolB, sessionTool, globalTool];
  const calls = [];
  let injection;
  let workspaceIdForAgent;
  let refreshes = 0;
  const connector = {
    inject: ['tools', 'agents', 'workspaceRegistry'],
    apply(pluginCtx) {
      const tracker = createLiveWorkspaceTracker(pluginCtx, {
        onDirectoryChange() {
          refreshes++;
          scope.refresh();
          injection.refresh();
        },
      });
      workspaceIdForAgent = tracker.resolveWorkspaceId;
      const shared = { getRecords: () => records, workspaceIdForAgent };
      const scope = createHostScopeController(pluginCtx, {
        ...shared, getBindings: () => bindings, onScopeApplied: tracker.recordScope,
      });
      injection = createSessionToolInjectionController(pluginCtx, {
        ...shared,
        isRecordVisible: (record, agent) => connectionVisibleInWorkspace(
          bindings.find(binding => binding.connectionKey === record.key),
          workspaceIdForAgent(agent),
        ),
      });
      for (const name of tools) {
        pluginCtx.tools.register({
          name, description: 'Fixture tool', parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object' }, render: () => [] },
          async execute() { calls.push(name); return {}; },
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
  };
  let mounted = ctx.plugin(connector);
  await mounted.await();
  async function reload() {
    await mounted.dispose();
    mounted = ctx.plugin(connector);
    await mounted.await();
  }

  async function check(agent, workspace, ...expected) {
    expected.push(globalTool);
    const toolStep = ToolStep?.capture(ctx.tools, agent);
    assert.equal(workspaceIdForAgent(agent), workspace?.id);
    assert.equal(injection.status(agent).workspaceId, workspace?.id ?? null);
    const declarations = toolStep?.declarations ?? ctx.tools.schemas(agent);
    assert.deepEqual(declarations.map(d => d.name).sort(), [...expected].sort());
    calls.length = 0;
    for (const name of tools) {
      assert.equal(Boolean(agent.ctx.tools.get(name, agent)), expected.includes(name), name);
      assert.equal(Boolean(ctx.tools.checkGuards({ agent, name, arguments: {} })), !expected.includes(name), name);
      await ctx.tools.execute({ agent, toolStep, signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: 'fixture-call', name, arguments: '{}' }] });
    }
    assert.deepEqual(calls, expected);
  }
  const create = (sessionId, cwd = a) => ctx.agents.create({
    sessionId, agentOptions: { provider: 'offline', model: 'fixture' }, meta: { cwd },
  });
  const activate = agent => injection.activate(agent, {
    connectionKey: 'session', publicNames: [sessionTool], confirmed: true, expectedRevision: 0,
  });
  return { a, b, sub, nested, outside, extra, ctx, registry, projectA, projectB, modern, legacy, activate,
    create, check, createUserMessage, LlmAdapter, directory, install, reload, refreshes: () => refreshes };
}

test('real DSH first tool declaration sees membership attached after agent creation', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('first-turn');
  if (f.modern) assert.equal(agent.ctx.tools.get(toolA, agent), undefined);
  let declared;
  f.ctx.systemPrompt.tools(({ toolStep, scope, toolSet }) => {
    declared = (toolStep?.declarations ?? f.ctx.tools.schemas(scope, toolSet)).map(d => d.name).sort();
    return { schemas: [] };
  });
  // Stop before model access. The host has already captured the first tool step.
  f.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }));
  await f.projectA.attachSession(agent.id);
  agent.followup(f.createUserMessage({ content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } }));
  await agent.whenIdle();
  assert.deepEqual(declared, [toolA, globalTool]);
  await f.check(agent, f.projectA, toolA);
});

test('real DSH updates project and activated tools on root changes and JSONL resume', options, async t => {
  const f = await fixture(t);
  const handle = await f.create('live-directory');
  const { agent } = handle;
  await f.projectA.attachSession(agent.id);
  f.activate(agent);
  await f.ctx.workingDirectory.set(agent, f.sub);
  assert.equal(agent.session.header.cwd, f.a);
  await f.check(agent, f.projectA, toolA, sessionTool);
  await f.ctx.workingDirectory.set(agent, f.nested);
  if (f.modern) await f.check(agent, undefined);
  else await f.check(agent, f.projectB, toolB);
  await f.ctx.workingDirectory.set(agent, f.outside);
  await f.check(agent, undefined);
  await f.ctx.workingDirectory.set(agent, f.a);
  await f.check(agent, f.projectA, toolA, sessionTool);
  await f.ctx.workingDirectory.set(agent, f.sub);
  await handle.dispose();
  const resumed = await f.ctx.agents.resume({ resumeSessionId: agent.id });
  assert.equal(f.ctx.workingDirectory.get(resumed.agent.session), f.sub);
  await f.check(resumed.agent, f.projectA, toolA);
});

test('real DSH reconciles membership and resource changes without a directory event', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('membership');
  await f.projectA.attachSession(agent.id);
  await nextTurn();
  await f.check(agent, f.projectA, toolA);
  if (f.modern) await t.test('resource removal, subdirectory access and project switch', async () => {
    const setRoots = (workspace, ...paths) => f.registry.environments.setResources(
      workspace.defaultEnvironmentId, paths.map(path => ({ kind: 'dir', path })),
    );
    await setRoots(f.projectA, f.a, f.extra);
    await f.ctx.workingDirectory.set(agent, f.extra);
    await f.check(agent, f.projectA, toolA);
    await setRoots(f.projectA, f.a);
    await f.check(agent, undefined);
    await setRoots(f.projectB, f.a);
    await f.ctx.workingDirectory.set(agent, f.sub);
    await f.check(agent, f.projectA, toolA);
    await f.projectA.detachSession(agent.id);
    await f.check(agent, undefined);
    await f.projectB.attachSession(agent.id);
    await f.check(agent, f.projectB, toolB);
  });
});

test('real DSH never sends revoked declarations to the next step of the same turn', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('multi-step');
  await f.projectA.attachSession(agent.id);
  f.activate(agent);
  const message = () => f.createUserMessage({ content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } });
  const requests = [];
  const errors = [];
  f.ctx.on('agent/error', ({ error }) => errors.push(error));
  f.ctx.llm.registerAdapter(['offline'], new class extends f.LlmAdapter {
    async prepareCall(provider, id) {
      return {
        model: { provider, id, name: id },
        async *stream({ tools }) {
          requests.push(tools.map(tool => tool.name).sort());
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: 'ok' };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    }
  }());
  const turns = [];
  f.ctx.on('agent/turn-stopping', async ({ turn }) => {
    turns.push(turn);
    if (requests.length !== 1) return;
    if (f.modern) await f.projectA.detachSession(agent.id);
    else await f.ctx.workingDirectory.set(agent, f.b);
    agent.steer(message());
  });
  agent.followup(message());
  await agent.whenIdle();
  assert.deepEqual(errors, []);
  assert.deepEqual(turns, [1, 1]);
  assert.deepEqual(requests, [[toolA, globalTool, sessionTool], f.modern ? [globalTool] : [toolB, globalTool]]);
  if (f.modern) await f.check(agent, undefined);
  else await f.check(agent, f.projectB, toolB);
});

test('real DSH refreshes project tools when a late directory service starts and stops', options, async t => {
  const f = await fixture(t, { withDirectory: false });
  const { agent } = await f.create('late-directory');
  await f.projectA.attachSession(agent.id);
  await nextTurn();
  if (f.modern) await f.check(agent, undefined);
  else await f.check(agent, f.projectA, toolA);
  const directory = await f.install('working-directory');
  await f.check(agent, f.projectA, toolA);
  await directory.dispose();
  assert.equal(f.ctx.get('workingDirectory'), undefined);
  await f.check(agent, undefined);
});

test('real DSH keeps an unmoved project through ordinary turns and cold resume without a directory service', options, async t => {
  const f = await fixture(t, { withDirectory: false });
  const handle = await f.create('no-directory');
  const { agent } = handle;
  await f.projectA.attachSession(agent.id);
  const check = current => f.modern ? f.check(current, undefined) : f.check(current, f.projectA, toolA);
  await check(agent);
  f.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }));
  agent.followup(f.createUserMessage({ content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } }));
  await agent.whenIdle();
  assert.ok(agent.session.seq > 0);
  await check(agent);
  await handle.dispose();
  await f.reload();
  const resumed = await f.ctx.agents.resume({ resumeSessionId: agent.id });
  await nextTurn();
  await check(resumed.agent);
});

test('real DSH reload batches history checks for active sessions without a directory service', options, async t => {
  const f = await fixture(t, { withDirectory: false });
  const agents = [];
  f.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }));
  for (const project of [f.projectA, f.projectB, f.projectA]) {
    const { agent } = await f.create('batch-' + agents.length, project === f.projectA ? f.a : f.b);
    await project.attachSession(agent.id);
    agent.followup(f.createUserMessage({ content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } }));
    await agent.whenIdle();
    agents.push(agent);
  }
  const before = f.refreshes();
  await f.reload();
  await nextTurn();
  assert.equal(f.refreshes() - before, f.modern || f.legacy ? 0 : 1);
  for (const agent of agents) {
    if (f.modern) await f.check(agent, undefined);
    else if (agent === agents[1]) await f.check(agent, f.projectB, toolB);
    else await f.check(agent, f.projectA, toolA);
  }
});

test('real DSH isolates old directory events without a directory service', options, async t => {
  const f = await fixture(t, { withDirectory: false });
  const { agent } = await f.create('unmoved');
  const other = await f.create('moved', f.b);
  await f.projectA.attachSession(agent.id);
  await f.projectB.attachSession(other.agent.id);
  other.agent.session.append('working-directory/change', { cwd: f.a });
  await f.check(other.agent, undefined);
  await other.dispose();
  if (f.modern) await f.check(agent, undefined);
  else await f.check(agent, f.projectA, toolA);
  const resumed = await f.ctx.agents.resume({ resumeSessionId: 'moved' });
  await nextTurn();
  await f.check(resumed.agent, undefined);
});

test('real DSH loses project access on directory service unload and restores the live root on reload', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('directory-reload');
  await f.projectA.attachSession(agent.id);
  f.activate(agent);
  if (!f.modern) await f.ctx.workingDirectory.set(agent, f.b);
  await nextTurn();
  if (f.modern) await f.check(agent, f.projectA, toolA, sessionTool);
  else await f.check(agent, f.projectB, toolB);
  await f.directory.dispose();
  await f.check(agent, undefined);
  await f.install('working-directory');
  if (f.modern) await f.check(agent, f.projectA, toolA, sessionTool);
  else await f.check(agent, f.projectB, toolB);
});

test('real DSH connector reload cannot restore the original project during a directory outage', options, async t => {
  const f = await fixture(t);
  const handle = await f.create('connector-reload');
  const { agent } = handle;
  await f.projectA.attachSession(agent.id);
  await f.ctx.workingDirectory.set(agent, f.b);
  await f.directory.dispose();
  await f.reload();
  await f.check(agent, undefined);
  await handle.dispose();
  await f.reload();
  const resumed = await f.ctx.agents.resume({ resumeSessionId: agent.id });
  await f.check(resumed.agent, undefined);
  await nextTurn();
  await f.check(resumed.agent, undefined);
  await f.install('working-directory');
  assert.equal(f.ctx.workingDirectory.get(resumed.agent.session), f.b);
  if (f.modern) await f.check(resumed.agent, undefined);
  else await f.check(resumed.agent, f.projectB, toolB);
});

test('real DSH ignores workspace metadata and unrelated environments but refreshes active roots', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('metadata');
  await f.projectA.attachSession(agent.id);
  await nextTurn();
  await f.check(agent, f.projectA, toolA);
  const before = f.refreshes();
  await f.projectA.setTitle('Renamed A');
  await f.projectB.setTitle('Renamed B');
  const unrelated = await f.registry.create(f.extra, 'Other');
  await f.registry.delete(unrelated.id);
  if (f.modern) {
    await f.registry.environments.setResources(f.projectB.defaultEnvironmentId, [{ kind: 'dir', path: f.a }]);
  }
  await nextTurn();
  assert.equal(f.refreshes(), before);
  await f.check(agent, f.projectA, toolA);
  if (f.modern) {
    await f.registry.environments.setResources(f.projectA.defaultEnvironmentId, [{ kind: 'dir', path: f.extra }]);
    assert.equal(f.refreshes(), before + 1);
    await f.check(agent, undefined);
    await f.registry.environments.setResources(f.projectA.defaultEnvironmentId, [{ kind: 'dir', path: f.a }]);
    await f.check(agent, f.projectA, toolA);
    await f.registry.delete(f.projectA.id);
    await f.check(agent, undefined);
  }
});

test('real DSH removes deleted project tools but skips deletion after the last agent leaves', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('still-active');
  await f.projectA.attachSession(agent.id);
  f.activate(agent);
  const other = await f.create('leaving', f.b);
  await f.projectB.attachSession(other.agent.id);
  await f.check(other.agent, f.projectB, toolB);
  await other.dispose();
  await nextTurn();
  const before = f.refreshes();
  await f.registry.delete(f.projectB.id);
  await nextTurn();
  assert.equal(f.refreshes(), before);
  await f.check(agent, f.projectA, toolA, sessionTool);
  await f.registry.delete(f.projectA.id);
  await f.check(agent, undefined);
  assert.equal(f.refreshes(), before + 1);
});

test('real DSH refreshes path-based ownership when registering and removing a nested project', options, async t => {
  const f = await fixture(t);
  const { agent } = await f.create('nested-registration');
  await f.projectA.attachSession(agent.id);
  await f.ctx.workingDirectory.set(agent, f.sub);
  await f.check(agent, f.projectA, toolA);
  const nested = await f.registry.create(f.sub, 'Nested');
  if (f.modern) await f.check(agent, f.projectA, toolA);
  else await f.check(agent, nested);
  await f.registry.delete(nested.id);
  await f.check(agent, f.projectA, toolA);
});

test('real DSH distinguishes a case alias from a distinct directory on case-sensitive filesystems', options, async t => {
  const f = await fixture(t);
  const alternate = join(f.a, '..', 'A');
  const same = await realpath(alternate).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }) === await realpath(f.a);
  if (!same) await mkdir(alternate);
  // RC hosts require the original session directory to match at attach time.
  const handle = await f.create('case-spelling', same || f.modern ? alternate : f.a);
  await f.projectA.attachSession(handle.agent.id);
  await nextTurn();
  const check = agent => same ? f.check(agent, f.projectA, toolA) : f.check(agent, undefined);
  if (same || f.modern) await check(handle.agent);
  handle.agent.session.append(f.legacy ? 'working-directory/change' : 'workspace-root/change', { cwd: alternate });
  await check(handle.agent);
  await handle.dispose();
  const { agent } = await f.ctx.agents.resume({ resumeSessionId: 'case-spelling' });
  await check(agent);
});

test('real DSH keeps explicit ownership for nested and shared roots across two live sessions', options, async t => {
  const f = await fixture(t, { nestedProject: true });
  const { agent: first } = await f.create('parent-project');
  const { agent: second } = await f.create('nested-project', f.sub);
  await f.projectA.attachSession(first.id);
  await f.projectB.attachSession(second.id);
  f.activate(first);
  await f.ctx.workingDirectory.set(first, f.sub);
  await f.check(second, f.projectB, toolB);
  if (!f.modern) return f.check(first, f.projectB, toolB);
  await f.check(first, f.projectA, toolA, sessionTool);
  await f.registry.environments.setResources(f.projectB.defaultEnvironmentId, [{ kind: 'dir', path: f.a }]);
  await f.check(second, f.projectB, toolB);
  await f.check(first, f.projectA, toolA, sessionTool);
  // A recorded environment describes the session's folders, not its current membership.
  first.session.append('environment/change', { id: f.projectA.defaultEnvironmentId });
  await f.projectA.detachSession(first.id);
  await f.projectB.attachSession(first.id);
  await f.check(first, f.projectB, toolB);
});

test('real DSH follows the host directory event format when resuming saved sessions', options, async t => {
  const f = await fixture(t);
  for (const moved of [false, true]) {
    const handle = await f.create(moved ? 'modern-move' : 'legacy-only');
    const { id, session } = handle.agent;
    await f.projectA.attachSession(id);
    if (moved && !f.legacy) session.append('workspace-root/change', { cwd: f.b });
    session.append('working-directory/change', { cwd: moved ? f.a : f.b });
    await handle.dispose();
    const { agent } = await f.ctx.agents.resume({ resumeSessionId: id });
    const inB = f.legacy ? !moved : moved;
    assert.equal(f.ctx.workingDirectory.get(agent.session), inB ? f.b : f.a);
    if (!inB) await f.check(agent, f.projectA, toolA);
    else if (f.modern) await f.check(agent, undefined);
    else await f.check(agent, f.projectB, toolB);
  }
});
