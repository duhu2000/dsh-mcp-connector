import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerAutoMcpActivator } from '../lib/auto-mcp-activator.js';
import { connectionVisibleInWorkspace } from '../lib/connection-scopes.js';
import { readHostToolNames } from '../lib/host-tool-names.js';
import { Config } from '../lib/index.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

const WORKSPACE = 'workspace-a';
const SCRAPER = 'mcp__scrapling__fetch';
const record = (serverName) => ({
  key: `key-${serverName}`, serverName, name: serverName, enabled: true, injectionMode: 'session',
});
const scraper = record('scrapling');
const docs = record('docs');
const message = (text, source = { kind: 'user', rpcId: 'rpc-owner-1' }) => ({
  role: 'user', source, content: [{ type: 'text', text }],
});

function fixture(t, {
  records = [scraper], dormant = [], enabled = true, origin, waitForWake,
  sessionIdleMinutes, policy = {},
} = {}) {
  const listeners = new Map();
  const guards = new Set();
  const masks = new Set();
  const sleeping = new Set(dormant.map(({ key }) => key));
  const names = new Set(records.filter(({ key }) => !sleeping.has(key))
    .map(({ serverName }) => `mcp__${serverName}__fetch`));
  const wakeCalls = [];
  const agent = {
    id: 'session-auto-mcp', workspaceId: WORKSPACE,
    session: {
      id: 'session-auto-mcp', header: { id: 'session-auto-mcp', origin },
      firstLiveSeq: 0, seq: 0, isOwnSeq: seq => seq >= 0 && seq < agent.session.seq,
    },
    ctx: { tools: {
      restrict({ deny }) {
        const mask = new Set(deny);
        masks.add(mask);
        return () => masks.delete(mask);
      },
    } },
  };
  let boundary = { openTurnStartSeq: null, lastTurn: 0 };
  let clock = 1_000;
  const ctx = {
    agents: { list: () => [agent], get: id => id === agent.id ? agent : undefined, turnBoundaryOf: () => boundary },
    on(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
      return () => listeners.get(type).delete(handler);
    },
    tools: {
      definitions: () => [...names].map((name) => ({ name })),
      guard(handler) { guards.add(handler); return () => guards.delete(handler); },
      restrict() {},
    },
  };
  const workspaceIdForAgent = (target) => target.workspaceId;
  const scopeBindingForKey = (key) => ({ connectionKey: key, global: false, projects: [WORKSPACE] });
  const isRecordVisible = ({ key }, target) => policy.visible !== false && connectionVisibleInWorkspace(
    scopeBindingForKey(key), workspaceIdForAgent(target),
  );
  const getRecords = () => records.values();
  const emit = (type, ...args) => {
    for (const handler of listeners.get(type) ?? []) handler(...args);
  };
  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords, isRecordVisible, workspaceIdForAgent,
    idleMinutes: Config({ sessionIdleMinutes }).sessionIdleMinutes,
    now: () => clock, monotonicNow: () => clock,
    isToolAllowed: () => policy.allowed !== false,
    checkLazyActivationBlock: ({ key }) => sleeping.has(key) ? { reason: 'connection-deferred' }
      : policy.stdioConfirmed === false ? { reason: 'stdio-confirmation-required' } : null,
  });
  sessionInjection.mountAgents(ctx);
  const listenerSnapshot = () => [...listeners].flatMap(([type, handlers]) => (
    [...handlers].map((handler) => [type, handler])
  ));
  const baselineListeners = listenerSnapshot();
  const dispose = registerAutoMcpActivator(ctx, {
    enabled, getRecords, isRecordVisible, scopeBindingForKey, sessionInjection,
    isToolAllowed: () => policy.allowed !== false,
    getDomainGroups: () => [{ id: 'scrapers', alias: '@爬虫', servers: ['scrapling'] }],
    cachedToolsForRecord: ({ serverName }) => ({
      entry: { tools: [{ name: 'fetch', publicName: `mcp__${serverName}__fetch` }] }, stale: false,
    }),
    getLifecycleStatus: ({ key }) => sleeping.has(key)
      ? { dormant: true, state: 'deferred' }
      : { dormant: false, state: 'ready' },
    readObservedNames: () => readHostToolNames(ctx.tools),
    async ensureWoken(target, options) {
      wakeCalls.push({ target, options });
      if (waitForWake) await waitForWake;
      sleeping.delete(target.key);
      if (policy.register !== false) names.add(`mcp__${target.serverName}__fetch`);
      emit('tools/change');
      return { ok: true };
    },
  });
  t.after(() => { dispose(); sessionInjection.dispose(); });
  const claim = (claimed) => emit('agent/inbox/claimed', { agent, message: claimed, turn: 1 });
  const step = (next = async () => ({ kind: 'enter', messages: [] })) => {
    const payload = { agent, signal: new AbortController().signal };
    const chain = [...(listeners.get('agent/pre-step') ?? [])]
      .reduceRight((tail, handler) => () => handler(payload, tail), next);
    return chain();
  };
  return {
    agent, wakeCalls, claim, step, dispose, listenerSnapshot, baselineListeners,
    status: () => sessionInjection.status(agent),
    active: () => sessionInjection.status(agent).active.map(({ publicName }) => publicName),
    masked: (name) => [...masks].some((mask) => mask.has(name)),
    guardDenial: (name) => [...guards].map((guard) => guard({ name, agent })).find(Boolean),
    turn(type, turn) {
      const seq = agent.session.seq++;
      boundary = { lastTurn: turn, openTurnStartSeq: type === 'turn/start' ? seq : null };
      emit('session/event', agent.session, { type, seq, data: { turn } });
    },
    advance: ms => (clock += ms),
  };
}

test('Config defaults autoActivateOnUserMessage to false and accepts opt-in', () => {
  assert.equal(Config({}).autoActivateOnUserMessage, false);
  assert.equal(Config({ autoActivateOnUserMessage: false }).autoActivateOnUserMessage, false);
  assert.equal(Config({ autoActivateOnUserMessage: true }).autoActivateOnUserMessage, true);
});

test('a trusted claim unmasks and activates the observed connection synchronously', (t) => {
  const f = fixture(t);
  assert.equal(f.masked(SCRAPER), true);
  assert.ok(f.guardDenial(SCRAPER));
  f.claim(message('server:scrapling'));
  assert.deepEqual(f.active(), [SCRAPER]);
  assert.equal(f.masked(SCRAPER), false);
  assert.equal(f.guardDenial(SCRAPER), undefined);
  assert.deepEqual(f.wakeCalls, []);
});

test('a dormant group wakes on claim and activates before pre-step continues', async (t) => {
  let finishWake;
  const waitForWake = new Promise((resolve) => { finishWake = resolve; });
  const f = fixture(t, { dormant: [scraper], waitForWake });
  f.claim(message('@爬虫'));
  assert.equal(f.wakeCalls.length, 1);
  assert.equal(f.wakeCalls[0].target, scraper);
  assert.equal(f.wakeCalls[0].options.agent, f.agent);
  assert.deepEqual(f.active(), []);
  let atEntry;
  const downstream = { kind: 'enter', messages: [] };
  const result = f.step(async () => {
    atEntry = { active: f.active(), masked: f.masked(SCRAPER) };
    return downstream;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const enteredBeforeWake = atEntry !== undefined;
  finishWake();
  assert.equal(await result, downstream);
  assert.equal(enteredBeforeWake, false);
  assert.deepEqual(atEntry, { active: [SCRAPER], masked: false });
});

for (const [label, options, source] of [
  ['missing rpcId', {}, { kind: 'user' }],
  ['non-user source', {}, { kind: 'agent', rpcId: 'rpc-agent' }],
  ['non-owner principal', {}, { kind: 'user', rpcId: 'rpc-member', principal: { kind: 'member' } }],
  ['derived session', { origin: 'fork' }, { kind: 'user', rpcId: 'rpc-fork' }],
]) {
  test(`does not wake a connection for an untrusted claim (${label})`, async (t) => {
    const f = fixture(t, { ...options, dormant: [scraper] });
    f.claim(message('server:scrapling', source));
    await f.step();
    assert.deepEqual(f.wakeCalls, []);
    assert.deepEqual(f.active(), []);
  });
}

for (const [label, text] of [
  ['markdown quotation', '> server:scrapling'],
  ['fenced code', '```text\n@爬虫\n```'],
  ['mixed fenced code and selector', '```explain the configuration```server:scrapling'],
  ['selector following a quote', '> only explain the configuration\nserver:scrapling'],
  ['oversized selector list', `server:scrapling;${' '.repeat(9000)}server:scrapling`],
]) {
  test(`does not activate a mention inside a ${label}`, async (t) => {
    const f = fixture(t);
    f.claim(message(text));
    await f.step();
    assert.deepEqual(f.wakeCalls, []);
    assert.deepEqual(f.active(), []);
  });
}

test('generic MCP intent does not wake several workspace-bound connections', async (t) => {
  const f = fixture(t, { records: [scraper, docs], dormant: [scraper, docs] });
  f.claim(message('用 mcp 查一下'));
  await f.step();
  assert.deepEqual(f.wakeCalls, []);
  assert.deepEqual(f.active(), []);
});

for (const text of [
  'What does server:docs mean?',
  'Please do not enable docs. Just explain the configuration.',
  'Use docs to look up the title.',
  'Use MCP to look up the title.',
  '/mcp add docs',
]) {
  test(`does not auto-wake or activate sole docs connection: ${text}`, async (t) => {
    for (const dormant of [[], [docs]]) {
      const f = fixture(t, { records: [docs], dormant });
      f.claim(message(text));
      await f.step();
      assert.deepEqual(f.wakeCalls, []);
      assert.deepEqual(f.active(), []);
      assert.equal(f.status().revision, 0);
    }
  });
}

for (const change of ['register', 'visible', 'allowed', 'stdioConfirmed']) {
  test(`rechecks ${change} in the real session controller before committing a wake`, async (t) => {
    let finishWake;
    const waitForWake = new Promise(resolve => { finishWake = resolve; });
    const policy = {};
    const f = fixture(t, { dormant: [scraper], waitForWake, policy });
    f.claim(message('server:scrapling'));
    assert.equal(f.wakeCalls.length, 1);
    const step = f.step();
    policy[change] = false;
    finishWake();
    await step;
    assert.deepEqual(f.active(), []);
    assert.equal(f.status().revision, 0);
  });
}

test('auto-activation uses sessionIdleMinutes=60 without passing a fixed TTL', (t) => {
  const f = fixture(t, { sessionIdleMinutes: 60 });
  f.turn('turn/start', 1);
  f.claim(message('server:scrapling'));
  const [active] = f.status().active;
  assert.equal(active.publicName, SCRAPER);
  assert.equal(active.expiryMode, 'turn-idle');
  assert.equal(active.idleMinutes, 60);
  assert.equal(active.expiresAt, null);
  f.advance(90 * 60_000);
  assert.equal(f.status().active[0].expiresAt, null);
  f.turn('turn/end', 1);
  assert.equal(f.status().active[0].expiresAt, 1_000 + 150 * 60_000);
  f.advance(60 * 60_000 - 1);
  assert.deepEqual(f.active(), [SCRAPER]);
  f.advance(1);
  assert.deepEqual(f.active(), []);
  assert.equal(f.masked(SCRAPER), true);
});

test('disabled auto-activation does not subscribe or start wake', async (t) => {
  const f = fixture(t, { enabled: false, dormant: [scraper] });
  assert.deepEqual(f.listenerSnapshot(), f.baselineListeners);
  f.claim(message('server:scrapling'));
  await f.step();
  assert.deepEqual(f.wakeCalls, []);
  assert.deepEqual(f.active(), []);
});

test('disposing the activator removes its listeners without removing Host injection listeners', async (t) => {
  const f = fixture(t);
  assert.ok(f.listenerSnapshot().length > f.baselineListeners.length);
  f.dispose();
  assert.deepEqual(f.listenerSnapshot(), f.baselineListeners);
  f.claim(message('server:scrapling'));
  await f.step();
  assert.deepEqual(f.active(), []);
  assert.equal(f.masked(SCRAPER), true);
});
