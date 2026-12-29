import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  MAX_SAFE_INT,
  DELEGATION_GRANT_MODES,
  DELEGATION_STATES,
  DELEGATION_PROOF_MODES,
  FORBIDDEN_PROOF_MODES,
  ROLLBACK_ACTIONS,
  INVALIDATION_REASONS,
  DIAGNOSTIC_REASON_CODES,
  isNonEmptyString,
  isNonEmptyExactString,
  isSafeNonNegInt,
  isSafePosInt,
  isValidGenerationOrNull,
  deriveGrantMode,
  hasSessionAllowlistProperty,
  validateStrictDelegatedRecord,
  normalizeOwnerProofEntry,
  validateOwnerProofEntry,
  validateOwnerProofMap,
  validatePositiveReceipt,
  validateCasCommitReceipt,
  createDelegatedReadinessProof,
} from '../lib/delegation-contract.js';

const contract = JSON.parse(readFileSync(
  new URL('../docs/specs/trusted-subagent-mcp-delegation.contract.json', import.meta.url),
  'utf8',
));

function baseRecord(overrides = {}) {
  return {
    enabled: true,
    injectionMode: 'session',
    recordVersion: 'rv-1',
    connectionKey: 'conn-1',
    governance: 'allow',
    ...overrides,
  };
}

function baseProof(overrides = {}) {
  return {
    connectionKey: 'conn-1',
    generation: 2,
    publicName: 'tool_a',
    proofMode: 'verified-owner',
    registrationIdentity: 'reg-a',
    ...overrides,
  };
}

function coldProof(overrides = {}) {
  return baseProof({
    wakeTicketId: 'wake-1',
    expectedWakeGeneration: 2,
    provenanceVerified: true,
    ...overrides,
  });
}

function coldProofMap() {
  return {
    tool_a: coldProof(),
    tool_b: coldProof({ publicName: 'tool_b', registrationIdentity: 'reg-b' }),
  };
}

function warmProofMap() {
  return {
    tool_a: baseProof(),
    tool_b: baseProof({ publicName: 'tool_b', registrationIdentity: 'reg-b' }),
  };
}

function readinessInput(overrides = {}) {
  return {
    wakeTicketId: 'wake-1',
    expectedWakeGeneration: 2,
    connectionKey: 'conn-1',
    publicNames: ['tool_a', 'tool_b'],
    proofByName: coldProofMap(),
    verifiedGeneration: 2,
    grantMode: 'cold-pending',
    deadlineAt: 1700000000000,
    ...overrides,
  };
}

function casInput(overrides = {}) {
  return {
    attempts: 1,
    callbackResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    outerResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    expected: { txId: 'tx-1' },
    ...overrides,
  };
}

test('constants: values, immutability and 1:1 parity with the contract JSON', () => {
  assert.equal(MAX_SAFE_INT, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(DELEGATION_GRANT_MODES, { COLD_PENDING: 'cold-pending', WARM: 'warm' });
  assert.deepEqual(DELEGATION_STATES, { ACTIVATED: 'activated', ALREADY_ACTIVE: 'already-active' });
  assert.deepEqual(DELEGATION_PROOF_MODES, { VERIFIED_OWNER: 'verified-owner' });
  assert.deepEqual(FORBIDDEN_PROOF_MODES, ['name-only-unverified']);
  assert.deepEqual(FORBIDDEN_PROOF_MODES, contract.ownerProofSchema.forbiddenProofModes);
  assert.deepEqual(ROLLBACK_ACTIONS, contract.rollbackPolicy.mandatoryActions);
  assert.deepEqual(INVALIDATION_REASONS, contract.lifecycleInvalidationTriggers);
  assert.deepEqual(DIAGNOSTIC_REASON_CODES, contract.diagnosticReasonCodes);
  assert.equal(DIAGNOSTIC_REASON_CODES.length, 7);
  assert.equal(new Set(DIAGNOSTIC_REASON_CODES.map((entry) => entry.code)).size, 7);
  for (const entry of DIAGNOSTIC_REASON_CODES) {
    assert.equal(entry.audience, 'owner-only');
    assert.equal(entry.visibleToChild, false);
    assert.equal(Object.isFrozen(entry), true);
  }
  for (const frozen of [
    DELEGATION_GRANT_MODES,
    DELEGATION_STATES,
    DELEGATION_PROOF_MODES,
    FORBIDDEN_PROOF_MODES,
    ROLLBACK_ACTIONS,
    INVALIDATION_REASONS,
    DIAGNOSTIC_REASON_CODES,
  ]) {
    assert.equal(Object.isFrozen(frozen), true);
  }
});

test('isNonEmptyString: strict non-blank without surrounding whitespace', () => {
  assert.equal(isNonEmptyString('a'), true);
  assert.equal(isNonEmptyString('a b'), true);
  assert.equal(isNonEmptyString(''), false);
  assert.equal(isNonEmptyString(' '), false);
  assert.equal(isNonEmptyString(' a'), false);
  assert.equal(isNonEmptyString('a '), false);
  assert.equal(isNonEmptyString(' a '), false);
  assert.equal(isNonEmptyString('\ta'), false);
  for (const value of [null, undefined, 1, true, {}, ['a'], 'a'.repeat(0)]) {
    assert.equal(isNonEmptyString(value), false);
  }
});

test('isNonEmptyExactString: non-blank, exact (never trimmed or normalized)', () => {
  assert.equal(isNonEmptyExactString('a'), true);
  assert.equal(isNonEmptyExactString(' a '), true);
  assert.equal(isNonEmptyExactString('a b'), true);
  assert.equal(isNonEmptyExactString(''), false);
  assert.equal(isNonEmptyExactString('   '), false);
  assert.equal(isNonEmptyExactString('\t\n'), false);
  for (const value of [null, undefined, 1, true, {}, ['a']]) {
    assert.equal(isNonEmptyExactString(value), false);
  }
});

test('isSafeNonNegInt / isSafePosInt: numbers only, no coercion', () => {
  assert.equal(isSafeNonNegInt(0), true);
  assert.equal(isSafeNonNegInt(1), true);
  assert.equal(isSafeNonNegInt(MAX_SAFE_INT), true);
  assert.equal(isSafeNonNegInt(-1), false);
  assert.equal(isSafeNonNegInt(1.5), false);
  assert.equal(isSafeNonNegInt(NaN), false);
  assert.equal(isSafeNonNegInt(Infinity), false);
  assert.equal(isSafeNonNegInt(MAX_SAFE_INT + 1), false);
  assert.equal(isSafeNonNegInt('1'), false);
  assert.equal(isSafeNonNegInt('gen-1'), false);
  assert.equal(isSafeNonNegInt(1n), false);
  assert.equal(isSafeNonNegInt(null), false);
  assert.equal(isSafeNonNegInt(undefined), false);
  assert.equal(isSafeNonNegInt(true), false);

  assert.equal(isSafePosInt(1), true);
  assert.equal(isSafePosInt(MAX_SAFE_INT), true);
  assert.equal(isSafePosInt(0), false);
  assert.equal(isSafePosInt(-1), false);
  assert.equal(isSafePosInt('1'), false);
  assert.equal(isSafePosInt(NaN), false);
  assert.equal(isSafePosInt(2.5), false);
  assert.equal(isSafePosInt(undefined), false);
});

test('isValidGenerationOrNull', () => {
  assert.equal(isValidGenerationOrNull(null), true);
  assert.equal(isValidGenerationOrNull(0), true);
  assert.equal(isValidGenerationOrNull(MAX_SAFE_INT), true);
  assert.equal(isValidGenerationOrNull(-1), false);
  assert.equal(isValidGenerationOrNull(1.5), false);
  assert.equal(isValidGenerationOrNull(NaN), false);
  assert.equal(isValidGenerationOrNull('1'), false);
  assert.equal(isValidGenerationOrNull('gen-1'), false);
  assert.equal(isValidGenerationOrNull(undefined), false);
  assert.equal(isValidGenerationOrNull(MAX_SAFE_INT + 1), false);
});

test('deriveGrantMode: derivation from generation and cold/warm mismatch rejection', () => {
  assert.equal(deriveGrantMode({ generation: null }), 'cold-pending');
  assert.equal(deriveGrantMode({ generation: 0 }), 'warm');
  assert.equal(deriveGrantMode({ generation: 3 }), 'warm');
  assert.equal(deriveGrantMode({ generation: null, grantMode: 'cold-pending' }), 'cold-pending');
  assert.equal(deriveGrantMode({ generation: 2, grantMode: 'warm' }), 'warm');

  // cold/warm mismatches
  assert.equal(deriveGrantMode({ generation: null, grantMode: 'warm' }), null);
  assert.equal(deriveGrantMode({ generation: 2, grantMode: 'cold-pending' }), null);
  assert.equal(deriveGrantMode({ generation: 2, grantMode: 'unknown' }), null);
  assert.equal(deriveGrantMode({ generation: 2, grantMode: true }), null);

  // invalid generations
  assert.equal(deriveGrantMode({ generation: '1' }), null);
  assert.equal(deriveGrantMode({ generation: 'gen-1' }), null);
  assert.equal(deriveGrantMode({ generation: -1 }), null);
  assert.equal(deriveGrantMode({ generation: 1.5 }), null);
  assert.equal(deriveGrantMode({ generation: NaN }), null);
  assert.equal(deriveGrantMode({ generation: Infinity }), null);
  assert.equal(deriveGrantMode({ generation: undefined }), null);
  assert.equal(deriveGrantMode({ generation: MAX_SAFE_INT + 1 }), null);

  for (const value of [null, undefined, 'grant', 1, [], true]) {
    assert.equal(deriveGrantMode(value), null);
  }
});

test('hasSessionAllowlistProperty: own or inherited key, even undefined; fail-closed on throw', () => {
  assert.equal(hasSessionAllowlistProperty({}), false);
  assert.equal(hasSessionAllowlistProperty({ other: 1 }), false);
  assert.equal(hasSessionAllowlistProperty({ sessionAllowlist: [] }), true);
  assert.equal(hasSessionAllowlistProperty({ sessionAllowlist: undefined }), true);
  assert.equal(hasSessionAllowlistProperty(Object.create({ sessionAllowlist: [] })), true);
  assert.equal(hasSessionAllowlistProperty(Object.create({ sessionAllowlist: undefined })), true);
  const defined = {};
  Object.defineProperty(defined, 'sessionAllowlist', { value: undefined, enumerable: false });
  assert.equal(hasSessionAllowlistProperty(defined), true);
  for (const value of [null, undefined, 'x', 1, true]) {
    assert.equal(hasSessionAllowlistProperty(value), false);
  }
  const throwing = new Proxy({}, {
    has() {
      throw new Error('boom');
    },
  });
  assert.equal(hasSessionAllowlistProperty(throwing), true);
});

test('validateStrictDelegatedRecord: positive cases', () => {
  assert.deepEqual(validateStrictDelegatedRecord(baseRecord()), { ok: true });
  assert.deepEqual(
    validateStrictDelegatedRecord(baseRecord(), { recordVersion: 'rv-1', connectionKey: 'conn-1' }),
    { ok: true },
  );
  // governance 'allow' can come from expected (record has none)
  assert.deepEqual(
    validateStrictDelegatedRecord(baseRecord({ governance: undefined }), { governance: 'allow' }),
    { ok: true },
  );
  // record.key is accepted as the connection key equivalent
  assert.deepEqual(
    validateStrictDelegatedRecord(baseRecord({ connectionKey: undefined, key: 'conn-1' }), { connectionKey: 'conn-1' }),
    { ok: true },
  );
  // record.connectionKey alone is accepted
  assert.deepEqual(
    validateStrictDelegatedRecord(baseRecord(), { connectionKey: 'conn-1' }),
    { ok: true },
  );
  // governance requirement explicitly disabled
  assert.deepEqual(
    validateStrictDelegatedRecord(baseRecord({ governance: undefined }), { requireGovernanceAllow: false }),
    { ok: true },
  );
  // record.key match wins when connectionKey disagrees (documented OR semantics)
  assert.deepEqual(
    validateStrictDelegatedRecord(
      baseRecord({ connectionKey: 'conn-other', key: 'conn-1' }),
      { connectionKey: 'conn-1' },
    ),
    { ok: true },
  );
});

test('validateStrictDelegatedRecord: negative cases', () => {
  for (const record of [null, undefined, 'record', 1, [], true]) {
    const result = validateStrictDelegatedRecord(record);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid-input');
    assert.equal(typeof result.reason, 'string');
  }
  assert.equal(validateStrictDelegatedRecord(baseRecord(), null).ok, false);

  for (const enabled of [false, undefined, 'true', 1, null]) {
    const result = validateStrictDelegatedRecord(baseRecord({ enabled }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'not-visible');
  }

  for (const injectionMode of ['eager', 'lazy', undefined, null, 'SESSION']) {
    const result = validateStrictDelegatedRecord(baseRecord({ injectionMode }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'mode-incompatible');
    assert.equal(result.reason, 'session-mode-required');
  }

  // own sessionAllowlist (even undefined) rejects as mode-incompatible
  for (const record of [
    baseRecord({ sessionAllowlist: [] }),
    baseRecord({ sessionAllowlist: undefined }),
    Object.assign(Object.create({ sessionAllowlist: undefined }), baseRecord()),
  ]) {
    const result = validateStrictDelegatedRecord(record);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'mode-incompatible');
    assert.equal(result.reason, 'session-allowlist-present');
  }

  // stdio restrictions: record flag or expected flag
  assert.equal(validateStrictDelegatedRecord(baseRecord({ stdioRestricted: true })).code, 'policy-denied');
  assert.equal(validateStrictDelegatedRecord(baseRecord(), { stdioRestricted: true }).code, 'policy-denied');
  assert.equal(validateStrictDelegatedRecord(baseRecord({ stdioRestricted: false })).ok, true);

  // explicit recordVersion: missing / blank / wrong type never falls back to the request version
  for (const recordVersion of [undefined, null, '', '   ', 1, ' rv-1 ', 'rv-2']) {
    const result = validateStrictDelegatedRecord(baseRecord({ recordVersion }), { recordVersion: 'rv-1' });
    assert.equal(result.ok, false);
  }
  assert.equal(
    validateStrictDelegatedRecord(baseRecord({ recordVersion: ' rv-1 ' }), { recordVersion: 'rv-1' }).reason,
    'record-version-mismatch',
  );
  const missingVersion = validateStrictDelegatedRecord(baseRecord({ recordVersion: undefined }), { recordVersion: 'rv-1' });
  assert.equal(missingVersion.code, 'invalid-input');
  assert.equal(missingVersion.reason, 'record-version-missing');

  // connectionKey mismatch
  const wrongKey = validateStrictDelegatedRecord(baseRecord(), { connectionKey: 'conn-2' });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.code, 'scope-invalid');

  // governance: unknown / missing / deny / truthy non-'allow' all rejected
  for (const governance of [undefined, 'unknown', 'deny', true, 'ALLOW', 'Allow']) {
    const record = baseRecord({ governance });
    const result = validateStrictDelegatedRecord(record);
    assert.equal(result.ok, false, `governance=${String(governance)} should fail`);
    assert.equal(result.code, 'policy-denied');
    assert.equal(result.reason, 'governance-denied-or-unknown');
  }
  // explicit expected 'allow' is sufficient
  assert.equal(
    validateStrictDelegatedRecord(baseRecord({ governance: 'unknown' }), { governance: 'allow' }).ok,
    true,
  );

  // throwing getter never escapes
  const throwing = {
    ...baseRecord(),
    get recordVersion() {
      throw new Error('boom');
    },
  };
  const result = validateStrictDelegatedRecord(throwing);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid-input');
});

test('owner proof entry: valid entries normalize to frozen copies', () => {
  const entry = baseProof();
  const result = validateOwnerProofEntry(entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.entry, entry);
  assert.equal(Object.isFrozen(result.entry), true);
  assert.notEqual(result.entry, entry);
  assert.notEqual(result.entry.generation, undefined);

  const normalized = normalizeOwnerProofEntry(entry);
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.entry, entry);
  assert.equal(Object.isFrozen(normalized.entry), true);

  // generation 0 is a valid generation
  assert.equal(validateOwnerProofEntry(baseProof({ generation: 0 })).ok, true);

  // Number('1') is a number and equals 1 (only string '1' is the masquerade to reject)
  assert.equal(validateOwnerProofEntry(baseProof({ generation: Number('1'), expectedWakeGeneration: undefined })).ok, true);

  // all expectations matching
  const expected = {
    connectionKey: 'conn-1',
    publicName: 'tool_a',
    generation: 2,
    registrationIdentity: 'reg-a',
  };
  assert.equal(validateOwnerProofEntry(entry, expected).ok, true);

  // provenance fields pass through and are validated even without cold mode
  const cold = validateOwnerProofEntry(coldProof());
  assert.equal(cold.ok, true);
  assert.deepEqual(cold.entry, coldProof());
});

test('owner proof entry: strict schema negatives', () => {
  for (const entry of [null, undefined, 'proof', 1, [], true]) {
    const result = validateOwnerProofEntry(entry);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'owner-proof-unavailable');
  }

  // generation must be a non-negative safe integer; string/float/NaN/negative rejected
  for (const generation of ['2', 'gen-1', '1', -1, 1.5, NaN, Infinity, MAX_SAFE_INT + 1, null, undefined, 2n]) {
    const result = validateOwnerProofEntry(baseProof({ generation }));
    assert.equal(result.ok, false, `generation=${String(generation)} should fail`);
    assert.equal(result.code, 'owner-proof-unavailable');
    assert.equal(result.reason, 'generation-invalid');
  }

  // forbidden and missing proof modes
  const forbidden = validateOwnerProofEntry(baseProof({ proofMode: 'name-only-unverified' }));
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.reason, 'proof-mode-forbidden');
  assert.equal(validateOwnerProofEntry(baseProof({ proofMode: undefined })).reason, 'proof-mode-missing');
  assert.equal(validateOwnerProofEntry(baseProof({ proofMode: 'verified-owner ' })).reason, 'proof-mode-invalid');

  // required strings
  assert.equal(validateOwnerProofEntry(baseProof({ connectionKey: '' })).reason, 'connection-key-invalid');
  assert.equal(validateOwnerProofEntry(baseProof({ connectionKey: '   ' })).reason, 'connection-key-invalid');
  assert.equal(validateOwnerProofEntry(baseProof({ connectionKey: 1 })).reason, 'connection-key-invalid');
  assert.equal(validateOwnerProofEntry(baseProof({ publicName: undefined })).reason, 'public-name-invalid');
  assert.equal(validateOwnerProofEntry(baseProof({ publicName: '   ' })).reason, 'public-name-invalid');
  assert.equal(
    validateOwnerProofEntry(baseProof({ registrationIdentity: undefined })).reason,
    'registration-identity-invalid',
  );
  assert.equal(
    validateOwnerProofEntry(baseProof({ registrationIdentity: '' })).reason,
    'registration-identity-invalid',
  );

  // extra field rejected (additionalProperties: false)
  assert.equal(
    validateOwnerProofEntry({ ...baseProof(), extra: 'x' }).reason,
    'entry-extra-property:extra',
  );
  assert.equal(
    validateOwnerProofEntry({ ...baseProof(), wakeProvenance: { wakeTicketId: 'wake-1' } }).ok,
    false,
  );

  // expected mismatches
  assert.equal(validateOwnerProofEntry(baseProof(), { connectionKey: 'conn-2' }).reason, 'connection-key-mismatch');
  assert.equal(validateOwnerProofEntry(baseProof(), { publicName: 'tool_b' }).reason, 'public-name-mismatch');
  assert.equal(validateOwnerProofEntry(baseProof(), { generation: 3 }).reason, 'generation-mismatch');
  assert.equal(validateOwnerProofEntry(baseProof(), { generation: '2' }).ok, false);
  assert.equal(
    validateOwnerProofEntry(baseProof(), { registrationIdentity: 'reg-b' }).reason,
    'registration-identity-mismatch',
  );

  // wakeTicketId must be strict non-blank without surrounding whitespace when present
  assert.equal(validateOwnerProofEntry(coldProof({ wakeTicketId: ' wake-1' })).reason, 'wake-ticket-id-invalid');
  assert.equal(validateOwnerProofEntry(coldProof({ wakeTicketId: '' })).reason, 'wake-ticket-id-invalid');
  assert.equal(
    validateOwnerProofEntry(coldProof({ expectedWakeGeneration: 3 })).reason,
    'expected-wake-generation-invalid',
  );
  assert.equal(validateOwnerProofEntry(coldProof({ provenanceVerified: 'true' })).reason, 'provenance-verified-invalid');
});

test('owner proof entry: cold provenance requirements', () => {
  const coldExpected = { cold: true, wakeTicketId: 'wake-1', expectedWakeGeneration: 2 };
  const ok = validateOwnerProofEntry(coldProof(), coldExpected);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.entry, coldProof());

  assert.equal(validateOwnerProofEntry(coldProof(), { requireProvenance: true, wakeTicketId: 'wake-1', expectedWakeGeneration: 2 }).ok, true);

  // missing provenance
  assert.equal(validateOwnerProofEntry(baseProof(), coldExpected).reason, 'wake-ticket-id-missing');

  // different ticket, same generation (异票同代次) rejected
  const otherTicket = validateOwnerProofEntry(coldProof({ wakeTicketId: 'wake-2' }), coldExpected);
  assert.equal(otherTicket.ok, false);
  assert.equal(otherTicket.reason, 'wake-ticket-mismatch');

  // generation does not match expected wake generation
  assert.equal(
    validateOwnerProofEntry(coldProof(), { cold: true, wakeTicketId: 'wake-1', expectedWakeGeneration: 3 }).reason,
    'expected-wake-generation-mismatch',
  );

  // provenanceVerified must be strictly true
  for (const provenanceVerified of [false, 'true', 1, undefined]) {
    const result = validateOwnerProofEntry(coldProof({ provenanceVerified }), coldExpected);
    assert.equal(result.ok, false, `provenanceVerified=${String(provenanceVerified)} should fail`);
  }

  // missing / invalid expected wake ticket fails closed
  assert.equal(validateOwnerProofEntry(coldProof(), { cold: true }).reason, 'expected-wake-ticket-id-invalid');
  assert.equal(
    validateOwnerProofEntry(coldProof(), { cold: true, wakeTicketId: 'wake-1', expectedWakeGeneration: '2' }).reason,
    'expected-wake-generation-invalid',
  );
});

test('owner proof map: positive cases and frozen entries', () => {
  const proofA = baseProof();
  const proofB = baseProof({ publicName: 'tool_b', registrationIdentity: 'reg-b' });
  const result = validateOwnerProofMap(
    { tool_a: proofA, tool_b: proofB },
    { publicNames: ['tool_a', 'tool_b'], connectionKey: 'conn-1', generation: 2 },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.entries, { tool_a: proofA, tool_b: proofB });
  assert.equal(Object.isFrozen(result.entries), true);
  assert.equal(Object.isFrozen(result.entries.tool_a), true);
  assert.equal(Object.isFrozen(result.entries.tool_b), true);

  // Map input
  const asMap = new Map([['tool_a', proofA], ['tool_b', proofB]]);
  const mapResult = validateOwnerProofMap(asMap, { publicNames: ['tool_a', 'tool_b'] });
  assert.equal(mapResult.ok, true);
  assert.deepEqual(mapResult.entries, { tool_a: proofA, tool_b: proofB });

  // inherited extra keys are not own and do not count as extra proofs
  const inheritedExtra = Object.create({ tool_c: {} });
  inheritedExtra.tool_a = proofA;
  inheritedExtra.tool_b = proofB;
  assert.equal(validateOwnerProofMap(inheritedExtra, { publicNames: ['tool_a', 'tool_b'] }).ok, true);

  // '__proto__' as an exact own key
  const protoProof = baseProof({ publicName: '__proto__' });
  const protoMap = Object.fromEntries([['__proto__', protoProof]]);
  const protoResult = validateOwnerProofMap(protoMap, { publicNames: ['__proto__'] });
  assert.equal(protoResult.ok, true);
  assert.equal(Object.hasOwn(protoResult.entries, '__proto__'), true);
  assert.deepEqual(protoResult.entries['__proto__'], protoProof);

  // cold map with matching provenance
  const coldResult = validateOwnerProofMap(coldProofMap(), {
    publicNames: ['tool_a', 'tool_b'],
    connectionKey: 'conn-1',
    generation: 2,
    cold: true,
    wakeTicketId: 'wake-1',
    expectedWakeGeneration: 2,
  });
  assert.equal(coldResult.ok, true);
});

test('owner proof map: missing, extra, duplicate and invalid proofs', () => {
  const proofA = baseProof();
  const proofB = baseProof({ publicName: 'tool_b', registrationIdentity: 'reg-b' });

  // extra proof
  const extra = validateOwnerProofMap(
    { tool_a: proofA, tool_b: proofB, tool_c: { ...proofB, publicName: 'tool_c' } },
    { publicNames: ['tool_a', 'tool_b'] },
  );
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'owner-proof-unavailable');
  assert.equal(extra.reason, 'proof-extra');
  assert.equal(extra.publicName, 'tool_c');
  assert.equal('publicName' in extra, true);

  // missing proof
  const missing = validateOwnerProofMap({ tool_a: proofA }, { publicNames: ['tool_a', 'tool_b'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'owner-proof-unavailable');
  assert.equal(missing.reason, 'proof-missing');
  assert.equal(missing.publicName, 'tool_b');

  // missing + extra at once still reports a missing exact key
  const swapped = validateOwnerProofMap(
    { tool_a: proofA, tool_c: { ...proofB, publicName: 'tool_c' } },
    { publicNames: ['tool_a', 'tool_b'] },
  );
  assert.equal(swapped.ok, false);
  assert.equal(swapped.reason, 'proof-missing');
  assert.equal(swapped.publicName, 'tool_b');

  // inherited key never satisfies an exact own key
  const inherited = Object.create({ tool_b: proofB });
  inherited.tool_a = proofA;
  const inheritedResult = validateOwnerProofMap(inherited, { publicNames: ['tool_a', 'tool_b'] });
  assert.equal(inheritedResult.ok, false);
  assert.equal(inheritedResult.reason, 'proof-missing');
  assert.equal(inheritedResult.publicName, 'tool_b');

  // Map extra / missing
  const mapExtra = new Map([['tool_a', proofA], ['tool_b', proofB], ['tool_c', proofB]]);
  assert.equal(
    validateOwnerProofMap(mapExtra, { publicNames: ['tool_a', 'tool_b'] }).reason,
    'proof-extra',
  );
  const mapMissing = new Map([['tool_a', proofA]]);
  const mapMissingResult = validateOwnerProofMap(mapMissing, { publicNames: ['tool_a', 'tool_b'] });
  assert.equal(mapMissingResult.reason, 'proof-missing');
  assert.equal(mapMissingResult.publicName, 'tool_b');

  // invalid publicNames list
  assert.equal(validateOwnerProofMap({}, { publicNames: [] }).reason, 'public-names-invalid');
  assert.equal(validateOwnerProofMap({}, { publicNames: 'tool_a' }).reason, 'public-names-invalid');
  assert.equal(validateOwnerProofMap({}, { publicNames: ['tool_a', 'tool_a'] }).reason, 'public-names-duplicate');
  assert.equal(validateOwnerProofMap({}, { publicNames: ['   '] }).reason, 'public-names-invalid');
  assert.equal(validateOwnerProofMap(null, { publicNames: ['tool_a'] }).reason, 'proof-map-invalid');

  // entry failure carries publicName and owner-proof-unavailable code
  const badGeneration = validateOwnerProofMap(
    { tool_a: baseProof({ generation: 'gen-1' }), tool_b: proofB },
    { publicNames: ['tool_a', 'tool_b'] },
  );
  assert.equal(badGeneration.ok, false);
  assert.equal(badGeneration.code, 'owner-proof-unavailable');
  assert.equal(badGeneration.publicName, 'tool_a');
  assert.equal(badGeneration.reason, 'generation-invalid');

  // expected generation mismatch
  const generationMismatch = validateOwnerProofMap(
    { tool_a: proofA, tool_b: proofB },
    { publicNames: ['tool_a', 'tool_b'], generation: 3 },
  );
  assert.equal(generationMismatch.ok, false);
  assert.equal(generationMismatch.publicName, 'tool_a');
  assert.equal(generationMismatch.reason, 'generation-mismatch');

  // forbidden proof mode inside map
  const forbidden = validateOwnerProofMap(
    { tool_a: { ...proofA, proofMode: 'name-only-unverified' } },
    { publicNames: ['tool_a'] },
  );
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.publicName, 'tool_a');
  assert.equal(forbidden.reason, 'proof-mode-forbidden');

  // cold mode without provenance fails on the first name
  const coldMissing = validateOwnerProofMap(warmProofMap(), {
    publicNames: ['tool_a', 'tool_b'],
    cold: true,
    wakeTicketId: 'wake-1',
    expectedWakeGeneration: 2,
  });
  assert.equal(coldMissing.ok, false);
  assert.equal(coldMissing.publicName, 'tool_a');
  assert.equal(coldMissing.reason, 'wake-ticket-id-missing');
});

test('validatePositiveReceipt: only an explicit { ok: true } object is success', () => {
  assert.deepEqual(validatePositiveReceipt({ ok: true }), { ok: true });
  const receipt = {
    ok: true,
    txId: 'tx-1',
    childAgentInstanceId: 'child-1',
    mutationRevision: 5,
    generation: 0,
    grantId: 'grant-1',
    leaseId: 'lease-1',
  };
  const expected = {
    txId: 'tx-1',
    childAgentInstanceId: 'child-1',
    mutationRevision: 5,
    generation: 0,
    grantId: 'grant-1',
    leaseId: 'lease-1',
  };
  assert.deepEqual(validatePositiveReceipt(receipt, expected), { ok: true });

  // ok must be strictly true: undefined, missing, false, truthy, bare booleans all fail
  for (const ok of [undefined, false, 1, 'true', null, {}]) {
    const result = validatePositiveReceipt({ ok, txId: 'tx-1' });
    assert.equal(result.ok, false, `ok=${String(ok)} should fail`);
    assert.equal(result.code, 'sync-unverified');
  }
  for (const receipt of [true, false, null, undefined, 'ok', 1, []]) {
    assert.equal(validatePositiveReceipt(receipt).ok, false);
  }
  // ok !== false is not enough
  const okMissing = validatePositiveReceipt({ txId: 'tx-1', mutationRevision: 5 });
  assert.equal(okMissing.ok, false);
  assert.equal(okMissing.reason, 'receipt-not-positive');

  // expected undefined values are treated as unspecified
  assert.deepEqual(validatePositiveReceipt({ ok: true }, { txId: undefined }), { ok: true });

  // expected.ok must itself be true
  assert.equal(validatePositiveReceipt({ ok: true }, { ok: false }).ok, false);
  assert.deepEqual(validatePositiveReceipt({ ok: true }, { ok: true }), { ok: true });
});

test('validatePositiveReceipt: strict equality, own fields and numeric types', () => {
  const full = {
    ok: true,
    txId: 'tx-1',
    childAgentInstanceId: 'child-1',
    mutationRevision: 5,
    generation: 2,
    grantId: 'grant-1',
    leaseId: 'lease-1',
  };

  assert.equal(validatePositiveReceipt(full, { txId: 'tx-2' }).ok, false);
  assert.equal(validatePositiveReceipt(full, { mutationRevision: 6 }).ok, false);
  assert.equal(validatePositiveReceipt(full, { generation: 3 }).ok, false);
  assert.equal(validatePositiveReceipt(full, { childAgentInstanceId: 'child-2' }).ok, false);
  assert.equal(validatePositiveReceipt(full, { grantId: 'grant-2' }).ok, false);
  assert.equal(validatePositiveReceipt(full, { leaseId: 'lease-2' }).ok, false);

  // missing own field even though expected asks for it
  const { txId, ...withoutTxId } = full;
  assert.equal(txId, 'tx-1');
  assert.equal(validatePositiveReceipt(withoutTxId, { txId: 'tx-1' }).ok, false);

  // inherited field does not satisfy an exact own field
  const inherited = Object.assign(Object.create({ txId: 'tx-1' }), { ok: true, mutationRevision: 5, generation: 2 });
  const inheritedResult = validatePositiveReceipt(inherited, { txId: 'tx-1' });
  assert.equal(inheritedResult.ok, false);
  assert.match(inheritedResult.reason, /receipt-field-missing:txId/);

  // numeric fields: string masquerade, negative, NaN, float rejected on both sides
  for (const mutationRevision of ['5', -1, 5.5, NaN, Infinity, null, undefined, MAX_SAFE_INT + 1]) {
    const result = validatePositiveReceipt(
      { ...full, mutationRevision },
      { mutationRevision: 5 },
    );
    assert.equal(result.ok, false, `receipt mutationRevision=${String(mutationRevision)} should fail`);
  }
  for (const expectedRevision of ['5', -1, 5.5, NaN, undefined]) {
    const result = validatePositiveReceipt(full, { mutationRevision: expectedRevision });
    if (expectedRevision === undefined) {
      assert.equal(result.ok, true);
    } else {
      assert.equal(result.ok, false, `expected mutationRevision=${String(expectedRevision)} should fail`);
    }
  }
  for (const generation of ['2', -1, 2.5, NaN, null]) {
    const result = validatePositiveReceipt({ ...full, generation }, { generation: 2 });
    assert.equal(result.ok, false, `receipt generation=${String(generation)} should fail`);
  }
  assert.equal(validatePositiveReceipt({ ...full, generation: '2' }, { generation: '2' }).ok, false);
  assert.equal(validatePositiveReceipt({ ...full, generation: 2 }, { generation: 3 }).ok, false);
  assert.equal(validatePositiveReceipt({ ...full, generation: 0 }, { generation: 0 }).ok, true);

  // throwing getter does not escape
  const throwing = {
    ...full,
    get txId() {
      throw new Error('boom');
    },
  };
  assert.equal(validatePositiveReceipt(throwing, { txId: 'tx-1' }).ok, false);
});

test('validateCasCommitReceipt: positive case binds callback, outer receipt and revisions', () => {
  const result = validateCasCommitReceipt(casInput());
  assert.equal(result.ok, true);
  assert.equal(result.mutationRevision, 5);
  assert.equal(result.generation, 2);
  assert.equal(Object.isFrozen(result), true);

  // expected fields match both receipts (grantId/leaseId/childAgentInstanceId/txId)
  const rich = casInput({
    callbackResult: { ok: true, txId: 'tx-1', childAgentInstanceId: 'c-1', grantId: 'g-1', leaseId: 'l-1', mutationRevision: 0, generation: 0 },
    outerResult: { ok: true, txId: 'tx-1', childAgentInstanceId: 'c-1', grantId: 'g-1', leaseId: 'l-1', mutationRevision: 0, generation: 0 },
    expected: { txId: 'tx-1', childAgentInstanceId: 'c-1', grantId: 'g-1', leaseId: 'l-1', mutationRevision: 0, generation: 0 },
  });
  assert.equal(validateCasCommitReceipt(rich).ok, true);
});

test('validateCasCommitReceipt: attempts must be exactly 1 and both receipts positive', () => {
  for (const attempts of [0, 2, '1', 1.5, null, undefined, true]) {
    const result = validateCasCommitReceipt(casInput({ attempts }));
    assert.equal(result.ok, false, `attempts=${String(attempts)} should fail`);
    assert.equal(result.code, 'sync-unverified');
    assert.equal(result.reason, 'cas-attempts-not-one');
  }
  for (const input of [null, undefined, 'cas', 1, []]) {
    assert.equal(validateCasCommitReceipt(input).ok, false);
  }

  // callback receipt: ok undefined / ok !== false masquerade / bare true
  for (const callbackResult of [
    { txId: 'tx-1', mutationRevision: 5, generation: 2 },
    { ok: undefined, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    { ok: false, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    { ok: 1, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    true,
  ]) {
    assert.equal(validateCasCommitReceipt(casInput({ callbackResult })).ok, false);
  }
  for (const outerResult of [
    { txId: 'tx-1', mutationRevision: 5, generation: 2 },
    { ok: undefined, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    { ok: false, txId: 'tx-1', mutationRevision: 5, generation: 2 },
    { ok: 'true', txId: 'tx-1', mutationRevision: 5, generation: 2 },
    false,
  ]) {
    assert.equal(validateCasCommitReceipt(casInput({ outerResult })).ok, false);
  }

  // expected txId must match both receipts
  assert.equal(
    validateCasCommitReceipt(casInput({ outerResult: { ok: true, txId: 'tx-2', mutationRevision: 5, generation: 2 } })).ok,
    false,
  );
  assert.equal(
    validateCasCommitReceipt(casInput({ callbackResult: { ok: true, txId: 'tx-2', mutationRevision: 5, generation: 2 } })).ok,
    false,
  );
});

test('validateCasCommitReceipt: revisions and generations must be safe integers and agree', () => {
  // mismatched revision
  const revisionMismatch = validateCasCommitReceipt(casInput({
    outerResult: { ok: true, txId: 'tx-1', mutationRevision: 6, generation: 2 },
  }));
  assert.equal(revisionMismatch.ok, false);
  assert.equal(revisionMismatch.reason, 'cas-mutation-revision-mismatch');

  // mismatched generation
  const generationMismatch = validateCasCommitReceipt(casInput({
    outerResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation: 3 },
  }));
  assert.equal(generationMismatch.ok, false);
  assert.equal(generationMismatch.reason, 'cas-generation-mismatch');

  // missing / invalid revision on either side
  for (const mutationRevision of [undefined, null, '5', -1, 5.5, NaN]) {
    const result = validateCasCommitReceipt(casInput({
      callbackResult: { ok: true, txId: 'tx-1', mutationRevision, generation: 2 },
      outerResult: { ok: true, txId: 'tx-1', mutationRevision, generation: 2 },
    }));
    assert.equal(result.ok, false, `mutationRevision=${String(mutationRevision)} should fail`);
  }
  assert.equal(
    validateCasCommitReceipt(casInput({
      outerResult: { ok: true, txId: 'tx-1', mutationRevision: undefined, generation: 2 },
    })).ok,
    false,
  );

  // missing / invalid generation on either side
  for (const generation of [undefined, null, '2', -1, 2.5, NaN]) {
    const result = validateCasCommitReceipt(casInput({
      callbackResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation },
      outerResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation },
    }));
    assert.equal(result.ok, false, `generation=${String(generation)} should fail`);
  }
  assert.equal(
    validateCasCommitReceipt(casInput({
      callbackResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation: 2 },
      outerResult: { ok: true, txId: 'tx-1', mutationRevision: 5, generation: undefined },
    })).ok,
    false,
  );

  // expected numeric fields are validated as well
  assert.equal(validateCasCommitReceipt(casInput({ expected: { mutationRevision: '5' } })).ok, false);
  assert.equal(validateCasCommitReceipt(casInput({ expected: { generation: '2' } })).ok, false);
  assert.equal(validateCasCommitReceipt(casInput({ expected: { generation: 2 } })).ok, true);
});

test('createDelegatedReadinessProof: cold proof is frozen and complete', () => {
  const proof = createDelegatedReadinessProof(readinessInput());
  assert.equal(proof.ok, true);
  assert.equal(proof.kind, 'delegated-readiness');
  assert.equal(proof.wakeTicketId, 'wake-1');
  assert.equal(proof.expectedWakeGeneration, 2);
  assert.equal(proof.connectionKey, 'conn-1');
  assert.deepEqual(proof.publicNames, ['tool_a', 'tool_b']);
  assert.deepEqual(proof.proofByName, coldProofMap());
  assert.equal(proof.verifiedGeneration, 2);
  assert.equal(proof.grantMode, 'cold-pending');
  assert.equal(proof.deadlineAt, 1700000000000);

  assert.equal(Object.isFrozen(proof), true);
  assert.equal(Object.isFrozen(proof.publicNames), true);
  assert.equal(Object.isFrozen(proof.proofByName), true);
  assert.equal(Object.isFrozen(proof.proofByName.tool_a), true);
  assert.equal(Object.isFrozen(proof.proofByName.tool_b), true);
  assert.throws(() => {
    proof.deadlineAt = 0;
  }, TypeError);
  assert.throws(() => {
    proof.publicNames.push('tool_c');
  }, TypeError);

  // warm proof: no provenance required
  const warm = createDelegatedReadinessProof(readinessInput({
    proofByName: warmProofMap(),
    verifiedGeneration: 2,
    grantMode: 'warm',
  }));
  assert.equal(warm.ok, true);
  assert.equal(warm.kind, 'delegated-readiness');
  assert.equal(warm.grantMode, 'warm');
  assert.deepEqual(warm.proofByName, warmProofMap());
  assert.equal(Object.isFrozen(warm), true);

  // deadlineAt 0 is a valid non-negative safe integer
  assert.equal(createDelegatedReadinessProof(readinessInput({ deadlineAt: 0 })).ok, true);
});

test('createDelegatedReadinessProof: rejects cold/warm mismatch, cross-ticket proof, bad fields', () => {
  // cold mode but proofs lack provenance
  const coldMissing = createDelegatedReadinessProof(readinessInput({ proofByName: warmProofMap() }));
  assert.equal(coldMissing.ok, false);
  assert.equal(coldMissing.code, 'owner-proof-unavailable');
  assert.equal(coldMissing.reason, 'wake-ticket-id-missing');
  assert.equal(coldMissing.publicName, 'tool_a');
  assert.equal('kind' in coldMissing, false);

  // different wake ticket with the same generation (异票同代次)
  const swappedTicket = createDelegatedReadinessProof(readinessInput({
    proofByName: {
      tool_a: coldProof({ wakeTicketId: 'wake-2' }),
      tool_b: coldProof({ publicName: 'tool_b', registrationIdentity: 'reg-b', wakeTicketId: 'wake-2' }),
    },
  }));
  assert.equal(swappedTicket.ok, false);
  assert.equal(swappedTicket.code, 'owner-proof-unavailable');
  assert.equal(swappedTicket.reason, 'wake-ticket-mismatch');
  assert.equal(swappedTicket.publicName, 'tool_a');

  // verifiedGeneration must equal expectedWakeGeneration
  const generationMismatch = createDelegatedReadinessProof(readinessInput({ verifiedGeneration: 3 }));
  assert.equal(generationMismatch.ok, false);
  assert.equal(generationMismatch.code, 'stale-binding');
  assert.equal(generationMismatch.reason, 'verified-generation-mismatch');

  // cold/warm mode mismatch: grant claims cold but grantMode says warm and proofs are warm-only
  const wrongMode = createDelegatedReadinessProof(readinessInput({
    grantMode: 'warm',
    proofByName: warmProofMap(),
    expectedWakeGeneration: 2,
    verifiedGeneration: 2,
  }));
  assert.equal(wrongMode.ok, true); // warm path never accepts cold provenance claims as sufficient by itself
  // but invalid enum value is rejected outright
  for (const grantMode of ['cold', 'COLD-PENDING', '', undefined, true]) {
    const result = createDelegatedReadinessProof(readinessInput({ grantMode }));
    assert.equal(result.ok, false, `grantMode=${String(grantMode)} should fail`);
    assert.equal(result.code, 'invalid-input');
    assert.equal(result.reason, 'grant-mode-invalid');
  }

  // input field validation
  for (const bad of [
    { wakeTicketId: '' },
    { wakeTicketId: ' wake-1' },
    { wakeTicketId: undefined },
  ]) {
    const result = createDelegatedReadinessProof(readinessInput(bad));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'wake-ticket-id-invalid');
  }
  for (const expectedWakeGeneration of [-1, '2', NaN, 1.5, undefined]) {
    const result = createDelegatedReadinessProof(readinessInput({ expectedWakeGeneration }));
    assert.equal(result.ok, false, `expectedWakeGeneration=${String(expectedWakeGeneration)} should fail`);
  }
  for (const connectionKey of ['', '   ', undefined, 1]) {
    assert.equal(createDelegatedReadinessProof(readinessInput({ connectionKey })).reason, 'connection-key-invalid');
  }
  for (const publicNames of [[], 'tool_a', undefined, ['tool_a', 'tool_a']]) {
    const result = createDelegatedReadinessProof(readinessInput({ publicNames }));
    assert.equal(result.ok, false, `publicNames=${JSON.stringify(publicNames)} should fail`);
  }
  for (const deadlineAt of [-1, NaN, Infinity, '1700000000000', undefined]) {
    const result = createDelegatedReadinessProof(readinessInput({ deadlineAt }));
    assert.equal(result.ok, false, `deadlineAt=${String(deadlineAt)} should fail`);
    assert.equal(result.reason, 'deadline-invalid');
  }
  for (const input of [null, undefined, 'readiness', 1, []]) {
    assert.equal(createDelegatedReadinessProof(input).ok, false);
  }

  // extra proof not requested
  const extra = createDelegatedReadinessProof(readinessInput({
    proofByName: {
      ...coldProofMap(),
      tool_c: coldProof({ publicName: 'tool_c', registrationIdentity: 'reg-c' }),
    },
  }));
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'owner-proof-unavailable');
  assert.equal(extra.reason, 'proof-extra');
  assert.equal(extra.publicName, 'tool_c');

  // missing proof for a requested public name
  const missing = createDelegatedReadinessProof(readinessInput({
    proofByName: { tool_a: coldProof() },
  }));
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'proof-missing');
  assert.equal(missing.publicName, 'tool_b');

  // entry generation differs from expectedWakeGeneration
  const entryGeneration = createDelegatedReadinessProof(readinessInput({
    proofByName: {
      tool_a: coldProof({ generation: 3, expectedWakeGeneration: 3 }),
      tool_b: coldProof({ publicName: 'tool_b', registrationIdentity: 'reg-b' }),
    },
  }));
  assert.equal(entryGeneration.ok, false);
  assert.equal(entryGeneration.code, 'owner-proof-unavailable');
  assert.equal(entryGeneration.publicName, 'tool_a');
});

test('validatePositiveReceipt catches throwing ok getter', () => {
  const receipt = Object.defineProperty({}, 'ok', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  const res = validatePositiveReceipt(receipt, { txId: 'tx-1' });
  assert.deepEqual(res, { ok: false, code: 'sync-unverified', reason: 'receipt-unreadable' });
});

test('validatePositiveReceipt rejects inherited ok: true', () => {
  const receipt = Object.create({ ok: true });
  receipt.txId = 'tx-1';
  const res = validatePositiveReceipt(receipt, { txId: 'tx-1' });
  assert.deepEqual(res, { ok: false, code: 'sync-unverified', reason: 'receipt-not-positive' });
});
