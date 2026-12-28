/** The command and picker must derive their group membership from this same snapshot. */
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { scopeLabel } from './connection-scopes.js';
import { normalizeInjectionMode } from './session-injection.js';
import { requiresSessionAllowlist } from './session-allowlist.js';
import { toolPrefixConflicts, conflictingServerNames } from './tool-ownership.js';
const tZh = createTranslator(DEFAULT_LOCALE);

/** 需要引号才能作为一个 token 回填的字符：空白、逗号、引号、反斜杠。 */
const NEEDS_QUOTING = /[\s,，："'\\]/;

/**
 * 把选择器渲染成可以原样回填进 /mcp 的形式。
 * 只在该值含有分隔符或引号时才加双引号，输出保持可读。
 */
export function formatSelector(value) {
  const text = String(value ?? '').trim();
  if (!text) return '""';
  if (!NEEDS_QUOTING.test(text)) return text;
  return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

export function buildCategoryGroups(records, descriptors = [], includeDisabled = false) {
  const byConnectorId = new Map(
    (Array.isArray(descriptors) ? descriptors : [])
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => [item.id, item]),
  );
  const byAlias = new Map();
  for (const record of records) {
    if (!record || (!includeDisabled && record.enabled === false)) continue;
    const descriptor = byConnectorId.get(record.connectorId);
    const category = String(descriptor?.category ?? '').trim();
    if (!category) continue;
    const alias = category.startsWith('@') ? category : '@' + category;
    const key = alias.toLowerCase();
    if (!byAlias.has(key)) byAlias.set(key, { alias, label: category, servers: [] });
    const entry = byAlias.get(key);
    if (!entry.servers.includes(record.serverName)) entry.servers.push(record.serverName);
  }
  return [...byAlias.values()];
}

/** 内置本地领域一键组（无市场分类的 JSON/手动连接也参与 @领域 分组）。 */
export function defaultDomainGroups(t = tZh) {
  return [
    { id: 'film', alias: t('@影视'), label: t('影视创作'), servers: ['tmdb', 'framethrower', 'story-miner', 'h3-art'] },
    { id: 'research', alias: t('@科研'), label: t('学术科研'), servers: ['pubmed', 'rcsb', 'biomcp'] },
    { id: 'coding', alias: t('@编程'), label: t('代码与逆向'), servers: ['repomix', 'gitnexus', 're-toolkit', 'ghidra-mcp'] },
    { id: 'crawler', alias: t('@爬虫'), label: t('网页抓取'), servers: ['scrapling'] },
    { id: 'media', alias: t('@媒体'), label: t('订阅与音视频'), servers: ['yt-dlp', 'asset-browser'] },
    { id: 'knowledge', alias: t('@知识'), label: t('知识检索'), servers: ['qmd', 'wiki-local', 'pageindex-local'] },
    { id: 'social', alias: t('@社媒'), label: t('热点与短视频'), servers: ['trendradar', 'bilibili-mcp', 'youtube-intelligence', 'everything-down'] },
  ];
}

export const DEFAULT_DOMAIN_GROUPS = Object.freeze(defaultDomainGroups(tZh));
const legacyMembers = { film: ['film-studio', 'dramaclaw'], crawler: ['crawl4ai'], media: ['rsshub'] };
const legacyAliases = { coding: ['@dev'], crawler: ['@crawl'] };
export function aliasesForGroup(group) {
  const domain = DEFAULT_DOMAIN_GROUPS.find(item => item.id === group.id);
  return domain ? [domain.alias, '@' + domain.id, ...(legacyAliases[domain.id] ?? [])] : [group.alias];
}
const domainByAlias = new Map(DEFAULT_DOMAIN_GROUPS.flatMap(group => aliasesForGroup(group).map(alias => [alias, group])));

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
  const recordByServerName = new Map(list.map(record => [record.serverName.trim(), record]));
  const conflictServerNames = conflictingServerNames(list);
  const byAlias = new Map();
  const pushGroup = (alias, label, memberNames) => {
    const rawAlias = String(alias ?? '').trim();
    const domain = domainByAlias.get(rawAlias.toLowerCase());
    const cleanAlias = domain ? t(domain.alias) : rawAlias;
    if (!cleanAlias) return;
    let entry = byAlias.get(cleanAlias.toLowerCase());
    if (!entry) {
      entry = {
        id: domain?.id ?? 'market:' + cleanAlias.slice(1).toLowerCase(),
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
    const legacy = (legacyMembers[group.id] ?? []).filter(name => recordByServerName.has(name));
    if (legacy.length) pushGroup(group.alias, group.label, legacy);
  }
  for (const group of buildCategoryGroups(list, descriptors, true)) {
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
  getDomainGroups = (rows, options) => mergeDomainGroups(rows, descriptors, undefined, options),
  t = tZh,
} = {}) {
  const rawRecords = (Array.isArray(records) ? records : []).filter((record) => (
    record
    && typeof record.key === 'string' && record.key.trim()
    && typeof record.serverName === 'string' && record.serverName.trim()
  ));
  const conflicts = conflictingServerNames(rawRecords);
  const allRecords = rawRecords.filter((record) => (
    isRecordVisible(record) === true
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
      dormant: view?.dormant === true && view.state !== 'unverified' && view.lifecycleState !== 'unverified',
      activeSessions: view?.activeSessions,
      inFlightUnknown: view?.inFlightUnknown === true,
      inFlightCalls: view?.inFlightCalls,
      bindingConfidence: view?.bindingConfidence,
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
    const scope = scopeBindingForKey(record.key);
    const binding = { connectionKey: record.key, global: scope?.global === true,
      projects: (scope?.projects ?? []).filter(id => id === workspaceId) };
    const cachedTools = Array.isArray(cachedToolsByKey.get?.(record.key)) ? cachedToolsByKey.get(record.key) : [];
    const lifecycle = lifecycleOf(record);
    const serverConflict = conflicts.has(serverName);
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
    const retryUnverified = lifecycle.lifecycleState === 'unverified' && observedToolNames.size === 0;
    const dormantEligible = (lifecycle.dormant === true || retryUnverified)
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
        if (prefixConflict || (activeEntry?.connectionKey && activeEntry.connectionKey !== record.key)
            || (lifecycle.lifecycleState === 'unverified' && !retryUnverified)
            || ['waking', 'stopping', 'failed', 'blocked', 'unconfirmed'].includes(lifecycle.lifecycleState)) {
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
          canGrant: status === 'enableable',
          canRevoke: status === 'session_active' || status === 'session_ttl',
        };
      })
      .filter(Boolean);

    const canGrant = tools.some(tool => tool.canGrant) || (dormantEligible && !serverConflict && knownToolNames.size === 0);
    const canRevoke = tools.some(tool => tool.canRevoke);
    const canStop = !serverConflict && mode === 'session' && lifecycle.processMode === 'on-demand'
      && ['mounted', 'running', 'ready', 'registered'].includes(lifecycle.lifecycleState)
      && !canRevoke && !sessionStatusUncertain && !lifecycle.inFlightUnknown
      && lifecycle.activeSessions !== null && !lifecycle.activeSessions && !lifecycle.inFlightCalls;
    const operable = canGrant || canRevoke || canStop || tools.some(tool => tool.status === 'available');
    if (operable) operableRecords.add(record);
    analyses.set(record, { serverName, mode, binding, serverIssue, tools, lifecycle, canGrant, canRevoke, canStop });
  }

  const byName = new Map([...operableRecords].map(record => [record.serverName.trim(), analyses.get(record)]));
  const groups = getDomainGroups(allRecords, { t, isOperable: record => operableRecords.has(record) }).map(group => {
    const members = group.servers.filter(name => byName.has(name));
    return {
      ...group, selector: formatSelector(group.alias), servers: members, operableCount: members.length,
      canActivate: members.some(name => byName.get(name).canGrant),
      canDrop: members.some(name => byName.get(name).canRevoke),
      canStop: members.some(name => byName.get(name).canStop),
      emptyReason: members.length ? null : t('本工作区暂无可操作成员，请检查连接作用域、启用状态或授权'),
    };
  });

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
      selector: formatSelector('server:' + serverName),
      canGrant: analysis.canGrant,
      canRevoke: analysis.canRevoke,
      canStop: analysis.canStop,
      canToggleMode: !requiresSessionAllowlist(record) && !conflicts.has(serverName) && !sessionStatusUncertain
        && (mode === 'session' || !injectionIssue)
        && !['unverified', 'stopping', 'waking', 'loader-applied'].includes(lifecycle.lifecycleState),
      bindingConfidence: lifecycle.bindingConfidence,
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
