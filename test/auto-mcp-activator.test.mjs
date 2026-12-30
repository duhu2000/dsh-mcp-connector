import assert from 'node:assert/strict';
import test from 'node:test';
import { registerAutoMcpActivator } from '../lib/auto-mcp-activator.js';

const claimEvent = 'agent/inbox/claimed';
const preStepEvent = 'agent/pre-step';
const disposedEvent = 'agent/disposed';
const record = (serverName, extra = {}) => ({ key: serverName, serverName, name: serverName, injectionMode: 'session', ...extra });
const tool = (serverName, name = 'read') => `mcp__${serverName}__${name}`;
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};
const input = (text = 'server:alpha', extra = {}) => ({
  id: 'user-1', role: 'user', content: text, source: { kind: 'user', rpcId: 'rpc-1' }, ...extra,
});

function fixture(t, overrides = {}) {
  const handlers = new Map();
  const outcomes = [];
  const notices = [];
  const warnings = [];
  const activations = [];
  const statusCalls = [];
  const states = new WeakMap();
  const agent = { id: 'main', workspaceId: 'ws-a' };
  const next = t.mock.fn(() => ({ kind: 'continue' }));
  function state(agent) {
    if (!states.has(agent)) states.set(agent, { revision: 0, active: [] });
    return states.get(agent);
  }
  const f = {
    handlers, outcomes, notices, warnings, activations, statusCalls, agent, state, next,
    records: [record('alpha')], names: [tool('alpha')],
    claim: (message = input(), who = agent) => handlers.get(claimEvent)?.({ agent: who, message }),
    preStep: (signal, who = agent) => handlers.get(preStepEvent)?.({ agent: who, signal }, next),
    forget: (who = agent) => handlers.get(disposedEvent)?.({ agent: who }),
  };
  f.ctx = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    tools: { definitions: () => f.names.map(name => ({ name })) },
  };
  f.sessionInjection = {
    status(who) {
      statusCalls.push(who);
      return { workspaceId: who.workspaceId ?? null, ...state(who) };
    },
    activate(who, params) {
      const st = state(who);
      assert.equal(params.expectedRevision, st.revision);
      st.revision++;
      st.active.push(...params.publicNames.map(publicName => ({ publicName, connectionKey: params.connectionKey })));
      activations.push(params);
      return { partial: false, mutationRevision: st.revision };
    },
  };
  f.dispose = registerAutoMcpActivator(f.ctx, {
    enabled: true,
    getRecords: () => f.records,
    scopeBindingForKey: () => ({ global: false }),
    sessionInjection: f.sessionInjection,
    logger: { warn: (message) => warnings.push(message) },
    onOutcome: outcome => outcomes.push(outcome),
    onConsumersChanged: key => notices.push(key),
    ...overrides,
  });
  t.after(f.dispose);
  return f;
}

function expectActivation(params, key, publicNames, revision = 0) {
  assert.deepEqual(params, {
    connectionKey: key, publicNames,
    expectedRevision: revision, confirmed: true,
  });
}

test('fast path is synchronous; the same grant does not renew TTL or notify twice', async t => {
  const wake = t.mock.fn();
  const f = fixture(t, { ensureWoken: wake });
  f.claim();
  expectActivation(f.activations[0], 'alpha', [tool('alpha')]);
  assert.equal(wake.mock.callCount(), 0);
  assert.deepEqual(f.notices, ['alpha']);
  assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'activated');
  f.claim();
  assert.equal(f.activations.length, 1);
  assert.deepEqual(f.dispose.getLastOutcome(f.agent).skipped, [{ serverName: 'alpha', reason: 'already-active' }]);
  assert.equal((await f.preStep()).kind, 'continue');
});

test('ordinary chat and noninteractive messages do not access records or grant tools', t => {
  const getRecords = t.mock.fn(() => [record('alpha')]);
  const f = fixture(t, { getRecords });
  f.claim(input(undefined, { source: { kind: 'user' } }));
  f.claim(input(undefined, { role: 'assistant' }));
  assert.equal(getRecords.mock.callCount(), 0);
  f.claim(input('hello there'));
  assert.equal(f.activations.length, 0);
  assert.equal(f.dispose.getLastOutcome(f.agent), null);
});

test('a generic MCP request reports ambiguity without reading status or activating', t => {
  const f = fixture(t);
  f.records.push(record('beta'));
  f.claim(input('use the mcp'));
  const outcome = f.dispose.getLastOutcome(f.agent);
  assert.equal(outcome?.status, 'ambiguous');
  assert.deepEqual(outcome.activated, []);
  assert.ok(Array.isArray(outcome.candidates));
  assert.ok(Number.isFinite(outcome.timestamp));
  assert.equal(f.statusCalls.length, 0);
  assert.equal(f.outcomes.length, 1);
});

test('owned observed names are deduplicated and filtered by prefix conflicts and governance', t => {
  const f = fixture(t, { isToolAllowed: name => name !== tool('alpha', 'deny') });
  f.records.push(record('alpha__nested', { enabled: false }));
  f.names.push(tool('alpha'), tool('alpha', 'deny'), tool('alpha__nested'), tool('other'));
  f.claim();
  expectActivation(f.activations[0], 'alpha', [tool('alpha')]);
  assert.equal(f.activations.length, 1);
});

test('hidden, conflicting, invalid, disabled, and non-session records never grant', async t => {
  for (const [records, isRecordVisible] of [
    [[record('alpha')], () => false],
    [[record('alpha'), record('alpha', { key: 'dup', enabled: false })], () => true],
    [[record('alpha', { injectionMode: 'unknown' })], () => true],
    [[record('alpha', { injectionMode: 'always' })], () => true],
    [[record('alpha', { injectionMode: 'session-allowlist' })], () => true],
    [[record('alpha', { enabled: false })], () => true],
  ]) {
    const wake = t.mock.fn();
    const f = fixture(t, { isRecordVisible, ensureWoken: wake });
    f.records = records;
    f.claim();
    await f.preStep();
    assert.equal(f.statusCalls.length, 0);
    assert.equal(f.activations.length, 0);
    assert.equal(wake.mock.callCount(), 0);
  }
});

test('thenable loader-applied lifecycle waits before wake, then activates only fresh observed tools', async t => {
  const life = deferred();
  const wake = deferred();
  const wakeStarted = deferred();
  const f = fixture(t, {
    getLifecycleStatus: () => life.promise,
    cachedToolsForRecord: () => ({ entry: { tools: [{ name: 'cached' }, { name: 'blocked' }, { name: 'nested__read' }] } }),
    isToolAllowed: name => name !== tool('alpha', 'blocked'),
    ensureWoken: (record, options) => { wakeStarted.resolve([record, options]); return wake.promise; },
  });
  f.records.push(record('alpha__nested', { enabled: false }));
  f.claim();
  assert.equal(f.activations.length, 0);
  const step = f.preStep();
  assert.equal(f.next.mock.callCount(), 0);
  life.resolve({ state: 'loader-applied' });
  const [target, options] = await wakeStarted.promise;
  assert.equal(target.key, 'alpha');
  assert.deepEqual(options, { agent: f.agent, signal: options.signal, explicit: true, publicNames: [tool('alpha', 'cached')] });
  assert.equal(options.signal.aborted, false);
  assert.equal(f.next.mock.callCount(), 0);
  f.names = [tool('alpha', 'fresh'), tool('alpha', 'blocked'), tool('alpha__nested')];
  wake.resolve({ ok: true });
  assert.equal((await step).kind, 'continue');
  expectActivation(f.activations[0], 'alpha', [tool('alpha', 'fresh')]);
  assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'activated');
});

test('concurrent claims do not inherit a newer revision while queued', async t => {
  const firstStarted = deferred();
  const first = deferred();
  const wakes = [];
  const f = fixture(t, {
    getLifecycleStatus: () => ({ dormant: true }),
    ensureWoken: ({ key }) => {
      wakes.push(key);
      if (key === 'alpha') { firstStarted.resolve(); return first.promise; }
      return { ok: true };
    },
  });
  f.records.push(record('beta'));
  f.names.push(tool('beta'));
  f.claim();
  f.claim(input('server:beta'));
  await firstStarted.promise;
  assert.deepEqual(wakes, ['alpha']);
  const step = f.preStep();
  first.resolve({ ok: true });
  await step;
  assert.deepEqual(wakes, ['alpha']);
  assert.equal(f.activations.length, 1);
  expectActivation(f.activations[0], 'alpha', [tool('alpha')]);
});

test('one explicit batch advances only across its own confirmed commits', async t => {
  const f = fixture(t, { getLifecycleStatus: () => ({ dormant: true }), ensureWoken: () => ({ ok: true }) });
  f.records.push(record('beta'));
  f.names.push(tool('beta'));
  f.claim(input('server:alpha; server:beta'));
  await f.preStep();
  assert.equal(f.activations.length, 2);
  expectActivation(f.activations[0], 'alpha', [tool('alpha')]);
  expectActivation(f.activations[1], 'beta', [tool('beta')], 1);
});

test('wake failures and cache-only names fail open without authorizing tools', async t => {
  for (const ensureWoken of [() => ({ ok: false, reason: 'token=private' }), () => { throw new Error('token=private'); }, () => ({ ok: true })]) {
    const f = fixture(t, {
      cachedToolsForRecord: () => ({ entry: { tools: [{ name: 'read' }] } }),
      ensureWoken,
    });
    f.names = [];
    f.claim();
    assert.equal((await f.preStep()).kind, 'continue');
    assert.equal(f.activations.length, 0);
    assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'failed');
    assert.doesNotMatch(JSON.stringify({ outcomes: f.outcomes, warnings: f.warnings }), /private/);
  }
});

test('partial activation is reported but does not notify consumers', t => {
  const f = fixture(t);
  f.sessionInjection.activate = () => ({ partial: true });
  f.claim();
  assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'partial');
  assert.deepEqual(f.dispose.getLastOutcome(f.agent).activated, []);
  assert.equal(f.notices.length, 0);
});

test('post-wake visibility, config mutation, and disposal prevent late grants', async t => {
  for (const invalidate of [
    (f, visible) => { visible.allowed = false; },
    f => { f.records = [record('alpha', { enabled: false })]; },
    f => { f.records.push(record('alpha', { key: 'dup' })); },
    f => f.forget(),
    f => f.dispose(),
  ]) {
    const wake = deferred();
    const started = deferred();
    const visible = { allowed: true };
    const f = fixture(t, {
      isRecordVisible: () => visible.allowed,
      getLifecycleStatus: () => ({ state: 'deferred' }),
      ensureWoken: () => { started.resolve(); return wake.promise; },
    });
    f.claim();
    await started.promise;
    const step = f.preStep();
    invalidate(f, visible);
    wake.resolve({ ok: true });
    await step;
    assert.equal(f.activations.length, 0);
    if (!f.dispose.getLastOutcome(f.agent)) assert.equal(f.outcomes.length, 0);
  }
});

for (const scenario of ['timeout', 'timeout then revision changes', 'abort', 'revision changes', 'workspace changes', 'agent replaced']) {
  test(`discards a successful late wake (${scenario})`, async t => {
    const wake = deferred();
    let currentAgent;
    let wakeSignal;
    const f = fixture(t, {
      getLifecycleStatus: () => ({ state: 'waking' }),
      isCurrentAgent: agent => currentAgent === agent,
      ensureWoken: (record, { signal }) => { wakeSignal = signal; return wake.promise; }, wakeTimeoutMs: 10,
    });
    currentAgent = f.agent;
    f.claim();
    const ctl = new AbortController();
    const step = f.preStep(ctl.signal);
    if (scenario.startsWith('timeout')) {
      assert.equal((await step).kind, 'continue');
      assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'timeout');
    }
    if (scenario === 'abort') {
      ctl.abort();
      assert.deepEqual(await step, { kind: 'reject' });
      assert.equal(f.next.mock.callCount(), 0);
    }
    if (scenario.includes('revision changes')) f.state(f.agent).revision++;
    if (scenario === 'workspace changes') f.agent.workspaceId = 'ws-b';
    if (scenario === 'agent replaced') currentAgent = { ...f.agent };
    assert.equal(wakeSignal.aborted, scenario === 'abort' || scenario.startsWith('timeout'));
    wake.resolve({ ok: true });
    await step;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.activations.length, 0);
    assert.equal(f.notices.length, 0);
    if (scenario.startsWith('timeout')) assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'timeout');
  });
}

test('a cancelled lifecycle wait cannot start a wake or wake queued claims', async t => {
  const life = deferred();
  const wake = t.mock.fn(() => ({ ok: true }));
  const f = fixture(t, { getLifecycleStatus: () => life.promise, ensureWoken: wake });
  f.claim();
  f.claim();
  const ctl = new AbortController();
  const step = f.preStep(ctl.signal);
  ctl.abort();
  assert.deepEqual(await step, { kind: 'reject' });
  life.resolve({ dormant: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wake.mock.callCount(), 0);
  assert.equal(f.activations.length, 0);
});

test('status failures fail open, and throwing observers cannot break the claim hook', async t => {
  const f = fixture(t, { onOutcome: () => { throw new Error('password=hidden'); } });
  f.sessionInjection.status = () => { throw new Error('https://example.org/password=hidden'); };
  assert.doesNotThrow(() => f.claim());
  assert.equal(f.dispose.getLastOutcome(f.agent)?.status, 'failed');
  assert.equal((await f.preStep()).kind, 'continue');
  assert.doesNotMatch(JSON.stringify(f.warnings), /hidden|example\.org/);
});

test('registration rolls back in reverse, tolerates failed disposers and ignores leaked handlers', () => {
  const stops = [];
  const warnings = [];
  let leaked;
  const ctx = { on(event, handler) {
    if (event === claimEvent) leaked = handler;
    if (event === disposedEvent) throw new Error('secret-from-registration-provider');
    return () => { stops.push(event); if (event === preStepEvent) throw new Error('secret-from-cleanup-provider'); };
  } };
  const dispose = registerAutoMcpActivator(ctx, { enabled: true, sessionInjection: {}, logger: { warn: text => warnings.push(text) } });
  assert.deepEqual(stops, [preStepEvent, claimEvent]);
  assert.doesNotThrow(() => leaked({ agent: {}, message: input() }));
  assert.equal(dispose.getLastOutcome({}), null);
  assert.match(warnings.join(' '), /event subscription failed/);
  assert.doesNotMatch(warnings.join(' '), /secret-from-/);
  dispose();
});

test('a single claim respects the target cap, using the newest revision for each fast-path activation', t => {
  const f = fixture(t, { maxTargetsPerMessage: 2 });
  f.records.push(record('beta'), record('gamma'));
  f.names.push(tool('beta'), tool('gamma'));
  f.claim(input('server:alpha; server:beta; server:gamma'));
  assert.equal(f.activations.length, 2);
  expectActivation(f.activations[0], 'alpha', [tool('alpha')]);
  expectActivation(f.activations[1], 'beta', [tool('beta')], 1);
});

test('different agents can wake independently without sharing a revision or wait gate', async t => {
  const firstWake = deferred();
  const f = fixture(t, {
    getLifecycleStatus: () => ({ state: 'deferred' }),
    ensureWoken: (record, { agent }) => agent === f.agent ? firstWake.promise : { ok: true },
  });
  const secondAgent = { id: 'other' };
  f.claim();
  f.claim(input(), secondAgent);
  await f.preStep(undefined, secondAgent);
  assert.equal(f.state(f.agent).revision, 0);
  assert.equal(f.state(secondAgent).revision, 1);
  assert.equal(f.dispose.getLastOutcome(f.agent), null);
  firstWake.resolve({ ok: true });
  await f.preStep();
  assert.equal(f.state(f.agent).revision, 1);
});

test('disabled and missing host callbacks are harmless, and non-function disposers are not accepted', () => {
  const fail = () => { assert.fail('must not subscribe'); };
  for (const dispose of [
    registerAutoMcpActivator({ on: fail }, { enabled: false, sessionInjection: {} }),
    registerAutoMcpActivator({ on: fail }, { sessionInjection: {} }),
    registerAutoMcpActivator({ on: fail }, { enabled: true }),
    registerAutoMcpActivator({}, { enabled: true, sessionInjection: {} }),
    registerAutoMcpActivator({ on: () => undefined }, { enabled: true, sessionInjection: {} }),
  ]) {
    assert.equal(dispose.getLastOutcome({}), null);
    assert.doesNotThrow(dispose);
  }
});
