import { DIAGNOSTIC_REASON_CODES } from './delegation-contract.js';

export { DIAGNOSTIC_REASON_CODES };

/**
 * 受信任委托诊断：仅限所有者（owner-only）的只读阶段/原因码投影。
 *
 * 写入只接受白名单内的 stage/phase 与 code 组合，存储严格脱敏的快照
 * （绝不保留 connectionKey、路径、rawError、token 等额外字段）。
 * 读取默认必须配置独立的可信 `verifyOwnerChannel`，仅信任它返回的
 * `{ ok: true, ownerPrincipalId }`；通道自报的 `authenticated` /
 * `channel: 'owner-ui'` / `principalId` 不能单独作为授权依据。
 * 只有显式测试模式（`allowUnverifiedTestChannel: true`）才允许在未配置
 * 校验器时退回通道自报身份。
 * 未配置可信校验器、校验结果非正向、校验器抛错、通道为 child、
 * 或校验出的 owner 与记录归属不一致时，一律返回统一的
 * `{ ok: false, code: 'unavailable' }`，避免枚举与泄露。
 * 本模块纯只读：不触发任何状态刷新、清理、唤醒或配置写入。
 */

const PHASE_BY_CODE = new Map(DIAGNOSTIC_REASON_CODES.map((entry) => [entry.code, entry.phase]));

function unavailable() {
  return { ok: false, code: 'unavailable' };
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isObjectRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 创建诊断存储。
 * @param {{
 *   verifyOwnerChannel?: (channel: unknown) => unknown,
 *   allowUnverifiedTestChannel?: boolean,
 * }} [deps]
 *   `verifyOwnerChannel` 为独立注入的可信通道校验器，必须返回
 *   `{ ok: true, ownerPrincipalId }`（ownerPrincipalId 为非空白字符串）才放行；
 *   任何其他返回值或抛错均按 fail-closed 拒绝。
 *   `allowUnverifiedTestChannel: true` 仅用于显式测试模式：未配置校验器时
 *   允许退回通道自报的 `principalId`；其他任何值（含字符串 `'true'`）均不启用。
 *   已配置校验器时以校验器为准，测试模式开关不会绕过校验器。
 * @returns {{ record: (entry: object) => { ok: boolean, code?: string }, readOwnerDiagnostic: (channel: unknown, opaqueRef: unknown) => object }}
 */
export function createDelegationDiagnostics(deps = {}) {
  let verifyOwnerChannel;
  let allowUnverifiedTestChannel = false;
  try {
    if (isObjectRecord(deps)) {
      verifyOwnerChannel = deps.verifyOwnerChannel;
      allowUnverifiedTestChannel = deps.allowUnverifiedTestChannel === true;
    }
  } catch {
    verifyOwnerChannel = undefined;
    allowUnverifiedTestChannel = false;
  }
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

  function isOwnerChannelShape(channel) {
    if (!isObjectRecord(channel)) return false;
    if (channel.authenticated !== true) return false;
    if (channel.channel !== 'owner-ui') return false;
    if (channel.isChildChannel === true) return false;
    if (!isNonBlankString(channel.principalId)) return false;
    return true;
  }

  /**
   * 解析可信 owner：
   * - 配置了校验器时必须返回非数组对象且 ok === true，ownerPrincipalId 为非空白字符串；
   * - 未配置校验器时仅显式测试模式允许使用通道自报 principalId；
   * - 其余情况返回 null（fail-closed）。
   * 任何抛错由调用方 try/catch 统一转为 unavailable。
   */
  function resolveVerifiedOwnerPrincipalId(channel) {
    if (verifyOwnerChannel !== undefined) {
      if (typeof verifyOwnerChannel !== 'function') return null;
      const verification = verifyOwnerChannel(channel);
      if (!isObjectRecord(verification)) return null;
      if (verification.ok !== true) return null;
      const ownerPrincipalId = verification.ownerPrincipalId;
      if (!isNonBlankString(ownerPrincipalId)) return null;
      return ownerPrincipalId;
    }
    if (allowUnverifiedTestChannel !== true) return null;
    const claimedPrincipalId = channel.principalId;
    if (!isNonBlankString(claimedPrincipalId)) return null;
    return claimedPrincipalId;
  }

  function readOwnerDiagnostic(trustedOwnerChannel, opaqueRef) {
    try {
      if (!isOwnerChannelShape(trustedOwnerChannel)) return unavailable();
      if (!isNonBlankString(opaqueRef)) return unavailable();
      const ownerPrincipalId = resolveVerifiedOwnerPrincipalId(trustedOwnerChannel);
      if (ownerPrincipalId === null) return unavailable();
      const stored = records.get(opaqueRef);
      if (stored === undefined) return unavailable();
      if (stored.ownerPrincipalId !== ownerPrincipalId) return unavailable();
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
