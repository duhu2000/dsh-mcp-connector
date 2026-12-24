import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { registerSlashMcp } from '../lib/slash-mcp.js';

// Public tool names observed by the isolated fake Host. Using the real
// session-injection controller and the real /mcp command handler keeps this
// suite an end-to-end contract test without needing an external Host process.
//
// Test harness boundary: `ctx.tools.restrict` is a simulated in-memory layer
// (mutable deny Sets), while the execution boundary is the real
// `ctx.tools.guard` registered by createSessionToolInjectionController. This
// is NOT a real desktop Host; it verifies the command/controller contract
// against a minimal fake Host surface.
const T1 = 'mcp__alpha__t1';
const T2 = 'mcp__alpha__t2';
const T3 = 'mcp__alpha__t3';
const B1 = 'mcp__beta__b1';
const ALL_TOOLS = [T1, T2, T3, B1];

const ALPHA_RECORD = Object.freeze({
  key: 'conn-a',
  name: 'Alpha',
  serverName: 'alpha',
  injectionMode: 'session',
  enabled: true,
  description: '',
});
const BETA_RECORD = Object.freeze({
  key: 'conn-b',
  name: 'Beta',
  serverName: 'beta',
  injectionMode: 'session',
  enabled: true,
  description: '',
});

const expectedTargetError = (sessionId) => (
  `目标子会话不存在、不可访问或不是当前会话的直属 subagent（仅接受精确 sessionId）：${sessionId}`
);

function createGrantHarness() {
  let clock = Date.now();
  const agents = [];
  const records = [ALPHA_RECORD, BETA_RECORD];
  const observed = [...ALL_TOOLS];
  const guards = new Set();
  const listeners = new Map();
  const registered = [];
  const failRestrict = new Set();
  const activateCalls = [];
  const deactivateCalls = [];

  const emit = (event, payload = {}) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  const on = (event, listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(listener);
    return () => listeners.get(event)?.delete(listener);
  };

  // The Host Agent Session service shape consumed by lib/index.js and
  // lib/slash-mcp.js (list + get). `list()` returns the live instances.
  const agentService = {
    list: () => [...agents],
    get: (id) => agents.find((agent) => agent.id === id),
  };
  const agentCtx = { agents: agentService, on };

  const ctx = {
    tools: {
      definitions: () => observed.map((name) => ({ name })),
      guard(fn) {
        guards.add(fn);
        return () => guards.delete(fn);
      },
      restrict() {
        return () => {};
      },
    },
    inject(deps, callback) {
      const list = Array.isArray(deps) ? deps : [deps];
      const disposers = [];
      const scope = {
        effect(fn) {
          const dispose = fn();
          if (typeof dispose === 'function') disposers.push(dispose);
          return dispose;
        },
      };
      if (list.includes('commands')) {
        scope.commands = {
          register(command) {
            registered.push(command);
            return () => {
              const index = registered.indexOf(command);
              if (index >= 0) registered.splice(index, 1);
            };
          },
        };
      }
      if (list.includes('agents')) scope.agents = agentService;
      const result = callback(scope);
      if (typeof result === 'function') disposers.push(result);
      return () => {
        while (disposers.length > 0) {
          const dispose = disposers.pop();
          try {
            dispose();
          } catch {
            // Ignore disposal noise in the isolated harness.
          }
        }
      };
    },
  };

  const controller = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent?.workspaceId,
    now: () => clock,
    logger: { warn() {} },
  });
  controller.mountAgents(agentCtx);

  const originalActivate = controller.activate;
  const originalDeactivate = controller.deactivate;
  controller.activate = (agent, input, scope) => {
    activateCalls.push({ agent, input });
    return originalActivate.call(controller, agent, input, scope);
  };
  controller.deactivate = (agent, input, scope) => {
    deactivateCalls.push({ agent, input });
    return originalDeactivate.call(controller, agent, input, scope);
  };

  const disposeSlash = registerSlashMcp(ctx, {
    getRecords: () => records,
    getDescriptors: () => [],
    getDomainGroups: () => [],
    sessionInjection: controller,
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    getLiveAgents: () => agentService,
    workspaceIdForAgent: (agent) => agent?.workspaceId,
    logger: { warn() {}, error() {}, info() {} },
  });

  function makeAgent(id, {
    origin,
    parentSession,
    workspaceId = 'workspace-a',
    headerId = id,
    omitHeader = false,
  } = {}) {
    // `--sub` source fixtures are main sessions (origin undefined, no
    // parentSession) with non-empty id === session.header.id. Only target
    // subagent fixtures set origin:'subagent' + parentSession.
    const agent = {
      id,
      workspaceId,
      restrictions: new Set(),
      session: omitHeader ? {} : {
        header: {
          id: headerId,
          ...(origin !== undefined ? { origin } : {}),
          ...(parentSession !== undefined ? { parentSession } : {}),
        },
      },
      ctx: {
        tools: {
          restrict(config = {}) {
            if (failRestrict.has(agent)) throw new Error('simulated target restrict failure');
            const layer = new Set(Array.isArray(config.deny) ? config.deny : []);
            agent.restrictions.add(layer);
            return () => agent.restrictions.delete(layer);
          },
        },
      },
    };
    agents.push(agent);
    emit('agent/created', { agent });
    return agent;
  }

  function disposeAgent(agent) {
    const index = agents.indexOf(agent);
    if (index >= 0) agents.splice(index, 1);
    emit('agent/disposed', { agent });
  }

  const mcpCommand = () => {
    const command = registered.find((candidate) => candidate.name === 'mcp');
    assert.ok(command, 'the /mcp command must be registered');
    return command;
  };

  function run(line, agent) {
    assert.ok(line.startsWith('/mcp'), `expected a /mcp command line: ${line}`);
    return mcpCommand().handler({ rawInput: line.slice('/mcp'.length), agent });
  }

  const status = (agent) => controller.status(agent);

  function activeOf(agent) {
    return status(agent).active.map((entry) => entry.publicName).sort();
  }

  function deniedOf(agent) {
    return new Set([...agent.restrictions].flatMap((layer) => [...layer]));
  }

  function visibleTools(agent) {
    const denied = deniedOf(agent);
    return observed.filter((name) => !denied.has(name)).sort();
  }

  function guardFor(agent, name) {
    for (const guard of guards) {
      let verdict;
      try {
        verdict = guard({ name, agent });
      } catch (error) {
        return `guard error: ${error?.message ?? String(error)}`;
      }
      if (typeof verdict === 'string' && verdict.length > 0) return verdict;
      if (verdict) return String(verdict);
    }
    return undefined;
  }

  // Mirrors the Host dispatch order: a restricted tool is hidden before the
  // execution guard runs; guard returns a refusal string for blocked calls.
  function dispatch(agent, name) {
    if (!observed.includes(name)) return { ok: false, reason: 'unobserved tool' };
    if (deniedOf(agent).has(name)) return { ok: false, reason: 'restricted by Host toolFilter' };
    const verdict = guardFor(agent, name);
    if (verdict !== undefined) return { ok: false, reason: verdict };
    return { ok: true };
  }

  function activateTools(agent, connectionKey, publicNames, ttlMinutes = 30) {
    const before = status(agent);
    return controller.activate(agent, {
      connectionKey,
      publicNames,
      ttlMinutes,
      expectedRevision: before.revision,
      confirmed: true,
    });
  }

  function dispose() {
    if (typeof disposeSlash === 'function') disposeSlash();
    controller.dispose();
  }

  return {
    ctx,
    controller,
    guards,
    failRestrict,
    activateCalls,
    deactivateCalls,
    makeAgent,
    disposeAgent,
    run,
    status,
    activeOf,
    visibleTools,
    guardFor,
    dispatch,
    activateTools,
    dispose,
    advanceClock(delta) {
      clock += delta;
    },
  };
}

test('--sub 仅授予父会话当前持有的勾选子集，未选工具保持不可见且默认不可调用', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });

  // 子会话默认没有任何激活，即使父会话随后激活了工具。
  assert.equal(h.status(sub).activeCount, 0);
  assert.deepEqual(h.visibleTools(sub), []);
  assert.match(h.guardFor(sub, T1) ?? '', /未在当前会话激活或已过期/);
  assert.equal(h.dispatch(sub, T1).ok, false);

  h.activateTools(lead, 'conn-a', [T1, T2]);
  h.activateTools(lead, 'conn-b', [B1]);
  assert.deepEqual(h.activeOf(lead), [T1, T2, B1].sort());
  // 子会话仍未因父激活而获得任何工具（不能隐式继承）。
  assert.equal(h.status(sub).activeCount, 0);
  assert.deepEqual(h.visibleTools(sub), []);
  assert.equal(h.dispatch(sub, T1).ok, false);

  const leadBefore = h.status(lead);
  const result = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(result.kind, 'success', result.text);
  assert.match(result.text, /已为子会话 sub-1 激活：alpha\(2工具\)/);
  assert.match(result.text, /最终可调用性仍受子会话自身 Host 工具限制（含 toolFilter）约束/);

  // 只授予 alpha 连接上来源持有的 t1/t2：t3 未持有、beta b1 未选中均不会下发。
  assert.deepEqual(h.activeOf(sub), [T1, T2]);
  const subStatus = h.status(sub);
  assert.equal(subStatus.revision, 1);
  assert.equal(subStatus.maskSync, 'synced');
  for (const entry of subStatus.active) {
    assert.equal(entry.connectionKey, 'conn-a');
    assert.equal(entry.expiresAt - entry.activatedAt, 30 * 60_000);
  }

  // 父会话自身状态不受影响。
  assert.deepEqual(h.activeOf(lead), leadBefore.active.map((entry) => entry.publicName).sort());
  assert.equal(h.status(lead).revision, leadBefore.revision);

  // 未选工具对子会话不可见、不可调；已授予工具可见且通过执行边界。
  assert.deepEqual(h.visibleTools(sub), [T1, T2].sort());
  assert.equal(h.status(sub).hiddenCount, 2);
  assert.equal(h.dispatch(sub, T1).ok, true);
  assert.equal(h.dispatch(sub, T2).ok, true);
  assert.equal(h.dispatch(sub, T3).ok, false);
  assert.equal(h.dispatch(sub, B1).ok, false);
  assert.match(h.guardFor(sub, T3) ?? '', /未在当前会话激活或已过期/);
});

test('重复 --sub 对已激活项不续期、不增加 revision 且不重写时间戳', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);

  const first = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(first.kind, 'success', first.text);
  const before = h.status(sub);
  const activeBefore = before.active.map((entry) => ({ ...entry }));

  const activateCallsBefore = h.activateCalls.length;
  const second = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(second.kind, 'success', second.text);
  assert.match(second.text, /子会话 sub-1 已激活（未续期）：alpha\(2工具\)/);

  const after = h.status(sub);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.active, activeBefore, 'existing activations keep activatedAt/expiresAt');
  assert.equal(h.activateCalls.length, activateCallsBefore, 'no activate call for existing names');
  assert.deepEqual(h.activeOf(sub), [T1, T2]);
});

test('目标资格：side/rewind/普通 fork/孙子/兄弟/跨工作区/非 live/自身均被同一 E_TARGET 拒绝', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  const side = h.makeAgent('sub-side', { origin: 'side', parentSession: 'lead-1' });
  const rewind = h.makeAgent('sub-rewind', { origin: 'rewind', parentSession: 'lead-1' });
  const normalFork = h.makeAgent('fork-1', { parentSession: 'lead-1' });
  const grandchild = h.makeAgent('sub-grand', { origin: 'subagent', parentSession: 'sub-1' });
  const sibling = h.makeAgent('sub-sibling', { origin: 'subagent', parentSession: 'other-parent' });
  const crossWorkspace = h.makeAgent('sub-cross', {
    origin: 'subagent',
    parentSession: 'lead-1',
    workspaceId: 'workspace-b',
  });
  const mismatchedHeader = h.makeAgent('sub-mismatch', {
    origin: 'subagent',
    parentSession: 'lead-1',
    headerId: 'other-id',
  });
  const headerless = h.makeAgent('sub-headerless', { omitHeader: true });

  h.activateTools(lead, 'conn-a', [T1, T2]);
  const leadBefore = h.status(lead);
  const activateCallsBefore = h.activateCalls.length;

  const rejectedIds = [
    'sub-side',
    'sub-rewind',
    'fork-1',
    'sub-grand',
    'sub-sibling',
    'sub-cross',
    'sub-mismatch',
    'sub-headerless',
    'lead-1',
    'ghost-not-live',
  ];
  for (const id of rejectedIds) {
    for (const line of [`/mcp --sub ${id} server:alpha`, `/mcp drop --sub ${id} server:alpha`]) {
      const result = await h.run(line, lead);
      assert.equal(result.kind, 'error', `${id}: ${result.text}`);
      assert.equal(result.text, expectedTargetError(id), line);
    }
  }

  for (const invalid of [side, rewind, normalFork, grandchild, sibling, crossWorkspace, mismatchedHeader, headerless]) {
    assert.equal(h.status(invalid).activeCount, 0, invalid.id);
    assert.equal(h.visibleTools(invalid).length, 0, invalid.id);
  }
  assert.equal(h.activateCalls.length, activateCallsBefore, 'rejected targets never call activate');
  assert.deepEqual(h.activeOf(lead), leadBefore.active.map((entry) => entry.publicName).sort());
  assert.equal(h.status(lead).revision, leadBefore.revision);
  // 合法的直属子会话本身仍是有效目标（用于确认上面的拒绝不是环境整体不可用）。
  const valid = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(valid.kind, 'success', valid.text);
  assert.deepEqual(h.activeOf(sub), [T2, T1].sort());
});

test('drop --sub 只撤销双方交集并保护子会话独立授权；空交集拒绝且绝不调用空参 deactivate', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);

  const granted = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(granted.kind, 'success', granted.text);
  // 子会话随后独立激活了自己的 t3（不由父会话持有，也不在父授予集合里）。
  h.activateTools(sub, 'conn-a', [T3]);
  assert.deepEqual(h.activeOf(sub), [T1, T2, T3].sort());
  const beforeDrop = h.status(sub);
  assert.equal(beforeDrop.revision, 2);
  const t3Entry = beforeDrop.active.find((entry) => entry.publicName === T3);
  assert.ok(t3Entry);

  h.deactivateCalls.length = 0;
  const dropped = await h.run('/mcp drop --sub sub-1 server:alpha', lead);
  assert.equal(dropped.kind, 'success', dropped.text);
  assert.match(dropped.text, /已撤销子会话 sub-1 的激活：alpha\(2工具\)/);
  assert.match(dropped.text, /从子会话 sub-1 的下一次模型推理边界生效/);

  assert.equal(h.deactivateCalls.length, 1);
  const call = h.deactivateCalls[0];
  assert.equal(call.agent, sub);
  assert.equal(call.input.connectionKey, undefined);
  assert.deepEqual(call.input.publicNames, [T1, T2]);
  assert.equal(call.input.expectedRevision, 2);

  // 只撤交集：t3 保留且时间戳不变；父会话自己的激活不受影响。
  const afterDrop = h.status(sub);
  assert.equal(afterDrop.revision, 3);
  assert.deepEqual(h.activeOf(sub), [T3]);
  assert.deepEqual(afterDrop.active.find((entry) => entry.publicName === T3), t3Entry);
  assert.deepEqual(h.activeOf(lead), [T1, T2]);
  assert.equal(h.dispatch(sub, T3).ok, true);
  assert.equal(h.dispatch(sub, T1).ok, false);
  assert.deepEqual(h.visibleTools(sub), [T3]);

  // 再次 drop：目标只剩 t3、来源只剩 t1/t2，交集为空 -> 拒绝，不写状态，不调用空参清空。
  const empty = await h.run('/mcp drop --sub sub-1 server:alpha', lead);
  assert.equal(empty.kind, 'error', empty.text);
  assert.match(empty.text, /没有可撤销的授权/);
  assert.equal(h.deactivateCalls.length, 1, 'empty intersection must not call deactivate');
  assert.equal(h.status(sub).revision, 3);
  assert.deepEqual(h.activeOf(sub), [T3]);
  assert.deepEqual(h.activeOf(lead), [T1, T2]);
});

test('无授予者溯源：父子独立激活同一 (connectionKey, publicName) 对后 drop --sub 仍撤销该对，仅保留交集外工具', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });

  // 父子分别独立激活 conn-a 上的同一对 t1/t2；子会话另有父未持有的 t3。
  h.activateTools(lead, 'conn-a', [T1, T2]);
  h.activateTools(sub, 'conn-a', [T1, T2, T3]);
  assert.deepEqual(h.activeOf(sub), [T1, T2, T3]);
  assert.equal(h.status(sub).revision, 1);
  assert.equal(h.dispatch(sub, T1).ok, true);
  assert.equal(h.dispatch(sub, T3).ok, true);

  const dropped = await h.run('/mcp drop --sub sub-1 server:alpha', lead);
  assert.equal(dropped.kind, 'success', dropped.text);
  assert.equal(h.deactivateCalls.length, 1);
  // v1 无授予者溯源：父子独立激活的同对 t1/t2 仍属于双方交集，被一并撤销。
  assert.deepEqual(h.deactivateCalls[0].input.publicNames, [T1, T2]);

  const after = h.status(sub);
  assert.equal(after.revision, 2);
  assert.deepEqual(h.activeOf(sub), [T3]);
  assert.equal(h.dispatch(sub, T1).ok, false);
  assert.match(h.guardFor(sub, T1) ?? '', /未在当前会话激活或已过期/);
  assert.equal(h.dispatch(sub, T2).ok, false);
  // 交集外独立激活的 t3 不受影响；父会话自身激活也不变。
  assert.equal(h.dispatch(sub, T3).ok, true);
  assert.deepEqual(h.activeOf(lead), [T1, T2]);
  assert.equal(h.dispatch(lead, T1).ok, true);
});

test('父会话 /mcp drop 不联动撤销子会话已有授权，子会话独立激活保持有效', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);
  const granted = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(granted.kind, 'success', granted.text);
  assert.deepEqual(h.activeOf(sub), [T1, T2]);

  const parentDrop = await h.run('/mcp drop server:alpha', lead);
  assert.equal(parentDrop.kind, 'success', parentDrop.text);
  assert.deepEqual(h.activeOf(lead), []);
  assert.deepEqual(h.activeOf(sub), [T1, T2], 'parent drop must not revoke the sub-session grant');
  assert.equal(h.dispatch(sub, T1).ok, true);
  assert.equal(h.dispatch(sub, T2).ok, true);

  // 父会话已不持有工具后，不能通过 drop --sub 撤销子会话授权的工具。
  h.deactivateCalls.length = 0;
  const blocked = await h.run('/mcp drop --sub sub-1 server:alpha', lead);
  assert.equal(blocked.kind, 'error', blocked.text);
  assert.match(blocked.text, /没有可撤销的授权/);
  assert.equal(h.deactivateCalls.length, 0);
  assert.deepEqual(h.activeOf(sub), [T1, T2]);
  assert.equal(h.status(sub).revision, 1);
});

test('子会话销毁后其授权清空且不再是 --sub 目标', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);
  const granted = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(granted.kind, 'success', granted.text);
  assert.deepEqual(h.activeOf(sub), [T1, T2]);

  h.disposeAgent(sub);
  assert.equal(h.status(sub).activeCount, 0);
  assert.match(h.guardFor(sub, T1) ?? '', /未在当前会话激活或已过期/);
  assert.equal(h.dispatch(sub, T1).ok, false);

  const activateCallsBefore = h.activateCalls.length;
  const retry = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(retry.kind, 'error', retry.text);
  assert.equal(retry.text, expectedTargetError('sub-1'));
  const drop = await h.run('/mcp drop --sub sub-1 server:alpha', lead);
  assert.equal(drop.kind, 'error', drop.text);
  assert.equal(drop.text, expectedTargetError('sub-1'));
  assert.equal(h.activateCalls.length, activateCallsBefore);
  // 父会话原有激活不因目标销毁而消失。
  assert.deepEqual(h.activeOf(lead), [T1, T2]);
});

test('目标 Host toolFilter 不可读不预判：激活写入成功后受限工具仍被 Host 拦截', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  // 目标会话自己已有的 toolFilter 拒绝 t2；命令侧无法读取它。
  const dropToolFilter = sub.ctx.tools.restrict({ deny: [T2] });
  t.after(() => dropToolFilter());
  h.activateTools(lead, 'conn-a', [T1, T2]);

  const result = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(result.kind, 'success', result.text);
  assert.match(result.text, /已为子会话 sub-1 激活：alpha\(2工具\)/);
  // 状态按来源持有集合完整写入 t1/t2（不因目标 toolFilter 预判裁剪 t2）。
  assert.deepEqual(h.activeOf(sub), [T1, T2]);
  assert.equal(h.status(sub).maskSync, 'synced');

  // 实际可见性与执行边界仍由目标 Host 决定：t2 被 target toolFilter 拦截。
  assert.deepEqual(h.visibleTools(sub), [T1]);
  const t2Denied = h.dispatch(sub, T2);
  assert.equal(t2Denied.ok, false);
  assert.match(t2Denied.reason, /restricted by Host toolFilter/);
  assert.equal(h.dispatch(sub, T1).ok, true);
});

test('grant 写入后目标掩码同步失败：报告已写入但同步未知、禁止重放且状态仍写入', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);
  h.failRestrict.add(sub);

  const activateCallsBefore = h.activateCalls.length;
  const result = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(result.kind, 'error', result.text);
  assert.match(result.text, /alpha\(已写入但目标同步未知，revision=1，请勿重放\)/);
  assert.equal(h.activateCalls.length, activateCallsBefore + 1, 'the committed write must not be retried');

  const state = h.status(sub);
  assert.equal(state.revision, 1);
  assert.equal(state.maskSync, 'failed');
  assert.deepEqual(h.activeOf(sub), [T1, T2]);
  // 掩码尚未安装新限制：旧的全拒绝层仍在，Host 边界仍拦截。
  assert.equal(h.dispatch(sub, T1).ok, false);

  h.failRestrict.delete(sub);
  h.controller.refresh();
  assert.equal(h.status(sub).maskSync, 'synced');
  assert.equal(h.dispatch(sub, T1).ok, true);
  assert.equal(h.dispatch(sub, T2).ok, true);
  assert.equal(h.dispatch(sub, T3).ok, false);
});

test('drop 写入后目标掩码同步失败：报告撤销已写入但同步未知、禁止重放', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);
  const granted = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(granted.kind, 'success', granted.text);
  assert.equal(h.status(sub).revision, 1);
  assert.equal(h.dispatch(sub, T1).ok, true);

  h.failRestrict.add(sub);
  h.deactivateCalls.length = 0;
  const result = await h.run('/mcp drop --sub sub-1 server:alpha', lead);
  assert.equal(result.kind, 'error', result.text);
  assert.match(result.text, /子会话 sub-1 撤销已写入但目标同步未确认（revision=2，请勿重放）：alpha\(2工具\)/);
  assert.equal(h.deactivateCalls.length, 1, 'the committed revocation must not be retried');

  const state = h.status(sub);
  assert.equal(state.revision, 2);
  assert.equal(state.maskSync, 'failed');
  assert.deepEqual(h.activeOf(sub), []);
  // 撤销后旧掩码层尚未更新：T1/T2 仍未被 restrict 隐藏，但真实 guard 必须拒绝执行。
  assert.deepEqual(h.visibleTools(sub), [T1, T2]);
  assert.match(h.guardFor(sub, T1) ?? '', /未在当前会话激活或已过期/);
  const staleDispatch = h.dispatch(sub, T1);
  assert.equal(staleDispatch.ok, false);
  assert.match(staleDispatch.reason, /未在当前会话激活或已过期/);

  h.failRestrict.delete(sub);
  h.controller.refresh();
  assert.equal(h.status(sub).maskSync, 'synced');
  assert.deepEqual(h.visibleTools(sub), []);
});

test('TTL 到期后即使旧 restrict 层尚未刷新放行，真实 guard 仍拒绝 dispatch', async (t) => {
  const h = createGrantHarness();
  t.after(() => h.dispose());
  const lead = h.makeAgent('lead-1');
  const sub = h.makeAgent('sub-1', { origin: 'subagent', parentSession: 'lead-1' });
  h.activateTools(lead, 'conn-a', [T1, T2]);
  const granted = await h.run('/mcp --sub sub-1 server:alpha', lead);
  assert.equal(granted.kind, 'success', granted.text);
  assert.equal(h.dispatch(sub, T1).ok, true);

  // 过期但未触发 refresh：旧 restrict 层仍允许 t1/t2，不能只靠掩码隐藏兜底。
  h.advanceClock(30 * 60_000 + 1);
  assert.deepEqual(h.visibleTools(sub), [T1, T2]);
  const expired = h.dispatch(sub, T1);
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /未在当前会话激活或已过期/);
  assert.equal(h.dispatch(sub, T2).ok, false);
});
