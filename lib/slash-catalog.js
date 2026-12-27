/**
 * Sanitized session picker catalog and single-tool grant/revoke control for
 * the `/mcp-connector/slash-catalog`, `/mcp-connector/session-tool-grant` and
 * `/mcp-connector/session-tool-revoke` routes.
 *
 * The catalog response is strictly sanitized: no credentials, commands, local
 * paths or hidden/hidden-by-allowlist connections are ever returned.
 *
 * This module is separate from `/mcp` slash command parsing so the 0.2.134
 * selector/lifecycle implementation stays intact and shared lifecycle fields
 * (`processMode`, `lifecycleState`, `dormant`) are used for dormant tools.
 */
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { connectionVisibleInWorkspace } from './connection-scopes.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES } from './session-injection.js';
import { requiresSessionAllowlist } from './session-allowlist.js';
import { buildSlashCatalogPayload } from './slash-targets.js';
import { toolBelongsToConnection, toolPrefixConflicts } from './tool-ownership.js';
export { buildSlashCatalogPayload, defaultDomainGroups, DEFAULT_DOMAIN_GROUPS, mergeDomainGroups } from './slash-targets.js';
export { toolBelongsToConnection, toolPrefixConflicts } from './tool-ownership.js';
import { sanitizeErrorMessage } from './lazy-spawn.js';

const tZh = createTranslator(DEFAULT_LOCALE);

function syncStateOf(source) {
  if (!source || typeof source !== 'object' || source.statusUnavailable) return unavailableSyncState();
  const pending = Boolean(source.maskPending || source.restrictionPending || source.maskSynchronized === false);
  const partial = Boolean(source.partial || pending || source.ok === false);
  return {
    partial, maskPending: pending, restrictionPending: pending,
    statusUnavailable: false, maskSynchronized: !partial,
  };
}

function unavailableSyncState() {
  return { partial: true, maskPending: null, restrictionPending: null, statusUnavailable: true, maskSynchronized: null };
}

function sanitizeErrorText(raw) {
  if (raw === null || raw === undefined) return '';
  let text = typeof raw === 'string'
    ? raw
    : String(raw && typeof raw === 'object' && raw.message !== undefined ? raw.message : raw);
  text = text.replace(/\bBasic\s+[A-Za-z0-9._~+/=-]+/gi, 'Basic [redacted]');
  text = text.replace(/("(?:authorization|cookie|set-cookie|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|password|passwd|pwd|secret|credential|client[_-]?secret)"\s*:\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1"[redacted]"');
  const base = sanitizeErrorMessage(text);
  if (!base) return '';
  return base.replace(/(^|[\s"'(:])\/(?:[A-Za-z0-9._-]+\/){2,}[A-Za-z0-9._-]+/g, '$1[path]');
}

function errorMessage(error) {
  return sanitizeErrorText(error);
}

/**
 * 创建 slash-catalog / session-tool-grant / session-tool-revoke 控制器。
 * 依赖全部注入，便于按目标 0.2.134 的 sessionInjection/lazySpawn/workspace 能力适配。
 */
export function createSlashControl(deps = {}) {
  const t = deps.t ?? tZh;
  const getRecords = () => {
    try {
      const value = deps.getRecords?.();
      return value ? [...value] : [];
    } catch {
      return [];
    }
  };
  const sessionInjection = deps.sessionInjection;
  const isToolAllowed = typeof deps.isToolAllowed === 'function' ? deps.isToolAllowed : () => true;
  const readObservedNames = () => {
    try {
      const result = deps.readObservedNames?.();
      return Array.isArray(result) ? result : [];
    } catch {
      return null;
    }
  };
  const scopeBindingForKey = typeof deps.scopeBindingForKey === 'function'
    ? deps.scopeBindingForKey
    : (key) => ({ connectionKey: key, global: true, projects: [] });
  const workspaceIdForAgent = typeof deps.workspaceIdForAgent === 'function'
    ? deps.workspaceIdForAgent
    : () => null;
  const publish = (event) => {
    try { deps.publish?.(event); } catch {}
  };
  const getLazySpawn = () => {
    try { return deps.getLazySpawn?.() ?? null; } catch { return null; }
  };
  const recordConnectionView = (record) => {
    try {
      const view = deps.recordConnectionView?.(record);
      if (view && typeof view === 'object') return view;
    } catch {}
    return { connectionState: 'unknown' };
  };
  const sessionInjectionIssue = () => {
    try {
      const issue = deps.sessionInjectionIssueOf?.(sessionInjection);
      return typeof issue === 'string' ? issue.trim() : '';
    } catch {
      return '';
    }
  };
  const ownsTool = (agent, record, tool, statusDetail = undefined) => {
    if (typeof deps.toolOwnedByConnection === 'function') {
      try {
        if (deps.toolOwnedByConnection(agent, record, tool) !== true) return false;
      } catch {
        return false;
      }
      if (statusDetail !== undefined) {
        const active = (statusDetail?.active ?? []).find((item) => item.publicName === tool);
        if (active && active.connectionKey !== record.key) return false;
      }
      return true;
    }
    if (!toolBelongsToConnection(record, tool)) return false;
    if (toolPrefixConflicts(record, tool, getRecords())) return false;
    const detail = statusDetail !== undefined ? statusDetail : sessionInjection.status(agent);
    const active = (detail?.active ?? []).find((item) => item.publicName === tool);
    if (active && active.connectionKey !== record.key) return false;
    return true;
  };
  const cachedToolNames = (record) => {
    try {
      const cached = deps.cachedToolsForRecord?.(record);
      const tools = Array.isArray(cached?.entry?.tools) ? cached.entry.tools : [];
      return new Set(tools.map((item) => String(item?.name ?? '').trim()).filter(Boolean));
    } catch {
      return new Set();
    }
  };
  const toolNameOf = (record, publicName) => {
    const serverName = String(record?.serverName ?? '').trim();
    if (!serverName || typeof publicName !== 'string') return '';
    const prefix = `mcp__${serverName}__`;
    return publicName.startsWith(prefix) ? publicName.slice(prefix.length) : '';
  };

  function finish(payload, mutation = '') {
    if (!payload?.partial) return payload;
    let error;
    if (mutation === 'grant') {
      error = payload.statusUnavailable
        ? t('会话激活记录已更新，但无法确认状态和 schema 遮罩是否同步；请勿重复激活')
        : `${t('会话激活记录已更新，但 schema 遮罩尚未同步，工具可见性未完全生效')}；${t('请勿重复操作')}`;
    } else if (mutation === 'revoke') {
      error = payload.statusUnavailable
        ? t('执行授权已撤销，但无法确认状态和 schema 遮罩是否同步；请勿重复撤销')
        : `${t('执行授权已撤销，但 schema 遮罩尚未同步；撤销仅部分完成')}；${t('请勿重复操作')}`;
    } else {
      error = payload.statusUnavailable
        ? t('无法确认会话状态和 schema 遮罩是否同步；请勿重复操作')
        : t('会话工具 schema 遮罩尚未同步；请勿重复操作');
    }
    const detail = {
      committed: payload.committed ?? false,
      maskPending: payload.maskPending,
      partial: payload.partial,
      restrictionPending: payload.restrictionPending,
      statusUnavailable: payload.statusUnavailable,
      maskSynchronized: payload.maskSynchronized,
      ...(payload.changed !== undefined ? { changed: payload.changed } : {}),
      ...(payload.activated !== undefined ? { activated: payload.activated } : {}),
      ...(payload.mutationRevision !== undefined ? { mutationRevision: payload.mutationRevision } : {}),
    };
    return { ...payload, ok: false, status: 409, error: sanitizeErrorText(error), detail };
  }

  function notFoundError() {
    return { ok: false, status: 404, error: sanitizeErrorText(t('连接不存在或不可用')) };
  }

  function rejectMode(record) {
    const allowlist = record.injectionMode === 'session-allowlist' || requiresSessionAllowlist(record);
    if (record.injectionMode === 'session' && !allowlist) return null;
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorText(allowlist
        ? t('连接 "{name}" 为指定会话可用，不能按会话启用或移除工具', { name: record.name })
        : t('连接 "{name}" 未设为“按会话启用”', { name: record.name })),
    };
  }

  function visibleInWorkspace(record, agent) {
    try {
      if (deps.sessionRecordReady && !deps.sessionRecordReady(record)) return false;
      if (deps.isSessionAllowed && !deps.isSessionAllowed(record, agent)) return false;
      return connectionVisibleInWorkspace(scopeBindingForKey(record.key), workspaceIdForAgent(agent));
    } catch {
      return false;
    }
  }

  async function slashCatalog(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { ok: false, status: 400, error: t('无法取得当前会话 MCP 列表（缺少会话 ID）') };
    const agent = deps.resolveSessionAgent?.(sid) ?? null;
    // Never use persisted session membership as a substitute for a live directory.
    let workspaceId = null;
    try { if (agent) workspaceId = workspaceIdForAgent(agent) ?? null; } catch {}
    const allRecords = getRecords();
    const observedNames = readObservedNames() ?? [];
    const cachedToolsByKey = new Map();
    for (const record of allRecords) {
      try {
        const cached = deps.cachedToolsForRecord?.(record);
        if (cached?.entry?.tools) cachedToolsByKey.set(record.key, cached.entry.tools);
      } catch {}
    }
    const activeByPublicName = new Map();
    let syncState = unavailableSyncState();
    if (agent) {
      try {
        const statusDetail = sessionInjection?.status?.(agent);
        syncState = syncStateOf(statusDetail);
        for (const item of statusDetail?.active ?? []) {
          if (item && typeof item.publicName === 'string') activeByPublicName.set(item.publicName, item);
        }
      } catch {
        syncState = unavailableSyncState();
      }
    }
    const payload = buildSlashCatalogPayload({
      sessionId: sid,
      workspaceId,
      records: allRecords,
      isRecordVisible: (record) => {
        try {
          if (typeof deps.sessionRecordReady === 'function' && deps.sessionRecordReady(record) !== true) return false;
          if (typeof deps.isSessionAllowed === 'function' && deps.isSessionAllowed(record, agent) !== true) return false;
          return connectionVisibleInWorkspace(scopeBindingForKey(record.key), workspaceId);
        } catch {
          return false;
        }
      },
      descriptors: deps.getDescriptors?.() ?? [],
      getDomainGroups: deps.getDomainGroups,
      observedNames,
      cachedToolsByKey,
      activeByPublicName,
      scopeBindingForKey,
      workspaceNames: deps.workspaceNames?.() ?? new Map(),
      isToolAllowed,
      connectionStateForKey: (record) => recordConnectionView(record).connectionState ?? 'unknown',
      lifecycleStatusForKey: (record) => {
        const lazy = getLazySpawn();
        return lazy && typeof lazy.getStatusView === 'function' ? lazy.getStatusView(record) : null;
      },
      sessionInjectionIssue: sessionInjectionIssue(),
      sessionStatusUncertain: syncState.partial,
      t,
    });
    const result = finish({ ...payload, ...syncState });
    if (!agent) result.error = sanitizeErrorText(t('当前会话尚未初始化，请先发送一条消息'));
    return result;
  }

  function mutate(agent, request, action) {
    const grant = action === 'grant';
    const publicName = request.publicNames[0];
    let revision = null;
    const committed = value => { revision = value; };
    let result;
    try {
      result = sessionInjection[grant ? 'activate' : 'deactivate'](agent, request, undefined, committed);
    } catch (error) {
      if (revision === null) return { ok: false, committed: false, status: 400, error: errorMessage(error) };
      result = unavailableSyncState();
    }
    const changed = revision !== null || (result?.committed ?? result?.changed ?? (grant && Boolean(result?.activated)));
    if (changed) publish('tools');
    let sync = syncStateOf(result);
    try {
      // Older controllers acknowledge a commit without returning a status
      // snapshot. Do not mistake that acknowledgment for mask synchronization.
      if (changed && !sync.partial && !Array.isArray(result?.active)) {
        sync = syncStateOf(sessionInjection.status(agent));
      }
      if (!sync.statusUnavailable && sessionInjection.maskPending?.(agent, publicName)) {
        sync = syncStateOf({ maskPending: true });
      }
    } catch { sync = unavailableSyncState(); }
    return { ok: !sync.partial, ...sync, changed, committed: changed, mutationRevision: revision ?? result?.mutationRevision ?? null,
      nextRequestEffective: !sync.partial, ...(grant ? { activated: result?.activated ?? (changed ? [publicName] : []) } : {}) };
  }

  async function grantSessionTool({ sessionId, connectionKey, publicName } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const key = typeof connectionKey === 'string' ? connectionKey.trim() : '';
    const tool = typeof publicName === 'string' ? publicName.trim() : '';
    if (!sid) return { ok: false, status: 400, error: sanitizeErrorText(t('无法取得当前会话 MCP 列表（缺少会话 ID）')) };
    if (!key || !tool) return { ok: false, status: 400, error: sanitizeErrorText(t('缺少连接标识或工具标识，无法启用')) };
    const agent = deps.resolveSessionAgent?.(sid) ?? null;
    if (!agent) return { ok: false, status: 409, error: sanitizeErrorText(t('当前会话尚未初始化，请先发送一条消息')) };
    const record = getRecords().find((candidate) => candidate?.key === key);
    if (!record || !visibleInWorkspace(record, agent)) {
      return notFoundError();
    }
    if (record.enabled === false) {
      return { ok: false, status: 400, error: sanitizeErrorText(t('连接 "{name}" 已停用', { name: record.name })) };
    }
    // B/C: only session mode may be granted/revoked here; allowlist and always are rejected before wake.
    const modeError = rejectMode(record);
    if (modeError) return modeError;
    if (isToolAllowed(tool, record) === false) {
      return { ok: false, status: 403, error: sanitizeErrorText(t('工具 "{tool}" 已被治理策略拒绝', { tool })) };
    }
    // Strictly capture session status and revision before ownership check or any wake; fail closed on errors or missing revision.
    let expectedRevisionBeforeWake = null;
    let statusBeforeWake = null;
    try {
      statusBeforeWake = sessionInjection.status(agent);
      if (statusBeforeWake?.revision === undefined || statusBeforeWake?.revision === null) {
        return { ok: false, status: 409, error: sanitizeErrorText(t('无法读取会话状态，暂不能激活工具：{reason}', { reason: 'revision-unavailable' })) };
      }
      expectedRevisionBeforeWake = statusBeforeWake.revision;
    } catch (error) {
      const reason = errorMessage(error) || 'session-status-unavailable';
      return { ok: false, status: 409, error: sanitizeErrorText(t('无法读取会话状态，暂不能激活工具：{reason}', { reason })) };
    }
    // C: ownership (prefix, longest-prefix conflict, active ownership) before wake.
    if (!ownsTool(agent, record, tool, statusBeforeWake)) {
      return { ok: false, status: 400, error: sanitizeErrorText(t('工具 "{tool}" 不属于连接 "{name}"', { tool, name: record.name })) };
    }
    const toolName = toolNameOf(record, tool);
    const observedBefore = readObservedNames();
    const cached = cachedToolNames(record);
    const observedSet = new Set(observedBefore ?? []);
    if (!cached.has(toolName) && !observedSet.has(tool)) {
      return { ok: false, status: 400, error: sanitizeErrorText(t('工具 "{tool}" 不存在于连接 "{name}"', { tool, name: record.name })) };
    }
    // Inspect lifecycle before short-circuiting so a dormant/loader-applied connection is never treated as already live.
    const lazy = getLazySpawn();
    let view = null;
    try { view = lazy?.getStatusView?.(record) ?? null; } catch {}
    let lazyStatus = null;
    try { lazyStatus = typeof lazy?.statusOf === 'function' ? (lazy.statusOf(record.key) ?? null) : null; } catch {}
    const lifecycleState = typeof lazyStatus?.state === 'string' && lazyStatus.state.trim()
      ? lazyStatus.state.trim()
      : (typeof view?.state === 'string' && view.state.trim()
        ? view.state.trim()
        : (typeof view?.lifecycleState === 'string' && view.lifecycleState.trim() ? view.lifecycleState.trim() : 'unknown'));
    const lifecycleGeneration = lazyStatus?.generation !== undefined ? lazyStatus.generation : view?.generation;
    const needsWake = view?.dormant === true || lifecycleState === 'unverified';
    // Already active (and not dormant/loader-applied): return status without waking or mutating.
    if (!needsWake && lifecycleState !== 'loader-applied') {
      try {
        if (sessionInjection?.inspect?.(tool, agent)?.active === true) {
          try {
            const detail = sessionInjection.status(agent);
            const sync = syncStateOf(detail);
            return finish({
              ok: true, sessionId: sid, connectionKey: key, publicName: tool, alreadyActive: true,
              nextRequestEffective: !sync.partial, ...sync,
            });
          } catch {
            return finish({
              ok: true, sessionId: sid, connectionKey: key, publicName: tool, alreadyActive: true,
              nextRequestEffective: false, ...unavailableSyncState(),
            });
          }
        }
      } catch {}
    }

    // Recover late-registered tools stuck in loader-applied state without re-provisioning.
    if (lifecycleState === 'loader-applied') {
      if (observedBefore === null) {
        return { ok: false, status: 409, error: sanitizeErrorText(t('Host 工具名称读取失败，暂不能激活工具')) };
      }
      if (!observedSet.has(tool)) {
        return { ok: false, status: 409, error: sanitizeErrorText(t('连接 "{name}" 的工具 "{tool}" 尚未完成注册', { name: record.name, tool })) };
      }
      if (typeof lazy?.promoteLateRegistration !== 'function') {
        return { ok: false, status: 409, error: sanitizeErrorText(t('连接 "{name}" 无法完成延迟注册提升：{reason}', { name: record.name, reason: 'promote-unavailable' })) };
      }
      let promoted;
      try {
        promoted = lazy.promoteLateRegistration(record, { generation: lifecycleGeneration });
      } catch (error) {
        promoted = { ok: false, error: errorMessage(error) };
      }
      if (!promoted || promoted.ok !== true) {
        const reason = errorMessage(promoted?.error ?? promoted?.message ?? promoted?.reason ?? 'promote-failed');
        return { ok: false, status: 409, error: sanitizeErrorText(t('连接 "{name}" 无法完成延迟注册提升：{reason}', { name: record.name, reason })) };
      }
      publish('connections');
    }

    // Agent identity captured before any async wake; revision was read strictly above.
    const agentRefBeforeWake = agent;

    // C: dormant on-demand connections must be woken before activation checks.
    let woke = false;
    if (needsWake && lifecycleState !== 'loader-applied') {
      if (lifecycleState === 'unverified' && (!observedBefore || observedBefore.some(name => toolBelongsToConnection(record, name)))) {
        return { ok: false, status: 409, error: t('[已卸载·进程状态未知]') };
      }
      if (!lazy || typeof lazy.wake !== 'function') {
        return { ok: false, status: 409, error: sanitizeErrorText(t('唤醒连接 "{name}" 失败：{reason}', { name: record.name, reason: 'wake-unavailable' })) };
      }
      let wakeResult;
      try {
        wakeResult = await lazy.wake(record, { agent, explicit: true, publicNames: [tool], requireTargetVerification: true });
      } catch (error) {
        wakeResult = { ok: false, error: errorMessage(error) };
      }
      if (!wakeResult || wakeResult.ok !== true) {
        const reason = errorMessage(wakeResult?.error ?? wakeResult?.message ?? wakeResult?.verification?.reason ?? wakeResult?.reason ?? 'wake-failed');
        return { ok: false, status: 409, error: sanitizeErrorText(t('唤醒连接 "{name}" 失败：{reason}', { name: record.name, reason })) };
      }
      woke = true;
      publish('connections');
    }

    const activeAgent = woke ? (deps.resolveSessionAgent?.(sid) ?? null) : agent;
    if (!activeAgent) {
      return { ok: false, status: 409, error: sanitizeErrorText(t('当前会话尚未初始化，请先发送一条消息')) };
    }
    if (activeAgent !== agentRefBeforeWake) {
      return { ok: false, status: 409, error: sanitizeErrorText(t('会话状态已变更，请重试')) };
    }
    const latestRecord = woke ? getRecords().find((candidate) => candidate?.key === key) : record;
    if (!latestRecord || !visibleInWorkspace(latestRecord, activeAgent)) {
      return notFoundError();
    }
    if (latestRecord.enabled === false) {
      return { ok: false, status: 409, error: sanitizeErrorText(t('连接 "{name}" 已停用', { name: latestRecord.name })) };
    }
    if (rejectMode(latestRecord)) {
      return { ok: false, status: 409, error: sanitizeErrorText(t('连接配置已变更，请重试')) };
    }
    if (isToolAllowed(tool, latestRecord) === false) {
      return { ok: false, status: 403, error: sanitizeErrorText(t('工具 "{tool}" 已被治理策略拒绝', { tool })) };
    }
    let statusBeforeActivate = null;
    try {
      statusBeforeActivate = sessionInjection.status(activeAgent);
    } catch (error) {
      const reason = errorMessage(error) || 'session-status-unavailable';
      return { ok: false, status: 409, error: sanitizeErrorText(t('无法读取会话状态，暂不能激活工具：{reason}', { reason })) };
    }
    if (!ownsTool(activeAgent, latestRecord, tool, statusBeforeActivate)) {
      return { ok: false, status: 409, error: sanitizeErrorText(t('工具 "{tool}" 不属于连接 "{name}"', { tool, name: latestRecord.name })) };
    }

    // C: re-read Host observed names after wake (or for cached-but-unobserved tools) and fail explicitly.
    const observedAfter = readObservedNames();
    if (observedAfter === null) {
      return { ok: false, status: 409, error: sanitizeErrorText(t('Host 工具名称读取失败，暂不能激活工具')) };
    }
    if (!observedAfter.includes(tool)) {
      return {
        ok: false,
        status: 409,
        error: sanitizeErrorText(woke
          ? t('连接 "{name}" 已唤醒，但 Host 尚未观察到工具 "{tool}"', { name: latestRecord.name, tool })
          : t('Host 尚未观察到工具 "{tool}"', { tool })),
      };
    }
    try {
      const result = mutate(activeAgent, {
        connectionKey: key,
        publicNames: [tool],
        expectedRevision: expectedRevisionBeforeWake,
        ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
        confirmed: true,
      }, 'grant');
      return finish({ sessionId: sid, connectionKey: key, publicName: tool, ...result }, result.committed ? 'grant' : '');
    } catch (error) {
      return { ok: false, status: 400, error: errorMessage(error) };
    }
  }

  async function revokeSessionTool({ sessionId, connectionKey, publicName } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const key = typeof connectionKey === 'string' ? connectionKey.trim() : '';
    const tool = typeof publicName === 'string' ? publicName.trim() : '';
    if (!sid) return { ok: false, status: 400, error: sanitizeErrorText(t('无法取得当前会话 MCP 列表（缺少会话 ID）')) };
    if (!key || !tool) return { ok: false, status: 400, error: sanitizeErrorText(t('缺少连接标识或工具标识，无法移除')) };
    const agent = deps.resolveSessionAgent?.(sid) ?? null;
    if (!agent) return { ok: false, status: 409, error: sanitizeErrorText(t('当前会话尚未初始化，请先发送一条消息')) };
    const record = getRecords().find((candidate) => candidate?.key === key);
    if (!record || !visibleInWorkspace(record, agent)) {
      return notFoundError();
    }
    // B: only session-mode connections can be revoked here; always/allowlist are rejected.
    const modeError = rejectMode(record);
    if (modeError) return modeError;
    // deactivate ignores connectionKey when publicNames is non-empty: verify ownership first and submit one exact tool.
    try {
      const statusDetail = sessionInjection.status(agent);
      if (!ownsTool(agent, record, tool, statusDetail)) {
        return { ok: false, status: 400, error: sanitizeErrorText(t('工具 "{tool}" 不属于连接 "{name}"', { tool, name: record.name })) };
      }
      const expectedRevision = statusDetail?.revision;
      if (!Number.isInteger(expectedRevision)) return { ok: false, status: 409, error: 'revision-unavailable' };
      const result = mutate(agent, {
        connectionKey: key,
        publicNames: [tool],
        expectedRevision,
      }, 'revoke');
      return finish({ sessionId: sid, connectionKey: key, publicName: tool, ...result }, result.committed ? 'revoke' : '');
    } catch (error) {
      return { ok: false, status: 400, error: errorMessage(error) };
    }
  }

  const response = operation => async input => ({ committed: false, partial: false, statusUnavailable: false, maskPending: null, ...await operation(input) });
  return { finish, slashCatalog, grantSessionTool: response(grantSessionTool), revokeSessionTool: response(revokeSessionTool) };
}
