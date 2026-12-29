/**
 * 受信任委托诊断：仅限所有者（owner-only）的只读阶段/原因码投影。
 *
 * 写入只接受白名单内的 stage/phase 与 code 组合，存储严格脱敏的快照
 * （绝不保留 connectionKey、路径、rawError、token 等额外字段）。
 * 读取要求独立认证的 Host owner-ui 通道且记录归属同一 principalId；
 * 其余情况一律返回统一的 `{ ok: false, code: 'unavailable' }`，避免枚举与泄露。
 * 本模块纯只读：不触发任何状态刷新、清理、唤醒或配置写入。
 */

/**
 * 与 `docs/specs/trusted-subagent-mcp-delegation.contract.json` 的
 * `diagnosticReasonCodes` 逐项一致（code / phase / audience / visibleToChild）。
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

const PHASE_BY_CODE = new Map(DIAGNOSTIC_REASON_CODES.map((entry) => [entry.code, entry.phase]));

function unavailable() {
  return { ok: false, code: 'unavailable' };
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 创建诊断存储。
 * @param {{ verifyOwnerChannel?: (channel: unknown) => boolean }} [deps]
 *   `verifyOwnerChannel` 为可选注入的更强通道校验；必须返回 `true` 才放行，
 *   任何其他返回值或抛错均按 fail-closed 拒绝。
 * @returns {{ record: (entry: object) => { ok: boolean, code?: string }, readOwnerDiagnostic: (channel: unknown, opaqueRef: unknown) => object }}
 */
export function createDelegationDiagnostics(deps = {}) {
  const verifyOwnerChannel = deps?.verifyOwnerChannel;
  /** @type {Map<string, { ownerPrincipalId: string, phase: string, code: string, visibleToChild: false }>} */
  const records = new Map();

  function record(entry) {
    try {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return unavailable();
      const opaqueRef = entry.opaqueRef;
      const ownerPrincipalId = entry.ownerPrincipalId;
      const code = entry.code;
      const phase = entry.phase;
      const visibleToChild = entry.visibleToChild;
      if (!isNonBlankString(opaqueRef) || !isNonBlankString(ownerPrincipalId)) return unavailable();
      if (typeof code !== 'string' || !PHASE_BY_CODE.has(code)) return unavailable();
      const expectedPhase = PHASE_BY_CODE.get(code);
      if (phase !== undefined && phase !== expectedPhase) return unavailable();
      if (visibleToChild !== undefined && visibleToChild !== false) return unavailable();
      // 白名单快照：只保留允许字段，丢弃任何额外/敏感字段。
      records.set(opaqueRef, Object.freeze({
        ownerPrincipalId,
        phase: expectedPhase,
        code,
        visibleToChild: false,
      }));
      return { ok: true };
    } catch {
      return unavailable();
    }
  }

  function isTrustedOwnerChannel(channel) {
    if (channel === null || typeof channel !== 'object' || Array.isArray(channel)) return false;
    if (channel.authenticated !== true) return false;
    if (channel.channel !== 'owner-ui') return false;
    if (channel.isChildChannel === true) return false;
    if (typeof channel.principalId !== 'string' || channel.principalId.trim().length === 0) return false;
    if (verifyOwnerChannel !== undefined) {
      if (typeof verifyOwnerChannel !== 'function') return false;
      if (verifyOwnerChannel(channel) !== true) return false;
    }
    return true;
  }

  function readOwnerDiagnostic(trustedOwnerChannel, opaqueRef) {
    try {
      if (!isTrustedOwnerChannel(trustedOwnerChannel)) return unavailable();
      if (!isNonBlankString(opaqueRef)) return unavailable();
      const stored = records.get(opaqueRef);
      if (stored === undefined) return unavailable();
      if (stored.ownerPrincipalId !== trustedOwnerChannel.principalId) return unavailable();
      return {
        ok: true,
        detail: { phase: stored.phase, code: stored.code, visibleToChild: false },
      };
    } catch {
      return unavailable();
    }
  }

  return Object.freeze({ record, readOwnerDiagnostic });
}
