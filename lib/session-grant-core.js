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
 *   recheck → commit.
 * - `delegated`: strictly validated host-issued delegation. Before any wake the
 *   strict baseline validator runs, and commit must synchronously invoke
 *   `recheckUnderCas(freshBaseline)` against the pre-wake baseline. A conflict
 *   rejects immediately; the core never re-reads a newer version and retries.
 *
 * Adapter protocol:
 *   capture(request)            -> baseline | failure
 *   planWake(baseline)          -> 'skip' | 'wake'
 *   wake(baseline, plan)        -> { ok: true, evidence? } | failure
 *   recheck(checked, evidence, phase) -> checked | failure   (phase: 'post-wake' | 'pre-commit')
 *   commit(checked, recheckUnderCas)  -> { ok: true, state, mutationRevision, nextInferenceBoundary, ...extra } | failure
 *
 * A failure is `{ ok: false, code, committed?, partial?, rollbackConfirmed?, ...extra }`.
 * The core fills `stage`, `code`, `committed` and `partial` while preserving
 * adapter extras (legacy `response`, slash-command `failed`/`terminal`, ...).
 */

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

function validOpaqueId(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isIntegerAtLeast(value, minimum) {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum;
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
 * any wake. Pure and synchronous. Returns `{ ok: true }` or
 * `{ ok: false, code, reason }`.
 *
 * The baseline shape is:
 * {
 *   provenance: { trusted: true, source: 'host-user-ui', channel?: 'host-user-ui',
 *                 prompt?: false, toolResult?: false },
 *   caller: { role: 'host' | 'parent', identitySource?: 'host', modelSelected?: false },
 *   grantAuthoritative: true,
 *   grant: { grantId, ownerPrincipalId, workspaceId, parentSessionId, parentTaskId,
 *            childSessionId, childAgentInstanceId, connectionKey, publicNames,
 *            issuedAt, expiresAt, recordVersion, expectedRevision, generation,
 *            maxUses, delegatable: false, replayable: false, issuer: 'host-user-ui' },
 *   snapshot: { ownerPrincipalId, workspaceId, parentSessionId, parentTaskId,
 *               childSessionId, childAgentInstanceId, connectionKey, registrationIdentity,
 *               recordVersion, expectedRevision, generation, hostEpoch?,
 *               revoked: false, taskLive: true, uses },
 *   membership: { workspaceId, member: true },
 *   record: { key, enabled: true, injectionMode: 'session' } // no sessionAllowlist property
 *   ownerProof: { verified: true, proofMode: 'verified-owner', connectionKey,
 *                 generation, registrationIdentity },
 *   policy: { governance: true | { allowed: true }, readOnly: true, stdioAllowed: true },
 *   observedPublicNames?: string[],
 *   now?: number,
 * }
 *
 * Names and opaque identifiers are compared verbatim: nothing is trimmed,
 * expanded, substituted or resolved through aliases.
 */
export function validateStrictDelegationBaseline(baseline, options = {}) {
  try {
    return validateStrictDelegationBaselineUnsafe(baseline, options);
  } catch {
    return strictFailure('authority-invalid', 'baseline-unreadable');
  }
}

function validateStrictDelegationBaselineUnsafe(baseline, options) {
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return strictFailure('invalid-input', 'baseline-invalid');
  }
  if (options.capabilities !== undefined) {
    const capability = capabilityFailure(options.capabilities);
    if (capability) return capability;
  }

  const request = options.request;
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
  const requiredGrantIds = [
    'grantId', 'ownerPrincipalId', 'workspaceId', 'parentSessionId', 'parentTaskId',
    'childSessionId', 'childAgentInstanceId', 'connectionKey', 'recordVersion', 'generation',
  ];
  for (const field of requiredGrantIds) {
    if (!validOpaqueId(grant[field])) {
      return strictFailure('invalid-input', `grant-field-invalid:${field}`);
    }
  }
  const scopeError = validateScopeNames(grant.publicNames);
  if (scopeError) return scopeError;
  if (!isFiniteNumber(grant.issuedAt) || !isFiniteNumber(grant.expiresAt)) {
    return strictFailure('invalid-input', 'grant-validity-window-invalid');
  }
  if (!isIntegerAtLeast(grant.expectedRevision, 0)) {
    return strictFailure('invalid-input', 'grant-expected-revision-invalid');
  }
  if (!isIntegerAtLeast(grant.maxUses, 1)) {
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
  const requiredSnapshotIds = [
    'ownerPrincipalId', 'workspaceId', 'parentSessionId', 'parentTaskId',
    'childSessionId', 'childAgentInstanceId', 'connectionKey', 'registrationIdentity',
    'recordVersion', 'generation',
  ];
  for (const field of requiredSnapshotIds) {
    if (!validOpaqueId(snapshot[field])) {
      return strictFailure('invalid-input', `snapshot-field-invalid:${field}`);
    }
  }
  if (snapshot.hostEpoch !== undefined && !validOpaqueId(snapshot.hostEpoch)) {
    return strictFailure('invalid-input', 'snapshot-field-invalid:hostEpoch');
  }
  if (!isIntegerAtLeast(snapshot.expectedRevision, 0)) {
    return strictFailure('invalid-input', 'snapshot-expected-revision-invalid');
  }
  if (snapshot.revoked !== false) {
    return strictFailure('authority-invalid', 'grant-revoked-or-unknown');
  }
  if (snapshot.taskLive !== true) {
    return strictFailure('authority-invalid', 'task-not-live');
  }
  if (!isIntegerAtLeast(snapshot.uses, 0)) {
    return strictFailure('invalid-input', 'snapshot-uses-invalid');
  }
  if (snapshot.uses >= grant.maxUses) {
    return strictFailure('policy-denied', 'max-uses-exhausted');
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

  const bindingFields = [
    'ownerPrincipalId', 'workspaceId', 'parentSessionId', 'parentTaskId',
    'childSessionId', 'childAgentInstanceId', 'connectionKey', 'recordVersion', 'generation',
  ];
  for (const field of bindingFields) {
    if (snapshot[field] !== grant[field]) {
      return strictFailure('stale-binding', `snapshot-mismatch:${field}`);
    }
  }
  if (snapshot.expectedRevision !== grant.expectedRevision) {
    return strictFailure('revision-conflict', 'expected-revision-mismatch');
  }

  const record = baseline.record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return strictFailure('invalid-input', 'record-missing');
  }
  if (hasSessionAllowlistProperty(record)) {
    // Even `sessionAllowlist: undefined` or a list containing the target child
    // is rejected: strict delegation only applies to plain session mode.
    return strictFailure('mode-incompatible', 'session-allowlist-present');
  }
  if (record.injectionMode !== 'session') {
    return strictFailure('mode-incompatible', 'session-mode-required');
  }
  if (record.key !== grant.connectionKey) {
    return strictFailure('scope-invalid', 'record-connection-mismatch');
  }
  if (record.enabled !== true) {
    return strictFailure('not-visible', 'record-disabled-or-unknown');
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

  const ownerProof = baseline.ownerProof;
  if (!ownerProof || typeof ownerProof !== 'object' || Array.isArray(ownerProof)) {
    return strictFailure('owner-proof-unavailable', 'owner-proof-missing');
  }
  if (ownerProof.verified !== true) {
    return strictFailure('owner-proof-unavailable', 'owner-proof-not-verified');
  }
  if (ownerProof.proofMode !== 'verified-owner') {
    return strictFailure('owner-proof-unavailable', 'owner-proof-mode-invalid');
  }
  if (ownerProof.connectionKey !== grant.connectionKey
    || ownerProof.generation !== grant.generation
    || ownerProof.registrationIdentity !== snapshot.registrationIdentity) {
    return strictFailure('owner-proof-unavailable', 'owner-proof-binding-mismatch');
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

  const now = firstDefined(options.now, baseline.now, snapshot.now);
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

  return { ok: true };
}

function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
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
  const ownerProof = baseline?.ownerProof ?? {};
  const policy = baseline?.policy && typeof baseline.policy === 'object' ? baseline.policy : {};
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
      'snapshot.childAgentInstanceId': snapshot.childAgentInstanceId,
      'snapshot.connectionKey': snapshot.connectionKey,
      'snapshot.registrationIdentity': snapshot.registrationIdentity,
      'snapshot.recordVersion': snapshot.recordVersion,
      'snapshot.generation': snapshot.generation,
      'snapshot.hostEpoch': snapshot.hostEpoch,
      'snapshot.uses': snapshot.uses,
      'snapshot.revoked': snapshot.revoked,
      'snapshot.taskLive': snapshot.taskLive,
      'membership.workspaceId': membership.workspaceId,
      'membership.member': membership.member,
      'record.key': record.key,
      'record.enabled': record.enabled,
      'record.injectionMode': record.injectionMode,
      'record.sessionAllowlist': hasSessionAllowlistProperty(record),
      'ownerProof.verified': ownerProof.verified,
      'ownerProof.proofMode': ownerProof.proofMode,
      'ownerProof.connectionKey': ownerProof.connectionKey,
      'ownerProof.generation': ownerProof.generation,
      'ownerProof.registrationIdentity': ownerProof.registrationIdentity,
      'policy.governance': governanceAllowed(policy, baseline),
      'policy.readOnly': readOnlyAllowed(policy, baseline),
      'policy.stdioAllowed': stdioAllowed(policy, baseline),
      'observedPublicNames': baseline?.observedPublicNames,
    },
  };
}

function compareUnderCas(originalBaseline, freshBaseline, options) {
  if (!freshBaseline || typeof freshBaseline !== 'object' || Array.isArray(freshBaseline)) {
    return strictFailure('invalid-input', 'fresh-baseline-invalid');
  }
  const original = casFacts(originalBaseline);
  const fresh = casFacts(freshBaseline);
  for (const key of Object.keys(original.revision)) {
    if (!sameValue(original.revision[key], fresh.revision[key])) {
      return strictFailure('revision-conflict', `revision-changed:${key}`);
    }
  }
  for (const key of Object.keys(original.fields)) {
    if (!sameValue(original.fields[key], fresh.fields[key])) {
      return strictFailure('stale-binding', `baseline-changed:${key}`);
    }
  }
  return validateStrictDelegationBaseline(freshBaseline, options);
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
 * Create a session-grant core with a policy fixed at assembly time.
 *
 * @param {object} deps
 * @param {'manual'|'delegated'} deps.policy - fixed policy; never taken from a request
 * @param {() => number} [deps.now] - Host clock in ms (defaults to Date.now)
 * @param {object} [deps.capabilities] - required for delegated assemblies:
 *   `{ trustedDelegation: true, getRegistrationOwner: fn }`
 * @returns {{ runGrant: (request: object, adapter: object) => Promise<object> }}
 */
export function createSessionGrantCore(deps = {}) {
  const policy = normalizePolicy(deps);
  const readClock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const capabilities = deps.capabilities;

  async function runGrant(request, adapter) {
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
    if (policy === 'delegated') {
      const capability = capabilityFailure(capabilities);
      if (capability) return failure('validate', capability.code, capability.reason);
    }

    let baseline;
    try {
      baseline = await adapter.capture(request);
    } catch (error) {
      return thrownFailure('capture', error, 'sync-unverified');
    }
    if (isFailure(baseline)) return normalizeFailure(baseline, 'capture');
    if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
      return failure('capture', 'invalid-input', 'capture-baseline-invalid');
    }

    if (policy === 'delegated') {
      const verdict = validateStrictDelegationBaseline(baseline, {
        request,
        now: readNow(),
        capabilities,
      });
      if (!verdict.ok) return failure('validate', verdict.code, verdict.reason);
    }

    let plan;
    try {
      plan = await adapter.planWake(baseline);
    } catch (error) {
      return thrownFailure('plan', error, 'invalid-input');
    }
    if (plan !== 'skip' && plan !== 'wake') {
      return failure('plan', 'invalid-input', 'wake-plan-invalid');
    }

    let wakeEvidence = null;
    if (plan === 'wake') {
      let wakeResult;
      try {
        wakeResult = await adapter.wake(baseline, plan);
      } catch (error) {
        return thrownFailure('wake', error, 'wake-failed');
      }
      if (isFailure(wakeResult)) return normalizeFailure(wakeResult, 'wake');
      wakeEvidence = wakeResult && typeof wakeResult === 'object' && wakeResult.ok === true
        && Object.hasOwn(wakeResult, 'evidence')
        ? wakeResult.evidence
        : (wakeResult ?? null);
    }

    let checked = baseline;
    if (plan === 'wake') {
      let postWake;
      try {
        postWake = await adapter.recheck(checked, wakeEvidence, 'post-wake');
      } catch (error) {
        return thrownFailure('recheck', error, 'sync-unverified');
      }
      if (isFailure(postWake)) return normalizeFailure(postWake, 'recheck');
      if (postWake !== undefined && postWake !== null) checked = postWake;
    }
    let preCommit;
    try {
      preCommit = await adapter.recheck(checked, wakeEvidence, 'pre-commit');
    } catch (error) {
      return thrownFailure('recheck', error, 'sync-unverified');
    }
    if (isFailure(preCommit)) return normalizeFailure(preCommit, 'recheck');
    if (preCommit !== undefined && preCommit !== null) checked = preCommit;

    let casCalls = 0;
    let casFailure = null;
    const recheckUnderCas = (freshBaseline) => {
      casCalls += 1;
      if (policy !== 'delegated') return { ok: true };
      if (!freshBaseline || typeof freshBaseline !== 'object' || Array.isArray(freshBaseline)) {
        const invalid = strictFailure('invalid-input', 'fresh-baseline-required');
        casFailure = invalid;
        return invalid;
      }
      const result = compareUnderCas(baseline, freshBaseline, {
        request,
        now: readNow(),
        capabilities,
      });
      if (!result.ok) casFailure = result;
      return result;
    };

    let commitResult;
    try {
      commitResult = await adapter.commit(checked, recheckUnderCas);
    } catch (error) {
      return thrownFailure('commit', error, 'sync-unverified');
    }
    if (isFailure(commitResult)) return normalizeFailure(commitResult, 'commit');
    if (!commitResult || typeof commitResult !== 'object' || Array.isArray(commitResult)
      || commitResult.ok !== true) {
      return failure('commit', 'invalid-input', 'commit-result-invalid');
    }
    if (commitResult.state !== 'already-active' && commitResult.state !== 'activated') {
      return failure('commit', 'invalid-input', 'commit-state-invalid', {
        committed: commitResult.committed === true,
        partial: true,
      });
    }
    if (policy === 'delegated') {
      if (casCalls === 0) {
        return failure('commit', 'sync-unverified', 'cas-recheck-not-performed', {
          committed: commitResult.committed === true,
          partial: true,
        });
      }
      if (casFailure && !casFailure.ok) {
        return failure('commit', casFailure.code, casFailure.reason, {
          committed: commitResult.committed === true,
          partial: commitResult.committed === true,
        });
      }
    }

    const { ok: _ok, state, mutationRevision, nextInferenceBoundary, ...extra } = commitResult;
    return {
      ...extra,
      ok: true,
      state,
      mutationRevision: mutationRevision ?? null,
      nextInferenceBoundary: nextInferenceBoundary ?? true,
    };
  }

  return { runGrant };
}
