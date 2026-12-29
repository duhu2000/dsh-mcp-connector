/**
 * Shared session-grant orchestration core.
 *
 * The grant policy is fixed by the assembly closure that calls
 * `createSessionGrantCore({ policy })`; request fields never choose it.
 * Two assemblies exist:
 *
 * - `manual`: the existing user-initiated routes (Web single-tool grant and
 *   `/mcp add`). Their legacy checks, ordering, events and HTTP/result semantics
 *   live in the adapters; this core only sequences capture → planWake → wake →
 *   recheck → commit. Hooks that return a plain value are chained synchronously
 *   (no gratuitous microtask yields); a thenable is awaited only when a hook
 *   actually returns one.
 * - `delegated`: strictly validated host-issued delegation. Before any wake the
 *   strict baseline validator runs, and commit must synchronously invoke
 *   `recheckUnderCas(freshBaseline)` against the pre-wake baseline. A conflict
 *   rejects immediately; the core never re-reads a newer version and retries.
 *
 * Delegated generation model:
 * - The raw `grant.generation` is either `null` (cold-pending, awaiting first
 *   binding) or a non-negative safe integer (warm). `deriveGrantMode(grant)`
 *   derives and cross-checks `grantMode`.
 * - Before wake: warm grants must carry a per-publicName owner-proof map
 *   (`proofByName`) validated with `validateOwnerProofMap`; cold-pending grants
 *   are allowed to lack pre-registration proofs entirely.
 * - After wake: `wakeDelegated()` returns a frozen readiness proof
 *   (`readinessProof`, `kind: 'delegated-readiness'`) with its own per-name
 *   `proofByName`. Cold-pending additionally requires provenance
 *   (`cold: true`, `wakeTicketId`, `expectedWakeGeneration`,
 *   `provenanceVerified === true` on every name).
 * - In CAS, the only permitted mutation is the one-time cold binding:
 *   `grant.generation: null` (cold-pending) → verified non-negative safe integer
 *   equal to `expectedWakeGeneration`, matched by `proofByName`. Every other
 *   field (both Agent instance IDs, task, workspace, recordVersion, revision,
 *   host/plugin epoch, expiresAt, publicNames, connectionKey, ...) must stay
 *   strictly equal.
 *
 * Adapter protocol:
 *   capture(request)            -> baseline | failure   (value or thenable)
 *   planWake(baseline)          -> 'skip' | 'wake'
 *   wake(baseline, plan)        -> { ok: true, evidence? } | failure
 *   recheck(checked, evidence, phase) -> checked | failure   (phase: 'post-wake' | 'pre-commit')
 *   commit(checked, recheckUnderCas)  -> { ok: true, state, mutationRevision, nextInferenceBoundary, ...extra } | failure
 *
 * A failure is `{ ok: false, code, committed?, partial?, rollbackConfirmed?, ...extra }`.
 * The core fills `stage`, `code`, `committed` and `partial` while preserving
 * adapter extras (legacy `response`, slash-command `failed`/`terminal`, ...).
 */

import {
  DELEGATION_GRANT_MODES,
  DELEGATION_STATES,
  deriveGrantMode,
  isNonEmptyExactString,
  isNonEmptyString,
  isSafeNonNegInt,
  isValidGenerationOrNull,
  validateOwnerProofMap,
  validateStrictDelegatedRecord,
} from './delegation-contract.js';

const INTERNAL_CODES = new Set([
  'invalid-input',
  'agent-unavailable',
  'not-visible',
  'mode-incompatible',
  'policy-denied',
  'scope-invalid',
  'authority-invalid',
  'owner-proof-unavailable',
  'wake-failed',
  'stale-binding',
  'revision-conflict',
  'sync-unverified',
]);

const REQUEST_MODEL_RECIPIENT_FIELDS = [
  'childSessionId',
  'childAgentInstanceId',
  'parentSessionId',
  'parentTaskId',
  'modelChildSessionId',
  'selectedChildSessionId',
  'targetSessionId',
  'targetAgentId',
  'recipient',
  'recipientChildSessionId',
  'recipientAgentInstanceId',
  'agentId',
  'agentInstanceId',
  'delegateTo',
  'child',
];

const REQUEST_UNTRUSTED_GRANT_FIELDS = ['grant', 'grantRecord', 'delegationGrant'];

const GRANT_BINDING_FIELDS = [
  'ownerPrincipalId',
  'workspaceId',
  'parentSessionId',
  'parentTaskId',
  'childSessionId',
  'parentAgentInstanceId',
  'childAgentInstanceId',
  'connectionKey',
  'recordVersion',
];

const GRANT_ID_FIELDS = ['grantId', ...GRANT_BINDING_FIELDS];

const PROOF_COMPARE_FIELDS = ['connectionKey', 'generation', 'publicName', 'registrationIdentity'];

function validOpaqueId(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeIntegerAtLeast(value, minimum) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function strictFailure(code, reason) {
  return { ok: false, code, reason };
}

function capabilityFailure(capabilities) {
  if (!capabilities || typeof capabilities !== 'object' || capabilities.trustedDelegation !== true) {
    return strictFailure('policy-denied', 'trusted-delegation-unavailable');
  }
  if (typeof capabilities.getRegistrationOwner !== 'function') {
    return strictFailure('owner-proof-unavailable', 'registration-owner-query-unavailable');
  }
  return null;
}

function hasSessionAllowlistProperty(record) {
  if (!record || typeof record !== 'object') return false;
  try {
    return 'sessionAllowlist' in record || Object.hasOwn(record, 'sessionAllowlist');
  } catch {
    return true;
  }
}

function validateScopeNames(publicNames) {
  if (!Array.isArray(publicNames) || publicNames.length === 0) {
    return strictFailure('scope-invalid', 'public-names-empty-or-invalid');
  }
  for (const name of publicNames) {
    if (!validOpaqueId(name)) return strictFailure('scope-invalid', 'public-name-not-exact');
  }
  if (new Set(publicNames).size !== publicNames.length) {
    return strictFailure('scope-invalid', 'public-names-duplicate');
  }
  return null;
}

function governanceAllowed(policy, baseline) {
  const governance = firstDefined(policy?.governance, baseline?.governance);
  if (governance === true) return true;
  if (governance && typeof governance === 'object' && !Array.isArray(governance)) {
    return governance.allowed === true && governance.denied !== true;
  }
  return false;
}

function stdioAllowed(policy, baseline) {
  if (policy?.stdioAllowed !== undefined) return policy.stdioAllowed === true;
  if (baseline?.stdioAllowed !== undefined) return baseline.stdioAllowed === true;
  if (policy?.stdioRestrictions !== undefined) return policy.stdioRestrictions === false;
  if (baseline?.stdioRestrictions !== undefined) return baseline.stdioRestrictions === false;
  return false;
}

function readOnlyAllowed(policy, baseline) {
  return firstDefined(policy?.readOnly, baseline?.readOnly) === true;
}

/**
 * Validate a delegated grant baseline against the Host facts observed before
 * any wake (default), or the fresh facts observed after wake when the core
 * passes internal `phase`/readiness options. Pure and synchronous. Returns
 * `{ ok: true }` or `{ ok: false, code, reason }`.
 *
 * The baseline shape is:
 * {
 *   provenance: { trusted: true, source: 'host-user-ui', channel?: 'host-user-ui',
 *                 prompt?: false, toolResult?: false },
 *   caller: { role: 'host' | 'parent', identitySource?: 'host', modelSelected?: false },
 *   grantAuthoritative: true,
 *   grant: { grantId, ownerPrincipalId, workspaceId, parentSessionId, parentTaskId,
 *            childSessionId, parentAgentInstanceId, childAgentInstanceId,
 *            connectionKey, publicNames, issuedAt, expiresAt, recordVersion,
 *            expectedRevision, generation: null | non-negative safe integer,
 *            grantMode?: 'cold-pending' | 'warm', maxUses, delegatable: false,
 *            replayable: false, issuer: 'host-user-ui' },
 *   snapshot: { ownerPrincipalId, workspaceId, parentSessionId, parentTaskId,
 *               childSessionId, parentAgentInstanceId, childAgentInstanceId,
 *               connectionKey, registrationIdentity?, recordVersion,
 *               expectedRevision, generation: null | non-negative safe integer,
 *               hostEpoch?, pluginEpoch?, revoked: false, taskLive: true, uses },
 *   membership: { workspaceId, member: true },
 *   record: strict delegated record: { key/connectionKey, enabled: true,
 *           injectionMode: 'session', recordVersion, governance: 'allow',
 *           no stdioRestricted }
 *   proofByName: { [publicName]: { connectionKey, generation, publicName,
 *                 proofMode: 'verified-owner', registrationIdentity } }
 *                 // required for warm grants before wake; cold-pending may omit it
 *   policy: { governance: true | { allowed: true }, readOnly: true, stdioAllowed: true },
 *   verifiedGeneration?: number // post-wake cold binding (fresh baseline only)
 *   observedPublicNames?: string[],
 *   now?: number,
 * }
 *
 * Names and opaque identifiers are compared verbatim: nothing is trimmed,
 * expanded, substituted or resolved through aliases.
 */
export function validateStrictDelegationBaseline(baseline, options = {}) {
  try {
    return validateDelegatedBaselineFacts(baseline, options);
  } catch {
    return strictFailure('authority-invalid', 'baseline-unreadable');
  }
}

function validateDelegatedBaselineFacts(baseline, options) {
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return strictFailure('invalid-input', 'baseline-invalid');
  }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const phase = opts.phase === 'post-wake' ? 'post-wake' : 'before-wake';
  const originalGrantMode = opts.originalGrantMode === DELEGATION_GRANT_MODES.COLD_PENDING
    || opts.originalGrantMode === DELEGATION_GRANT_MODES.WARM
    ? opts.originalGrantMode
    : null;
  const readiness = opts.readiness && typeof opts.readiness === 'object' ? opts.readiness : null;

  const capability = capabilityFailure(opts.capabilities);
  if (opts.capabilities !== undefined && capability) return capability;

  const request = opts.request;
  if (request !== undefined) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return strictFailure('invalid-input', 'request-invalid');
    }
    if (request.kind !== 'delegated') {
      return strictFailure('invalid-input', 'request-kind-not-delegated');
    }
    const requestSource = firstDefined(
      request.source,
      request.trustedSource,
      request.channel,
      request.origin,
      request.from,
    );
    if (requestSource !== undefined && requestSource !== 'host-user-ui') {
      return strictFailure('authority-invalid', 'untrusted-source');
    }
    if (request.prompt === true || request.promptGrant === true || request.fromPrompt === true
      || request.via === 'prompt') {
      return strictFailure('authority-invalid', 'prompt-grant');
    }
    if (request.toolResult === true || request.toolResultGrant === true || request.fromToolResult === true
      || request.via === 'tool-result' || request.via === 'tool_result') {
      return strictFailure('authority-invalid', 'tool-result-grant');
    }
    for (const field of REQUEST_MODEL_RECIPIENT_FIELDS) {
      if (Object.hasOwn(request, field) && request[field] !== undefined) {
        return strictFailure('authority-invalid', 'model-supplied-recipient');
      }
    }
    for (const field of REQUEST_UNTRUSTED_GRANT_FIELDS) {
      if (Object.hasOwn(request, field) && request[field] !== undefined) {
        return strictFailure('authority-invalid', 'model-supplied-grant');
      }
    }
  }

  const provenance = baseline.provenance;
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
    return strictFailure('authority-invalid', 'trusted-source-missing');
  }
  if (provenance.trusted !== true || provenance.source !== 'host-user-ui') {
    return strictFailure('authority-invalid', 'untrusted-source');
  }
  if (provenance.channel !== undefined && provenance.channel !== 'host-user-ui') {
    return strictFailure('authority-invalid', 'untrusted-source');
  }
  if (provenance.prompt === true || provenance.promptGrant === true || provenance.fromPrompt === true
    || provenance.via === 'prompt') {
    return strictFailure('authority-invalid', 'prompt-grant');
  }
  if (provenance.toolResult === true || provenance.toolResultGrant === true
    || provenance.fromToolResult === true
    || provenance.via === 'tool-result' || provenance.via === 'tool_result') {
    return strictFailure('authority-invalid', 'tool-result-grant');
  }
  if (baseline.prompt === true || baseline.fromPrompt === true || baseline.promptGrant === true) {
    return strictFailure('authority-invalid', 'prompt-grant');
  }
  if (baseline.toolResult === true || baseline.fromToolResult === true || baseline.toolResultGrant === true) {
    return strictFailure('authority-invalid', 'tool-result-grant');
  }

  const caller = baseline.caller;
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) {
    return strictFailure('authority-invalid', 'caller-context-untrusted');
  }
  const identitySource = firstDefined(caller.identitySource, baseline.identitySource, provenance.identitySource);
  if (identitySource !== undefined && identitySource !== 'host') {
    if (identitySource === 'parentSession' || identitySource === 'parent-session'
      || identitySource === 'same-cwd' || identitySource === 'sameCwd' || identitySource === 'cwd') {
      return strictFailure('authority-invalid', 'parent-session-or-cwd-not-authority');
    }
    return strictFailure('authority-invalid', 'caller-identity-source-untrusted');
  }
  if (caller.modelSelected === true || caller.recipientSource === 'model') {
    return strictFailure('authority-invalid', 'model-supplied-recipient');
  }
  if (caller.role === 'child') return strictFailure('policy-denied', 'subdelegation-forbidden');
  if (caller.role !== 'host' && caller.role !== 'parent') {
    return strictFailure('authority-invalid', 'caller-role-untrusted');
  }

  const grant = baseline.grant;
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
    return strictFailure('invalid-input', 'grant-missing');
  }
  if (baseline.grantAuthoritative !== true) {
    return strictFailure('authority-invalid', 'grant-not-authoritative');
  }
  if (grant.issuer !== 'host-user-ui') {
    return strictFailure('authority-invalid', 'issuer-not-host-user-ui');
  }
  for (const field of GRANT_ID_FIELDS) {
    if (!validOpaqueId(grant[field])) {
      return strictFailure('invalid-input', `grant-field-invalid:${field}`);
    }
  }
  if (!isValidGenerationOrNull(grant.generation)) {
    return strictFailure('invalid-input', 'grant-field-invalid:generation');
  }
  const derivedGrantMode = deriveGrantMode(grant);
  if (derivedGrantMode === null) {
    return strictFailure('invalid-input', 'grant-field-invalid:grantMode');
  }
  if (originalGrantMode === DELEGATION_GRANT_MODES.WARM
    && derivedGrantMode !== DELEGATION_GRANT_MODES.WARM) {
    return strictFailure('stale-binding', 'grant-generation-downgraded');
  }
  if (originalGrantMode === DELEGATION_GRANT_MODES.COLD_PENDING
    && phase === 'before-wake' && derivedGrantMode !== DELEGATION_GRANT_MODES.COLD_PENDING) {
    return strictFailure('stale-binding', 'grant-generation-unexpected');
  }

  const scopeError = validateScopeNames(grant.publicNames);
  if (scopeError) return scopeError;
  if (!isFiniteNumber(grant.issuedAt) || !isFiniteNumber(grant.expiresAt)) {
    return strictFailure('invalid-input', 'grant-validity-window-invalid');
  }
  if (!isSafeIntegerAtLeast(grant.expectedRevision, 0)) {
    return strictFailure('invalid-input', 'grant-expected-revision-invalid');
  }
  if (!isSafeIntegerAtLeast(grant.maxUses, 1)) {
    return strictFailure('invalid-input', 'grant-max-uses-invalid');
  }
  if (grant.delegatable !== false) {
    return strictFailure('policy-denied', 'subdelegation-forbidden');
  }
  if (grant.replayable !== false) {
    return strictFailure('policy-denied', 'replay-forbidden');
  }

  const snapshot = baseline.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return strictFailure('invalid-input', 'snapshot-missing');
  }
  for (const field of GRANT_BINDING_FIELDS) {
    if (!validOpaqueId(snapshot[field])) {
      return strictFailure('invalid-input', `snapshot-field-invalid:${field}`);
    }
  }
  if (!isValidGenerationOrNull(snapshot.generation)) {
    return strictFailure('invalid-input', 'snapshot-field-invalid:generation');
  }
  if (snapshot.hostEpoch !== undefined && !validOpaqueId(snapshot.hostEpoch)) {
    return strictFailure('invalid-input', 'snapshot-field-invalid:hostEpoch');
  }
  if (snapshot.pluginEpoch !== undefined && !validOpaqueId(snapshot.pluginEpoch)) {
    return strictFailure('invalid-input', 'snapshot-field-invalid:pluginEpoch');
  }
  if (snapshot.registrationIdentity !== undefined && snapshot.registrationIdentity !== null
    && !validOpaqueId(snapshot.registrationIdentity)) {
    return strictFailure('invalid-input', 'snapshot-field-invalid:registrationIdentity');
  }
  if (!isSafeIntegerAtLeast(snapshot.expectedRevision, 0)) {
    return strictFailure('invalid-input', 'snapshot-expected-revision-invalid');
  }
  if (snapshot.revoked !== false) {
    return strictFailure('authority-invalid', 'grant-revoked-or-unknown');
  }
  if (snapshot.taskLive !== true) {
    return strictFailure('authority-invalid', 'task-not-live');
  }
  if (!isSafeIntegerAtLeast(snapshot.uses, 0)) {
    return strictFailure('invalid-input', 'snapshot-uses-invalid');
  }
  if (snapshot.uses >= grant.maxUses) {
    return strictFailure('policy-denied', 'max-uses-exhausted');
  }

  const coldBindingTransition = originalGrantMode === DELEGATION_GRANT_MODES.COLD_PENDING
    && phase === 'post-wake';
  let verifiedGeneration = null;
  if (coldBindingTransition) {
    if (!isSafeNonNegInt(opts.verifiedGeneration)) {
      return strictFailure('invalid-input', 'verified-generation-invalid');
    }
    verifiedGeneration = opts.verifiedGeneration;
    if (snapshot.generation !== verifiedGeneration) {
      return strictFailure('stale-binding', 'verified-generation-mismatch');
    }
    if (!validOpaqueId(snapshot.registrationIdentity)) {
      return strictFailure('invalid-input', 'snapshot-field-invalid:registrationIdentity');
    }
    if (grant.generation !== null && grant.generation !== verifiedGeneration) {
      return strictFailure('stale-binding', 'verified-generation-mismatch');
    }
  } else if (derivedGrantMode === DELEGATION_GRANT_MODES.COLD_PENDING) {
    if (snapshot.generation !== null || grant.generation !== null) {
      return strictFailure('stale-binding', 'snapshot-mismatch:generation');
    }
  } else {
    if (snapshot.generation !== grant.generation) {
      return strictFailure('stale-binding', 'snapshot-mismatch:generation');
    }
    if (!validOpaqueId(snapshot.registrationIdentity)) {
      return strictFailure('invalid-input', 'snapshot-field-invalid:registrationIdentity');
    }
    if (opts.expectedGeneration !== undefined) {
      if (!isSafeNonNegInt(opts.expectedGeneration) || grant.generation !== opts.expectedGeneration) {
        return strictFailure('stale-binding', 'expected-wake-generation-mismatch');
      }
    }
  }

  if (coldBindingTransition) {
    if (baseline.verifiedGeneration !== verifiedGeneration) {
      return strictFailure('stale-binding', 'verified-generation-mismatch');
    }
    if (!readiness) {
      return strictFailure('owner-proof-unavailable', 'readiness-proof-missing');
    }
  }

  for (const field of GRANT_BINDING_FIELDS) {
    if (snapshot[field] !== grant[field]) {
      return strictFailure('stale-binding', `snapshot-mismatch:${field}`);
    }
  }
  if (snapshot.expectedRevision !== grant.expectedRevision) {
    return strictFailure('revision-conflict', 'expected-revision-mismatch');
  }

  const membership = baseline.membership;
  if (!membership || typeof membership !== 'object' || Array.isArray(membership)) {
    return strictFailure('scope-invalid', 'workspace-membership-unverified');
  }
  if (membership.member !== true) {
    // A shared cwd or a parent session is never proof of workspace membership.
    return strictFailure('scope-invalid', 'workspace-membership-unverified');
  }
  if (!validOpaqueId(membership.workspaceId)) {
    return strictFailure('scope-invalid', 'workspace-membership-unverified');
  }
  if (membership.workspaceId !== grant.workspaceId) {
    return strictFailure('scope-invalid', 'cross-project');
  }

  const record = baseline.record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return strictFailure('invalid-input', 'record-missing');
  }
  const recordCheck = validateStrictDelegatedRecord(record, {
    recordVersion: grant.recordVersion,
    connectionKey: grant.connectionKey,
  });
  if (!recordCheck.ok) {
    return strictFailure(recordCheck.code, recordCheck.reason);
  }

  const policy = baseline.policy && typeof baseline.policy === 'object' && !Array.isArray(baseline.policy)
    ? baseline.policy
    : {};
  if (!governanceAllowed(policy, baseline)) {
    return strictFailure('policy-denied', 'governance-denied-or-unknown');
  }
  if (!readOnlyAllowed(policy, baseline)) {
    return strictFailure('scope-invalid', 'not-read-only');
  }
  if (!stdioAllowed(policy, baseline)) {
    return strictFailure('policy-denied', 'stdio-restrictions-deny');
  }

  const needsProof = derivedGrantMode === DELEGATION_GRANT_MODES.WARM || coldBindingTransition;
  if (needsProof) {
    const proofGeneration = coldBindingTransition ? verifiedGeneration : grant.generation;
    const mapExpected = {
      publicNames: grant.publicNames,
      connectionKey: grant.connectionKey,
      generation: proofGeneration,
    };
    if (coldBindingTransition) {
      mapExpected.cold = true;
      mapExpected.wakeTicketId = readiness.wakeTicketId;
      mapExpected.expectedWakeGeneration = readiness.expectedWakeGeneration;
    } else {
      mapExpected.registrationIdentity = snapshot.registrationIdentity;
    }
    const mapCheck = validateOwnerProofMap(baseline.proofByName, mapExpected);
    if (!mapCheck.ok) return strictFailure(mapCheck.code, mapCheck.reason);
    if (readiness) {
      const mismatch = proofEntriesMismatch(mapCheck.entries, readiness.proofByName, grant.publicNames);
      if (mismatch !== null) return strictFailure('owner-proof-unavailable', mismatch);
    }
  }

  if (baseline.observedPublicNames !== undefined) {
    if (!Array.isArray(baseline.observedPublicNames)) {
      return strictFailure('scope-invalid', 'observed-names-invalid');
    }
    for (const name of grant.publicNames) {
      if (!baseline.observedPublicNames.includes(name)) {
        return strictFailure('scope-invalid', 'public-name-not-observed');
      }
    }
  }

  const now = firstDefined(opts.now, baseline.now, snapshot.now);
  if (!isFiniteNumber(now)) {
    return strictFailure('authority-invalid', 'host-clock-unavailable');
  }
  if (grant.expiresAt <= grant.issuedAt) {
    return strictFailure('authority-invalid', 'invalid-validity-window');
  }
  if (now < grant.issuedAt) {
    return strictFailure('authority-invalid', 'not-yet-valid');
  }
  if (now >= grant.expiresAt) {
    return strictFailure('authority-invalid', 'expired');
  }
  if (readiness && isSafeNonNegInt(readiness.deadlineAt)) {
    if (now >= readiness.deadlineAt) {
      return strictFailure('authority-invalid', 'wake-ticket-expired');
    }
  }

  return { ok: true };
}

/**
 * Compare two normalized proof maps on the five owner-proof schema fields
 * (provenance fields are only required on cold post-wake proofs). Returns a
 * mismatch reason or null.
 */
function proofEntriesMismatch(left, right, publicNames) {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {
    return 'proof-map-mismatch';
  }
  for (const name of publicNames) {
    const a = left[name];
    const b = right[name];
    if (!a || !b) return `proof-map-missing:${name}`;
    for (const field of PROOF_COMPARE_FIELDS) {
      if (a[field] !== b[field]) return `proof-map-mismatch:${field}`;
    }
  }
  return null;
}

function extractReadinessProof(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  if (evidence.delegatedReadinessProof !== undefined) return evidence.delegatedReadinessProof;
  if (evidence.readinessProof !== undefined) return evidence.readinessProof;
  if (evidence.kind === 'delegated-readiness') return evidence;
  return null;
}

/**
 * Validate the readiness proof returned by `wakeDelegated()` (via the wake
 * evidence adapter). Accepts `evidence.readinessProof` (canonical),
 * `evidence.delegatedReadinessProof`, or a bare readiness object, and the
 * per-name proof map at `readiness.proofByName` (or `evidence.ownerProof` /
 * `evidence.proofByName`). Warm grants bind each proof to the snapshot
 * registration identity; cold-pending grants additionally require
 * `cold: true`, `wakeTicketId`, `expectedWakeGeneration` and
 * `provenanceVerified === true` on every name.
 */
function validateDelegatedReadiness(evidence, baseline, options = {}) {
  const fail = (code, reason) => ({ ok: false, code, reason });
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return fail('invalid-input', 'baseline-invalid');
  }
  const grant = baseline.grant;
  const snapshot = baseline.snapshot;
  if (!grant || typeof grant !== 'object' || !snapshot || typeof snapshot !== 'object') {
    return fail('invalid-input', 'baseline-invalid');
  }
  const grantMode = deriveGrantMode(grant);
  if (grantMode === null) return fail('invalid-input', 'grant-mode-invalid');
  const cold = grantMode === DELEGATION_GRANT_MODES.COLD_PENDING;

  const readiness = extractReadinessProof(evidence);
  if (readiness === null) return fail('owner-proof-unavailable', 'readiness-proof-missing');
  if (typeof readiness !== 'object' || Array.isArray(readiness)) {
    return fail('owner-proof-unavailable', 'readiness-proof-invalid');
  }
  if (readiness.ok !== true) {
    const code = typeof readiness.code === 'string' && INTERNAL_CODES.has(readiness.code)
      ? readiness.code
      : 'owner-proof-unavailable';
    return fail(code, typeof readiness.reason === 'string' && readiness.reason
      ? readiness.reason
      : 'readiness-proof-failed');
  }
  if (readiness.kind !== 'delegated-readiness') {
    return fail('owner-proof-unavailable', 'readiness-proof-invalid');
  }
  if (!isNonEmptyString(readiness.wakeTicketId)) {
    return fail('owner-proof-unavailable', 'wake-ticket-id-invalid');
  }
  if (!isSafeNonNegInt(readiness.expectedWakeGeneration)) {
    return fail('owner-proof-unavailable', 'expected-wake-generation-invalid');
  }
  if (!isSafeNonNegInt(readiness.verifiedGeneration)) {
    return fail('owner-proof-unavailable', 'verified-generation-invalid');
  }
  if (readiness.verifiedGeneration !== readiness.expectedWakeGeneration) {
    return fail('owner-proof-unavailable', 'verified-generation-mismatch');
  }
  if (!isSafeNonNegInt(readiness.deadlineAt)) {
    return fail('owner-proof-unavailable', 'deadline-invalid');
  }
  if (readiness.connectionKey !== grant.connectionKey) {
    return fail('owner-proof-unavailable', 'readiness-connection-mismatch');
  }
  if (readiness.grantMode !== grantMode) {
    return fail('owner-proof-unavailable', 'readiness-grant-mode-mismatch');
  }
  if (!Array.isArray(readiness.publicNames) || !sameValue(readiness.publicNames, grant.publicNames)) {
    return fail('owner-proof-unavailable', 'readiness-public-names-mismatch');
  }
  if (evidence && typeof evidence === 'object' && evidence.cold !== undefined && evidence.cold !== cold) {
    return fail('owner-proof-unavailable', 'cold-flag-mismatch');
  }
  if (!cold && readiness.expectedWakeGeneration !== grant.generation) {
    return fail('owner-proof-unavailable', 'expected-wake-generation-mismatch');
  }
  const now = firstDefined(options.now, baseline.now, snapshot.now);
  if (!isFiniteNumber(now)) return fail('authority-invalid', 'host-clock-unavailable');
  if (now >= readiness.deadlineAt) {
    return fail('owner-proof-unavailable', 'readiness-proof-expired');
  }

  const mapExpected = {
    publicNames: grant.publicNames,
    connectionKey: grant.connectionKey,
    generation: readiness.expectedWakeGeneration,
  };
  if (cold) {
    mapExpected.cold = true;
    mapExpected.wakeTicketId = readiness.wakeTicketId;
    mapExpected.expectedWakeGeneration = readiness.expectedWakeGeneration;
  } else {
    mapExpected.registrationIdentity = snapshot.registrationIdentity;
  }

  const evidenceProof = evidence?.proofByName !== undefined
    ? evidence.proofByName
    : evidence?.ownerProof;
  const rawProofs = readiness.proofByName !== undefined ? readiness.proofByName : evidenceProof;
  const mapCheck = validateOwnerProofMap(rawProofs, mapExpected);
  if (!mapCheck.ok) return fail(mapCheck.code, mapCheck.reason);
  if (evidenceProof !== undefined && evidenceProof !== null
    && readiness.proofByName !== undefined && evidenceProof !== readiness.proofByName) {
    const altCheck = validateOwnerProofMap(evidenceProof, mapExpected);
    if (!altCheck.ok) return fail(altCheck.code, altCheck.reason);
    const mismatch = proofEntriesMismatch(mapCheck.entries, altCheck.entries, grant.publicNames);
    if (mismatch !== null) return fail('stale-binding', mismatch);
  }

  return {
    ok: true,
    readiness: {
      kind: 'delegated-readiness',
      wakeTicketId: readiness.wakeTicketId,
      expectedWakeGeneration: readiness.expectedWakeGeneration,
      verifiedGeneration: readiness.verifiedGeneration,
      connectionKey: readiness.connectionKey,
      publicNames: grant.publicNames.slice(),
      proofByName: mapCheck.entries,
      grantMode: readiness.grantMode,
      deadlineAt: readiness.deadlineAt,
    },
  };
}

function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map)) return false;
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !sameValue(value, b.get(key))) return false;
    }
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key, index) => key === bKeys[index] && sameValue(a[key], b[key]));
  }
  return false;
}

function casFacts(baseline) {
  const provenance = baseline?.provenance ?? {};
  const caller = baseline?.caller ?? {};
  const grant = baseline?.grant ?? {};
  const snapshot = baseline?.snapshot ?? {};
  const membership = baseline?.membership ?? {};
  const record = baseline?.record ?? {};
  const policy = baseline?.policy && typeof baseline.policy === 'object' && !Array.isArray(baseline.policy)
    ? baseline.policy
    : {};
  return {
    revision: {
      'grant.expectedRevision': grant.expectedRevision,
      'snapshot.expectedRevision': snapshot.expectedRevision,
    },
    fields: {
      'provenance.trusted': provenance.trusted,
      'provenance.source': provenance.source,
      'provenance.channel': provenance.channel,
      'caller.role': caller.role,
      'caller.identitySource': caller.identitySource,
      'caller.modelSelected': caller.modelSelected,
      'caller.recipientSource': caller.recipientSource,
      'grantAuthoritative': baseline?.grantAuthoritative,
      'grant.grantId': grant.grantId,
      'grant.ownerPrincipalId': grant.ownerPrincipalId,
      'grant.workspaceId': grant.workspaceId,
      'grant.parentSessionId': grant.parentSessionId,
      'grant.parentTaskId': grant.parentTaskId,
      'grant.childSessionId': grant.childSessionId,
      'grant.parentAgentInstanceId': grant.parentAgentInstanceId,
      'grant.childAgentInstanceId': grant.childAgentInstanceId,
      'grant.connectionKey': grant.connectionKey,
      'grant.publicNames': grant.publicNames,
      'grant.issuedAt': grant.issuedAt,
      'grant.expiresAt': grant.expiresAt,
      'grant.recordVersion': grant.recordVersion,
      'grant.generation': grant.generation,
      'grant.maxUses': grant.maxUses,
      'grant.delegatable': grant.delegatable,
      'grant.replayable': grant.replayable,
      'grant.issuer': grant.issuer,
      'snapshot.ownerPrincipalId': snapshot.ownerPrincipalId,
      'snapshot.workspaceId': snapshot.workspaceId,
      'snapshot.parentSessionId': snapshot.parentSessionId,
      'snapshot.parentTaskId': snapshot.parentTaskId,
      'snapshot.childSessionId': snapshot.childSessionId,
      'snapshot.parentAgentInstanceId': snapshot.parentAgentInstanceId,
      'snapshot.childAgentInstanceId': snapshot.childAgentInstanceId,
      'snapshot.connectionKey': snapshot.connectionKey,
      'snapshot.registrationIdentity': snapshot.registrationIdentity,
      'snapshot.recordVersion': snapshot.recordVersion,
      'snapshot.generation': snapshot.generation,
      'snapshot.hostEpoch': snapshot.hostEpoch,
      'snapshot.pluginEpoch': snapshot.pluginEpoch,
      'snapshot.uses': snapshot.uses,
      'snapshot.revoked': snapshot.revoked,
      'snapshot.taskLive': snapshot.taskLive,
      'membership.workspaceId': membership.workspaceId,
      'membership.member': membership.member,
      'record.key': record.key,
      'record.enabled': record.enabled,
      'record.injectionMode': record.injectionMode,
      'record.recordVersion': record.recordVersion,
      'record.governance': record.governance,
      'record.stdioRestricted': record.stdioRestricted,
      'record.readOnly': record.readOnly,
      'record.sessionAllowlist': hasSessionAllowlistProperty(record),
      'proofByName': baseline?.proofByName,
      'verifiedGeneration': baseline?.verifiedGeneration,
      'policy.governance': governanceAllowed(policy, baseline),
      'policy.readOnly': readOnlyAllowed(policy, baseline),
      'policy.stdioAllowed': stdioAllowed(policy, baseline),
      'observedPublicNames': baseline?.observedPublicNames,
    },
  };
}

const COLD_TRANSITION_EXEMPT_FIELDS = new Set([
  'grant.generation',
  'snapshot.generation',
  'snapshot.registrationIdentity',
  'proofByName',
  'verifiedGeneration',
  'observedPublicNames',
]);

function compareUnderCas(originalBaseline, freshBaseline, options) {
  if (!freshBaseline || typeof freshBaseline !== 'object' || Array.isArray(freshBaseline)) {
    return strictFailure('invalid-input', 'fresh-baseline-invalid');
  }
  const originalMode = deriveGrantMode(originalBaseline?.grant);
  if (originalMode === null) {
    return strictFailure('invalid-input', 'original-grant-mode-invalid');
  }
  const coldTransition = originalMode === DELEGATION_GRANT_MODES.COLD_PENDING;
  const readiness = options.readiness ?? null;
  if (coldTransition && !readiness) {
    return strictFailure('stale-binding', 'cold-generation-unbound');
  }

  const original = casFacts(originalBaseline);
  const fresh = casFacts(freshBaseline);
  for (const key of Object.keys(original.revision)) {
    if (!sameValue(original.revision[key], fresh.revision[key])) {
      return strictFailure('revision-conflict', `revision-changed:${key}`);
    }
  }
  for (const key of Object.keys(original.fields)) {
    if (coldTransition && COLD_TRANSITION_EXEMPT_FIELDS.has(key)) continue;
    if (!sameValue(original.fields[key], fresh.fields[key])) {
      return strictFailure('stale-binding', `baseline-changed:${key}`);
    }
  }

  if (coldTransition) {
    const originalRegistration = originalBaseline?.snapshot?.registrationIdentity;
    if (originalRegistration !== undefined && originalRegistration !== null
      && freshBaseline?.snapshot?.registrationIdentity !== originalRegistration) {
      return strictFailure('stale-binding', 'baseline-changed:snapshot.registrationIdentity');
    }
    return validateDelegatedBaselineFacts(freshBaseline, {
      request: options.request,
      now: options.now,
      capabilities: options.capabilities,
      phase: 'post-wake',
      originalGrantMode: DELEGATION_GRANT_MODES.COLD_PENDING,
      verifiedGeneration: readiness.verifiedGeneration,
      readiness,
    });
  }

  return validateDelegatedBaselineFacts(freshBaseline, {
    request: options.request,
    now: options.now,
    capabilities: options.capabilities,
    phase: readiness ? 'post-wake' : 'before-wake',
    originalGrantMode: DELEGATION_GRANT_MODES.WARM,
    expectedGeneration: originalBaseline?.grant?.generation,
    readiness,
  });
}

function failure(stage, code, reason, extras = {}) {
  const result = {
    ok: false,
    stage,
    code: INTERNAL_CODES.has(code) ? code : 'sync-unverified',
    committed: false,
    partial: false,
    ...extras,
  };
  if (reason !== undefined) result.reason = reason;
  return result;
}

function normalizeFailure(value, stage) {
  const source = value && typeof value === 'object' ? value : {};
  const normalized = {
    ...source,
    ok: false,
    stage: source.stage ?? stage,
    code: INTERNAL_CODES.has(source.code) ? source.code : 'sync-unverified',
    committed: source.committed === true,
    partial: source.partial === true,
  };
  if (source.rollbackConfirmed !== undefined) {
    normalized.rollbackConfirmed = source.rollbackConfirmed === true;
  }
  return normalized;
}

function isFailure(value) {
  return Boolean(value && typeof value === 'object' && value.ok === false);
}

function thrownFailure(stage, error, fallbackCode) {
  const fromError = error && typeof error === 'object' && INTERNAL_CODES.has(error.code) ? error.code : null;
  return failure(stage, fromError ?? fallbackCode, 'hook-threw');
}

function normalizePolicy(deps) {
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    throw new TypeError('createSessionGrantCore requires an options object with a fixed policy');
  }
  if (deps.policy === 'manual') return 'manual';
  if (deps.policy === 'delegated' || deps.policy === 'strict-delegated') return 'delegated';
  throw new TypeError('createSessionGrantCore requires fixed policy "manual" or "delegated"');
}

/**
 * Continue a hook result synchronously when it is a plain value, or await it
 * when the hook actually returned a thenable. Any synchronous throw becomes a
 * normalized hook failure instead of escaping the orchestrator.
 */
function continueWith(value, stage, fallbackCode, onValue) {
  let then;
  try {
    then = value !== null && (typeof value === 'object' || typeof value === 'function')
      ? value.then
      : undefined;
  } catch (error) {
    return thrownFailure(stage, error, fallbackCode);
  }
  if (typeof then === 'function') {
    let promise;
    try {
      promise = Promise.resolve(value);
    } catch (error) {
      return thrownFailure(stage, error, fallbackCode);
    }
    return promise.then(
      (resolved) => {
        try {
          return onValue(resolved);
        } catch (error) {
          return thrownFailure(stage, error, fallbackCode);
        }
      },
      (error) => thrownFailure(stage, error, fallbackCode),
    );
  }
  try {
    return onValue(value);
  } catch (error) {
    return thrownFailure(stage, error, fallbackCode);
  }
}

function invokeHook(invoke, stage, fallbackCode, onValue) {
  let value;
  try {
    value = invoke();
  } catch (error) {
    return thrownFailure(stage, error, fallbackCode);
  }
  return continueWith(value, stage, fallbackCode, onValue);
}

/**
 * Create a session-grant core with a policy fixed at assembly time.
 *
 * `runGrant` returns the result synchronously when every hook returns plain
 * values, and a Promise as soon as any hook returns a thenable.
 *
 * @param {object} deps
 * @param {'manual'|'delegated'} deps.policy - fixed policy; never taken from a request
 * @param {() => number} [deps.now] - Host clock in ms (defaults to Date.now)
 * @param {object} [deps.capabilities] - required for delegated assemblies:
 *   `{ trustedDelegation: true, getRegistrationOwner: fn }`
 * @returns {{ runGrant: (request: object, adapter: object) => Promise<object> | object }}
 */
export function createSessionGrantCore(deps = {}) {
  const policy = normalizePolicy(deps);
  const readClock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const capabilities = deps.capabilities;
  const delegated = policy === 'delegated';

  function runGrant(request, adapter) {
    const readNow = () => {
      const value = readClock();
      return isFiniteNumber(value) ? value : undefined;
    };

    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return failure('validate', 'invalid-input', 'request-invalid');
    }
    if (request.kind !== 'manual' && request.kind !== 'delegated') {
      return failure('validate', 'invalid-input', 'request-kind-invalid');
    }
    if (request.kind !== policy) {
      return failure('validate', 'policy-denied', 'policy-request-kind-mismatch');
    }
    if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
      return failure('validate', 'invalid-input', 'adapter-missing');
    }
    for (const hook of ['capture', 'planWake', 'wake', 'recheck', 'commit']) {
      if (typeof adapter[hook] !== 'function') {
        return failure('validate', 'invalid-input', `adapter-hook-missing:${hook}`);
      }
    }
    if (delegated) {
      const capability = capabilityFailure(capabilities);
      if (capability) return failure('validate', capability.code, capability.reason);
    }

    let decisiveBaseline = null;
    let readiness = null;
    let wakeEvidence = null;
    let baseline = null;
    let plan = null;

    const validateWakeReadiness = () => validateDelegatedReadiness(wakeEvidence, baseline, {
      now: readNow(),
    });

    const invokeCommit = (checked) => {
      let casCalls = 0;
      let casFailure = null;
      let commitSettled = false;
      let lateCasCall = false;
      const recheckUnderCas = (freshBaseline) => {
        if (commitSettled) {
          lateCasCall = true;
          const late = strictFailure('sync-unverified', 'cas-recheck-after-commit');
          casFailure = late;
          return late;
        }
        casCalls += 1;
        if (!delegated) return { ok: true };
        if (!freshBaseline || typeof freshBaseline !== 'object' || Array.isArray(freshBaseline)) {
          const invalid = strictFailure('invalid-input', 'fresh-baseline-required');
          casFailure = invalid;
          return invalid;
        }
        const result = compareUnderCas(decisiveBaseline, freshBaseline, {
          request,
          now: readNow(),
          capabilities,
          readiness,
        });
        if (!result.ok) casFailure = result;
        return result;
      };

      const inspectCommit = (rawResult, synchronousCas) => {
        commitSettled = true;
        if (isFailure(rawResult)) return normalizeFailure(rawResult, 'commit');
        if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)
          || rawResult.ok !== true) {
          return failure('commit', 'invalid-input', 'commit-result-invalid');
        }
        const validStates = [DELEGATION_STATES.ACTIVATED, DELEGATION_STATES.ALREADY_ACTIVE];
        if (!validStates.includes(rawResult.state)) {
          return failure('commit', 'invalid-input', 'commit-state-invalid', {
            committed: rawResult.committed === true,
            partial: true,
          });
        }

        if (delegated) {
          if (casCalls === 0) {
            return failure('commit', 'sync-unverified', 'cas-recheck-not-performed', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
          if (!synchronousCas) {
            return failure('commit', 'sync-unverified', 'cas-recheck-not-synchronous', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
          if (casCalls !== 1) {
            return failure('commit', 'sync-unverified', 'cas-recheck-repeated', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
          if (casFailure && !casFailure.ok) {
            return failure('commit', casFailure.code, casFailure.reason, {
              committed: rawResult.committed === true,
              partial: rawResult.committed === true,
            });
          }
          if (!isSafeNonNegInt(rawResult.mutationRevision)) {
            return failure('commit', 'invalid-input', 'commit-mutation-revision-invalid', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
          if (!isSafeNonNegInt(rawResult.generation)) {
            return failure('commit', 'invalid-input', 'commit-generation-invalid', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
          const expectedGeneration = readiness
            ? readiness.verifiedGeneration
            : (decisiveBaseline?.grant?.generation ?? null);
          if (!isSafeNonNegInt(expectedGeneration)
            || rawResult.generation !== expectedGeneration) {
            return failure('commit', 'stale-binding', 'commit-generation-mismatch', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
          if (rawResult.nextInferenceBoundary !== true) {
            return failure('commit', 'invalid-input', 'commit-next-inference-boundary-invalid', {
              committed: rawResult.committed === true,
              partial: true,
            });
          }
        }

        const { ok: _ok, state, mutationRevision, nextInferenceBoundary, ...extra } = rawResult;
        const result = {
          ...extra,
          ok: true,
          state,
          mutationRevision: mutationRevision ?? null,
          nextInferenceBoundary: nextInferenceBoundary ?? true,
        };
        return result;
      };

      let rawCommit;
      try {
        rawCommit = adapter.commit(checked, recheckUnderCas);
      } catch (error) {
        return thrownFailure('commit', error, 'sync-unverified');
      }
      const synchronousCas = casCalls > 0;
      let then;
      try {
        then = rawCommit !== null && (typeof rawCommit === 'object' || typeof rawCommit === 'function')
          ? rawCommit.then
          : undefined;
      } catch (error) {
        commitSettled = true;
        return thrownFailure('commit', error, 'sync-unverified');
      }
      if (typeof then === 'function') {
        let promise;
        try {
          promise = Promise.resolve(rawCommit);
        } catch (error) {
          commitSettled = true;
          return thrownFailure('commit', error, 'sync-unverified');
        }
        return promise.then(
          (resolved) => {
            const outcome = inspectCommit(resolved, synchronousCas);
            if (lateCasCall) {
              return failure('commit', 'sync-unverified', 'cas-recheck-after-commit', {
                committed: resolved && typeof resolved === 'object' ? resolved.committed === true : false,
                partial: true,
              });
            }
            return outcome;
          },
          (error) => {
            commitSettled = true;
            return thrownFailure('commit', error, 'sync-unverified');
          },
        );
      }
      const outcome = inspectCommit(rawCommit, synchronousCas);
      if (lateCasCall) {
        return failure('commit', 'sync-unverified', 'cas-recheck-after-commit', {
          committed: rawCommit && typeof rawCommit === 'object' ? rawCommit.committed === true : false,
          partial: true,
        });
      }
      return outcome;
    };

    const afterPreCommit = (checked) => {
      if (delegated) {
        if (plan === 'wake') {
          const verdict = validateWakeReadiness();
          if (!verdict.ok) return failure('recheck', verdict.code, verdict.reason);
          readiness = verdict.readiness;
        } else if (deriveGrantMode(baseline?.grant) === DELEGATION_GRANT_MODES.COLD_PENDING) {
          return failure('recheck', 'sync-unverified', 'cold-generation-unbound');
        }
      }
      return invokeCommit(checked);
    };

    const runPreCommit = (checked) => invokeHook(
      () => adapter.recheck(checked, wakeEvidence, 'pre-commit'),
      'recheck',
      'sync-unverified',
      (preCommit) => {
        if (isFailure(preCommit)) return normalizeFailure(preCommit, 'recheck');
        const next = preCommit !== undefined && preCommit !== null ? preCommit : checked;
        return afterPreCommit(next);
      },
    );

    const afterPostWake = (postWake) => {
      if (isFailure(postWake)) return normalizeFailure(postWake, 'recheck');
      const checked = postWake !== undefined && postWake !== null ? postWake : baseline;
      return runPreCommit(checked);
    };

    const afterWake = (wakeResult, plan) => {
      if (isFailure(wakeResult)) return normalizeFailure(wakeResult, 'wake');
      wakeEvidence = wakeResult && typeof wakeResult === 'object' && wakeResult.ok === true
        && Object.hasOwn(wakeResult, 'evidence')
        ? wakeResult.evidence
        : (wakeResult ?? null);
      if (delegated) {
        if (plan === 'wake') {
          const verdict = validateWakeReadiness();
          if (!verdict.ok) return failure('wake', verdict.code, verdict.reason);
          readiness = verdict.readiness;
        } else if (deriveGrantMode(baseline?.grant) === DELEGATION_GRANT_MODES.COLD_PENDING) {
          return failure('recheck', 'sync-unverified', 'cold-generation-unbound');
        }
      }
      if (plan === 'wake') {
        return invokeHook(
          () => adapter.recheck(baseline, wakeEvidence, 'post-wake'),
          'recheck',
          'sync-unverified',
          afterPostWake,
        );
      }
      return runPreCommit(baseline);
    };

    const afterPlan = (nextPlan) => {
      plan = nextPlan;
      if (nextPlan !== 'skip' && nextPlan !== 'wake') {
        return failure('plan', 'invalid-input', 'wake-plan-invalid');
      }
      if (nextPlan === 'wake') {
        return invokeHook(
          () => adapter.wake(baseline, plan),
          'wake',
          'wake-failed',
          (wakeResult) => afterWake(wakeResult, plan),
        );
      }
      return afterWake(null, nextPlan);
    };

    const afterCapture = (captured) => {
      if (isFailure(captured)) return normalizeFailure(captured, 'capture');
      if (!captured || typeof captured !== 'object' || Array.isArray(captured)) {
        return failure('capture', 'invalid-input', 'capture-baseline-invalid');
      }
      baseline = captured;
      if (delegated) {
        const verdict = validateStrictDelegationBaseline(baseline, {
          request,
          now: readNow(),
          capabilities,
        });
        if (!verdict.ok) return failure('validate', verdict.code, verdict.reason);
        decisiveBaseline = baseline;
      }
      return invokeHook(
        () => adapter.planWake(baseline),
        'plan',
        'invalid-input',
        afterPlan,
      );
    };

    return invokeHook(
      () => adapter.capture(request),
      'capture',
      'sync-unverified',
      afterCapture,
    );
  }

  return { runGrant };
}
