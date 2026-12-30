/**
 * 受信任子智能体 MCP 委托的共享内部契约（纯函数，无 I/O、无副作用、ESM）。
 *
 * 权威基线：docs/specs/trusted-subagent-mcp-delegation.contract.json
 * 供 session-grant-core / lazy-spawn(wake) / session-injection(tx) 共用，
 * 统一委托准入、所有权证明、正向回执与 CAS 提交的 fail-closed 校验。
 *
 * 原则：
 * - 绝不做隐式强转（Number(...)/Boolean(...)）或字符串 trim 归一化；
 * - 一切比较均为严格 ===，未知/缺失一律拒绝；
 * - 任何读取异常均按失败返回，不向外抛错。
 */

/** @type {number} */
export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

export const DELEGATION_GRANT_MODES = Object.freeze({
  COLD_PENDING: 'cold-pending',
  WARM: 'warm',
});

export const DELEGATION_STATES = Object.freeze({
  ACTIVATED: 'activated',
  ALREADY_ACTIVE: 'already-active',
});

export const DELEGATION_PROOF_MODES = Object.freeze({
  VERIFIED_OWNER: 'verified-owner',
});

export const FORBIDDEN_PROOF_MODES = Object.freeze(['name-only-unverified']);

export const ROLLBACK_ACTIONS = Object.freeze([
  'block-execution',
  'revoke-added-activation',
  'revoke-delegation-grant',
  'retain-or-tighten-deny-mask',
  'return-error-status',
]);

export const INVALIDATION_REASONS = Object.freeze([
  'ttl-expiry',
  'task-end',
  'revoke',
  'workspace-change',
  'record-change',
  'generation-change',
  'instance-swap',
  'host-restart',
  'plugin-restart',
  'late-arrival-timeout',
]);

/**
 * 与契约 JSON 的 `diagnosticReasonCodes` 逐项 1:1（code / phase / audience / visibleToChild）。
 */
export const DIAGNOSTIC_REASON_CODES = Object.freeze([
  Object.freeze({ code: 'workspace-unresolved', phase: 'revalidation', audience: 'owner-only', visibleToChild: false }),
  Object.freeze({ code: 'record-missing', phase: 'revalidation', audience: 'owner-only', visibleToChild: false }),
  Object.freeze({ code: 'mode-incompatible', phase: 'admission', audience: 'owner-only', visibleToChild: false }),
  Object.freeze({ code: 'owner-proof-unavailable', phase: 'registration', audience: 'owner-only', visibleToChild: false }),
  Object.freeze({ code: 'dormant-not-woken', phase: 'wake', audience: 'owner-only', visibleToChild: false }),
  Object.freeze({ code: 'governance-denied', phase: 'revalidation', audience: 'owner-only', visibleToChild: false }),
  Object.freeze({ code: 'sync-unverified', phase: 'rollback', audience: 'owner-only', visibleToChild: false }),
]);

const OWNER_PROOF_REQUIRED_KEYS = Object.freeze([
  'connectionKey',
  'generation',
  'publicName',
  'proofMode',
  'registrationIdentity',
]);

const OWNER_PROOF_PROVENANCE_KEYS = Object.freeze([
  'wakeTicketId',
  'expectedWakeGeneration',
  'provenanceVerified',
]);

const OWNER_PROOF_ALLOWED_KEYS = new Set([...OWNER_PROOF_REQUIRED_KEYS, ...OWNER_PROOF_PROVENANCE_KEYS]);

const NUMERIC_RECEIPT_FIELDS = new Set(['generation', 'mutationRevision', 'revision', 'expectedRevision']);

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 严格非空：无首尾空白的非空字符串（不修改入参）。 */
export function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

/**
 * 非空白字符串，按原样使用（不 trim、不归一化）；空白串（含纯空白）拒绝。
 * 用于 publicName / recordVersion / connectionKey 等不透明标识符。
 */
export function isNonEmptyExactString(value) {
  return typeof value === 'string' && value.length > 0 && value.trim().length > 0;
}

/** 非负安全整数（拒绝字符串、NaN、Infinity、小数、BigInt）。 */
export function isSafeNonNegInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 正安全整数（>= 1）。 */
export function isSafePosInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** 代次：null（冷待绑定）或非负安全整数（热）。 */
export function isValidGenerationOrNull(value) {
  return value === null || isSafeNonNegInt(value);
}

/**
 * 从 grant.generation 派生 grantMode：null → 'cold-pending'；非负安全整数 → 'warm'；其他 → null。
 * 若显式提供 grant.grantMode，必须与派生结果严格一致，否则视为无效（返回 null）。
 */
export function deriveGrantMode(grant) {
  if (!isRecordObject(grant)) return null;
  try {
    const generation = grant.generation;
    let derived;
    if (generation === null) derived = DELEGATION_GRANT_MODES.COLD_PENDING;
    else if (isSafeNonNegInt(generation)) derived = DELEGATION_GRANT_MODES.WARM;
    else return null;
    if (grant.grantMode !== undefined && grant.grantMode !== derived) return null;
    return derived;
  } catch {
    return null;
  }
}

/**
 * 记录自身或原型链上存在 `sessionAllowlist` 键（即使值为 undefined）即返回 true。
 * `in` 覆盖自身与原型链；读取异常时 fail-closed 返回 true。
 */
export function hasSessionAllowlistProperty(record) {
  if (record === null || typeof record !== 'object') return false;
  try {
    return 'sessionAllowlist' in record || Object.hasOwn(record, 'sessionAllowlist');
  } catch {
    return true;
  }
}

/**
 * 严格校验委托记录（只读、session 注入、显式 recordVersion、显式治理 allow）。
 *
 * @param {unknown} record
 * @param {{ recordVersion?: string, connectionKey?: string, governance?: string,
 *   requireGovernanceAllow?: boolean, stdioRestricted?: boolean }} [expected]
 * @returns {{ ok: true } | { ok: false, code: string, reason: string }}
 */
export function validateStrictDelegatedRecord(record, expected = {}) {
  if (!isRecordObject(expected)) return { ok: false, code: 'invalid-input', reason: 'expected-invalid' };
  if (!isRecordObject(record)) return { ok: false, code: 'invalid-input', reason: 'record-invalid' };
  try {
    if (record.enabled !== true) return { ok: false, code: 'not-visible', reason: 'record-disabled-or-unknown' };
    if (record.injectionMode !== 'session') return { ok: false, code: 'mode-incompatible', reason: 'session-mode-required' };
    if (hasSessionAllowlistProperty(record)) return { ok: false, code: 'mode-incompatible', reason: 'session-allowlist-present' };
    if (expected.stdioRestricted === true || record.stdioRestricted === true) {
      return { ok: false, code: 'policy-denied', reason: 'stdio-restrictions-deny' };
    }

    // 显式 recordVersion：绝不回退到请求版本；缺失/空白/非字符串均拒绝。
    const recordVersion = record.recordVersion;
    if (!isNonEmptyExactString(recordVersion)) return { ok: false, code: 'invalid-input', reason: 'record-version-missing' };
    if (expected.recordVersion !== undefined) {
      if (!isNonEmptyExactString(expected.recordVersion)) {
        return { ok: false, code: 'invalid-input', reason: 'expected-record-version-invalid' };
      }
      if (recordVersion !== expected.recordVersion) return { ok: false, code: 'stale-binding', reason: 'record-version-mismatch' };
    }

    if (expected.connectionKey !== undefined) {
      if (!isNonEmptyExactString(expected.connectionKey)) {
        return { ok: false, code: 'invalid-input', reason: 'expected-connection-key-invalid' };
      }
      const connectionMatches = record.connectionKey === expected.connectionKey || record.key === expected.connectionKey;
      if (!connectionMatches) return { ok: false, code: 'scope-invalid', reason: 'record-connection-mismatch' };
    }

    // 治理与只读：必须显式 allow（来自 expected 或 record），未知/缺失/deny 一律拒绝。
    if (expected.requireGovernanceAllow !== false) {
      if (expected.governance !== 'allow' && record.governance !== 'allow') {
        return { ok: false, code: 'policy-denied', reason: 'governance-denied-or-unknown' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, code: 'invalid-input', reason: 'record-unreadable' };
  }
}

function ownerProofFailure(reason) {
  return { ok: false, code: 'owner-proof-unavailable', reason };
}

/**
 * 校验单个逐工具所有权证明条目（严格对齐契约 ownerProofSchema）。
 * 仅允许 schema 的 5 个字段及冷唤醒 provenance 的 3 个平铺字段；
 * 任何额外字段、缺失字段、错误类型、禁用 proofMode 均拒绝。
 *
 * @param {unknown} entry
 * @param {{ connectionKey?: string, publicName?: string, generation?: number,
 *   registrationIdentity?: string, cold?: boolean, requireProvenance?: boolean,
 *   wakeTicketId?: string, expectedWakeGeneration?: number }} [expected]
 * @returns {{ ok: true, entry: Readonly<object> } | { ok: false, code: 'owner-proof-unavailable', reason: string }}
 */
export function validateOwnerProofEntry(entry, expected = {}) {
  if (!isRecordObject(expected)) return ownerProofFailure('expected-invalid');
  if (!isRecordObject(entry)) return ownerProofFailure('entry-missing');
  try {
    const keys = Object.keys(entry);
    for (const key of keys) {
      if (!OWNER_PROOF_ALLOWED_KEYS.has(key)) return ownerProofFailure(`entry-extra-property:${key}`);
    }

    if (!isNonEmptyExactString(entry.connectionKey)) return ownerProofFailure('connection-key-invalid');
    if (!isSafeNonNegInt(entry.generation)) return ownerProofFailure('generation-invalid');
    if (!isNonEmptyExactString(entry.publicName)) return ownerProofFailure('public-name-invalid');
    if (entry.proofMode === undefined) return ownerProofFailure('proof-mode-missing');
    if (entry.proofMode !== DELEGATION_PROOF_MODES.VERIFIED_OWNER) {
      return ownerProofFailure(
        FORBIDDEN_PROOF_MODES.includes(entry.proofMode) ? 'proof-mode-forbidden' : 'proof-mode-invalid',
      );
    }
    if (!isNonEmptyExactString(entry.registrationIdentity)) return ownerProofFailure('registration-identity-invalid');

    if (expected.connectionKey !== undefined) {
      if (!isNonEmptyExactString(expected.connectionKey) || entry.connectionKey !== expected.connectionKey) {
        return ownerProofFailure('connection-key-mismatch');
      }
    }
    if (expected.publicName !== undefined) {
      if (!isNonEmptyExactString(expected.publicName) || entry.publicName !== expected.publicName) {
        return ownerProofFailure('public-name-mismatch');
      }
    }
    if (expected.generation !== undefined) {
      if (!isSafeNonNegInt(expected.generation) || entry.generation !== expected.generation) {
        return ownerProofFailure('generation-mismatch');
      }
    }
    if (expected.registrationIdentity !== undefined) {
      if (!isNonEmptyExactString(expected.registrationIdentity) || entry.registrationIdentity !== expected.registrationIdentity) {
        return ownerProofFailure('registration-identity-mismatch');
      }
    }

    const hasWakeTicket = entry.wakeTicketId !== undefined;
    const hasExpectedWakeGeneration = entry.expectedWakeGeneration !== undefined;
    const hasProvenanceVerified = entry.provenanceVerified !== undefined;
    if (hasWakeTicket && !isNonEmptyString(entry.wakeTicketId)) return ownerProofFailure('wake-ticket-id-invalid');
    if (hasExpectedWakeGeneration) {
      if (!isSafeNonNegInt(entry.expectedWakeGeneration) || entry.expectedWakeGeneration !== entry.generation) {
        return ownerProofFailure('expected-wake-generation-invalid');
      }
    }
    if (hasProvenanceVerified && typeof entry.provenanceVerified !== 'boolean') {
      return ownerProofFailure('provenance-verified-invalid');
    }

    const coldRequired = expected.cold === true || expected.requireProvenance === true;
    if (coldRequired) {
      if (!isNonEmptyString(expected.wakeTicketId)) return ownerProofFailure('expected-wake-ticket-id-invalid');
      if (!isSafeNonNegInt(expected.expectedWakeGeneration)) return ownerProofFailure('expected-wake-generation-invalid');
      if (!hasWakeTicket) return ownerProofFailure('wake-ticket-id-missing');
      if (entry.wakeTicketId !== expected.wakeTicketId) return ownerProofFailure('wake-ticket-mismatch');
      if (!hasExpectedWakeGeneration) return ownerProofFailure('expected-wake-generation-missing');
      if (entry.expectedWakeGeneration !== expected.expectedWakeGeneration) {
        return ownerProofFailure('expected-wake-generation-mismatch');
      }
      if (entry.provenanceVerified !== true) return ownerProofFailure('provenance-not-verified');
    }

    const normalized = {
      connectionKey: entry.connectionKey,
      generation: entry.generation,
      publicName: entry.publicName,
      proofMode: entry.proofMode,
      registrationIdentity: entry.registrationIdentity,
    };
    if (hasWakeTicket) normalized.wakeTicketId = entry.wakeTicketId;
    if (hasExpectedWakeGeneration) normalized.expectedWakeGeneration = entry.expectedWakeGeneration;
    if (hasProvenanceVerified) normalized.provenanceVerified = entry.provenanceVerified;
    return { ok: true, entry: Object.freeze(normalized) };
  } catch {
    return ownerProofFailure('entry-unreadable');
  }
}

/** 归一化并校验单个证明条目（等价于 validateOwnerProofEntry(entry)）。 */
export function normalizeOwnerProofEntry(entry) {
  return validateOwnerProofEntry(entry);
}

/**
 * 校验 publicName → 所有权证明的精确映射。
 * 每个请求名都必须存在自有精确键并通过 validateOwnerProofEntry；
 * 缺失、额外、重复名一律拒绝（owner-proof-unavailable）。
 *
 * @param {object | Map<string, object>} proofsByName
 * @param {{ publicNames: string[], connectionKey?: string, generation?: number,
 *   registrationIdentity?: string, cold?: boolean, requireProvenance?: boolean,
 *   wakeTicketId?: string, expectedWakeGeneration?: number }} expected
 * @returns {{ ok: true, entries: Readonly<Record<string, Readonly<object>>> }
 *   | { ok: false, code: 'owner-proof-unavailable', reason: string, publicName: string | null }}
 */
export function validateOwnerProofMap(proofsByName, expected = {}) {
  const fail = (reason, publicName = null) => ({
    ok: false,
    code: 'owner-proof-unavailable',
    reason,
    publicName,
  });
  if (!isRecordObject(expected)) return fail('expected-invalid');
  const publicNames = expected.publicNames;
  if (!Array.isArray(publicNames) || publicNames.length === 0) return fail('public-names-invalid');
  const seenNames = new Set();
  for (const name of publicNames) {
    if (!isNonEmptyExactString(name)) return fail('public-names-invalid');
    if (seenNames.has(name)) return fail('public-names-duplicate', name);
    seenNames.add(name);
  }
  if (proofsByName === null || typeof proofsByName !== 'object') return fail('proof-map-invalid');
  const isMap = proofsByName instanceof Map;
  if (!isMap && Array.isArray(proofsByName)) return fail('proof-map-invalid');

  try {
    const hasProof = (name) => {
      if (isMap) return proofsByName.has(name);
      return Object.hasOwn(proofsByName, name);
    };
    for (const name of publicNames) {
      if (!hasProof(name)) return fail('proof-missing', name);
    }
    if (isMap) {
      if (proofsByName.size !== publicNames.length) {
        for (const key of proofsByName.keys()) {
          if (typeof key !== 'string' || !seenNames.has(key)) return fail('proof-extra', typeof key === 'string' ? key : null);
        }
        return fail('proof-count-mismatch');
      }
    } else {
      for (const key of Object.keys(proofsByName)) {
        if (!seenNames.has(key)) return fail('proof-extra', key);
      }
    }

    const pairs = [];
    for (const name of publicNames) {
      const raw = isMap
        ? proofsByName.get(name)
        : Object.getOwnPropertyDescriptor(proofsByName, name)?.value;
      const entryExpected = { publicName: name };
      for (const key of [
        'connectionKey',
        'generation',
        'registrationIdentity',
        'cold',
        'requireProvenance',
        'wakeTicketId',
        'expectedWakeGeneration',
      ]) {
        if (expected[key] !== undefined) entryExpected[key] = expected[key];
      }
      const validated = validateOwnerProofEntry(raw, entryExpected);
      if (!validated.ok) return fail(validated.reason, name);
      pairs.push([name, validated.entry]);
    }
    return { ok: true, entries: Object.freeze(Object.fromEntries(pairs)) };
  } catch {
    return fail('proof-map-unreadable');
  }
}

/**
 * 正向回执校验：只接受 `receipt !== null && typeof receipt === 'object' && receipt.ok === true`。
 * 绝不把 `ok: undefined`、`ok !== false`、裸 true/false 当成功。
 * expected 中每个已指定（非 undefined）的键都必须在回执自有属性中严格 ===；
 * 数值字段（generation/mutationRevision/revision/expectedRevision）同时要求非负安全整数。
 *
 * @param {unknown} receipt
 * @param {Record<string, unknown>} [expected]
 * @returns {{ ok: true } | { ok: false, code: 'sync-unverified', reason: string }}
 */
export function validatePositiveReceipt(receipt, expected = {}) {
  const fail = (reason) => ({ ok: false, code: 'sync-unverified', reason });
  if (!isRecordObject(expected)) return fail('expected-invalid');
  try {
    if (!isRecordObject(receipt) || !Object.hasOwn(receipt, 'ok') || receipt.ok !== true) {
      return fail('receipt-not-positive');
    }
    for (const key of Object.keys(expected)) {
      const expectedValue = expected[key];
      if (expectedValue === undefined) continue;
      if (key === 'ok') {
        if (expectedValue !== true) return fail('expected-ok-not-true');
        continue;
      }
      if (!Object.hasOwn(receipt, key)) return fail(`receipt-field-missing:${key}`);
      const actual = receipt[key];
      if (NUMERIC_RECEIPT_FIELDS.has(key)) {
        if (!isSafeNonNegInt(expectedValue)) return fail(`expected-field-invalid:${key}`);
        if (!isSafeNonNegInt(actual)) return fail(`receipt-field-invalid:${key}`);
        if (actual !== expectedValue) return fail(`receipt-field-mismatch:${key}`);
      } else if (actual !== expectedValue) {
        return fail(`receipt-field-mismatch:${key}`);
      }
    }
    return { ok: true };
  } catch {
    return fail('receipt-unreadable');
  }
}

/**
 * CAS 提交回执校验：
 * - attempts 必须严格为 1（一次且仅一次执行回调）；
 * - callbackResult 与 outerResult 均必须为正向回执，且匹配 expected；
 * - 内外 mutationRevision 均为非负安全整数且严格相等；
 * - 内外 generation 均为非负安全整数且严格相等。
 *
 * @param {{ attempts: unknown, callbackResult: unknown, outerResult: unknown, expected?: object }} input
 * @returns {{ ok: true, mutationRevision: number, generation: number } | { ok: false, code: 'sync-unverified', reason: string }}
 */
export function validateCasCommitReceipt(input) {
  const fail = (reason) => ({ ok: false, code: 'sync-unverified', reason });
  if (!isRecordObject(input)) return fail('cas-input-invalid');
  let attempts;
  let callbackResult;
  let outerResult;
  let expected;
  try {
    attempts = input.attempts;
    callbackResult = input.callbackResult;
    outerResult = input.outerResult;
    expected = input.expected === undefined ? {} : input.expected;
  } catch {
    return fail('cas-input-invalid');
  }
  if (attempts !== 1) return fail('cas-attempts-not-one');
  if (!isRecordObject(expected)) return fail('expected-invalid');

  const callbackCheck = validatePositiveReceipt(callbackResult, expected);
  if (!callbackCheck.ok) return fail(`callback-${callbackCheck.reason}`);
  const outerCheck = validatePositiveReceipt(outerResult, expected);
  if (!outerCheck.ok) return fail(`outer-${outerCheck.reason}`);

  try {
    const callbackRevision = callbackResult.mutationRevision;
    const outerRevision = outerResult.mutationRevision;
    if (!isSafeNonNegInt(callbackRevision) || !isSafeNonNegInt(outerRevision)) {
      return fail('cas-mutation-revision-invalid');
    }
    if (callbackRevision !== outerRevision) return fail('cas-mutation-revision-mismatch');

    const callbackGeneration = callbackResult.generation;
    const outerGeneration = outerResult.generation;
    if (!isSafeNonNegInt(callbackGeneration) || !isSafeNonNegInt(outerGeneration)) {
      return fail('cas-generation-invalid');
    }
    if (callbackGeneration !== outerGeneration) return fail('cas-generation-mismatch');

    return Object.freeze({ ok: true, mutationRevision: outerRevision, generation: outerGeneration });
  } catch {
    return fail('cas-receipt-unreadable');
  }
}

/**
 * 创建严格不可变的委派准备态证明（供 wakeDelegated 返回，core 与 commitDelegated 传递，
 * recheckDelegated 在冷唤醒成功后验证；不弱化旧 checkActivationBlock）。
 *
 * 所有字段必须通过校验：
 * - wakeTicketId 为非空且无首尾空白字符串；expectedWakeGeneration 为非负安全整数；
 * - verifiedGeneration 必须严格等于 expectedWakeGeneration；
 * - grantMode 只能为 'cold-pending' 或 'warm'；
 * - deadlineAt 为非负安全整数（epoch ms）；
 * - proofByName 精确覆盖 publicNames，每项与 connectionKey / expectedWakeGeneration 一致；
 *   冷模式额外要求每项 provenance：wakeTicketId、expectedWakeGeneration、provenanceVerified === true。
 *
 * @param {{ wakeTicketId: string, expectedWakeGeneration: number, connectionKey: string,
 *   publicNames: string[], proofByName: object | Map<string, object>, verifiedGeneration: number,
 *   grantMode: 'cold-pending' | 'warm', deadlineAt: number }} input
 * @returns {Readonly<{ ok: true, kind: 'delegated-readiness', wakeTicketId: string,
 *   expectedWakeGeneration: number, connectionKey: string, publicNames: readonly string[],
 *   proofByName: Readonly<Record<string, Readonly<object>>>, verifiedGeneration: number,
 *   grantMode: string, deadlineAt: number }> | { ok: false, code: string, reason: string, publicName?: string }}
 */
export function createDelegatedReadinessProof(input) {
  const fail = (code, reason, publicName) => (
    publicName === undefined ? { ok: false, code, reason } : { ok: false, code, reason, publicName }
  );
  if (!isRecordObject(input)) return fail('invalid-input', 'readiness-input-invalid');
  try {
    const {
      wakeTicketId,
      expectedWakeGeneration,
      connectionKey,
      publicNames,
      proofByName,
      verifiedGeneration,
      grantMode,
      deadlineAt,
    } = input;
    if (!isNonEmptyString(wakeTicketId)) return fail('invalid-input', 'wake-ticket-id-invalid');
    if (!isSafeNonNegInt(expectedWakeGeneration)) return fail('invalid-input', 'expected-wake-generation-invalid');
    if (!isNonEmptyExactString(connectionKey)) return fail('invalid-input', 'connection-key-invalid');
    if (!isSafeNonNegInt(verifiedGeneration)) return fail('invalid-input', 'verified-generation-invalid');
    if (verifiedGeneration !== expectedWakeGeneration) return fail('stale-binding', 'verified-generation-mismatch');
    if (grantMode !== DELEGATION_GRANT_MODES.COLD_PENDING && grantMode !== DELEGATION_GRANT_MODES.WARM) {
      return fail('invalid-input', 'grant-mode-invalid');
    }
    if (!isSafeNonNegInt(deadlineAt)) return fail('invalid-input', 'deadline-invalid');
    if (!Array.isArray(publicNames) || publicNames.length === 0) return fail('invalid-input', 'public-names-invalid');

    const cold = grantMode === DELEGATION_GRANT_MODES.COLD_PENDING;
    const mapExpected = {
      publicNames,
      connectionKey,
      generation: expectedWakeGeneration,
    };
    if (cold) {
      mapExpected.cold = true;
      mapExpected.wakeTicketId = wakeTicketId;
      mapExpected.expectedWakeGeneration = expectedWakeGeneration;
    }
    const mapCheck = validateOwnerProofMap(proofByName, mapExpected);
    if (!mapCheck.ok) return fail(mapCheck.code, mapCheck.reason, mapCheck.publicName ?? undefined);

    const frozenProofByName = Object.freeze(Object.fromEntries(Object.entries(mapCheck.entries)));
    return Object.freeze({
      ok: true,
      kind: 'delegated-readiness',
      wakeTicketId,
      expectedWakeGeneration,
      connectionKey,
      publicNames: Object.freeze([...publicNames]),
      proofByName: frozenProofByName,
      verifiedGeneration,
      grantMode,
      deadlineAt,
    });
  } catch {
    return fail('invalid-input', 'readiness-input-unreadable');
  }
}
