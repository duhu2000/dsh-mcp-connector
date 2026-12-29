import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELEGATION_GRANT_MODES,
  DELEGATION_STATES,
  createDelegatedReadinessProof,
} from '../lib/delegation-contract.js';
import {
  createSessionGrantCore,
  validateStrictDelegationBaseline,
} from '../lib/session-grant-core.js';

const NOW = 150;
const WARM_GENERATION = 3;
const COLD_GENERATION = 5;
const WAKE_TICKET = 'wake-ticket-1';
const CAPS = {
  trustedDelegation: true,
  getRegistrationOwner: () => ({ principalId: 'owner-1' }),
};
const DELEGATED_REQUEST = { kind: 'delegated' };

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeProof(name, overrides = {}) {
  return {
    connectionKey: 'conn-1',
    publicName: name,
    proofMode: 'verified-owner',
    generation: WARM_GENERATION,
    registrationIdentity: 'reg-1',
    ...overrides,
  };
}

function makeBaseline() {
  return {
    provenance: {
      trusted: true,
      source: 'host-user-ui',
      channel: 'host-user-ui',
      prompt: false,
      toolResult: false,
    },
    caller: { role: 'host', identitySource: 'host', modelSelected: false },
    grantAuthoritative: true,
    grant: {
      grantId: 'grant-1',
      ownerPrincipalId: 'owner-1',
      workspaceId: 'project-a',
      parentSessionId: 'parent-1',
      parentTaskId: 'task-1',
      childSessionId: 'child-1',
      parentAgentInstanceId: 'parent-agent-1',
      childAgentInstanceId: 'child-agent-1',
      connectionKey: 'conn-1',
      publicNames: ['tool-a'],
      issuedAt: 100,
      expiresAt: 200,
      recordVersion: 'record-v1',
      expectedRevision: 0,
      generation: WARM_GENERATION,
      grantMode: DELEGATION_GRANT_MODES.WARM,
      maxUses: 1,
      delegatable: false,
      replayable: false,
      issuer: 'host-user-ui',
    },
    snapshot: {
      ownerPrincipalId: 'owner-1',
      workspaceId: 'project-a',
      parentSessionId: 'parent-1',
      parentTaskId: 'task-1',
      childSessionId: 'child-1',
      parentAgentInstanceId: 'parent-agent-1',
      childAgentInstanceId: 'child-agent-1',
      connectionKey: 'conn-1',
      registrationIdentity: 'reg-1',
      recordVersion: 'record-v1',
      expectedRevision: 0,
      generation: WARM_GENERATION,
      hostEpoch: 'host-epoch-1',
      pluginEpoch: 'plugin-epoch-1',
      revoked: false,
      taskLive: true,
      uses: 0,
    },
    membership: { workspaceId: 'project-a', member: true },
    record: {
      key: 'conn-1',
      enabled: true,
      injectionMode: 'session',
      recordVersion: 'record-v1',
      governance: 'allow',
    },
    proofByName: { 'tool-a': makeProof('tool-a') },
    policy: { governance: true, readOnly: true, stdioAllowed: true },
    observedPublicNames: ['tool-a'],
    now: NOW,
  };
}

function makeColdBaseline() {
  const baseline = makeBaseline();
  baseline.grant.generation = null;
  baseline.grant.grantMode = DELEGATION_GRANT_MODES.COLD_PENDING;
  baseline.snapshot.generation = null;
  delete baseline.snapshot.registrationIdentity;
  delete baseline.proofByName;
  return baseline;
}

function makeColdReadiness(overrides = {}) {
  const proof = {
    connectionKey: 'conn-1',
    publicName: 'tool-a',
    proofMode: 'verified-owner',
    generation: COLD_GENERATION,
    registrationIdentity: 'reg-cold',
    wakeTicketId: WAKE_TICKET,
    expectedWakeGeneration: COLD_GENERATION,
    provenanceVerified: true,
  };
  return {
    ok: true,
    kind: 'delegated-readiness',
    wakeTicketId: WAKE_TICKET,
    expectedWakeGeneration: COLD_GENERATION,
    verifiedGeneration: COLD_GENERATION,
    connectionKey: 'conn-1',
    publicNames: ['tool-a'],
    proofByName: { 'tool-a': proof },
    grantMode: DELEGATION_GRANT_MODES.COLD_PENDING,
    deadlineAt: NOW + 40,
    ...overrides,
  };
}

function makeWarmReadiness(baseline = makeBaseline(), overrides = {}) {
  const readiness = createDelegatedReadinessProof({
    wakeTicketId: WAKE_TICKET,
    expectedWakeGeneration: baseline.grant.generation,
    connectionKey: baseline.grant.connectionKey,
    publicNames: baseline.grant.publicNames,
    proofByName: baseline.proofByName,
    verifiedGeneration: baseline.grant.generation,
    grantMode: DELEGATION_GRANT_MODES.WARM,
    deadlineAt: NOW + 40,
  });
  assert.equal(readiness.ok, true, JSON.stringify(readiness));
  return { ...clone(readiness), ...overrides };
}

function verdict(baseline, overrides = {}) {
  return validateStrictDelegationBaseline(baseline, {
    request: DELEGATED_REQUEST,
    now: NOW,
    capabilities: CAPS,
    ...overrides,
  });
}

function assertRejected(baseline, code, reason, overrides = {}) {
  const result = verdict(baseline, overrides);
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  if (reason !== undefined) assert.equal(result.reason, reason);
}

/**
 * Strict delegated harness: the adapter commits by synchronously calling
 * `recheckUnderCas(freshBaseline)` against the current (possibly mutated)
 * baseline, exactly like a real delegated adapter must.
 */
function delegatedHarness(options = {}) {
  const core = createSessionGrantCore({
    policy: 'delegated',
    now: () => (options.now ?? NOW),
    capabilities: options.capabilities ?? CAPS,
  });
  const calls = [];
  const cold = options.cold === true;
  const initial = clone(options.baseline ?? (cold ? makeColdBaseline() : makeBaseline()));
  const state = {
    current: clone(initial),
    activated: null,
    casVerdicts: [],
  };
  const readiness = options.readiness
    ?? (cold ? makeColdReadiness() : makeWarmReadiness(initial));
  const wakeResult = options.wakeResult
    ?? { ok: true, evidence: { kind: 'wake', readinessProof: clone(readiness) } };
  const adapter = {
    capture: () => {
      calls.push('capture');
      return clone(state.current);
    },
    planWake: () => {
      calls.push('planWake');
      return options.plan ?? 'wake';
    },
    wake: async (baseline, plan) => {
      calls.push(`wake:${plan}`);
      if (cold && options.bindCold !== false) {
        const bound = clone(readiness);
        state.current.snapshot.generation = bound.verifiedGeneration;
        state.current.snapshot.registrationIdentity = 'reg-cold';
        state.current.verifiedGeneration = bound.verifiedGeneration;
        state.current.proofByName = clone(bound.proofByName);
      }
      if (options.onWake) options.onWake(state, baseline);
      return clone(wakeResult);
    },
    recheck: async (checked, evidence, phase) => {
      calls.push(`recheck:${phase}`);
      if (options.onRecheck) return options.onRecheck(checked, evidence, phase, state);
      return checked;
    },
    commit: async (checked, recheckUnderCas) => {
      calls.push('commit');
      if (options.commit) return options.commit(checked, recheckUnderCas, state, readiness);
      const cas = recheckUnderCas(state.current);
      if (cas && typeof cas.then === 'function') {
        throw new Error('recheckUnderCas must be synchronous');
      }
      state.casVerdicts.push(cas);
      if (!cas.ok) return { ok: false, code: cas.code, reason: cas.reason };
      state.activated = {
        connectionKey: checked.grant.connectionKey,
        publicNames: checked.grant.publicNames.slice(),
        revision: state.current.snapshot.expectedRevision + 1,
      };
      return {
        ok: true,
        state: DELEGATION_STATES.ACTIVATED,
        mutationRevision: state.current.snapshot.expectedRevision + 1,
        generation: cold ? readiness.verifiedGeneration : initial.grant.generation,
        nextInferenceBoundary: true,
      };
    },
  };
  return {
    core,
    adapter,
    calls,
    state,
    initial,
    readiness,
    cold,
    run: (request = DELEGATED_REQUEST) => Promise.resolve(core.runGrant(request, adapter)),
  };
}

function commitResultHarness(result) {
  return delegatedHarness({
    commit: (checked, recheckUnderCas, state) => {
      const cas = recheckUnderCas(state.current);
      assert.equal(cas.ok, true);
      return clone(result);
    },
  });
}

test('strict validator accepts a fully attributed warm baseline verbatim', () => {
  assert.deepEqual(verdict(makeBaseline()), { ok: true });
});

test('B1: cold-pending baseline allows a missing pre-registration proof before wake', () => {
  const cold = makeColdBaseline();
  assert.equal(Object.hasOwn(cold, 'proofByName'), false);
  assert.equal(Object.hasOwn(cold.snapshot, 'registrationIdentity'), false);
  assert.deepEqual(verdict(cold), { ok: true });
});

test('B1: grant generation must be a non-negative safe integer or null', () => {
  const stringGrant = makeBaseline();
  stringGrant.grant.generation = 'gen-1';
  assertRejected(stringGrant, 'invalid-input', 'grant-field-invalid:generation');

  const stringSnapshot = makeBaseline();
  stringSnapshot.snapshot.generation = 'gen-1';
  assertRejected(stringSnapshot, 'invalid-input', 'snapshot-field-invalid:generation');

  const negative = makeBaseline();
  negative.grant.generation = -1;
  assertRejected(negative, 'invalid-input', 'grant-field-invalid:generation');

  const fractional = makeBaseline();
  fractional.grant.generation = 1.5;
  assertRejected(fractional, 'invalid-input', 'grant-field-invalid:generation');

  const unsafe = makeBaseline();
  unsafe.grant.generation = Number.MAX_SAFE_INTEGER + 1;
  assertRejected(unsafe, 'invalid-input', 'grant-field-invalid:generation');

  const coldString = makeColdBaseline();
  coldString.grant.generation = 'gen-1';
  assertRejected(coldString, 'invalid-input', 'grant-field-invalid:generation');
});

test('B1: grantMode is derived from generation and must not contradict it', () => {
  const warmWithColdMode = makeBaseline();
  warmWithColdMode.grant.grantMode = DELEGATION_GRANT_MODES.COLD_PENDING;
  assertRejected(warmWithColdMode, 'invalid-input', 'grant-field-invalid:grantMode');

  const coldWithWarmMode = makeColdBaseline();
  coldWithWarmMode.grant.grantMode = DELEGATION_GRANT_MODES.WARM;
  assertRejected(coldWithWarmMode, 'invalid-input', 'grant-field-invalid:grantMode');

  const unknownMode = makeBaseline();
  unknownMode.grant.grantMode = 'pending';
  assertRejected(unknownMode, 'invalid-input', 'grant-field-invalid:grantMode');

  const omittedMode = makeBaseline();
  delete omittedMode.grant.grantMode;
  assert.deepEqual(verdict(omittedMode), { ok: true });

  const mismatchedSnapshotGeneration = makeBaseline();
  mismatchedSnapshotGeneration.snapshot.generation = WARM_GENERATION + 1;
  assertRejected(mismatchedSnapshotGeneration, 'stale-binding', 'snapshot-mismatch:generation');
});

test('B1: warm grants require a per-name owner proof map bound to the registration', () => {
  const missingMap = makeBaseline();
  delete missingMap.proofByName;
  assertRejected(missingMap, 'owner-proof-unavailable', 'proof-map-invalid');

  const missingEntry = makeBaseline();
  missingEntry.proofByName = {};
  assertRejected(missingEntry, 'owner-proof-unavailable', 'proof-missing');

  const extraEntry = makeBaseline();
  extraEntry.proofByName = {
    'tool-a': makeProof('tool-a'),
    'tool-x': makeProof('tool-x'),
  };
  assertRejected(extraEntry, 'owner-proof-unavailable', 'proof-extra');

  const wrongMode = makeBaseline();
  wrongMode.proofByName['tool-a'].proofMode = 'cwd-owner';
  assertRejected(wrongMode, 'owner-proof-unavailable', 'proof-mode-invalid');

  const forbiddenMode = makeBaseline();
  forbiddenMode.proofByName['tool-a'].proofMode = 'name-only-unverified';
  assertRejected(forbiddenMode, 'owner-proof-unavailable', 'proof-mode-forbidden');

  const mismatchedGeneration = makeBaseline();
  mismatchedGeneration.proofByName['tool-a'].generation = WARM_GENERATION + 1;
  assertRejected(mismatchedGeneration, 'owner-proof-unavailable', 'generation-mismatch');

  const mismatchedRegistration = makeBaseline();
  mismatchedRegistration.proofByName['tool-a'].registrationIdentity = 'reg-2';
  assertRejected(mismatchedRegistration, 'owner-proof-unavailable', 'registration-identity-mismatch');

  const mismatchedConnection = makeBaseline();
  mismatchedConnection.proofByName['tool-a'].connectionKey = 'conn-2';
  assertRejected(mismatchedConnection, 'owner-proof-unavailable', 'connection-key-mismatch');

  const mismatchedName = makeBaseline();
  mismatchedName.proofByName['tool-a'].publicName = 'tool-b';
  assertRejected(mismatchedName, 'owner-proof-unavailable', 'public-name-mismatch');

  const multi = makeBaseline();
  multi.grant.publicNames = ['tool-a', 'tool-b'];
  multi.observedPublicNames = ['tool-a', 'tool-b'];
  multi.proofByName = {
    'tool-a': makeProof('tool-a'),
    'tool-b': makeProof('tool-b'),
  };
  assert.deepEqual(verdict(multi), { ok: true });

  const multiMissing = clone(multi);
  delete multiMissing.proofByName['tool-b'];
  assertRejected(multiMissing, 'owner-proof-unavailable', 'proof-missing');
});

test('Non-blocking #2: record is validated with the shared strict record contract', () => {
  const missingVersion = makeBaseline();
  delete missingVersion.record.recordVersion;
  assertRejected(missingVersion, 'invalid-input', 'record-version-missing');

  const wrongVersion = makeBaseline();
  wrongVersion.record.recordVersion = 'record-v2';
  assertRejected(wrongVersion, 'stale-binding', 'record-version-mismatch');

  const missingGovernance = makeBaseline();
  delete missingGovernance.record.governance;
  assertRejected(missingGovernance, 'policy-denied', 'governance-denied-or-unknown');

  const deniedGovernance = makeBaseline();
  deniedGovernance.record.governance = 'deny';
  assertRejected(deniedGovernance, 'policy-denied', 'governance-denied-or-unknown');

  const stdioRecord = makeBaseline();
  stdioRecord.record.stdioRestricted = true;
  assertRejected(stdioRecord, 'policy-denied', 'stdio-restrictions-deny');

  const policyGovernance = makeBaseline();
  policyGovernance.record.governance = 'allow';
  policyGovernance.policy.governance = false;
  assertRejected(policyGovernance, 'policy-denied', 'governance-denied-or-unknown');
});

test('COMPAT-LEGACY-HOST: trusted delegation requires Host capability and registration-owner lookup', async () => {
  assertRejected(makeBaseline(), 'policy-denied', 'trusted-delegation-unavailable', { capabilities: {} });
  assertRejected(makeBaseline(), 'owner-proof-unavailable', 'registration-owner-query-unavailable', {
    capabilities: { trustedDelegation: true },
  });

  const core = createSessionGrantCore({ policy: 'delegated' });
  let captured = false;
  const result = await core.runGrant(DELEGATED_REQUEST, {
    capture: () => { captured = true; return makeBaseline(); },
    planWake: () => 'skip',
    wake: () => ({ ok: true }),
    recheck: (checked) => checked,
    commit: () => ({ ok: true, state: 'activated' }),
  });
  assert.equal(captured, false);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'validate');
  assert.equal(result.code, 'policy-denied');
  assert.equal(result.reason, 'trusted-delegation-unavailable');

  // Legacy /mcp and Web manual flows do not carry delegated provenance and stay on the manual policy.
  const manual = await createSessionGrantCore({ policy: 'manual' }).runGrant(
    { kind: 'manual' },
    {
      capture: () => ({ legacy: true }),
      planWake: () => 'skip',
      wake: () => ({ ok: true }),
      recheck: (checked) => checked,
      commit: () => ({ ok: true, state: 'already-active', response: { ok: true } }),
    },
  );
  assert.equal(manual.ok, true);
  assert.equal(manual.state, 'already-active');
});

test('manual compat: fixed assembly policy, legacy hook ordering and extra result fields', async () => {
  const core = createSessionGrantCore({ policy: 'manual' });
  const order = [];
  const skipped = await core.runGrant(
    { kind: 'manual' },
    {
      capture: () => { order.push('capture'); return { legacy: true }; },
      planWake: () => { order.push('planWake'); return 'skip'; },
      wake: () => { order.push('wake'); return { ok: true }; },
      recheck: (checked, evidence, phase) => { order.push(`recheck:${phase}`); return checked; },
      commit: () => {
        order.push('commit');
        return {
          ok: true,
          state: 'already-active',
          mutationRevision: null,
          nextInferenceBoundary: false,
          response: { ok: true, sentinel: 'legacy' },
        };
      },
    },
  );
  assert.deepEqual(order, ['capture', 'planWake', 'recheck:pre-commit', 'commit']);
  assert.deepEqual(skipped, {
    response: { ok: true, sentinel: 'legacy' },
    ok: true,
    state: 'already-active',
    mutationRevision: null,
    nextInferenceBoundary: false,
  });

  const wokeOrder = [];
  const woke = await core.runGrant(
    { kind: 'manual' },
    {
      capture: () => { wokeOrder.push('capture'); return { legacy: true }; },
      planWake: () => { wokeOrder.push('planWake'); return 'wake'; },
      wake: async (baseline, plan) => { wokeOrder.push(`wake:${plan}`); return { ok: true }; },
      recheck: (checked, evidence, phase) => { wokeOrder.push(`recheck:${phase}`); return checked; },
      commit: () => {
        wokeOrder.push('commit');
        return {
          ok: true,
          state: 'activated',
          mutationRevision: 7,
          nextInferenceBoundary: false,
          result: { ok: true, status: 200 },
        };
      },
    },
  );
  assert.deepEqual(wokeOrder, ['capture', 'planWake', 'wake:wake', 'recheck:post-wake', 'recheck:pre-commit', 'commit']);
  assert.deepEqual(woke, {
    result: { ok: true, status: 200 },
    ok: true,
    state: 'activated',
    mutationRevision: 7,
    nextInferenceBoundary: false,
  });
});

test('manual compat: policy cannot be selected by the request and failure extras survive', async () => {
  const manualCore = createSessionGrantCore({ policy: 'manual' });
  const noHooks = {
    capture() { throw new Error('must not run'); },
    planWake() { throw new Error('must not run'); },
    wake() { throw new Error('must not run'); },
    recheck() { throw new Error('must not run'); },
    commit() { throw new Error('must not run'); },
  };
  const rejected = await manualCore.runGrant({ kind: 'delegated' }, noHooks);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.stage, 'validate');
  assert.equal(rejected.code, 'policy-denied');
  assert.equal(rejected.reason, 'policy-request-kind-mismatch');

  const delegatedCore = createSessionGrantCore({ policy: 'delegated', capabilities: CAPS });
  const reverse = await delegatedCore.runGrant({ kind: 'manual' }, noHooks);
  assert.equal(reverse.ok, false);
  assert.equal(reverse.code, 'policy-denied');
  assert.equal(reverse.reason, 'policy-request-kind-mismatch');

  const failed = await manualCore.runGrant(
    { kind: 'manual' },
    {
      capture: () => ({
        ok: false,
        code: 'not-visible',
        response: { ok: false, status: 404, error: 'not found' },
      }),
      planWake: () => 'skip',
      wake: () => ({ ok: true }),
      recheck: (checked) => checked,
      commit: () => ({ ok: true, state: 'activated' }),
    },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.stage, 'capture');
  assert.equal(failed.code, 'not-visible');
  assert.equal(failed.committed, false);
  assert.equal(failed.partial, false);
  assert.deepEqual(failed.response, { ok: false, status: 404, error: 'not found' });
});

test('manual compat: hook contract failures are normalized with stages', async () => {
  const core = createSessionGrantCore({ policy: 'manual' });
  const baseHooks = {
    capture: () => ({ legacy: true }),
    planWake: () => 'skip',
    wake: () => ({ ok: true }),
    recheck: (checked) => checked,
    commit: () => ({ ok: true, state: 'activated' }),
  };
  const missing = await core.runGrant({ kind: 'manual' }, { ...baseHooks, wake: undefined });
  assert.equal(missing.stage, 'validate');
  assert.equal(missing.code, 'invalid-input');
  assert.equal(missing.reason, 'adapter-hook-missing:wake');

  const badPlan = await core.runGrant({ kind: 'manual' }, { ...baseHooks, planWake: () => 'maybe' });
  assert.equal(badPlan.stage, 'plan');
  assert.equal(badPlan.code, 'invalid-input');
  assert.equal(badPlan.reason, 'wake-plan-invalid');

  const wakeFailed = await core.runGrant(
    { kind: 'manual' },
    { ...baseHooks, planWake: () => 'wake', wake: () => ({ ok: false, code: 'wake-failed', failed: 'boom' }) },
  );
  assert.equal(wakeFailed.stage, 'wake');
  assert.equal(wakeFailed.code, 'wake-failed');
  assert.equal(wakeFailed.failed, 'boom');

  const commitThrew = await core.runGrant(
    { kind: 'manual' },
    { ...baseHooks, commit: () => { throw new Error('boom'); } },
  );
  assert.equal(commitThrew.stage, 'commit');
  assert.equal(commitThrew.code, 'sync-unverified');
  assert.equal(commitThrew.reason, 'hook-threw');
});

test('Non-blocking #5: manual path chains synchronously when hooks return plain values', () => {
  const core = createSessionGrantCore({ policy: 'manual' });
  const order = [];
  const result = core.runGrant(
    { kind: 'manual' },
    {
      capture: () => { order.push('capture'); return { legacy: true, liveAgent: 'agent-1' }; },
      planWake: () => { order.push('planWake'); return 'skip'; },
      wake: () => { order.push('wake'); return { ok: true }; },
      recheck: (checked, evidence, phase) => { order.push(`recheck:${phase}`); return checked; },
      commit: () => {
        order.push('commit');
        return { ok: true, state: 'already-active', mutationRevision: null, nextInferenceBoundary: false };
      },
    },
  );
  assert.equal(typeof result?.then, 'undefined');
  assert.deepEqual(order, ['capture', 'planWake', 'recheck:pre-commit', 'commit']);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'already-active');
});

test('Non-blocking #5 / RACE-INSTANCE manual: Agent replaced on a non-wake path is caught by pre-commit recheck', async () => {
  const core = createSessionGrantCore({ policy: 'manual' });
  const order = [];
  let liveAgent = 'agent-1';
  const result = await core.runGrant(
    { kind: 'manual' },
    {
      capture: () => { order.push('capture'); return { agent: 'agent-1' }; },
      planWake: () => {
        order.push('planWake');
        liveAgent = 'agent-2';
        return 'skip';
      },
      wake: () => { order.push('wake'); return { ok: true }; },
      recheck: (checked, evidence, phase) => {
        order.push(`recheck:${phase}`);
        if (checked.agent !== liveAgent) {
          return { ok: false, code: 'stale-binding', reason: 'agent-replaced' };
        }
        return checked;
      },
      commit: () => { order.push('commit'); return { ok: true, state: 'activated' }; },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'recheck');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'agent-replaced');
  assert.deepEqual(order, ['capture', 'planWake', 'recheck:pre-commit']);
});

test('Non-blocking #5 / RACE-INSTANCE manual: Agent replaced during a promotion wake is caught by post-wake recheck', async () => {
  const core = createSessionGrantCore({ policy: 'manual' });
  const order = [];
  let liveAgent = 'agent-1';
  const result = await core.runGrant(
    { kind: 'manual' },
    {
      capture: () => { order.push('capture'); return { agent: 'agent-1' }; },
      planWake: () => { order.push('planWake'); return 'wake'; },
      wake: async () => {
        order.push('wake:wake');
        liveAgent = 'agent-2';
        return { ok: true, evidence: { kind: 'promote' } };
      },
      recheck: (checked, evidence, phase) => {
        order.push(`recheck:${phase}`);
        if (phase === 'post-wake' && checked.agent !== liveAgent) {
          return { ok: false, code: 'stale-binding', reason: 'agent-replaced' };
        }
        return checked;
      },
      commit: () => { order.push('commit'); return { ok: true, state: 'activated' }; },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'recheck');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'agent-replaced');
  assert.deepEqual(order, ['capture', 'planWake', 'wake:wake', 'recheck:post-wake']);
});

test('Non-blocking #5 / RACE-INSTANCE manual: Agent replaced after post-wake recheck is caught by pre-commit recheck', async () => {
  const core = createSessionGrantCore({ policy: 'manual' });
  const order = [];
  let liveAgent = 'agent-1';
  const result = await core.runGrant(
    { kind: 'manual' },
    {
      capture: () => { order.push('capture'); return { agent: 'agent-1' }; },
      planWake: () => { order.push('planWake'); return 'wake'; },
      wake: async () => { order.push('wake:wake'); return { ok: true, evidence: { kind: 'promote' } }; },
      recheck: (checked, evidence, phase) => {
        order.push(`recheck:${phase}`);
        if (phase === 'post-wake') {
          liveAgent = 'agent-2';
          return checked;
        }
        if (checked.agent !== liveAgent) {
          return { ok: false, code: 'stale-binding', reason: 'agent-replaced' };
        }
        return checked;
      },
      commit: () => { order.push('commit'); return { ok: true, state: 'activated' }; },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'recheck');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'agent-replaced');
  assert.deepEqual(order, ['capture', 'planWake', 'wake:wake', 'recheck:post-wake', 'recheck:pre-commit']);
});

test('NEG-SAME-CWD: shared cwd or parent session is not workspace membership or authority', () => {
  const sameCwdMembership = makeBaseline();
  sameCwdMembership.membership = { workspaceId: 'project-a', member: false, sameCwd: true };
  assertRejected(sameCwdMembership, 'scope-invalid', 'workspace-membership-unverified');

  const parentSessionSource = makeBaseline();
  parentSessionSource.caller.identitySource = 'parentSession';
  assertRejected(parentSessionSource, 'authority-invalid', 'parent-session-or-cwd-not-authority');

  const cwdSource = makeBaseline();
  cwdSource.caller.identitySource = 'same-cwd';
  assertRejected(cwdSource, 'authority-invalid', 'parent-session-or-cwd-not-authority');
});

test('NEG-CROSS-PROJECT: membership workspace must equal the granted workspace', () => {
  const baseline = makeBaseline();
  baseline.membership = { workspaceId: 'project-b', member: true };
  assertRejected(baseline, 'scope-invalid', 'cross-project');
});

test('NEG-FORGED-GRANT: untrusted provenance, issuer, authority and identity are rejected', () => {
  const notAuthoritative = makeBaseline();
  notAuthoritative.grantAuthoritative = false;
  assertRejected(notAuthoritative, 'authority-invalid', 'grant-not-authoritative');

  const forgedIssuer = makeBaseline();
  forgedIssuer.grant.issuer = 'child-agent-1';
  assertRejected(forgedIssuer, 'authority-invalid', 'issuer-not-host-user-ui');

  const untrustedProvenance = makeBaseline();
  untrustedProvenance.provenance.trusted = false;
  assertRejected(untrustedProvenance, 'authority-invalid', 'untrusted-source');

  const wrongSource = makeBaseline();
  wrongSource.provenance.source = 'prompt';
  assertRejected(wrongSource, 'authority-invalid', 'untrusted-source');

  const missingProvenance = makeBaseline();
  missingProvenance.provenance = null;
  assertRejected(missingProvenance, 'authority-invalid', 'trusted-source-missing');

  const untrustedRole = makeBaseline();
  untrustedRole.caller.role = 'tool';
  assertRejected(untrustedRole, 'authority-invalid', 'caller-role-untrusted');

  const untrustedRequestSource = makeBaseline();
  assertRejected(untrustedRequestSource, 'authority-invalid', 'untrusted-source', {
    request: { kind: 'delegated', source: 'tool-result' },
  });

  const revoked = makeBaseline();
  revoked.snapshot.revoked = true;
  assertRejected(revoked, 'authority-invalid', 'grant-revoked-or-unknown');

  const deadTask = makeBaseline();
  deadTask.snapshot.taskLive = false;
  assertRejected(deadTask, 'authority-invalid', 'task-not-live');

  const missingParentInstance = makeBaseline();
  delete missingParentInstance.grant.parentAgentInstanceId;
  delete missingParentInstance.snapshot.parentAgentInstanceId;
  assertRejected(missingParentInstance, 'invalid-input', 'grant-field-invalid:parentAgentInstanceId');

  const missingChildInstance = makeBaseline();
  delete missingChildInstance.grant.childAgentInstanceId;
  delete missingChildInstance.snapshot.childAgentInstanceId;
  assertRejected(missingChildInstance, 'invalid-input', 'grant-field-invalid:childAgentInstanceId');
});

test('NEG-PROMPT-GRANT: prompt-derived requests or provenance never authorize delegation', () => {
  assertRejected(makeBaseline(), 'authority-invalid', 'prompt-grant', {
    request: { kind: 'delegated', prompt: true },
  });
  assertRejected(makeBaseline(), 'authority-invalid', 'prompt-grant', {
    request: { kind: 'delegated', via: 'prompt' },
  });
  const provenancePrompt = makeBaseline();
  provenancePrompt.provenance.prompt = true;
  assertRejected(provenancePrompt, 'authority-invalid', 'prompt-grant');
  const baselinePrompt = makeBaseline();
  baselinePrompt.prompt = true;
  assertRejected(baselinePrompt, 'authority-invalid', 'prompt-grant');
});

test('NEG-TOOL-RESULT-GRANT: tool-result-derived requests or provenance are rejected', () => {
  assertRejected(makeBaseline(), 'authority-invalid', 'tool-result-grant', {
    request: { kind: 'delegated', toolResult: true },
  });
  assertRejected(makeBaseline(), 'authority-invalid', 'tool-result-grant', {
    request: { kind: 'delegated', via: 'tool-result' },
  });
  const provenanceToolResult = makeBaseline();
  provenanceToolResult.provenance.toolResult = true;
  assertRejected(provenanceToolResult, 'authority-invalid', 'tool-result-grant');
});

test('NEG-MODEL-CHILD-ID: model-supplied recipient or grant fields are rejected even when values match', () => {
  assertRejected(makeBaseline(), 'authority-invalid', 'model-supplied-recipient', {
    request: { kind: 'delegated', childAgentInstanceId: 'child-agent-1' },
  });
  assertRejected(makeBaseline(), 'authority-invalid', 'model-supplied-recipient', {
    request: { kind: 'delegated', childSessionId: 'child-1' },
  });
  assertRejected(makeBaseline(), 'authority-invalid', 'model-supplied-grant', {
    request: { kind: 'delegated', grant: { grantId: 'grant-1' } },
  });
  const modelSelected = makeBaseline();
  modelSelected.caller.modelSelected = true;
  assertRejected(modelSelected, 'authority-invalid', 'model-supplied-recipient');
});

test('NEG-SUBDELEGATE: child callers, subdelegation and replay are always refused', () => {
  const canSubdelegate = makeBaseline();
  canSubdelegate.grant.delegatable = true;
  assertRejected(canSubdelegate, 'policy-denied', 'subdelegation-forbidden');

  const missingDelegatable = makeBaseline();
  delete missingDelegatable.grant.delegatable;
  assertRejected(missingDelegatable, 'policy-denied', 'subdelegation-forbidden');

  const replayable = makeBaseline();
  replayable.grant.replayable = true;
  assertRejected(replayable, 'policy-denied', 'replay-forbidden');

  const missingReplayable = makeBaseline();
  delete missingReplayable.grant.replayable;
  assertRejected(missingReplayable, 'policy-denied', 'replay-forbidden');

  const childCaller = makeBaseline();
  childCaller.caller.role = 'child';
  assertRejected(childCaller, 'policy-denied', 'subdelegation-forbidden');

  const exhausted = makeBaseline();
  exhausted.snapshot.uses = 1;
  assertRejected(exhausted, 'policy-denied', 'max-uses-exhausted');

  const wrongChildInstance = makeBaseline();
  wrongChildInstance.snapshot.childAgentInstanceId = 'child-agent-2';
  assertRejected(wrongChildInstance, 'stale-binding', 'snapshot-mismatch:childAgentInstanceId');

  const wrongParentInstance = makeBaseline();
  wrongParentInstance.snapshot.parentAgentInstanceId = 'parent-agent-2';
  assertRejected(wrongParentInstance, 'stale-binding', 'snapshot-mismatch:parentAgentInstanceId');
});

test('NEG-EXPIRED: validity window is half-open and clock comes from the Host', async () => {
  assert.deepEqual(verdict(makeBaseline(), { now: 199 }), { ok: true });
  assertRejected(makeBaseline(), 'authority-invalid', 'expired', { now: 200 });
  assertRejected(makeBaseline(), 'authority-invalid', 'expired', { now: 201 });
  assertRejected(makeBaseline(), 'authority-invalid', 'not-yet-valid', { now: 99 });
  const noClock = makeBaseline();
  delete noClock.now;
  assertRejected(noClock, 'authority-invalid', 'host-clock-unavailable', { now: undefined });

  const emptyWindow = makeBaseline();
  emptyWindow.grant.issuedAt = 100;
  emptyWindow.grant.expiresAt = 100;
  assertRejected(emptyWindow, 'authority-invalid', 'invalid-validity-window');

  const h = delegatedHarness({ now: 200 });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'validate');
  assert.equal(result.code, 'authority-invalid');
  assert.equal(result.reason, 'expired');
  assert.deepEqual(h.calls, ['capture']);
});

test('NEG-GOVERNANCE: unknown or denied governance never activates', () => {
  const denied = makeBaseline();
  denied.policy.governance = false;
  assertRejected(denied, 'policy-denied', 'governance-denied-or-unknown');

  const allowedObject = makeBaseline();
  allowedObject.policy.governance = { allowed: true };
  assert.deepEqual(verdict(allowedObject), { ok: true });

  const objectDenied = makeBaseline();
  objectDenied.policy.governance = { allowed: true, denied: true };
  assertRejected(objectDenied, 'policy-denied', 'governance-denied-or-unknown');

  const objectUnknown = makeBaseline();
  objectUnknown.policy.governance = { allowed: 'yes' };
  assertRejected(objectUnknown, 'policy-denied', 'governance-denied-or-unknown');

  const missing = makeBaseline();
  delete missing.policy.governance;
  assertRejected(missing, 'policy-denied', 'governance-denied-or-unknown');

  const noPolicy = makeBaseline();
  delete noPolicy.policy;
  assertRejected(noPolicy, 'policy-denied', 'governance-denied-or-unknown');
});

test('NEG-ALLOWLIST: any sessionAllowlist property or non-session mode is incompatible', () => {
  const undefinedAllowlist = makeBaseline();
  undefinedAllowlist.record.sessionAllowlist = undefined;
  assertRejected(undefinedAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const childInAllowlist = makeBaseline();
  childInAllowlist.record.sessionAllowlist = ['child-1'];
  assertRejected(childInAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const orphanAllowlist = makeBaseline();
  orphanAllowlist.record.sessionAllowlist = ['someone-else'];
  assertRejected(orphanAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const malformedAllowlist = makeBaseline();
  malformedAllowlist.record.sessionAllowlist = 'child-1';
  assertRejected(malformedAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const nullAllowlist = makeBaseline();
  nullAllowlist.record.sessionAllowlist = null;
  assertRejected(nullAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const inheritedAllowlist = makeBaseline();
  const recordWithInherited = Object.create({ sessionAllowlist: ['child-1'] });
  Object.assign(recordWithInherited, {
    key: 'conn-1',
    enabled: true,
    injectionMode: 'session',
    recordVersion: 'record-v1',
    governance: 'allow',
  });
  inheritedAllowlist.record = recordWithInherited;
  assertRejected(inheritedAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const allowlistMode = makeBaseline();
  allowlistMode.record = {
    ...allowlistMode.record,
    injectionMode: 'session-allowlist',
    sessionAllowlist: ['child-1'],
  };
  assertRejected(allowlistMode, 'mode-incompatible', 'session-mode-required');

  const allowlistModeWithoutList = makeBaseline();
  allowlistModeWithoutList.record = { ...allowlistModeWithoutList.record, injectionMode: 'session-allowlist' };
  assertRejected(allowlistModeWithoutList, 'mode-incompatible', 'session-mode-required');

  const alwaysMode = makeBaseline();
  alwaysMode.record = { ...alwaysMode.record, injectionMode: 'always' };
  assertRejected(alwaysMode, 'mode-incompatible', 'session-mode-required');

  const disabled = makeBaseline();
  disabled.record.enabled = false;
  assertRejected(disabled, 'not-visible', 'record-disabled-or-unknown');

  const wrongRecord = makeBaseline();
  wrongRecord.record.key = 'conn-2';
  assertRejected(wrongRecord, 'scope-invalid', 'record-connection-mismatch');
});

test('NEG-STDIO: stdio restrictions refuse strict delegation unless explicitly allowed', () => {
  const denied = makeBaseline();
  denied.policy.stdioAllowed = false;
  assertRejected(denied, 'policy-denied', 'stdio-restrictions-deny');

  const unknown = makeBaseline();
  delete unknown.policy.stdioAllowed;
  assertRejected(unknown, 'policy-denied', 'stdio-restrictions-deny');

  const restricted = makeBaseline();
  restricted.policy = { governance: true, readOnly: true, stdioRestrictions: true };
  assertRejected(restricted, 'policy-denied', 'stdio-restrictions-deny');

  const allowed = makeBaseline();
  allowed.policy = { governance: true, readOnly: true, stdioRestrictions: false };
  assert.deepEqual(verdict(allowed), { ok: true });
});

test('NEG-NOT-READ-ONLY: only explicitly read-only grants are delegated', () => {
  const writable = makeBaseline();
  writable.policy.readOnly = false;
  assertRejected(writable, 'scope-invalid', 'not-read-only');

  const unknown = makeBaseline();
  delete unknown.policy.readOnly;
  assertRejected(unknown, 'scope-invalid', 'not-read-only');

  const baselineReadOnly = makeBaseline();
  delete baselineReadOnly.policy.readOnly;
  baselineReadOnly.readOnly = false;
  assertRejected(baselineReadOnly, 'scope-invalid', 'not-read-only');
});

test('strict validator requires exact names and observed tools', () => {
  const trailingSpace = makeBaseline();
  trailingSpace.grant.publicNames = ['tool-a '];
  assertRejected(trailingSpace, 'scope-invalid', 'public-name-not-exact');

  const unobserved = makeBaseline();
  unobserved.observedPublicNames = ['tool-b'];
  assertRejected(unobserved, 'scope-invalid', 'public-name-not-observed');

  const leadingSpace = makeBaseline();
  leadingSpace.grant.grantId = ' grant-1';
  assertRejected(leadingSpace, 'invalid-input', 'grant-field-invalid:grantId');
});

test('strict delegated happy path runs the documented stages and returns normalized fields', async () => {
  const h = delegatedHarness();
  const result = await h.run();
  assert.deepEqual(result, {
    ok: true,
    state: DELEGATION_STATES.ACTIVATED,
    mutationRevision: 1,
    generation: WARM_GENERATION,
    nextInferenceBoundary: true,
  });
  assert.deepEqual(h.calls, [
    'capture',
    'planWake',
    'wake:wake',
    'recheck:post-wake',
    'recheck:pre-commit',
    'commit',
  ]);
  assert.equal(h.state.casVerdicts.length, 1);
  assert.deepEqual(h.state.casVerdicts[0], { ok: true });
  assert.deepEqual(h.state.activated, {
    connectionKey: 'conn-1',
    publicNames: ['tool-a'],
    revision: 1,
  });
});

test('strict delegated plan skip skips wake and post-wake recheck', async () => {
  const h = delegatedHarness({ plan: 'skip' });
  const result = await h.run();
  assert.equal(result.ok, true);
  assert.equal(result.state, DELEGATION_STATES.ACTIVATED);
  assert.deepEqual(h.calls, ['capture', 'planWake', 'recheck:pre-commit', 'commit']);
});

test('B1: cold-pending (null) grant binds once to the verified integer generation', async () => {
  const h = delegatedHarness({ cold: true });
  const result = await h.run();
  assert.deepEqual(result, {
    ok: true,
    state: DELEGATION_STATES.ACTIVATED,
    mutationRevision: 1,
    generation: COLD_GENERATION,
    nextInferenceBoundary: true,
  });
  assert.deepEqual(h.calls, [
    'capture',
    'planWake',
    'wake:wake',
    'recheck:post-wake',
    'recheck:pre-commit',
    'commit',
  ]);
  assert.equal(h.state.casVerdicts.length, 1);
  assert.deepEqual(h.state.casVerdicts[0], { ok: true });
  assert.equal(h.state.activated.connectionKey, 'conn-1');
  assert.deepEqual(h.state.activated.publicNames, ['tool-a']);
});

test('B1: cold-pending grant cannot commit without a wake-provided binding', async () => {
  const h = delegatedHarness({ cold: true, plan: 'skip' });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'recheck');
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.reason, 'cold-generation-unbound');
  assert.equal(result.committed, false);
  assert.equal(h.state.activated, null);
  assert.deepEqual(h.calls, ['capture', 'planWake']);
});

test('B1: cold-pending wake requires delegated readiness proof with cold provenance', async () => {
  const missingProof = delegatedHarness({
    cold: true,
    wakeResult: { ok: true, evidence: { kind: 'wake' } },
  });
  const missingResult = await missingProof.run();
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.stage, 'wake');
  assert.equal(missingResult.code, 'owner-proof-unavailable');
  assert.equal(missingResult.reason, 'readiness-proof-missing');
  assert.deepEqual(missingProof.calls, ['capture', 'planWake', 'wake:wake']);

  const unprovenReadiness = makeColdReadiness();
  delete unprovenReadiness.proofByName['tool-a'].provenanceVerified;
  const missingProvenance = delegatedHarness({ cold: true, readiness: unprovenReadiness });
  const provenanceResult = await missingProvenance.run();
  assert.equal(provenanceResult.ok, false);
  assert.equal(provenanceResult.stage, 'wake');
  assert.equal(provenanceResult.code, 'owner-proof-unavailable');
  assert.equal(provenanceResult.reason, 'provenance-not-verified');
  assert.deepEqual(missingProvenance.calls, ['capture', 'planWake', 'wake:wake']);

  const wrongMode = makeColdReadiness({ grantMode: DELEGATION_GRANT_MODES.WARM });
  const modeHarness = delegatedHarness({ cold: true, readiness: wrongMode });
  const modeResult = await modeHarness.run();
  assert.equal(modeResult.ok, false);
  assert.equal(modeResult.stage, 'wake');
  assert.equal(modeResult.code, 'owner-proof-unavailable');
  assert.equal(modeResult.reason, 'readiness-grant-mode-mismatch');
});

test('B1: cold-pending binding rejects an illegal second or conflicting rebind', async () => {
  const conflict = delegatedHarness({
    cold: true,
    onWake: (state) => {
      state.current.snapshot.generation = COLD_GENERATION + 1;
    },
  });
  const conflictResult = await conflict.run();
  assert.equal(conflictResult.ok, false);
  assert.equal(conflictResult.stage, 'commit');
  assert.equal(conflictResult.code, 'stale-binding');
  assert.equal(conflictResult.reason, 'verified-generation-mismatch');
  assert.equal(conflict.state.activated, null);
  assert.equal(conflict.state.casVerdicts.length, 1);
  assert.equal(conflict.state.casVerdicts[0].ok, false);

  const grantRebind = delegatedHarness({
    cold: true,
    onWake: (state) => {
      state.current.grant.generation = COLD_GENERATION + 1;
      state.current.grant.grantMode = DELEGATION_GRANT_MODES.WARM;
    },
  });
  const grantRebindResult = await grantRebind.run();
  assert.equal(grantRebindResult.ok, false);
  assert.equal(grantRebindResult.stage, 'commit');
  assert.equal(grantRebindResult.code, 'stale-binding');
  assert.equal(grantRebindResult.reason, 'verified-generation-mismatch');
  assert.equal(grantRebind.state.activated, null);
});

test('B1: an already warm grant can never be rebound to another generation', async () => {
  const bound = makeBaseline();
  bound.grant.generation = COLD_GENERATION;
  bound.snapshot.generation = COLD_GENERATION;
  bound.snapshot.registrationIdentity = 'reg-cold';
  bound.proofByName = { 'tool-a': makeProof('tool-a', { generation: COLD_GENERATION, registrationIdentity: 'reg-cold' }) };
  const h = delegatedHarness({
    baseline: bound,
    readiness: makeWarmReadiness(bound),
    onWake: (state) => {
      state.current.grant.generation = COLD_GENERATION + 1;
      state.current.snapshot.generation = COLD_GENERATION + 1;
    },
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'baseline-changed:grant.generation');
  assert.equal(h.state.activated, null);
  assert.equal(h.state.casVerdicts.length, 1);
  assert.equal(h.state.casVerdicts[0].ok, false);
});

test('warm wake readiness must bind to the grant generation and proofs', async () => {
  const wrongExpected = makeWarmReadiness(makeBaseline(), {
    expectedWakeGeneration: WARM_GENERATION + 1,
    verifiedGeneration: WARM_GENERATION + 1,
  });
  const h = delegatedHarness({ readiness: wrongExpected });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'wake');
  assert.equal(result.code, 'owner-proof-unavailable');
  assert.equal(result.reason, 'expected-wake-generation-mismatch');
  assert.deepEqual(h.calls, ['capture', 'planWake', 'wake:wake']);
});

test('RACE-WORKSPACE: workspace changing during wake is rejected without retry', async () => {
  const h = delegatedHarness({
    onWake: (state) => { state.current.snapshot.workspaceId = 'project-b'; },
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'baseline-changed:snapshot.workspaceId');
  assert.equal(result.committed, false);
  assert.equal(h.state.activated, null);
  assert.equal(h.state.casVerdicts.length, 1);
  assert.deepEqual(h.calls, [
    'capture',
    'planWake',
    'wake:wake',
    'recheck:post-wake',
    'recheck:pre-commit',
    'commit',
  ]);
});

test('RACE-INSTANCE: child instance changing during wake is rejected without retry', async () => {
  const h = delegatedHarness({
    onWake: (state) => { state.current.snapshot.childAgentInstanceId = 'child-agent-2'; },
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'baseline-changed:snapshot.childAgentInstanceId');
  assert.equal(h.state.activated, null);
  assert.deepEqual(h.calls, [
    'capture',
    'planWake',
    'wake:wake',
    'recheck:post-wake',
    'recheck:pre-commit',
    'commit',
  ]);
});

test('RACE-INSTANCE: parent instance replaced under the same parent session ID is rejected', async () => {
  const h = delegatedHarness({
    onWake: (state) => { state.current.snapshot.parentAgentInstanceId = 'parent-agent-2'; },
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
  assert.equal(result.code, 'stale-binding');
  assert.equal(result.reason, 'baseline-changed:snapshot.parentAgentInstanceId');
  assert.equal(h.state.activated, null);
  assert.equal(h.state.casVerdicts.length, 1);
  assert.equal(h.state.casVerdicts[0].ok, false);
});

test('RACE-RECORD-CHANGE: record version or allowlist changing during wake is rejected', async () => {
  const versionRace = delegatedHarness({
    onWake: (state) => { state.current.snapshot.recordVersion = 'record-v2'; },
  });
  const versionResult = await versionRace.run();
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.stage, 'commit');
  assert.equal(versionResult.code, 'stale-binding');
  assert.equal(versionResult.reason, 'baseline-changed:snapshot.recordVersion');
  assert.equal(versionRace.state.activated, null);
  assert.equal(versionRace.state.casVerdicts.length, 1);

  const allowlistRace = delegatedHarness({
    onWake: (state) => { state.current.record.sessionAllowlist = ['child-1']; },
  });
  const allowlistResult = await allowlistRace.run();
  assert.equal(allowlistResult.ok, false);
  assert.equal(allowlistResult.stage, 'commit');
  assert.equal(allowlistResult.code, 'stale-binding');
  assert.equal(allowlistResult.reason, 'baseline-changed:record.sessionAllowlist');
  assert.equal(allowlistRace.state.activated, null);
});

test('CAS revision conflict is reported as revision-conflict and never retried', async () => {
  const h = delegatedHarness({
    onWake: (state) => { state.current.snapshot.expectedRevision = 1; },
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
  assert.equal(result.code, 'revision-conflict');
  assert.equal(result.reason, 'revision-changed:snapshot.expectedRevision');
  assert.equal(result.committed, false);
  assert.equal(h.state.activated, null);
  assert.equal(h.state.casVerdicts.length, 1);
  assert.deepEqual(h.calls.filter((call) => call === 'wake:wake'), ['wake:wake']);
  assert.deepEqual(h.calls.filter((call) => call === 'commit'), ['commit']);
});

test('delegated commit must synchronously call recheckUnderCas; failure is not hidden', async () => {
  const noCas = delegatedHarness({
    commit: async () => ({
      ok: true,
      state: DELEGATION_STATES.ACTIVATED,
      mutationRevision: 1,
      generation: WARM_GENERATION,
      nextInferenceBoundary: true,
    }),
  });
  const noCasResult = await noCas.run();
  assert.equal(noCasResult.ok, false);
  assert.equal(noCasResult.stage, 'commit');
  assert.equal(noCasResult.code, 'sync-unverified');
  assert.equal(noCasResult.reason, 'cas-recheck-not-performed');
  assert.equal(noCasResult.committed, false);
  assert.equal(noCasResult.partial, true);

  const deferredCas = delegatedHarness({
    commit: async (checked, recheckUnderCas, state) => {
      await Promise.resolve();
      const cas = recheckUnderCas(state.current);
      assert.equal(cas.ok, true);
      return {
        ok: true,
        state: DELEGATION_STATES.ACTIVATED,
        mutationRevision: 1,
        generation: WARM_GENERATION,
        nextInferenceBoundary: true,
      };
    },
  });
  const deferredResult = await deferredCas.run();
  assert.equal(deferredResult.ok, false);
  assert.equal(deferredResult.stage, 'commit');
  assert.equal(deferredResult.code, 'sync-unverified');
  assert.equal(deferredResult.reason, 'cas-recheck-not-synchronous');
  assert.equal(deferredResult.committed, false);
  assert.equal(deferredResult.partial, true);

  const repeatedCas = delegatedHarness({
    commit: (checked, recheckUnderCas, state) => {
      const first = recheckUnderCas(state.current);
      const second = recheckUnderCas(state.current);
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      return {
        ok: true,
        state: DELEGATION_STATES.ACTIVATED,
        mutationRevision: 1,
        generation: WARM_GENERATION,
        nextInferenceBoundary: true,
      };
    },
  });
  const repeatedResult = await repeatedCas.run();
  assert.equal(repeatedResult.ok, false);
  assert.equal(repeatedResult.stage, 'commit');
  assert.equal(repeatedResult.code, 'sync-unverified');
  assert.equal(repeatedResult.reason, 'cas-recheck-repeated');
  assert.equal(repeatedResult.committed, false);
  assert.equal(repeatedResult.partial, true);

  const ignoresCas = delegatedHarness({
    onWake: (state) => { state.current.snapshot.childAgentInstanceId = 'child-agent-2'; },
    commit: (checked, recheckUnderCas, state) => {
      const cas = recheckUnderCas(state.current);
      assert.equal(cas.ok, false);
      return {
        ok: true,
        state: DELEGATION_STATES.ACTIVATED,
        mutationRevision: 1,
        generation: WARM_GENERATION,
        nextInferenceBoundary: true,
        committed: true,
      };
    },
  });
  const ignoredResult = await ignoresCas.run();
  assert.equal(ignoredResult.ok, false);
  assert.equal(ignoredResult.stage, 'commit');
  assert.equal(ignoredResult.code, 'stale-binding');
  assert.equal(ignoredResult.reason, 'baseline-changed:snapshot.childAgentInstanceId');
  assert.equal(ignoredResult.committed, true);
  assert.equal(ignoredResult.partial, true);
});

test('Cross-cutting: delegated commit results are validated (state, mutationRevision, generation, boundary)', async () => {
  const valid = {
    ok: true,
    state: DELEGATION_STATES.ACTIVATED,
    mutationRevision: 1,
    generation: WARM_GENERATION,
    nextInferenceBoundary: true,
  };

  const invalidState = await commitResultHarness({ ...valid, state: 'active' }).run();
  assert.equal(invalidState.ok, false);
  assert.equal(invalidState.stage, 'commit');
  assert.equal(invalidState.code, 'invalid-input');
  assert.equal(invalidState.reason, 'commit-state-invalid');
  assert.equal(invalidState.partial, true);

  const missingRevision = await commitResultHarness({ ...valid, mutationRevision: null }).run();
  assert.equal(missingRevision.ok, false);
  assert.equal(missingRevision.stage, 'commit');
  assert.equal(missingRevision.code, 'invalid-input');
  assert.equal(missingRevision.reason, 'commit-mutation-revision-invalid');
  assert.equal(missingRevision.partial, true);

  const negativeRevision = await commitResultHarness({ ...valid, mutationRevision: -1 }).run();
  assert.equal(negativeRevision.reason, 'commit-mutation-revision-invalid');

  const missingGeneration = await commitResultHarness({ ...valid, generation: undefined }).run();
  assert.equal(missingGeneration.ok, false);
  assert.equal(missingGeneration.stage, 'commit');
  assert.equal(missingGeneration.code, 'invalid-input');
  assert.equal(missingGeneration.reason, 'commit-generation-invalid');
  assert.equal(missingGeneration.partial, true);

  const mismatchedGeneration = await commitResultHarness({ ...valid, generation: WARM_GENERATION + 1 }).run();
  assert.equal(mismatchedGeneration.ok, false);
  assert.equal(mismatchedGeneration.stage, 'commit');
  assert.equal(mismatchedGeneration.code, 'stale-binding');
  assert.equal(mismatchedGeneration.reason, 'commit-generation-mismatch');
  assert.equal(mismatchedGeneration.partial, true);

  const falseBoundary = await commitResultHarness({ ...valid, nextInferenceBoundary: false }).run();
  assert.equal(falseBoundary.ok, false);
  assert.equal(falseBoundary.stage, 'commit');
  assert.equal(falseBoundary.code, 'invalid-input');
  assert.equal(falseBoundary.reason, 'commit-next-inference-boundary-invalid');
  assert.equal(falseBoundary.partial, true);

  const missingBoundary = await commitResultHarness({ ...valid, nextInferenceBoundary: undefined }).run();
  assert.equal(missingBoundary.reason, 'commit-next-inference-boundary-invalid');
});
