/**
 * Per-Agent MCP tool visibility.
 *
 * Connections remain provisioned; this controller only narrows the Host tool
 * view and dispatch boundary for records explicitly configured as `session`.
 * State is memory-only and keyed by the live Agent object, so it cannot leak to
 * another conversation or survive a DSH restart.
 */

import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);
import { readHostToolNames, supportsHostToolNames } from './host-tool-names.js';

export const INJECTION_MODES = ['always', 'session'];
export const DEFAULT_SESSION_TOOL_TTL_MINUTES = 30;
export const MAX_SESSION_TOOL_TTL_MINUTES = 30;

/** 枚举值（`always` / `session`）本身不翻译，只翻译错误文案。 */
export function normalizeInjectionMode(value, { t = tZh } = {}) {
  if (value === undefined || value === null || value === '') return 'always';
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

/** Host-enforced, memory-only session visibility for MCP business tools. */
export function createSessionToolInjectionController(ctx, {
  getRecords,
  workspaceIdForAgent,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  describeRecord = (record) => record.description ?? '',
  now = () => Date.now(),
  logger,
  t = tZh,
} = {}) {
  let disposed = false;
  let agentsMounted = false;
  let mountedAgentCtx = null;
  let agentMountDispose = null;
  let expiryTimer = null;
  let toolsChangeTimer = null;
  let syncing = false;
  const restrictions = new Map();
  const states = new Map();

  const records = () => [...(getRecords?.() ?? [])];

  function recordForPublicName(name) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    return records()
      .filter((record) => name.startsWith(`mcp__${record.serverName}__`))
      .sort((a, b) => b.serverName.length - a.serverName.length)[0] ?? null;
  }

  function observedPublicNames() {
    try {
      return readHostToolNames(ctx.tools, { t })
        .filter((name) => typeof name === 'string' && recordForPublicName(name))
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

  function activationValid(agent, publicName, at = now()) {
    const activation = stateFor(agent)?.activations.get(publicName);
    return Boolean(activation && activation.expiresAt > at);
  }

  function purgeState(agent, observedSet, at = now()) {
    const state = stateFor(agent);
    if (!state) return false;
    let changed = false;
    for (const [publicName, activation] of state.activations) {
      const record = recordForPublicName(publicName);
      if (activation.expiresAt <= at
          || (observedSet && !observedSet.has(publicName))
          || !record
          || record.key !== activation.connectionKey
          || record.enabled === false
          || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
        state.activations.delete(publicName);
        changed = true;
      }
    }
    if (changed) state.revision += 1;
    if (state.activations.size === 0 && state.revision === 0) states.delete(agent);
    return changed;
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    expiryTimer = null;
    if (disposed) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const state of states.values()) {
      for (const activation of state.activations.values()) nextExpiry = Math.min(nextExpiry, activation.expiresAt);
    }
    if (!Number.isFinite(nextExpiry)) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      refresh();
    }, Math.max(0, nextExpiry - now()) + 1);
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
    if (disposed || !agentsMounted) return;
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

  function deniedNames(agent, observed) {
    const at = now();
    return observed.filter((name) => {
      const record = recordForPublicName(name);
      return record
        && record.enabled !== false
        && normalizeInjectionMode(record.injectionMode, { t }) === 'session'
        && !activationValid(agent, name, at);
    });
  }

  function installRestriction(agent, denied) {
    const current = restrictions.get(agent);
    if (current && sameNames(current.denied, denied)) return;
    if (denied.length === 0) {
      current?.dispose?.();
      restrictions.delete(agent);
      return;
    }
    try {
      // Install the new, equally-or-more-current restriction before releasing
      // the prior layer. This keeps schema/lookup/dispatch fail closed while
      // tools/change is racing with an activation update.
      const dispose = agent.ctx.tools.restrict({ deny: denied });
      restrictions.set(agent, { denied, dispose });
      current?.dispose?.();
    } catch (error) {
      logger?.warn?.(`session injection restrict agent "${agentLabel(agent)}" failed: ${error.message}`);
    }
  }

  function refresh() {
    if (disposed || !agentsMounted || syncing) return;
    // 显式同步刷新已覆盖待触发的合并窗口，避免窗口到期后重复刷新。
    clearToolsChangeTimer();
    syncing = true;
    try {
      const live = new Set(mountedAgentCtx?.agents?.list?.() ?? []);
      // Legacy/default always-on connections need no session visibility mask.
      // Still reconcile empty masks and purge activations when the mode changes.
      const needsRestriction = records().some((record) => (
        record.enabled !== false && normalizeInjectionMode(record.injectionMode) === 'session'
      ));
      const observed = live.size && needsRestriction ? observedPublicNames() : [];
      if (observed === null) return;
      const observedSet = new Set(observed);
      for (const agent of live) {
        purgeState(agent, observedSet);
        installRestriction(agent, deniedNames(agent, observed));
      }
      for (const agent of [...restrictions.keys()]) {
        if (!live.has(agent)) {
          restrictions.get(agent)?.dispose?.();
          restrictions.delete(agent);
        }
      }
      for (const agent of [...states.keys()]) if (!live.has(agent)) states.delete(agent);
      scheduleExpiry();
    } finally {
      syncing = false;
    }
  }

  const disposeGuard = typeof ctx.tools?.guard === 'function'
    ? ctx.tools.guard((execution) => {
        const record = recordForPublicName(execution.name);
        if (!record || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') return undefined;
        if (record.enabled === false) return t('MCP 工具 {name} 所属连接已停用', { name: execution.name });
        if (!execution.agent) return t('MCP 工具 {name} 需要当前会话显式激活', { name: execution.name });
        if (!isRecordVisible(record, execution.agent)) return t('MCP 工具 {name} 不属于当前工作区', { name: execution.name });
        if (!isToolAllowed(execution.name, record)) return t('MCP 工具 {name} 已被治理策略拒绝', { name: execution.name });
        if (!activationValid(execution.agent, execution.name)) return t('MCP 工具 {name} 未在当前会话激活或已过期', { name: execution.name });
        return undefined;
      })
    : null;

  function assertAvailable() {
    const { unavailableReason } = capabilities();
    if (unavailableReason) throw new Error(unavailableReason);
  }

  function assertAgent(agent) {
    if (!agent) throw new Error(t('缺少 Agent 会话上下文'));
  }

  function activationPlan(agent, input = {}) {
    assertAgent(agent);
    assertAvailable();
    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    if (!connectionKey) throw new Error(t('connectionKey 必填'));
    const record = records().find((candidate) => candidate.key === connectionKey);
    if (!record) throw new Error(t('连接 "{key}" 不存在', { key: connectionKey }));
    if (record.enabled === false) throw new Error(t('连接 "{name}" 已停用', { name: record.name }));
    if (normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
      throw new Error(t('连接 "{name}" 未设为“按会话启用”', { name: record.name }));
    }
    if (!isRecordVisible(record, agent)) throw new Error(t('连接 "{name}" 不属于当前工作区', { name: record.name }));
    const requested = uniqueNames(input.publicNames);
    if (requested.length === 0) throw new Error(t('必须指定至少一个精确 public tool name'));
    const names = observedPublicNames();
    if (names === null) throw new Error(t('Host 工具名称读取失败，暂不能激活工具'));
    const observed = new Set(names);
    for (const publicName of requested) {
      if (!observed.has(publicName)) throw new Error(t('Host 尚未观察到工具 "{name}"', { name: publicName }));
      const owner = recordForPublicName(publicName);
      if (!owner || owner.key !== record.key) throw new Error(t('工具 "{tool}" 不属于连接 "{name}"', { tool: publicName, name: record.name }));
      if (!isToolAllowed(publicName, record)) throw new Error(t('工具 "{tool}" 已被治理策略拒绝', { tool: publicName }));
    }
    const ttlMinutes = normalizeTtlMinutes(input.ttlMinutes, { t });
    const state = stateFor(agent);
    return {
      baseRevision: state?.revision ?? 0,
      connectionKey: record.key,
      connectionName: record.name,
      serverName: record.serverName,
      publicNames: requested,
      newPublicNames: requested.filter((name) => !activationValid(agent, name)),
      ttlMinutes,
      expiresAt: now() + ttlMinutes * 60_000,
      risk: 'unclassified',
      requiresConfirmation: true,
      nextInferenceBoundary: true,
    };
  }

  /**
   * 当前工作区可见的 session 连接目录。
   *
   * `connectionKey` 是稳定选择器：显示名可以重命名、可以重名，而 search 只按
   * 工具名/标题/描述匹配关键词，复制显示名并不可靠。目录只经只读的 status 返回，
   * 不进入 system prompt。
   */
  function buildConnections(agent, names) {
    const hasNames = Array.isArray(names);
    return records()
      .filter((record) => record.enabled !== false
        && normalizeInjectionMode(record.injectionMode, { t }) === 'session'
        && isRecordVisible(record, agent))
      .map((record) => ({
        connectionKey: record.key,
        name: record.name,
        description: describeRecord(record),
        toolCount: hasNames
          ? names.filter((name) => recordForPublicName(name)?.key === record.key && isToolAllowed(name, record)).length
          : null,
      }));
  }

  function status(agent) {
    assertAgent(agent);
    const names = observedPublicNames();
    if (names === null) throw new Error(t("Host 工具名称读取失败，暂不能读取会话工具状态"));
    const observed = new Set(names);
    purgeState(agent, observed);
    const state = stateFor(agent);
    const active = [...(state?.activations ?? new Map()).entries()].map(([publicName, activation]) => ({
      publicName,
      connectionKey: activation.connectionKey,
      source: activation.source,
      activatedAt: activation.activatedAt,
      expiresAt: activation.expiresAt,
    })).sort((a, b) => a.publicName.localeCompare(b.publicName));
    const hiddenCount = deniedNames(agent, [...observed]).length;
    scheduleExpiry();
    return {
      agentId: agentLabel(agent),
      workspaceId: workspaceIdForAgent?.(agent) ?? null,
      revision: state?.revision ?? 0,
      active,
      activeCount: active.length,
      hiddenCount,
      connections: buildConnections(agent, names),
      capabilities: capabilities(),
      persisted: false,
    };
  }

  function previewActivation(agent, input) {
    return activationPlan(agent, input);
  }

  function activate(agent, input = {}) {
    if (input.confirmed !== true) throw new Error(t('激活必须来自用户明确确认'));
    const plan = activationPlan(agent, input);
    const state = stateFor(agent, true);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新预览', { revision: state.revision }));
    }
    const activatedAt = now();
    const expiresAt = activatedAt + plan.ttlMinutes * 60_000;
    for (const publicName of plan.publicNames) {
      state.activations.set(publicName, {
        connectionKey: plan.connectionKey,
        source: 'user-confirmed',
        activatedAt,
        expiresAt,
      });
    }
    state.revision += 1;
    refresh();
    return { ...status(agent), activated: plan.publicNames, nextInferenceBoundary: true };
  }

  function deactivate(agent, input = {}) {
    assertAgent(agent);
    const state = stateFor(agent, true);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新读取', { revision: state.revision }));
    }
    const requested = uniqueNames(input.publicNames);
    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    let changed = false;
    for (const [publicName, activation] of [...state.activations]) {
      const remove = requested.length > 0
        ? requested.includes(publicName)
        : connectionKey ? activation.connectionKey === connectionKey : true;
      if (remove) {
        state.activations.delete(publicName);
        changed = true;
      }
    }
    if (changed) state.revision += 1;
    refresh();
    return { ...status(agent), changed };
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
    return changed;
  }

  function disposeAgent(agent) {
    restrictions.get(agent)?.dispose?.();
    restrictions.delete(agent);
    states.delete(agent);
    scheduleExpiry();
  }

  function mountAgents(agentCtx) {
    agentMountDispose?.();
    agentsMounted = true;
    mountedAgentCtx = agentCtx;
    const stopCreated = agentCtx.on?.('agent/created', refresh);
    const stopDisposed = agentCtx.on?.('agent/disposed', ({ agent }) => disposeAgent(agent));
    const stopToolsChange = agentCtx.on?.('tools/change', scheduleToolsChangeRefresh);
    refresh();
    agentMountDispose = () => {
      agentsMounted = false;
      mountedAgentCtx = null;
      stopCreated?.();
      stopDisposed?.();
      stopToolsChange?.();
      for (const entry of restrictions.values()) entry.dispose?.();
      restrictions.clear();
      states.clear();
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      expiryTimer = null;
      agentMountDispose = null;
    };
    return agentMountDispose;
  }

  function capabilities() {
    const executionGuard = Boolean(disposeGuard);
    const canRestrict = typeof ctx.tools?.restrict === 'function';
    const canReadNames = supportsHostToolNames(ctx.tools);
    const missing = [
      !executionGuard && { id: 'executionGuard', label: 'tools.guard()' },
      !agentsMounted && { id: 'agentSessionService', label: t('Agent 会话服务') },
      !canRestrict && { id: 'agentRestriction', label: 'Agent tools.restrict()' },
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
      maxTtlMinutes: MAX_SESSION_TOOL_TTL_MINUTES,
      statePersistence: 'memory-only',
    };
  }

  return {
    refresh,
    mountAgents,
    capabilities,
    assertAvailable,
    status,
    previewActivation,
    activate,
    deactivate,
    forgetConnection,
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
      disposed = true;
      agentMountDispose?.();
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      disposeGuard?.();
    },
  };
}
