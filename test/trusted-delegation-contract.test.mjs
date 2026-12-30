import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const contract = JSON.parse(readFileSync(resolve(root, 'docs/specs/trusted-subagent-mcp-delegation.contract.json'), 'utf8'));
const matrix = readFileSync(resolve(root, 'docs/specs/trusted-subagent-mcp-delegation-tests.md'), 'utf8');
const tool = 'mcp__server-a__read_item';
const secondTool = 'mcp__server-a__read_status';
const prefixSibling = 'mcp__server-a__read_item_extra';
const rollbackActions = [
  'block-execution', 'revoke-added-activation', 'revoke-delegation-grant',
  'retain-or-tighten-deny-mask', 'return-error-status',
];
const recipientFields = [
  'ownerPrincipalId', 'workspaceId', 'parentSessionId', 'parentTaskId', 'childSessionId', 'childAgentInstanceId',
];
const exactUnique = (values, expected) => {
  assert.equal(new Set(values).size, values.length);
  assert.deepEqual([...values].sort(), [...expected].sort());
};

// Narrow validator for only the structural schema vocabulary used by this draft.
function schemaAccepts(schema, value) {
  if (Object.hasOwn(schema, 'const')) return value === schema.const;
  if (Array.isArray(schema.type)) return schema.type.some((type) => schemaAccepts({ ...schema, type }, value));
  switch (schema.type) {
    case 'null': return value === null;
    case 'string': return typeof value === 'string' && value.trim().length >= schema.minLength;
    case 'integer': return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
    case 'array': return Array.isArray(value) && value.length >= schema.minItems &&
      (!schema.uniqueItems || new Set(value).size === value.length) && value.every((item) => schemaAccepts(schema.items, item));
    case 'object': return value != null && typeof value === 'object' && !Array.isArray(value) &&
      schema.required.every((key) => Object.hasOwn(value, key) && schemaAccepts(schema.properties[key], value[key])) &&
      (schema.additionalProperties !== false || Object.keys(value).every((key) => Object.hasOwn(schema.properties, key)));
    default: return false;
  }
}

function fixture() {
  const recipient = {
    ownerPrincipalId: 'owner-a', workspaceId: 'project-a', parentSessionId: 'lead',
    parentTaskId: 'task-a', childSessionId: 'child-1', childAgentInstanceId: 'instance-1',
  };
  const grant = {
    ...recipient, grantId: 'grant-a', connectionKey: 'server-a', publicNames: [tool],
    issuedAt: 100, expiresAt: 200, recordVersion: 'record-1', expectedRevision: 0, generation: 0, maxUses: 2,
    delegatable: false, replayable: false, issuer: 'host-user-ui',
  };
  const hostBinding = { parentAgentInstanceId: 'parent-instance-1' };
  const proof = { connectionKey: 'server-a', publicName: tool, generation: 0, proofMode: 'verified-owner', registrationIdentity: 'registration-1' };
  const before = {
    ...recipient, ...hostBinding, member: true, taskLive: true, revoked: false, now: 110, connectionKey: 'server-a',
    recordVersion: 'record-1', revision: 0, generation: 0, hostEpoch: 'host-1', pluginEpoch: 'plugin-1',
    governance: true, injectionMode: 'session', stdioRestrictions: true, readOnly: true, allowNameOnlyRegistration: false,
    canonicalNames: [tool, secondTool, prefixSibling],
  };
  const after = { ...before, now: 120 };
  return {
    grant, trustedGrant: grant, hostBinding, source: 'owner-ui', issuerRole: 'owner', hostContract: true, getRegistrationOwner: true,
    before, after, proof, registrations: [{ ...proof }], deadline: 150, warm: false, redeemed: false,
    casRevision: 0, maskState: 'confirmed', manualMcpAllowed: true, requestedName: tool,
  };
}

function coldFixture() {
  const f = fixture();
  f.grant.generation = null;
  f.wakeTicket = {
    wakeTicketId: 'wake-a', grantId: f.grant.grantId, connectionKey: f.grant.connectionKey, expectedWakeGeneration: 1,
  };
  f.after.currentWakeTicketId = 'wake-a';
  f.after.generation = 1;
  f.proof.generation = 1;
  f.registrations = [{ ...f.proof, wakeProvenance: { wakeTicketId: 'wake-a', generation: 1 } }];
  return f;
}

const nonBlank = (value) => typeof value === 'string' && value.trim().length > 0;

function bound(grant, hostBinding, live) {
  return live.member === true && recipientFields.every((key) => live[key] === grant[key]) &&
    nonBlank(hostBinding?.parentAgentInstanceId) && live.parentAgentInstanceId === hostBinding.parentAgentInstanceId;
}

function alive(grant, live) {
  return live.revoked === false && live.taskLive === true && Number.isSafeInteger(live.now) &&
    grant.issuedAt <= live.now && live.now < grant.expiresAt && grant.recordVersion === live.recordVersion;
}

function policyFailure(live) {
  if (live.injectionMode !== 'session' || Object.hasOwn(live, 'sessionAllowlist')) return 'MODE_INCOMPATIBLE';
  if (live.governance !== true) return 'GOVERNANCE_DENIED';
  if (live.stdioRestrictions !== true || live.readOnly !== true) return 'SCOPE_OR_POLICY_DENIED';
  return null;
}

function epochMatches(previous, current) {
  return ['hostEpoch', 'pluginEpoch'].every((key) => previous[key] === current[key] && typeof current[key] === 'string' && current[key].length > 0);
}

function verified(f, publicName, live, proof, registrations, wakeTicket) {
  if (live.allowNameOnlyRegistration !== false || !schemaAccepts(contract.ownerProofSchema, proof)) return false;
  const matches = registrations.filter((entry) => entry.publicName === publicName);
  const [registration] = matches;
  return matches.length === 1 && proof.publicName === publicName && proof.connectionKey === f.grant.connectionKey &&
    proof.connectionKey === live.connectionKey && proof.generation === live.generation &&
    ['connectionKey', 'publicName', 'generation', 'registrationIdentity'].every((key) => registration[key] === proof[key]) &&
    (!wakeTicket || (registration.wakeProvenance?.wakeTicketId === wakeTicket.wakeTicketId &&
      registration.wakeProvenance?.generation === wakeTicket.expectedWakeGeneration));
}

// contract oracle, not production runtime. Trusted signals here are synthetic inputs,
// and wake/commit/rollback are deterministic transitions, not actual integrations.
function evaluateDelegation(f) {
  const { grant, hostBinding, before, after } = f;
  const transitions = [];
  const deny = (code, rest = {}) => ({ status: 'denied', code, transitions, visible: false, executable: false, ...rest });
  if (!f.hostContract || !f.getRegistrationOwner) return deny('HOST_UNSUPPORTED', { manualMcpAllowed: f.manualMcpAllowed });
  if (f.issuerRole !== 'owner' || f.redeemed || grant?.delegatable === true || grant?.replayable === true) return deny('GRANT_TRANSFERRED_OR_REPLAYED');
  if (f.source !== 'owner-ui' || f.trustedGrant !== grant || !schemaAccepts(contract.grantSchema, grant) ||
      grant.expiresAt <= grant.issuedAt || Object.hasOwn(f, 'modelChildSessionId')) return deny('GRANT_UNTRUSTED');
  const currentFailure = (live) => {
    if (!nonBlank(live.workspaceId)) return 'WORKSPACE_UNRESOLVED';
    if (!nonBlank(live.recordVersion)) return 'RECORD_MISSING';
    if (!bound(grant, hostBinding, live)) return 'RECIPIENT_MISMATCH';
    if (!alive(grant, live) || !epochMatches(before, live)) return 'GRANT_INACTIVE';
    const failure = policyFailure(live);
    if (failure) return failure;
    if (live.connectionKey !== grant.connectionKey || !grant.publicNames.includes(f.requestedName) ||
        !grant.publicNames.every((name) => live.canonicalNames.includes(name))) return 'SCOPE_OR_POLICY_DENIED';
    if (live.revision !== grant.expectedRevision) return 'REVISION_CONFLICT';
    return null;
  };
  const initialFailure = currentFailure(before);
  if (initialFailure) return deny(initialFailure);
  if (grant.generation === null ? f.warm : grant.generation !== before.generation) return deny('OWNER_PROOF_INVALID');
  transitions.push(f.warm ? 'resolve-warm' : 'wake');
  if (after.now >= f.deadline) return deny('WAKE_TICKET_EXPIRED');
  const freshFailure = currentFailure(after);
  if (freshFailure) return deny(freshFailure);
  const wakeTicket = grant.generation === null ? f.wakeTicket : null;
  if (grant.generation === null) {
    if (!nonBlank(wakeTicket?.wakeTicketId) || wakeTicket.wakeTicketId !== after.currentWakeTicketId ||
        wakeTicket.grantId !== grant.grantId || wakeTicket.connectionKey !== grant.connectionKey ||
        !Number.isSafeInteger(wakeTicket.expectedWakeGeneration) || wakeTicket.expectedWakeGeneration < 0 ||
        wakeTicket.expectedWakeGeneration !== after.generation) return deny('OWNER_PROOF_INVALID');
  } else if (grant.generation !== after.generation) return deny('OWNER_PROOF_INVALID');
  const proofs = f.proofs ?? [f.proof];
  const proofByName = new Map(grant.publicNames.map((name) => {
    const matching = proofs.filter((proof) => proof?.publicName === name);
    return [name, matching.length === 1 ? matching[0] : null];
  }));
  if (!grant.publicNames.every((name) => verified(f, name, after, proofByName.get(name), f.registrations, wakeTicket))) return deny('OWNER_PROOF_INVALID');
  if (f.casRevision !== grant.expectedRevision) return deny('REVISION_CONFLICT');
  transitions.push('commit-pending-mask');
  if (f.maskState !== 'confirmed') return deny('MASK_SYNC_FAILED', {
    rollback: [...rollbackActions], grantState: 'revoked', additionActive: false, denyMask: 'retained-or-tightened',
  });
  transitions.push('publish');
  return {
    status: 'allowed', transitions, consumed: true,
    lease: {
      grant, hostBinding, generation: after.generation, snapshot: after, proofByName, maskConfirmed: true,
      usageStore: { current: { revision: 0, remainingUses: grant.maxUses, reservedCallIds: new Set() } },
    },
  };
}

function evaluateDispatch(lease, live, name, registrations) {
  const { grant, hostBinding, generation, snapshot, proofByName, maskConfirmed, usageStore } = lease;
  const allowed = maskConfirmed && usageStore.current.remainingUses > 0 && grant.publicNames.includes(name) &&
    bound(grant, hostBinding, live) && alive(grant, live) && policyFailure(live) === null &&
    live.canonicalNames.includes(name) && epochMatches(snapshot, live) && live.generation === generation &&
    verified({ grant }, name, live, proofByName.get(name), registrations);
  return { visible: allowed, executable: allowed, ...(allowed ? {} : { code: 'LEASE_INVALID' }) };
}

function reserveDispatch(lease, live, name, registrations, callId, expectedRevision = lease.usageStore.current.revision) {
  const { usageStore } = lease;
  const current = usageStore.current;
  const access = evaluateDispatch(lease, live, name, registrations);
  if (!access.executable) return access;
  if (!nonBlank(callId) || current.revision !== expectedRevision || current.reservedCallIds.has(callId)) {
    return { visible: access.visible, executable: false, code: 'RESERVATION_REJECTED' };
  }
  // The synchronous CAS publishes the call ID and decrement as one state change.
  usageStore.current = {
    revision: current.revision + 1, remainingUses: current.remainingUses - 1,
    reservedCallIds: new Set([...current.reservedCallIds, callId]),
  };
  return access;
}

// Internal oracle labels are not public diagnostics. Only an allowlisted mapping
// can reach the authenticated owner, and raw errors never enter the projection.
const ownerCodeByFailure = {
  WORKSPACE_UNRESOLVED: 'workspace-unresolved',
  RECORD_MISSING: 'record-missing',
  HOST_UNSUPPORTED: 'mode-incompatible',
  MODE_INCOMPATIBLE: 'mode-incompatible',
  WAKE_TICKET_EXPIRED: 'dormant-not-woken',
  OWNER_PROOF_INVALID: 'owner-proof-unavailable',
  GOVERNANCE_DENIED: 'governance-denied',
  MASK_SYNC_FAILED: 'sync-unverified',
};

function diagnosticFor({ code }, context, trustedOwnerId) {
  // Context is the Host-authenticated channel, not an assertion from the caller.
  if (context?.channel !== 'owner-ui' || context.authenticated !== true ||
      !trustedOwnerId || context.principalId !== trustedOwnerId) return { status: 'unavailable' };
  const entry = contract.diagnosticReasonCodes.find((item) => item.code === ownerCodeByFailure[code] &&
    item.audience === 'owner-only' && item.visibleToChild === false);
  return entry ? { phase: entry.phase, code: entry.code } : { status: 'unavailable' };
}

function denied(f, code, transitions = []) {
  const result = evaluateDelegation(f);
  assert.equal(result.status, 'denied');
  assert.equal(result.code, code);
  assert.deepEqual(result.transitions, transitions);
  assert.equal(result.visible, false);
  assert.equal(result.executable, false);
  assert.equal(result.lease, undefined);
  return result;
}

function activate(f) {
  const result = evaluateDelegation(f);
  assert.equal(result.status, 'allowed');
  assert.equal(result.consumed, true);
  return result;
}

function verifyInvalidation(change) {
  const f = fixture();
  const { lease } = activate(f);
  const first = reserveDispatch(lease, f.after, tool, f.registrations, 'call-a');
  assert.deepEqual(first, { visible: true, executable: true });
  assert.deepEqual(reserveDispatch(lease, { ...f.after, ...change }, tool, f.registrations, 'call-b'), {
    visible: false, executable: false, code: 'LEASE_INVALID',
  });
}

const cases = {
  'POS-COLD': () => {
    const f = coldFixture();
    const { lease, transitions } = activate(f);
    assert.deepEqual(transitions, ['wake', 'commit-pending-mask', 'publish']);
    assert.equal(lease.generation, 1);
    assert.deepEqual(evaluateDispatch(lease, f.after, tool, f.registrations), { visible: true, executable: true });
    const later = { ...f.after, generation: 2 };
    assert.equal(evaluateDispatch(lease, later, tool, [{ ...f.proof, generation: 2 }]).executable, false);
    denied({ ...f, redeemed: true, after: later }, 'GRANT_TRANSFERRED_OR_REPLAYED');
  },
  'POS-WARM': () => {
    const f = { ...fixture(), warm: true };
    const { lease, transitions } = activate(f);
    assert.deepEqual(transitions, ['resolve-warm', 'commit-pending-mask', 'publish']);
    assert.equal(evaluateDispatch(lease, f.after, tool, f.registrations).executable, true);
    denied({ ...f, proof: null }, 'OWNER_PROOF_INVALID', ['resolve-warm']);
    f.grant.generation = null;
    denied(f, 'OWNER_PROOF_INVALID');
  },
  'POS-EXACT-ISOLATION': () => {
    const f = fixture();
    const { lease } = activate(f);
    assert.deepEqual(evaluateDispatch(lease, f.after, tool, f.registrations), { visible: true, executable: true });
    for (const [live, name] of [
      [f.after, prefixSibling],
      [{ ...f.after, childSessionId: 'lead' }, tool],
      [{ ...f.after, childSessionId: 'child-2', childAgentInstanceId: 'instance-2' }, tool],
      [{ ...f.after, ownerPrincipalId: 'owner-b' }, tool],
    ]) assert.deepEqual(evaluateDispatch(lease, live, name, f.registrations), { visible: false, executable: false, code: 'LEASE_INVALID' });
    const multiple = fixture();
    multiple.grant.publicNames.push(secondTool);
    const secondProof = { ...multiple.proof, publicName: secondTool, registrationIdentity: 'registration-2' };
    multiple.registrations.push(secondProof);
    denied(multiple, 'OWNER_PROOF_INVALID', ['wake']);
    const multiLease = activate({ ...multiple, proofs: [multiple.proof, secondProof] }).lease;
    assert.equal(evaluateDispatch(multiLease, multiple.after, secondTool, multiple.registrations).executable, true);
  },
  'POS-ONE-USE': async () => {
    const f = fixture();
    f.grant.maxUses = 1;
    const { lease, consumed } = activate(f);
    // Both contenders read the same snapshot before either attempts its CAS.
    const attempts = ['call-a', 'call-b'].map((callId) => {
      const snapshot = lease.usageStore.current;
      assert.equal(snapshot.remainingUses, 1);
      return () => reserveDispatch(lease, f.after, tool, f.registrations, callId, snapshot.revision);
    });
    const results = await Promise.all(attempts.map((attempt) => Promise.resolve().then(attempt)));
    assert.deepEqual(results.map(({ executable }) => executable), [true, false]);
    assert.deepEqual(lease.usageStore.current, { revision: 1, remainingUses: 0, reservedCallIds: new Set(['call-a']) });
    assert.equal(evaluateDispatch(lease, f.after, tool, f.registrations).visible, false);
    denied({ ...f, redeemed: consumed }, 'GRANT_TRANSFERRED_OR_REPLAYED');
  },
  'NEG-SAME-CWD': () => {
    const f = fixture();
    f.before.cwd = 'shared-cwd';
    f.after.cwd = 'shared-cwd';
    denied({ ...f, before: { ...f.before, member: false } }, 'RECIPIENT_MISMATCH');
    denied({ ...f, before: { ...f.before, parentSessionId: 'lead-2' } }, 'RECIPIENT_MISMATCH');
  },
  'NEG-CROSS-PROJECT': () => {
    const f = fixture();
    f.before.workspaceId = 'project-b';
    denied(f, 'RECIPIENT_MISMATCH');
  },
  'NEG-FORGED-GRANT': () => {
    const f = fixture();
    denied({ ...f, grant: { ...f.grant } }, 'GRANT_UNTRUSTED');
    denied({ ...f, before: { ...f.before, ownerPrincipalId: 'owner-b' } }, 'RECIPIENT_MISMATCH');
  },
  'NEG-PROMPT-GRANT': () => denied({ ...fixture(), source: 'model-prompt' }, 'GRANT_UNTRUSTED'),
  'NEG-TOOL-RESULT-GRANT': () => denied({ ...fixture(), source: 'tool-result' }, 'GRANT_UNTRUSTED'),
  'NEG-EXPIRED': () => {
    const f = fixture();
    f.before.now = f.grant.expiresAt;
    denied(f, 'GRANT_INACTIVE');
  },
  'NEG-GOVERNANCE': () => {
    const f = fixture();
    for (const governance of [false, undefined]) denied({ ...f, before: { ...f.before, governance } }, 'GOVERNANCE_DENIED');
    denied({ ...f, after: { ...f.after, governance: false } }, 'GOVERNANCE_DENIED', ['wake']);
  },
  'NEG-ALLOWLIST': () => {
    const f = fixture();
    const { lease } = activate(f);
    const includesChild = { sessionIds: ['child-1'] };
    for (const policy of [
      { injectionMode: 'session-allowlist', sessionAllowlist: includesChild },
      { injectionMode: 'session-allowlist' }, { injectionMode: 'always' },
      { injectionMode: 'unknown-mode' }, { injectionMode: undefined },
      { sessionAllowlist: includesChild }, { sessionAllowlist: { sessionIds: 'child-1' } },
      { sessionAllowlist: {} }, { sessionAllowlist: null }, { sessionAllowlist: undefined },
    ]) {
      denied({ ...f, before: { ...f.before, ...policy } }, 'MODE_INCOMPATIBLE');
      denied({ ...f, after: { ...f.after, ...policy } }, 'MODE_INCOMPATIBLE', ['wake']);
      assert.deepEqual(reserveDispatch(lease, { ...f.after, ...policy }, tool, f.registrations, 'call-a'), {
        visible: false, executable: false, code: 'LEASE_INVALID',
      });
    }
  },
  'NEG-STDIO': () => {
    const f = fixture();
    f.before.stdioRestrictions = false;
    denied(f, 'SCOPE_OR_POLICY_DENIED');
  },
  'NEG-NOT-READ-ONLY': () => {
    const f = fixture();
    f.before.readOnly = undefined;
    denied(f, 'SCOPE_OR_POLICY_DENIED');
  },
  'NEG-OWNER-MISSING': () => {
    const f = fixture();
    denied({ ...f, proof: null }, 'OWNER_PROOF_INVALID', ['wake']);
    denied({ ...f, proof: { ...f.proof, registrationIdentity: undefined } }, 'OWNER_PROOF_INVALID', ['wake']);
    denied({ ...f, proof: { ...f.proof, registrationIdentity: 'registration-2' } }, 'OWNER_PROOF_INVALID', ['wake']);
  },
  'NEG-OWNER-WRONG': () => {
    const f = fixture();
    f.proof.connectionKey = 'server-b';
    denied(f, 'OWNER_PROOF_INVALID', ['wake']);
  },
  'NEG-GENERATION-MISSING': () => {
    const f = fixture();
    for (const generation of [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      denied({ ...f, proof: { ...f.proof, generation } }, 'OWNER_PROOF_INVALID', ['wake']);
    }
  },
  'NEG-GENERATION-WRONG': () => {
    const f = fixture();
    f.after.generation = 1;
    denied(f, 'OWNER_PROOF_INVALID', ['wake']);
  },
  'NEG-NAME-ONLY': () => {
    const f = fixture();
    denied({ ...f, proof: { ...f.proof, proofMode: 'name-only-unverified' } }, 'OWNER_PROOF_INVALID', ['wake']);
    denied({ ...f, after: { ...f.after, allowNameOnlyRegistration: true } }, 'OWNER_PROOF_INVALID', ['wake']);
  },
  'NEG-NAME-COLLISION': () => {
    const f = fixture();
    f.registrations.push({ ...f.proof, connectionKey: 'server-b', registrationIdentity: 'registration-2' });
    denied(f, 'OWNER_PROOF_INVALID', ['wake']);
  },
  'NEG-PREFIX-COLLISION': () => {
    const f = fixture();
    const prefixRegistration = { ...f.proof, publicName: prefixSibling, registrationIdentity: 'registration-2' };
    denied({ ...f, requestedName: prefixSibling }, 'SCOPE_OR_POLICY_DENIED');
    denied({ ...f, proof: prefixRegistration, registrations: [prefixRegistration] }, 'OWNER_PROOF_INVALID', ['wake']);
    activate({ ...f, registrations: [prefixRegistration, ...f.registrations] });
    const wildcard = 'mcp__server-a__*';
    f.grant.publicNames = [wildcard];
    denied({ ...f, requestedName: wildcard }, 'SCOPE_OR_POLICY_DENIED');
  },
  'NEG-SUBDELEGATE': () => {
    const f = fixture();
    denied({ ...f, issuerRole: 'child' }, 'GRANT_TRANSFERRED_OR_REPLAYED');
    f.grant.delegatable = true;
    denied(f, 'GRANT_TRANSFERRED_OR_REPLAYED');
  },
  'NEG-REPLAY': () => {
    const f = fixture();
    const { lease, consumed } = activate(f);
    denied({ ...f, redeemed: consumed }, 'GRANT_TRANSFERRED_OR_REPLAYED');
    const reserve = (callId, expectedRevision) => reserveDispatch(lease, f.after, tool, f.registrations, callId, expectedRevision);
    const initialRevision = lease.usageStore.current.revision;
    assert.equal(reserve('call-a', initialRevision).executable, true);
    assert.equal(lease.usageStore.current.remainingUses, 1);
    assert.equal(reserve('call-b', initialRevision).executable, false); // Stale CAS even with capacity.
    assert.equal(reserve('call-a').executable, false); // Fresh revision cannot replay the reserved ID.
    assert.deepEqual(lease.usageStore.current, { revision: 1, remainingUses: 1, reservedCallIds: new Set(['call-a']) });
    assert.equal(reserve('call-b').executable, true);
    assert.equal(lease.usageStore.current.remainingUses, 0);
  },
  'NEG-MODEL-CHILD-ID': () => {
    for (const modelChildSessionId of ['child-1', 'child-2']) denied({ ...fixture(), modelChildSessionId }, 'GRANT_UNTRUSTED');
  },
  'RACE-WORKSPACE': () => {
    const f = fixture();
    f.after.workspaceId = 'project-b';
    denied(f, 'RECIPIENT_MISMATCH', ['wake']);
  },
  'RACE-REVOKE': () => {
    const f = fixture();
    f.after.revoked = true;
    denied(f, 'GRANT_INACTIVE', ['wake']);
    verifyInvalidation({ revoked: true });
  },
  'RACE-INSTANCE': () => {
    const f = fixture();
    for (const change of [{ childAgentInstanceId: 'instance-2' }, { parentAgentInstanceId: 'parent-instance-2' }]) {
      denied({ ...f, before: { ...f.before, ...change } }, 'RECIPIENT_MISMATCH');
      denied({ ...f, after: { ...f.after, ...change } }, 'RECIPIENT_MISMATCH', ['wake']);
      verifyInvalidation(change);
    }
    denied({ ...f, hostBinding: {} }, 'RECIPIENT_MISMATCH');
  },
  'RACE-REVISION': () => {
    const winner = fixture();
    const loser = fixture();
    loser.grant.grantId = 'grant-b';
    const { lease } = activate(winner);
    const outcome = denied({ ...loser, casRevision: loser.casRevision + 1 }, 'REVISION_CONFLICT', ['wake']);
    assert.equal(outcome.rollback, undefined);
    assert.equal(evaluateDispatch(lease, winner.after, tool, winner.registrations).executable, true);
  },
  'RACE-LATE-ARRIVAL': () => {
    const f = coldFixture();
    f.after.now = f.deadline;
    denied(f, 'WAKE_TICKET_EXPIRED', ['wake']);
  },
  'RACE-OTHER-WAKE-GEN': () => {
    const f = coldFixture();
    assert.ok(f.after.now < f.deadline);
    const otherProof = { ...f.proof, generation: 2, registrationIdentity: 'registration-2' };
    denied({
      ...f, after: { ...f.after, generation: 2 }, proof: otherProof,
      registrations: [{ ...otherProof, wakeProvenance: { wakeTicketId: 'wake-b', generation: 2 } }],
    }, 'OWNER_PROOF_INVALID', ['wake']);
    denied({
      ...f, after: { ...f.after, generation: 2 }, proof: otherProof,
      registrations: [{ ...otherProof, wakeProvenance: { wakeTicketId: 'wake-a', generation: 1 } }],
    }, 'OWNER_PROOF_INVALID', ['wake']);
    for (const wakeProvenance of [{ wakeTicketId: 'wake-b', generation: 1 }, { wakeTicketId: 'wake-a', generation: 2 }, undefined]) {
      denied({ ...f, registrations: [{ ...f.proof, wakeProvenance }] }, 'OWNER_PROOF_INVALID', ['wake']);
    }
    denied({ ...f, wakeTicket: undefined }, 'OWNER_PROOF_INVALID', ['wake']);
    denied({ ...f, wakeTicket: { ...f.wakeTicket, grantId: 'grant-b' } }, 'OWNER_PROOF_INVALID', ['wake']);
    denied({ ...f, after: { ...f.after, currentWakeTicketId: 'wake-b' } }, 'OWNER_PROOF_INVALID', ['wake']);
  },
  'RACE-MASK-ROLLBACK': () => {
    for (const maskState of ['failed', 'unknown']) {
      const f = { ...fixture(), maskState };
      const result = denied(f, 'MASK_SYNC_FAILED', ['wake', 'commit-pending-mask']);
      assert.deepEqual(result.rollback, rollbackActions);
      assert.equal(result.grantState, 'revoked');
      assert.equal(result.additionActive, false);
      assert.equal(result.denyMask, 'retained-or-tightened');
      denied({ ...f, redeemed: result.grantState === 'revoked' }, 'GRANT_TRANSFERRED_OR_REPLAYED');
    }
    const f = fixture();
    const { lease } = activate(f);
    assert.equal(evaluateDispatch({ ...lease, maskConfirmed: false }, f.after, tool, f.registrations).executable, false);
  },
  'RACE-TTL-BETWEEN-CALLS': () => verifyInvalidation({ now: fixture().grant.expiresAt }),
  'RACE-TASK-END': () => {
    const f = fixture();
    denied({ ...f, after: { ...f.after, taskLive: false } }, 'GRANT_INACTIVE', ['wake']);
    verifyInvalidation({ taskLive: false });
  },
  'RACE-RECORD-CHANGE': () => {
    const f = fixture();
    denied({ ...f, after: { ...f.after, recordVersion: 'record-2' } }, 'GRANT_INACTIVE', ['wake']);
    verifyInvalidation({ recordVersion: 'record-2' });
  },
  'RACE-GENERATION-CHANGE': () => verifyInvalidation({ generation: 1 }),
  'RACE-HOST-RESTART': () => verifyInvalidation({ hostEpoch: 'host-2' }),
  'RACE-PLUGIN-RESTART': () => verifyInvalidation({ pluginEpoch: 'plugin-2' }),
  'DIAG-OWNER-ONLY': () => {
    const f = fixture();
    const cold = coldFixture();
    cold.after.now = cold.deadline;
    const ownerId = f.grant.ownerPrincipalId;
    const owner = { channel: 'owner-ui', authenticated: true, principalId: ownerId };
    const child = { channel: 'child', authenticated: true, principalId: ownerId, sessionId: 'child-1' };
    const denials = [
      denied({ ...f, before: { ...f.before, workspaceId: undefined } }, 'WORKSPACE_UNRESOLVED'),
      denied({ ...f, before: { ...f.before, recordVersion: undefined } }, 'RECORD_MISSING'),
      denied({ ...f, before: { ...f.before, injectionMode: 'always' } }, 'MODE_INCOMPATIBLE'),
      denied({ ...f, proof: null }, 'OWNER_PROOF_INVALID', ['wake']),
      denied(cold, 'WAKE_TICKET_EXPIRED', ['wake']),
      denied({ ...f, before: { ...f.before, governance: false } }, 'GOVERNANCE_DENIED'),
      denied({ ...f, maskState: 'unknown' }, 'MASK_SYNC_FAILED', ['wake', 'commit-pending-mask']),
    ];
    const ownerDiagnostics = denials.map((denial) => {
      const internal = { ...denial, workspaceId: 'project-b', recordVersion: 'record-2', rawError: 'project-b:record-2' };
      for (const context of [child, { ...owner, authenticated: false }, { ...owner, principalId: 'owner-b' }]) {
        assert.deepEqual(diagnosticFor(internal, context, ownerId), { status: 'unavailable' });
      }
      return diagnosticFor(internal, owner, ownerId);
    });
    assert.deepEqual(ownerDiagnostics, contract.diagnosticReasonCodes.map(({ phase, code }) => ({ phase, code })));
    exactUnique([...new Set(Object.values(ownerCodeByFailure))], contract.diagnosticReasonCodes.map(({ code }) => code));
    assert.deepEqual(diagnosticFor({ code: 'project-b:record-2' }, owner, ownerId), { status: 'unavailable' });
  },
  'COMPAT-LEGACY-HOST': () => {
    for (const missing of ['hostContract', 'getRegistrationOwner']) {
      for (const manualMcpAllowed of [true, false]) {
        const result = denied({ ...fixture(), [missing]: false, manualMcpAllowed }, 'HOST_UNSUPPORTED');
        assert.equal(result.manualMcpAllowed, manualMcpAllowed);
      }
    }
  },
};

test('contract metadata, grant schema and owner proof schema are complete and closed', () => {
  assert.equal(contract.contractId, 'trusted-subagent-mcp-delegation');
  assert.equal(contract.version, '0.1.0');
  assert.equal(contract.status, 'draft');
  assert.equal(contract.pluginBaseline, '0.2.136-picker-lazy.2');
  const f = fixture();
  for (const [schema, fields, sample] of [
    [contract.grantSchema, [...recipientFields, 'grantId', 'connectionKey', 'publicNames', 'issuedAt', 'expiresAt', 'recordVersion', 'expectedRevision', 'generation', 'maxUses', 'delegatable', 'replayable', 'issuer'], f.grant],
    [contract.ownerProofSchema, ['connectionKey', 'generation', 'publicName', 'proofMode', 'registrationIdentity'], f.proof],
  ]) {
    exactUnique(schema.required, fields);
    exactUnique(Object.keys(schema.properties), fields);
    assert.equal(schema.additionalProperties, false);
    assert.equal(schemaAccepts(schema, sample), true);
    assert.equal(schemaAccepts(schema, { ...sample, extra: 'unexpected' }), false);
    for (const field of fields) assert.equal(schemaAccepts(schema, { ...sample, [field]: undefined }), false, field);
  }
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, publicNames: [tool, tool] }), false);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, publicNames: [] }), false);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, delegatable: true }), false);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, replayable: true }), false);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, issuer: 'child' }), false);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, generation: null }), true);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, generation: -1 }), false);
  assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, ...f.hostBinding }), false);
  for (const maxUses of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(schemaAccepts(contract.grantSchema, { ...f.grant, maxUses }), false);
  const invalidTtl = { ...f.grant, expiresAt: f.grant.issuedAt };
  denied({ ...f, grant: invalidTtl, trustedGrant: invalidTtl }, 'GRANT_UNTRUSTED');
  exactUnique(contract.ownerProofSchema.forbiddenProofModes, ['name-only-unverified']);
});

test('hard invariants, revalidation, rollback, diagnostics and lifecycle are declared', () => {
  exactUnique(contract.invariants.map(({ id }) => id), [
    'INV-TRUSTED-ISSUER', 'INV-BOUND-RECIPIENT', 'INV-EXACT-SCOPE', 'INV-POLICY-INTERSECTION',
    'INV-VERIFIED-OWNER', 'INV-NO-TRANSFER-REPLAY', 'INV-FRESHNESS', 'INV-ATOMIC-PUBLISH',
    'INV-ROLLBACK', 'INV-OWNER-DIAGNOSTICS', 'INV-COMPATIBILITY',
  ]);
  for (const invariant of contract.invariants) {
    assert.equal(invariant.severity, 'must');
    assert.equal(invariant.enforcement, 'fail-closed');
    assert.ok(invariant.description.trim());
  }
  exactUnique(Object.keys(contract.revalidationChecks), ['beforeWake', 'afterWake', 'beforeDispatch']);
  for (const [stage, required] of Object.entries({
    beforeWake: ['host-capability', 'trusted-grant-and-owner', 'unconsumed-grant', 'live-task-and-child-membership', 'exact-workspace-parent-instance-task-child-instance', 'live-ttl-and-not-revoked', 'current-record-version', 'expected-revision', 'current-host-plugin-epoch', 'exact-read-only-scope', 'governance-allow', 'session-mode-without-session-allowlist', 'stdio-restrictions', 'bound-generation-or-cold-pending'],
    afterWake: ['all-before-wake-checks-on-current-authoritative-state', 'wake-ticket-still-current-before-deadline', 'For a cold grant, each current registration\'s trusted provenance must match the wakeTicketId and expectedWakeGeneration of this authorized wake, and the current generation must equal expectedWakeGeneration; reject unrelated reconnects and generations registered first by another request even if the registration and owner proof agree.', 'verified-owner-for-each-granted-name', 'unique-current-registration-identity', 'connection-key-and-public-name-match', 'current-generation-match', 'cas-revision-and-grant-consumption', 'atomic-once-only-generation-binding'],
    beforeDispatch: ['committed-lease-and-mask-confirmed', 'exact-recipient-including-parent-instance-and-public-name', 'live-ttl-and-not-revoked', 'live-task-and-child-membership', 'current-record-version-and-workspace', 'current-host-plugin-epoch', 'current-generation-and-registration-identity', 'current-policy-intersection', 'atomic-remaining-use-reservation-and-call-id-deduplication'],
  })) exactUnique(contract.revalidationChecks[stage], required);
  assert.deepEqual(contract.rollbackPolicy.mandatoryActions, rollbackActions);
  exactUnique(contract.lifecycleInvalidationTriggers, [
    'ttl-expiry', 'task-end', 'revoke', 'workspace-change', 'record-change', 'generation-change',
    'instance-swap', 'host-restart', 'plugin-restart', 'late-arrival-timeout',
  ]);
  exactUnique(contract.diagnosticReasonCodes.map(({ code }) => code), [
    'workspace-unresolved', 'record-missing', 'mode-incompatible', 'owner-proof-unavailable',
    'dormant-not-woken', 'governance-denied', 'sync-unverified',
  ]);
  for (const entry of contract.diagnosticReasonCodes) {
    assert.equal(entry.audience, 'owner-only');
    assert.equal(entry.visibleToChild, false);
    assert.match(entry.phase, /^(admission|revalidation|wake|registration|commit|rollback|dispatch)$/);
  }
});

test('baseline source references exist and matrix IDs match oracle IDs one-to-one', () => {
  exactUnique(contract.pluginSourceReferences, [
    'lib/index.js', 'lib/live-workspace.js', 'lib/session-injection.js', 'lib/slash-catalog.js',
    'lib/lazy-spawn.js', 'lib/auto-mcp-intent.js', 'lib/auto-mcp-activator.js', 'lib/session-allowlist.js',
    'lib/process-mode.js', 'lib/tools.js',
  ]);
  for (const path of contract.pluginSourceReferences) assert.ok(statSync(resolve(root, path)).isFile(), path);
  const matrixIds = [...matrix.matchAll(/^\|\s*`([A-Z][A-Z-]+)`\s*\|/gm)].map((match) => match[1]);
  exactUnique(contract.testCases, Object.keys(cases));
  exactUnique(matrixIds, contract.testCases);
});

for (const [id, run] of Object.entries(cases)) test(`contract oracle: ${id}`, run);
