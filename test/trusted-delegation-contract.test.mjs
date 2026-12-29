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
  const proof = { connectionKey: 'server-a', publicName: tool, generation: 0, proofMode: 'verified-owner', registrationIdentity: 'registration-1' };
  const before = {
    ...recipient, member: true, taskLive: true, revoked: false, now: 110, connectionKey: 'server-a',
    recordVersion: 'record-1', revision: 0, generation: 0, hostEpoch: 'host-1', pluginEpoch: 'plugin-1',
    governance: true, allowlist: true, stdioRestrictions: true, readOnly: true, allowNameOnlyRegistration: false,
    canonicalNames: [tool, secondTool, prefixSibling],
  };
  const after = { ...before, now: 120 };
  return {
    grant, trustedGrant: grant, source: 'owner-ui', issuerRole: 'owner', hostContract: true, getRegistrationOwner: true,
    before, after, proof, registrations: [{ ...proof }], deadline: 150, warm: false, redeemed: false,
    casRevision: 0, maskState: 'confirmed', manualMcpAllowed: true, requestedName: tool,
  };
}

function bound(grant, live) {
  return live.member === true && recipientFields.every((key) => live[key] === grant[key]);
}

function alive(grant, live) {
  return live.revoked === false && live.taskLive === true && Number.isSafeInteger(live.now) &&
    grant.issuedAt <= live.now && live.now < grant.expiresAt && grant.recordVersion === live.recordVersion;
}

function policyAllows(live) {
  return live.governance === true && live.allowlist === true && live.stdioRestrictions === true && live.readOnly === true;
}

function epochMatches(previous, current) {
  return ['hostEpoch', 'pluginEpoch'].every((key) => previous[key] === current[key] && typeof current[key] === 'string' && current[key].length > 0);
}

function verified(f, publicName, live, proof, registrations) {
  if (live.allowNameOnlyRegistration !== false || !schemaAccepts(contract.ownerProofSchema, proof)) return false;
  const matches = registrations.filter((entry) => entry.publicName === publicName);
  return matches.length === 1 && proof.publicName === publicName && proof.connectionKey === f.grant.connectionKey &&
    proof.connectionKey === live.connectionKey && proof.generation === live.generation &&
    ['connectionKey', 'publicName', 'generation', 'registrationIdentity'].every((key) => matches[0][key] === proof[key]);
}

// contract oracle, not production runtime. Trusted signals here are synthetic inputs,
// and wake/commit/rollback are deterministic transitions, not actual integrations.
function evaluateDelegation(f) {
  const { grant, before, after } = f;
  const transitions = [];
  const deny = (code, rest = {}) => ({ status: 'denied', code, transitions, visible: false, executable: false, ...rest });
  if (!f.hostContract || !f.getRegistrationOwner) return deny('HOST_UNSUPPORTED', { manualMcpAllowed: f.manualMcpAllowed });
  if (f.issuerRole !== 'owner' || f.redeemed || grant?.delegatable === true || grant?.replayable === true) return deny('GRANT_TRANSFERRED_OR_REPLAYED');
  if (f.source !== 'owner-ui' || f.trustedGrant !== grant || !schemaAccepts(contract.grantSchema, grant) ||
      grant.expiresAt <= grant.issuedAt || Object.hasOwn(f, 'modelChildSessionId')) return deny('GRANT_UNTRUSTED');
  const currentFailure = (live) => {
    if (!bound(grant, live)) return 'RECIPIENT_MISMATCH';
    if (!alive(grant, live) || !epochMatches(before, live)) return 'GRANT_INACTIVE';
    if (!policyAllows(live) || live.connectionKey !== grant.connectionKey || !grant.publicNames.includes(f.requestedName) ||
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
  if (grant.generation !== null && grant.generation !== after.generation) return deny('OWNER_PROOF_INVALID');
  const proofs = f.proofs ?? [f.proof];
  const proofByName = new Map(grant.publicNames.map((name) => {
    const matching = proofs.filter((proof) => proof?.publicName === name);
    return [name, matching.length === 1 ? matching[0] : null];
  }));
  if (!grant.publicNames.every((name) => verified(f, name, after, proofByName.get(name), f.registrations))) return deny('OWNER_PROOF_INVALID');
  if (f.casRevision !== grant.expectedRevision) return deny('REVISION_CONFLICT');
  transitions.push('commit-pending-mask');
  if (f.maskState !== 'confirmed') return deny('MASK_SYNC_FAILED', {
    rollback: [...rollbackActions], grantState: 'revoked', additionActive: false, denyMask: 'retained-or-tightened',
  });
  transitions.push('publish');
  return {
    status: 'allowed', transitions, consumed: true,
    lease: { grant, generation: after.generation, snapshot: after, proofByName, maskConfirmed: true, remainingUses: grant.maxUses },
  };
}

function evaluateDispatch(lease, live, name, registrations) {
  const { grant, generation, snapshot, proofByName, maskConfirmed, remainingUses } = lease;
  const allowed = maskConfirmed && remainingUses > 0 && grant.publicNames.includes(name) && bound(grant, live) && alive(grant, live) &&
    policyAllows(live) && live.canonicalNames.includes(name) && epochMatches(snapshot, live) && live.generation === generation &&
    verified({ grant }, name, live, proofByName.get(name), registrations);
  return { visible: allowed, executable: allowed, ...(allowed ? {} : { code: 'LEASE_INVALID' }) };
}

function reserveDispatch(lease, live, name, registrations) {
  const access = evaluateDispatch(lease, live, name, registrations);
  return { access, lease: access.executable ? { ...lease, remainingUses: lease.remainingUses - 1 } : lease };
}

// Internal oracle labels are not public diagnostics. Only an allowlisted mapping
// can reach the authenticated owner, and raw errors never enter the projection.
const ownerCodeByFailure = {
  HOST_UNSUPPORTED: 'mode-incompatible',
  WAKE_TICKET_EXPIRED: 'dormant-not-woken',
  OWNER_PROOF_INVALID: 'owner-proof-unavailable',
  MASK_SYNC_FAILED: 'sync-unverified',
};

function diagnosticFor(code, principalId, trustedOwnerId) {
  if (!trustedOwnerId || principalId !== trustedOwnerId) return { status: 'unavailable' };
  const entry = contract.diagnosticReasonCodes.find((item) => item.code === ownerCodeByFailure[code] && item.audience === 'owner-only');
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
  const first = reserveDispatch(lease, f.after, tool, f.registrations);
  assert.deepEqual(first.access, { visible: true, executable: true });
  assert.deepEqual(evaluateDispatch(first.lease, { ...f.after, ...change }, tool, f.registrations), {
    visible: false, executable: false, code: 'LEASE_INVALID',
  });
}

const cases = {
  'POS-COLD': () => {
    const f = fixture();
    f.grant.generation = null;
    f.after.generation = 1;
    f.proof.generation = 1;
    f.registrations[0].generation = 1;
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
  'POS-ONE-USE': () => {
    const f = fixture();
    f.grant.maxUses = 1;
    const { lease, consumed } = activate(f);
    const first = reserveDispatch(lease, f.after, tool, f.registrations);
    assert.equal(first.access.executable, true);
    assert.equal(first.lease.remainingUses, 0);
    const second = reserveDispatch(first.lease, f.after, tool, f.registrations);
    assert.deepEqual(second.access, { visible: false, executable: false, code: 'LEASE_INVALID' });
    assert.equal(second.lease.remainingUses, 0);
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
    for (const governance of [false, undefined]) denied({ ...f, before: { ...f.before, governance } }, 'SCOPE_OR_POLICY_DENIED');
    denied({ ...f, after: { ...f.after, governance: false } }, 'SCOPE_OR_POLICY_DENIED', ['wake']);
  },
  'NEG-ALLOWLIST': () => {
    const f = fixture();
    f.before.allowlist = false;
    denied(f, 'SCOPE_OR_POLICY_DENIED');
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
    const first = reserveDispatch(lease, { ...f.after, now: 121 }, tool, f.registrations);
    const second = reserveDispatch(first.lease, { ...f.after, now: 122 }, tool, f.registrations);
    assert.equal(first.access.executable, true);
    assert.equal(second.access.executable, true);
    assert.equal(second.lease.remainingUses, 0);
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
    f.after.childAgentInstanceId = 'instance-2';
    denied(f, 'RECIPIENT_MISMATCH', ['wake']);
    verifyInvalidation({ childAgentInstanceId: 'instance-2' });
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
    const f = fixture();
    f.after.now = f.deadline;
    denied(f, 'WAKE_TICKET_EXPIRED', ['wake']);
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
    const denial = denied({ ...f, proof: null }, 'OWNER_PROOF_INVALID', ['wake']);
    assert.deepEqual(diagnosticFor(denial.code, 'owner-a', f.grant.ownerPrincipalId), {
      phase: 'registration', code: 'owner-proof-unavailable',
    });
    assert.deepEqual(diagnosticFor(denial.code, 'child-1', f.grant.ownerPrincipalId), { status: 'unavailable' });
    assert.deepEqual(diagnosticFor(denial.code, 'owner-b', f.grant.ownerPrincipalId), { status: 'unavailable' });
    assert.deepEqual(diagnosticFor('project-b:record-2', 'owner-a', f.grant.ownerPrincipalId), { status: 'unavailable' });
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
    beforeWake: ['host-capability', 'trusted-grant-and-owner', 'unconsumed-grant', 'live-task-and-child-membership', 'exact-workspace-parent-task-child-instance', 'live-ttl-and-not-revoked', 'current-record-version', 'expected-revision', 'current-host-plugin-epoch', 'exact-read-only-scope', 'governance-allow', 'session-allowlist', 'stdio-restrictions', 'bound-generation-or-cold-pending'],
    afterWake: ['all-before-wake-checks-on-current-authoritative-state', 'wake-ticket-still-current-before-deadline', 'verified-owner-for-each-granted-name', 'unique-current-registration-identity', 'connection-key-and-public-name-match', 'current-generation-match', 'cas-revision-and-grant-consumption', 'atomic-once-only-generation-binding'],
    beforeDispatch: ['committed-lease-and-mask-confirmed', 'exact-recipient-and-public-name', 'live-ttl-and-not-revoked', 'live-task-and-child-membership', 'current-record-version-and-workspace', 'current-host-plugin-epoch', 'current-generation-and-registration-identity', 'current-policy-intersection', 'atomic-remaining-use-reservation'],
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
