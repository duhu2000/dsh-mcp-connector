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
      const exact = name.startsWith(`mcp__${record.serverName}__`);
      if (!HOST_SERVER_NAME_PATTERN.test(record.serverName)) {
        // Legacy, quarantined or stale records can still have Host tools.
        if (exact || name.startsWith(blockedServerPrefix(record.serverName))) return inaccessible;
      } else if (exact) matches.push(record);
    }
    // A second server named e.g. "a__b" must not bypass "a" for tool "b__read".
    if (matches.length > 1 && matches.some(requiresSessionAllowlist)) return inaccessible;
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
    if (changed) state.revision += 1;
    if (state.activations.size === 0 && state.revision === 0) states.delete(agent);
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
    for (const state of states.values()) {
      if (state.activations.size > 0) { hasActivation = true; break; }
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
        && !activationValid(agent, name, at);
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
      const needsRestriction = record => requiresSessionAllowlist(record)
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
      for (const agent of [...states.keys()]) {
        if (live.has(agent)) continue;
        const keys = new Set([...(states.get(agent)?.activations.values() ?? [])]
          .map((activation) => activation?.connectionKey).filter(Boolean));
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
        if (!restricted && !activationValid(execution.agent, execution.name)) return t('MCP 工具 {name} 未在当前会话激活或已过期', { name: execution.name });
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
    return {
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

  function activate(agent, input = {}, scope) {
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
    if (namesToActivate.length > 0) state.revision += 1;
    refresh();
    notifyConsumersChanged(plan.connectionKey);
    return { ...status(agent, scope), activated: plan.publicNames, nextInferenceBoundary: true };
  }

  function deactivate(agent, input = {}, scope) {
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
    const removedKeys = new Set();
    for (const [publicName, activation] of [...state.activations]) {
      if (!visibleKeys.has(activation.connectionKey)) continue;
      const remove = requested.length > 0
        ? requested.includes(publicName)
        : connectionKey ? activation.connectionKey === connectionKey : true;
      if (remove) {
        state.activations.delete(publicName);
        if (activation.connectionKey) removedKeys.add(activation.connectionKey);
        changed = true;
      }
    }
    if (changed) state.revision += 1;
    refresh();
    if (changed) notifyConsumersChanged(removedKeys);
    return { ...status(agent, scope), changed };
  }

  function forgetConnection(connectionKey) {
    let changed = false;
    for (const state of states.values()) {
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
      }
    }
    if (changed) refresh();
    if (changed) notifyConsumersChanged(connectionKey);
    return changed;
  }

  function disposeAgent(agent) {
    const keys = new Set([...(states.get(agent)?.activations.values() ?? [])]
      .map((activation) => activation?.connectionKey).filter(Boolean));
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
    mountAgents,
    capabilities,
    assertAvailable,
    status,
    activationAvailabilityMany,
    previewActivation,
    activate,
    deactivate,
    forgetConnection,
    // Read-only view used by lazy-process reclaim: exact number of distinct
    // live Agents holding at least one non-expired grant for this connection.
    // Returns null when state is unavailable so callers fail closed.
    countActiveSessionsForConnection(connectionKey) {
      if (disposed || !agentsMounted) return null;
      if (typeof connectionKey !== 'string' || !connectionKey) return null;
      const at = now();
      let count = 0;
      for (const state of states.values()) {
        let active = false;
        for (const activation of state.activations.values()) {
          if (activation.expiresAt <= at) continue;
          if (activation.connectionKey === connectionKey) {
            active = true;
            break;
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
      };
    },
    dispose() {
      if (disposed) return;
      const keys = connectionKeysInStates();
      disposed = true;
      agentMountDispose?.();
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      disposeGuard?.();
      notifyConsumersChanged(keys);
    },
  };
}
