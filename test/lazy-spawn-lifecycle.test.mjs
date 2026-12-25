import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_IDLE_RECLAIM_MS,
  PROCESS_MODES,
  defaultProcessModeForInjection,
  normalizeProcessMode,
  resolveEffectiveProcessMode,
} from '../lib/process-mode.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('process-mode defaults, explicit overrides, and validation', () => {
  assert.deepEqual(PROCESS_MODES, ['on-demand', 'persistent']);
  assert.equal(DEFAULT_IDLE_RECLAIM_MS, 5 * 60_000);
  assert.equal(defaultProcessModeForInjection('always'), 'persistent');
  assert.equal(defaultProcessModeForInjection('session'), 'on-demand');
  assert.equal(defaultProcessModeForInjection('session-allowlist'), 'on-demand');

  assert.equal(normalizeProcessMode(undefined, { injectionMode: 'always' }), 'persistent');
  assert.equal(normalizeProcessMode('', { injectionMode: 'session' }), 'on-demand');
  assert.equal(normalizeProcessMode('PERSISTENT', { injectionMode: 'session' }), 'persistent');
  assert.equal(normalizeProcessMode(' on-demand ', { injectionMode: 'always' }), 'on-demand');
  assert.throws(() => normalizeProcessMode('bogus'), /Invalid processMode/);

  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'session' }), 'on-demand');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'always' }), 'persistent');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'session', processMode: 'persistent' }), 'persistent');
  assert.equal(resolveEffectiveProcessMode({ injectionMode: 'always', processMode: 'on-demand' }), 'on-demand');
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
    assert.deepEqual(ctrl.evaluateStartupProvision(alwaysOnDemand), { action: 'defer', reason: 'on-demand' });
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
  const rec = { key: 'srv', serverName: 'srv', transport: 'http', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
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

    // Clean confirmed stop returns to deferred
    disableError = null;
    const stopped = await ctrl.stop('srv');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.state, 'deferred');
    assert.equal(ctrl.isDeferred('srv'), true);
  } finally {
    ctrl.dispose();
  }
});

test('exclusive gate blocks stop while wake is in flight', async () => {
  const rec = { key: 'gate', serverName: 'gate', transport: 'http', enabled: true, injectionMode: 'session' };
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

test('idle reclaim timer schedules, cancels on call, reclaims when idle, and clears on dispose', async () => {
  const rec = { key: 'idle', serverName: 'idle', transport: 'http', enabled: true, injectionMode: 'session' };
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
