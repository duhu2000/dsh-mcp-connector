import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createSessionGrantCore,
  validateStrictDelegationBaseline,
} from '../lib/session-grant-core.js';

const NOW = 150;
const CAPS = {
  trustedDelegation: true,
  getRegistrationOwner: () => ({ principalId: 'owner-1' }),
};
const DELEGATED_REQUEST = { kind: 'delegated' };

function clone(value) {
  return JSON.parse(JSON.stringify(value));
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
      childAgentInstanceId: 'child-agent-1',
      connectionKey: 'conn-1',
      publicNames: ['tool-a'],
      issuedAt: 100,
      expiresAt: 200,
      recordVersion: 'record-v1',
      expectedRevision: 0,
      generation: 'gen-1',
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
      childAgentInstanceId: 'child-agent-1',
      connectionKey: 'conn-1',
      registrationIdentity: 'reg-1',
      recordVersion: 'record-v1',
      expectedRevision: 0,
      generation: 'gen-1',
      hostEpoch: 'host-epoch-1',
      revoked: false,
      taskLive: true,
      uses: 0,
    },
    membership: { workspaceId: 'project-a', member: true },
    record: { key: 'conn-1', enabled: true, injectionMode: 'session' },
    ownerProof: {
      verified: true,
      proofMode: 'verified-owner',
      connectionKey: 'conn-1',
      generation: 'gen-1',
      registrationIdentity: 'reg-1',
    },
    policy: { governance: true, readOnly: true, stdioAllowed: true },
    observedPublicNames: ['tool-a'],
    now: NOW,
  };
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
  const state = {
    current: clone(options.baseline ?? makeBaseline()),
    activated: null,
    casVerdicts: [],
  };
  const adapter = {
    capture: async () => {
      calls.push('capture');
      // Capture a snapshot: the wake hook mutates the live Host state separately.
      return clone(state.current);
    },
    planWake: async () => {
      calls.push('planWake');
      return options.plan ?? 'wake';
    },
    wake: async (baseline, plan) => {
      calls.push(`wake:${plan}`);
      if (options.onWake) options.onWake(state, baseline);
      return options.wakeResult ?? { ok: true, evidence: { kind: 'wake' } };
    },
    recheck: async (checked, evidence, phase) => {
      calls.push(`recheck:${phase}`);
      if (options.onRecheck) return options.onRecheck(checked, evidence, phase, state);
      return checked;
    },
    commit: async (checked, recheckUnderCas) => {
      calls.push('commit');
      if (options.commit) return options.commit(checked, recheckUnderCas, state);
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
        state: 'activated',
        mutationRevision: state.current.snapshot.expectedRevision + 1,
        nextInferenceBoundary: true,
      };
    },
  };
  return {
    core,
    adapter,
    calls,
    state,
    run: (request = DELEGATED_REQUEST) => core.runGrant(request, adapter),
  };
}

test('strict validator accepts a fully attributed baseline verbatim', () => {
  assert.deepEqual(verdict(makeBaseline()), { ok: true });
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

  const wrongInstance = makeBaseline();
  wrongInstance.snapshot.childAgentInstanceId = 'child-agent-2';
  assertRejected(wrongInstance, 'stale-binding', 'snapshot-mismatch:childAgentInstanceId');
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
  Object.assign(recordWithInherited, { key: 'conn-1', enabled: true, injectionMode: 'session' });
  inheritedAllowlist.record = recordWithInherited;
  assertRejected(inheritedAllowlist, 'mode-incompatible', 'session-allowlist-present');

  const allowlistMode = makeBaseline();
  allowlistMode.record = { key: 'conn-1', enabled: true, injectionMode: 'session-allowlist', sessionAllowlist: ['child-1'] };
  assertRejected(allowlistMode, 'mode-incompatible', 'session-allowlist-present');

  const allowlistModeWithoutList = makeBaseline();
  allowlistModeWithoutList.record = { key: 'conn-1', enabled: true, injectionMode: 'session-allowlist' };
  assertRejected(allowlistModeWithoutList, 'mode-incompatible', 'session-mode-required');

  const alwaysMode = makeBaseline();
  alwaysMode.record = { key: 'conn-1', enabled: true, injectionMode: 'always' };
  assertRejected(alwaysMode, 'mode-incompatible', 'session-mode-required');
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

test('strict validator requires exact names, live record binding and verified owner proof', () => {
  const trailingSpace = makeBaseline();
  trailingSpace.grant.publicNames = ['tool-a '];
  assertRejected(trailingSpace, 'scope-invalid', 'public-name-not-exact');

  const unobserved = makeBaseline();
  unobserved.observedPublicNames = ['tool-b'];
  assertRejected(unobserved, 'scope-invalid', 'public-name-not-observed');

  const leadingSpace = makeBaseline();
  leadingSpace.grant.grantId = ' grant-1';
  assertRejected(leadingSpace, 'invalid-input', 'grant-field-invalid:grantId');

  const wrongRecord = makeBaseline();
  wrongRecord.record.key = 'conn-2';
  assertRejected(wrongRecord, 'scope-invalid', 'record-connection-mismatch');

  const disabled = makeBaseline();
  disabled.record.enabled = false;
  assertRejected(disabled, 'not-visible', 'record-disabled-or-unknown');

  const noProof = makeBaseline();
  delete noProof.ownerProof;
  assertRejected(noProof, 'owner-proof-unavailable', 'owner-proof-missing');

  const unverifiedProof = makeBaseline();
  unverifiedProof.ownerProof.verified = false;
  assertRejected(unverifiedProof, 'owner-proof-unavailable', 'owner-proof-not-verified');

  const wrongProofMode = makeBaseline();
  wrongProofMode.ownerProof.proofMode = 'cwd-owner';
  assertRejected(wrongProofMode, 'owner-proof-unavailable', 'owner-proof-mode-invalid');

  const mismatchedProof = makeBaseline();
  mismatchedProof.ownerProof.registrationIdentity = 'reg-2';
  assertRejected(mismatchedProof, 'owner-proof-unavailable', 'owner-proof-binding-mismatch');
});

test('strict delegated happy path runs the documented stages and returns normalized fields', async () => {
  const h = delegatedHarness();
  const result = await h.run();
  assert.deepEqual(result, {
    ok: true,
    state: 'activated',
    mutationRevision: 1,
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
  assert.equal(result.state, 'activated');
  assert.deepEqual(h.calls, ['capture', 'planWake', 'recheck:pre-commit', 'commit']);
});

test('RACE-WORKSPACE: workspace changing during wake is rejected without retry', async () => {
  const h = delegatedHarness({
    onWake: (state) => { state.current.snapshot.workspaceId = 'project-b'; },
  });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
  assert.equal(result.code, 'stale-binding');
  assert.match(result.reason, /snapshot\.workspaceId/);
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
  assert.match(result.reason, /snapshot\.childAgentInstanceId/);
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

test('RACE-RECORD-CHANGE: record version or allowlist changing during wake is rejected', async () => {
  const versionRace = delegatedHarness({
    onWake: (state) => { state.current.snapshot.recordVersion = 'record-v2'; },
  });
  const versionResult = await versionRace.run();
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.stage, 'commit');
  assert.equal(versionResult.code, 'stale-binding');
  assert.match(versionResult.reason, /snapshot\.recordVersion/);
  assert.equal(versionRace.state.activated, null);
  assert.equal(versionRace.state.casVerdicts.length, 1);

  const allowlistRace = delegatedHarness({
    onWake: (state) => { state.current.record.sessionAllowlist = ['child-1']; },
  });
  const allowlistResult = await allowlistRace.run();
  assert.equal(allowlistResult.ok, false);
  assert.equal(allowlistResult.stage, 'commit');
  assert.equal(allowlistResult.code, 'stale-binding');
  assert.match(allowlistResult.reason, /record\.sessionAllowlist/);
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
      state: 'activated',
      mutationRevision: 1,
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

  const ignoresCas = delegatedHarness({
    onWake: (state) => { state.current.snapshot.childAgentInstanceId = 'child-agent-2'; },
    commit: async (checked, recheckUnderCas, state) => {
      const cas = recheckUnderCas(state.current);
      assert.equal(cas.ok, false);
      return { ok: true, state: 'activated', committed: true };
    },
  });
  const ignoredResult = await ignoresCas.run();
  assert.equal(ignoredResult.ok, false);
  assert.equal(ignoredResult.stage, 'commit');
  assert.equal(ignoredResult.code, 'stale-binding');
  assert.equal(ignoredResult.committed, true);
  assert.equal(ignoredResult.partial, true);
});
