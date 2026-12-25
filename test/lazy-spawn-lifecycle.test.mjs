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
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { normalizeConnectionRecord } from '../lib/schema.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

    // Unconfirmed verifyStopped stays unknown
    verifyResult = false;
    const unconfirmed = await ctrl.stop('srv');
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.unconfirmed, true);
    assert.equal(ctrl.statusOf('srv').state, 'unknown');

    // disableEntry throw marks failed honestly
    verifyResult = true;
    disableError = new Error('boom');
    const failed = await ctrl.stop('srv');
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'stop-failed');
    assert.equal(ctrl.statusOf('srv').state, 'failed');

    // Clean confirmed stop returns to deferred; HTTP has no local process to free.
    disableError = null;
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
