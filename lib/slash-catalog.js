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
import { connectionVisibleInWorkspace, scopeLabel } from './connection-scopes.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';
import { requiresSessionAllowlist } from './session-allowlist.js';
import { buildCategoryGroups } from './slash-mcp.js';
import { sanitizeErrorMessage } from './lazy-spawn.js';

const tZh = createTranslator(DEFAULT_LOCALE);

/** 内置本地领域一键组（无市场分类的 JSON/手动连接也参与 @领域 分组）。 */
export function defaultDomainGroups(t = tZh) {
  return [
    { alias: t('@影视'), label: t('影视创作'), servers: ['tmdb', 'framethrower', 'story-miner', 'h3-art'] },
    { alias: t('@科研'), label: t('学术科研'), servers: ['pubmed', 'rcsb', 'biomcp'] },
    { alias: t('@编程'), label: t('代码与逆向'), servers: ['repomix', 'gitnexus', 're-toolkit', 'ghidra-mcp'] },
    { alias: t('@爬虫'), label: t('网页抓取'), servers: ['scrapling'] },
    { alias: t('@媒体'), label: t('订阅与音视频'), servers: ['yt-dlp', 'asset-browser'] },
    { alias: t('@知识'), label: t('知识检索'), servers: ['qmd', 'wiki-local', 'pageindex-local'] },
  ];
}

export const DEFAULT_DOMAIN_GROUPS = Object.freeze(defaultDomainGroups(tZh));

/** Whether a public tool name (`mcp__<server>__<tool>`) belongs to the record. */
export function toolBelongsToConnection(record, publicName) {
  if (!record || typeof publicName !== 'string') return false;
  const serverName = String(record.serverName ?? '').trim();
  if (!serverName) return false;
  const prefix = `mcp__${serverName}__`;
  return publicName.startsWith(prefix) && publicName.length > prefix.length;
}

/** 最长前缀或同名 serverName 冲突：其他连接拥有相同或更长匹配前缀时，该 publicName 不归当前记录。 */
export function toolPrefixConflicts(record, publicName, records = []) {
  if (!toolBelongsToConnection(record, publicName)) return true;
  const ownServerName = String(record.serverName ?? '').trim();
  const ownLength = ownServerName.length;
  for (const other of Array.isArray(records) ? records : []) {
    if (!other || other.key === record.key) continue;
    const serverName = String(other.serverName ?? '').trim();
    if (!serverName || serverName.length < ownLength) continue;
    if (serverName === ownServerName) return true;
    if (serverName.length > ownLength && toolBelongsToConnection(other, publicName)) return true;
  }
  return false;
}

/**
 * 合并市场分类与内置 `@领域` 分组。records 仅传当前调用者可见连接（可含已停用）。
 * `servers` 只保留可操作为真（含休眠可唤醒的会话连接）的成员；
 * `unavailableMembers` 标注 disabled/missing/unavailable，不泄露不可见连接。
 */
export function mergeDomainGroups(records, descriptors = [], defaults = DEFAULT_DOMAIN_GROUPS, { t: translate, isOperable } = {}) {
  const t = translate ?? tZh;
  const baseDefaults = translate ? defaultDomainGroups(translate) : defaults;
  const list = (Array.isArray(records) ? records : [])
    .filter((record) => record && typeof record.serverName === 'string' && record.serverName.trim());
  const recordByServerName = new Map();
  const conflictServerNames = new Set();
  for (const record of list) {
    const serverName = record.serverName.trim();
    if (recordByServerName.has(serverName)) {
      const existing = recordByServerName.get(serverName);
      if (existing?.key !== record.key) conflictServerNames.add(serverName);
    } else {
      recordByServerName.set(serverName, record);
    }
  }
  const byAlias = new Map();
  const pushGroup = (alias, label, memberNames) => {
    const cleanAlias = String(alias ?? '').trim();
    if (!cleanAlias) return;
    let entry = byAlias.get(cleanAlias.toLowerCase());
    if (!entry) {
      entry = {
        alias: cleanAlias,
        label: String(label ?? '').trim() || cleanAlias.replace(/^@/, ''),
        servers: [],
        unavailableMembers: [],
      };
      byAlias.set(cleanAlias.toLowerCase(), entry);
    }
    const seen = new Set([
      ...entry.servers,
      ...entry.unavailableMembers.map((item) => item.serverName),
    ]);
    for (const rawName of Array.isArray(memberNames) ? memberNames : []) {
      const serverName = typeof rawName === 'string' ? rawName.trim() : '';
      if (!serverName || seen.has(serverName)) continue;
      seen.add(serverName);
      const record = recordByServerName.get(serverName);
      if (!record) {
        entry.unavailableMembers.push({ serverName, reason: 'missing' });
      } else if (conflictServerNames.has(serverName)) {
        entry.unavailableMembers.push({ serverName, reason: 'unavailable' });
      } else if (record.enabled === false) {
        entry.unavailableMembers.push({ serverName, reason: 'disabled' });
      } else if (typeof isOperable === 'function' && !isOperable(record)) {
        entry.unavailableMembers.push({ serverName, reason: 'unavailable' });
      } else {
        entry.servers.push(serverName);
      }
    }
  };
  for (const group of baseDefaults ?? []) {
    pushGroup(group.alias, group.label, group.servers);
  }
  // 旧服务仅在当前项目确有连接时加入，避免把未配置的旧条目当成必选成员。
  for (const group of [
    { alias: t('@影视'), label: t('影视创作'), servers: ['film-studio', 'dramaclaw'] },
    { alias: t('@爬虫'), label: t('网页抓取'), servers: ['crawl4ai'] },
    { alias: t('@媒体'), label: t('订阅与音视频'), servers: ['rsshub'] },
  ]) {
    const visible = group.servers.filter((name) => recordByServerName.has(name));
    if (visible.length) pushGroup(group.alias, group.label, visible);
  }
  for (const group of buildCategoryGroups(list, descriptors)) {
    pushGroup(group.alias, group.label, group.servers);
  }
  return [...byAlias.values()].filter((group) => group.servers.length > 0 || group.unavailableMembers.length > 0);
}

/**
 * 生成严格脱敏的 `/mcp-connector/slash-catalog` 响应体。
 *
 * 关键修复（A）：休眠（`processMode: 'on-demand'`、`getStatusView().dormant === true`）
 * 的 session 连接，只要无治理 deny、无 sessionInjectionIssue、非 sessionStatusUncertain，
 * 其缓存工具仍标为 `status: 'enableable'`，不能因 `!observed` 标成 `unavailable`。
 */
export function buildSlashCatalogPayload({
  sessionId,
  workspaceId = null,
  records = [],
  isRecordVisible = () => true,
  descriptors = [],
  observedNames = [],
  cachedToolsByKey = new Map(),
  activeByPublicName = new Map(),
  scopeBindingForKey = (key) => ({ connectionKey: key, global: true, projects: [] }),
  workspaceNames = new Map(),
  isToolAllowed = () => true,
  connectionStateForKey = () => 'unknown',
  lifecycleStatusForKey = () => null,
  sessionInjectionIssue = '',
  sessionStatusUncertain = false,
  domainGroups,
  t = tZh,
} = {}) {
  const rawRecords = (Array.isArray(records) ? records : []).filter((record) => (
    record
    && typeof record.key === 'string' && record.key.trim()
    && typeof record.serverName === 'string' && record.serverName.trim()
  ));
  const keysByServerName = new Map();
  for (const record of rawRecords) {
    const serverName = record.serverName.trim();
    let keys = keysByServerName.get(serverName);
    if (!keys) {
      keys = new Set();
      keysByServerName.set(serverName, keys);
    }
    keys.add(record.key);
  }
  const isServerNameConflicted = (record) => (keysByServerName.get(record.serverName.trim())?.size ?? 0) > 1;
  const allRecords = rawRecords.filter((record) => (
    typeof isRecordVisible !== 'function' || isRecordVisible(record) !== false
  ));
  const visibleRecords = allRecords.filter((record) => record.enabled !== false);
  const disabledRecords = allRecords.filter((record) => record.enabled === false);
  const observedList = (Array.isArray(observedNames) ? observedNames : [])
    .filter((name) => typeof name === 'string' && name);
  const injectionIssue = typeof sessionInjectionIssue === 'string' ? sessionInjectionIssue.trim() : '';
  const stateOf = (record) => {
    try {
      const raw = connectionStateForKey(record);
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
    } catch {}
    return 'unknown';
  };
  const lifecycleOf = (record) => {
    let view = null;
    try { view = typeof lifecycleStatusForKey === 'function' ? lifecycleStatusForKey(record) : null; } catch {}
    if (!view || typeof view !== 'object') view = null;
    return {
      processMode: typeof view?.processMode === 'string' && view.processMode.trim() ? view.processMode.trim() : 'persistent',
      lifecycleState: typeof view?.lifecycleState === 'string' && view.lifecycleState.trim()
        ? view.lifecycleState.trim()
        : typeof view?.state === 'string' && view.state.trim() ? view.state.trim() : 'unknown',
      dormant: view?.dormant === true,
    };
  };
  const analyses = new Map();
  const operableRecords = new Set();

  for (const record of visibleRecords) {
    let mode;
    try {
      mode = normalizeInjectionMode(record.injectionMode, { t });
    } catch {
      continue;
    }
    const serverName = record.serverName.trim();
    const binding = scopeBindingForKey(record.key) ?? { connectionKey: record.key, global: true, projects: [] };
    const cachedTools = Array.isArray(cachedToolsByKey.get?.(record.key)) ? cachedToolsByKey.get(record.key) : [];
    const lifecycle = lifecycleOf(record);
    const serverConflict = isServerNameConflicted(record);
    const descByToolName = new Map();
    const knownToolNames = new Set();

    for (const cached of cachedTools) {
      const toolName = String(cached?.name ?? '').trim();
      if (!toolName) continue;
      knownToolNames.add(toolName);
      if (typeof cached?.description === 'string' && cached.description) {
        descByToolName.set(toolName, cached.description);
      }
    }

    const prefix = `mcp__${serverName}__`;
    const observedToolNames = new Set();
    for (const publicName of observedList) {
      if (typeof publicName !== 'string' || !publicName.startsWith(prefix)) continue;
      if (serverConflict || toolPrefixConflicts(record, publicName, rawRecords)) continue;
      const toolName = publicName.slice(prefix.length);
      if (toolName) {
        knownToolNames.add(toolName);
        observedToolNames.add(toolName);
      }
    }

    const serverIssue = mode === 'session' ? injectionIssue : '';
    // A: dormant on-demand session connections stay enableable (wakeable), not unavailable.
    const dormantEligible = lifecycle.dormant === true
      && record.injectionMode === 'session'
      && mode === 'session'
      && !requiresSessionAllowlist(record)
      && !serverIssue
      && !sessionStatusUncertain;
    const tools = [...knownToolNames]
      .sort()
      .map((toolName) => {
        const publicName = `${prefix}${toolName}`;
        if (!isToolAllowed(publicName, record)) return null;
        const observed = observedToolNames.has(toolName);
        const prefixConflict = serverConflict || toolPrefixConflicts(record, publicName, rawRecords);
        const activeEntry = activeByPublicName.get?.(publicName);
        let status;
        if (prefixConflict) {
          status = 'unavailable';
        } else if (mode === 'always' || mode === 'session-allowlist') {
          status = observed ? 'available' : 'unavailable';
        } else if (dormantEligible) {
          status = 'enableable';
        } else if (!observed || serverIssue || sessionStatusUncertain) {
          status = 'unavailable';
        } else if (activeEntry) {
          status = activeEntry.expiresAt == null ? 'session_active' : 'session_ttl';
        } else {
          status = 'enableable';
        }
        return {
          publicName,
          toolName,
          description: descByToolName.get(toolName) ?? '',
          status,
        };
      })
      .filter(Boolean);

    const operable = tools.some((tool) => (
      tool.status === 'available'
      || tool.status === 'session_active'
      || tool.status === 'session_ttl'
      || tool.status === 'enableable'
    ));
    if (operable) operableRecords.add(record);
    analyses.set(record, { serverName, mode, binding, serverIssue, tools, lifecycle });
  }

  let groups;
  if (Array.isArray(domainGroups)) {
    groups = domainGroups
      .filter((group) => group && typeof group.alias === 'string')
      .map((group) => ({
        ...group,
        servers: Array.isArray(group.servers) ? [...group.servers] : [],
        unavailableMembers: Array.isArray(group.unavailableMembers)
          ? group.unavailableMembers
            .filter((member) => member && typeof member.serverName === 'string' && member.serverName)
            .map((member) => ({
              serverName: member.serverName,
              reason: member.reason === 'disabled' || member.reason === 'missing' ? member.reason : 'unavailable',
            }))
          : [],
      }));
  } else {
    groups = mergeDomainGroups(allRecords, descriptors, DEFAULT_DOMAIN_GROUPS, {
      t,
      isOperable: (record) => operableRecords.has(record),
    });
  }

  const servers = visibleRecords.filter((record) => analyses.has(record)).map((record) => {
    const analysis = analyses.get(record);
    const { serverName, mode, binding, serverIssue, tools, lifecycle } = analysis;
    const activeToolCount = mode === 'session' && sessionStatusUncertain ? null : tools.filter((tool) => (
      tool.status === 'available' || tool.status === 'session_active' || tool.status === 'session_ttl'
    )).length;
    const serverGroups = groups.filter((group) => group.servers.includes(serverName)).map((group) => group.alias);

    return {
      connectionKey: record.key,
      serverName,
      name: record.name ?? serverName,
      enabled: record.enabled !== false,
      injectionMode: mode,
      processMode: lifecycle.processMode,
      lifecycleState: lifecycle.lifecycleState,
      dormant: lifecycle.dormant,
      connectionState: stateOf(record),
      sessionInjectionIssue: serverIssue,
      scope: {
        global: binding.global === true,
        projects: Array.isArray(binding.projects) ? [...binding.projects] : [],
        label: scopeLabel(binding, workspaceNames, { t }),
      },
      domainGroups: serverGroups,
      activeToolCount,
      totalToolCount: tools.length,
      tools,
    };
  });

  const disabledServers = [];
  const seenDisabled = new Set();
  for (const record of disabledRecords) {
    const serverName = record.serverName.trim();
    if (seenDisabled.has(serverName)) continue;
    seenDisabled.add(serverName);
    disabledServers.push({ serverName, name: record.name ?? serverName });
  }

  return {
    ok: true,
    sessionId,
    workspaceId: workspaceId ?? null,
    supportsToolAlways: false,
    groups,
    servers,
    disabledServers,
  };
}

function syncStateOf(source) {
  if (!source || typeof source !== 'object') {
    return { partial: false, restrictionPending: false, statusUnavailable: false, maskSynchronized: null };
  }
  const partial = Boolean(source.partial || source.restrictionPending || source.statusUnavailable);
  return {
    partial,
    restrictionPending: source.restrictionPending ?? (source.statusUnavailable ? null : false),
    statusUnavailable: Boolean(source.statusUnavailable),
    maskSynchronized: source.maskSynchronized ?? null,
  };
}

function unavailableSyncState() {
  return { partial: true, restrictionPending: null, statusUnavailable: true, maskSynchronized: null };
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
      return connectionVisibleInWorkspace(scopeBindingForKey(record.key), workspaceIdForAgent(agent));
    } catch {
      return false;
    }
  }

  async function slashCatalog(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { ok: false, status: 400, error: t('无法取得当前会话 MCP 列表（缺少会话 ID）') };
    const agent = deps.resolveSessionAgent?.(sid) ?? null;
    const workspaceId = deps.resolveSessionWorkspaceId?.(sid, agent) ?? (agent ? workspaceIdForAgent(agent) : null);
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
    const isDormant = view?.dormant === true;
    // Already active (and not dormant/loader-applied): return status without waking or mutating.
    if (!isDormant && lifecycleState !== 'loader-applied') {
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
    if (isDormant) {
      if (!lazy || typeof lazy.wake !== 'function') {
        return { ok: false, status: 409, error: sanitizeErrorText(t('唤醒连接 "{name}" 失败：{reason}', { name: record.name, reason: 'wake-unavailable' })) };
      }
      let wakeResult;
      try {
        wakeResult = await lazy.wake(record, { agent });
      } catch (error) {
        wakeResult = { ok: false, error: errorMessage(error) };
      }
      if (!wakeResult || wakeResult.ok !== true) {
        const reason = errorMessage(wakeResult?.error ?? wakeResult?.message ?? wakeResult?.reason ?? 'wake-failed');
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
      const result = sessionInjection.activate(activeAgent, {
        connectionKey: key,
        publicNames: [tool],
        expectedRevision: expectedRevisionBeforeWake,
        ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
        confirmed: true,
      });
      publish('tools');
      const sync = syncStateOf(result);
      return finish({
        ok: true,
        sessionId: sid,
        connectionKey: key,
        publicName: tool,
        nextRequestEffective: !sync.partial,
        ...sync,
        ...(result?.activated !== undefined ? { activated: result.activated } : {}),
        ...(result?.mutationRevision != null ? { mutationRevision: result.mutationRevision } : {}),
      }, 'grant');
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
      const expectedRevision = statusDetail?.revision ?? 0;
      const result = sessionInjection.deactivate(agent, {
        connectionKey: key,
        publicNames: [tool],
        expectedRevision,
      });
      if (result?.changed) publish('tools');
      const sync = syncStateOf(result);
      return finish({
        ok: true,
        sessionId: sid,
        connectionKey: key,
        publicName: tool,
        changed: Boolean(result?.changed),
        nextRequestEffective: !sync.partial,
        ...sync,
        ...(result?.mutationRevision != null ? { mutationRevision: result.mutationRevision } : {}),
      }, result?.changed ? 'revoke' : '');
    } catch (error) {
      return { ok: false, status: 400, error: errorMessage(error) };
    }
  }

  return { finish, slashCatalog, grantSessionTool, revokeSessionTool };
}
