import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_IDLE_RECLAIM_MS,
  PROCESS_MODES,
  defaultProcessModeForInjection,
  isOnDemandAllowed,
  normalizeProcessMode,
  resolveEffectiveProcessMode,
} from '../lib/process-mode.js';
import { createLazySpawnController, sanitizeErrorMessage } from '../lib/lazy-spawn.js';
import { normalizeConnectionRecord } from '../lib/schema.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('transition ownership guards epoch, token, dispose and guarded restoreState', () => {
  const rec = { key: 'srv', serverName: 'srv', enabled: true, injectionMode: 'always' };
  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => (k === 'srv' ? rec : null),
  });
  try {
    const first = ctrl.beginTransition('srv');
    assert.equal(first.ok, true);
    const guard = { token: first.token, epoch: first.epoch };
    assert.deepEqual(ctrl.checkTransitionOwnership('srv', guard), { ok: true });
    assert.equal(ctrl.beginTransition('srv').reason, 'transition-in-progress');

    const before = ctrl.captureState('srv');
    assert.equal(ctrl.noteProvisionOutcome(rec, { status: 'mounted', expectedEpoch: first.epoch }).state, 'mounted');
    const mounted = ctrl.snapshot();
    assert.equal(mounted.entries.srv.state, 'mounted');
    assert.equal(ctrl.noteProvisionOutcome(rec, { status: 'failed', expectedEpoch: first.epoch - 1 }).reason, 'superseded-by-transition');
    assert.equal(ctrl.snapshot().entries.srv.state, 'mounted');
    assert.equal(ctrl.restoreState('srv', before, rec, guard), true);
    assert.equal(ctrl.endTransition('srv', first.token), true);

    const staleGuard = { token: first.token, epoch: first.epoch };
    assert.equal(ctrl.checkTransitionOwnership('srv', staleGuard).reason, 'superseded-by-transition');
    assert.equal(ctrl.restoreState('srv', before, rec, staleGuard), false, 'released guard must not restore stale snapshot');
    const second = ctrl.beginTransition('srv');
    assert.equal(ctrl.noteProvisionOutcome(rec, { status: 'failed', expectedEpoch: first.epoch }).reason, 'superseded-by-transition');
    const liveSnapshot = ctrl.captureState('srv');
    ctrl.dispose();
    assert.equal(ctrl.checkTransitionOwnership('srv', { token: second.token, epoch: second.epoch }).reason, 'controller-disposed');
    assert.equal(ctrl.restoreState('srv', liveSnapshot, rec, { token: second.token, epoch: second.epoch }), false);
    assert.equal(ctrl.noteProvisionOutcome(rec, { status: 'failed', expectedEpoch: second.epoch }).reason, 'controller-disposed');
  } finally {
    ctrl.dispose();
  }
});

test('registration evidence fails closed for malformed snapshots and keeps ambiguous names', () => {
  const rec = { key: 'srv', serverName: 'srv', enabled: true, injectionMode: 'always' };
  let response = { supported: true, tools: [] };
  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => (k === 'srv' ? rec : null),
    getAllRecords: () => [rec],
    readRegisteredTools: () => response,
    isToolAllowed: () => true,
  });
  try {
    assert.equal(ctrl.capturePreExistingNames(rec).size, 0, 'trusted empty registration stays an empty Set');
    for (const tools of [[{}], [null], [{ publicName: 'mcp__srv__a' }, {}], [{ name: '' }]]) {
      response = { supported: true, tools };
      assert.equal(ctrl.capturePreExistingNames(rec), null, 'malformed snapshot: ' + JSON.stringify(tools));
      const verification = ctrl.verifyRegisteredTargets(rec, ['mcp__srv__a'], { preExistingNames: new Set(), allRecords: [rec] });
      assert.equal(verification.verified, false);
      assert.equal(verification.reason, 'host-registration-malformed');
    }

    response = {
      supported: true,
      tools: [{ name: 'a', publicName: 'mcp__srv__a' }],
      conflictNames: ['mcp__srv__dupe'],
    };
    const captured = ctrl.capturePreExistingNames(rec);
    assert.equal(captured.has('mcp__srv__a'), true);
    assert.equal(captured.has('mcp__srv__dupe'), true, 'ambiguous candidate keeps its conflict name');
    assert.equal(ctrl.verifyRegisteredTargets(rec, ['mcp__srv__dupe']).reason, 'ambiguous-registration');

    response = {
      supported: true,
      tools: [{ name: 'a', publicName: 'mcp__srv__a', candidate: { name: 'other' } }],
    };
    const ambiguous = ctrl.verifyRegisteredTargets(rec, ['mcp__srv__a'], { preExistingNames: new Set(), allRecords: [rec] });
    assert.equal(ambiguous.reason, 'ambiguous-registration');
    assert.equal(ambiguous.verified, false);

    response = { supported: true, tools: [{ name: 'a', publicName: 'mcp__srv__a' }] };
    const recovered = ctrl.verifyRegisteredTargets(rec, ['mcp__srv__a'], { preExistingNames: new Set(['mcp__srv__dupe']), allRecords: [rec] });
    assert.equal(recovered.verified, true);
    assert.equal(recovered.bindingConfidence, 'name-only-unverified');
  } finally {
    ctrl.dispose();
  }
});

test('process-mode defaults, explicit overrides, and validation', () => {
  assert.deepEqual(PROCESS_MODES, ['on-demand', 'persistent']);
  assert.equal(DEFAULT_IDLE_RECLAIM_MS, 5 * 60_000);
  assert.equal(defaultProcessModeForInjection('always'), 'persistent');
  assert.equal(defaultProcessModeForInjection(undefined), 'persistent');
  assert.equal(defaultProcessModeForInjection(''), 'persistent');
  assert.equal(defaultProcessModeForInjection('session'), 'on-demand');
  assert.equal(defaultProcessModeForInjection('session-allowlist'), 'persistent');

  assert.equal(isOnDemandAllowed('session'), true);
  assert.equal(isOnDemandAllowed('always'), false);
  assert.equal(isOnDemandAllowed('session-allowlist'), false);
  assert.equal(isOnDemandAllowed(undefined), false);

  assert.equal(normalizeProcessMode(undefined, { injectionMode: 'always' }), 'persistent');
  assert.equal(normalizeProcessMode(undefined), 'persistent');
  assert.equal(normalizeProcessMode('', { injectionMode: 'session' }), 'on-demand');
  assert.equal(normalizeProcessMode('PERSISTENT', { injectionMode: 'session' }), 'persistent');
  assert.equal(normalizeProcessMode(' on-demand ', { injectionMode: 'session' }), 'on-demand');
  assert.throws(
    () => normalizeProcessMode('on-demand', { injectionMode: 'always' }),
    /only supported when injectionMode is "session"/,
  );
  assert.throws(
    () => normalizeProcessMode('on-demand', { injectionMode: 'session-allowlist' }),
    /only supported when injectionMode is "session"/,
  );
  assert.throws(() => normalizeProcessMode('bogus'), /Invalid processMode/);

  // Only 'session' has a wake path, so every other mode resolves to persistent
  // even when a stale record carries processMode: 'on-demand'.
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'session' }), 'on-demand');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'always' }), 'persistent');
  assert.equal(resolveEffectiveProcessMode({}), 'persistent');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'session-allowlist' }), 'persistent');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'session-allowlist', processMode: 'on-demand' }), 'persistent');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'session', processMode: 'persistent' }), 'persistent');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'always', processMode: 'on-demand' }), 'persistent');
});

test('B0 startup screening uses decoupled processMode', () => {
  const sessionOnDemand = { key: 's1', serverName: 's1', enabled: true, injectionMode: 'session' };
  const alwaysPersistent = { key: 'a1', serverName: 'a1', enabled: true, injectionMode: 'always' };
  const sessionPersistent = { key: 's2', serverName: 's2', enabled: true, injectionMode: 'session', processMode: 'persistent' };
  const alwaysOnDemand = { key: 'a2', serverName: 'a2', enabled: true, injectionMode: 'always', processMode: 'on-demand' };

  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => [sessionOnDemand, alwaysPersistent, sessionPersistent, alwaysOnDemand].find((r) => r.key === k) ?? null,
    getScopeBinding: () => ({ global: true, projects: [] }),
  });
  try {
    assert.deepEqual(ctrl.evaluateStartupProvision(sessionOnDemand), { action: 'defer', reason: 'on-demand' });
    // 'always' has no wake path -> processMode on-demand is not honored there.
    assert.equal(ctrl.evaluateStartupProvision(alwaysOnDemand).action, 'provision');
    assert.equal(ctrl.evaluateStartupProvision(alwaysPersistent).action, 'provision');
    assert.equal(ctrl.evaluateStartupProvision(sessionPersistent).action, 'provision');

    ctrl.markDeferred(sessionOnDemand, 'on-demand');
    assert.equal(ctrl.isDeferred('s1'), true);
    assert.equal(ctrl.shouldSkipBackgroundDiscovery(sessionOnDemand), true);
    assert.equal(ctrl.shouldSkipOAuthReprovision(sessionOnDemand), true);
    assert.equal(ctrl.isPersistent(alwaysPersistent), true);
    assert.equal(ctrl.isPersistent(sessionOnDemand), false);
  } finally {
    ctrl.dispose();
  }
});

test('B1 wake coalesces single-flight and B2 stop enforces fail-closed guards', async () => {
  const rec = { key: 'srv', serverName: 'srv', transport: 'streamable-http', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const agent = { id: 'agent-1' };
  let provisions = 0;
  let disables = 0;
  let consumerState = { activeSessions: 1, inFlight: 0 };
  let verifyResult = true;
  let disableError = null;

  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => (k === 'srv' ? rec : null),
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    provisionRecord: async () => {
      provisions += 1;
      await delay(25);
      return { status: 'mounted' };
    },
    checkConsumers: () => consumerState,
    disableEntry: async () => {
      disables += 1;
      if (disableError) throw disableError;
    },
    verifyStopped: async () => verifyResult,
  });

  try {
    ctrl.markDeferred(rec, 'on-demand');
    const [r1, r2] = await Promise.all([ctrl.wake(rec, { agent }), ctrl.wake(rec, { agent })]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(provisions, 1);

    // Refuse when activeSessions > 0
    const blockedSessions = await ctrl.stop('srv');
    assert.equal(blockedSessions.ok, false);
    assert.equal(blockedSessions.blocked, true);
    assert.equal(blockedSessions.reason, 'active-sessions');
    assert.equal(disables, 0);

    // Refuse when consumers unknown
    consumerState = { unknown: true };
    const blockedUnknown = await ctrl.stop('srv');
    assert.equal(blockedUnknown.reason, 'consumers-unknown');
    assert.equal(disables, 0);

    // Refuse when local in-flight > 0
    consumerState = { activeSessions: 0, inFlight: 0 };
    ctrl.beginCall('srv');
    const blockedCall = await ctrl.stop('srv');
    assert.equal(blockedCall.reason, 'in-flight-calls');
    assert.equal(disables, 0);
    ctrl.endCall('srv');

    // Refuse persistent mode unless mode-change
    rec.processMode = 'persistent';
    const blockedPersistent = await ctrl.stop('srv');
    assert.equal(blockedPersistent.reason, 'persistent-mode');
    rec.processMode = 'on-demand';

    // A disable exception is not a completed stop.
    disableError = new Error('boom');
    const failed = await ctrl.stop('srv');
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'stop-failed');
    assert.equal(ctrl.statusOf('srv').state, 'failed');

    // An explicit negative verification cannot make the connection dormant.
    disableError = null;
    verifyResult = false;
    const unconfirmed = await ctrl.stop('srv');
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.unconfirmed, true);
    assert.equal(unconfirmed.state, 'unverified');
    assert.equal(unconfirmed.verified, false);
    assert.equal(unconfirmed.processReleased, false);
    assert.equal(ctrl.statusOf('srv').state, 'unverified');

    // A failing retry cannot remove the guard against restarting.
    disableError = new Error('retry failed');
    assert.equal((await ctrl.stop('srv')).reason, 'stop-failed');
    assert.equal(ctrl.statusOf('srv').state, 'unverified');

    // Clean confirmed stop returns to deferred; HTTP has no local process to free.
    disableError = null;
    verifyResult = true;
    const stopped = await ctrl.stop('srv');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.state, 'deferred');
    assert.equal(stopped.transport, 'streamable-http');
    assert.equal(stopped.processReleased, false);
    assert.equal(ctrl.isDeferred('srv'), true);
  } finally {
    ctrl.dispose();
  }
});

test('manual stop and idle reclaim fail closed without explicit in-flight coverage', async (t) => {
  const rec = { key: 'unproven', serverName: 'unproven', transport: 'streamable-http', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const cases = [
    ['missing count', () => ({ activeSessions: 0 })],
    ['null count', () => ({ activeSessions: 0, inFlight: null })],
    ['partial signal', () => ({ activeSessions: 0, inFlight: 0, inFlightUnknown: true })],
    ['exception', () => { throw new Error('consumer data unavailable'); }],
    ['async result', async () => ({ activeSessions: 0, inFlight: 0 })],
  ];
  for (const [name, checkConsumers] of cases) {
    await t.test(name, async () => {
      let disables = 0;
      const ctrl = createLazySpawnController({
        idleReclaimMs: 30,
        getLatestRecord: () => rec,
        getAllRecords: () => [rec],
        getScopeBinding: () => ({ global: true, projects: [] }),
        isRecordVisible: () => true,
        provisionRecord: async () => ({ status: 'mounted' }),
        checkConsumers,
        disableEntry: async () => { disables += 1; },
        verifyStopped: async () => true,
      });
      try {
        assert.equal((await ctrl.wake(rec, { agent: { id: 'a' } })).ok, true);
        assert.deepEqual(ctrl.notifyConsumersChanged(rec.key), { scheduled: false, reason: 'consumers-unknown' });
        assert.equal(ctrl.getStatusView(rec).inFlightCalls, null);
        assert.equal((await ctrl.stop(rec)).reason, 'consumers-unknown');
        assert.equal((await ctrl.reclaim(rec)).reason, 'consumers-unknown');
        assert.equal(disables, 0);
      } finally {
        ctrl.dispose();
      }
    });
  }
});

test('stop() reports processReleased only for stdio', async () => {
  const stdioRec = { key: 'stdio-srv', serverName: 'stdio-srv', transport: 'stdio', command: 'node', args: ['x.js'], enabled: true, injectionMode: 'session', processMode: 'on-demand', stdioLaunchConfirmed: true };
  let disables = 0;
  const ctrl = createLazySpawnController({
    getLatestRecord: () => stdioRec,
    getAllRecords: () => [stdioRec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isStdioConfirmed: () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => { disables += 1; },
    verifyStopped: async () => true,
  });
  try {
    const wakeRes = await ctrl.wake(stdioRec, { agent: { id: 'a' } });
    assert.equal(wakeRes.ok, true);
    const stopped = await ctrl.stop('stdio-srv');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.transport, 'stdio');
    assert.equal(stopped.processReleased, true);
    assert.equal(disables, 1);
  } finally {
    ctrl.dispose();
  }
});

test('an idle timer rechecks dispatch coverage at expiry', async () => {
  const record = { key: 'idle-proof', serverName: 'idle-proof', transport: 'streamable-http', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  let proof = { activeSessions: 0, inFlight: 0 };
  let disables = 0;
  const ctrl = createLazySpawnController({
    idleReclaimMs: 20,
    getLatestRecord: () => record,
    getAllRecords: () => [record],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
    checkConsumers: () => proof,
    disableEntry: async () => { disables += 1; },
    verifyStopped: async () => true,
  });
  try {
    assert.equal((await ctrl.wake(record, { agent: { id: 'a' } })).ok, true);
    assert.equal(ctrl.notifyConsumersChanged(record.key).scheduled, true);
    proof = { activeSessions: 0, inFlightUnknown: true };
    await delay(60);
    assert.equal(ctrl.getStatusView(record).lastBlockReason, 'consumers-unknown');
    assert.equal(ctrl.getStatusView(record).state, 'mounted');
    assert.equal(disables, 0);
  } finally {
    ctrl.dispose();
  }
});

test('only literal true verifies exit; a cancelled stop cannot overwrite a reconnect', async (t) => {
  const record = { key: 'stop-proof', serverName: 'stop-proof', transport: 'stdio', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const create = () => createLazySpawnController({
    getLatestRecord: () => record,
    getAllRecords: () => [record],
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
  });
  for (const [name, verifyStopped] of [
    ['truthy non-boolean', async () => ({ exited: true })],
    ['verification timeout', async () => { throw new DOMException('Exit attestation timed out', 'TimeoutError'); }],
  ]) {
    await t.test(name, async () => {
      const ctrl = create();
      try {
        const result = await ctrl.stop(record, { verifyStopped });
        assert.equal(result.state, 'unverified');
        assert.equal(result.verified, false);
        assert.equal(result.processReleased, false);
        assert.equal(ctrl.beginTransition(record.key).reason, 'stop-unconfirmed');
      } finally { ctrl.dispose(); }
    });
  }
  await t.test('forgotten during verification, then reconnected', async () => {
    const ctrl = create();
    let entered;
    let releaseProof;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    const lateProof = new Promise((resolve) => { releaseProof = resolve; });
    try {
      const stop = ctrl.stop(record, { verifyStopped: () => {
        entered();
        return lateProof;
      } });
      await enteredPromise;
      assert.equal((await ctrl.reclaim(record)).reason, 'busy');
      assert.equal(ctrl.beginTransition(record.key).reason, 'transition-in-progress');
      ctrl.forget(record.key);
      const reconnect = ctrl.beginTransition(record.key);
      assert.equal(reconnect.ok, true);
      ctrl.noteProvisionOutcome(record, { status: 'mounted', expectedEpoch: reconnect.epoch });
      releaseProof(true);
      assert.equal((await stop).reason, 'superseded-by-transition');
      assert.equal(ctrl.statusOf(record.key).state, 'mounted');
      assert.equal(ctrl.checkTransitionOwnership(record.key, reconnect).ok, true);
    } finally {
      releaseProof(false);
      ctrl.dispose();
    }
  });
});

test('exclusive gate blocks stop while wake is in flight', async () => {
  const rec = { key: 'gate', serverName: 'gate', transport: 'streamable-http', enabled: true, injectionMode: 'session' };
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    provisionRecord: async () => {
      await delay(40);
      return { status: 'mounted' };
    },
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
  });
  try {
    const wakePromise = ctrl.wake(rec, { agent: { id: 'a' } });
    const stopRes = await ctrl.stop('gate');
    assert.equal(stopRes.ok, false);
    assert.equal(stopRes.reason, 'busy');
    assert.equal((await wakePromise).ok, true);
  } finally {
    ctrl.dispose();
  }
});

test('old waking flight cannot release a newer waking gate (token ownership)', async () => {
  const rec = {
    key: 'tok', serverName: 'tok', transport: 'streamable-http', url: 'https://example.com/a',
    enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  let releaseFirst;
  let releaseSecond;
  let provisions = 0;
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    provisionRecord: async () => {
      provisions += 1;
      if (provisions === 1) {
        await new Promise((resolve) => { releaseFirst = resolve; });
        return { status: 'mounted' };
      }
      await new Promise((resolve) => { releaseSecond = resolve; });
      return { status: 'mounted' };
    },
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
  });
  try {
    const agent = { id: 'a' };
    const firstWake = ctrl.wake(rec, { agent });
    await delay(5);
    assert.equal(provisions, 1);

    // A config change forces a superseding flight while the first is in flight.
    rec.url = 'https://example.com/b';
    const secondWake = ctrl.wake(rec, { agent });
    await delay(5);
    assert.equal(provisions, 2);

    // Old flight settles; its gate release must not touch the new flight's gate.
    releaseFirst();
    const firstResult = await firstWake;
    assert.equal(firstResult.ok, false);
    const stopWhileNewFlight = await ctrl.stop('tok');
    assert.equal(stopWhileNewFlight.ok, false);
    assert.equal(stopWhileNewFlight.reason, 'busy');

    releaseSecond();
    const secondResult = await secondWake;
    assert.equal(secondResult.ok, true);
  } finally {
    ctrl.dispose();
  }
});

test('unrelated global scopeRevision bumps do not invalidate a mounted record', async () => {
  const rec = {
    key: 'scope-rec', serverName: 'scope-rec', transport: 'streamable-http', url: 'https://example.com/scope',
    enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  let scopeRevision = 0;
  let provisions = 0;
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: (key) => (key === 'scope-rec' ? { global: true, projects: ['p1'] } : { global: false, projects: ['p2'] }),
    getScopeRevision: () => scopeRevision,
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    getRegistrationOwner: () => null,
    provisionRecord: async () => {
      provisions += 1;
      return { status: 'mounted' };
    },
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
  });
  try {
    ctrl.markDeferred(rec, 'on-demand');
    const firstWake = await ctrl.wake(rec, { agent: { id: 'a' } });
    assert.equal(firstWake.ok, true);
    assert.equal(provisions, 1);
    assert.equal(ctrl.getStatusView('scope-rec').state, 'mounted');
    assert.equal(ctrl.checkActivationBlock(rec, []), null);

    // Another project's scope changes; this record's own binding is unchanged.
    scopeRevision += 1;
    const block = ctrl.checkActivationBlock(rec, []);
    assert.notEqual(block?.reason, 'stale-config-fingerprint');
    assert.equal(block, null);
    assert.equal(ctrl.getStatusView('scope-rec').state, 'mounted');
  } finally {
    ctrl.dispose();
  }
});

test('wake schedules idle reclaim automatically when nobody activates the woken connection', async () => {
  const rec = {
    key: 'auto-idle', serverName: 'auto-idle', transport: 'streamable-http', enabled: true,
    injectionMode: 'session', processMode: 'on-demand',
  };
  let disables = 0;
  const ctrl = createLazySpawnController({
    idleReclaimMs: 30,
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => { disables += 1; },
    verifyStopped: async () => true,
  });
  try {
    const res = await ctrl.wake(rec, { agent: { id: 'a' } });
    assert.equal(res.ok, true);
    assert.notEqual(ctrl.getStatusView('auto-idle').idleReclaimAt, null);
    await delay(70);
    assert.equal(disables, 1);
    assert.equal(ctrl.getStatusView('auto-idle').dormant, true);
  } finally {
    ctrl.dispose();
  }
});

test('idle reclaim timer schedules, cancels on call, reclaims when idle, and clears on dispose', async () => {
  const rec = { key: 'idle', serverName: 'idle', transport: 'streamable-http', enabled: true, injectionMode: 'session' };
  let activeSessions = 0;
  let disables = 0;
  const ctrl = createLazySpawnController({
    idleReclaimMs: 40,
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
    checkConsumers: () => ({ activeSessions, inFlight: 0 }),
    disableEntry: async () => { disables += 1; },
    verifyStopped: async () => true,
  });

  try {
    await ctrl.wake(rec, { agent: { id: 'a' } });
    // P1-4: wake() schedules the idle timer automatically once the gate is released.
    assert.equal(ctrl.getStatusView('idle').idleReclaimAt !== null, true);
    // Schedule idle timer
    const sched = ctrl.notifyConsumersChanged('idle');
    assert.equal(sched.scheduled, true);
    assert.equal(ctrl.getStatusView('idle').idleReclaimAt !== null, true);

    // Consumer returns before fire -> cancels
    activeSessions = 1;
    ctrl.notifyConsumersChanged('idle');
    assert.equal(ctrl.getStatusView('idle').idleReclaimAt, null);
    await delay(60);
    assert.equal(disables, 0);

    // Idle again -> beginCall cancels, endCall reschedules -> reclaims
    activeSessions = 0;
    ctrl.notifyConsumersChanged('idle');
    ctrl.beginCall('idle');
    assert.equal(ctrl.getStatusView('idle').idleReclaimAt, null);
    ctrl.endCall('idle');
    assert.equal(ctrl.getStatusView('idle').idleReclaimAt !== null, true);

    await delay(80);
    assert.equal(disables, 1);
    assert.equal(ctrl.getStatusView('idle').dormant, true);
    assert.equal(ctrl.getStatusView('idle').processMode, 'on-demand');
  } finally {
    ctrl.dispose();
  }
});

test('normalizeConnectionRecord preserves explicit processMode and rejects invalid values', () => {
  const base = {
    key: 'pm', connectorId: 'pm', kind: 'manual', name: 'PM',
    transport: 'streamable-http', url: 'https://example.com/mcp', serverName: 'pm',
    injectionMode: 'session', createdAt: 1, updatedAt: 1,
  };
  const persisted = normalizeConnectionRecord({ ...base, processMode: 'persistent' });
  assert.equal(persisted.injectionMode, 'session');
  assert.equal(persisted.processMode, 'persistent');

  const legacy = normalizeConnectionRecord(base);
  assert.equal(legacy.processMode, undefined, 'omitted processMode stays omitted');

  assert.throws(
    () => normalizeConnectionRecord({ ...base, processMode: 'sleepy' }),
    /invalid connection record: .*processMode/,
  );
});

test('promoteLateRegistration recovers loader-applied entries and schedules idle reclaim', async () => {
  const rec = { key: 'slow', serverName: 'slow', enabled: true, injectionMode: 'session', transport: 'stdio' };
  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => (k === 'slow' ? rec : null),
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    isStdioConfirmed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    idleReclaimMs: 40,
    provisionRecord: async () => ({ status: 'loader-applied', reason: 'tools-not-registered-yet' }),
  });
  try {
    ctrl.markDeferred(rec, 'on-demand');
    const wake = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.equal(wake.ok, false);
    assert.equal(wake.state, 'loader-applied');
    assert.equal(ctrl.getStatusView('slow').idleReclaimAt, null);

    // Wrong generation must be rejected (fail-closed)
    const bad = ctrl.promoteLateRegistration(rec, { generation: wake.generation + 99 });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'stale-generation');

    // Matching generation promotes to mounted and schedules idle reclaim
    const ok = ctrl.promoteLateRegistration(rec, { generation: wake.generation });
    assert.equal(ok.ok, true);
    assert.equal(ok.state, 'mounted');
    assert.equal(ctrl.statusOf('slow').state, 'mounted');
    assert.equal(ctrl.getStatusView('slow').idleReclaimAt !== null, true);
  } finally {
    ctrl.dispose();
  }
});

test('wake honors timeout budget up to 30_000 ms for slow-start MCPs', async () => {
  let seenTimeout = null;
  const rec = { key: 'blender', serverName: 'blender', enabled: true, injectionMode: 'session', transport: 'stdio' };
  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => (k === 'blender' ? rec : null),
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    isStdioConfirmed: () => true,
    provisionRecord: async (_r, opts) => {
      seenTimeout = opts.startupRequestTimeoutMs;
      return { status: 'mounted', reason: 'lazy-wake' };
    },
  });
  try {
    ctrl.markDeferred(rec, 'on-demand');
    const res = await ctrl.wake(rec, { agent: { id: 'a1' }, timeoutMs: 30_000 });
    assert.equal(res.ok, true);
    assert.equal(seenTimeout, 30_000);
  } finally {
    ctrl.dispose();
  }
});

test('bumpEpoch cancels in-flight wake, releases waking gate, and prevents stale wake from overwriting new persistent state', async () => {
  let rec = {
    key: 'switch-p', serverName: 'switch-p', transport: 'streamable-http',
    url: 'https://example.com/switch', enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  let releaseProvision;
  let provisionStarted;
  const startedPromise = new Promise((resolve) => { provisionStarted = resolve; });
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
    provisionRecord: async () => {
      provisionStarted();
      await new Promise((resolve) => { releaseProvision = resolve; });
      return { status: 'mounted', reason: 'stale-wake' };
    },
  });
  try {
    ctrl.markDeferred(rec, 'on-demand');
    const oldWake = ctrl.wake(rec, { agent: { id: 'a1' } });
    await startedPromise;
    assert.equal(ctrl.isWaking('switch-p'), true);

    // Simulate switching to persistent mode mid-wake
    const epochBefore = ctrl.bumpEpoch('switch-p');
    assert.equal(typeof epochBefore, 'number');
    assert.ok(epochBefore >= 1);
    // Waking gate must have been released by bumpEpoch (stop fails on active-sessions, not busy)
    const gateCheck = await ctrl.stop(rec, { checkConsumers: () => ({ activeSessions: 1, inFlight: 0 }) });
    assert.equal(gateCheck.reason, 'active-sessions');

    // Simulate record flipped to persistent (on-demand lazy disabled)
    rec = { ...rec, processMode: 'persistent' };
    const staleNote = ctrl.noteProvisionOutcome(rec, { status: 'failed', expectedEpoch: epochBefore - 1 });
    assert.deepEqual(staleNote, { ok: false, reason: 'superseded-by-transition' });

    ctrl.noteProvisionOutcome(rec, { status: 'mounted', reason: 'persistent-switch' });
    assert.equal(ctrl.statusOf('switch-p').state, 'mounted');
    assert.equal(ctrl.isWaking('switch-p'), false);

    // Old wake resolves after record became persistent (would have written disabled/lazy-feature-disabled without guard)
    releaseProvision();
    const res = await oldWake;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'superseded-by-transition');
    assert.equal(ctrl.statusOf('switch-p').state, 'mounted');
    assert.notEqual(ctrl.statusOf('switch-p').state, 'disabled');
    assert.notEqual(ctrl.statusOf('switch-p').reason, 'lazy-feature-disabled');
  } finally {
    ctrl.dispose();
  }
});

test('captureState and restoreState round-trip deferred/mounted state, lastBlockReason, and idle timer', async () => {
  const rec = {
    key: 'snap', serverName: 'snap', transport: 'streamable-http',
    url: 'https://example.com/snap', enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  const ctrl = createLazySpawnController({
    idleReclaimMs: 200,
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
  });
  try {
    // Capture non-existent entry (read-only)
    const emptySnap = ctrl.captureState('snap');
    assert.equal(emptySnap.exists, false);
    assert.equal(emptySnap.entry, null);
    assert.equal(emptySnap.lastBlockReason, null);
    assert.equal(emptySnap.hadIdleTimer, false);

    // Deferred + lastBlockReason round-trip
    ctrl.markDeferred(rec, 'on-demand');
    const blocked = await ctrl.stop(rec, { checkConsumers: () => ({ activeSessions: 1, inFlight: 0 }) });
    assert.equal(blocked.blocked, true);
    const deferredSnap = ctrl.captureState('snap');
    assert.equal(deferredSnap.exists, true);
    assert.equal(deferredSnap.entry.state, 'deferred');
    assert.equal(deferredSnap.lastBlockReason, 'active-sessions');
    assert.equal(deferredSnap.hadIdleTimer, false);

    // Mutate to mounted with active idle timer
    const wakeRes = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.equal(wakeRes.ok, true);
    const mountedSnap = ctrl.captureState('snap');
    assert.equal(mountedSnap.exists, true);
    assert.equal(mountedSnap.entry.state, 'mounted');
    assert.equal(mountedSnap.hadIdleTimer, true);

    // Restore deferred snapshot -> clears timer and restores entry + lastBlockReason
    ctrl.restoreState('snap', deferredSnap, rec);
    assert.equal(ctrl.statusOf('snap').state, 'deferred');
    assert.equal(ctrl.getStatusView('snap').lastBlockReason, 'active-sessions');
    assert.equal(ctrl.getStatusView('snap').idleReclaimAt, null);

    // Restore mounted snapshot -> restores entry and reschedules idle timer
    ctrl.restoreState('snap', mountedSnap, rec);
    assert.equal(ctrl.statusOf('snap').state, 'mounted');
    assert.equal(ctrl.getStatusView('snap').lastBlockReason, null);
    assert.notEqual(ctrl.getStatusView('snap').idleReclaimAt, null);

    // Restore empty snapshot -> deletes entry and clears timer
    ctrl.restoreState('snap', emptySnap, rec);
    assert.equal(ctrl.captureState('snap').exists, false);
    assert.equal(ctrl.getStatusView('snap').idleReclaimAt, null);
  } finally {
    ctrl.dispose();
  }
});

test('promoteLateRegistration requires generation, rejects fingerprint change and active stop gate, and promotes valid entry', async () => {
  let rec = {
    key: 'late', serverName: 'late', enabled: true, injectionMode: 'session',
    transport: 'stdio', command: 'node', args: ['server-a.js'],
  };
  let releaseStop;
  let stopEntered;
  const stopEnteredPromise = new Promise((resolve) => { stopEntered = resolve; });
  const ctrl = createLazySpawnController({
    getLatestRecord: (k) => (k === 'late' ? rec : null),
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    isStdioConfirmed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    idleReclaimMs: 200,
    disableEntry: async () => {
      stopEntered();
      await new Promise((resolve) => { releaseStop = resolve; });
    },
    verifyStopped: async () => true,
    provisionRecord: async () => ({ status: 'loader-applied', reason: 'tools-not-registered-yet' }),
  });
  try {
    ctrl.markDeferred(rec, 'on-demand');
    const wake = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.equal(wake.state, 'loader-applied');
    assert.ok(Number.isInteger(wake.generation) && wake.generation > 0);

    // Missing / invalid generation rejected
    assert.deepEqual(ctrl.promoteLateRegistration(rec), { ok: false, reason: 'generation-required' });
    assert.deepEqual(ctrl.promoteLateRegistration(rec, { generation: 0 }), { ok: false, reason: 'generation-required' });
    assert.deepEqual(ctrl.promoteLateRegistration(rec, { generation: -1 }), { ok: false, reason: 'generation-required' });

    // Changed command (fingerprint mismatch) rejected without overwriting state/fingerprint
    const originalRec = rec;
    rec = { ...rec, command: 'node-evil' };
    const fpMismatch = ctrl.promoteLateRegistration(rec, { generation: wake.generation });
    assert.equal(fpMismatch.ok, false);
    assert.equal(fpMismatch.reason, 'stale-config-fingerprint');
    assert.equal(ctrl.statusOf('late').state, 'loader-applied');
    rec = originalRec;

    // Active stop gate blocks promotion
    const stopPromise = ctrl.stop(rec, { reason: 'manual' });
    await stopEnteredPromise;
    const duringStop = ctrl.promoteLateRegistration(rec, { generation: wake.generation });
    assert.equal(duringStop.ok, false);
    assert.equal(duringStop.reason, 'transition-in-progress');
    releaseStop();
    await stopPromise;

    // Re-enter loader-applied and promote cleanly with matching generation & fingerprint
    const wake2 = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.equal(wake2.state, 'loader-applied');
    const ok = ctrl.promoteLateRegistration(rec, { generation: wake2.generation });
    assert.deepEqual(ok, { ok: true, state: 'mounted', generation: wake2.generation });
    assert.equal(ctrl.statusOf('late').state, 'mounted');
    assert.equal(ctrl.getStatusView('late').generation, wake2.generation);
    assert.notEqual(ctrl.getStatusView('late').idleReclaimAt, null);
  } finally {
    ctrl.dispose();
  }
});

test('wake passes absolute deadlineAt and bounded startupRequestTimeoutMs within remaining budget', async () => {
  const t0 = 1_000_000;
  let seen = null;
  const rec = { key: 'dl', serverName: 'dl', enabled: true, injectionMode: 'session', transport: 'stdio' };
  const ctrl = createLazySpawnController({
    now: () => t0,
    getLatestRecord: (k) => (k === 'dl' ? rec : null),
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    isStdioConfirmed: () => true,
    provisionRecord: async (_r, opts) => {
      seen = { timeout: opts.startupRequestTimeoutMs, deadlineAt: opts.deadlineAt };
      return { status: 'mounted', reason: 'lazy-wake' };
    },
  });
  try {
    const res1 = await ctrl.wake(rec, { agent: { id: 'a1' }, timeoutMs: 5_000 });
    assert.equal(res1.ok, true);
    assert.equal(seen.deadlineAt, t0 + 5_000);
    assert.equal(seen.timeout, 5_000);
    assert.ok(seen.timeout <= seen.deadlineAt - t0);

    const res2 = await ctrl.wake(rec, { agent: { id: 'a1' }, timeoutMs: 60_000 });
    assert.equal(res2.ok, true);
    assert.equal(seen.deadlineAt, t0 + 30_000);
    assert.equal(seen.timeout, 30_000);
    assert.ok(seen.timeout <= seen.deadlineAt - t0);
  } finally {
    ctrl.dispose();
  }
});

test('sanitizeErrorMessage redacts Basic auth and quoted JSON secrets', () => {
  const basic = sanitizeErrorMessage('Authorization: Basic dXNlcjpwYXNz');
  assert.ok(!basic.includes('dXNlcjpwYXNz'), basic);
  assert.ok(basic.includes('[redacted]'), basic);

  const rawBasic = sanitizeErrorMessage('failed with Basic dXNlcjpwYXNz here');
  assert.ok(!rawBasic.includes('dXNlcjpwYXNz'), rawBasic);
  assert.ok(rawBasic.includes('Basic [redacted]'), rawBasic);

  const json = sanitizeErrorMessage('{"token":"secret123","api_key":"abc"}');
  assert.ok(!json.includes('secret123'), json);
  assert.ok(!json.includes('abc'), json);
  assert.ok(json.includes('[redacted]'), json);

  const single = sanitizeErrorMessage("{'api_key':'xyz987','password':'pw!'}");
  assert.ok(!single.includes('xyz987'), single);
  assert.ok(!single.includes('pw!'), single);
  assert.ok(single.includes('[redacted]'), single);
});

test('getStatusView exposes generation across lifecycle transitions', async () => {
  const rec = {
    key: 'gen', serverName: 'gen', transport: 'streamable-http',
    url: 'https://example.com/gen', enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
  });
  try {
    assert.equal(ctrl.getStatusView('gen').generation, 0);
    ctrl.markDeferred(rec, 'on-demand');
    assert.equal(ctrl.getStatusView('gen').generation, 0);
    const wakeRes = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.equal(wakeRes.ok, true);
    assert.equal(ctrl.getStatusView('gen').generation, wakeRes.generation);
    assert.ok(ctrl.getStatusView('gen').generation > 0);
    const stopRes = await ctrl.stop(rec, { reason: 'manual' });
    assert.equal(stopRes.ok, true);
    assert.equal(ctrl.getStatusView('gen').generation, stopRes.generation);
    assert.ok(ctrl.getStatusView('gen').generation > wakeRes.generation);
  } finally {
    ctrl.dispose();
  }
});

test('beginTransition/endTransition block wake and stop, keep gate across noteProvisionOutcome, and prevent stale wake overwrite', async () => {
  let rec = {
    key: 'tr', serverName: 'tr', transport: 'streamable-http',
    url: 'https://example.com/tr', enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  let provisions = 0;
  let releaseProvision = null;
  let provisionStarted = null;
  const startedPromise = new Promise((resolve) => { provisionStarted = resolve; });
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
    provisionRecord: async () => {
      provisions += 1;
      if (provisions === 1) {
        provisionStarted();
        await new Promise((resolve) => { releaseProvision = resolve; });
      }
      return { status: 'mounted' };
    },
  });
  try {
    // Holding transition gate rejects both wake() and stop() without calling provisionRecord
    const t0 = ctrl.beginTransition('tr');
    assert.equal(t0.ok, true);
    assert.equal(typeof t0.token, 'symbol');
    assert.equal(typeof t0.epoch, 'number');
    assert.deepEqual(ctrl.beginTransition('tr'), { ok: false, reason: 'transition-in-progress' });

    const blockedWake = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.deepEqual(blockedWake, { ok: false, reason: 'transition-in-progress' });
    assert.equal(provisions, 0);
    assert.equal(ctrl.captureState('tr').exists, false);

    const blockedStop = await ctrl.stop(rec);
    assert.equal(blockedStop.ok, false);
    assert.equal(blockedStop.reason, 'busy');

    assert.equal(ctrl.endTransition('tr', Symbol('wrong')), false);
    assert.equal(ctrl.endTransition('tr', t0.token), true);

    // Start a wake, then enter transition, commit mounted, and settle the old wake
    ctrl.markDeferred(rec, 'on-demand');
    const oldWake = ctrl.wake(rec, { agent: { id: 'a1' } });
    await startedPromise;
    assert.equal(ctrl.isWaking('tr'), true);

    const t1 = ctrl.beginTransition('tr');
    assert.equal(t1.ok, true);
    assert.ok(t1.epoch > t0.epoch);

    rec = { ...rec, processMode: 'persistent' };
    // Matching expectedEpoch succeeds while holding transition gate
    const mounted = ctrl.noteProvisionOutcome(rec, { status: 'mounted', reason: 'mode-switch', expectedEpoch: t1.epoch });
    assert.equal(mounted.state, 'mounted');
    // Without expectedEpoch, bumpEpoch runs but preserves the transition gate
    const mounted2 = ctrl.noteProvisionOutcome(rec, { status: 'mounted', reason: 'mode-switch-2' });
    assert.equal(mounted2.state, 'mounted');
    const wakeStillBlocked = await ctrl.wake(rec, { agent: { id: 'a1' } });
    assert.deepEqual(wakeStillBlocked, { ok: false, reason: 'transition-in-progress' });
    const stopStillBlocked = await ctrl.stop(rec);
    assert.equal(stopStillBlocked.reason, 'busy');

    // Releasing old wake must NOT overwrite mounted with disabled
    releaseProvision();
    const oldRes = await oldWake;
    assert.equal(oldRes.ok, false);
    assert.equal(oldRes.reason, 'superseded-by-transition');
    assert.equal(ctrl.statusOf('tr').state, 'mounted');
    assert.equal(ctrl.statusOf('tr').reason, 'mode-switch-2');
    assert.equal(ctrl.endTransition('tr', t1.token), true);
  } finally {
    ctrl.dispose();
  }
});

test('restoreState never leaves an orphan waking state after bumpEpoch cancels flight', async () => {
  const rec = {
    key: 'orphan', serverName: 'orphan', transport: 'streamable-http',
    url: 'https://example.com/orphan', enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  let releaseProvision = null;
  let provisionStarted = null;
  const startedPromise = new Promise((resolve) => { provisionStarted = resolve; });
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    provisionRecord: async () => {
      provisionStarted();
      await new Promise((resolve) => { releaseProvision = resolve; });
      return { status: 'mounted' };
    },
  });
  try {
    const wakePromise = ctrl.wake(rec, { agent: { id: 'a1' } });
    await startedPromise;
    const wakingSnap = ctrl.captureState('orphan');
    assert.equal(wakingSnap.exists, true);
    assert.equal(wakingSnap.entry.state, 'waking');

    ctrl.bumpEpoch('orphan');
    ctrl.restoreState('orphan', wakingSnap, rec);
    assert.equal(ctrl.statusOf('orphan').state, 'deferred');
    assert.equal(ctrl.statusOf('orphan').reason, 'wake-cancelled');
    assert.equal(ctrl.isWaking('orphan'), false);

    // Non-on-demand record normalizes orphan waking to unknown
    ctrl.restoreState('orphan', wakingSnap, { ...rec, processMode: 'persistent' });
    assert.equal(ctrl.statusOf('orphan').state, 'unknown');
    assert.equal(ctrl.statusOf('orphan').reason, 'wake-cancelled');

    releaseProvision();
    const res = await wakePromise;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'superseded-by-transition');
  } finally {
    ctrl.dispose();
  }
});

test('wake timeout preserves loader-applied when provisionRecord called onLoaderApplied', async () => {
  const rec = {
    key: 'la-to', serverName: 'la-to', transport: 'stdio',
    command: 'node', args: ['slow.js'], enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  const ctrl = createLazySpawnController({
    getLatestRecord: () => rec,
    getAllRecords: () => [rec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isStdioConfirmed: () => true,
    provisionRecord: async (_r, opts) => {
      opts.onLoaderApplied();
      await delay(150);
      return { status: 'mounted' };
    },
  });
  try {
    ctrl.markDeferred(rec, 'on-demand');
    const res = await ctrl.wake(rec, { agent: { id: 'a1' }, timeoutMs: 50 });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.state, 'loader-applied');
    assert.equal(res.reason, 'wake-timeout');
    assert.equal(ctrl.statusOf('la-to').state, 'loader-applied');
    assert.equal(ctrl.statusOf('la-to').reason, 'wake-timeout');
  } finally {
    ctrl.dispose();
  }
});

test('sanitizeErrorMessage redacts escaped quotes inside JSON credentials', () => {
  const payload = JSON.stringify({ password: 'abc"SUFFIX' });
  const sanitized = sanitizeErrorMessage(payload);
  assert.ok(!sanitized.includes('SUFFIX'), sanitized);
  assert.ok(!sanitized.includes('abc'), sanitized);
  assert.ok(sanitized.includes('[redacted]'), sanitized);

  const singleEscaped = sanitizeErrorMessage("{'token':'pre\\'SECRET'}");
  assert.ok(!singleEscaped.includes('SECRET'), singleEscaped);
  assert.ok(singleEscaped.includes('[redacted]'), singleEscaped);
});

test('getStatusView exposes stopping during stop(), and stop() reports verified/processReleased honestly', async () => {
  const stdioRec = {
    key: 'stp', serverName: 'stp', transport: 'stdio',
    command: 'node', args: ['srv.js'], enabled: true, injectionMode: 'session', processMode: 'on-demand',
  };
  let releaseDisable = null;
  let disableEntered = null;
  let provisions = 0;
  const enteredPromise = new Promise((resolve) => { disableEntered = resolve; });

  const ctrlNoVerify = createLazySpawnController({
    getLatestRecord: () => stdioRec,
    getAllRecords: () => [stdioRec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isStdioConfirmed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {
      disableEntered();
      await new Promise((resolve) => { releaseDisable = resolve; });
    },
    readRegisteredTools: () => ({ supported: true, tools: [{ name: 'read' }] }),
    provisionRecord: async () => { provisions += 1; return { status: 'mounted' }; },
  });
  try {
    await ctrlNoVerify.wake(stdioRec, { agent: { id: 'a1' } });
    const stopPromise = ctrlNoVerify.stop(stdioRec);
    await enteredPromise;
    const viewDuringStop = ctrlNoVerify.getStatusView('stp');
    assert.equal(viewDuringStop.state, 'stopping');
    assert.equal(viewDuringStop.dormant, false);
    assert.equal(viewDuringStop.coldSkip, false);
    const wakeDuringStop = await ctrlNoVerify.wake(stdioRec, { agent: { id: 'a1' } });
    assert.deepEqual(wakeDuringStop, { ok: false, reason: 'transition-in-progress' });
    releaseDisable();
    const unverifiedStop = await stopPromise;
    assert.equal(unverifiedStop.ok, true);
    assert.equal(unverifiedStop.state, 'unverified');
    assert.equal(unverifiedStop.verified, false);
    assert.equal(unverifiedStop.processReleased, false);
    const view = ctrlNoVerify.getStatusView(stdioRec);
    assert.equal(view.state, 'unverified');
    assert.equal(view.dormant, false);
    assert.equal(view.verified, false);
    assert.equal(view.processReleased, false);
    assert.equal((await ctrlNoVerify.wake(stdioRec, { agent: { id: 'a1' } })).reason, 'stop-unconfirmed');
    assert.equal((await ctrlNoVerify.reevaluateRecord(stdioRec)).reason, 'stop-unconfirmed');
    assert.equal(ctrlNoVerify.beginTransition(stdioRec.key).reason, 'stop-unconfirmed');
    assert.equal(provisions, 1);
  } finally {
    ctrlNoVerify.dispose();
  }

  const ctrlVerified = createLazySpawnController({
    getLatestRecord: () => stdioRec,
    getAllRecords: () => [stdioRec],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isStdioConfirmed: () => true,
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: async () => {},
    verifyStopped: async () => true,
    provisionRecord: async () => ({ status: 'mounted' }),
  });
  try {
    await ctrlVerified.wake(stdioRec, { agent: { id: 'a1' } });
    const verifiedStop = await ctrlVerified.stop(stdioRec);
    assert.equal(verifiedStop.ok, true);
    assert.equal(verifiedStop.verified, true);
    assert.equal(verifiedStop.processReleased, true);
  } finally {
    ctrlVerified.dispose();
  }
});

test('noteProvisionOutcome isolates reconnect baselines without relaxing activation owner proof', t => {
  const r = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  const names = ['mcp__tmdb__read'];
  let tools = [];
  let supported = true;
  const lazy = createLazySpawnController({
    getLatestRecord: () => r,
    getAllRecords: () => [r],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    readRegisteredTools: () => ({ supported, tools }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: () => {},
  });
  t.after(lazy.dispose);

  // 1) Deferred -> noteProvisionOutcome without snapshot remains fail-closed.
  lazy.markDeferred(r, 'on-demand');
  tools = [{ name: 'read' }];
  lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect' });
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'owner-unverified');

  // 2) Keep a clean snapshot for diagnostics, not as activation proof.
  tools = [];
  const cleanPre = lazy.capturePreExistingNames(r);
  assert.deepEqual([...cleanPre], []);
  tools = [{ name: 'read' }];
  const genBefore = lazy.statusOf(r.key).generation;
  const tx1 = lazy.beginTransition(r.key);
  assert.equal(tx1.ok, true);
  // Stale epoch must be rejected without mutating generation/state.
  assert.deepEqual(
    lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', expectedEpoch: tx1.epoch - 1, freshMount: true, preExistingNames: new Set() }),
    { ok: false, reason: 'superseded-by-transition' },
  );
  assert.equal(lazy.statusOf(r.key).generation, genBefore);
  const committed = lazy.noteProvisionOutcome(r, {
    status: 'mounted',
    reason: 'reconnect',
    expectedEpoch: tx1.epoch,
    freshMount: true,
    preExistingNames: cleanPre,
  });
  // Mutating the caller's Set after commit must not poison the stored baseline.
  cleanPre.add('mcp__tmdb__read');
  assert.equal(committed.state, 'mounted');
  assert.ok(lazy.statusOf(r.key).generation > genBefore, 'fresh snapshot must bump generation');
  assert.equal(lazy.endTransition(r.key, tx1.token), true);
  assert.deepEqual(committed.preExistingNames, new Set());
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'owner-unverified');
  const replacing = lazy.beginTransition(r.key);
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'transition-in-progress');
  assert.equal(lazy.endTransition(r.key, replacing.token), true);

  // 3) Pre-existing same-name evidence is retained for registration verification.
  const collidingPre = lazy.capturePreExistingNames(r);
  assert.deepEqual([...collidingPre], names);
  const genBeforeCollide = lazy.statusOf(r.key).generation;
  const colliding = lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', freshMount: true, preExistingNames: collidingPre });
  assert.ok(lazy.statusOf(r.key).generation > genBeforeCollide, 'fresh mount must unconditionally bump generation');
  assert.equal(lazy.verifyRegisteredTargets(r, names, { preExistingNames: colliding.preExistingNames }).reason, 'pre-existing-same-name');

  // 4) Stale baseline pollution regression: clean baseline -> capture fails (null) on remount
  //    -> Host reads recover later => MUST bump generation and clear baseline (owner-unverified).
  tools = [];
  const cleanAgain = lazy.capturePreExistingNames(r);
  tools = [{ name: 'read' }];
  assert.deepEqual(lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', freshMount: true, preExistingNames: cleanAgain }).preExistingNames, new Set());
  supported = false;
  const failedPre = lazy.capturePreExistingNames(r);
  assert.equal(failedPre, null);
  const genBeforeFailed = lazy.statusOf(r.key).generation;
  const failedCapture = lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', freshMount: true, preExistingNames: failedPre });
  assert.ok(lazy.statusOf(r.key).generation > genBeforeFailed, 'failed capture on remount must still bump generation');
  assert.equal(failedCapture.preExistingNames, undefined);
  supported = true;
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'owner-unverified');
});

test('only same-generation status updates can inherit a clean mount baseline', t => {
  const r = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  const lazy = createLazySpawnController({ getLatestRecord: () => r });
  t.after(lazy.dispose);
  lazy.noteProvisionOutcome(r, { status: 'mounted', generation: 42 });
  const mounted = lazy.noteProvisionOutcome(r, { status: 'mounted', freshMount: true, generation: 42, preExistingNames: new Set() });
  assert.ok(mounted.generation > 42);
  const ready = lazy.noteProvisionOutcome(r, { status: 'ready' });
  assert.equal(ready.generation, mounted.generation);
  assert.deepEqual(ready.preExistingNames, new Set());
  lazy.noteProvisionOutcome(r, { status: 'failed', reason: 'reconnect-failed', freshMount: true });
  assert.equal(lazy.noteProvisionOutcome(r, { status: 'mounted' }).preExistingNames, undefined);
});

test('a malformed Host registration snapshot cannot certify an empty baseline', t => {
  const lazy = createLazySpawnController({ readRegisteredTools: () => ({ supported: true }) });
  t.after(lazy.dispose);
  assert.equal(lazy.capturePreExistingNames({ key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true }), null);
});
