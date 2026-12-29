/**
 * Per-Agent MCP tool visibility.
 *
 * Connections remain provisioned; this controller only narrows the Host tool
 * view and dispatch boundary. Temporary activations belong to a live Agent.
 * Static permissions are always read from the current connection record.
 */

import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { isSessionAllowed, requiresSessionAllowlist } from './session-allowlist.js';
import { createTurnIdleGrant, MAX_TURN_IDLE_MINUTES, readLiveTurn } from './turn-idle-grant.js';
import { blockedServerPrefix } from './governance.js';
import { HOST_SERVER_NAME_PATTERN } from './util.js';
import { conflictingServerNames } from './tool-ownership.js';
import {
  DELEGATION_GRANT_MODES,
  DELEGATION_STATES,
  isNonEmptyExactString,
  isNonEmptyString,
  isSafeNonNegInt,
  validateCasCommitReceipt,
  validateOwnerProofMap,
  validatePositiveReceipt,
  validateStrictDelegatedRecord,
} from './delegation-contract.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);
import { readAgentRestrictableNames, readHostToolNames, supportsHostToolNames } from './host-tool-names.js';

export const INJECTION_MODES = ['always', 'session', 'session-allowlist'];
export const DEFAULT_SESSION_TOOL_TTL_MINUTES = 30;
export const MAX_SESSION_TOOL_TTL_MINUTES = 30;

/** Only an omitted mode denotes a legacy always-on record. */
export function normalizeInjectionMode(value, { t = tZh } = {}) {
  if (value === undefined) return 'always';
  if (!INJECTION_MODES.includes(value)) throw new Error(t('不支持的工具注入模式: {value}', { value }));
  return value;
}

function normalizeTtlMinutes(value, { t = tZh } = {}) {
  if (value === undefined || value === null) return DEFAULT_SESSION_TOOL_TTL_MINUTES;
  const ttl = Number(value);
  if (!Number.isFinite(ttl) || ttl < 1 || ttl > MAX_SESSION_TOOL_TTL_MINUTES) {
    throw new Error(t('ttlMinutes 必须介于 1 与 {max} 之间', { max: MAX_SESSION_TOOL_TTL_MINUTES }));
  }
  return ttl;
}

/** tools/change 合并窗口：冷启动期 syncTools() 逐个注册工具，每次都会同步触发
 * tools/change；固定窗口合并把一次突发合并为一次 refresh，避免平方级开销。
 * 固定窗口（而非 trailing debounce）：窗口内新事件不重置计时器，避免持续
 * 突发导致刷新饥饿。显式变更（activate / deactivate / forgetConnection /
 * agent/created / 初次挂载）仍同步 refresh()，不走该窗口。 */
export const TOOLS_CHANGE_COALESCE_MS = 50;

let pluginInstanceSequence = 0;

const DELEGATION_INVALIDATION_REASONS = new Set([
  'ttl-expiry', 'task-end', 'revoke', 'workspace-change', 'record-change', 'generation-change',
  'instance-swap', 'host-restart', 'plugin-restart', 'late-arrival-timeout',
]);

const KNOWN_CAS_REJECTIONS = new Set([
  'grant-already-consumed', 'grant-revoked', 'grant-consumed', 'cas-conflict', 'revision-mismatch',
  'tx-mismatch', 'tx-replay', 'tx-invalidated', 'instance-mismatch', 'generation-mismatch',
  'generation-missing', 'host-unavailable', 'record-change', 'record-missing', 'scope-mismatch',
  'governance-denied', 'mode-incompatible', 'owner-proof-unavailable', 'expired', 'task-ended',
  'workspace-change', 'stale-binding', 'revision-conflict', 'policy-denied', 'scope-invalid',
  'authority-invalid', 'precondition-failed', 'not-ready', 'wake-unverified',
  'recheck-failed', 'lazy-blocked', 'clock-invalid',
]);

function uniqueNames(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim()))].sort();
}

function sameNames(left, right) {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function agentLabel(agent) {
  return String(agent?.id ?? 'unknown');
}

/** Host-enforced session visibility for MCP business tools. */
export function createSessionToolInjectionController(ctx, {
  getRecords,
  workspaceIdForAgent,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  checkLazyActivationBlock = null,
  onConsumersChanged = null,
  onVisibilityChange,
  describeRecord = (record) => record.description ?? '',
  now = () => Date.now(),
  monotonicNow = () => performance.now(),
  idleMinutes,
  logger,
  t = tZh,
} = {}) {
  const turnIdle = idleMinutes !== undefined;
  if (turnIdle && (typeof idleMinutes !== 'number' || !Number.isFinite(idleMinutes)
      || idleMinutes <= 0 || idleMinutes > MAX_TURN_IDLE_MINUTES)) {
    throw new RangeError('invalid session idle period');
  }
  let turnFeedMounted = false;
  let disposed = false;
  let agentsMounted = false;
  let mountedAgentCtx = null;
  let agentMountDispose = null;
  let expiryTimer = null;
  let toolsChangeTimer = null;
  let syncing = false;
  let burst = null;
  let lastObserved = [];
  let visibilityFailures = new Map();
  const restrictions = new Map();
  const states = new Map();
  // Delegated leases are intentionally stored outside `states[agent].activations`.
  // A delegated grant can never overwrite, extend, or delete a manual activation.
  const delegated = new Map();          // agent -> Map<leaseId, lease>
  const delegatedByName = new Map();    // agent -> Map<exact publicName, Set<leaseId>>
  const delegatedByTx = new Map();      // txId -> Map<exact publicName, lease>
  const consumedGrants = new Map();     // grantId -> { txId, status, at }
  const usedTxIds = new Set();
  const executionGates = new Map();     // txId -> blocked execution gate
  const reservedCallIds = new Set();    // `${agentToken}|${publicName}|${callId}`
  const agentTokens = new WeakMap();
  const agentWriteQueues = new Map();   // agent -> tail promise for shared manual/delegated revision writes
  const pendingHostRevocations = new Map(); // txId -> { txId, grantId, agent, reason, status, at }
  let nextLeaseSequence = 0;
  let nextEntryVersion = 0;
  let nextAgentToken = 0;
  const pluginEpoch = `plugin-instance-${++pluginInstanceSequence}`;

  const records = () => [...getRecords()];
  const inaccessible = Object.freeze({ injectionMode: 'session-allowlist' });

  function readRecords() {
    try {
      const rows = records();
      if (rows.every((row) => typeof row?.serverName === 'string' && row.serverName)) return rows;
    } catch {}
    // Missing configuration is not the same as an empty table.
    return null;
  }

  function recordForPublicName(name, rows) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    if (rows === undefined) rows = readRecords();
    if (!rows) return inaccessible;
    const matches = [];
    for (const record of rows) {
      const exact = name.startsWith(`mcp__${record.serverName.trim()}__`);
      if (!HOST_SERVER_NAME_PATTERN.test(record.serverName)) {
        // Legacy, quarantined or stale records can still have Host tools.
        if (exact || name.startsWith(blockedServerPrefix(record.serverName))) return inaccessible;
      } else if (exact) matches.push(record);
    }
    // A second server named e.g. "a__b" must not bypass "a" for tool "b__read".
    if (matches.length > 1 && (matches.some(requiresSessionAllowlist) || conflictingServerNames(matches).size)) return inaccessible;
    return matches.sort((a, b) => b.serverName.length - a.serverName.length)[0] ?? null;
  }

  function observedPublicNames(rows = readRecords()) {
    try {
      return readHostToolNames(ctx.tools, { t })
        .filter((name) => typeof name === 'string' && recordForPublicName(name, rows))
        .sort();
    } catch (error) {
      logger?.warn?.(`session injection read Host tools failed: ${error.message}`);
      return null;
    }
  }

  function stateFor(agent, create = false) {
    let state = states.get(agent);
    if (!state && create) {
      state = { revision: 0, activations: new Map() };
      states.set(agent, state);
    }
    return state;
  }

  // ---- Trusted delegated leases (independent from manual activations) ----
  // Delegated leases never share storage with `state.activations`: a manual
  // activation keeps its original TTL/source, and delegated rollback can only
  // remove the exact entry owned by its transaction id + entry version.

  function agentToken(agent) {
    if (!agent || typeof agent !== 'object') return 'none';
    let token = agentTokens.get(agent);
    if (!token) {
      nextAgentToken += 1;
      token = `agent-${nextAgentToken}`;
      agentTokens.set(agent, token);
    }
    return token;
  }

  function agentInstanceIdOf(agent) {
    const value = agent?.agentInstanceId ?? agent?.instanceId ?? null;
    return typeof value === 'string' && value ? value : null;
  }

  function nonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function isSafeNonNegativeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  /** One serialization boundary per Agent for manual and delegated revision writes. */
  function serializeAgentWrite(agent, task) {
    const previous = agentWriteQueues.get(agent) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => {}, () => {});
    agentWriteQueues.set(agent, tail);
    tail.then(() => {
      if (agentWriteQueues.get(agent) === tail) agentWriteQueues.delete(agent);
    });
    return run;
  }

  /** Positive Host receipt: object with own `ok: true` and all expected binding fields. */
  function positiveReceiptCheck(receipt, expected) {
    try {
      if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) return { ok: false };
      const expectedForCheck = { ok: true };
      for (const [key, value] of Object.entries(expected)) {
        if (value === undefined) continue;
        expectedForCheck[key] = value;
      }
      return validatePositiveReceipt(receipt, expectedForCheck);
    } catch {
      return { ok: false };
    }
  }

  function hostRevokePositive(lease, result) {
    try {
      if (result === null || typeof result !== 'object' || Array.isArray(result) || result.ok !== true) return false;
      return validatePositiveReceipt(result, {
        ok: true,
        txId: lease.txId,
        grantId: lease.grantId,
        childAgentInstanceId: lease.childAgentInstanceId,
      }).ok;
    } catch {
      return false;
    }
  }

  /** Fire a Host revoke for a locally invalidated lease and remember unconfirmed results. */
  function trackHostRevoke(lease, reason) {
    let at = null;
    try { at = now(); } catch {}
    const record = {
      txId: lease.txId, grantId: lease.grantId, agent: lease.agent,
      reason, status: 'unconfirmed', at,
    };
    pendingHostRevocations.set(lease.txId, record);
    const hostTx = lease.hostTx;
    if (typeof hostTx?.revokeGrant !== 'function') return Promise.resolve({ ok: false });
    return Promise.resolve().then(() => hostTx.revokeGrant({
      grantId: lease.grantId,
      txId: lease.txId,
      childAgentInstanceId: lease.childAgentInstanceId,
      connectionKey: lease.connectionKey,
      publicNames: [...lease.publicNames],
      reason,
    })).then((result) => {
      if (hostRevokePositive(lease, result)) {
        record.status = 'confirmed';
        lease.grantRevoked = true;
        if (pendingHostRevocations.get(lease.txId) === record) pendingHostRevocations.delete(lease.txId);
      } else {
        record.status = 'unconfirmed';
      }
      return result;
    }, () => {
      record.status = 'unconfirmed';
      return null;
    });
  }

  function addLeaseToIndex(lease) {
    let leases = delegated.get(lease.agent);
    if (!leases) { leases = new Map(); delegated.set(lease.agent, leases); }
    leases.set(lease.leaseId, lease);
    let names = delegatedByName.get(lease.agent);
    if (!names) { names = new Map(); delegatedByName.set(lease.agent, names); }
    for (const publicName of lease.publicNames) {
      let ids = names.get(publicName);
      if (!ids) { ids = new Set(); names.set(publicName, ids); }
      ids.add(lease.leaseId);
    }
    let byTx = delegatedByTx.get(lease.txId);
    if (!byTx) { byTx = new Map(); delegatedByTx.set(lease.txId, byTx); }
    for (const publicName of lease.publicNames) byTx.set(publicName, lease);
  }

  function detachLeaseFromIndex(lease, { onlyIfEntryVersion = null } = {}) {
    if (onlyIfEntryVersion !== null && lease.entryVersion !== onlyIfEntryVersion) return false;
    const leases = delegated.get(lease.agent);
    let present = false;
    if (leases) {
      if (leases.get(lease.leaseId) === lease) {
        leases.delete(lease.leaseId);
        present = true;
      }
      if (leases.size === 0) delegated.delete(lease.agent);
    }
    const names = delegatedByName.get(lease.agent);
    if (names) {
      for (const publicName of lease.publicNames) {
        const ids = names.get(publicName);
        if (!ids) continue;
        ids.delete(lease.leaseId);
        if (ids.size === 0) names.delete(publicName);
      }
      if (names.size === 0) delegatedByName.delete(lease.agent);
    }
    const byTx = delegatedByTx.get(lease.txId);
    if (byTx) {
      for (const publicName of lease.publicNames) {
        if (byTx.get(publicName) === lease) byTx.delete(publicName);
      }
      if (byTx.size === 0) delegatedByTx.delete(lease.txId);
    }
    return present;
  }

  function hasDelegatedLeases(agent) {
    return (delegated.get(agent)?.size ?? 0) > 0;
  }

  function activeLeasesFor(agent, publicName) {
    const ids = delegatedByName.get(agent)?.get(publicName);
    if (!ids) return [];
    const leases = delegated.get(agent);
    const result = [];
    for (const leaseId of ids) {
      const lease = leases?.get(leaseId);
      if (lease && lease.status === 'active') result.push(lease);
    }
    return result;
  }

  function hasPendingDelegated(agent, publicName) {
    const ids = delegatedByName.get(agent)?.get(publicName);
    if (!ids) return false;
    const leases = delegated.get(agent);
    for (const leaseId of ids) {
      const lease = leases?.get(leaseId);
      if (lease && (lease.status === 'staged' || lease.status === 'pending-sync')) return true;
    }
    return false;
  }

  function leaseBlockedByGate(lease) {
    const gate = executionGates.get(lease.txId);
    return Boolean(gate && gate.blocked);
  }

  function hasUnconfirmedDelegatedBlock(agent, publicName) {
    for (const gate of executionGates.values()) {
      if (gate.agent === agent && gate.blocked && !gate.rollbackConfirmed && gate.publicNames.has(publicName)) return true;
    }
    return false;
  }

  function delegatedActiveValid(agent, publicName, at = now()) {
    if (hasUnconfirmedDelegatedBlock(agent, publicName)) return false;
    for (const lease of activeLeasesFor(agent, publicName)) {
      if (lease.revokedReason || lease.blocked || leaseBlockedByGate(lease)) continue;
      if (lease.maskConfirmed !== true) continue;
      if (lease.agent !== agent || !lease.publicNames.includes(publicName)) continue;
      if (!(lease.issuedAt <= at && at < lease.expiresAt)) continue;
      if (!(Number.isSafeInteger(lease.remainingUses) && lease.remainingUses > 0)) continue;
      return true;
    }
    return false;
  }

  function hasRemainingSource(agent, publicName, excludedTxId, at = now()) {
    if (activationValid(agent, publicName, at)) return true;
    for (const lease of activeLeasesFor(agent, publicName)) {
      if (lease.txId === excludedTxId) continue;
      if (lease.revokedReason || lease.blocked || leaseBlockedByGate(lease)) continue;
      if (lease.maskConfirmed !== true) continue;
      if (!(lease.issuedAt <= at && at < lease.expiresAt)) continue;
      if (!(Number.isSafeInteger(lease.remainingUses) && lease.remainingUses > 0)) continue;
      return true;
    }
    return false;
  }

  function denyMaskCovers(agent, publicName) {
    for (const layer of restrictions.get(agent) ?? []) {
      if (!layer.retiring && !layer.allow && layer.denied.includes(publicName)) return true;
    }
    return false;
  }

  function ensureExecutionGate(agent, txId, publicNames, reason) {
    let gate = executionGates.get(txId);
    if (!gate) {
      gate = {
        txId, agent, publicNames: new Set(), blocked: true,
        rollbackConfirmed: false, reason: reason ?? null, createdAt: now(),
      };
      executionGates.set(txId, gate);
    }
    for (const publicName of publicNames ?? []) gate.publicNames.add(publicName);
    if (reason && !gate.reason) gate.reason = reason;
    return gate;
  }

  function clearDelegated(agent, reason = 'instance-swap') {
    const leases = [...(delegated.get(agent)?.values() ?? [])];
    for (const lease of leases) {
      detachLeaseFromIndex(lease);
      lease.status = 'revoked';
      lease.revokedReason ??= reason;
      lease.revokedAt ??= now();
      lease.blocked = true;
      lease.maskConfirmed = false;
      if (consumedGrants.get(lease.grantId)?.status === 'consumed') {
        consumedGrants.set(lease.grantId, { txId: lease.txId, status: 'revoked', at: lease.revokedAt });
      }
      trackHostRevoke(lease, reason);
    }
    for (const [txId, gate] of [...executionGates]) {
      if (gate.agent === agent) executionGates.delete(txId);
    }
    return leases;
  }

  function purgeDelegated(agent, observedSet, at = now()) {
    const leases = delegated.get(agent);
    if (!leases) return { changed: false, removedKeys: new Set() };
    let changed = false;
    const removedKeys = new Set();
    const rows = readRecords();
    for (const lease of [...leases.values()]) {
      let reason = null;
      if (lease.issuedAt > at || lease.expiresAt <= at) reason = 'ttl-expiry';
      for (const publicName of lease.publicNames) {
        if (reason) break;
        if (observedSet && !observedSet.has(publicName)) reason = 'tool-unobserved';
      }
      if (!reason && rows) {
        const record = rows.find((candidate) => candidate.key === lease.connectionKey) ?? null;
        if (!record || record.enabled === false || requiresSessionAllowlist(record)
            || record.injectionMode !== 'session'
            || (record.recordVersion !== undefined && record.recordVersion !== lease.recordVersion)) {
          reason = 'record-change';
        }
        for (const publicName of lease.publicNames) {
          if (reason) break;
          const owner = recordForPublicName(publicName, rows);
          if (!owner || owner.key !== lease.connectionKey
              || (owner.recordVersion !== undefined && owner.recordVersion !== lease.recordVersion)) {
            reason = 'scope-changed';
          }
        }
      }
      if (!reason) continue;
      detachLeaseFromIndex(lease);
      lease.status = 'revoked';
      lease.revokedReason ??= reason;
      lease.revokedAt ??= at;
      lease.blocked = true;
      lease.maskConfirmed = false;
      if (lease.connectionKey) removedKeys.add(lease.connectionKey);
      changed = true;
      if (consumedGrants.get(lease.grantId)?.status === 'consumed') {
        consumedGrants.set(lease.grantId, { txId: lease.txId, status: 'revoked', at });
      }
      const revokeReason = DELEGATION_INVALIDATION_REASONS.has(reason) ? reason : 'record-change';
      trackHostRevoke(lease, revokeReason);
    }
    return { changed, removedKeys };
  }

  function readAgentTurn(agent) {
    return turnFeedMounted ? readLiveTurn(mountedAgentCtx?.agents, agent) : null;
  }

  function expired(agent, activation, at) {
    return activation.turnIdle
      ? !activation.turnIdle.valid(readAgentTurn(agent), monotonicNow())
      : activation.expiresAt <= at;
  }

  function activationValid(agent, publicName, at = now()) {
    const activation = stateFor(agent)?.activations.get(publicName);
    return Boolean(activation && !expired(agent, activation, at));
  }

  function purgeState(agent, observedSet, at = now()) {
    const state = stateFor(agent);
    if (!state) return false;
    let changed = false;
    const removedKeys = new Set();
    for (const [publicName, activation] of state.activations) {
      const record = recordForPublicName(publicName);
      if (expired(agent, activation, at)
          || (observedSet && !observedSet.has(publicName))
          || !record
          || record.key !== activation.connectionKey
          || record.enabled === false
          || requiresSessionAllowlist(record)
          || record.injectionMode !== 'session') {
        state.activations.delete(publicName);
        if (activation.connectionKey) removedKeys.add(activation.connectionKey);
        changed = true;
      }
    }
    const delegatedResult = purgeDelegated(agent, observedSet, at);
    if (delegatedResult.changed) {
      changed = true;
      for (const key of delegatedResult.removedKeys) removedKeys.add(key);
    }
    if (changed) state.revision += 1;
    if (state.activations.size === 0 && state.revision === 0 && !hasDelegatedLeases(agent)) states.delete(agent);
    if (removedKeys.size) notifyConsumersChanged(removedKeys);
    return changed;
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    expiryTimer = null;
    if (disposed) return;
    let nextWait = Number.POSITIVE_INFINITY;
    const at = now();
    const tick = monotonicNow();
    for (const state of states.values()) {
      for (const activation of state.activations.values()) {
        if (activation.turnIdle) {
          if (activation.turnIdle.deadline !== null) nextWait = Math.min(nextWait, activation.turnIdle.deadline - tick);
        } else nextWait = Math.min(nextWait, activation.expiresAt - at);
      }
    }
    for (const leases of delegated.values()) {
      for (const lease of leases.values()) {
        if (lease.status === 'active' || lease.status === 'pending-sync' || lease.status === 'staged') {
          nextWait = Math.min(nextWait, lease.expiresAt - at);
        }
      }
    }
    if (!Number.isFinite(nextWait)) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      refresh();
    }, Math.min(2 ** 31 - 1, Math.max(0, Math.ceil(nextWait))));
    expiryTimer.unref?.();
  }

  function clearToolsChangeTimer() {
    if (toolsChangeTimer !== null) {
      clearTimeout(toolsChangeTimer);
      toolsChangeTimer = null;
    }
  }

  function invalidateAbsentActivations() {
    // 工具一旦被注销就立即失效旧激活：执行守卫直接读激活状态，等合并窗口
    // 到期再清理会让已注销工具在 50ms 内仍可执行。只清理激活状态，不重装
    // 可见性 restriction——可见性刷新仍按窗口批量进行。
    // 只有存在已激活工具时才需要采样：冷启动期尚未有任何激活，不做逐事件
    // 名称读取，合并窗口的收益不受影响；读取失败时不清理，由 refresh() 的
    // 失败路径保留原状态（与主分支行为一致）。
    let hasActivation = false;
    for (const state of states.values()) if (state.activations.size > 0) { hasActivation = true; break; }
    if (!hasActivation) {
      for (const leases of delegated.values()) {
        for (const lease of leases.values()) {
          if (lease.status === 'active' || lease.status === 'pending-sync') { hasActivation = true; break; }
        }
        if (hasActivation) break;
      }
    }
    if (!hasActivation) return;
    const observed = observedPublicNames();
    if (observed === null) return;
    const observedSet = new Set(observed);
    for (const agent of [...states.keys()]) purgeState(agent, observedSet);
  }

  function scheduleToolsChangeRefresh() {
    if (disposed || !agentsMounted || syncing) return;
    if (burst?.protected) return invalidateAbsentActivations();
    const rows = readRecords();
    if (!rows || rows.some(requiresSessionAllowlist)) return refresh(true);
    // 窗口内的每一次事件都要处理：注销可能发生在窗口内的任意一次事件上，
    // 只在窗口开始时处理一次会漏掉中途消失又重注册的工具。
    invalidateAbsentActivations();
    if (toolsChangeTimer !== null) return;
    toolsChangeTimer = setTimeout(() => {
      toolsChangeTimer = null;
      refresh();
    }, TOOLS_CHANGE_COALESCE_MS);
    toolsChangeTimer.unref?.();
  }

  function deniedNames(agent, observed, visibleKeys, rows = readRecords()) {
    const at = now();
    return observed.filter((name) => {
      const record = recordForPublicName(name, rows);
      if (!record || (visibleKeys && !visibleKeys.has(record.key))) return false;
      if (requiresSessionAllowlist(record)) return !disposeGuard || !isSessionAllowed(record, agent);
      return record.enabled !== false
        && record.injectionMode === 'session'
        && !activationValid(agent, name, at)
        && !delegatedActiveValid(agent, name, at);
    });
  }

  function removeLayers(agent, keep) {
    const layers = restrictions.get(agent);
    if (!layers) return true;
    let complete = true;
    for (const layer of layers) {
      if (layer === keep) continue;
      try {
        layer.dispose();
        layers.delete(layer);
      } catch {
        // Retain the only cleanup handle for retry, but do not rely on a
        // layer whose disposal may already have partially succeeded.
        layer.retiring = true;
        complete = false;
        logger?.warn?.('session injection removal failed for an Agent');
      }
    }
    if (!layers.size) restrictions.delete(agent);
    return complete;
  }

  function installRestriction(agent, denied, temporary = false) {
    if (!temporary && !denied.length) return removeLayers(agent);
    const layers = restrictions.get(agent) ?? new Set();
    if (!temporary) {
      for (const layer of layers) {
        if (!layer.retiring && !layer.allow && sameNames(layer.denied, denied)) return removeLayers(agent, layer);
      }
    }
    try {
      // Keep the old layer until the replacement is installed.
      const allow = temporary && readAgentRestrictableNames(ctx.tools, agent);
      if (temporary && !allow) return false;
      const dispose = agent.ctx.tools.restrict(temporary ? { allow, deny: denied } : { deny: denied });
      if (typeof dispose !== 'function') throw new Error('Missing restriction disposer');
      const layer = { denied, allow, dispose };
      layers.add(layer);
      restrictions.set(agent, layers);
      return removeLayers(agent, layer);
    } catch {
      logger?.warn?.('session injection restriction failed for an Agent');
      return false;
    }
  }

  // A single Agent layer covers many connections. Only report missing or
  // stale restrictions, never the identity of the affected Agent.
  function affectedNames(agent, denied, observed) {
    const expected = new Set(denied);
    const missing = new Set(expected);
    const stale = new Set();
    for (const layer of restrictions.get(agent) ?? []) {
      for (const name of layer.denied) {
        if (!layer.retiring && !layer.allow) missing.delete(name);
        if (!expected.has(name)) stale.add(name);
      }
      if (layer.allow) {
        const allowed = new Set(layer.allow);
        for (const name of observed) if (!expected.has(name) && !allowed.has(name)) stale.add(name);
      }
    }
    return [...missing, ...stale].sort();
  }

  function notifyVisibilityChange() {
    try { onVisibilityChange?.(); }
    catch { logger?.warn?.('session injection status notification failed'); }
  }

  // Lifecycle consumers (e.g. lazy-process reclaim) must never make a grant
  // commit or revocation fail, so notification is best-effort by contract.
  function notifyConsumersChanged(connectionKeys) {
    if (typeof onConsumersChanged !== 'function') return;
    const keys = connectionKeys instanceof Set ? connectionKeys : new Set([connectionKeys]);
    for (const connectionKey of keys) {
      if (typeof connectionKey !== 'string' || !connectionKey) continue;
      try { onConsumersChanged(connectionKey); }
      catch { logger?.warn?.('session injection consumer notification failed'); }
    }
  }

  function connectionKeysInStates() {
    const keys = new Set();
    for (const state of states.values()) {
      for (const activation of state.activations.values()) {
        if (activation?.connectionKey) keys.add(activation.connectionKey);
      }
    }
    for (const leases of delegated.values()) {
      for (const lease of leases.values()) {
        if (lease?.connectionKey) keys.add(lease.connectionKey);
      }
    }
    return keys;
  }

  function updateVisibilityFailures(next) {
    if (next.size === visibilityFailures.size
        && [...next].every(([agent, names]) => sameNames(visibilityFailures.get(agent) ?? [], names))) return;
    visibilityFailures = next;
    notifyVisibilityChange();
  }

  function visibilityPending(record) {
    const prefix = `mcp__${record.serverName}__`;
    for (const names of visibilityFailures.values()) if (names.some(name => name.startsWith(prefix))) return true;
    return false;
  }

  function maskPending(agent, publicName) {
    const names = visibilityFailures.get(agent) ?? [];
    return publicName === undefined ? names.length > 0
      : names.some(name => name === publicName || (name.endsWith('__') && publicName.startsWith(name)));
  }

  function refresh(registration = false) {
    if (disposed || !agentsMounted || syncing) return;
    burst = null;
    // 显式同步刷新已覆盖待触发的合并窗口，避免窗口到期后重复刷新。
    clearToolsChangeTimer();
    syncing = true;
    try {
      const live = new Set(mountedAgentCtx?.agents?.list?.() ?? []);
      // Legacy/default always-on connections need no session visibility mask.
      // Still reconcile empty masks and purge activations when the mode changes.
      const rows = readRecords();
      const duplicates = conflictingServerNames(rows ?? []);
      const needsRestriction = record => duplicates.has(record.serverName.trim()) || requiresSessionAllowlist(record)
        || (record.enabled !== false && record.injectionMode === 'session');
      const observed = live.size && (!rows || rows.some(needsRestriction)) ? observedPublicNames(rows) : [];
      const failures = new Map();
      if (observed === null) {
        // Without the registry we cannot confirm either a new restriction
        // or the removal of an old one. Keep existing layers for the retry.
        const prefixes = (rows ?? []).filter(needsRestriction).map(row => `mcp__${row.serverName}__`);
        for (const agent of live) {
          const prior = [...(restrictions.get(agent) ?? [])].flatMap(layer => layer.denied);
          const names = uniqueNames([...prefixes, ...prior]);
          if (names.length) failures.set(agent, names);
        }
        updateVisibilityFailures(failures);
        return;
      }
      // During a synchronous registration burst, freeze inherited names for
      // affected Agents before skipping ANY event. The exact deny list takes
      // over in a microtask. A Host without the pre-mask view stays synchronous.
      // Ignore delayed notifications caused solely by installing our own mask.
      const batch = registration === true && !sameNames(lastObserved, observed)
        && (typeof ctx.tools.names === 'function' || typeof ctx.tools.view === 'function');
      lastObserved = observed;
      const observedSet = new Set(observed);
      const restricted = rows?.filter(requiresSessionAllowlist);
      const ambiguous = restricted?.some(a => rows.some(b => a !== b && (
        a.serverName.startsWith(b.serverName + '__') || b.serverName.startsWith(a.serverName + '__')
        || a.serverName === b.serverName)));
      let protectedAll = true;
      for (const agent of live) {
        purgeState(agent, observedSet);
        const denied = deniedNames(agent, observed, undefined, rows);
        if (batch && (!restricted || ambiguous || !disposeGuard || restricted.some(r => !isSessionAllowed(r, agent)))) {
          if (installRestriction(agent, denied, true)) {
            if (visibilityFailures.has(agent)) failures.set(agent, visibilityFailures.get(agent));
            continue;
          }
          protectedAll = false;
        }
        if (!installRestriction(agent, denied)) {
          const names = affectedNames(agent, denied, observed);
          if (names.length) failures.set(agent, names);
        }
      }
      updateVisibilityFailures(failures);
      if (batch) {
        const pending = { protected: protectedAll };
        burst = pending;
        queueMicrotask(() => { if (burst === pending) refresh(); });
      }
      for (const agent of [...restrictions.keys()]) {
        if (!live.has(agent)) {
          removeLayers(agent);
          restrictions.delete(agent);
        }
      }
      for (const agent of new Set([...states.keys(), ...delegated.keys()])) {
        if (live.has(agent)) continue;
        const keys = new Set([...(states.get(agent)?.activations.values() ?? [])]
          .map((activation) => activation?.connectionKey).filter(Boolean));
        for (const lease of clearDelegated(agent, 'instance-swap')) if (lease.connectionKey) keys.add(lease.connectionKey);
        states.delete(agent);
        notifyConsumersChanged(keys);
      }
      scheduleExpiry();
    } finally {
      syncing = false;
    }
  }

  const disposeGuard = typeof ctx.tools?.guard === 'function'
    ? ctx.tools.guard((execution) => {
        const record = recordForPublicName(execution.name);
        if (!record) return undefined;
        const restricted = requiresSessionAllowlist(record);
        if (restricted && (!agentsMounted || !isSessionAllowed(record, execution.agent))) {
          return t('MCP 工具 {name} 仅限指定会话使用', { name: execution.name });
        }
        if (!restricted && record.injectionMode !== 'session') return undefined;
        if (record.enabled === false) return t('MCP 工具 {name} 所属连接已停用', { name: execution.name });
        if (!execution.agent) return t('MCP 工具 {name} 需要当前会话显式激活', { name: execution.name });
        if (isRecordVisible(record, execution.agent) !== true) return t('MCP 工具 {name} 不属于当前工作区', { name: execution.name });
        if (isToolAllowed(execution.name, record) !== true) return t('MCP 工具 {name} 已被治理策略拒绝', { name: execution.name });
        if (!restricted && !activationValid(execution.agent, execution.name)
            && !delegatedActiveValid(execution.agent, execution.name)) return t('MCP 工具 {name} 未在当前会话激活或已过期', { name: execution.name });
        return undefined;
      })
    : null;

  function assertAvailable(options) {
    const { unavailableReason } = capabilities(options);
    if (unavailableReason) throw new Error(unavailableReason);
  }

  function assertAgent(agent) {
    if (!agent) throw new Error(t('缺少 Agent 会话上下文'));
  }

  // Optional cold-start guard shared by activation availability, preview and
  // activate. Missing callback means legacy behavior; a throwing callback
  // fails closed so a broken guard can never authorize activation.
  function lazyBlockFor(record, publicNames) {
    if (typeof checkLazyActivationBlock !== 'function') return null;
    try {
      const blocked = checkLazyActivationBlock(record, publicNames);
      return blocked && typeof blocked === 'object' ? blocked : null;
    } catch {
      return { reason: 'lazy-guard-error', message: t('冷启动安全校验失败，暂不能激活工具') };
    }
  }

  function activationPlan(agent, input = {}, scope) {
    assertAgent(agent);
    assertAvailable({ forActivation: true });
    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    if (!connectionKey) throw new Error(t('connectionKey 必填'));
    // Do not touch record.name (or even the record itself) for a connection
    // outside this agent's session scope. Unknown, hidden, and stale keys must
    // be indistinguishable to callers.
    if (scope && !scope.visibleKeys.has(connectionKey)) {
      throw new Error(t('连接不存在或不可见'));
    }
    const record = records().find((candidate) => candidate.key === connectionKey);
    if (!record || !isRecordVisible(record, agent)) {
      throw new Error(t('连接不存在或不可见'));
    }
    if (record.enabled === false) throw new Error(t('连接 "{name}" 已停用', { name: record.name }));
    if (requiresSessionAllowlist(record) || record.injectionMode !== 'session') {
      throw new Error(t('连接 "{name}" 未设为“按会话启用”', { name: record.name }));
    }
    const requested = uniqueNames(input.publicNames);
    if (requested.length === 0) throw new Error(t('必须指定至少一个精确 public tool name'));
    // Validate ownership before reading or comparing against the Host registry:
    // whether an invisible tool happens to be globally registered must not
    // change the rejection returned for this visible connection.
    for (const publicName of requested) {
      const owner = recordForPublicName(publicName);
      if (!owner || owner.key !== record.key) throw new Error(t('工具 "{tool}" 不属于连接 "{name}"', { tool: publicName, name: record.name }));
    }
    const names = observedPublicNames();
    if (names === null) throw new Error(t('Host 工具名称读取失败，暂不能激活工具'));
    const observed = new Set(names);
    const lazyBlockBefore = lazyBlockFor(record, requested);
    if (lazyBlockBefore && (lazyBlockBefore.reason === 'connection-deferred' || lazyBlockBefore.reason === 'waking')) {
      throw new Error(lazyBlockBefore.message || t('连接 "{name}" 暂不能激活：{reason}', { name: record.name, reason: lazyBlockBefore.reason }));
    }
    for (const publicName of requested) {
      if (!observed.has(publicName)) throw new Error(t('Host 尚未观察到工具 "{name}"', { name: publicName }));
      if (!isToolAllowed(publicName, record)) throw new Error(t('工具 "{tool}" 已被治理策略拒绝', { tool: publicName }));
    }
    const lazyBlock = lazyBlockBefore ?? lazyBlockFor(record, requested);
    if (lazyBlock) {
      throw new Error(lazyBlock.message || t('连接 "{name}" 暂不能激活：{reason}', { name: record.name, reason: lazyBlock.reason || 'lazy-blocked' }));
    }
    if (turnIdle && (!readAgentTurn(agent) || input.ttlMinutes != null)) {
      throw new Error(t('轮末空闲模式需要宿主轮次状态，且不能指定固定有效期'));
    }
    const ttlMinutes = turnIdle ? undefined : normalizeTtlMinutes(input.ttlMinutes, { t });
    const state = stateFor(agent);
    return {
      baseRevision: state?.revision ?? 0,
      connectionKey: record.key,
      connectionName: record.name,
      serverName: record.serverName,
      publicNames: requested,
      newPublicNames: requested.filter((name) => !activationValid(agent, name)),
      ...(turnIdle
        ? { expiryMode: 'turn-idle', idleMinutes, expiresAt: null }
        : { ttlMinutes, expiresAt: now() + ttlMinutes * 60_000 }),
      risk: 'unclassified',
      requiresConfirmation: true,
      nextInferenceBoundary: true,
    };
  }

  /**
   * Read-only counterpart of activationPlan for search result annotations.
   * It never throws or returns record names, and uses the same visibility,
   * Host observation, ownership, governance, and capability checks.
   */
  function activationAvailability(agent, input = {}, scope, names) {
    try {
      assertAgent(agent);
      if (capabilities({ forActivation: true }).unavailableReason) {
        return { activatable: false, hostObserved: false, unavailableReason: 'host-unavailable' };
      }
      const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
      if (!connectionKey) {
        return { activatable: false, hostObserved: false, unavailableReason: 'invalid-input' };
      }
      if (scope && !scope.visibleKeys.has(connectionKey)) {
        return { activatable: false, hostObserved: false, unavailableReason: 'not-visible' };
      }
      const record = records().find((candidate) => candidate.key === connectionKey);
      if (!record || !isRecordVisible(record, agent)) {
        return { activatable: false, hostObserved: false, unavailableReason: 'not-visible' };
      }
      if (record.enabled === false) {
        return { activatable: false, hostObserved: false, unavailableReason: 'connection-disabled' };
      }
      if (requiresSessionAllowlist(record) || record.injectionMode !== 'session') {
        return { activatable: false, hostObserved: false, unavailableReason: 'not-session' };
      }
      const requested = uniqueNames(input.publicNames);
      if (requested.length === 0) {
        return { activatable: false, hostObserved: false, unavailableReason: 'invalid-input' };
      }
      for (const publicName of requested) {
        const owner = recordForPublicName(publicName);
        if (!owner || owner.key !== record.key) {
          return { activatable: false, hostObserved: false, unavailableReason: 'not-activatable' };
        }
      }
      if (names === undefined) names = observedPublicNames();
      if (names === null) {
        return { activatable: false, hostObserved: false, unavailableReason: 'host-unavailable' };
      }
      const observed = new Set(names);
      const hostObserved = requested.every((publicName) => observed.has(publicName));
      const lazyBlockBefore = lazyBlockFor(record, requested);
      if (lazyBlockBefore && (lazyBlockBefore.reason === 'connection-deferred' || lazyBlockBefore.reason === 'waking')) {
        return { activatable: false, hostObserved, unavailableReason: lazyBlockBefore.reason };
      }
      for (const publicName of requested) {
        if (!observed.has(publicName)) {
          return { activatable: false, hostObserved, unavailableReason: 'host-not-observed' };
        }
        if (!isToolAllowed(publicName, record)) {
          return { activatable: false, hostObserved, unavailableReason: 'policy-denied' };
        }
      }
      const lazyBlock = lazyBlockBefore ?? lazyBlockFor(record, requested);
      if (lazyBlock) {
        return { activatable: false, hostObserved, unavailableReason: lazyBlock.reason || 'lazy-blocked' };
      }
      if (turnIdle && !readAgentTurn(agent)) {
        return { activatable: false, hostObserved, unavailableReason: 'host-unavailable' };
      }
      if (turnIdle && input.ttlMinutes != null) {
        return { activatable: false, hostObserved, unavailableReason: 'invalid-input' };
      }
      if (input.ttlMinutes !== undefined) {
        try {
          normalizeTtlMinutes(input.ttlMinutes, { t });
        } catch {
          return { activatable: false, hostObserved, unavailableReason: 'invalid-input' };
        }
      }
      return { activatable: true, hostObserved };
    } catch {
      return { activatable: false, hostObserved: false, unavailableReason: 'host-unavailable' };
    }
  }

  function activationAvailabilityMany(agent, requests = [], scope) {
    const names = observedPublicNames();
    return requests.map((input) => activationAvailability(agent, input, scope, names));
  }

  /**
   * 当前工作区可见的 session 连接目录。
   *
   * `connectionKey` 是稳定选择器：显示名可以重命名、可以重名，而 search 只按
   * 工具名/标题/描述匹配关键词，复制显示名并不可靠。目录只经只读的 status 返回，
   * 不进入 system prompt。
   */
  function buildConnections(agent, names, scope) {
    const hasNames = Array.isArray(names);
    return records()
      .filter((record) => record.enabled !== false
        && normalizeInjectionMode(record.injectionMode, { t }) === 'session'
        && isRecordVisible(record, agent)
        && (!scope || scope.visibleKeys.has(record.key)))
      .map((record) => ({
        connectionKey: record.key,
        name: record.name,
        description: describeRecord(record),
        toolCount: hasNames
          ? names.filter((name) => recordForPublicName(name)?.key === record.key && isToolAllowed(name, record)).length
          : null,
      }));
  }

  function visibleConnectionKeys(agent, scope) {
    return new Set(records()
      .filter((record) => isRecordVisible(record, agent)
        && (!scope || scope.visibleKeys.has(record.key)))
      .map((record) => record.key));
  }

  function status(agent, scope) {
    assertAgent(agent);
    const visibleKeys = visibleConnectionKeys(agent, scope);
    const names = observedPublicNames();
    if (names === null) throw new Error(t("Host 工具名称读取失败，暂不能读取会话工具状态"));
    const observed = new Set(names);
    // If status beats the expiry timer, refresh the Host mask before the
    // last expired activation disappears from the timer schedule.
    if (purgeState(agent, observed)) refresh();
    else scheduleExpiry();
    const state = stateFor(agent);
    const wall = now();
    const tick = monotonicNow();
    // A search can hide an activation without revoking it when the Agent changes workspace.
    const active = [...(state?.activations ?? new Map()).entries()]
      .filter(([, activation]) => visibleKeys.has(activation.connectionKey))
      .map(([publicName, activation]) => ({
        publicName,
        connectionKey: activation.connectionKey,
        source: activation.source,
        activatedAt: activation.activatedAt,
        expiresAt: activation.turnIdle
          ? activation.turnIdle.deadline === null ? null : wall + Math.max(0, activation.turnIdle.deadline - tick)
          : activation.expiresAt,
        ...(activation.turnIdle ? { expiryMode: "turn-idle", idleMinutes, phase: activation.turnIdle.phase } : {}),
      })).sort((a, b) => a.publicName.localeCompare(b.publicName));
    const hiddenCount = deniedNames(agent, [...observed], visibleKeys).length;
    const pending = maskPending(agent);
    return {
      partial: pending, maskPending: pending, restrictionPending: pending,
      maskSynchronized: !pending, statusUnavailable: false,
      agentId: agentLabel(agent),
      workspaceId: (scope ? scope.workspaceId : workspaceIdForAgent?.(agent)) ?? null,
      revision: state?.revision ?? 0,
      active,
      activeCount: active.length,
      hiddenCount,
      connections: buildConnections(agent, names, scope),
      capabilities: capabilities({ forActivation: true }),
      persisted: false,
    };
  }

  function previewActivation(agent, input, scope) {
    return activationPlan(agent, input, scope);
  }

  // Revision publication is the commit boundary. A failed Host refresh/read
  // after this point cannot undo the execution authorization change.
  function afterMutation(agent, scope, revision, names, keys, onCommitted) {
    const committed = revision !== null;
    const result = { changed: committed, committed, mutationRevision: revision };
    try {
      if (committed) onCommitted?.(revision);
      refresh();
      const snapshot = status(agent, scope);
      const pending = names.length ? names.some(name => maskPending(agent, name)) : snapshot.maskPending;
      return { ...snapshot, ...result, ok: !pending, partial: pending, maskPending: pending,
        restrictionPending: pending, maskSynchronized: !pending, statusUnavailable: false };
    } catch (error) {
      if (!committed) throw error;
      return { ...result, ok: false, partial: true, maskPending: null, restrictionPending: null,
        maskSynchronized: null, statusUnavailable: true };
    } finally {
      if (committed) notifyConsumersChanged(keys);
    }
  }

  function activate(agent, input = {}, scope, onCommitted) {
    if (input.confirmed !== true) throw new Error(t('激活必须来自用户明确确认'));
    const plan = activationPlan(agent, input, scope);
    const state = stateFor(agent, true);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新预览', { revision: state.revision }));
    }
    const activatedAt = now();
    const expiresAt = turnIdle ? null : activatedAt + plan.ttlMinutes * 60_000;
    const namesToActivate = turnIdle ? plan.publicNames.filter((name) => !activationValid(agent, name, activatedAt)) : plan.publicNames;
    const lease = turnIdle && namesToActivate.length > 0
      ? createTurnIdleGrant(readAgentTurn(agent), idleMinutes) : undefined;
    for (const publicName of namesToActivate) {
      state.activations.set(publicName, {
        connectionKey: plan.connectionKey,
        source: 'user-confirmed',
        activatedAt,
        expiresAt,
        turnIdle: lease,
      });
    }
    let revision = null;
    if (namesToActivate.length > 0) {
      state.revision += 1;
      revision = state.revision;
    }
    const result = afterMutation(agent, scope, revision, plan.publicNames, plan.connectionKey, onCommitted);
    if (!result.partial && plan.publicNames.some(name => !result.active.some(entry =>
      entry.publicName === name && entry.connectionKey === plan.connectionKey))) {
      // A simultaneous unregister or Agent retirement purged the grant during refresh.
      return { ...result, ok: false, partial: true, statusUnavailable: true, maskPending: null,
        restrictionPending: null, maskSynchronized: null, activated: [], nextInferenceBoundary: false };
    }
    return { ...result, activated: plan.publicNames, nextInferenceBoundary: !result.partial };
  }

  function deactivate(agent, input = {}, scope, onCommitted) {
    assertAgent(agent);
    const state = stateFor(agent, true);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新读取', { revision: state.revision }));
    }
    const requested = uniqueNames(input.publicNames);
    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    // An Agent can retain activations from another workspace. Even a bulk
    // deactivation must only affect the entries visible in its current status.
    const visibleKeys = visibleConnectionKeys(agent, scope);
    let changed = false;
    const removedNames = [];
    const removedKeys = new Set();
    for (const [publicName, activation] of [...state.activations]) {
      if (!visibleKeys.has(activation.connectionKey)) continue;
      const remove = requested.length > 0
        ? requested.includes(publicName)
        : connectionKey ? activation.connectionKey === connectionKey : true;
      if (remove) {
        state.activations.delete(publicName);
        removedNames.push(publicName);
        if (activation.connectionKey) removedKeys.add(activation.connectionKey);
        changed = true;
      }
    }
    if (changed) state.revision += 1;
    return afterMutation(agent, scope, changed ? state.revision : null, removedNames, removedKeys, onCommitted);
  }

  function forgetConnection(connectionKey) {
    let changed = false;
    const keys = new Set([connectionKey]);
    const touchedAgents = new Set();
    for (const [agent, state] of states.entries()) {
      let stateChanged = false;
      for (const [publicName, activation] of [...state.activations]) {
        if (activation.connectionKey === connectionKey) {
          state.activations.delete(publicName);
          stateChanged = true;
        }
      }
      if (stateChanged) {
        state.revision += 1;
        changed = true;
        touchedAgents.add(agent);
      }
    }
    // Delegated leases must never be silently dropped locally: invalidate and
    // revoke them on the Host as well (unconfirmed revokes stay recorded).
    for (const [agent, leases] of [...delegated.entries()]) {
      let agentChanged = false;
      for (const lease of [...leases.values()]) {
        if (lease.connectionKey !== connectionKey) continue;
        if (lease.status === 'revoked') continue;
        const wasInFlight = lease.status === 'staged' || lease.status === 'pending-sync';
        lease.status = 'revoked';
        lease.revokedReason ??= 'revoke';
        lease.revokedAt ??= now();
        lease.blocked = true;
        lease.maskConfirmed = false;
        detachLeaseFromIndex(lease);
        if (wasInFlight) ensureExecutionGate(lease.agent, lease.txId, lease.publicNames, 'invalidated-during-sync');
        if (consumedGrants.get(lease.grantId)?.status === 'consumed') {
          consumedGrants.set(lease.grantId, { txId: lease.txId, status: 'revoked', at: lease.revokedAt });
        }
        trackHostRevoke(lease, 'revoke');
        agentChanged = true;
        changed = true;
        if (lease.connectionKey) keys.add(lease.connectionKey);
      }
      if (agentChanged) {
        const state = stateFor(agent);
        if (state) state.revision += 1;
        touchedAgents.add(agent);
      }
    }
    void touchedAgents;
    if (changed) refresh();
    if (changed) notifyConsumersChanged(keys);
    return changed;
  }

  // ---- Trusted delegated transactions -------------------------------------
  //
  // `hostTx` contract:
  //   {
  //     txId,
  //     runInCas(attempt, envelope) -> Promise<unknown>,
  //     revokeGrant({ grantId, txId, childAgentInstanceId, connectionKey, publicNames, reason }) -> Promise,
  //     syncMask({ txId, childAgentInstanceId, childSessionId, mutationRevision, connectionKey,
  //                publicNames, grantId, leaseId, agentId })
  //       -> Promise<{ ok: true, txId, childAgentInstanceId, mutationRevision }>,
  //     confirmMaskSync?  (alias of syncMask),
  //     isTaskLive?(parentTaskId, info) -> boolean,
  //     currentGeneration?(connectionKey) -> integer,
  //     currentHostEpoch?() -> string,
  //     currentPluginEpoch?() -> string,
  //   }
  // `attempt(tx, envelope)` receives at most one commit attempt inside the host
  // CAS. `tx` must expose `{ txId?, revision, childAgentInstanceId?,
  // generation, consumeGrant(payload), bindGeneration(generation),
  // stageLease(payload) -> { mutationRevision, generation? } | number }`.
  // Throwing a coded error from `attempt` aborts the CAS without committing.
  // Unknown CAS failures are treated as "status unknown" and force rollback.

  function delegatedFailure(code, extra = {}) {
    return { ok: false, code, committed: false, blocked: false, conflict: false, actions: [], ...extra };
  }

  function validateDelegatedChecked(checked, agent) {
    if (!checked || typeof checked !== 'object') return 'invalid-input';
    for (const field of ['txId', 'grantId', 'ownerPrincipalId', 'workspaceId', 'parentSessionId',
      'parentTaskId', 'parentAgentInstanceId', 'childSessionId', 'childAgentInstanceId',
      'connectionKey', 'recordVersion', 'hostEpoch']) {
      if (!nonEmptyString(checked[field])) return 'invalid-input';
    }
    if (!isNonEmptyExactString(checked.parentAgentInstanceId)) return 'invalid-input';
    if (checked.registrationIdentity !== undefined && !isNonEmptyExactString(checked.registrationIdentity)) {
      return 'owner-proof-unavailable';
    }
    if (checked.pluginEpoch !== undefined && !nonEmptyString(checked.pluginEpoch)) return 'invalid-input';
    if (checked.delegatable !== false || checked.replayable !== false || checked.issuer !== 'host-user-ui') return 'invalid-grant';
    if (!Array.isArray(checked.publicNames) || checked.publicNames.length === 0
        || checked.publicNames.some((name) => !nonEmptyString(name))
        || new Set(checked.publicNames).size !== checked.publicNames.length) return 'invalid-input';
    if (!isSafeNonNegativeInteger(checked.issuedAt) || !isSafeNonNegativeInteger(checked.expiresAt)) return 'invalid-input';
    if (!(checked.issuedAt < checked.expiresAt)) return 'invalid-input';
    if (!isSafeNonNegativeInteger(checked.expectedRevision)) return 'invalid-input';
    if (!(Number.isSafeInteger(checked.maxUses) && checked.maxUses >= 1)) return 'invalid-input';
    if (checked.generation !== null && !isSafeNonNegativeInteger(checked.generation)) return 'invalid-input';
    if (checked.generation === null) {
      const verified = checked.verifiedGeneration ?? checked.boundGeneration;
      if (!isSafeNonNegativeInteger(verified)) return 'generation-missing';
    } else if (checked.verifiedGeneration !== undefined && checked.verifiedGeneration !== checked.generation) {
      return 'generation-mismatch';
    }
    if (!agent || typeof agent !== 'object') return 'invalid-input';
    const instanceId = agentInstanceIdOf(agent);
    if (instanceId !== null && instanceId !== checked.childAgentInstanceId) return 'instance-mismatch';
    return null;
  }

  /** Strict delegated readiness proof: warm verified-owner proofs, plus cold
   * wake provenance (ticket, generation, deadline, provenanceVerified). */
  function delegatedReadinessState(checked, readinessProof, at) {
    if (!readinessProof || typeof readinessProof !== 'object' || Array.isArray(readinessProof)) {
      return { ok: false, code: 'owner-proof-unavailable' };
    }
    if (readinessProof.kind !== 'delegated-readiness' || readinessProof.ok !== true) {
      return { ok: false, code: 'owner-proof-unavailable' };
    }
    const cold = checked.generation === null;
    if (!cold && checked.generation !== null && checked.generation !== undefined) {
      if (!isSafeNonNegInt(checked.generation)) return { ok: false, code: 'generation-missing' };
    }
    const verifiedGeneration = cold
      ? (checked.verifiedGeneration ?? checked.boundGeneration)
      : checked.generation;
    if (!isSafeNonNegInt(verifiedGeneration)) return { ok: false, code: 'generation-missing' };
    const grantMode = cold ? DELEGATION_GRANT_MODES.COLD_PENDING : DELEGATION_GRANT_MODES.WARM;
    if (readinessProof.connectionKey !== checked.connectionKey) return { ok: false, code: 'scope-mismatch' };
    if (readinessProof.grantMode !== grantMode) return { ok: false, code: 'owner-proof-unavailable' };
    if (readinessProof.verifiedGeneration !== verifiedGeneration) return { ok: false, code: 'generation-mismatch' };
    if (!Array.isArray(readinessProof.publicNames)
        || readinessProof.publicNames.length !== checked.publicNames.length
        || readinessProof.publicNames.some((name) => !checked.publicNames.includes(name))) {
      return { ok: false, code: 'owner-proof-unavailable' };
    }
    if (!isSafeNonNegInt(readinessProof.deadlineAt)) return { ok: false, code: 'owner-proof-unavailable' };
    if (at >= readinessProof.deadlineAt) return { ok: false, code: 'expired' };
    if (cold) {
      if (!isNonEmptyExactString(readinessProof.wakeTicketId)) return { ok: false, code: 'owner-proof-unavailable' };
      if (!isSafeNonNegInt(readinessProof.expectedWakeGeneration)
          || readinessProof.expectedWakeGeneration !== verifiedGeneration) {
        return { ok: false, code: 'owner-proof-unavailable' };
      }
      // Per-entry provenanceVerified === true, wakeTicketId and
      // expectedWakeGeneration are enforced by validateOwnerProofMap(cold).
    }
    const checkedProof = validateOwnerProofMap(readinessProof.proofByName, {
      publicNames: [...checked.publicNames],
      connectionKey: checked.connectionKey,
      generation: verifiedGeneration,
      registrationIdentity: checked.registrationIdentity,
      cold,
      requireProvenance: cold,
      wakeTicketId: cold ? readinessProof.wakeTicketId : checked.wakeTicketId,
      expectedWakeGeneration: cold ? verifiedGeneration : undefined,
    });
    if (!checkedProof.ok) return { ok: false, code: 'owner-proof-unavailable' };
    return { ok: true, proofByName: checkedProof.entries, verifiedGeneration, grantMode };
  }

  function recheckDelegated(checked, agent, { at, observedSet, readinessProof }) {
    const readiness = delegatedReadinessState(checked, readinessProof, at);
    if (!readiness.ok) return readiness.code;
    if (disposed || !agentsMounted) return 'host-unavailable';
    const live = mountedAgentCtx?.agents?.list?.() ?? [];
    if (!live.includes(agent)) return 'instance-mismatch';
    const agentInstance = agentInstanceIdOf(agent);
    if (agentInstance !== null && agentInstance !== checked.childAgentInstanceId) return 'instance-mismatch';
    if (!(checked.issuedAt <= at && at < checked.expiresAt)) return 'expired';
    const rows = readRecords();
    if (!rows) return 'host-unavailable';
    const record = rows.find((candidate) => candidate.key === checked.connectionKey) ?? null;
    if (!record || record.enabled === false || isRecordVisible(record, agent) !== true) return 'record-missing';
    const recordCheck = validateStrictDelegatedRecord(record, {
      recordVersion: checked.recordVersion,
      connectionKey: checked.connectionKey,
      requireGovernanceAllow: false,
    });
    if (!recordCheck.ok) {
      if (recordCheck.reason === 'session-allowlist-present' || recordCheck.reason === 'session-mode-required'
          || recordCheck.code === 'mode-incompatible') return 'mode-incompatible';
      if (recordCheck.reason === 'record-version-missing') return 'record-version-unverified';
      if (recordCheck.code === 'stale-binding') return 'record-change';
      if (recordCheck.code === 'policy-denied') return 'governance-denied';
      if (recordCheck.code === 'scope-invalid') return 'scope-mismatch';
      return 'record-missing';
    }
    if (record.readOnly === false) return 'governance-denied';
    for (const publicName of checked.publicNames) {
      if (!observedSet.has(publicName)) return 'owner-proof-unavailable';
      const owner = recordForPublicName(publicName, rows);
      if (!owner || owner.key !== record.key) return 'scope-mismatch';
      if (owner.recordVersion !== undefined && owner.recordVersion !== checked.recordVersion) return 'record-change';
      if (isToolAllowed(publicName, record) !== true) return 'governance-denied';
    }
    const lazyBlock = lazyBlockFor(record, checked.publicNames);
    if (lazyBlock) {
      // Strict delegated readiness proof bridges the legacy cold-connection
      // guard; manual activation keeps using the unchanged lazy guard.
      const bridged = lazyBlock.reason === 'connection-deferred' || lazyBlock.reason === 'waking';
      if (!bridged) return 'lazy-blocked';
    }
    return null;
  }

  /** Re-converge the deny mask from remaining valid sources after a rollback
   * has been confirmed. Same-name independent delegated winners (even with no
   * manual activation) must stay visible; unconfirmed rollbacks never call
   * this function with the gate confirmed. */
  function convergeRollbackMask(agent, publicNames, at) {
    if (disposed || !agentsMounted) return false;
    refresh();
    for (const publicName of publicNames) {
      const remaining = hasRemainingSource(agent, publicName, null, at);
      const coveredNow = denyMaskCovers(agent, publicName);
      const pendingNow = maskPending(agent, publicName);
      if (remaining && !coveredNow && !pendingNow) continue;
      if (!remaining && coveredNow && !pendingNow) continue;
      const rows = readRecords();
      const observed = observedPublicNames(rows);
      if (observed === null) return false;
      const denied = deniedNames(agent, observed, undefined, rows);
      if (!remaining && !denied.includes(publicName)) denied.push(publicName);
      installRestriction(agent, uniqueNames(denied));
      refresh();
      if (remaining) {
        if (denyMaskCovers(agent, publicName) || maskPending(agent, publicName)) return false;
      } else if (!denyMaskCovers(agent, publicName) || maskPending(agent, publicName)) {
        return false;
      }
    }
    return true;
  }

  async function runDelegatedRollback({ checked, agent, hostTx, lease, reason }) {
    const actions = [];
    const publicNames = [...lease.publicNames];
    // 1. block-execution: close the transaction execution gate immediately.
    let blockOk = false;
    try {
      const gate = ensureExecutionGate(agent, lease.txId, publicNames, reason);
      gate.blocked = true;
      gate.rollbackConfirmed = false;
      lease.blocked = true;
      lease.maskConfirmed = false;
      if (lease.status !== 'removed') lease.status = 'blocked';
      blockOk = true;
      actions.push({ action: 'block-execution', ok: true });
    } catch {
      actions.push({ action: 'block-execution', ok: false });
    }
    // 2. revoke-added-activation: only remove the exact entry owned by this
    // tx + entryVersion. Never touch manual `state.activations` or a
    // concurrent winner that happens to expose the same public name.
    let revokeAddedOk = false;
    let removed = false;
    try {
      const byTx = delegatedByTx.get(lease.txId);
      const ownedByTx = byTx !== undefined
        && [...byTx.values()].some((entry) => entry === lease && entry.entryVersion === lease.entryVersion);
      const ownedByAgent = delegated.get(agent)?.get(lease.leaseId) === lease;
      if (ownedByTx || ownedByAgent) {
        removed = detachLeaseFromIndex(lease, { onlyIfEntryVersion: lease.entryVersion });
      }
      const stillIndexed = delegated.get(agent)?.get(lease.leaseId) === lease
        || [...(delegatedByTx.get(lease.txId)?.values() ?? [])].some((entry) => entry === lease);
      revokeAddedOk = !stillIndexed;
      lease.removed = true;
      actions.push({ action: 'revoke-added-activation', ok: revokeAddedOk, removed });
    } catch {
      actions.push({ action: 'revoke-added-activation', ok: false, removed });
    }
    // 3. revoke-delegation-grant: Host grant becomes non-redeemable.
    let grantRevoked = false;
    let revokeAt = null;
    try {
      const result = await hostTx.revokeGrant({
        grantId: lease.grantId,
        txId: lease.txId,
        childAgentInstanceId: lease.childAgentInstanceId,
        connectionKey: lease.connectionKey,
        publicNames,
        reason: 'sync-unverified',
      });
      grantRevoked = hostRevokePositive(lease, result);
      try { revokeAt = now(); } catch {}
    } catch {
      grantRevoked = false;
    }
    lease.grantRevoked = grantRevoked;
    if (grantRevoked) {
      if (pendingHostRevocations.get(lease.txId)) pendingHostRevocations.delete(lease.txId);
    } else {
      pendingHostRevocations.set(lease.txId, {
        txId: lease.txId, grantId: lease.grantId, agent: lease.agent,
        reason: 'sync-unverified', status: 'unconfirmed', at: revokeAt,
      });
    }
    consumedGrants.set(lease.grantId, {
      txId: lease.txId,
      status: grantRevoked ? 'revoked' : 'consumed-unverified',
      at: revokeAt ?? 0,
    });
    actions.push({ action: 'revoke-delegation-grant', ok: grantRevoked });
    // 4. retain-or-tighten-deny-mask: converge from remaining valid sources,
    // never relaxing an unconfirmed range.
    let maskOk = false;
    try {
      if (!disposed && agentsMounted) refresh();
      let covered = true;
      let at = null;
      try { at = now(); } catch { at = null; }
      for (const publicName of publicNames) {
        if (at !== null && hasRemainingSource(agent, publicName, lease.txId, at)) continue;
        if (denyMaskCovers(agent, publicName)) continue;
        const rows = readRecords();
        const observed = observedPublicNames(rows);
        const desired = new Set([publicName]);
        for (const layer of restrictions.get(agent) ?? []) {
          if (!layer.retiring && !layer.allow) for (const name of layer.denied) desired.add(name);
        }
        if (observed !== null) {
          for (const name of deniedNames(agent, observed, undefined, rows)) desired.add(name);
        }
        installRestriction(agent, [...desired].sort());
        if (observed !== null) refresh();
        if (!denyMaskCovers(agent, publicName)) covered = false;
      }
      const certain = blockOk && revokeAddedOk && grantRevoked;
      const gate = executionGates.get(lease.txId);
      if (certain) {
        // Only after every rollback step is positively confirmed may the gate
        // unblock same-name independent winners; then re-converge and verify.
        if (gate) gate.rollbackConfirmed = true;
        let verifyAt = at;
        if (verifyAt === null) verifyAt = now();
        covered = convergeRollbackMask(agent, publicNames, verifyAt);
        for (const publicName of publicNames) {
          const remaining = hasRemainingSource(agent, publicName, null, verifyAt);
          const messageOk = remaining
            ? (!denyMaskCovers(agent, publicName) && !maskPending(agent, publicName))
            : (denyMaskCovers(agent, publicName) && !maskPending(agent, publicName));
          if (!messageOk) covered = false;
        }
      } else if (gate) {
        gate.rollbackConfirmed = false;
      }
      maskOk = covered;
      actions.push({ action: 'retain-or-tighten-deny-mask', ok: maskOk });
    } catch {
      const gate = executionGates.get(lease.txId);
      if (gate) gate.rollbackConfirmed = false;
      actions.push({ action: 'retain-or-tighten-deny-mask', ok: false });
    }
    const confirmed = blockOk && revokeAddedOk && grantRevoked && maskOk;
    const gate = executionGates.get(lease.txId);
    if (gate) gate.rollbackConfirmed = confirmed;
    actions.push({ action: 'return-error-status', ok: true, code: 'sync-unverified' });
    return {
      ok: false,
      code: 'sync-unverified',
      partial: true,
      blocked: true,
      committed: false,
      conflict: false,
      rollbackConfirmed: confirmed,
      actions,
      txId: lease.txId,
      leaseId: lease.leaseId,
      grantId: lease.grantId,
      reason: reason ?? 'sync-unverified',
      nextInferenceBoundary: false,
    };
  }

  async function commitDelegated(checked, hostTx, readinessProofOverride) {
    const agent = checked?.agent ?? checked?.childAgent;
    const validation = validateDelegatedChecked(checked, agent);
    if (validation) return delegatedFailure(validation);
    const readinessProof = readinessProofOverride !== undefined
      ? readinessProofOverride
      : (checked.readinessProof ?? null);
    if (!hostTx || typeof hostTx !== 'object') return delegatedFailure('host-tx-incomplete');
    if (hostTx.txId !== checked.txId) return delegatedFailure('tx-mismatch');
    if (typeof hostTx.runInCas !== 'function' || typeof hostTx.revokeGrant !== 'function'
        || typeof (hostTx.syncMask ?? hostTx.confirmMaskSync) !== 'function') {
      return delegatedFailure('host-tx-incomplete');
    }
    if (disposed || !agentsMounted) return delegatedFailure('host-unavailable');
    if (capabilities().unavailableReason) return delegatedFailure('capability-missing');
    if (usedTxIds.has(checked.txId)) return delegatedFailure('tx-replay');
    if (consumedGrants.has(checked.grantId)) return delegatedFailure('grant-consumed');
    const at = now();
    if (!(checked.issuedAt <= at && at < checked.expiresAt)) return delegatedFailure('expired');
    let live;
    try { live = mountedAgentCtx?.agents?.list?.() ?? []; } catch { return delegatedFailure('host-unavailable'); }
    if (!live.includes(agent)) return delegatedFailure('instance-mismatch');
    const observed = observedPublicNames();
    if (observed === null) return delegatedFailure('host-unavailable');
    const admissionProblem = recheckDelegated(checked, agent, {
      at, observedSet: new Set(observed), readinessProof,
    });
    if (admissionProblem) return delegatedFailure(admissionProblem);
    const readiness = delegatedReadinessState(checked, readinessProof, at);
    if (!readiness.ok) return delegatedFailure(readiness.code);
    const verifiedGeneration = readiness.verifiedGeneration;
    const existing = stateFor(agent);
    if ((existing?.revision ?? 0) !== checked.expectedRevision) {
      return delegatedFailure('cas-conflict', { conflict: true });
    }
    const state = stateFor(agent, true);
    usedTxIds.add(checked.txId);
    consumedGrants.set(checked.grantId, { txId: checked.txId, status: 'attempted', at });
    nextLeaseSequence += 1;
    nextEntryVersion += 1;
    const lease = {
      leaseId: `lease-${nextLeaseSequence}`,
      entryVersion: nextEntryVersion,
      txId: checked.txId,
      grantId: checked.grantId,
      status: 'staged',
      blocked: false,
      agent,
      agentId: agent.id,
      ownerPrincipalId: checked.ownerPrincipalId,
      workspaceId: checked.workspaceId,
      parentSessionId: checked.parentSessionId,
      parentTaskId: checked.parentTaskId,
      parentAgentInstanceId: checked.parentAgentInstanceId,
      childSessionId: checked.childSessionId,
      childAgentInstanceId: checked.childAgentInstanceId,
      connectionKey: checked.connectionKey,
      publicNames: [...checked.publicNames],
      registrationIdentity: checked.registrationIdentity ?? null,
      proofByName: readiness.proofByName,
      grantMode: readiness.grantMode,
      wakeTicketId: readinessProof.wakeTicketId ?? null,
      expectedWakeGeneration: readinessProof.expectedWakeGeneration ?? null,
      deadlineAt: readinessProof.deadlineAt ?? null,
      issuedAt: checked.issuedAt,
      expiresAt: checked.expiresAt,
      maxUses: checked.maxUses,
      remainingUses: checked.maxUses,
      recordVersion: checked.recordVersion,
      expectedRevision: checked.expectedRevision,
      generation: checked.generation,
      hostEpoch: checked.hostEpoch,
      pluginEpoch: checked.pluginEpoch ?? pluginEpoch,
      mutationRevision: null,
      maskConfirmed: false,
      reservedCallIds: new Set(),
      hostTx,
      revokedReason: null,
      createdAt: at,
    };
    addLeaseToIndex(lease);
    const reject = (code, extra = {}) => Object.assign(new Error(code), { delegationCode: code }, extra);
    let attempts = 0;
    let callbackResult = null;
    let casResult;
    try {
      casResult = await hostTx.runInCas(async (tx) => {
        attempts += 1;
        if (attempts > 1) throw reject('sync-unverified');
        if (!tx || typeof tx !== 'object') throw reject('host-tx-incomplete');
        if (lease.status !== 'staged') throw reject('tx-invalidated');
        if (tx.txId !== undefined && tx.txId !== checked.txId) throw reject('tx-mismatch');
        if (tx.childAgentInstanceId !== undefined && tx.childAgentInstanceId !== checked.childAgentInstanceId) {
          throw reject('instance-mismatch');
        }
        if (tx.revision !== checked.expectedRevision) throw reject('cas-conflict', { conflict: true });
        if (state.revision !== checked.expectedRevision) throw reject('cas-conflict', { conflict: true });
        const currentGeneration = tx.generation;
        if (!isSafeNonNegativeInteger(currentGeneration)) throw reject('generation-missing');
        if (verifiedGeneration !== currentGeneration) throw reject('generation-mismatch');
        const currentObserved = observedPublicNames();
        if (currentObserved === null) throw reject('host-unavailable');
        const currentProblem = recheckDelegated(checked, agent, {
          at: now(), observedSet: new Set(currentObserved), readinessProof,
        });
        if (currentProblem) throw reject(currentProblem);
        const hostRecheck = typeof hostTx.recheckUnderCas === 'function' ? hostTx.recheckUnderCas
          : (typeof checked.recheckUnderCas === 'function' ? checked.recheckUnderCas : null);
        if (hostRecheck) {
          let recheckResult;
          try {
            recheckResult = hostRecheck(checked);
          } catch {
            throw reject('recheck-failed');
          }
          if (!recheckResult || typeof recheckResult !== 'object'
              || recheckResult.ok !== true || typeof recheckResult.then === 'function') {
            throw reject('recheck-failed');
          }
        }
        if (typeof tx.consumeGrant !== 'function') throw reject('host-tx-incomplete');
        const consumed = await tx.consumeGrant({
          grantId: checked.grantId,
          txId: checked.txId,
          childAgentInstanceId: checked.childAgentInstanceId,
          connectionKey: checked.connectionKey,
          publicNames: [...checked.publicNames],
        });
        if (lease.status !== 'staged') throw reject('tx-invalidated');
        if (state.revision !== checked.expectedRevision) throw reject('cas-conflict', { conflict: true });
        if (consumed && typeof consumed === 'object' && consumed.ok === false) {
          throw reject(consumed.code ?? 'grant-consumed');
        }
        const consumedCheck = positiveReceiptCheck(consumed, {
          txId: checked.txId,
          grantId: checked.grantId,
          childAgentInstanceId: checked.childAgentInstanceId,
        });
        if (!consumedCheck.ok) throw reject('sync-unverified');
        if (checked.generation === null) {
          if (typeof tx.bindGeneration !== 'function') throw reject('host-tx-incomplete');
          const bound = await tx.bindGeneration(currentGeneration);
          if (lease.status !== 'staged') throw reject('tx-invalidated');
          if (state.revision !== checked.expectedRevision) throw reject('cas-conflict', { conflict: true });
          if (bound !== undefined && bound !== null && bound !== currentGeneration) throw reject('generation-mismatch');
        }
        if (typeof tx.stageLease !== 'function') throw reject('host-tx-incomplete');
        const staged = await tx.stageLease({
          txId: lease.txId,
          leaseId: lease.leaseId,
          grantId: lease.grantId,
          agentId: String(agent.id ?? ''),
          childAgentInstanceId: lease.childAgentInstanceId,
          childSessionId: lease.childSessionId,
          parentTaskId: lease.parentTaskId,
          parentAgentInstanceId: lease.parentAgentInstanceId,
          workspaceId: lease.workspaceId,
          ownerPrincipalId: lease.ownerPrincipalId,
          connectionKey: lease.connectionKey,
          publicNames: [...lease.publicNames],
          registrationIdentity: lease.registrationIdentity,
          proofByName: lease.proofByName,
          issuedAt: lease.issuedAt,
          expiresAt: lease.expiresAt,
          maxUses: lease.maxUses,
          recordVersion: lease.recordVersion,
          expectedRevision: lease.expectedRevision,
          generation: currentGeneration,
          hostEpoch: lease.hostEpoch,
          pluginEpoch: lease.pluginEpoch,
        });
        if (lease.status !== 'staged') throw reject('tx-invalidated');
        if (state.revision !== checked.expectedRevision) throw reject('cas-conflict', { conflict: true });
        if (staged && typeof staged === 'object' && staged.ok === false) {
          throw reject(staged.code ?? 'cas-conflict', { conflict: staged.conflict === true });
        }
        const stagedCheck = positiveReceiptCheck(staged, {
          txId: checked.txId,
          leaseId: lease.leaseId,
          grantId: checked.grantId,
          childAgentInstanceId: checked.childAgentInstanceId,
          generation: currentGeneration,
        }, ['generation']);
        if (!stagedCheck.ok) throw reject('sync-unverified');
        const mutationRevision = staged.mutationRevision;
        if (!isSafeNonNegativeInteger(mutationRevision) || mutationRevision <= lease.expectedRevision) {
          throw reject('sync-unverified');
        }
        if (staged.generation !== currentGeneration) {
          throw reject('generation-mismatch');
        }
        callbackResult = Object.freeze({
          ok: true,
          state: DELEGATION_STATES.ACTIVATED,
          mutationRevision,
          generation: currentGeneration,
          nextInferenceBoundary: true,
        });
        return { ...callbackResult };
      }, { txId: checked.txId, expectedRevision: checked.expectedRevision, childAgentInstanceId: checked.childAgentInstanceId });
    } catch (error) {
      const knownCode = typeof error?.delegationCode === 'string' ? error.delegationCode
        : error?.conflict === true ? 'cas-conflict'
          : (typeof error?.code === 'string' && KNOWN_CAS_REJECTIONS.has(error.code) ? error.code : null);
      if (knownCode) {
        detachLeaseFromIndex(lease, { onlyIfEntryVersion: lease.entryVersion });
        lease.status = 'removed';
        const gate = executionGates.get(lease.txId);
        if (gate && lease.mutationRevision === null) gate.rollbackConfirmed = true;
        return delegatedFailure(knownCode, { conflict: knownCode === 'cas-conflict' || error?.conflict === true });
      }
      lease.status = 'pending-sync';
      return runDelegatedRollback({ checked, agent, hostTx, lease, reason: 'cas-unverified' });
    }
    let receipt;
    let mutationRevision;
    try {
      receipt = validateCasCommitReceipt({
        attempts,
        callbackResult,
        outerResult: casResult,
        expected: { ok: true, generation: verifiedGeneration },
      });
      if (!receipt.ok || receipt.mutationRevision <= checked.expectedRevision) {
        lease.status = 'pending-sync';
        return runDelegatedRollback({ checked, agent, hostTx, lease, reason: 'cas-unverified' });
      }
      mutationRevision = receipt.mutationRevision;
    } catch {
      lease.status = 'pending-sync';
      return runDelegatedRollback({ checked, agent, hostTx, lease, reason: 'cas-unverified' });
    }
    try {
    // Shared per-Agent serialization boundary: the local revision projection
    // must still match the expected revision or the entire transaction rolls
    // back; never share one revision across two writers.
    const projection = await serializeAgentWrite(agent, () => {
      if (disposed) return { ok: false, reason: 'host-unavailable' };
      if (state.revision !== checked.expectedRevision) return { ok: false, reason: 'revision-conflict' };
      lease.mutationRevision = mutationRevision;
      lease.generation = receipt.generation;
      lease.status = 'pending-sync';
      state.revision = mutationRevision;
      return { ok: true };
    });
    if (!projection.ok) {
      lease.status = 'pending-sync';
      return await runDelegatedRollback({ checked, agent, hostTx, lease, reason: projection.reason });
    }
    consumedGrants.set(checked.grantId, { txId: checked.txId, status: 'consumed', at: now() });
    let confirmation = null;
    try {
      const syncMask = hostTx.syncMask ?? hostTx.confirmMaskSync;
      confirmation = await syncMask.call(hostTx, {
        txId: checked.txId,
        childAgentInstanceId: checked.childAgentInstanceId,
        childSessionId: checked.childSessionId,
        mutationRevision,
        connectionKey: checked.connectionKey,
        publicNames: [...lease.publicNames],
        grantId: checked.grantId,
        leaseId: lease.leaseId,
        agentId: agent.id,
      });
    } catch {
      confirmation = null;
    }
    const confirmationCheck = positiveReceiptCheck(confirmation, {
      txId: checked.txId,
      childAgentInstanceId: checked.childAgentInstanceId,
      mutationRevision,
      grantId: checked.grantId,
      leaseId: lease.leaseId,
    });
    const confirmationOk = confirmationCheck.ok;
    const postAt = now();
    let postProblem = null;
    if (!confirmationOk) postProblem = 'mask-sync-unverified';
    else if (lease.status !== 'pending-sync' || lease.revokedReason) postProblem = 'invalidated-during-sync';
    else if (stateFor(agent)?.revision !== mutationRevision) postProblem = 'revision-changed-during-sync';
    else {
      const liveNow = mountedAgentCtx?.agents?.list?.() ?? [];
      if (!liveNow.includes(agent)) postProblem = 'instance-mismatch';
    }
    if (!postProblem && lease.expiresAt <= postAt) postProblem = 'expired';
    if (!postProblem) {
      const observedNow = observedPublicNames();
      if (observedNow === null) postProblem = 'host-unavailable';
      else postProblem = recheckDelegated(checked, agent, { at: postAt, observedSet: new Set(observedNow), readinessProof });
    }
    if (!postProblem && typeof hostTx.isTaskLive === 'function') {
      try {
        if (hostTx.isTaskLive(checked.parentTaskId, {
          childAgentInstanceId: checked.childAgentInstanceId,
          txId: checked.txId,
          grantId: checked.grantId,
        }) !== true) postProblem = 'task-ended';
      } catch { postProblem = 'task-ended'; }
    }
    if (!postProblem && typeof hostTx.currentGeneration === 'function') {
      try {
        if (hostTx.currentGeneration(checked.connectionKey) !== lease.generation) postProblem = 'generation-change';
      } catch { postProblem = 'generation-change'; }
    }
    if (!postProblem && typeof hostTx.currentHostEpoch === 'function') {
      try {
        if (hostTx.currentHostEpoch() !== lease.hostEpoch) postProblem = 'host-restart';
      } catch { postProblem = 'host-restart'; }
    }
    if (!postProblem && typeof hostTx.currentPluginEpoch === 'function') {
      try {
        if (hostTx.currentPluginEpoch() !== lease.pluginEpoch) postProblem = 'plugin-restart';
      } catch { postProblem = 'plugin-restart'; }
    }
    if (postProblem) {
      return await runDelegatedRollback({ checked, agent, hostTx, lease, reason: postProblem });
    }
    lease.status = 'active';
    lease.maskConfirmed = true;
    refresh();
    let maskOk = true;
    for (const publicName of lease.publicNames) {
      if (maskPending(agent, publicName) || denyMaskCovers(agent, publicName)) { maskOk = false; break; }
    }
    if (!maskOk) {
      lease.maskConfirmed = false;
      return await runDelegatedRollback({ checked, agent, hostTx, lease, reason: 'mask-not-synchronized' });
    }
    notifyConsumersChanged(checked.connectionKey);
    return {
      ok: true,
      state: DELEGATION_STATES.ACTIVATED,
      code: 'committed',
      committed: true,
      blocked: false,
      partial: false,
      txId: checked.txId,
      leaseId: lease.leaseId,
      grantId: checked.grantId,
      mutationRevision,
      generation: lease.generation,
      connectionKey: checked.connectionKey,
      publicNames: [...lease.publicNames],
      expiresAt: lease.expiresAt,
      maxUses: lease.maxUses,
      remainingUses: lease.remainingUses,
      nextInferenceBoundary: true,
      maskSynchronized: true,
    };
    } catch {
      // Any throw after the Host CAS may have committed (now(), agents.list(),
      // recheck, refresh(), syncMask confirmation, ...) becomes an idempotent
      // five-step rollback instead of rejecting with an unrevoked grant.
      lease.maskConfirmed = false;
      if (lease.status === 'active') lease.status = 'pending-sync';
      return runDelegatedRollback({ checked, agent, hostTx, lease, reason: 'post-commit-unverified' });
    }
  }

  function delegatedDispatchProblem(lease, agent, publicName, callMeta, at) {
    if (lease.status !== 'active' || lease.blocked || lease.revokedReason) return 'execution-blocked';
    if (leaseBlockedByGate(lease)) return 'execution-blocked';
    if (lease.maskConfirmed !== true) return 'execution-blocked';
    if (hasUnconfirmedDelegatedBlock(agent, publicName)) return 'execution-blocked';
    if (lease.grantRevoked === true) return 'grant-revoked';
    if (lease.agent !== agent) return 'wrong-recipient';
    if (!lease.publicNames.includes(publicName)) return 'wrong-recipient';
    if (!isNonEmptyExactString(lease.parentAgentInstanceId)) return 'instance-mismatch';
    if (!isNonEmptyExactString(callMeta.parentAgentInstanceId)) return 'instance-mismatch';
    if (callMeta.parentAgentInstanceId !== lease.parentAgentInstanceId) return 'instance-mismatch';
    const proof = lease.proofByName?.[publicName];
    if (!proof || proof.publicName !== publicName || proof.connectionKey !== lease.connectionKey
        || proof.generation !== lease.generation || proof.proofMode !== 'verified-owner'
        || !isNonEmptyExactString(proof.registrationIdentity)) {
      return 'owner-proof-unavailable';
    }
    if (!isNonEmptyExactString(callMeta.registrationIdentity)
        || callMeta.registrationIdentity !== proof.registrationIdentity) {
      return 'owner-proof-unavailable';
    }
    if (!(lease.issuedAt <= at && at < lease.expiresAt)) return 'ttl-expired';
    if (!(Number.isSafeInteger(lease.remainingUses) && lease.remainingUses > 0)) return 'uses-exhausted';
    if (disposed || !agentsMounted) return 'host-unavailable';
    if (!(mountedAgentCtx?.agents?.list?.() ?? []).includes(agent)) return 'instance-mismatch';
    if (maskPending(agent, publicName) || denyMaskCovers(agent, publicName)) return 'execution-blocked';
    const agentInstance = agentInstanceIdOf(agent);
    const metaInstance = callMeta.childAgentInstanceId;
    if (metaInstance !== undefined && metaInstance !== lease.childAgentInstanceId) return 'instance-mismatch';
    if (agentInstance !== null && agentInstance !== lease.childAgentInstanceId) return 'instance-mismatch';
    if (metaInstance === undefined && agentInstance === null) return 'instance-mismatch';
    if (callMeta.parentTaskId !== undefined && callMeta.parentTaskId !== lease.parentTaskId) return 'wrong-recipient';
    if (callMeta.parentSessionId !== undefined && callMeta.parentSessionId !== lease.parentSessionId) return 'wrong-recipient';
    if (callMeta.childSessionId !== undefined && callMeta.childSessionId !== lease.childSessionId) return 'wrong-recipient';
    if (callMeta.connectionKey !== undefined && callMeta.connectionKey !== lease.connectionKey) return 'wrong-recipient';
    if (callMeta.taskLive === false) return 'task-ended';
    let taskLive = false;
    if (typeof lease.hostTx?.isTaskLive === 'function') {
      try {
        taskLive = lease.hostTx.isTaskLive(lease.parentTaskId, {
          ...callMeta,
          leaseId: lease.leaseId,
          grantId: lease.grantId,
          txId: lease.txId,
        }) === true;
      } catch { taskLive = false; }
    } else {
      taskLive = callMeta.taskLive === true;
    }
    if (!taskLive) return 'task-ended';
    if (typeof lease.hostTx?.isGrantRevoked === 'function') {
      try {
        if (lease.hostTx.isGrantRevoked({
          grantId: lease.grantId,
          txId: lease.txId,
          childAgentInstanceId: lease.childAgentInstanceId,
          connectionKey: lease.connectionKey,
        }) !== false) return 'grant-revoked';
      } catch { return 'grant-revoked'; }
    }
    if (callMeta.generation !== undefined && callMeta.generation !== lease.generation) return 'generation-change';
    if (typeof lease.hostTx?.currentGeneration === 'function') {
      try {
        if (lease.hostTx.currentGeneration(lease.connectionKey) !== lease.generation) return 'generation-change';
      } catch { return 'generation-change'; }
    } else if (callMeta.generation === undefined) return 'generation-unverified';
    if (callMeta.hostEpoch !== undefined && callMeta.hostEpoch !== lease.hostEpoch) return 'host-restart';
    if (typeof lease.hostTx?.currentHostEpoch === 'function') {
      try {
        if (lease.hostTx.currentHostEpoch() !== lease.hostEpoch) return 'host-restart';
      } catch { return 'host-restart'; }
    } else if (callMeta.hostEpoch === undefined) return 'host-epoch-unverified';
    if (callMeta.pluginEpoch !== undefined && callMeta.pluginEpoch !== lease.pluginEpoch) return 'plugin-restart';
    if (typeof lease.hostTx?.currentPluginEpoch === 'function') {
      try {
        if (lease.hostTx.currentPluginEpoch() !== lease.pluginEpoch) return 'plugin-restart';
      } catch { return 'plugin-restart'; }
    }
    const rows = readRecords();
    if (!rows) return 'host-unavailable';
    const record = rows.find((candidate) => candidate.key === lease.connectionKey) ?? null;
    if (!record || record.enabled === false || isRecordVisible(record, agent) !== true) return 'record-missing';
    const recordCheck = validateStrictDelegatedRecord(record, {
      recordVersion: lease.recordVersion,
      connectionKey: lease.connectionKey,
      requireGovernanceAllow: false,
    });
    if (!recordCheck.ok) {
      if (recordCheck.reason === 'session-allowlist-present' || recordCheck.reason === 'session-mode-required'
          || recordCheck.code === 'mode-incompatible') return 'mode-incompatible';
      if (recordCheck.reason === 'record-version-missing') return 'record-version-unverified';
      if (recordCheck.code === 'stale-binding') return 'record-change';
      if (recordCheck.code === 'policy-denied') return 'governance-denied';
      if (recordCheck.code === 'scope-invalid') return 'scope-mismatch';
      return 'record-missing';
    }
    if (record.readOnly === false || callMeta.readOnly === false) return 'governance-denied';
    const owner = recordForPublicName(publicName, rows);
    if (!owner || owner.key !== lease.connectionKey) return 'scope-mismatch';
    const recordVersion = record.recordVersion ?? owner.recordVersion;
    if (recordVersion !== undefined && recordVersion !== lease.recordVersion) return 'record-change';
    if (callMeta.recordVersion !== undefined && callMeta.recordVersion !== lease.recordVersion) return 'record-change';
    if (recordVersion === undefined && callMeta.recordVersion === undefined) return 'record-version-unverified';
    if (isToolAllowed(publicName, record) !== true) return 'governance-denied';
    if (callMeta.workspaceId !== undefined && callMeta.workspaceId !== lease.workspaceId) return 'workspace-change';
    if (callMeta.workspaceId === undefined) {
      const agentWorkspace = typeof workspaceIdForAgent === 'function' ? workspaceIdForAgent(agent) : undefined;
      if (agentWorkspace === undefined || agentWorkspace === null) return 'workspace-unresolved';
      if (agentWorkspace !== lease.workspaceId) return 'workspace-change';
    }
    return null;
  }

  function authorizeDelegatedDispatch(agent, publicName, callMeta = {}) {
    const deny = (code) => ({ ok: false, allowed: false, code });
    if (disposed || !agentsMounted) return deny('host-unavailable');
    if (!agent || typeof agent !== 'object' || !callMeta || typeof callMeta !== 'object' || Array.isArray(callMeta)) {
      return deny('invalid-input');
    }
    if (!nonEmptyString(publicName)) return deny('invalid-input');
    // Caller-supplied callMeta.now is ignored: only the controller's injected
    // authoritative clock decides expiry/quota timing.
    let at;
    try { at = now(); } catch { return deny('invalid-input'); }
    if (!Number.isFinite(at)) return deny('invalid-input');
    if (hasUnconfirmedDelegatedBlock(agent, publicName)) return deny('execution-blocked');
    const leases = activeLeasesFor(agent, publicName);
    if (leases.length === 0) return deny(hasPendingDelegated(agent, publicName) ? 'sync-pending' : 'no-active-delegation');
    const callId = callMeta.callId;
    if (!nonEmptyString(callId)) return deny('call-id-missing');
    // Request-level dedupe key: the same callId cannot be consumed again even
    // under a different publicName or lease.
    const globalCallKey = callId;
    let lastProblem = 'no-active-delegation';
    for (const lease of leases) {
      const problem = delegatedDispatchProblem(lease, agent, publicName, callMeta, at);
      if (problem) { lastProblem = problem; continue; }
      if (lease.reservedCallIds.has(callId) || reservedCallIds.has(globalCallKey)) {
        lastProblem = 'call-replay';
        continue;
      }
      if (lease.remainingUses <= 0) { lastProblem = 'uses-exhausted'; continue; }
      lease.remainingUses -= 1;
      lease.reservedCallIds.add(callId);
      reservedCallIds.add(globalCallKey);
      if (lease.remainingUses === 0 && !disposed && agentsMounted) refresh();
      return {
        ok: true,
        allowed: true,
        code: 'allowed',
        leaseId: lease.leaseId,
        txId: lease.txId,
        grantId: lease.grantId,
        connectionKey: lease.connectionKey,
        publicName,
        remainingUses: lease.remainingUses,
        maxUses: lease.maxUses,
        expiresAt: lease.expiresAt,
        generation: lease.generation,
        nextInferenceBoundary: true,
      };
    }
    return deny(lastProblem);
  }

  function matchesDelegationFilter(lease, agent, filter) {
    if (!filter) return true;
    if (filter.agent !== undefined && filter.agent !== agent) return false;
    if (filter.agentId !== undefined && filter.agentId !== lease.agentId) return false;
    if (filter.publicName !== undefined && !lease.publicNames.includes(filter.publicName)) return false;
    for (const key of ['txId', 'grantId', 'connectionKey', 'childAgentInstanceId', 'childSessionId',
      'parentTaskId', 'parentSessionId', 'workspaceId', 'recordVersion', 'generation', 'hostEpoch',
      'pluginEpoch', 'ownerPrincipalId']) {
      if (filter[key] !== undefined && filter[key] !== lease[key]) return false;
    }
    return true;
  }

  async function invalidateDelegated(reason, filter) {
    if (!DELEGATION_INVALIDATION_REASONS.has(reason)) {
      throw new Error(t('不支持的委派失效原因: {reason}', { reason }));
    }
    if (filter !== undefined && filter !== null && (typeof filter !== 'object' || Array.isArray(filter))) {
      throw new Error(t('委派失效过滤器必须为对象'));
    }
    const at = now();
    const targets = [];
    for (const [agent, leases] of delegated) {
      for (const lease of leases.values()) {
        if (lease.status !== 'active' && lease.status !== 'pending-sync' && lease.status !== 'staged') continue;
        if (matchesDelegationFilter(lease, agent, filter ?? null)) targets.push(lease);
      }
    }
    const keys = new Set();
    const changedAgents = new Set();
    const revokes = [];
    for (const lease of targets) {
      const wasInFlight = lease.status === 'pending-sync' || lease.status === 'staged';
      lease.status = 'revoked';
      lease.revokedReason = reason;
      lease.revokedAt = at;
      lease.blocked = true;
      lease.maskConfirmed = false;
      detachLeaseFromIndex(lease);
      if (wasInFlight) ensureExecutionGate(lease.agent, lease.txId, lease.publicNames, reason);
      consumedGrants.set(lease.grantId, { txId: lease.txId, status: 'revoked', at });
      changedAgents.add(lease.agent);
      if (lease.connectionKey) keys.add(lease.connectionKey);
      revokes.push(trackHostRevoke(lease, reason));
    }
    if (targets.length) {
      for (const agent of changedAgents) {
        const state = stateFor(agent);
        if (state) state.revision += 1;
      }
      if (!disposed && agentsMounted) refresh();
      notifyConsumersChanged(keys);
    }
    if (revokes.length) await Promise.allSettled(revokes);
    return {
      ok: true,
      reason,
      invalidated: targets.length,
      leaseIds: targets.map((lease) => lease.leaseId),
      txIds: [...new Set(targets.map((lease) => lease.txId))],
    };
  }

  function delegatedStatus(agent) {
    assertAgent(agent);
    const at = now();
    const leases = [...(delegated.get(agent)?.values() ?? [])];
    const pending = leases
      .filter((lease) => lease.status === 'staged' || lease.status === 'pending-sync')
      .map((lease) => ({ leaseId: lease.leaseId, txId: lease.txId, status: lease.status, publicNames: [...lease.publicNames] }));
    const blocked = [...executionGates.values()]
      .filter((gate) => gate.agent === agent && gate.blocked)
      .map((gate) => ({ txId: gate.txId, publicNames: [...gate.publicNames], rollbackConfirmed: gate.rollbackConfirmed }));
    const active = [];
    for (const lease of leases) {
      if (lease.status !== 'active') continue;
      if (lease.revokedReason || lease.blocked || leaseBlockedByGate(lease) || lease.maskConfirmed !== true) continue;
      if (!(lease.issuedAt <= at && at < lease.expiresAt)) continue;
      if (!(Number.isSafeInteger(lease.remainingUses) && lease.remainingUses > 0)) continue;
      for (const publicName of lease.publicNames) {
        if (hasUnconfirmedDelegatedBlock(agent, publicName)) continue;
        active.push({
          publicName,
          connectionKey: lease.connectionKey,
          source: 'delegated',
          leaseId: lease.leaseId,
          txId: lease.txId,
          grantId: lease.grantId,
          expiresAt: lease.expiresAt,
          maxUses: lease.maxUses,
          remainingUses: lease.remainingUses,
          generation: lease.generation,
        });
      }
    }
    return {
      active,
      activeCount: active.length,
      pending,
      blocked,
      unconfirmedRevocations: [...pendingHostRevocations.values()]
        .filter((record) => record.agent === agent)
        .map((record) => ({ ...record })),
      revision: stateFor(agent)?.revision ?? 0,
    };
  }

  function disposeAgent(agent) {
    const keys = new Set([...(states.get(agent)?.activations.values() ?? [])]
      .map((activation) => activation?.connectionKey).filter(Boolean));
    for (const lease of clearDelegated(agent, 'instance-swap')) if (lease.connectionKey) keys.add(lease.connectionKey);
    removeLayers(agent);
    restrictions.delete(agent);
    if (visibilityFailures.delete(agent)) notifyVisibilityChange();
    states.delete(agent);
    scheduleExpiry();
    notifyConsumersChanged(keys);
  }

  function observeTurn(session, event) {
    if (!turnFeedMounted || (event.type !== 'turn/start' && event.type !== 'turn/end')) return;
    let changed = false;
    const tick = monotonicNow();
    for (const [agent, state] of states) {
      if (agent.session !== session) continue;
      const snapshot = readAgentTurn(agent);
      const boundary = snapshot && Number.isSafeInteger(event.seq)
        && event.seq >= session.firstLiveSeq && event.seq < session.seq && session.isOwnSeq(event.seq)
        ? snapshot : null;
      const leases = new Set([...state.activations.values()].map((item) => item.turnIdle).filter(Boolean));
      for (const lease of leases) changed = lease.observe(session, event, boundary, tick) || changed;
    }
    if (changed) refresh();
  }

  function mountAgents(agentCtx) {
    agentMountDispose?.();
    agentsMounted = true;
    mountedAgentCtx = agentCtx;
    const stopCreated = agentCtx.on?.('agent/created', refresh);
    const stopDisposed = agentCtx.on?.('agent/disposed', ({ agent }) => disposeAgent(agent));
    const stopToolsChange = agentCtx.on?.('tools/change', scheduleToolsChangeRefresh);
    const stopTurn = turnIdle && typeof agentCtx.agents?.turnBoundaryOf === 'function'
      && typeof agentCtx.agents?.get === 'function' ? agentCtx.on?.('session/event', observeTurn) : null;
    turnFeedMounted = typeof stopTurn === 'function';
    refresh();
    agentMountDispose = () => {
      agentsMounted = false;
      burst = null;
      lastObserved = [];
      mountedAgentCtx = null;
      stopCreated?.();
      stopDisposed?.();
      stopToolsChange?.();
      turnFeedMounted = false;
      if (typeof stopTurn === "function") stopTurn();
      for (const agent of restrictions.keys()) removeLayers(agent);
      restrictions.clear();
      if (disposed) visibilityFailures.clear();
      else updateVisibilityFailures(new Map());
      const keys = connectionKeysInStates();
      for (const agent of [...delegated.keys()]) {
        for (const lease of clearDelegated(agent, 'plugin-restart')) if (lease.connectionKey) keys.add(lease.connectionKey);
      }
      executionGates.clear();
      states.clear();
      if (!disposed) notifyConsumersChanged(keys);
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      expiryTimer = null;
      agentMountDispose = null;
    };
    return agentMountDispose;
  }

  // Saved allowlists and visibility changes need the guards, not the temporary grant clock.
  function capabilities({ forActivation = false } = {}) {
    const executionGuard = Boolean(disposeGuard);
    const canRestrict = typeof ctx.tools?.restrict === 'function';
    const canReadNames = supportsHostToolNames(ctx.tools);
    const missing = [
      !executionGuard && { id: 'executionGuard', label: 'tools.guard()' },
      !agentsMounted && { id: 'agentSessionService', label: t('Agent 会话服务') },
      !canRestrict && { id: 'agentRestriction', label: 'Agent tools.restrict()' },
      forActivation && turnIdle && !turnFeedMounted && { id: 'turnBoundary', label: t('已提交的会话轮次事件') },
      !canReadNames && { id: 'toolNames', label: t('工具名读取接口（tools.visible() 与 tools.names()，或旧版 tools.definitions()/tools.view()）') },
    ].filter(Boolean);
    return {
      executionGuard,
      visibilityRestriction: agentsMounted && canRestrict && canReadNames,
      missingCapabilities: missing.map(({ id }) => id),
      unavailableReason: missing.length
        ? t('当前 DSH Host 无法按会话启用工具，缺少 {capabilities}。可切换到始终注入，或使用兼容的 DSH 版本。', {
          capabilities: missing.map(({ label }) => label).join(' / '),
        })
        : null,
      activeAgents: mountedAgentCtx?.agents?.list?.().length ?? 0,
      restrictedAgents: restrictions.size,
      ...(turnIdle ? { expiryMode: "turn-idle", idleMinutes } : { maxTtlMinutes: MAX_SESSION_TOOL_TTL_MINUTES }),
      statePersistence: 'memory-only',
    };
  }

  return {
    refresh,
    visibilityPending,
    maskPending,
    mountAgents,
    capabilities,
    assertAvailable,
    status,
    activationAvailabilityMany,
    previewActivation,
    activate,
    deactivate,
    forgetConnection,
    commitDelegated,
    authorizeDelegatedDispatch,
    invalidateDelegated,
    delegatedStatus,
    // Read-only view used by lazy-process reclaim: exact number of distinct
    // live Agents holding at least one non-expired grant for this connection.
    // Returns null when state is unavailable so callers fail closed.
    countActiveSessionsForConnection(connectionKey) {
      if (disposed || !agentsMounted) return null;
      if (typeof connectionKey !== 'string' || !connectionKey) return null;
      const at = now();
      let count = 0;
      for (const agent of new Set([...states.keys(), ...delegated.keys()])) {
        const state = states.get(agent);
        let active = false;
        if (state) {
          for (const activation of state.activations.values()) {
            if (activation.expiresAt <= at) continue;
            if (activation.connectionKey === connectionKey) {
              active = true;
              break;
            }
          }
        }
        if (!active) {
            for (const lease of delegated.get(agent)?.values() ?? []) {
              if (lease.expiresAt <= at) continue;
              if (lease.status !== 'active' && lease.status !== 'pending-sync' && lease.status !== 'staged') continue;
              if (!Number.isSafeInteger(lease.remainingUses) || lease.remainingUses <= 0) continue;
              if (lease.connectionKey === connectionKey) {
                active = true;
                break;
              }
          }
        }
        if (active) count += 1;
      }
      return count;
    },
    inspect(name, agent) {
      const record = recordForPublicName(name);
      if (!record) return null;
      return {
        record,
        injectionMode: normalizeInjectionMode(record.injectionMode, { t }),
        active: Boolean(agent && activationValid(agent, name)),
        delegatedActive: Boolean(agent && delegatedActiveValid(agent, name)),
      };
    },
    dispose() {
      if (disposed) return;
      const keys = connectionKeysInStates();
      const delegatedLeases = [];
      for (const leases of delegated.values()) delegatedLeases.push(...leases.values());
      disposed = true;
      agentMountDispose?.();
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      disposeGuard?.();
      for (const lease of delegatedLeases) {
        if (lease.status === 'revoked') continue;
        trackHostRevoke(lease, 'plugin-restart');
      }
      delegated.clear();
      delegatedByName.clear();
      delegatedByTx.clear();
      executionGates.clear();
      reservedCallIds.clear();
      notifyConsumersChanged(keys);
    },
  };
}
