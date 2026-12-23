/**
 * MCP连接器插件（DeepSeek Harness / Cordis）
 *
 * 能力：
 *   - 连接器目录（内置 + 远程 registry + config 注入 + 本地上下架覆盖）
 *   - 三通道连接：通用 OAuth(PKCE) / 自定义配置 / 粘贴 JSON / URL 安装
 *   - 连接记录与 OAuth grant 持久化，重启恢复与跨 Host Token 轮换
 *   - 实时状态 SSE、最后成功工具缓存与渐进式工具搜索/详情
 *   - 通过 ctx.loader 动态配置 @deepseek-ai/dsh-mcp-client 条目
 *   - 对话工具：mcp_connector_catalog / connect / configure / import_json /
 *     export_config / snapshots / install_from_url / status / rename / set_enabled /
 *     disconnect / refresh_catalog / publish / tools_list / tool_search / tool_detail
 */
import { ConnectionStatistics, observeConnectionSuccess } from './connection-statistics.js';
import { createToolInputGuard } from './tool-input-guard.js';
import { readHostRegisteredTools, readHostToolNames, supportsHostRegistrationView } from './host-tool-names.js';
import { prepareCustomConnections, customOAuthDescriptor } from './custom-oauth.js';
import { createHmac, randomUUID } from 'node:crypto';
import z from '@deepseek-ai/schemastery';
import {
  DEFAULT_ACCOUNT,
  DEFAULT_CATALOG_URL,
  DEFAULT_CATALOG_FALLBACK_URLS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_REFRESH_SKEW_MS,
  DEFAULT_REFRESH_RETRY_BASE_MS,
  DEFAULT_REFRESH_RETRY_MAX_MS,
  DEFAULT_CATALOG_TTL_MS,
} from './constants.js';
import { defineConnectorDomain, ConnectionStore, GrantStore, CatalogStore, SnapshotStore, GovernanceStore, ConnectionScopeStore, ToolCatalogStore } from './stores.js';
import { normalizeConnectorDescriptor, normalizeConnectionRecord } from './schema.js';
import { bundledTemplateReferences, installedScenarioFields, loadBundledCatalog, fetchRemoteCatalogWithFallback, visibleDynamicDescriptors, mergeCatalog, listCatalog, auditDescriptor, auditRawDescriptor, readLimitedJson } from './catalog.js';
import { describeOAuthAuthorizationError, oauthAuthorize } from './connectors/oauth-connector.js';
import { buildManualRecord } from './connectors/manual-connector.js';
import { normalizeJsonImport } from './connectors/json-connector.js';
import { jsonImportTarget, previewJsonEntries } from './connectors/json-import-preview.js';
import { probeImportedStdio } from './stdio-import-probe.js';
import {
  connectionConfigurationEditable,
  editableConnectionConfiguration,
  normalizeConnectionReconfiguration,
} from './connection-editor.js';
import { supportsLocalOverrides, editableLocalOverrides, normalizeLocalOverrides } from './local-overrides.js';
import { discoverServerMetadata, refreshAccessToken, revokeRefreshToken, extractTokenResources, grantGuard, OAuthNetworkError } from './oauth.js';
import {
  provision as provisionHost, disable as disableHost, remove as removeHost, entryIdFor,
  bindClientLifetime, resolveEntry, disposeDetachedEntry,
} from './mcp-provision.js';
import { detectLegacyConflicts, legacyClientOwnsEntry, legacyServerNames, pendingRestartConflict } from './legacy-plugin-conflict.js';
import { classifyConnectionError, validateConnectionRecord, validateConnectionRecords } from './mcp-validation.js';
import { listMcpTools, McpHttpError } from './mcp-http.js';
import { registerTools } from './tools.js';
import { injectWebRoutes } from './web.js';
import { createVersionStatusService, readHostProfileInfo } from './version-status.js';
import { assertPublicInstallUrl, HOST_SERVER_NAME_PATTERN, normalizeConnectionDisplayName, serverNameMessage, shortHash } from './util.js';
import { readLegacyGrantCandidates, planLegacyMigration, toConnectorGrant, toConnectionRecords } from './migration.js';
import { classifyRefreshFailure, refreshRetryDelay } from './grant-lifecycle.js';
import { buildHealthSummary, diagnosticForRecord } from './diagnostics.js';
import { DEFAULT_LOCALE, createTranslator, resolveLocale } from './i18n/index.js';
import { EN_DICTIONARY } from './i18n/locales/en.js';
import {
  SNAPSHOT_LIMIT,
  snapshotPublicSummary,
  mergeConnectionUpdate,
  sessionReselectionNotice,
  stringifyRedactedExport,
} from './connection-backup.js';
import {
  GovernancePolicyService,
  createHostGovernanceController,
  inspectGovernanceRules,
  normalizeGovernanceMutation,
  publicToolName,
  resolveGovernancePolicy,
} from './governance.js';
import {
  ConnectionScopeService,
  bindingForConnection,
  connectionVisibleInWorkspace,
  createHostScopeController,
  normalizeScopeTarget,
  scopeLabel,
  scopeTargets,
} from './connection-scopes.js';
import { installConnectorSettings } from './settings.js';
import { nextDiscovery, discoveryDue } from './discovery-policy.js';
import {
  connectionToolCacheSignature,
  browseToolCatalog,
  createToolCatalogRecord,
  findToolDetails,
  searchToolCatalog,
  toolCatalogCacheView,
} from './tool-catalog-cache.js';
import { observeStatusEvents, StatusEventHub } from './status-events.js';
import { protectSessionStorage } from './session-storage.js';
import { validSessionIds, isSessionAllowed, requiresSessionAllowlist } from './session-allowlist.js';
import { createSessionToolInjectionController, normalizeInjectionMode } from './session-injection.js';
import { createLiveWorkspaceTracker } from './live-workspace.js';
import { createSmartModeProduction } from './smart-mode-production.js';

export const name = 'mcp-connector';

export const inject = ['tools', 'storageDomain', 'loader', 'workspaceRegistry'];

function countConnectorTools(servers) {
  const names = new Set();
  let totalToolEntries = 0;
  for (const server of servers) {
    totalToolEntries += server.tools.length;
    for (const tool of server.tools) {
      if (typeof tool?.name === 'string' && tool.name.trim()) names.add(tool.name);
    }
  }
  // totalTools is the historical per-server sum used by existing API clients.
  return { uniqueToolCount: names.size, totalToolEntries, totalTools: totalToolEntries };
}

/**
 * 读取用户在 DSH 里选择的界面语言。
 *
 * 语言偏好由 `@deepseek-ai/dsh-client-locale` 持有，它把用户的显式选择写进该插件
 * 的 `preference` 配置；浏览器端 locale 服务读的也是同一个值。`locale` 是**仅浏览器
 * 端**的服务，Host 上下文没有它，所以这里从 loader 的条目配置读取，而不是注入服务。
 *
 * 读不到（插件未安装、未设置偏好——未设置表示「跟随浏览器」，此时没有可用的单值）
 * 时返回 `undefined`，插件回退中文。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文
 * @returns {string|undefined} 形如 `en` / `zh` 的语言偏好
 */
function readHostLocalePreference(ctx) {
  const LOCALE_PLUGIN = '@deepseek-ai/dsh-client-locale';
  try {
    if (typeof ctx.loader?.entries !== 'function') return undefined;
    for (const entry of ctx.loader.entries()) {
      const entryName = entry?.options?.name ?? entry?.name;
      if (entryName !== LOCALE_PLUGIN) continue;
      // 未显式设置偏好时，客户端按浏览器语言列表决定，Host 侧没有单值可用。
      const preference = entry?.options?.config?.preference;
      return typeof preference === 'string' && preference !== '' ? preference : undefined;
    }
  } catch {
    // loader 不可用或条目形状变化：退回自动检测，绝不让插件装载失败。
  }
  return undefined;
}

// Config forms expose volatile fields. Older schemastery versions parse the
// same fields as ordinary values for the settingsScope generation.
function formField(schema) {
  return typeof schema.volatile === 'function' ? schema.volatile() : schema;
}

export const Config = z.object({
  /** 远程目录 URL（默认公共 registry；显式空字符串 = 仅内置目录） */
  catalogUrl: z.string().default(DEFAULT_CATALOG_URL),
  /** 远程目录缓存 TTL（ms） */
  catalogTtlMs: z.number().default(DEFAULT_CATALOG_TTL_MS),
  /** 额外注入的连接器描述（ops/测试用，优先级高于远程 registry） */
  connectors: z.array(z.any()).default([]),
  /** 是否把连接与凭证持久化（false = 仅内存） */
  persistSecrets: z.boolean().default(true),
  /** 受管 mcp-client 条目 id 前缀 */
  entryPrefix: z.string().default('mcp'),
  /** 等待 OAuth 回调超时（ms） */
  callbackTimeoutMs: z.number().default(300_000),
  /** 网络请求超时（ms） */
  requestTimeoutMs: z.number().default(DEFAULT_REQUEST_TIMEOUT_MS),
  /** 首次启动并完成 MCP initialize + tools/list 的超时（ms） */
  startupTimeoutMs: z.number().default(DEFAULT_STARTUP_TIMEOUT_MS),
  /** 提前刷新阈值（ms） */
  refreshSkewMs: z.number().default(DEFAULT_REFRESH_SKEW_MS),
  /** 刷新暂时失败后的首次重试间隔（ms） */
  refreshRetryBaseMs: z.number().default(DEFAULT_REFRESH_RETRY_BASE_MS),
  /** 刷新暂时失败后的最大重试间隔（ms） */
  refreshRetryMaxMs: z.number().default(DEFAULT_REFRESH_RETRY_MAX_MS),
  /** 是否自动打开浏览器（false = 仅打印授权 URL） */
  openBrowser: z.boolean().default(true),
  /** 授权账号标识（预留多账号） */
  account: z.string().default(DEFAULT_ACCOUNT),
  /** 是否在 DSH 主侧边栏显示 MCP连接器快捷入口（旧字段，保留兼容） */
  showSidebarEntry: formField(z.boolean().default(true)),
  /**
   * 入口展示位置：`both` / `sidebar` / `settings`。
   *
   * **不给默认值**：省略表示「沿用旧 showSidebarEntry 表达的可见性」，
   * 由 installConnectorSettings() 翻译成等价档位。若在这里写 default，
   * 该值会提前注入 settings base，把用户的旧布尔覆盖盖掉。
   * 传入非法值会被 schema 拒绝，与 README 的承诺一致。
   */
  entryLocation: formField(z.union(['both', 'sidebar', 'settings'].map((value) => z.const(value)))),
  /** 精简对话管理工具为发现入口 + 会话入口；旧配置默认保留全量工具。修改后重载插件。 */
  compactManagementTools: z.boolean().default(false),
  /**
   * 界面与对话工具文案语言。
   *
   * - `'auto'`（默认）：跟随用户在 DSH「设置 → Language」里的选择
   *   （即 `@deepseek-ai/dsh-client-locale` 的 `preference`），读不到时回退中文；
   * - `'zh-CN'` / `'en'`：强制指定，忽略用户设置。
   *
   * 默认必须是 `auto` 而不是写死中文：界面语言属于用户偏好，由用户选择决定，
   * 插件不该覆盖它。中文用户什么都不做也仍是中文（中文是 DSH 的默认语言），
   * 所以「中文界面零变化」依然成立，英文用户在 DSH 里选了英文就能得到英文。
   */
  locale: z.string().default('auto'),
  /**
   * 图形化市场面板（/mcp-connector/ui/）的 CSP `frame-ancestors` 白名单。
   *
   * 默认 `['self']`：只有同源页面能内嵌面板，保持既有行为不变。
   * 桌面壳（Tauri/Electron）内嵌面板时，祖先源与面板自身不同源，浏览器会以
   * `violates ... "frame-ancestors 'self'"` 拦截并导致面板白屏；此时需显式追加
   * 外壳源，例如 `frameAncestors: ['self', 'http://tauri.localhost', 'tauri://localhost']`。
   * 注意这是有意的安全取舍：加入白名单的源都能内嵌本面板，请只填你自己信任的源。
   * 非法值（含 `;`/空格等注入尝试、非 host-source 关键字）会被丢弃，全部非法则回退 `['self']`。
   */
  frameAncestors: z.array(z.string()).default(['self']),
});

export async function apply(ctx, config) {
  installConnectorSettings(ctx, config);
  const logger = ctx.logger('mcp-connector');
  // 文案语言：未配置时跟随用户自己的 DSH 界面语言，而不是写死中文。
  // 详见 `docs/I18N.md`。
  //
  // 语言偏好的**真值**在 Host 一侧：`@deepseek-ai/dsh-client-locale` 把用户的
  // 选择存在 profile 补丁的 `preference` 字段（浏览器端 locale 服务读的也是它）。
  // `locale` 本身是**仅浏览器端**的服务，Host 侧根本没有（98 个 Host 服务里没有
  // `locale`），所以不能用 `ctx.inject(['locale'])` 去等它——那样永远等不到，
  // 会静默退回中文。也不能直接 `ctx.locale?.x`：Cordis 的上下文代理在访问未注入
  // 的属性时会抛 `cannot get property "locale" without inject`，可选链拦不住，
  // 插件会装载失败。
  //
  // 因此这里从 loader 读取该插件的 `preference` 配置；读不到时回退中文。
  const hostLocale = readHostLocalePreference(ctx);
  // Only an explicit DSH language preference may change the default UI.
  // An English shell environment alone must not switch existing Chinese users.
  const locale = resolveLocale(config.locale, { hostLocale, env: {} });
  const t = createTranslator(locale, { en: EN_DICTIONARY });
  const versionStatusService = createVersionStatusService({
    timeoutMs: config.requestTimeoutMs,
    logger,
  });

  // A root MCP client can survive a connector reload. Install the execution
  // guard and Agent restrictions before even opening storage. Until policies
  // are known, an empty in-memory map is not evidence of an empty table.
  let policiesReady = false;
  const statusEvents = new StatusEventHub();
  // Loader registration can precede persistence. Deny the affected names until
  // the whole batch commits or rolls back, including newly imported servers.
  let connectionReadFailed = false;
  const unreadableKeys = new Set();
  const unreadableConnection = key => connectionReadFailed || unreadableKeys.has(key);
  const unreadableConnectionMessage = () => t('连接记录不可读，无法安全保存。请修复存储并重启。');
  const storedKeys = new Set();
  const pendingRestrictions = new Set();
  const hostSessionInjection = createSessionToolInjectionController(ctx, {
    onVisibilityChange: () => statusEvents.publish('connections'),
    getRecords: () => {
      if (!policiesReady || connectionReadFailed) throw new Error('Connection table unavailable');
      const stale = domain.blocked();
      if (!stale) throw new Error('Connection policies unavailable');
      if (!pendingRestrictions.size && !stale.length) return state.connections.values();
      const blocked = [...stale, ...pendingRestrictions];
      // A replacement may have changed the server name as well as its policy.
      for (const { key, serverName } of stale) {
        const local = state.connections.get(key);
        if (local && local.serverName !== serverName) {
          blocked.push({ key, serverName: local.serverName, injectionMode: 'session-allowlist' });
        }
      }
      return [...blocked, ...state.connections.values()];
    },
    workspaceIdForAgent,
    isRecordVisible: (record, agent) => connectionVisibleInWorkspace(
      connectionScopes.binding(record.key),
      workspaceIdForAgent(agent),
    ),
    isToolAllowed: (publicName) => hostGovernance.inspect(publicName)?.policy.effect !== 'deny',
    logger,
    t,
  });
  ctx.effect(() => () => hostSessionInjection.dispose());
  try {
    ctx.inject?.(['agents'], agentCtx => {
      agentCtx.effect(() => hostSessionInjection.mountAgents(agentCtx), 'mcp-connector.session-injection()');
    });
  } catch (error) {
    logger.warn(`MCP session visibility unavailable: ${error.message}`);
  }

  const clientLifetime = bindClientLifetime(ctx, logger);
  const domain = protectSessionStorage(await ctx.storageDomain.open(defineConnectorDomain()), t, logger,
    () => state.connections.values());
  ctx.effect(() => () => {
    return domain.close().catch((error) => logger.warn(`domain close: ${error.message}`));
  });

  const connectionStore = new ConnectionStore(domain);
  const statisticTable = config.persistSecrets ? domain.tables.get('connection_statistics') : new Map();
  const connectionStatistics = new ConnectionStatistics(config.persistSecrets ? statisticTable : {
    entries: () => statisticTable.entries(), put: async (key, value) => statisticTable.set(key, value),
  });
  const statisticsError = () => logger.warn('Local connection statistics unavailable; connection behavior is unchanged');
  try { await connectionStatistics.load(); }
  catch { connectionStatistics.available = false; statisticsError(); }
  const grantStore = new GrantStore(domain, {
    // 只有真实持久化模式才启用跨进程 Grant journal。测试可通过内部字段
    // 传入临时目录，不让 fake storage 触碰用户真实 $DSH_HOME。
    journalDir: config.persistSecrets ? config.__grantJournalDir : null,
    logger,
  });
  const catalogStore = new CatalogStore(domain);
  const snapshotStore = new SnapshotStore(domain, logger);
  const toolCatalogStore = new ToolCatalogStore(domain);
  const governanceStore = new GovernanceStore(domain);
  const governancePolicies = new GovernancePolicyService(governanceStore);
  await governancePolicies.load();
  const connectionScopeStore = new ConnectionScopeStore(domain);
  const connectionScopes = new ConnectionScopeService(connectionScopeStore);
  await connectionScopes.load();

  const state = {
    merged: [],                 // 合并后的连接器目录（含上下架覆盖）
    remoteConnectors: [],       // 远程 registry 最新拉取结果
    dynamic: new Map(),         // URL 安装的临时连接器
    overrides: new Map(),       // id -> { published?, featured? }
    connections: new Map(),     // key -> ConnectionRecord
    grants: new Map(),          // grantKey -> { grant, timer, refreshPromise, needsReauth, refreshFailure* }
    health: new Map(),          // connectorId -> 最近一次主动连通性检查摘要（不持久化）
    oauthConnects: new Map(),   // 同组串行写入 Grant，每次连接独立检查身份、目标和作用域。
    warnedLegacyConflicts: new Set(),
    toolInventories: new Map(),  // serverName -> { observed, observedAt, tools: Set<rawName> }
    toolCatalogCache: new Map(), // connection key -> 最近成功、安全裁剪后的工具元数据
    toolViews: new Map(), // connection key -> last discovery outcome (memory only)
  };
  const qccAttempts = new Map();
  const toolRequests = new Map();
  const reconnectVersions = new WeakMap();
  const discoveryPlans = new Map();
  const connectionChecks = new Map();
  const connectionQueues = new Map();
  const explorerActions = new Map();
  const explorerActionTimes = new Map();
  let smartRuntime;

  const hostGovernance = createHostGovernanceController(ctx, {
    getRules: () => governancePolicies.snapshot().rules,
    getRecords: () => state.connections.values(),
    logger,
  });
  const hostScopes = createHostScopeController(ctx, {
    getBindings: () => connectionScopes.snapshot().bindings,
    getRecords: () => state.connections.values(),
    workspaceIdForAgent,
    logger,
  });
  const toolInputGuard = createToolInputGuard(ctx, {
    isManagedTool: (name) => Boolean(hostGovernance.inspect(name)),
    logger,
  });
  ctx.effect(() => domain.observe(() => {
    hostSessionInjection.refresh();
    smartRuntime?.recordsChanged();
    statusEvents.publish('connections');
  }));

  // Used only to check additions submitted by an authenticated owner. No
  // profile-wide list or session contents are returned by this service.
  let sessionQuery;
  ctx.inject?.(['sessionQuery'], (queryCtx) => {
    queryCtx.effect(() => {
      sessionQuery = queryCtx.sessionQuery;
      return () => { sessionQuery = undefined; };
    });
  });

  function workspaceList() {
    try {
      return typeof ctx.workspaceRegistry?.list === 'function' ? ctx.workspaceRegistry.list() : [];
    } catch (error) {
      logger.warn(`workspace list unavailable: ${error.message}`);
      return [];
    }
  }

  const liveWorkspace = createLiveWorkspaceTracker(ctx, {
    logger,
    onDirectoryChange: () => {
      hostScopes.refresh();
      hostSessionInjection.refresh();
    },
  });

  function workspaceIdForAgent(agent) {
    return liveWorkspace.resolveWorkspaceId(agent, { workspaces: workspaceList() });
  }

  function workspaceNames() {
    return new Map(workspaceList().map((workspace) => [String(workspace.id), workspace.title || String(workspace.id)]));
  }

  function validateScopeTarget(input = {}) {
    const target = normalizeScopeTarget({
      scope: input.scope ?? 'global',
      workspaceId: input.workspaceId,
      workspaceIds: input.workspaceIds,
    }, { t });
    if (target.scope === 'project') {
      if (!hostScopes.capabilities().executionGuard) {
        throw new Error(t('当前 DSH Host 不支持 tools.guard，不能安全启用 project 作用域'));
      }
      for (const id of target.workspaceIds ?? [target.workspaceId]) {
        const workspace = ctx.workspaceRegistry?.get?.(id);
        if (!workspace) throw new Error(t('Workspace "{workspaceId}" 不存在，请重新选择项目', { workspaceId: id }));
      }
    }
    return target;
  }

  /* ───────────────────────── 目录加载 ───────────────────────── */

  let catalogController;
  let catalogBackgroundCache;
  let catalogTimer;
  let catalogDisposed = false;
  let catalogWrite = Promise.resolve();

  async function updateRemoteCatalog(cached, { preferOrigin = false } = {}) {
    catalogController?.abort();
    const controller = new AbortController();
    catalogController = controller;
    // Explicit refresh must not accept a stale-but-successful CDN response first.
    // Only the built-in registry has a trusted origin; custom URLs stay unchanged.
    const fallbacks = catalogFallbackUrls();
    const originFirst = preferOrigin && fallbacks.length > 0;
    const primaryUrl = originFirst ? fallbacks[0] : config.catalogUrl;
    const otherUrls = originFirst ? [...fallbacks.slice(1), config.catalogUrl] : fallbacks;
    const fetched = await fetchRemoteCatalogWithFallback(primaryUrl, otherUrls, {
      requestTimeoutMs: config.requestTimeoutMs,
      etag: originFirst ? undefined : cached?.etag,
      signal: controller.signal,
      onSourceError: warnCatalogSourceFailure,
    });
    controller.signal.throwIfAborted();
    if (catalogDisposed) return;
    const connectors = fetched.notModified ? cached.connectors : fetched.connectors;
    state.remoteConnectors = connectors;
    await recomputeMerged();
    // A 304 also renews the cache freshness timestamp.
    catalogWrite = catalogWrite.then(async () => {
      if (catalogDisposed || controller.signal.aborted) return;
      await catalogStore.putRemote({ catalogUrl: config.catalogUrl, etag: originFirst ? undefined : fetched.notModified ? cached.etag : fetched.etag, connectors });
    }).catch(() => {});
    await catalogWrite;
  }

  async function recomputeMerged() {
    const bundled = loadBundledCatalog();
    // An older local catalog may contain long names. Isolate the entire
    // affected descriptor, preserving the other entries and server identities.
    const configConnectors = [];
    for (const [index, raw] of (config.connectors ?? []).entries()) {
      if (Array.isArray(raw?.servers) && raw.servers.some(server =>
        typeof server?.serverName === 'string' && !HOST_SERVER_NAME_PATTERN.test(server.serverName))) {
        logger.warn(`Skipping connectors[${index}]. ${serverNameMessage(t)}`);
        continue;
      }
      configConnectors.push(auditDescriptor(normalizeConnectorDescriptor(raw, { t })));
    }
    const dynamic = visibleDynamicDescriptors(state.remoteConnectors, [...state.dynamic.values()]);
    const sources = [bundled, state.remoteConnectors, configConnectors, dynamic];
    state.merged = mergeCatalog(sources, state.overrides);
  }

  function catalogFallbackUrls() {
    return config.catalogUrl === DEFAULT_CATALOG_URL ? DEFAULT_CATALOG_FALLBACK_URLS : [];
  }

  function warnCatalogSourceFailure({ index, error }) {
    const source = index === 0 ? 'primary' : `fallback ${index}`;
    logger.warn(`catalog fetch ${source} failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  async function loadCatalog() {
    const dynamicRec = await catalogStore.getDynamic().catch(() => null);
    if (dynamicRec?.connectors) {
      for (const raw of dynamicRec.connectors) {
        try {
          const descriptor = auditDescriptor(normalizeConnectorDescriptor(auditRawDescriptor(raw)));
          state.dynamic.set(descriptor.id, descriptor);
        } catch (error) {
          logger.warn(`skip invalid locally installed connector: ${error.message}`);
        }
      }
    }
    // 本地覆盖
    const overridesRec = await catalogStore.getOverrides().catch(() => null);
    if (overridesRec?.connectors) {
      const map = new Map();
      for (const patch of overridesRec.connectors) {
        if (patch && typeof patch === 'object' && patch.id) map.set(patch.id, patch);
      }
      state.overrides = map;
    }
    // 远程 registry（含缓存）
    if (config.catalogUrl) {
      const cached = await catalogStore.getRemote().catch(() => null);
      let validCache;
      try {
        // Unlabelled legacy caches cannot be safely attributed to any source.
        if (cached?.catalogUrl === config.catalogUrl && Array.isArray(cached.connectors)) {
          const connectors = cached.connectors.map(raw => auditDescriptor(normalizeConnectorDescriptor(auditRawDescriptor(raw))));
          validCache = { ...cached, connectors };
          state.remoteConnectors = connectors;
        }
      } catch (error) {
        logger.warn(`skip invalid remote catalog cache: ${error.message}`);
      }
      if (validCache) {
        const age = Date.now() - Number(validCache.updatedAt);
        if (!(Number.isFinite(age) && age >= 0 && age < (config.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS))) {
          catalogBackgroundCache = validCache;
        }
      } else {
        try { await updateRemoteCatalog(); }
        catch (error) { logger.warn(`catalog fetch failed (using bundled catalog): ${error.message}`); }
      }
    }
    await recomputeMerged();
  }

  /* ───────────────────────── 旧 OAuth 插件冲突 ───────────────────────── */

  function legacyConflictsForServers(servers) {
    return detectLegacyConflicts(ctx.loader, servers, t);
  }

  function legacyConflictForRecord(record) {
    return record ? legacyConflictsForServers([record])[0] ?? null : null;
  }

  function legacyConflictForConnector(connector) {
    return legacyConflictsForServers(connector?.servers ?? [])[0] ?? null;
  }

  function legacyConflictError(record, conflict) {
    return Object.assign(new Error(conflict.message), { legacyConflict: conflict, connectionRecord: record });
  }

  function legacyProvisionConflict(record) {
    const runtime = state.grants.get(record.auth?.grantKey);
    let conflict = legacyConflictForRecord(record);
    if (!conflict && runtime?.grant.legacySource?.pending) {
      const restart = pendingRestartConflict(runtime.grant.legacySource, record.serverName, t);
      // A grant can cover several resources. Report a remaining legacy entry only
      // when it belongs to the same grant and to its source package.
      const bound = [...state.connections.values()].filter(item => item.auth?.grantKey === record.auth.grantKey);
      conflict = legacyConflictsForServers(bound).find(item => item.pluginId === restart.pluginId) ?? restart;
    }
    if (!conflict) return null;
    return { ...conflict, sourceUnreadable: runtime?.sourceUnreadable === true, persistent: config.persistSecrets, reauthRequired: Boolean(runtime?.needsReauth
      || (runtime && !runtime.grant.refreshToken && runtime.grant.accessTokenExpiresAt <= Date.now())) };
  }

  function assertProvisionAllowed(record) {
    if (record.enabled === false) return;
    if (record.injectionMode === 'session-allowlist') hostSessionInjection.assertAvailable();
    const conflict = legacyProvisionConflict(record);
    if (conflict) throw legacyConflictError(record, conflict);
  }

  async function provision(ctx, config, record, grants, options) {
    if (clientLifetime?.disposed) throw new Error('MCP connector unloaded');
    if (record.enabled === false && (legacyProvisionConflict(record) || legacyClientOwnsEntry(ctx.loader, entryIdFor(config, record), record.serverName))) {
      return disable(ctx, config, record);
    }
    assertProvisionAllowed(record);
    return provisionHost(ctx, config, record, grants, { ...options, lifetime: clientLifetime });
  }

  async function disable(ctx, config, record) {
    if (clientLifetime?.disposed) throw new Error('MCP connector unloaded');
    const id = entryIdFor(config, record);
    if (legacyClientOwnsEntry(ctx.loader, id, record.serverName)) return id;
    return disableHost(ctx, config, record);
  }

  async function remove(ctx, config, record) {
    if (clientLifetime?.disposed) throw new Error('MCP connector unloaded');
    const id = entryIdFor(config, record);
    if (legacyClientOwnsEntry(ctx.loader, id, record.serverName)) return id;
    await removeHost(ctx, config, record);
    // A delayed unload may finish after another install reused the id.
    if (clientLifetime && !resolveEntry(ctx.loader, id)) clientLifetime.ids.delete(id);
    return id;
  }

  function warnLegacyConflict(conflict) {
    if (!conflict || state.warnedLegacyConflicts.has(conflict.pluginId)) return;
    state.warnedLegacyConflicts.add(conflict.pluginId);
    logger.warn(`legacy OAuth plugin conflict: ${conflict.message}`);
  }

  function detectLegacyPluginConflicts() {
    const conflicts = legacyConflictsForServers(legacyServerNames);
    for (const conflict of conflicts) warnLegacyConflict(conflict);
    return conflicts;
  }

  /* ───────────────────────── grant 刷新 ───────────────────────── */

  function summarizeLegacyConflicts(items, { reauthRequired = false } = {}) {
    const byPlugin = new Map();
    for (const item of items) {
      const { pluginId, packageName, kind } = item;
      if (!byPlugin.has(pluginId)) byPlugin.set(pluginId, {
        pluginId, packageName, kind, entryIds: [], pluginEntryIds: [], serverNames: [], legacyServerNames: [], reauthRequired: false,
      });
      const group = byPlugin.get(pluginId);
      if (kind === 'plugin' || group.kind === 'restart') group.kind = kind;
      group.reauthRequired ||= item.reauthRequired === true;
      if (item.sourceUnreadable) group.sourceUnreadable = true;
      for (const field of ['entryIds', 'pluginEntryIds', 'serverNames', 'legacyServerNames']) {
        for (const value of item[field] ?? []) if (!group[field].includes(value)) group[field].push(value);
      }
    }
    const conflicts = [...byPlugin.values()];
    return { pluginIds: [...byPlugin.keys()], serverNames: conflicts.flatMap((item) => item.serverNames),
      conflicts, restartRequired: conflicts.length > 0, persistent: config.persistSecrets === true,
      reauthRequired: reauthRequired || conflicts.some((item) => item.reauthRequired) };
  }

  function grantRuntime(grant) {
    return {
      grant,
      pendingUses: 0,
      retiring: false,
      unpublishedFrom: null,
      timer: undefined,
      refreshPromise: null,
      needsReauth: false,
      refreshFailureKind: null,
      refreshFailureCount: 0,
      lastRefreshError: null,
      refreshRetryAt: null,
    };
  }

  function grantMap() {
    const map = new Map();
    for (const [key, g] of state.grants) if (!g.retiring) map.set(key, g.grant);
    return map;
  }

  function legacyOwnsGrant(grantKey) {
    if (state.grants.get(grantKey)?.grant.legacySource?.pending) return true;
    return [...state.connections.values()].some((record) =>
      record.auth?.grantKey === grantKey && legacyConflictForRecord(record));
  }

  function legacyMigrationNeedsReauth(record) {
    if (record.enabled !== false || !/^(旧授权已失效，请重新连接|The legacy authorization is no longer valid; reconnect)/.test(record.lastError ?? '')) return false;
    const entry = state.grants.get(record.auth?.grantKey);
    return !entry || entry.needsReauth;
  }

  function legacyMigrationPlans(candidates) {
    const plans = planLegacyMigration(candidates, state.merged, state.connections);
    // One grant can cover several servers. Check the entire group before
    // copying or refreshing credentials, even when provisioning is deferred.
    for (const plan of plans) {
      if (plan.connectionKeys.some(unreadableConnection)) {
        plan.summary.migratable = false;
        plan.summary.blockedReason = unreadableConnectionMessage();
      }
    }
    return plans;
  }

  async function copyLegacyAuthorization(plan, hasConflicts) {
    const candidate = plan.candidate;
    const { issuer, clientId, scope } = candidate.grant;
    const clientKey = grantStore.keyFor(config.account, issuer, clientId, scope);
    const oldCopy = state.grants.get(clientKey)?.grant;
    // Preserve the key used before migrations had source metadata. New copies
    // are scoped to their legacy record: two grants may use the same client.
    const grantKey = oldCopy?.legacySource?.candidateId === candidate.id
      ? clientKey : `${clientKey}:legacy:${shortHash(candidate.id)}`;
    return grantStore.withRefreshLock(grantKey, async () => {
      const entry = state.grants.get(grantKey);
      const stored = (config.persistSecrets && await grantStore.get(grantKey)) || entry?.grant;
      const pending = hasConflicts || Boolean(stored?.legacySource?.pending) || Boolean(entry && legacyOwnsGrant(grantKey));
      const connectorIds = [...new Set([...(stored?.connectorIds ?? []), plan.connector.id])];
      const grant = stored
        ? { ...stored, connectorIds, legacySource: { ...stored.legacySource, pending } }
        : toConnectorGrant(candidate, { key: grantKey, account: config.account, connectorIds, pending });
      const runtime = entry ?? grantRuntime(grant);
      runtime.grant = config.persistSecrets ? await grantStore.put(grant) : grant;
      state.grants.set(grantKey, runtime);
      return runtime;
    });
  }

  async function prepareLegacyHandoffs() {
    const records = [...state.connections.values()].filter((record) =>
      record.auth?.mode === 'oauth' && ['qcc-company', 'qcc-legal'].includes(record.connectorId));
    const transfers = [];
    for (const grantKey of new Set(records.map((record) => record.auth.grantKey))) {
      const grant = state.grants.get(grantKey)?.grant;
      // Native OAuth grants always record the endpoint auth method. Earlier
      // copies from the legacy domain did not record that or the source ID.
      if (!grant || (!grant.legacySource && grant.tokenEndpointAuthMethod)) continue;
      const bound = records.filter((record) => record.auth.grantKey === grantKey);
      const pending = bound.some((record) => legacyConflictForRecord(record));
      if (!grant.legacySource || grant.legacySource.pending !== pending) transfers.push({ grantKey, bound, pending });
    }
    if (!transfers.length) return;
    const { candidates, unreadable } = await readLegacyGrantCandidates(ctx.storageDomain, { openClosed: true, t });
    for (const { grantKey, bound, pending } of transfers) {
      const runtime = state.grants.get(grantKey);
      const candidate = candidates.find((item) =>
        (runtime.grant.legacySource ? item.id === runtime.grant.legacySource.candidateId : bound.some((record) => record.connectorId === item.connectorHint))
        && item.grant.issuer === runtime.grant.issuer && item.grant.clientId === runtime.grant.clientId && item.grant.scope === runtime.grant.scope);
      if (!candidate && !runtime.grant.legacySource) continue;
      const sourceId = runtime.grant.legacySource?.candidateId;
      if (!candidate && runtime.grant.legacySource?.pending && (unreadable.has(sourceId) || unreadable.has(sourceId.split(':')[0]))) {
        runtime.sourceUnreadable = true;
        continue;
      }
      await grantStore.withRefreshLock(grantKey, async () => {
        const grant = (config.persistSecrets && await grantStore.get(grantKey)) || runtime.grant;
        runtime.grant = grant;
        const source = grant.legacySource;
        // An older build has no source timestamp. Its last connector write is the
        // fallback watermark, so an outdated legacy copy cannot undo a refresh.
        const watermark = source?.updatedAt ?? grant.updatedAt;
        const newerSource = candidate && (!source || (source.pending && source.candidateId === candidate.id))
          && (candidate.grant.updatedAt > watermark || (source?.pending && candidate.grant.updatedAt === watermark
            && candidate.grant.refreshToken !== grant.refreshToken));
        const adopt = !pending && newerSource;
        if (source && source.pending === pending && !adopt) return;
        const next = adopt
          ? toConnectorGrant(candidate, { key: grantKey, account: grant.account, connectorIds: grant.connectorIds })
          : { ...grant, legacySource: { candidateId: source?.candidateId ?? candidate.id, updatedAt: watermark, pending } };
        runtime.grant = config.persistSecrets ? await grantStore.put(next) : next;
      }).catch(() => {
        // Keep other connections usable if the journal lock or local storage
        // is unavailable. This particular token must wait until a safe restart.
        runtime.grant = { ...runtime.grant, legacySource: { candidateId: runtime.grant.legacySource?.candidateId ?? candidate.id,
          updatedAt: runtime.grant.legacySource?.updatedAt ?? runtime.grant.updatedAt, pending: true } };
        logger.warn('Legacy authorization transfer could not be persisted. Fully restart DSH when local storage is available.');
      });
    }
  }

  async function refreshGrant(grantKey) {
    const entry = state.grants.get(grantKey);
    if (entry && legacyOwnsGrant(grantKey)) return entry.grant;
    if (!entry || !entry.grant.refreshToken) {
      const error = new Error('no refresh token available');
      error.code = 'missing_refresh_token';
      throw error;
    }
    if (entry.grant.clientSecret && entry.grant.clientSecretExpiresAt > 0
        && entry.grant.clientSecretExpiresAt * 1000 <= Date.now()) {
      const error = new Error('OAuth dynamic client secret expired');
      error.code = 'client_secret_expired';
      throw error;
    }
    // 已确认的私网明文范围随授权记录保留；刷新沿用同一范围，未确认时维持默认校验。
    const guard = grantGuard(entry.grant);
    const metadata = await discoverServerMetadata(entry.grant.issuer, config.requestTimeoutMs, guard);
    if (legacyOwnsGrant(grantKey)) return entry.grant;
    const token = await refreshAccessToken(metadata.tokenEndpoint, {
      clientId: entry.grant.clientId,
      clientSecret: entry.grant.clientSecret,
      tokenEndpointAuthMethod: entry.grant.tokenEndpointAuthMethod ?? 'none',
      refreshToken: entry.grant.refreshToken,
      // 多资源共享 Grant 不应在刷新时被第一个 resource 意外收窄。
      resource: entry.grant.authorizedResources.length === 1 ? entry.grant.authorizedResources[0] : undefined,
      scope: entry.grant.scope,
      timeoutMs: config.requestTimeoutMs,
      allowInsecurePrivateNetwork: guard.allowInsecurePrivateNetwork,
      confirmedOrigin: guard.confirmedOrigin,
    });
    const refreshedResources = extractTokenResources(token.accessToken);
    const next = {
      ...entry.grant,
      accessToken: token.accessToken,
      // 持久化真实过期时间；提前刷新只用于定时调度，不能冒充 Token 已过期。
      accessTokenExpiresAt: Date.now() + token.expiresIn * 1000,
      refreshToken: token.refreshToken ?? entry.grant.refreshToken,
      authorizedResources: refreshedResources?.length ? refreshedResources : entry.grant.authorizedResources,
      updatedAt: Date.now(),
    };
    if (config.persistSecrets) entry.unpublishedFrom ??= entry.grant;
    entry.grant = next;
    entry.needsReauth = false;
    entry.refreshFailureKind = null;
    entry.refreshFailureCount = 0;
    entry.lastRefreshError = null;
    entry.refreshRetryAt = null;
    // A provider may already have invalidated the previous refresh token.
    // Keep this rotation authoritative even if the local write fails.
    if (config.persistSecrets) {
      entry.grant = await grantStore.put(next);
      entry.unpublishedFrom = null;
    }
    return entry.grant;
  }

  function scheduleRefresh(grantKey, { delayMs } = {}) {
    const entry = state.grants.get(grantKey);
    if (!entry || entry.retiring) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (legacyOwnsGrant(grantKey)) return;
    const tokenLifetime = Math.max(0, entry.grant.accessTokenExpiresAt - (entry.grant.updatedAt || Date.now()));
    const effectiveSkew = Math.min(
      Math.max(0, config.refreshSkewMs),
      Math.max(1_000, Math.floor(tokenLifetime * 0.1)),
    );
    const delay = delayMs === undefined
      ? Math.max(0, entry.grant.accessTokenExpiresAt - effectiveSkew - Date.now())
      : Math.max(0, delayMs);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      refreshGrantWithRecovery(grantKey, 'scheduled').catch(() => {});
    }, delay);
    entry.timer.unref?.();
  }

  function recordRefreshFailure(grantKey, error, phase) {
    const entry = state.grants.get(grantKey);
    if (!entry) return classifyRefreshFailure(error);
    const failure = classifyRefreshFailure(error);
    entry.refreshFailureCount = (entry.refreshFailureCount ?? 0) + 1;
    entry.refreshFailureKind = failure.kind;
    entry.lastRefreshError = failure.message;
    entry.needsReauth = failure.permanent;
    entry.refreshRetryAt = null;

    const status = failure.httpStatus ? ` http=${failure.httpStatus}` : '';
    const action = failure.permanent ? 'reauthorization required' : 'automatic retry scheduled';
    logger.warn(`OAuth grant refresh failed phase=${phase} grant=${grantKey} code=${failure.code}${status} classification=${failure.kind}: ${failure.message}; ${action}`);

    if (!failure.permanent) {
      const delay = refreshRetryDelay(
        entry.refreshFailureCount,
        config.refreshRetryBaseMs,
        config.refreshRetryMaxMs,
      );
      entry.refreshRetryAt = Date.now() + delay;
      scheduleRefresh(grantKey, { delayMs: delay });
    }
    statusEvents.publish('status');
    return failure;
  }

  async function refreshGrantClients(grantKey, include = () => true) {
    const entry = state.grants.get(grantKey);
    if (!entry) return;
    for (const [key, record] of state.connections) {
      if (record.auth?.grantKey !== grantKey || record.enabled === false || !include(record)) continue;
      // Disconnect, disable and restore detach the client before publishing
      // their rows. Re-read both the connection and grant under the same key
      // queue, after any commit or rollback, before touching the Host.
      const busy = connectionQueues.has(key);
      const update = queueConnectionAction(key, async () => {
        const current = state.connections.get(key);
        if (current?.auth?.grantKey !== grantKey || current.enabled === false
            || state.grants.get(grantKey) !== entry || entry.retiring || entry.needsReauth
            || entry.grant.accessTokenExpiresAt <= Date.now() || !include(current)) return;
        const conflict = legacyConflictForRecord(current);
        if (conflict) return warnLegacyConflict(conflict);
        await provision(ctx, config, current, grantMap());
      }).catch((error) => {
        logger.warn(`re-provision "${key}" after OAuth refresh failed: ${error.message}`);
      });
      // The operation holding this key may itself be waiting for refresh.
      // Let its queued update run later without blocking the other clients.
      if (!busy) await update;
    }
  }

  function refreshGrantWithRecovery(grantKey, phase) {
    return withGrantReferences([grantKey], async () => {
      const entry = state.grants.get(grantKey);
      // Coalesce callers before they queue behind the same journal lock.
      if (entry.refreshPromise) return entry.refreshPromise;
      entry.refreshPromise = refreshActiveGrant(grantKey, phase);
      let grant;
      try { grant = await entry.refreshPromise; }
      finally { entry.refreshPromise = null; }
      if (legacyOwnsGrant(grantKey)) return grant;
      // Keep the reference reserved, but release the journal lock before any
      // Host callbacks. A loader can itself be waiting on a shared grant.
      await refreshGrantClients(grantKey);
      scheduleRefresh(grantKey);
      statusEvents.publish('status');
      return entry.grant;
    });
  }

  // Called under the per-grant lock. A stale JSON Host must not recreate
  // a deleted journal from its cached table or consume an obsolete token.
  async function currentGrant(grantKey, entry) {
    const stored = config.persistSecrets ? await grantStore.get(grantKey, { strict: true }) : entry.grant;
    if (config.persistSecrets) domain.assertCurrent();
    if (!stored || state.grants.get(grantKey) !== entry || entry.retiring
        || stored.key !== grantKey || stored.clientId !== entry.grant.clientId
        || stored.issuer !== entry.grant.issuer || stored.account !== entry.grant.account
        || stored.scope !== entry.grant.scope) {
      throw new Error(t('连接配置已变化，请重新检查后重试'));
    }
    // A membership-only edit advances updatedAt too. If storage still holds
    // the superseded credential, only adopt its latest connector membership.
    const previous = entry.unpublishedFrom;
    if (previous && stored.refreshToken === previous.refreshToken && stored.accessToken === previous.accessToken) {
      return { ...entry.grant, connectorIds: stored.connectorIds };
    }
    entry.unpublishedFrom = null;
    return stored;
  }

  async function refreshActiveGrant(grantKey, phase) {
    const entry = state.grants.get(grantKey);
    if (legacyOwnsGrant(grantKey)) return entry.grant;
    let attempted;
    const attempt = retry => grantStore.withRefreshLock(grantKey, async () => {
      const current = await currentGrant(grantKey, entry);
      if (retry && current.refreshToken === attempted) return;
      const rotated = retry || current.refreshToken !== entry.grant.refreshToken || current.accessToken !== entry.grant.accessToken;
      entry.grant = current;
      if (current.legacySource?.pending) return current;
      if (rotated) {
        entry.needsReauth = false;
        entry.refreshFailureKind = null;
        entry.lastRefreshError = null;
        logger.info(`OAuth grant ${grantKey} adopted a newer cross-process journal token`);
        if (current.accessTokenExpiresAt > Date.now()) return current;
      }
      attempted = current.refreshToken;
      return refreshGrant(grantKey);
    }, { timeoutMs: Math.max(30_000, config.requestTimeoutMs * 2) });
    try {
      return await attempt(false);
    } catch (error) {
      let finalError = error;
      // Older Hosts may publish a rotation after this request was rejected.
      // Retry only a different credential, re-read under the same lock.
      if (config.persistSecrets && attempted && ['invalid_grant', 'invalid_token'].includes(classifyRefreshFailure(error).code)) {
        for (const delayMs of [0, 100, 250]) {
          if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
          try {
            const recovered = await attempt(true);
            if (recovered) return recovered;
          } catch (retryError) {
            finalError = retryError;
            break;
          }
        }
      }
      if (!finalError.refreshFailure) finalError.refreshFailure = recordRefreshFailure(grantKey, finalError, phase);
      throw finalError;
    }
  }

  // Isolated rows are deliberately absent from state.connections. Even an
  // unrelated malformed row can make the last reference impossible to prove.
  function grantReferencesIncomplete() {
    return connectionReadFailed || unreadableKeys.size > 0 || domain.blocked()?.length !== 0;
  }

  function sharesRefreshToken(grantKey) {
    const grant = state.grants.get(grantKey)?.grant;
    if (!grant?.refreshToken) return false;
    for (const [key, { grant: other, retiring }] of state.grants) {
      if (key !== grantKey && !retiring && other.clientId === grant.clientId && other.refreshToken === grant.refreshToken
          && canonicalIssuer(other.issuer) === canonicalIssuer(grant.issuer)) return true;
    }
    return false;
  }

  // Reserve each grant before the first await. A concurrent disconnect can
  // finish without waiting for a Host callback that may itself depend on it.
  // Retry the last-reference check on both publication and rollback.
  async function withGrantReferences(keys, action) {
    const uses = new Map();
    for (const key of keys) {
      const entry = state.grants.get(key);
      if (!entry || entry.retiring) throw new Error(t('连接配置已变化，请重新检查后重试'));
      uses.set(key, entry);
    }
    for (const entry of uses.values()) entry.pendingUses++;
    try {
      return await action();
    } finally {
      for (const [key, entry] of uses) {
        if (--entry.pendingUses || !entry.deferredRetirement) continue;
        const options = entry.deferredRetirement;
        delete entry.deferredRetirement;
        if (state.grants.get(key) === entry) await retireGrantIfUnused(key, options);
      }
    }
  }

  async function retireGrantIfUnused(grantKey, { revoke = false } = {}) {
    const result = { localCredentialsRemoved: false, remoteRevocation: 'not-attempted' };
    const entry = state.grants.get(grantKey);
    if (!entry) return { ...result, missing: true };
    const referenced = () => {
      if (entry.retiring || grantReferencesIncomplete() || state.grants.get(grantKey) !== entry) return 'unconfirmed';
      // A multi-record publication can still roll back a visible reference.
      if (entry.pendingUses) {
        entry.deferredRetirement = { revoke: revoke || Boolean(entry.deferredRetirement?.revoke) };
        return 'pending';
      }
      if ([...state.connections.values()].some(record => record.auth?.grantKey === grantKey)) return 'shared';
    };
    const retained = referenced();
    if (retained) return { ...result, retained };
    let revocationEndpoint;
    const guard = grantGuard(entry.grant);
    // Distinct local grants may refer to one credential at the provider.
    if (revoke && entry.grant.refreshToken && !legacyOwnsGrant(grantKey) && !sharesRefreshToken(grantKey)) {
      try {
        const metadata = await discoverServerMetadata(entry.grant.issuer, config.requestTimeoutMs, guard);
        revocationEndpoint = metadata.revocationEndpoint;
      } catch {
        logger.warn(`retire unused grant ${grantKey}: could not discover revocation endpoint`);
      }
    }
    let reserved = false;
    function reserve() {
      reserved = true;
      entry.retiring = true;
      entry.needsReauth = true;
      if (entry.timer) clearTimeout(entry.timer);
    }
    try {
      return await grantStore.withRefreshLock(grantKey, async () => {
        // Reject a stale token even if revoking it would return HTTP 200.
        // Metadata discovery may have let another attachment finish first.
        const current = await currentGrant(grantKey, entry);
        const wasStored = !config.persistSecrets && await grantStore.get(grantKey, { strict: true });
        const reason = referenced();
        if (reason) return { ...result, retained: reason };
        entry.grant = current;
        // Once sent, revocation cannot be rolled back. Do not let another
        // connection reuse this key until both local deletions have settled.
        reserve();
        result.sharedToken = sharesRefreshToken(grantKey);
        if (revocationEndpoint && entry.grant.refreshToken && !result.sharedToken && !legacyOwnsGrant(grantKey)) {
          try {
            await revokeRefreshToken(revocationEndpoint, {
              clientId: entry.grant.clientId,
              clientSecret: entry.grant.clientSecret,
              tokenEndpointAuthMethod: entry.grant.tokenEndpointAuthMethod ?? 'none',
              refreshToken: entry.grant.refreshToken,
              timeoutMs: config.requestTimeoutMs,
              ...grantGuard(entry.grant),
            });
            result.remoteRevocation = 'succeeded';
          } catch (error) {
            if (error instanceof OAuthNetworkError || error.httpStatus < 400) result.remoteRevocation = 'unknown';
            else if (error.httpStatus >= 400) result.remoteRevocation = 'failed';
            logger.warn(`retire unused grant ${grantKey}: revocation not confirmed`);
          }
        }
        if (config.persistSecrets) await grantStore.delete(grantKey);
        result.localCredentialsRemoved = !wasStored;
        return result;
      });
    } catch {
      // A lock/read failure before deletion must not leave a disconnected
      // grant available for automatic renewal or reuse.
      if (!reserved && !referenced()) reserve();
      logger.warn(`retire unused grant ${grantKey}: local credential cleanup not confirmed`);
      return { ...result, localCleanupFailed: true };
    } finally {
      if (reserved && state.grants.get(grantKey) === entry) state.grants.delete(grantKey);
    }
  }

  async function pruneOrphanGrants({ revoke = false } = {}) {
    let removed = 0;
    for (const grantKey of [...state.grants.keys()]) {
      if ((await retireGrantIfUnused(grantKey, { revoke })).localCredentialsRemoved) removed += 1;
    }
    return removed;
  }

  /* ───────────────────────── 连接记录落库 / 挂载 ───────────────────────── */

  function clearRecordHealth(record) {
    if (record?.connectorId) state.health.delete(record.connectorId);
  }

  function connectionDisplayNameEditable(record) {
    return connectionConfigurationEditable(record);
  }

  // Apply the same check to direct writes, rollback and memory-only records.
  // An isolated key must never be treated as an available new connection.
  function saveConnection(record) {
    if (unreadableConnection(record.key)) throw new Error(unreadableConnectionMessage());
    return config.persistSecrets ? connectionStore.put(record) : record;
  }

  function deleteStoredConnection(key) {
    if (unreadableConnection(key)) throw new Error(unreadableConnectionMessage());
    if (config.persistSecrets) return connectionStore.delete(key);
  }

  async function persistRecord(record) {
    // 存储成功后才更新内存，避免落盘失败却在当前进程显示为“已安装”。
    await saveConnection(record);
    const previous = state.connections.get(record.key);
    if (previous && (connectionToolCacheSignature(previous) !== connectionToolCacheSignature(record)
        || JSON.stringify(previous.auth) !== JSON.stringify(record.auth)
        || JSON.stringify(previous.headers) !== JSON.stringify(record.headers)
        || JSON.stringify(previous.env) !== JSON.stringify(record.env))) {
      await deleteLastSuccessfulTools(record.key);
    }
    state.connections.set(record.key, record);
    smartRuntime?.recordsChanged();
    clearRecordHealth(record);
    hostSessionInjection.refresh();
  }

  async function deleteConnectionRecordAtomically(record) {
    await remove(ctx, config, record);
    try {
      await deleteStoredConnection(record.key);
    } catch (error) {
      const rollbackErrors = [];
      try {
        await provision(ctx, config, record, grantMap(), { failOnStartupError: false });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
        logger.error(`disconnect rollback "${record.key}" failed: ${rollbackError.message}`);
      }
      const wrapped = new Error(t('连接记录删除失败，Host 条目已回滚'), { cause: error });
      wrapped.connectionRecord = record;
      wrapped.rollbackErrors = rollbackErrors;
      throw wrapped;
    }
    state.connections.delete(record.key);
    smartRuntime?.recordsChanged();
    hostSessionInjection.forgetConnection(record.key);
    hostSessionInjection.refresh();
    await deleteLastSuccessfulTools(record.key);
    clearRecordHealth(record);
  }

  async function restorePersistedRecord(key, original) {
    const current = state.connections.get(key);
    if (original) await saveConnection(original);
    else await deleteStoredConnection(key);
    if (original) state.connections.set(key, original);
    else state.connections.delete(key);
    smartRuntime?.recordsChanged();
    if (!original) hostSessionInjection.forgetConnection(key);
    hostSessionInjection.refresh();
    clearRecordHealth(current);
    clearRecordHealth(original);
  }

  async function restoreProvisionedEntry(record, original) {
    if (original) await provision(ctx, config, original, grantMap(), { failOnStartupError: false });
    else await remove(ctx, config, record);
  }

  // Keep Host tasks and the potentially credentialed record off public errors.
  const startupTimeouts = new WeakMap();
  const rollbackGraceMs = 250;

  // A timeout is not cancellation. The loader may publish a client after
  // unlinking it, or keep the new client alive while restoring the old one.
  function startTimeoutRollback(record, original, task, immediate) {
    const loader = ctx.loader;
    const id = entryIdFor(config, record);
    const pending = resolveEntry(loader, id);
    // A project-only replacement may outlive rollback to a global binding.
    // Earlier clients in a mixed batch can also remain registered here.
    const release = blockPending(restrictionTargets([record], [original], { includeAll: immediate || !original }));
    const rollback = immediate ? restoreProvisionedEntry(record, original) : Promise.resolve();

    // The startup and cleanup can settle in either order. Do not hold the
    // connection queue while waiting for either one or a detached fiber.
    Promise.allSettled([task, rollback]).then(async ([, result]) => {
      await disposeDetachedEntry(loader, id, pending);
      if (clientLifetime?.disposed) return;
      await queueConnectionAction(record.key, async () => {
        if (clientLifetime?.disposed) return;
        const latest = state.connections.get(record.key);
        const current = resolveEntry(loader, id);
        // A completed replacement owns a different entry with the same id.
        if (pending && current && pending !== current && latest) return;
        if (!task && result.status === 'fulfilled' && latest === original) return;
        // Cordis assigns options before its update hook runs. If that hook
        // failed, applying the same options may leave the wrong endpoint live.
        if (result.status === 'rejected' && current && current === pending) {
          await remove(ctx, config, record);
        }
        await restoreProvisionedEntry(record, latest);
      });
      release();
    }).catch(error => {
      // Leave this independent deny in place on unconfirmed cleanup.
      logger.error(`late startup rollback "${record.key}" failed: ${error.message}`);
    });
    return rollback;
  }

  async function rollbackTimedOutBatch(records, originals, { record, task }) {
    // Cancel immediately where normal rollback would have done so. A plain
    // create not yet published by the loader only needs late reconciliation.
    const reverse = [...records].reverse();
    const immediate = reverse.includes(record);
    if (!immediate) reverse.unshift(record);
    const rollbacks = reverse.map(row => startTimeoutRollback(
      row, originals.get(row.key), row === record ? task : undefined, row !== record || immediate,
    ));
    // Give fast unloads a chance to finish before replying. Slow peers in the
    // batch share this budget. Their independent guards outlive the deadline.
    let timer;
    try {
      await Promise.race([Promise.allSettled(rollbacks), new Promise(resolve => {
        timer = setTimeout(resolve, rollbackGraceMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async function provisionUntilReady(record, { strictStartup = true } = {}) {
    if (record.pendingAuthorization) return; // Draft only; never mount an unauthenticated Host entry.
    if (record.localOverrides && !canEditLocalOverrides(record)) throw new Error(t('当前市场配置不再允许本地参数覆盖，请先清除覆盖'));
    if (!strictStartup) {
      return provision(ctx, config, record, grantMap(), { failOnStartupError: false });
    }
    const startupTimeoutMs = Math.max(1_000, Number(config.startupTimeoutMs) || DEFAULT_STARTUP_TIMEOUT_MS);
    const timeoutError = Object.assign(
      new Error(t('MCP Server 启动与工具同步超过 {seconds} 秒', { seconds: startupTimeoutMs / 1000 })),
      { code: 'ETIMEDOUT' },
    );
    let timer, timedOut = false;
    const task = provision(ctx, config, record, grantMap(), { failOnStartupError: true }).then(async id => {
      // Cordis create() returns before tool synchronization. Wait for strict
      // allowlist installs only, never for a new entry reusing a timed-out id.
      if (!timedOut && requiresSessionAllowlist(record) && record.enabled !== false) {
        const { fiber } = ctx.loader.resolve(id);
        if (clientLifetime && !fiber) throw new Error('MCP client did not start');
        await fiber?.await?.();
      }
      return id;
    });
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError), startupTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([task, deadline]);
    } catch (error) {
      if (error === timeoutError) {
        timedOut = true;
        startupTimeouts.set(error, { record, task });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function rollbackProvisionedRecords(records, originals, error) {
    const timeout = startupTimeouts.get(error);
    if (timeout) {
      await rollbackTimedOutBatch(records, originals, timeout);
      return [];
    }
    const failures = [];
    for (const record of [...records].reverse()) {
      try {
        await restoreProvisionedEntry(record, originals.get(record.key));
      } catch (error) {
        failures.push(error);
        logger.error(`connection rollback "${record.key}" failed: ${error.message}`);
      }
    }
    return failures;
  }

  function canEditLocalOverrides(record) {
    if (!supportsLocalOverrides(record)) return false;
    const descriptor = state.merged.find((item) => item.id === record.connectorId);
    const server = descriptor?.servers?.find((item) => item.serverKey === record.serverKey);
    return descriptor?.auth?.mode === 'none' && server?.transport === 'stdio'
      && !server.oauthTokenEnv && !Object.keys(server.credentialBindings ?? {}).length;
  }

  // Protect both names when a restricted connection is replaced, renamed
  // or removed. Unrelated session-mode connections keep their activations.
  function restrictionTargets(staged, originals = staged.map(row => state.connections.get(row.key)), { includeAll = false, scopedKeys } = {}) {
    const rows = [...staged, ...originals].filter(Boolean);
    const keys = new Set(rows.filter(requiresSessionAllowlist).map(row => row.key));
    const targets = new Map();
    for (const { key, serverName } of rows) {
      if (includeAll || keys.has(key) || scopedKeys?.has(key)) targets.set(JSON.stringify([key, serverName]), { key, serverName });
    }
    return [...targets.values()];
  }

  function blockPending(targets) {
    if (!targets.length) return () => {};
    const blocked = targets.map(target => ({
      ...target, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] },
    }));
    for (const record of blocked) pendingRestrictions.add(record);
    hostSessionInjection.refresh();
    smartRuntime?.recordsChanged();
    return () => {
      for (const record of blocked) pendingRestrictions.delete(record);
      hostSessionInjection.refresh();
      smartRuntime?.recordsChanged();
    };
  }

  async function whileProvisioning(targets, action, { durable = false } = {}) {
    if (!targets.length) return action();
    const release = blockPending(targets);
    let finish;
    let recovered = true;
    try {
      // In-memory restrictions cover the writer. An instance that starts
      // between persisted steps must also see the batch as incomplete.
      if (durable && config.persistSecrets) finish = await domain.beginChange(targets);
      return await action();
    } catch (error) {
      recovered = !error.rollbackErrors?.length && !error.scopeRollbackError;
      if (finish && !recovered) {
        throw new Error(domain.incompleteMessage, { cause: error });
      }
      throw error;
    } finally {
      // A failed rollback or an unconfirmed publication must stay blocked.
      // A memory-only record also needs its final workspace restrictions
      // installed before removing the temporary deny.
      if (durable && recovered) {
        try { hostScopes.refresh(); } catch (error) {
          await finish?.(false);
          throw new Error(domain.incompleteMessage, { cause: error });
        }
      }
      if (finish) await finish(recovered);
      if (recovered) release();
    }
  }

  async function commitConnectionRecords(records, { strictStartup = true, reconcileGrant } = {}) {
    if (records.some(record => unreadableConnection(record.key))) throw new Error(unreadableConnectionMessage());
    const originals = new Map(records.map((record) => [record.key, state.connections.get(record.key)]));
    const staged = records.map((record) => {
      const existing = originals.get(record.key);
      return existing ? mergeConnectionUpdate(existing, record) : record;
    });
    return whileProvisioning(restrictionTargets(staged, originals.values()),
      () => commitStaged(staged, originals, strictStartup, reconcileGrant));
  }

  async function commitStaged(staged, originals, strictStartup, reconcileGrant) {
    const provisioned = [];
    let activeRecord;
    try {
      for (const record of staged) {
        activeRecord = record;
        // A rejected loader call may have partially registered a new tool.
        // Include clients guarded by the outer workspace transaction too,
        // so timeout cleanup takes over the deny before the binding rolls back.
        const guarded = [...pendingRestrictions].some(row => row.key === record.key);
        if (guarded) provisioned.push(record);
        await provisionUntilReady(record, { strictStartup });
        if (!guarded) provisioned.push(record);
      }
    } catch (error) {
      const rollbackErrors = await rollbackProvisionedRecords(provisioned, originals, error);
      const wrapped = new Error(t('MCP Server "{serverName}" 未完成启动', {
        serverName: activeRecord?.serverName ?? activeRecord?.key ?? 'unknown',
      }), { cause: error });
      wrapped.connectionRecord = activeRecord;
      wrapped.rollbackErrors = rollbackErrors;
      throw wrapped;
    }

    let persisted = false;
    try {
      for (const record of staged) await persistRecord(record);
      persisted = true;
      if (reconcileGrant) await reconcileGrant(staged);
    } catch (error) {
      const rollbackErrors = await rollbackProvisionedRecords(provisioned, originals, error);
      for (const record of staged) {
        try {
          await restorePersistedRecord(record.key, originals.get(record.key));
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
          logger.error(`connection storage rollback "${record.key}" failed: ${rollbackError.message}`);
        }
      }
      const wrapped = new Error(
        persisted ? t('连接配置已变化，请重新检查后重试') : rollbackErrors.length
          ? t('连接记录持久化失败，自动回滚未完成')
          : t('连接记录持久化失败，已回滚 Host 条目'),
        { cause: error },
      );
      wrapped.connectionRecord = activeRecord;
      wrapped.rollbackErrors = rollbackErrors;
      throw wrapped;
    }
    return staged;
  }

  async function captureConnectionSnapshot(reason, targetKeys) {
    if (!config.persistSecrets) return null;
    const keys = [...new Set(targetKeys.filter(Boolean).map(String))].sort();
    const records = keys.map((key) => state.connections.get(key)).filter(Boolean);
    const existingKeys = new Set(records.map((record) => record.key));
    const createdAt = Date.now();
    const snapshot = await snapshotStore.put({
      key: `snapshot-${createdAt}-${randomUUID()}`,
      createdAt,
      updatedAt: createdAt,
      reason,
      targetKeys: keys,
      records,
      absentKeys: keys.filter((key) => !existingKeys.has(key)),
    });
    await snapshotStore.trim(SNAPSHOT_LIMIT);
    return snapshot;
  }

  async function discardConnectionSnapshot(snapshot) {
    if (snapshot) await snapshotStore.delete(snapshot.key).catch((error) => {
      logger.warn(`discard snapshot "${snapshot.key}" failed: ${error.message}`);
    });
  }

  async function commitWithSnapshot(records, reason, options) {
    const snapshot = await captureConnectionSnapshot(reason, records.map((record) => record.key));
    try {
      const committed = await commitConnectionRecords(records, options);
      return { committed, snapshot };
    } catch (error) {
      if (error.rollbackErrors?.length) {
        // Do not destroy the last known configuration when recovery itself fails.
        error.recoverySnapshotId = snapshot?.key ?? null;
      } else {
        await discardConnectionSnapshot(snapshot);
      }
      throw error;
    }
  }

  function scopeConflicts(records, targetKeys = new Set(records.map((record) => record.key))) {
    const conflicts = [];
    for (const record of records) {
      const duplicate = records.find((other) => other.key !== record.key && other.serverName === record.serverName);
      if (duplicate) {
        conflicts.push({
          connectionKey: duplicate.key,
          name: duplicate.name,
          serverName: duplicate.serverName,
          binding: bindingForConnection(connectionScopes.snapshot().bindings, duplicate.key),
        });
      }
      for (const other of state.connections.values()) {
        if (targetKeys.has(other.key) || other.serverName !== record.serverName) continue;
        conflicts.push({
          connectionKey: other.key,
          name: other.name,
          serverName: other.serverName,
          binding: bindingForConnection(connectionScopes.snapshot().bindings, other.key),
        });
      }
    }
    return conflicts;
  }

  const scopeQueue = Symbol('scope-publication');

  /**
   * Scope metadata is committed before a new connection can become visible.
   * A failed Host/storage commit restores the prior scope revision. The scope
   * document contains no credentials, and OAuth Grant records are untouched.
   */
  function commitScopedWithSnapshot(...args) {
    // A scope rollback replaces the whole document. Keep unrelated scope
    // writers out until this commit or its rollback has finished.
    return queueConnectionAction(scopeQueue, () => publishScopedRecords(...args));
  }

  async function publishScopedRecords(records, reason, {
    scopeInput = {},
    scopeKeys = records.map((record) => record.key),
    caller,
    verifyReview,
    ...commitOptions
  } = {}) {
    // A scope edit can finish while an import holds the connection keys but
    // waits for scopeQueue. Recheck the reviewed bindings under both locks,
    // before publishing a change marker, scope, snapshot or Host entry.
    if (verifyReview) {
      // With memory-only credentials even a global overwrite can complete
      // without a table write. Check other Hosts before trusting local scope.
      domain.assertCurrent();
      verifyReview();
    }
    if (reason === 'import' || reason === 'configure') assertImportAllowed(records, caller);
    else assertToolMutationAllowed(records, caller);
    const target = validateScopeTarget(scopeInput);
    const keys = new Set(records.map((record) => record.key));
    const conflicts = scopeConflicts(records, keys);
    if (conflicts.length > 0) {
      throw new Error(t('同名 Server "{serverName}" 已由连接 "{name}" 管理；请复用该连接的作用域，不能静默覆盖', {
        serverName: conflicts[0].serverName,
        name: conflicts[0].name,
      }));
    }
    // Calls from older clients do not carry an explicit scope. Preserve an
    // existing binding during reauthorization/reconfiguration; a genuinely
    // new record still inherits the backward-compatible global default.
    const explicitScope = scopeInput?.scope !== undefined;
    const keysToAssign = explicitScope
      ? scopeKeys
      : scopeKeys.filter((key) => !state.connections.has(key));
    // A first registration has no published record for the workspace guard
    // to look up. Also protect the old client while replacing its binding.
    const scopedKeys = new Set(keysToAssign.filter(key =>
      target.scope === 'project' || !connectionScopes.binding(key).global));
    return whileProvisioning(restrictionTargets(records, undefined, { scopedKeys }), () =>
      commitScopeAndRecords(records, reason, commitOptions, keysToAssign, target), { durable: true });
  }

  async function commitScopeAndRecords(records, reason, commitOptions, keysToAssign, target) {
    const beforeRevision = connectionScopes.snapshot().revision;
    const scopeResult = await connectionScopes.assignMany(keysToAssign, target, { expectedRevision: beforeRevision });
    try {
      hostScopes.refresh();
      const result = await commitWithSnapshot(records, reason, commitOptions);
      return {
        ...result,
        scope: target,
        scopeRevision: connectionScopes.snapshot().revision,
        scopeRollbackRevision: scopeResult.changed ? scopeResult.previousRevision : null,
      };
    } catch (error) {
      if (scopeResult.changed) {
        try {
          await connectionScopes.rollback(beforeRevision, { expectedRevision: scopeResult.document.revision });
          hostScopes.refresh();
        } catch (rollbackError) {
          logger.error(`scope rollback revision=${beforeRevision} failed: ${rollbackError.message}`);
          error.scopeRollbackError = rollbackError;
        }
      }
      throw error;
    }
  }

  async function rollbackRestoredHostEntries(provisioned, removed, originals, error) {
    const failures = [];
    for (const record of [...removed].reverse()) {
      try {
        await provision(ctx, config, record, grantMap(), { failOnStartupError: false });
      } catch (error) {
        failures.push(error);
        logger.error(`snapshot removed-entry rollback "${record.key}" failed: ${error.message}`);
      }
    }
    return failures.concat(await rollbackProvisionedRecords(provisioned, originals, error));
  }

  /** 把一组目标 key 原子替换成快照状态；目标之外的连接完全不受影响。 */
  async function replaceConnectionSet(targetKeys, desiredRecords) {
    const keys = [...new Set(targetKeys.map(String))].sort();
    const keySet = new Set(keys);
    const desiredMap = new Map();
    for (const record of desiredRecords) {
      if (!keySet.has(record.key)) throw new Error(t('快照包含目标范围外连接 "{key}"', { key: record.key }));
      if (desiredMap.has(record.key)) throw new Error(t('快照包含重复连接 "{key}"', { key: record.key }));
      desiredMap.set(record.key, normalizeConnectionRecord({ ...record, updatedAt: Date.now() }, { t }));
    }
    const originals = new Map(keys.map((key) => [key, state.connections.get(key)]));
    const staged = [...desiredMap.values()];
    return whileProvisioning(restrictionTargets(staged, originals.values()),
      () => restoreStaged(staged, originals, desiredMap, keys), { durable: true });
  }

  async function restoreStaged(staged, originals, desiredMap, keys) {
    // Do not start a partial restore when one desired entry belongs to an active legacy plugin.
    for (const record of staged) assertProvisionAllowed(record);
    const provisioned = [];
    const removed = [];
    let activeRecord;

    try {
      for (const record of staged) {
        activeRecord = record;
        provisioned.push(record);
        await provisionUntilReady(record);
      }
      for (const key of keys) {
        if (desiredMap.has(key)) continue;
        const current = originals.get(key);
        if (!current) continue;
        activeRecord = current;
        removed.push(current);
        await remove(ctx, config, current);
      }
    } catch (error) {
      const rollbackErrors = await rollbackRestoredHostEntries(provisioned, removed, originals, error);
      const wrapped = new Error(t('快照恢复未完成，Host 条目已回滚: {error}', { error: error.message }), { cause: error });
      wrapped.connectionRecord = activeRecord;
      wrapped.rollbackErrors = rollbackErrors;
      throw wrapped;
    }

    try {
      for (const record of staged) await persistRecord(record);
      for (const key of keys) {
        if (!desiredMap.has(key)) await restorePersistedRecord(key, undefined);
      }
    } catch (error) {
      const rollbackErrors = await rollbackRestoredHostEntries(provisioned, removed, originals);
      for (const key of keys) {
        try {
          await restorePersistedRecord(key, originals.get(key));
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
          logger.error(`snapshot storage rollback "${key}" failed: ${rollbackError.message}`);
        }
      }
      const wrapped = new Error(t('快照恢复持久化失败，连接与 Host 条目已回滚'), { cause: error });
      wrapped.connectionRecord = activeRecord;
      wrapped.rollbackErrors = rollbackErrors;
      throw wrapped;
    }
    return staged;
  }

  async function upsertRecord(record, options) {
    return (await commitConnectionRecords([record], options))[0];
  }

  function grantFailure(record) {
    if (record.auth?.mode !== 'oauth') return null;
    const legacyConflict = legacyProvisionConflict(record);
    if (legacyConflict) {
      warnLegacyConflict(legacyConflict);
      return { ok: false, kind: 'conflict', serverKey: record.serverKey, serverName: record.serverName, message: legacyConflict.message, legacyConflict };
    }
    const grantKey = record.auth.grantKey;
    const entry = grantKey ? state.grants.get(grantKey) : null;
    if (!entry) return { ok: false, kind: 'auth', serverKey: record.serverKey, serverName: record.serverName, message: t('OAuth 授权缺失，请重新授权') };
    const clientSecretExpired = entry.grant.clientSecret && entry.grant.clientSecretExpiresAt > 0
      && entry.grant.clientSecretExpiresAt * 1000 <= Date.now();
    if (entry.needsReauth || clientSecretExpired) {
      return { ok: false, kind: 'auth', serverKey: record.serverKey, serverName: record.serverName, message: t('OAuth 授权已过期或刷新失败，请重新授权') };
    }
    if (entry.grant.accessTokenExpiresAt <= Date.now()) {
      return {
        ok: false,
        kind: 'refresh',
        serverKey: record.serverKey,
        serverName: record.serverName,
        message: entry.refreshPromise
          ? t('OAuth Access Token 已到期，正在自动刷新')
          : (entry.lastRefreshError
            ? t('OAuth 刷新暂时失败，正在自动重试：{error}', { error: entry.lastRefreshError })
            : t('OAuth 刷新暂时失败，正在自动重试')),
      };
    }
    return null;
  }

  function registeredStdioTools(record) {
    const hostTools = ctx.tools;
    const hasRegistrationView = supportsHostRegistrationView(hostTools);
    if (!hasRegistrationView && typeof hostTools?.schemas !== 'function') {
      return { supported: false, tools: [] };
    }
    const prefix = `mcp__${record.serverName}__`;
    const belongsToRecord = (name) => typeof name === 'string'
      && name.startsWith(prefix)
      && hostGovernance.inspect(name)?.target.serverName === record.serverName;
    try {
      const definitions = hasRegistrationView
        ? readHostRegisteredTools(hostTools, belongsToRecord, { t })
        : hostTools.schemas().filter((schema) => belongsToRecord(schema?.name));
      const tools = definitions.map((definition) => ({
        name: definition.name.slice(prefix.length),
        publicName: definition.name,
        title: definition.title || definition.name.slice(prefix.length),
        description: definition.description || '',
        inputSchema: definition.parameters ?? {},
      }));
      return { supported: true, tools };
    } catch (error) {
      logger.warn(`read registered tools for "${record.serverName}" failed: ${error.message}`);
      return { supported: true, tools: [], error };
    }
  }

  /**
   * 等待 Host 侧注册这个 stdio server 的工具。
   * 重建条目后 mcp-client 需要重新 spawn 并完成 initialize/tools-list；在此期间
   * "没有工具" 与 "启动失败" 无法区分，所以这里只做有界的轮询，不把它当作失败。
   */
  async function waitForStdioToolRegistration(record, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const registered = registeredStdioTools(record);
      if (registered.tools.length > 0 || Date.now() >= deadline) return registered;
      await new Promise((resolve) => { setTimeout(resolve, 250).unref?.(); });
    }
  }

  async function cacheLastSuccessfulTools(record, tools) {
    // A request may finish after disconnect/reconfigure. Never resurrect old metadata.
    if (state.connections.get(record.key) !== record || record.enabled === false) return null;
    const entry = createToolCatalogRecord(record, tools);
    state.toolCatalogCache.set(record.key, entry);
    if (config.persistSecrets) {
      try {
        state.toolCatalogCache.set(record.key, await toolCatalogStore.put(entry));
      } catch (error) {
        logger.warn(`persist tool catalog "${record.key}" failed: ${error.message}`);
      }
    }
    return state.toolCatalogCache.get(record.key);
  }

  async function deleteLastSuccessfulTools(key) {
    discoveryPlans.delete(key);
    connectionChecks.delete(key);
    state.toolViews.delete(key);
    state.toolCatalogCache.delete(key);
    if (config.persistSecrets) {
      await toolCatalogStore.delete(key).catch((error) => {
        logger.warn(`delete tool catalog "${key}" failed: ${error.message}`);
      });
    }
  }

  function cachedToolsForRecord(record) {
    const entry = state.toolCatalogCache.get(record.key);
    if (!entry
        || entry.connectorId !== record.connectorId
        || entry.serverName !== record.serverName
        || entry.connectionSignature !== connectionToolCacheSignature(record)) return null;
    return { entry, ...toolCatalogCacheView(entry) };
  }

  // Model-facing management tools may not grant themselves access by changing
  // an existing connection, its scope or its governance rules.
  const panelRequired = () => ({ ok: false, message: t('涉及会话允许列表，请在连接器面板管理') });
  const visibilityIssue = () => t('配置已保存，部分活跃会话的工具可见性尚未同步。调用仍按当前权限检查，请重试同步。');
  function withInjectionWarnings(save) {
    return async (...args) => {
      const { result, lockCleanupFailed } = await domain.trackLockCleanup(() => save(...args));
      if (!lockCleanupFailed) return result;
      return {
        ...result,
        message: result.ok
          ? t('写锁清理异常，权限已保存并生效。若后续保存受阻，请检查共享存储的 Host。')
          : result.message + ' ' + t('写锁清理异常，请检查共享存储的 Host。'),
        detail: { ...result.detail, lockCleanupFailed },
      };
    };
  }
  function pendingVisibilityResult(record, detail = {}) {
    return {
      ok: false, message: visibilityIssue(),
      detail: { key: record.key, injectionMode: record.injectionMode, saved: true, visibilityPending: true, ...detail },
    };
  }
  function withBatchVisibility(records, result) {
    // Import and restore have already committed. Keep their success events
    // and receipt so clients can retry visibility without replaying the batch.
    const visibilityPendingKeys = records.filter(hostSessionInjection.visibilityPending).map(record => record.key);
    if (!visibilityPendingKeys.length) return result;
    return {
      ...result,
      message: result.message + '\n' + t('部分活跃会话的工具可见性尚未同步。调用仍按当前权限检查，请在“已安装”中点击“重试同步”。'),
      detail: { ...result.detail, saved: true, visibilityPending: true, visibilityPendingKeys },
    };
  }
  function restrictedKey(key) {
    const record = state.connections.get(key);
    return unreadableKeys.has(key) || Boolean(record && (requiresSessionAllowlist(record) || pendingAccess(record)));
  }

  function assertToolMutationAllowed(records, caller) {
    if (caller?.fromTool && records.some(record => restrictedKey(record.key))) throw new Error(panelRequired().message);
  }

  const memoryPolicyError = () => t('此连接已有本机配置。请先开启持久化，再更改长期会话权限');
  function assertImportAllowed(records, caller) {
    assertToolMutationAllowed(records, caller);
    for (const record of records) {
      // Portable restrictions intentionally start empty. Overwriting an
      // existing key therefore changes access even when the mode is the same.
      if (!requiresSessionAllowlist(record)) continue;
      if (!config.persistSecrets && storedKeys.has(record.key)) throw new Error(memoryPolicyError());
      if (state.connections.has(record.key) && caller?.owner !== true) throw new Error(panelRequired().message);
    }
  }

  function protectedSnapshot(snapshot) {
    return snapshot.records.some(requiresSessionAllowlist)
      || snapshot.targetKeys.some(restrictedKey);
  }

  // Only the Host execution context can narrow model-facing discovery. The
  // workspaceId argument is an additional filter, never proof of membership.
  function pendingAccess(record) {
    const stale = domain.blocked();
    return !policiesReady || connectionReadFailed || !stale || [...stale, ...pendingRestrictions].some(r =>
      r.key === record.key || r.serverName === record.serverName);
  }

  function visibleToCaller(record, caller) {
    if (!caller?.fromTool) return true;
    if (pendingAccess(record)) return false;
    if (!requiresSessionAllowlist(record)) return true;
    return isSessionAllowed(record, caller.agent)
      && connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceIdForAgent(caller.agent));
  }

  // A batch may outlive its connection, workspace binding or session grant.
  // The record object is replaced on every committed change, even if an
  // endpoint or allowlist later returns to the same value.
  function discoveryCurrent(record, workspaceId, caller, scoped = Boolean(workspaceId)) {
    return !discoveryDisposed && state.connections.get(record.key) === record
      && record.enabled !== false && visibleToCaller(record, caller)
      && (!scoped || connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceId));
  }

  const discoveryChanged = () => ({ ok: false, message: t('连接已变更，请重新读取工具') });

  // Check at the transport boundary too, including redirect hops, retries,
  // SSE requests and subsequent tools/list pages.
  function discoveryFetch(allowed) {
    const send = globalThis.fetch;
    return (...args) => {
      if (!allowed()) throw new Error(discoveryChanged().message);
      return send(...args);
    };
  }

  async function requestTools(record, allowed, versions) {
    let request = toolRequests.get(record);
    if (!request) {
      // Keep shared discovery alive only while a current caller needs it.
      // Each caller must independently recheck access before using the result.
      const receipt = smartRuntime?.beginDiscovery(record);
      request = { callers: new Set([allowed]), version: reconnectVersions.get(record) };
      toolRequests.set(record, request);
      const needed = () => toolRequests.get(record) === request && [...request.callers].some(check => check());
      request.promise = listMcpTools(record, {
        timeoutMs: config.requestTimeoutMs, grants: grantMap(), fetchImpl: discoveryFetch(needed),
      }).then(listed => {
        if (needed()) smartRuntime?.completeDiscovery(receipt, listed.tools);
        return listed;
      });
    } else request.callers.add(allowed);
    // A scheduled pass may join a request issued before the reconnect.
    // All callers must use the original request's version, even in a batch.
    versions.set(record, request.version);
    try {
      const listed = await request.promise;
      return toolRequests.get(record) === request ? listed : null;
    } catch (error) {
      if (toolRequests.get(record) !== request) return null;
      throw error;
    } finally {
      request.callers.delete(allowed);
      if (!request.callers.size && toolRequests.get(record) === request) toolRequests.delete(record);
    }
  }

  function toolsForCaller(record, tools, caller) {
    if (!caller?.fromTool || !requiresSessionAllowlist(record)) return tools;
    return tools.filter((tool) => {
      const name = tool.publicName || publicToolName(record.serverName, tool.name);
      const resolved = hostGovernance.inspect(name);
      return resolved?.target.serverName === record.serverName && resolved?.policy.effect === 'allow';
    });
  }

  function managementToolRecords(workspaceId, caller) {
    // Management searches without an explicit workspace cover the entire profile.
    const records = workspaceId ? explorerRecords(workspaceId)
      : [...state.connections.values()].filter((record) => record.enabled !== false);
    return records.filter((record) => visibleToCaller(record, caller));
  }

  function cachedToolEntries(records, connectionKey, caller) {
    const entries = [];
    for (const record of records) {
      if (connectionKey && record.key !== connectionKey) continue;
      const cached = cachedToolsForRecord(record);
      if (cached) entries.push({ ...cached.entry, tools: toolsForCaller(record, cached.entry.tools, caller) });
    }
    return entries;
  }

  function explorerRecords(workspaceId) {
    // Unlike the legacy management overview, no Workspace means global-only.
    return [...state.connections.values()].filter((record) => record.enabled !== false
      && connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceId));
  }

  function explorerConnection(record) {
    const view = state.toolViews.get(record.key);
    const server = view?.record === record ? view.server : null;
    const cache = cachedToolsForRecord(record);
    const plan = discoveryPlans.get(record.key);
    const currentPlan = plan?.record === record ? plan : null;
    const check = connectionChecks.get(record.key);
    const failure = grantFailure(record);
    const diagnostic = failure ? healthSummary(record.connectorId, [record], [failure]).diagnostic
      : check?.record === record && !check.summary.diagnostic.legacyConflict ? check.summary.diagnostic : null;
    const discoveryDiagnostic = server ? discoveryHealth(record.connectorId, [record], [server], view.at).diagnostic : null;
    const status = !server ? 'pending' : server.unknown ? 'unknown' : server.ok ? 'success' : 'failed';
    return {
      connectionKey: record.key, connectionName: record.name, connectorId: record.connectorId,
      connectorName: state.merged.find((item) => item.id === record.connectorId)?.name || record.name,
      serverName: record.serverName, transport: record.transport, status,
      checkedAt: view?.record === record ? view.at : null,
      observedAt: cache?.observedAt || null, stale: cache?.stale || false,
      toolCount: cache?.entry.tools.length || 0, cacheTruncated: cache?.entry.truncated === true,
      diagnostic, discoveryDiagnostic, nextDiscoveryAt: currentPlan?.nextAt ?? null,
      retryReason: currentPlan?.reason || null,
    };
  }

  function readinessResults(records, validationResults = []) {
    return records.map((record, index) => {
      const validated = validationResults[index];
      return {
        ...(validated ?? {}),
        ok: true,
        kind: 'connected',
        serverKey: record.serverKey,
        serverName: record.serverName,
        message: record.transport === 'stdio'
          ? t('Host 已完成 stdio MCP 初始化与首次工具同步')
          : validated?.message,
      };
    });
  }

  function connectionSetupFailure(error, prefix = t('连接失败'), outcome = t('未保存连接，请修正后重试')) {
    const record = error?.connectionRecord;
    const conflict = error?.legacyConflict ?? error?.cause?.legacyConflict;
    if (conflict) return { ok: false, message: conflict.message, detail: { kind: 'plugin-conflict', pluginId: conflict.pluginId, serverName: conflict.serverName, legacyConflict: conflict } };
    const classified = classifyConnectionError(error, { transport: record?.transport, t });
    const cleanupPending = startupTimeouts.has(error?.cause);
    return {
      ok: false,
      message: t('{prefix}：{message}。{outcome}。', {
        prefix,
        message: cleanupPending ? error.cause.message : classified.message,
        outcome: cleanupPending ? t('宿主仍在清理或恢复连接，请稍后核对连接状态') : outcome,
      }),
      detail: {
        kind: classified.kind,
        ...(cleanupPending && { cleanupPending: true }),
        serverKey: record?.serverKey,
        serverName: record?.serverName,
        ...(classified.code ? { code: classified.code } : {}),
        ...(classified.exitCode !== undefined ? { exitCode: classified.exitCode } : {}),
      },
    };
  }

  function healthSummary(connectorId, records, results, checkedAt = Date.now(), previous = state.health.get(connectorId) ?? null) {
    const summary = buildHealthSummary({ connectorId, records, results, checkedAt, previous, t });
    const first = summary.diagnostic.legacyConflict;
    if (first && results.length > 1) {
      const samePlugin = results.map((item) => item.legacyConflict).filter((conflict) => conflict?.pluginId === first.pluginId);
      const [group] = summarizeLegacyConflicts(samePlugin).conflicts;
      summary.diagnostic.legacyConflict = { ...first, ...group };
    }
    return summary;
  }

  function connectorHealth(connectorId) {
    const records = [...state.connections.values()].filter((record) => record.connectorId === connectorId);
    if (records.length === 0) return healthSummary(connectorId, records, [], null);
    const inspectable = records.filter((record) => record.enabled !== false || legacyMigrationNeedsReauth(record));
    if (!inspectable.length) return healthSummary(connectorId, records, [], null);
    const immediateFailures = inspectable.map(grantFailure).filter(Boolean);
    if (immediateFailures.length > 0) return healthSummary(connectorId, records, immediateFailures, Date.now());
    const cached = state.health.get(connectorId);
    if (cached?.diagnostic.legacyConflict) return observedHealth(connectorId, records);
    return cached ?? healthSummary(connectorId, records, [], null);
  }

  function observedHealth(connectorId, records, previous = state.health.get(connectorId) ?? null) {
    const enabled = records.filter((record) => record.enabled !== false);
    const checks = enabled.map((record) => {
      const check = connectionChecks.get(record.key);
      return check?.record === record && !check.summary.diagnostic.legacyConflict ? check : null;
    });
    const results = enabled.map((record, index) => grantFailure(record) ?? checks[index]?.summary.results[0] ?? {
      ok: true, kind: 'managed', code: 'not-checked', serverKey: record.serverKey, serverName: record.serverName,
      message: t('已保存配置，但本进程尚未观察到可用性检查结果'),
    });
    const checkedAt = checks.some(Boolean) ? Math.max(...checks.filter(Boolean).map((check) => check.at)) : null;
    return healthSummary(connectorId, records, results, checkedAt, previous);
  }

  function discoveryHealth(connectorId, records, servers, checkedAt = Date.now()) {
    return buildHealthSummary({ connectorId, records, checkedAt, t, results: servers.map((server) => ({
      ok: server.ok || server.unknown, kind: server.unknown ? 'managed' : server.ok ? 'connected' : server.errorKind ?? 'network',
      serverKey: server.serverKey, serverName: server.serverName, code: server.diagnosticCode,
      stage: server.errorStage === 'tool-discovery' || server.ok ? 'tool-discovery' : undefined, message: server.error, legacyConflict: server.legacyConflict,
    })) });
  }

  function cacheHealth(connectorId, records, results) {
    const now = Date.now();
    const previous = state.health.get(connectorId) ?? null;
    for (const record of records) {
      if (state.connections.get(record.key) !== record || record.enabled === false) continue;
      const result = results.find((item) => item.serverName === record.serverName)
        ?? results.find((item) => item.serverKey === record.serverKey);
      if (!result) continue;
      const at = result.checkedAt ?? now;
      const prior = connectionChecks.get(record.key);
      // With millisecond clocks, a tied discovery observation must also yield to
      // an explicit check already recorded while tools/list was in flight.
      if (prior?.record === record && (prior.at > at || (prior.at === at && result.checkedAt !== undefined))) continue;
      const summary = buildHealthSummary({
        connectorId, records: [record], results: [result], checkedAt: at, t,
        previous: prior?.record === record ? prior.summary : previous,
      });
      connectionChecks.set(record.key, { record, summary, at });
    }
    // Scoped checks merge only their records; other connections keep their own observations.
    state.health.set(connectorId, observedHealth(connectorId, [...state.connections.values()].filter((record) => record.connectorId === connectorId), previous));
    return observedHealth(connectorId, records, previous);
  }

  function resolveCredentialValues(connector, params = {}) {
    const raw = params.credentialValues && typeof params.credentialValues === 'object' && !Array.isArray(params.credentialValues)
      ? params.credentialValues
      : {};
    const values = {};
    const fields = connector.auth.credentialFields ?? [];
    for (const [index, field] of fields.entries()) {
      let value = raw[field.key];
      // 兼容旧调用方：单一/首个凭据仍可通过 bearerToken 或 apiKeyValue 传入。
      if ((value === undefined || value === '') && (field.key === 'credential' || index === 0)) {
        value = connector.auth.mode === 'bearer' ? params.bearerToken : params.apiKeyValue;
      }
      if (field.required && (value === undefined || String(value).trim() === '')) {
        throw new Error(t('{label} 必填', { label: field.label }));
      }
      if (value !== undefined && String(value) !== '') values[field.key] = String(value);
    }
    return values;
  }

  function bindStdioCredentials(server, credentialValues) {
    const env = { ...(server.env ?? {}) };
    for (const [envName, credentialKey] of Object.entries(server.credentialBindings ?? {})) {
      const value = credentialValues[credentialKey];
      if (value !== undefined && value !== '') env[envName] = value;
    }
    return env;
  }

  function bindHeaderCredentials(server, values) {
    const headers = { ...(server.headers ?? {}) };
    for (const [name, key] of Object.entries(server.headerCredentialBindings ?? {})) {
      const value = values[key];
      if (value === undefined || value === '') continue;
      // Reject before networking; never echo the supplied credential in an error.
      if (/[^\x20-\x7e\x80-\xff]/.test(value)) throw new Error('Invalid credential header value');
      headers[name] = value;
    }
    return headers;
  }

  /* ───────────────────────── OAuth Grant 共享 ───────────────────────── */

  function canonicalIssuer(value) {
    try {
      const url = new URL(value);
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
      return String(value ?? '').replace(/\/+$/, '');
    }
  }

  function oauthResourceOrigins(connector) {
    return [...new Set((connector.servers ?? []).map((server) => {
      try { return new URL(server.oauthResource ?? server.url).origin; } catch { return ''; }
    }).filter(Boolean))].sort();
  }

  function oauthSharingConnectors(connector) {
    if (connector.auth?.grantSharing !== 'issuer' || !connector.auth.issuer) return [connector];
    const issuer = canonicalIssuer(connector.auth.issuer);
    const resourceOrigins = new Set(oauthResourceOrigins(connector));
    const matches = state.merged.filter((candidate) => (
      candidate.published !== false
      && candidate.auth?.mode === 'oauth2-pkce'
      && candidate.auth.grantSharing === 'issuer'
      && canonicalIssuer(candidate.auth.issuer) === issuer
      && candidate.auth.scope === connector.auth.scope
      && candidate.auth.tokenEndpointAuthMethod === connector.auth.tokenEndpointAuthMethod
      // 防止同 issuer 的第三方描述把共享 Bearer Token 聚合到其他资源域名。
      && oauthResourceOrigins(candidate).every((origin) => resourceOrigins.has(origin))
    ));
    // 授权请求的 resource 必须优先使用用户点击的卡片；其余同组 Server 只用于识别共享范围。
    return [connector, ...matches.filter((candidate) => candidate.id !== connector.id)];
  }

  function oauthSharingKey(connector) {
    if (connector.auth?.grantSharing !== 'issuer' || !connector.auth.issuer) return `connector:${connector.id}`;
    return `issuer:${config.account}:${canonicalIssuer(connector.auth.issuer)}:${connector.auth.scope}:${connector.auth.tokenEndpointAuthMethod}:${oauthResourceOrigins(connector).join(',')}`;
  }

  // Share the login, never another request's approval, target set or result.
  // A failed or cancelled attachment must not reject the next caller's task.
  async function queueOAuthConnect(connector, onStage, connect) {
    const key = oauthSharingKey(connector);
    let group = state.oauthConnects.get(key);
    if (group && onStage) return { ok: false, message: t('已有连接请求正在处理，请等待该请求完成。') };
    if (!group) {
      group = { tail: Promise.resolve() };
      state.oauthConnects.set(key, group);
    }
    const task = group.tail.then(() => connect(group));
    const tail = task.catch(() => {});
    group.tail = tail;
    try { return await task; }
    finally { if (group.tail === tail) state.oauthConnects.delete(key); }
  }

  function restrictedOAuthCard(connector) {
    return connector.servers.some(server => restrictedKey(`${connector.id}-${server.serverKey}`));
  }

  function canRenewSharedRecord(key) {
    const current = state.connections.get(key);
    return current?.auth?.mode === 'oauth' && current.enabled !== false && !restrictedKey(key);
  }

  function oauthAuthorizationDescriptor(connector, sharingConnectors) {
    if (sharingConnectors.length === 1) return connector;
    const seen = new Set();
    const servers = [];
    for (const candidate of sharingConnectors) {
      for (const server of candidate.servers) {
        if (!server.url) continue;
        if (seen.has(server.url)) continue;
        seen.add(server.url);
        servers.push({ ...server, serverKey: `${candidate.id}:${server.serverKey}` });
      }
    }
    return { ...connector, servers };
  }

  function oauthRecordsFor(connectors, authorizedResources, grantKey) {
    const granted = new Set(authorizedResources);
    const now = Date.now();
    const records = [];
    for (const connector of connectors) {
      for (const server of connector.servers.filter((candidate) => granted.has(candidate.oauthResource ?? candidate.url))) {
        records.push({
          key: `${connector.id}-${server.serverKey}`,
          connectorId: connector.id,
          kind: 'oauth',
          name: connector.servers.length > 1 ? `${connector.name}·${server.serverKey}` : connector.name,
          serverKey: server.serverKey,
          transport: server.transport,
          url: server.url,
          command: server.command,
          args: server.args,
          env: server.env,
          oauthTokenEnv: server.oauthTokenEnv,
          cwd: server.cwd,
          serverName: server.serverName,
          headers: server.headers,
          auth: { mode: 'oauth', grantKey },
          enabled: true,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    return records;
  }

  function ensureConnectorAuthorized(connector, records) {
    if (!records.some(record => record.connectorId === connector.id)) {
      throw new Error(t('本次授权未包含连接器所需的 MCP 资源：{missing}', { missing: connector.id }));
    }
  }

  function grantCoversTarget(grant, connector) {
    return connector.servers.some(server =>
      grant.authorizedResources.includes(server.oauthResource ?? server.url));
  }

  async function findReusableSharedGrant(connector) {
    if (connector.auth?.grantSharing !== 'issuer' || !connector.auth.issuer) return null;
    const issuer = canonicalIssuer(connector.auth.issuer);
    let retiring = false;
    for (const [grantKey, entry] of state.grants) {
      const grant = entry.grant;
      if (legacyOwnsGrant(grantKey)
          || grant.account !== config.account
          || grant.scope !== connector.auth.scope
          || (grant.tokenEndpointAuthMethod ?? 'none') !== connector.auth.tokenEndpointAuthMethod
          || canonicalIssuer(grant.issuer) !== issuer || !grantCoversTarget(grant, connector)) continue;
      if (entry.retiring) { retiring = true; continue; }
      if (entry.needsReauth) continue;

      if (grant.accessTokenExpiresAt <= Date.now()) {
        try {
          await refreshGrantWithRecovery(grantKey, 'shared-connect');
        } catch (error) {
          if (error.refreshFailure?.kind === 'transient') {
            return { temporaryFailure: error.refreshFailure };
          }
          continue;
        }
      }
      if (grantCoversTarget(entry.grant, connector)) return { grantKey, entry };
    }
    return retiring ? { retiring: true } : null;
  }

  async function qccHistoryPermitted(record) {
    try {
      await listMcpTools(record, { grants: grantMap(), timeoutMs: config.requestTimeoutMs, retryCount: 0 });
      return true;
    } catch (error) {
      if (error instanceof McpHttpError && error.rpcCode === 300012) return false;
      error.connectionRecord = record;
      throw error;
    }
  }

  // Connector membership and credential rotation share a single journal row.
  // Only edit membership on the latest row. Never keep this lock across a
  // browser flow, connection queue, snapshot, or Host startup.
  function editGrantConnectors(grantKey, entry, edit) {
    return grantStore.withRefreshLock(grantKey, async () => {
      const current = await currentGrant(grantKey, entry);
      if (current.legacySource?.pending) throw new Error(t('连接配置已变化，请重新检查后重试'));
      const previous = entry.grant;
      entry.grant = current;
      const connectorIds = edit(current, previous);
      if (!connectorIds) return false;
      const next = { ...current, connectorIds, updatedAt: Date.now() };
      entry.grant = config.persistSecrets ? await grantStore.put(next) : next;
      entry.unpublishedFrom = null;
      return true;
    });
  }

  async function attachConnectorsToGrant(grantKey, entry, connectors, request) {
    const { connector, caller, signal, scopeInput } = request;
    const authorized = oauthRecordsFor(connectors, entry.grant.authorizedResources, grantKey);
    const conflicts = new Map(legacyConflictsForServers(authorized).map(conflict => [conflict.serverName, conflict]));
    for (const conflict of conflicts.values()) warnLegacyConflict(conflict);
    const records = authorized.filter(record => !conflicts.has(record.serverName));
    if (!records.some(record => record.connectorId === connector.id)) {
      const blocked = authorized.find(record => record.connectorId === connector.id && conflicts.has(record.serverName));
      if (blocked) throw legacyConflictError(blocked, conflicts.get(blocked.serverName));
      ensureConnectorAuthorized(connector, records);
    }
    let qccServices;
    if (connector.id === 'qcc-company') {
      const company = connectors.find(item => item.id === 'qcc-company');
      const history = company?.servers.find(server => server.serverKey === 'history'
        && server.url === 'https://agent.qcc.com/mcp/history/stream');
      if (history && !conflicts.has(history.serverName)) {
        const index = records.findIndex(record => record.connectorId === company.id && record.serverKey === history.serverKey);
        const available = index >= 0 && await qccHistoryPermitted(records[index]);
        if (!available) {
          if (index >= 0) records.splice(index, 1);
          ensureConnectorAuthorized(connector, records);
          const previousHistory = state.connections.get('qcc-company-history');
          if (previousHistory) {
            // Read policy from the current record inside the queue.
            const { injectionMode, sessionAllowlist, ...historyConfig } = previousHistory;
            records.push({ ...historyConfig, enabled: false, auth: { mode: 'oauth', grantKey } });
          }
        }
        qccServices = { history: available ? 'available' : index < 0 ? 'not-granted' : 'denied',
          count: records.filter(record => record.connectorId === company.id && record.enabled !== false).length };
      }
    }
    const keys = records.map(record => record.key);
    // An OAuth card can have several services backed by one credential.
    // Hold their queues while rechecking the tool caller after browser I/O.
    if (caller?.fromTool) keys.push(...connector.servers.map(server => `${connector.id}-${server.serverKey}`));
    return queueConnectionKeys(keys, () => withGrantReferences([grantKey], async () => {
      signal?.throwIfAborted();
      if (caller?.fromTool && restrictedOAuthCard(connector)) throw new Error(panelRequired().message);
      if (records.some(record => unreadableConnection(record.key))) throw new Error(unreadableConnectionMessage());
      if (state.grants.get(grantKey) !== entry || entry.needsReauth ||
          records.some(record => record.connectorId !== connector.id && !canRenewSharedRecord(record.key))) {
        throw new Error(t('连接配置已变化，请重新检查后重试'));
      }
      const added = new Set();
      let adopted = false;
      function editMembership(edit) {
        return editGrantConnectors(grantKey, entry, (current, previous) => {
          adopted ||= current.accessToken !== previous.accessToken;
          return edit(current);
        });
      }
      function checkCoverage(current) {
        const allowed = new Set(oauthRecordsFor(connectors, current.authorizedResources, grantKey).map(row => row.key));
        if (entry.needsReauth || current.accessTokenExpiresAt <= Date.now()
            || records.some(row => row.enabled !== false && !allowed.has(row.key))) {
          throw new Error(t('连接配置已变化，请重新检查后重试'));
        }
      }
      let scoped;
      try {
        await editMembership(current => {
          checkCoverage(current);
          for (const { connectorId } of records) if (!current.connectorIds.includes(connectorId)) added.add(connectorId);
          return added.size ? [...current.connectorIds, ...added] : null;
        });
        signal?.throwIfAborted();
        const mountingToken = entry.grant.accessToken;
        scoped = await commitScopedWithSnapshot(records, 'oauth-connect', {
          scopeInput, caller,
          scopeKeys: records.filter(record => record.connectorId === connector.id).map(record => record.key),
          // Refresh only updates published connections. Close the gap for a
          // client started with the previous token before its row was visible.
          async reconcileGrant(staged) {
            await editMembership(checkCoverage);
            const latest = entry.grant.accessToken;
            if (latest === mountingToken) return;
            for (const row of staged) {
              if (row.enabled !== false) await provisionUntilReady(row);
            }
            await editMembership(checkCoverage);
            if (entry.grant.accessToken !== latest) throw new Error(t('连接配置已变化，请重新检查后重试'));
          },
        });
      } catch (error) {
        if (added.size) await editMembership(current => {
          for (const row of state.connections.values()) {
            if (row.auth?.grantKey === grantKey) added.delete(row.connectorId);
          }
          return added.size ? current.connectorIds.filter(id => !added.has(id)) : null;
        }).catch(() => {
          logger.error(`shared grant membership rollback ${grantKey} failed`);
        });
        throw error;
      } finally {
        // Adoption can invalidate the old clients even when this attachment
        // was rejected. Update only still-authorized peers outside the lock.
        if (adopted && !entry.needsReauth && !legacyOwnsGrant(grantKey) && entry.grant.accessTokenExpiresAt > Date.now()) {
          await refreshGrantClients(grantKey, row => {
            if (!canRenewSharedRecord(row.key) || scoped?.committed.some(item => item.key === row.key)) return false;
            const card = state.merged.find(item => item.id === row.connectorId);
            const server = card?.servers.find(item => item.serverKey === row.serverKey && item.url === row.url);
            return entry.grant.authorizedResources.includes(server?.oauthResource ?? row.url);
          });
          if (!scoped) scheduleRefresh(grantKey);
        }
      }
      for (const target of connectors) {
        const own = scoped.committed.filter(record => record.connectorId === target.id && record.enabled !== false);
        if (own.length > 0) cacheHealth(target.id, own, readinessResults(own));
      }
      scheduleRefresh(grantKey);
      return { ...scoped, qccServices };
    }));
  }

  /**
   * v0.2.22 及更早版本会让四张企查查卡片分别保存动态客户端和 Grant。
   * 新版升级时把同 issuer、同资源域且授权范围完整的历史记录归并为一组，
   * 这样启动只刷新一个 refresh token，之后任意一张卡片重新授权也会修复整组。
   */
  async function consolidatePersistedSharedGrants() {
    const groups = new Map();
    for (const record of state.connections.values()) {
      if (record.auth?.mode !== 'oauth' || !record.auth.grantKey) continue;
      // A restart must not undo the decision to leave a protected peer alone.
      if (record.enabled === false || requiresSessionAllowlist(record)) continue;
      const connector = state.merged.find((item) => item.id === record.connectorId);
      if (connector?.auth?.grantSharing !== 'issuer') continue;
      const groupKey = oauthSharingKey(connector);
      const group = groups.get(groupKey) ?? { records: [], grantKeys: new Set() };
      group.records.push(record);
      group.grantKeys.add(record.auth.grantKey);
      groups.set(groupKey, group);
    }

    let consolidated = 0;
    for (const group of groups.values()) {
      if (group.grantKeys.size <= 1 || [...group.grantKeys].some(legacyOwnsGrant)) continue;
      const requiredResources = new Set(group.records.map((record) => record.url).filter(Boolean));
      const candidates = [...group.grantKeys]
        .map((key) => [key, state.grants.get(key)])
        .filter(([, entry]) => entry
          && [...requiredResources].every((resource) => entry.grant.authorizedResources.includes(resource)))
        .sort((left, right) => (
          (right[1].grant.updatedAt ?? 0) - (left[1].grant.updatedAt ?? 0)
          || (right[1].grant.accessTokenExpiresAt ?? 0) - (left[1].grant.accessTokenExpiresAt ?? 0)
        ));
      if (candidates.length === 0) continue;

      // Do not retire three recoverable historical grants in favour of a newer
      // but already-revoked refresh token. Validate expired candidates in
      // recency order and only consolidate after one grant is demonstrably
      // usable. If none is usable, preserve every grant so one subsequent
      // authorization can replace the group without destroying recovery data.
      let winnerCandidate;
      for (const candidate of candidates) {
        const [candidateKey, candidateEntry] = candidate;
        if (candidateEntry.needsReauth) continue;
        if (candidateEntry.grant.accessTokenExpiresAt <= Date.now()) {
          try {
            await refreshGrantWithRecovery(candidateKey, 'startup-consolidation');
          } catch {
            continue;
          }
        }
        winnerCandidate = candidate;
        break;
      }
      if (winnerCandidate === undefined) {
        logger.warn(`preserved ${group.grantKeys.size} historical issuer-shared OAuth grants because none could be refreshed`);
        continue;
      }

      const [winnerKey, winnerEntry] = winnerCandidate;
      const covered = await editGrantConnectors(winnerKey, winnerEntry, current => {
        if (current.accessTokenExpiresAt <= Date.now()
            || ![...requiredResources].every(resource => current.authorizedResources.includes(resource))) return null;
        return [...new Set([...current.connectorIds, ...group.records.map(record => record.connectorId)])];
      });
      if (!covered) continue;

      for (const record of group.records) {
        if (record.auth.grantKey === winnerKey) continue;
        const next = { ...record, auth: { ...record.auth, grantKey: winnerKey }, updatedAt: Date.now() };
        const persisted = await saveConnection(next);
        state.connections.set(record.key, persisted);
      }
      for (const losingKey of group.grantKeys) {
        if (losingKey !== winnerKey) await retireGrantIfUnused(losingKey);
      }
      consolidated += group.grantKeys.size - 1;
      logger.info(`consolidated ${group.grantKeys.size} issuer-shared OAuth grants into ${winnerKey}`);
    }
    return consolidated;
  }

  function hostPublicToolNames() {
    const hostTools = ctx.tools;
    try {
      if (supportsHostRegistrationView(hostTools)) return new Set(readHostToolNames(hostTools, { t }));
      if (typeof hostTools?.schemas !== 'function') return new Set();
      return new Set(hostTools.schemas().map((schema) => schema?.name).filter((toolName) => typeof toolName === 'string'));
    } catch (error) {
      logger.warn(`read Host tools for governance failed: ${error.message}`);
      return new Set();
    }
  }

  function policyTargetRecords(mutation) {
    return [...state.connections.values()].filter((record) => (
      record.connectorId === mutation.connectorId
      && (mutation.scope === 'connection' || record.serverName === mutation.serverName)
    ));
  }

  function validatePolicyMutation(input, caller) {
    const mutation = normalizeGovernanceMutation(input);
    const records = policyTargetRecords(mutation);
    assertToolMutationAllowed(records, caller);
    if (records.length === 0) {
      throw new Error(mutation.scope === 'connection'
        ? t('连接 "{connectorId}" 不存在', { connectorId: mutation.connectorId })
        : t('Server "{serverName}" 不存在或不属于连接 "{connectorId}"', {
          serverName: mutation.serverName,
          connectorId: mutation.connectorId,
        }));
    }
    const capabilities = hostGovernance.capabilities();
    if (mutation.effect === 'deny' && !capabilities.executionGuard) {
      throw new Error(t('当前 DSH Host 不支持 tools.guard，拒绝保存仅隐藏 UI、无法真实拦截执行的 deny 策略；请升级 Host'));
    }
    return mutation;
  }

  function observedPolicyTargets() {
    const names = hostPublicToolNames();
    const targets = [];
    for (const publicName of names) {
      const resolved = hostGovernance.inspect(publicName);
      if (resolved) targets.push(resolved.target);
    }
    return targets;
  }

  function policyImpact(beforeRules, afterRules) {
    const targets = observedPolicyTargets();
    const changes = [];
    for (const target of targets) {
      const before = resolveGovernancePolicy(target, beforeRules);
      const after = resolveGovernancePolicy(target, afterRules);
      if (before.effect === after.effect && before.source === after.source) continue;
      changes.push({
        connectorId: target.connectorId,
        serverName: target.serverName,
        publicName: target.publicName,
        before: before.effect,
        after: after.effect,
        source: after.source,
        sourceLabel: after.sourceLabel,
      });
    }
    return {
      observedToolCount: targets.length,
      changedToolCount: changes.length,
      newlyDenied: changes.filter((change) => change.before !== 'deny' && change.after === 'deny').length,
      newlyAllowed: changes.filter((change) => change.before === 'deny' && change.after !== 'deny').length,
      changes: changes.slice(0, 50),
    };
  }

  function directPolicyEffect(scope, connectorId, serverName, toolName, publicName) {
    return governancePolicies.snapshot().rules.find((rule) => (
      rule.scope === scope
      && rule.connectorId === connectorId
      && (scope === 'connection' || rule.serverName === serverName)
      && (scope !== 'tool' || rule.toolName === toolName || (publicName && rule.publicName === publicName))
    ))?.effect ?? 'inherit';
  }

  function decorateToolPolicy(record, tool, observedNames = hostPublicToolNames()) {
    const publicName = tool.publicName || publicToolName(record.serverName, tool.name);
    const observed = observedNames.has(publicName);
    const resolved = resolveGovernancePolicy({
      connectorId: record.connectorId,
      serverName: record.serverName,
      toolName: tool.name,
      publicName,
      connectionEnabled: record.enabled !== false,
    }, governancePolicies.snapshot().rules);
    return {
      ...tool,
      publicName,
      policy: {
        configuredEffect: directPolicyEffect('tool', record.connectorId, record.serverName, tool.name, publicName),
        desiredEffect: resolved.effect,
        source: resolved.source,
        sourceLabel: resolved.sourceLabel,
        observed,
        finalState: observed ? (resolved.effect === 'deny' ? 'denied' : 'allowed') : 'unknown',
        enforced: observed && (resolved.effect !== 'deny' || hostGovernance.capabilities().executionGuard),
      },
    };
  }

  function serverPolicy(record) {
    const resolved = resolveGovernancePolicy({
      connectorId: record.connectorId,
      serverName: record.serverName,
      connectionEnabled: record.enabled !== false,
    }, governancePolicies.snapshot().rules);
    return {
      configuredEffect: directPolicyEffect('server', record.connectorId, record.serverName),
      desiredEffect: resolved.effect,
      source: resolved.source,
      sourceLabel: resolved.sourceLabel,
      lifecycleEnabled: record.enabled !== false,
    };
  }

  function governanceDetail(caller) {
    const document = governancePolicies.snapshot();
    const records = [...state.connections.values()];
    return {
      version: document.version,
      revision: document.revision,
      updatedAt: document.updatedAt || null,
      precedence: ['tool', 'server', 'connection', 'default'],
      precedenceLabel: t('Tool > Server > Connection > 默认允许；连接停用不可被 allow 覆盖'),
      rules: inspectGovernanceRules(document.rules, records, state.toolInventories)
        .filter(rule => !caller?.fromTool || !policyTargetRecords(rule).some(requiresSessionAllowlist)),
      history: document.history.map((item) => ({ revision: item.revision, createdAt: item.createdAt, ruleCount: item.rules.length })),
      capabilities: hostGovernance.capabilities(),
    };
  }

  function scopeDetail(record, workspaceId) {
    const binding = bindingForConnection(connectionScopes.snapshot().bindings, record.key);
    return {
      binding,
      targets: scopeTargets(binding),
      label: scopeLabel(binding, workspaceNames()),
      visibleInWorkspace: connectionVisibleInWorkspace(binding, workspaceId),
    };
  }

  function scopeImpact(record) {
    const inventory = state.toolInventories.get(record.serverName);
    const connector = state.merged.find((item) => item.id === record.connectorId);
    const snapshot = (connector?.toolsSnapshot ?? []).find((item) => (
      item.serverKey === record.serverKey || item.serverName === record.serverName
    ));
    const tools = inventory?.observed
      ? [...inventory.tools].sort()
      : (snapshot?.tools ?? []).map((tool) => tool.name).sort();
    return {
      servers: [{
        connectionKey: record.key,
        serverKey: record.serverKey ?? record.key,
        serverName: record.serverName,
        toolSource: inventory?.observed ? 'observed' : snapshot ? 'snapshot' : 'unavailable',
        tools,
      }],
      serverCount: 1,
      toolCount: tools.length,
    };
  }

  function scopeDocumentDetail(workspaceId) {
    const document = connectionScopes.snapshot();
    return {
      version: document.version,
      revision: document.revision,
      updatedAt: document.updatedAt || null,
      currentWorkspaceId: workspaceId || null,
      workspaces: workspaceList().map((workspace) => ({
        id: String(workspace.id),
        title: workspace.title || String(workspace.id),
      })),
      history: document.history.map((item) => ({
        revision: item.revision,
        createdAt: item.createdAt,
        bindingCount: item.bindings.length,
      })),
      precedenceLabel: t('project-only 仅当前 Workspace 可见；global 由所有 Workspace 继承'),
      credentialsStoredInScopeDocument: false,
      capabilities: hostScopes.capabilities(),
    };
  }

  function scopeRollbackPreview(rollbackRevision) {
    const document = connectionScopes.snapshot();
    if (!Number.isInteger(rollbackRevision) || rollbackRevision < 0) {
      throw new Error(t('rollbackRevision 必须是非负整数'));
    }
    const target = rollbackRevision === document.revision
      ? document
      : document.history.find((item) => item.revision === rollbackRevision);
    if (!target) throw new Error(t('找不到可回滚的连接作用域 revision={rollbackRevision}', { rollbackRevision }));
    const changes = [];
    const servers = [];
    for (const record of state.connections.values()) {
      const current = bindingForConnection(document.bindings, record.key);
      const next = bindingForConnection(target.bindings, record.key);
      if (JSON.stringify(current) === JSON.stringify(next)) continue;
      const impact = scopeImpact(record);
      changes.push({ key: record.key, name: record.name, current, next });
      servers.push(...impact.servers);
    }
    return {
      baseRevision: document.revision,
      rollbackRevision,
      changed: rollbackRevision !== document.revision,
      changes,
      impact: {
        servers,
        serverCount: servers.length,
        toolCount: servers.reduce((total, server) => total + server.tools.length, 0),
      },
      credentialsCopied: false,
    };
  }

  const importReviewSecret = randomUUID();
  const injectionRevision = record => createHmac('sha256', importReviewSecret)
    .update(JSON.stringify(['injection', record])).digest('base64url');

  async function checkedSessionIds(ids, previous) {
    if (!validSessionIds(ids)) throw new Error(t('会话允许列表无效'));
    const unique = [...new Set(ids)].sort();
    const existing = new Set(previous);
    const added = unique.filter(id => !existing.has(id));
    if (added.length) {
      // Only the owner may add. Check exact IDs against live and persisted
      // headers, without loading messages or trusting client-supplied titles.
      let known;
      try {
        const records = await sessionQuery.listSessions(AbortSignal.timeout(10_000));
        known = new Set(records.map(record => record.header.id));
      } catch {
        throw new Error(t('Host 无法核实会话，请重新打开面板后重试'));
      }
      if (added.some(id => !known.has(id))) throw new Error(t('所选会话已不可用，请重新选择'));
    }
    return unique;
  }

  function analyzeJsonImport({ json, skipped, ...scopeInput }) {
    const target = validateScopeTarget(scopeInput);
    const entries = previewJsonEntries(json, { t });
    const skippedIds = new Set(Array.isArray(skipped) ? skipped : []);
    const workspaceTitles = workspaceNames();
    const scopeName = (binding) => scopeLabel(binding, workspaceTitles, { t });
    const scope = scopeName({
      connectionKey: 'import',
      global: target.scope === 'global',
      projects: target.workspaceIds ?? (target.workspaceId ? [target.workspaceId] : []),
    });
    const batches = new Map();
    for (const { id, record } of entries) {
      if (!record || skippedIds.has(id)) continue;
      if (!batches.has(record.serverName)) batches.set(record.serverName, []);
      batches.get(record.serverName).push(id);
    }
    const existing = new Map();
    for (const record of state.connections.values()) {
      if (!existing.has(record.serverName)) existing.set(record.serverName, []);
      existing.get(record.serverName).push(record);
    }
    return entries.map(({ raw, record, ...entry }) => {
      const display = { ...entry, scope, explicitEnabled: raw?.enabled === true };
      if (record) Object.assign(display, {
        serverName: record.serverName,
        transport: record.transport,
        target: jsonImportTarget(record),
        startsProgram: record.transport === 'stdio',
        sessionNotice: sessionReselectionNotice([record], { t }),
      });
      if (skippedIds.has(entry.id)) return { display: { ...display, status: 'skipped' } };
      if (!record) return { display: { ...display, status: 'invalid' } };
      const peers = batches.get(record.serverName).filter(id => id !== entry.id);
      if (peers.length) return {
        display: { ...display, status: 'batch-conflict', peers: peers.map(id => ({ name: entries[id].name, path: entries[id].path })) },
      };
      const named = existing.get(record.serverName) ?? [];
      const sameKey = state.connections.get(record.key);
      const affected = sameKey && !named.includes(sameKey) ? [...named, sameKey] : named;
      const matches = affected.map(item => ({
        item, binding: connectionScopes.binding(item.key),
      }));
      const conflict = matches.length > 0;
      const replaceable = matches.length === 1 && matches[0].item.key === record.key
        && matches[0].item.serverName === record.serverName
        && matches[0].item.kind === 'json' && !matches[0].item.pendingAuthorization && matches[0].item.auth?.mode !== 'oauth';
      const token = (action) => createHmac('sha256', importReviewSecret)
        .update(JSON.stringify([action, target, entry.id, entry.key, raw, matches])).digest('base64url');
      return { record, display: {
        ...display,
        status: conflict ? 'existing-conflict' : 'ready',
        existing: matches.map(({ item, binding }) => ({
          name: item.name, serverName: item.serverName, transport: item.transport,
          target: jsonImportTarget(item), scope: scopeName(binding),
        })),
        token: !conflict || replaceable ? token('review') : undefined,
        overwriteToken: replaceable ? token('overwrite') : undefined,
      } };
    });
  }

  function reviewedImportRecords(entries, selection) {
    const changed = () => new Error(t('导入选择或重名状态已变化，请重新预览并确认'));
    if (!Array.isArray(selection) || !selection.length) throw changed();
    const seen = new Set();
    return selection.map((choice) => {
      const id = choice?.id;
      if (!Number.isSafeInteger(id) || seen.has(id)) throw changed();
      seen.add(id);
      const entry = entries[id];
      const review = entry?.display;
      if (!review?.token || choice.token !== review.token) throw changed();
      if (review.status === 'existing-conflict' && choice.overwriteToken !== review.overwriteToken) throw changed();
      return { ...entry.record, enabled: true };
    });
  }

  const jsonImportQueue = Symbol('json-import');
  function queueConnectionKeys(keys, action) {
    return [...new Set(keys)].sort().reduceRight(
      (next, key) => () => queueConnectionAction(key, next), action,
    )();
  }
  function queueJsonImport(records, action) {
    return queueConnectionAction(jsonImportQueue, () => queueConnectionKeys(records.map(r => r.key), action));
  }

  async function commitJsonImport(candidates, skipped, scopeInput, caller, verifyReview) {
    // Direct imports bypass the panel's conflict preview. Reject the whole
    // normalized batch before even probing an unrelated, otherwise valid row.
    const positions = new Map();
    for (const [index, { key }] of candidates.entries()) {
      if (positions.has(key)) {
        throw new Error(t('可导入的第 {first} 项和第 {second} 项对应相同的连接键 "{key}"，请指定不同的 serverName', {
          first: positions.get(key), second: index + 1, key,
        }));
      }
      positions.set(key, index + 1);
    }
    assertImportAllowed(candidates, caller);
    const validation = await prepareCustomConnections(candidates, { timeoutMs: config.requestTimeoutMs, t });
    if (!validation.ok) return { ok: false, message: validation.message, detail: validation.detail };
    const records = validation.records;
    if (records.some(record => record.pendingAuthorization && state.connections.has(record.key))) {
      return { ok: false, message: t('同名连接已存在，请先断开旧连接或使用不同名称') };
    }
    const { committed, snapshot, scopeRevision, scopeRollbackRevision } = await commitScopedWithSnapshot(records, 'import', {
      scopeInput, caller, verifyReview,
    });
    const keys = committed.map((record) => record.key);
    const grouped = new Map();
    for (const [index, record] of committed.entries()) {
      if (record.pendingAuthorization) continue;
      if (!grouped.has(record.connectorId)) grouped.set(record.connectorId, { records: [], results: [] });
      const group = grouped.get(record.connectorId);
      group.records.push(record);
      group.results.push(readinessResults([record], [validation.detail.results[index]])[0]);
    }
    for (const [connectorId, group] of grouped) cacheHealth(connectorId, group.records, group.results);
    const pending = committed.filter(record => record.pendingAuthorization).length;
    const extra = skipped.length ? t('；跳过：{skipped}', { skipped: skipped.join(t('、')) }) : '';
    return withBatchVisibility(committed, {
      ok: true,
      message: (pending
        ? t('已保存 {count} 条配置，其中 {pending} 条待身份验证；请在已安装页逐项授权', { count: keys.length, pending })
        : t(`已导入并连接 {count} 个 MCP{extra}；JSON 导入属于本机连接，不会自动上架市场`, { count: keys.length, extra })) + sessionReselectionNotice(candidates, { t }),
      detail: {
        keys, skipped, snapshotId: snapshot?.key ?? null, scopeRevision, scopeRollbackRevision,
        ...(verifyReview ? { connections: committed.map(({ name, pendingAuthorization }) => ({ name, pendingAuthorization })) } : {}),
      },
    });
  }

  const importError = error => error?.connectionRecord
    ? connectionSetupFailure(error, t('导入失败'))
    : { ok: false, message: t(`导入失败: {error}`, { error: error.message }) };

  /* ───────────────────────── api 门面 ───────────────────────── */

  const customAuthorizations = new Map();
  ctx.effect(() => () => { for (const controller of customAuthorizations.values()) controller.abort(); });
  const api = {
    async connectionStatistics() {
      return { ok: true, detail: { ...connectionStatistics.snapshot(), persistent: config.persistSecrets === true }, message: t("本 profile 成功连接过的卡片数；不是连接次数或社区总量，不上传数据") };
    },
    async versionStatus(force = false) {
      const profileInfo = readHostProfileInfo(ctx);
      const detail = {
        ...versionStatusService.status({ force }),
        profileName: profileInfo.status === 'ready' ? profileInfo.detectedName : null,
        profileInfo,
      };
      let message = t('当前版本 v{version}', { version: detail.installedVersion });
      if (detail.checking) message += t('，正在检查更新');
      else if (detail.updateAvailable) message += t('，可更新到 v{version}', { version: detail.latestVersion });
      else if (detail.releasePending) message += t('，新版本正在同步到 npm');
      else if (detail.status === 'unavailable') message += t('，暂时无法检查更新');
      else message += t('，已是 npm 最新版');
      return { ok: true, message, detail };
    },

    async governance(caller) {
      const detail = governanceDetail(caller);
      return {
        ok: true,
        message: t(`治理策略 revision={revision}，{count} 条规则；{precedence}`, { revision: detail.revision, count: detail.rules.length, precedence: detail.precedenceLabel }),
        detail,
      };
    },

    async scopeContext(workspaceId) {
      const detail = scopeDocumentDetail(typeof workspaceId === 'string' ? workspaceId : undefined);
      return {
        ok: true,
        message: t(`连接作用域 revision={revision}；{precedence}`, { revision: detail.revision, precedence: detail.precedenceLabel }),
        detail,
      };
    },

    async previewConnectionScope(input = {}, caller) {
      try {
        const key = String(input.key ?? '').trim();
        if (caller?.fromTool && restrictedKey(key)) return panelRequired();
        const record = state.connections.get(key);
        if (!record) throw new Error(t('连接 "{key}" 不存在', { key }));
        const target = validateScopeTarget({ scope: input.targetScope, workspaceId: input.targetWorkspaceId, workspaceIds: input.targetWorkspaceIds });
        const mode = String(input.mode ?? 'move');
        const preview = connectionScopes.preview({ connectionKey: key, mode, target });
        const conflicts = scopeConflicts([record], new Set([record.key]));
        const impact = scopeImpact(record);
        return {
          ok: true,
          message: conflicts.length > 0
            ? t('检测到 {count} 个同名 Server 冲突，不能应用', { count: conflicts.length })
            : preview.changed
              ? t('作用域预览：将影响 {serverCount} 个 Server、{toolCount} 个已知工具；凭据不会复制', { serverCount: impact.serverCount, toolCount: impact.toolCount })
              : t('作用域预览：目标绑定没有变化'),
          detail: {
            baseRevision: preview.baseRevision,
            key,
            mode,
            current: preview.current,
            next: preview.next,
            changed: preview.changed,
            conflicts,
            canApply: conflicts.length === 0,
            impact,
            credentialsCopied: false,
          },
        };
      } catch (error) {
        return { ok: false, message: t(`作用域预览失败: {error}`, { error: error.message }) };
      }
    },

    async applyConnectionScope(input = {}, caller) {
      const previewResult = await this.previewConnectionScope(input, caller);
      if (!previewResult.ok) return previewResult;
      if (caller?.fromTool && restrictedKey(previewResult.detail.key)) return panelRequired();
      if (!previewResult.detail.canApply) return { ...previewResult, ok: false };
      try {
        if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
          throw new Error(t('必须使用作用域预览返回的 expectedRevision 提交'));
        }
        const target = validateScopeTarget({ scope: input.targetScope, workspaceId: input.targetWorkspaceId, workspaceIds: input.targetWorkspaceIds });
        const result = await connectionScopes.apply({
          connectionKey: previewResult.detail.key,
          mode: previewResult.detail.mode,
          target,
        }, { expectedRevision: input.expectedRevision });
        hostScopes.refresh();
        const record = state.connections.get(previewResult.detail.key);
        const detail = scopeDocumentDetail(target.scope === 'project' ? target.workspaceId : undefined);
        return {
          ok: true,
          message: result.changed
            ? t('连接作用域已更新（revision={revision}）；可回滚到 revision={previousRevision}', { revision: detail.revision, previousRevision: result.previousRevision })
            : t('连接作用域没有变化'),
          detail: {
            ...detail,
            changed: result.changed,
            rollbackRevision: result.previousRevision,
            connection: record ? scopeDetail(record, target.workspaceId) : null,
            impact: previewResult.detail.impact,
            credentialsCopied: false,
          },
        };
      } catch (error) {
        return { ok: false, message: t(`作用域应用失败: {error}`, { error: error.message }) };
      }
    },

    async previewConnectionScopeRollback(rollbackRevision, caller) {
      try {
        const detail = scopeRollbackPreview(rollbackRevision);
        assertToolMutationAllowed(detail.changes, caller);
        return {
          ok: true,
          message: detail.changed
            ? t('作用域回滚预览：将影响 {serverCount} 个 Server、{toolCount} 个已知工具；凭据不受影响', { serverCount: detail.impact.serverCount, toolCount: detail.impact.toolCount })
            : t('作用域回滚预览：当前已是目标 revision'),
          detail,
        };
      } catch (error) {
        return { ok: false, message: t(`作用域回滚预览失败: {error}`, { error: error.message }) };
      }
    },

    async rollbackConnectionScope(rollbackRevision, expectedRevision, caller) {
      try {
        if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
          throw new Error(t('必须使用回滚预览返回的 expectedRevision 提交'));
        }
        const preview = scopeRollbackPreview(rollbackRevision);
        assertToolMutationAllowed(preview.changes, caller);
        if (expectedRevision !== undefined && expectedRevision !== preview.baseRevision) {
          throw new Error(t('连接作用域已变化（当前 revision={revision}），请重新预览', { revision: preview.baseRevision }));
        }
        const result = await connectionScopes.rollback(rollbackRevision, { expectedRevision });
        hostScopes.refresh();
        const detail = scopeDocumentDetail();
        return {
          ok: true,
          message: result.changed
            ? t('已恢复 revision={rollbackRevision} 的作用域绑定，新 revision={revision}', { rollbackRevision, revision: detail.revision })
            : t('当前已经是目标作用域内容'),
          detail: { ...detail, changed: result.changed, rollbackRevision: result.previousRevision, impact: preview.impact, credentialsCopied: false },
        };
      } catch (error) {
        return { ok: false, message: t(`作用域回滚失败: {error}`, { error: error.message }) };
      }
    },

    async previewPolicy(input = {}, caller) {
      try {
        const mutation = validatePolicyMutation(input, caller);
        const preview = governancePolicies.preview(mutation);
        const impact = policyImpact(preview.currentRules, preview.rules);
        return {
          ok: true,
          message: preview.changed
            ? t('策略预览：将影响 {changed}/{observed} 个 Host 已观察工具（新增拒绝 {denied}，新增允许 {allowed}）', { changed: impact.changedToolCount, observed: impact.observedToolCount, denied: impact.newlyDenied, allowed: impact.newlyAllowed })
            : t('策略预览：目标规则没有变化'),
          detail: {
            baseRevision: preview.baseRevision,
            mutation,
            changed: preview.changed,
            impact,
            capabilities: hostGovernance.capabilities(),
          },
        };
      } catch (error) {
        return { ok: false, message: t(`策略预览失败: {error}`, { error: error.message }) };
      }
    },

    async applyPolicy(input = {}, caller) {
      try {
        const mutation = validatePolicyMutation(input, caller);
        const preview = governancePolicies.preview(mutation);
        const impact = policyImpact(preview.currentRules, preview.rules);
        const result = await governancePolicies.apply(mutation, { expectedRevision: input.expectedRevision });
        hostGovernance.refresh();
        const detail = governanceDetail(caller);
        return {
          ok: true,
          message: result.changed
            ? t('策略已应用（revision={revision}），{changed} 个已观察工具状态变化；可回滚到 revision={previousRevision}', { revision: detail.revision, changed: impact.changedToolCount, previousRevision: result.previousRevision })
            : t('策略没有变化'),
          detail: { ...detail, impact, changed: result.changed, rollbackRevision: result.previousRevision },
        };
      } catch (error) {
        return { ok: false, message: t(`策略应用失败: {error}`, { error: error.message }) };
      }
    },

    async rollbackPolicy(rollbackRevision, expectedRevision, caller) {
      try {
        const document = governancePolicies.snapshot();
        const target = rollbackRevision === document.revision
          ? document
          : document.history.find((item) => item.revision === rollbackRevision);
        if (!target) throw new Error(t('找不到可回滚的 revision={rollbackRevision}', { rollbackRevision }));
        if (target.rules.some((rule) => rule.effect === 'deny') && !hostGovernance.capabilities().executionGuard) {
          throw new Error(t('当前 DSH Host 不支持 tools.guard，不能恢复包含 deny 的策略'));
        }
        if (caller?.fromTool) {
          const restrictedRules = rules => rules.filter(rule => policyTargetRecords(rule).some(requiresSessionAllowlist));
          if (JSON.stringify(restrictedRules(document.rules)) !== JSON.stringify(restrictedRules(target.rules))) return panelRequired();
        }
        const impact = policyImpact(document.rules, target.rules);
        const result = await governancePolicies.rollback(rollbackRevision, { expectedRevision });
        hostGovernance.refresh();
        const detail = governanceDetail(caller);
        return {
          ok: true,
          message: result.changed
            ? t('已恢复 revision={rollbackRevision} 的策略内容，新 revision={revision}', { rollbackRevision, revision: detail.revision })
            : t('当前已经是目标策略内容'),
          detail: { ...detail, impact, changed: result.changed, rollbackRevision: result.previousRevision },
        };
      } catch (error) {
        return { ok: false, message: t(`策略回滚失败: {error}`, { error: error.message }) };
      }
    },

    async templateCatalogReferences() {
      try {
        return { ok: true, detail: { items: bundledTemplateReferences() } };
      } catch {
        return { ok: false, message: t("随包公开目录不可用，未读取任何本机连接。") };
      }
    },

    async catalog({ category, keyword, workspaceId } = {}, caller) {
      const items = listCatalog(state.merged, { category, keyword, publishedOnly: true }).map((d) => {
        const records = [...state.connections.values()].filter((record) => record.connectorId === d.id);
        const connectorRecords = records.filter((record) => visibleToCaller(record, caller));
        const health = records.length === connectorRecords.length ? connectorHealth(d.id)
          : observedHealth(d.id, connectorRecords, null);
        const visibleRecords = workspaceId
          ? connectorRecords.filter((record) => connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceId))
          : connectorRecords;
        const missingServers = (d.servers ?? []).filter((server) => !visibleRecords.some((record) => (
          record.serverKey === server.serverKey || record.serverName === server.serverName
        ))).map((server) => ({
          serverKey: server.serverKey,
          serverName: server.serverName,
          transport: server.transport,
        }));
        return ({
        id: d.id,
        name: d.name,
        vendor: d.vendor,
        icon: d.icon,
        category: d.category,
        summary: d.summary,
        description: d.description,
        tags: d.tags,
        featured: d.featured,
        homepage: d.homepage,
        promptVariables: d.promptVariables ?? [],
        authMode: d.auth.mode,
        apiKeyHeader: d.auth.apiKeyHeader,
        credentialName: d.auth.credentialName,
        credentialPlaceholder: d.auth.credentialPlaceholder,
        credentialDescription: d.auth.credentialDescription,
        credentialHelpLabel: d.auth.credentialHelpLabel,
        credentialHelpUrl: d.auth.credentialHelpUrl,
        credentialFields: d.auth.credentialFields ?? [],
        prompts: d.prompts ?? [],
        probeStatus: d.probeStatus,
        probeCheckedAt: d.probeCheckedAt,
        probeReportUrl: d.probeReportUrl,
        toolsSnapshot: caller?.fromTool && records.some(requiresSessionAllowlist) ? [] : d.toolsSnapshot ?? [],
        connected: visibleRecords.map((record) => record.key),
        connectionComplete: missingServers.length === 0,
        missingServers,
        connectedScopes: connectorRecords.map((record) => ({ key: record.key, ...scopeDetail(record, workspaceId) })),
        connectionState: health.connectionState,
        connectionLabel: health.label,
        healthCheckedAt: health.checkedAt,
        lastSuccessfulAt: health.lastSuccessfulAt,
        diagnostic: health.diagnostic,
        availableServers: health.availableServers,
        failedServers: health.failedServers,
        servers: (d.servers ?? []).map((s) => ({
          serverKey: s.serverKey,
          url: s.url,
          command: s.command,
          args: s.args,
          credentialBindings: s.credentialBindings,
          headerCredentialBindings: s.headerCredentialBindings,
          oauthResource: s.oauthResource,
          oauthTokenEnv: s.oauthTokenEnv,
          transport: s.transport,
          serverName: s.serverName,
        })),
        });
      });
      return {
        ok: true,
        message: t(`共 {count} 个已上架连接器`, { count: items.length }),
        detail: { items },
      };
    },

    async recheckQccHistory() {
      return queueConnectionAction('qcc-company-history', async () => {
        const company = state.merged.find(item => item.id === 'qcc-company');
        const base = [...state.connections.values()].find(record => record.connectorId === 'qcc-company' && record.serverKey !== 'history' && record.enabled && record.auth?.grantKey);
        const key = base?.auth.grantKey;
        const entry = state.grants.get(key);
        if (!entry || entry.needsReauth || !company || legacyOwnsGrant(key)) return { ok: false, message: t('请先重新连接企查查·企业工商。') };
        const history = company.servers.find(server => server.serverKey === 'history' && server.url === 'https://agent.qcc.com/mcp/history/stream');
        if (!history || legacyConflictForRecord(history)) return { ok: false, message: t('无法检查当前历史存档连接。') };
        if (!entry.grant.authorizedResources.includes(history.url) || entry.grant.accessTokenExpiresAt <= Date.now()) {
          if (!entry.grant.refreshToken) return { ok: false, message: t('请先重新连接企查查·企业工商。') };
          await refreshGrantWithRecovery(key, 'history-recheck');
        }
        const record = oauthRecordsFor([company], entry.grant.authorizedResources, key).find(item => item.serverKey === 'history');
        if (!record || !await qccHistoryPermitted(record)) return { ok: true, detail: { available: false } };
        if (state.connections.get(base.key)?.auth?.grantKey !== key || !state.connections.get(base.key)?.enabled || state.grants.get(key) !== entry) {
          return { ok: false, message: t('请先重新连接企查查·企业工商。') };
        }
        const binding = connectionScopes.binding(base.key);
        const scopeInput = state.connections.has(record.key) ? {} : binding.global
          ? { scope: 'global' } : { scope: 'project', workspaceIds: binding.projects };
        await withGrantReferences([key], () => commitScopedWithSnapshot([record], 'oauth-connect', { scopeInput }));
        scheduleDiscovery();
        return { ok: true, detail: { available: true } };
      });
    },

    startQccConnection(scopeInput) {
      const id = randomUUID();
      const controller = new AbortController();
      const attempt = { stage: 'preparing', controller };
      qccAttempts.set(id, attempt);
      const setStage = (stage) => { attempt.stage = stage; };
      api.connect('qcc-company', undefined, controller.signal, scopeInput, setStage)
        .catch(error => ({ ok: false, message: error.message }))
        .then(result => {
          if (result.ok) scheduleDiscovery();
          attempt.result = result;
          attempt.stage = 'finished';
          attempt.timer = setTimeout(() => qccAttempts.delete(id), 600_000);
          attempt.timer.unref?.();
        });
      return { ok: true, detail: { id } };
    },
    qccConnectionStatus(id, cancel = false) {
      const attempt = qccAttempts.get(id);
      if (!attempt) return { ok: false, message: t('找不到本次连接，请查看已安装连接后重试。'), detail: { kind: 'attempt-missing' } };
      if (cancel && ['preparing', 'waiting', 'received'].includes(attempt.stage)) {
        attempt.controller.abort();
      }
      return { ok: true, detail: { stage: attempt.stage, result: attempt.result } };
    },

    async connect(connectorId, serverKey, signal, scopeInput = {}, onStage, caller) {
      const connector = state.merged.find((d) => d.id === connectorId);
      if (caller?.fromTool && [...state.connections.values()].some(record => record.connectorId === connectorId
          && (!serverKey || serverKey === record.serverKey) && requiresSessionAllowlist(record))) return panelRequired();
      if (!connector) return { ok: false, message: t(`连接器 "{connectorId}" 不存在（可先 mcp_connector_refresh_catalog 或 mcp_connector_catalog 查看）`, { connectorId: connectorId }) };
      const hasLocalOverrides = scopeInput?.localOverrides !== undefined;
      if (hasLocalOverrides && connector.auth.mode !== 'none') {
        return { ok: false, message: t('本地参数仅支持无凭据的市场 stdio 连接，不可覆盖授权配置') };
      }
      let requestedScope;
      const explicitScope = scopeInput?.scope !== undefined;
      try {
        requestedScope = validateScopeTarget(scopeInput);
      } catch (error) {
        return { ok: false, message: t(`连接失败: {error}`, { error: error.message }) };
      }

      if (connector.auth.mode === 'oauth2-pkce') {
        const requestedServer = connector.servers.find(server => server.serverKey === serverKey);
        if (serverKey !== undefined && !requestedServer) {
          return { ok: false, message: t('Server "{serverName}" 不存在或不属于连接 "{connectorId}"', { serverName: serverKey, connectorId }) };
        }
        // A tool cannot use a different entry on the same OAuth card to
        // manage a restricted installation or replace its shared credentials.
        if (caller?.fromTool && restrictedOAuthCard(connector)) return panelRequired();
        const requested = requestedServer ? {
          ...connector,
          name: connector.servers.length > 1 ? `${connector.name}·${serverKey}` : connector.name,
          servers: [requestedServer],
        } : connector;
        const conflict = requestedServer ? legacyConflictForRecord(requestedServer) : legacyConflictForConnector(connector);
        if (conflict) {
          warnLegacyConflict(conflict);
          const legacyConflict = { ...conflict, persistent: config.persistSecrets, reauthRequired: false };
          return { ok: false, message: conflict.message, detail: { kind: 'plugin-conflict', pluginId: conflict.pluginId, serverName: conflict.serverName, legacyConflict } };
        }

        const request = { connector, caller, signal, scopeInput: explicitScope ? requestedScope : {} };
        return queueOAuthConnect(connector, onStage, async group => {
          let newGrantKey;
          try {
            signal?.throwIfAborted();
            if (caller?.fromTool && restrictedOAuthCard(connector)) return panelRequired();
            // The first login may only cover part of the issuer's resources.
            // Apply the same selection as an independent request before
            // considering a grant from this group of overlapping calls.
            let reusable = await findReusableSharedGrant(requested);
            if (!reusable && group.authorized && grantCoversTarget(group.authorized.entry.grant, requested)) {
              const { grantKey, entry } = group.authorized;
              if (state.grants.get(grantKey) !== entry || entry.needsReauth || entry.grant.accessTokenExpiresAt <= Date.now()) {
                throw new Error(t('连接配置已变化，请重新检查后重试'));
              }
              reusable = group.authorized;
            }
            signal?.throwIfAborted();
            if (reusable?.retiring) return { ok: false, message: t('OAuth 授权正在移除，请稍后重新连接') };
            if (reusable?.temporaryFailure) {
              return {
                ok: false,
                message: t(`OAuth 授权刷新暂时失败（{code}），插件将自动重试，无需重新授权`, { code: reusable.temporaryFailure.code }),
                detail: { kind: 'refresh-retry', retrying: true },
              };
            }
            if (reusable?.entry) {
              onStage?.('loading');
              const { committed, snapshot, scopeRevision, scopeRollbackRevision, qccServices } = await attachConnectorsToGrant(
                reusable.grantKey, reusable.entry, [requested], request,
              );
              const created = committed.map((record) => record.key);
              return {
                ok: true,
                message: t(`已复用同账号 OAuth 授权连接 {count} 个连接器（{serverCount} 个 MCP server），无需再次授权`, { count: 1, serverCount: created.length }),
                detail: { keys: created, qccServices, grantKey: reusable.grantKey, reusedGrant: true, retiredGrantCount: 0, snapshotId: snapshot?.key ?? null, scopeRevision, scopeRollbackRevision },
              };
            }

            const entryConnector = requestedServer ? {
              ...connector, servers: [requestedServer, ...connector.servers.filter(server => server !== requestedServer)],
            } : connector;
            const sharingConnectors = oauthSharingConnectors(entryConnector);
            const sharingConnectorIds = new Set(sharingConnectors.map((item) => item.id));
            const previousGrantKeys = new Set(
              [...state.grants]
                .filter(([, entry]) => entry.grant.connectorIds?.some((id) => sharingConnectorIds.has(id)))
                .map(([key]) => key),
            );
            const authorizationConnector = oauthAuthorizationDescriptor(entryConnector, sharingConnectors);
            const authz = await oauthAuthorize({ connector: authorizationConnector, config, logger, signal, onStage });
            signal?.throwIfAborted();
            onStage?.('loading');
            // DCR can return the same client id for grants covering different
            // resources. Never overwrite another connection's credentials, even
            // temporarily while the new Host entry is being provisioned.
            const baseKey = grantStore.keyFor(config.account, authz.issuer, authz.clientId, authz.scope);
            let grantKey = baseKey;
            const entryResource = authz.entryResource;
            const authorizedResources = authz.grantedResources?.length ? authz.grantedResources : [entryResource];
            // Reauthorization can refresh existing active peers. It is not
            // permission to install siblings or enable disabled/limited peers.
            const targetConnectors = [requested];
            for (const peer of sharingConnectors) {
              if (peer.id === connector.id) continue;
              const servers = peer.servers.filter(server => canRenewSharedRecord(`${peer.id}-${server.serverKey}`));
              if (servers.length) targetConnectors.push({ ...peer, servers });
            }
            const previewRecords = oauthRecordsFor(targetConnectors, authorizedResources, grantKey);
            ensureConnectorAuthorized(connector, previewRecords);
            const grantedConnectorIds = [...new Set(previewRecords.map((record) => record.connectorId))];
            const grant = {
              key: grantKey,
              issuer: authz.issuer,
              clientId: authz.clientId,
              clientSecret: authz.clientSecret,
              clientSecretExpiresAt: authz.clientSecretExpiresAt,
              tokenEndpointAuthMethod: authz.tokenEndpointAuthMethod ?? 'none',
              clientName: authz.clientName,
              scope: authz.scope,
              account: config.account,
              accessToken: authz.token.accessToken,
              accessTokenExpiresAt: Date.now() + authz.token.expiresIn * 1000,
              refreshToken: authz.token.refreshToken ?? '',
              authorizedResources,
              connectorIds: grantedConnectorIds,
              updatedAt: Date.now(),
            };
            const runtime = grantRuntime(grant);
            await grantStore.withRefreshLock(baseKey, async () => {
              if (state.grants.has(baseKey) || (config.persistSecrets && await grantStore.get(baseKey, { strict: true }))) {
                grantKey = `${baseKey}:oauth:${randomUUID()}`;
                grant.key = grantKey;
              }
              if (config.persistSecrets) domain.assertCurrent();
              newGrantKey = grantKey;
              state.grants.set(grantKey, runtime);
              if (config.persistSecrets) runtime.grant = await grantStore.put(grant);
            });
            const { committed, snapshot, scopeRevision, scopeRollbackRevision, qccServices } = await attachConnectorsToGrant(
              grantKey, runtime, targetConnectors, request,
            );
            const created = committed.map((record) => record.key);
            group.authorized = { grantKey, entry: runtime };
            let retiredGrantCount = 0;
            for (const previousKey of previousGrantKeys) {
              if (previousKey !== grantKey && (await retireGrantIfUnused(previousKey, { revoke: true })).localCredentialsRemoved) retiredGrantCount += 1;
            }
            return {
              ok: true,
              message: sharingConnectors.length > 1
                ? t('OAuth 授权成功；已为同一账号保存共享授权并连接 {connectorCount} 个连接器（{serverCount} 个 MCP server）', { connectorCount: targetConnectors.length, serverCount: created.length })
                : t('已连接 "{name}"（{count} 个 MCP server），共 {count} 条', { name: connector.name, count: created.length }),
              detail: { keys: created, qccServices, grantKey, sharedGrant: sharingConnectors.length > 1, retiredGrantCount, snapshotId: snapshot?.key ?? null, scopeRevision, scopeRollbackRevision },
            };
          } catch (error) {
            if (newGrantKey) await retireGrantIfUnused(newGrantKey);
            if (onStage && signal?.aborted) return { ok: false, message: t('本次连接已取消'), detail: { kind: 'cancelled' } };
            if (connectorId === 'qcc-company' && error?.name === 'CallbackTimeoutError' && !signal?.aborted) {
              return { ok: false, message: t('等待授权已超时。连接器尚未收到本次授权结果，请重新连接并在新打开的企查查页面完成授权。'), detail: { kind: 'callback-timeout' } };
            }
            const failure = describeOAuthAuthorizationError(error);
            logger.error(`oauth connect failed [${failure.detail.stage}/${failure.detail.code}]: ${failure.message}`);
            return error?.connectionRecord
              ? connectionSetupFailure(error)
              : { ok: false, message: t(`连接失败: {error}`, { error: failure.message }), detail: failure.detail };
          }
        });
      }

      if (connector.auth.mode === 'none') {
        const server = connector.servers.find((item) => item.serverKey === serverKey) ?? connector.servers[0];
        const record = {
          key: `${connector.id}-${server.serverKey}`,
          connectorId: connector.id,
          kind: 'manual',
          name: connector.name,
          serverKey: server.serverKey,
          transport: server.transport,
          url: server.url,
          command: server.command,
          args: server.args,
          env: server.env,
          cwd: server.cwd,
          serverName: server.serverName,
          headers: server.headers,
          auth: undefined,
          enabled: true,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        if (hasLocalOverrides) {
          if (!canEditLocalOverrides(record)) return { ok: false, message: t('当前连接不支持本地参数覆盖') };
          try {
            const existing = state.connections.get(record.key);
            record.localOverrides = normalizeLocalOverrides({ ...record, localOverrides: existing?.localOverrides }, scopeInput.localOverrides);
          } catch (error) {
            return { ok: false, message: error.message };
          }
        }
        const validation = await validateConnectionRecords([record], { timeoutMs: config.requestTimeoutMs });
        if (!validation.ok) return { ...validation, detail: { connectorId: connector.id, ...validation.detail } };
        try {
          const { committed: [committed], snapshot, scopeRevision, scopeRollbackRevision } = await commitScopedWithSnapshot([record], 'connect', { scopeInput: requestedScope, caller });
          cacheHealth(connector.id, [committed], readinessResults([committed], validation.detail.results));
          return { ok: true, message: t(`已连接 "{name}"（{scope}）`, { name: connector.name, scope: scopeLabel(connectionScopes.binding(committed.key), workspaceNames()) }), detail: { key: committed.key, snapshotId: snapshot?.key ?? null, scopeRevision, scopeRollbackRevision } };
        } catch (error) {
          if (hasLocalOverrides) return { ok: false, message: t('连接启动或保存失败，已尝试恢复原配置；请检查本机 Host 日志与连接状态后重试') };
          return connectionSetupFailure(error);
        }
      }

      // bearer / api-key 型：目录不含密钥，引导自定义配置
      return {
        ok: false,
        message:
          t(`连接器 "{name}" 需要凭据（{mode}），目录不含密钥。`, { name: connector.name, mode: connector.auth.mode }) +
          t('请用 mcp_connector_configure 在本机填写目录声明的凭据字段。'),
        detail: {
          transport: connector.servers[0].transport,
          url: connector.servers[0].url,
          command: connector.servers[0].command,
          serverName: connector.servers[0].serverName,
          credentialFields: connector.auth.credentialFields ?? [],
        },
      };
    },

    async configure(params, caller) {
      try {
        const connectorId = String(params?.connectorId ?? '').trim();
        if (connectorId) {
          const connector = state.merged.find((item) => item.id === connectorId);
          if (!connector) throw new Error(t('连接器 "{connectorId}" 不存在', { connectorId }));
          if (!['bearer', 'api-key'].includes(connector.auth.mode)) {
            throw new Error(t('连接器 "{name}" 不是 Bearer/API Key 凭据型', { name: connector.name }));
          }
          const records = [];
          const credentialValues = resolveCredentialValues(connector, params);
          const primaryCredential = credentialValues[connector.auth.credentialFields?.[0]?.key ?? 'credential'];
          for (const server of connector.servers) {
            const record = buildManualRecord({
              name: connector.servers.length > 1 ? `${connector.name}·${server.serverKey}` : connector.name,
              url: server.url,
              serverName: server.serverName,
              transport: server.transport,
              command: server.command,
              args: server.args,
              envJson: server.transport === 'stdio' ? bindStdioCredentials(server, credentialValues) : undefined,
              cwd: server.cwd,
              headersJson: bindHeaderCredentials(server, credentialValues),
              authMode: server.transport === 'stdio' || Object.keys(server.headerCredentialBindings ?? {}).length ? 'none' : connector.auth.mode,
              bearerToken: params.bearerToken ?? primaryCredential,
              apiKeyHeader: params.apiKeyHeader || connector.auth.apiKeyHeader,
              apiKeyValue: params.apiKeyValue ?? primaryCredential,
            }, { t });
            record.key = `${connector.id}-${server.serverKey}`;
            record.connectorId = connector.id;
            record.serverKey = server.serverKey;
            records.push(record);
          }
          assertToolMutationAllowed(records, caller);
          const validation = await validateConnectionRecords(records, { timeoutMs: config.requestTimeoutMs });
          if (!validation.ok) return { ...validation, detail: { connectorId: connector.id, ...validation.detail } };

          const { committed, snapshot, scopeRevision, scopeRollbackRevision } = await queueConnectionKeys(records.map(r => r.key), () => commitScopedWithSnapshot(records, 'configure', { scopeInput: params, caller }));
          const created = committed.map((record) => record.key);
          cacheHealth(connector.id, committed, readinessResults(committed, validation.detail.results));
          return {
            ok: true,
            message: t(`已配置并连接 "{name}"（{count} 个 MCP Server）`, { name: connector.name, count: created.length }),
            detail: { connectorId: connector.id, keys: created, snapshotId: snapshot?.key ?? null, scopeRevision, scopeRollbackRevision },
          };
        }
        const candidate = buildManualRecord(params, { t });
        assertImportAllowed([candidate], caller);
        const validation = await prepareCustomConnections([candidate], { timeoutMs: config.requestTimeoutMs, t });
        if (!validation.ok) return { ok: false, message: validation.message, detail: validation.detail };
        const [record] = validation.records;
        return await queueConnectionAction(record.key, async () => {
          // A previous install can commit while this draft is awaiting its turn.
          if (record.pendingAuthorization && state.connections.has(record.key)) return { ok: false, message: t('同名连接已存在，请先断开旧连接或使用不同名称') };
          const { committed: [committed], snapshot, scopeRevision, scopeRollbackRevision } = await commitScopedWithSnapshot([record], 'configure', { scopeInput: params, caller });
          if (committed.pendingAuthorization) return { ok: true, message: t('配置已保存，请在已安装页点击进行身份验证'), detail: { key: committed.key, pendingAuthorization: true } };
          cacheHealth(committed.connectorId, [committed], readinessResults([committed], validation.detail.results));
          return { ok: true, message: t(`已配置并连接 "{name}"（serverName={serverName}，{scope}）`, { name: committed.name, serverName: committed.serverName, scope: scopeLabel(connectionScopes.binding(committed.key), workspaceNames()) }), detail: { key: committed.key, serverName: committed.serverName, snapshotId: snapshot?.key ?? null, scopeRevision, scopeRollbackRevision } };
        });
      } catch (error) {
        return error?.connectionRecord
          ? connectionSetupFailure(error, t('配置失败'))
          : { ok: false, message: t(`配置失败: {error}`, { error: error.message }) };
      }
    },

    async authorizeCustom(key) {
      const record = state.connections.get(key);
      if (!record?.oauthDiscovery) return { ok: false, message: t('此连接没有待处理的 OAuth 授权') };
      if (customAuthorizations.has(key)) return { ok: false, message: t('授权正在进行，请完成或取消当前授权') };
      const controller = new AbortController();
      customAuthorizations.set(key, controller);
      let grantKey;
      try {
        const authz = await oauthAuthorize({ connector: customOAuthDescriptor(record), config, logger, signal: controller.signal, expectedDiscovery: record.oauthDiscovery, allowInsecurePrivateNetwork: record.allowInsecurePrivateNetwork === true });
        if (controller.signal.aborted || state.connections.get(key) !== record) throw new Error(t('连接配置已变化，请重新检查后重试'));
        const grant = {
          key: `${grantStore.keyFor(config.account, authz.issuer, authz.clientId, authz.scope)}:custom:${record.key}:${randomUUID()}`,
          issuer: authz.issuer, clientId: authz.clientId, clientSecret: authz.clientSecret,
          clientSecretExpiresAt: authz.clientSecretExpiresAt, tokenEndpointAuthMethod: authz.tokenEndpointAuthMethod ?? 'none',
          clientName: authz.clientName, scope: authz.scope, account: config.account,
          accessToken: authz.token.accessToken, accessTokenExpiresAt: Date.now() + authz.token.expiresIn * 1000,
          refreshToken: authz.token.refreshToken ?? '', authorizedResources: [record.oauthDiscovery.resource],
          // 已确认的私网明文范围随授权记录持久化，刷新与撤销沿用同一范围。
          allowInsecurePrivateNetwork: record.allowInsecurePrivateNetwork === true,
          confirmedOrigin: record.allowInsecurePrivateNetwork === true ? new URL(record.url).origin : '',
          connectorIds: [], updatedAt: Date.now(),
        };
        grantKey = grant.key;
        state.grants.set(grantKey, grantRuntime(grant));
        if (config.persistSecrets) await grantStore.put(grant);
        const next = { ...record, pendingAuthorization: false, enabled: true, auth: { mode: 'oauth', grantKey } };
        const validation = await validateConnectionRecords([next], { timeoutMs: config.requestTimeoutMs, grants: grantMap() });
        if (!validation.ok) throw new Error(validation.message);
        await queueConnectionAction(key, async () => {
          if (controller.signal.aborted || state.connections.get(key) !== record) throw new Error(t('连接配置已变化，请重新检查后重试'));
          const { committed: [committed] } = await commitScopedWithSnapshot([next], 'custom-oauth');
          cacheHealth(committed.connectorId, [committed], readinessResults([committed], validation.detail.results));
        });
        scheduleRefresh(grantKey);
        if (record.auth?.grantKey && record.auth.grantKey !== grantKey) await retireGrantIfUnused(record.auth.grantKey, { revoke: true });
        return { ok: true, message: t('身份验证与工具同步已完成'), detail: { key } };
      } catch (error) {
        if (grantKey) await retireGrantIfUnused(grantKey, { revoke: true }).catch(() => {});
        return { ok: false, message: controller.signal.aborted ? t('已取消授权，配置已保留') : describeOAuthAuthorizationError(error).message };
      } finally { customAuthorizations.delete(key); }
    },
    async cancelCustomAuthorization(key) {
      customAuthorizations.get(key)?.abort();
      return { ok: true, message: t('已取消授权，配置已保留') };
    },

    async importJson(json, scopeInput = {}, caller) {
      try {
        const { records: candidates, skipped } = normalizeJsonImport(json, { t });
        return await queueJsonImport(candidates, () => commitJsonImport(candidates, skipped, scopeInput, caller));
      } catch (error) { return importError(error); }
    },

    async previewJsonImport(input) {
      try {
        const entries = analyzeJsonImport(input);
        return { ok: true, detail: { entries: entries.map(entry => entry.display) } };
      } catch (error) { return importError(error); }
    },

    async testJsonImport(input) {
      try {
        const [record] = reviewedImportRecords(analyzeJsonImport(input), [input.selection]);
        const probe = record.transport === 'stdio'
          ? { kind: await probeImportedStdio(record, config.requestTimeoutMs) }
          : await validateConnectionRecord(record, { timeoutMs: config.requestTimeoutMs, t });
        const { kind } = probe;
        if (kind === 'redirect') {
          return { ok: false, message: probe.message, detail: { kind, code: probe.code } };
        }
        return kind === 'connected'
          ? { ok: true, message: t('测试通过，等待启用') }
          : { ok: false, message: t('测试失败（{kind}）', { kind }), detail: { kind } };
      } catch (error) { return importError(error); }
    },

    async enableJsonImport(input, caller) {
      try {
        const verifyReview = () => reviewedImportRecords(analyzeJsonImport(input), input.selection);
        const records = verifyReview();
        return await queueJsonImport(records, () => commitJsonImport(verifyReview(), [], validateScopeTarget(input), caller, verifyReview));
      } catch (error) { return importError(error); }
    },

    async installFromUrl(url, scopeInput = {}, caller) {
      try {
        const downloadUrl = assertPublicInstallUrl(url);
        const response = await fetch(downloadUrl.href, {
          signal: AbortSignal.timeout(config.requestTimeoutMs),
          redirect: 'error',
        }).catch((error) => {
          if (error?.cause?.message === 'unexpected redirect') {
            throw new Error(t('定义下载不允许重定向'), { cause: error });
          }
          throw error;
        });
        assertPublicInstallUrl(response.url || downloadUrl);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await readLimitedJson(response);
        const list = Array.isArray(data) ? data : Array.isArray(data?.connectors) ? data.connectors : [data];
        const normalized = list.map((raw) => auditDescriptor(normalizeConnectorDescriptor(auditRawDescriptor(raw), { t })));
        if (caller?.fromTool && [...state.connections.values()].some(record => requiresSessionAllowlist(record)
            && normalized.some(d => d.id === record.connectorId))) return panelRequired();
        for (const d of normalized) state.dynamic.set(d.id, d);
        await catalogStore.putDynamic([...state.dynamic.values()]);
        await recomputeMerged();
        if (normalized.length === 1) {
          const one = normalized[0];
          if (one.auth.mode === 'none' || one.auth.mode === 'oauth2-pkce') {
            return api.connect(one.id, undefined, undefined, scopeInput, undefined, caller);
          }
          return { ok: true, message: t(`已安装连接器 "{name}"（需凭据，请用 mcp_connector_configure）`, { name: one.name }), detail: { connectorId: one.id } };
        }
        return { ok: true, message: t(`已安装 {count} 个连接器，可在目录中连接`, { count: normalized.length }), detail: { ids: normalized.map((d) => d.id) } };
      } catch (error) {
        return { ok: false, message: t(`URL 安装失败: {error}`, { error: error.message }) };
      }
    },

    async exportConfig(caller) {
      const records = [...state.connections.values()].filter(record => visibleToCaller(record, caller));
      const json = stringifyRedactedExport(records, { t });
      const oauthConnectionCount = records.filter((record) => record.auth?.mode === 'oauth').length;
      return {
        ok: true,
        message: t(`已生成 {count} 条连接的脱敏配置；{oauthCount} 条 OAuth 连接需在目标设备重新授权`, { count: records.length, oauthCount: oauthConnectionCount }) + sessionReselectionNotice(records, { t }),
        detail: {
          json,
          connectionCount: records.length,
          portableConnectionCount: records.length - oauthConnectionCount,
          oauthConnectionCount,
          redacted: true,
        },
      };
    },

    async listSnapshots(caller) {
      if (!config.persistSecrets) {
        return { ok: true, message: t('当前为不持久化模式，不保存配置快照'), detail: { items: [], persistenceEnabled: false } };
      }
      const entries = await snapshotStore.entries();
      const items = entries
        .filter(([, snapshot]) => !caller?.fromTool || !protectedSnapshot(snapshot))
        .map(([, snapshot]) => snapshotPublicSummary(snapshot, state.grants))
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      return { ok: true, message: t(`共 {count} 个本机配置快照（最多保留 {limit} 个）`, { count: items.length, limit: SNAPSHOT_LIMIT }), detail: { items, persistenceEnabled: true } };
    },

    async createSnapshot(label, caller) {
      if (caller?.fromTool && [...state.connections.keys()].some(restrictedKey)) return panelRequired();
      if (!config.persistSecrets) return { ok: false, message: t('当前为不持久化模式，不能保存包含本机凭据的配置快照') };
      const cleanLabel = String(label ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
      const reason = cleanLabel ? `manual:${cleanLabel}` : 'manual';
      let snapshot;
      try {
        snapshot = await captureConnectionSnapshot(reason, [...state.connections.keys()]);
      } catch (error) {
        return { ok: false, message: error.message };
      }
      return {
        ok: true,
        message: t(`已创建本机配置快照（{count} 条连接）`, { count: snapshot.records.length }),
        detail: snapshotPublicSummary(snapshot, state.grants),
      };
    },

    async previewSnapshot(snapshotId, caller) {
      const snapshot = await snapshotStore.get(String(snapshotId ?? ''));
      if (!snapshot) return { ok: false, message: t(`配置快照 "{snapshotId}" 不存在`, { snapshotId: snapshotId }) };
      if (caller?.fromTool && protectedSnapshot(snapshot)) return panelRequired();
      const summary = snapshotPublicSummary(snapshot, state.grants);
      const removeKeys = snapshot.absentKeys.filter((key) => state.connections.has(key));
      const oauthRemovalCount = removeKeys.filter((key) => state.connections.get(key)?.auth?.mode === 'oauth').length;
      return {
        ok: true,
        message: summary.restorable
          ? t('快照可恢复：将恢复 {restoreCount} 条、移除 {removeCount} 条变更后新增连接{oauthNote}', {
            restoreCount: summary.existingCount,
            removeCount: removeKeys.length,
            oauthNote: oauthRemovalCount
              ? t('；其中 {count} 条 OAuth 连接将尝试撤销未共享的授权', { count: oauthRemovalCount })
              : '',
          })
          : t('快照含已撤销或失效的 OAuth 授权，不能伪恢复；请先从市场重新授权'),
        detail: {
          ...summary,
          restoreKeys: snapshot.records.map((record) => record.key),
          removeKeys,
          oauthRemovalCount,
        },
      };
    },

    async restoreSnapshot(snapshotId, { fromTool = false, owner = false } = {}) {
      const snapshot = await snapshotStore.get(String(snapshotId ?? ''));
      if (!snapshot) return { ok: false, message: t(`配置快照 "{snapshotId}" 不存在`, { snapshotId: snapshotId }) };
      return queueConnectionKeys(snapshot.targetKeys, async () => {
        if (snapshot.targetKeys.some(unreadableConnection)) {
          return { ok: false, message: unreadableConnectionMessage() };
        }
        if (protectedSnapshot(snapshot) && !config.persistSecrets) return { ok: false, message: memoryPolicyError() };
        if ((fromTool || !owner) && protectedSnapshot(snapshot)) {
          return { ok: false, message: t('涉及会话允许列表，请在连接器面板恢复快照') };
        }
        const summary = snapshotPublicSummary(snapshot, state.grants);
        if (!summary.restorable) {
          return {
            ok: false,
            message: t('该快照引用的 OAuth Grant 已撤销、缺失或需重新授权；本机快照不能恢复服务端授权，请从市场重新连接'),
            detail: summary,
          };
        }
        const describedKeys = new Set([...snapshot.records.map((record) => record.key), ...snapshot.absentKeys]);
        if (describedKeys.size !== snapshot.targetKeys.length || snapshot.targetKeys.some((key) => !describedKeys.has(key))) {
          return { ok: false, message: t('配置快照目标范围不完整，已拒绝恢复') };
        }
        try {
          const previousGrantKeys = new Set(snapshot.targetKeys
            .map((key) => state.connections.get(key)?.auth?.grantKey)
            .filter(Boolean));
          // A partial publication may temporarily drop the last reference.
          // Keep rollback credentials reserved too, without requiring an
          // already-missing old grant to restore a valid snapshot.
          const grantKeys = new Set(snapshot.records.filter(record => record.auth?.mode === 'oauth').map(record => record.auth.grantKey));
          for (const key of previousGrantKeys) if (state.grants.has(key)) grantKeys.add(key);
          const restored = await withGrantReferences(grantKeys, () => replaceConnectionSet(snapshot.targetKeys, snapshot.records));
          for (const key of snapshot.targetKeys) await deleteLastSuccessfulTools(key);
          let retiredGrantCount = 0;
          for (const grantKey of previousGrantKeys) {
            if ((await retireGrantIfUnused(grantKey, { revoke: true })).localCredentialsRemoved) retiredGrantCount += 1;
          }
          return withBatchVisibility(restored, {
            ok: true,
            message: t(`已从快照恢复 {count} 条连接；重复执行结果保持一致`, { count: restored.length }),
            detail: { ...snapshotPublicSummary(snapshot, state.grants), restoredKeys: restored.map((record) => record.key), retiredGrantCount },
          });
        } catch (error) {
          return error?.connectionRecord
            ? connectionSetupFailure(error, t('快照恢复失败'), t('已保留恢复前配置，请修正后重试'))
            : { ok: false, message: t(`快照恢复失败: {error}`, { error: error.message }) };
        }
      });
    },

    async status({ workspaceId, includeScenarios = false } = {}, caller) {
      const sessionInjection = hostSessionInjection.capabilities();
      const items = [];
      // Host drafts identify a server by name. A second visible binding to
      // that same public name makes the destination ambiguous.
      const scenarioCards = new Map();
      const visibleNames = new Map();
      if (includeScenarios === true) {
        for (const card of state.merged) {
          if (card.prompts?.some(p => p.scenario)) scenarioCards.set(card.id, card);
        }
        for (const record of state.connections.values()) {
          if (record.enabled === false || !connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceId)) continue;
          visibleNames.set(record.serverName, (visibleNames.get(record.serverName) ?? 0) + 1);
        }
      }
      for (const [key, record] of state.connections) {
        if (!visibleToCaller(record, caller)) continue;
        const check = connectionChecks.get(key);
        const failure = grantFailure(record);
        const health = failure ? healthSummary(record.connectorId, [record], [failure])
          : check?.record === record && !check.summary.diagnostic.legacyConflict ? check.summary : observedHealth(record.connectorId, [record]);
        const recordHealth = health?.results?.find((result) => result.serverKey === record.serverKey || result.serverName === record.serverName);
        const diagnostic = diagnosticForRecord(health, recordHealth);
        const scope = scopeDetail(record, workspaceId);
        const blocked = pendingAccess(record);
        const sessionVisibilityPending = !blocked && hostSessionInjection.visibilityPending(record);
        let scenarios;
        let grantInfo = null;
        if (record.auth?.grantKey) {
          const g = state.grants.get(record.auth.grantKey);
          if (g && !failure && !diagnostic?.legacyConflict && visibleNames.get(record.serverName) === 1) {
            scenarios = installedScenarioFields(scenarioCards.get(record.connectorId), record, {
              includeScenarios, visibleInWorkspace: scope.visibleInWorkspace,
              issuer: canonicalIssuer(g.grant.issuer), authorizedResources: g.grant.authorizedResources,
            });
          }
          grantInfo = g
            ? {
                grantKey: record.auth.grantKey,
                accessTokenExpiresAt: g.grant.accessTokenExpiresAt,
                needsReauth: !!g.needsReauth,
                refreshFailureKind: g.refreshFailureKind,
                lastRefreshError: g.lastRefreshError,
                refreshRetryAt: g.refreshRetryAt,
              }
            : { grantKey: record.auth.grantKey, missing: true };
        }
        items.push({
          key,
          name: record.name,
          connectorId: record.connectorId,
          kind: record.kind,
          canRename: connectionDisplayNameEditable(record),
          canEditConfiguration: connectionConfigurationEditable(record),
          canEditLocalOverrides: canEditLocalOverrides(record),
          hasLocalOverrides: Boolean(record.localOverrides),
          serverName: record.serverName,
          url: record.url,
          transport: record.transport,
          endpoint: record.transport === 'stdio' ? `stdio · ${record.command}` : record.url,
          insecurePrivateNetwork: record.allowInsecurePrivateNetwork === true,
          enabled: record.enabled !== false,
          injectionMode: normalizeInjectionMode(record.injectionMode),
          ...(record.injectionMode === 'session-allowlist' ? { sessionAllowlistEmpty: !record.sessionAllowlist?.sessionIds?.length } : {}),
          injectionLabel: record.injectionMode === 'session-allowlist' ? t('指定会话可用')
            : record.injectionMode === 'session' ? t('按会话启用（实验）') : t('始终注入'),
          sessionVisibilityPending,
          sessionInjectionIssue: blocked ? domain.issue()
            : sessionVisibilityPending ? visibilityIssue() : sessionInjection.unavailableReason,
          sessionInjectionMissingCapabilities: sessionInjection.missingCapabilities,
          authMode: record.oauthDiscovery ? 'oauth' : record.auth?.mode ?? 'none',
          customOAuth: Boolean(record.oauthDiscovery),
          pendingAuthorization: record.pendingAuthorization === true,
          grant: grantInfo,
          lastError: record.lastError ?? null,
          connectionState: record.pendingAuthorization ? 'authorization-required' : record.enabled === false && !legacyMigrationNeedsReauth(record)
            ? 'disabled' : diagnostic?.state ?? health?.connectionState ?? 'unknown',
          healthCheckedAt: health?.checkedAt ?? null,
          lastSuccessfulAt: diagnostic?.lastSuccessfulAt ?? null,
          healthMessage: diagnostic?.message ?? null,
          diagnostic,
          connectionPolicy: directPolicyEffect('connection', record.connectorId),
          serverPolicy: serverPolicy(record),
          scope,
          ...scenarios,
        });
      }
      return {
        ok: true,
        message: `${
          workspaceId
            ? t('共 {count} 条连接；已标记当前 Workspace 可见性', { count: items.length })
            : t('共 {count} 条连接；未指定 Workspace，展示全部范围', { count: items.length })
        }`,
        detail: {
          items,
          scope: scopeDocumentDetail(workspaceId),
          sessionInjection,
        },
      };
    },

    async healthCheck(connectorId, workspaceId, connectionKey, caller) {
      const scoped = Boolean(workspaceId || connectionKey);
      const current = record => discoveryCurrent(record, workspaceId, caller, scoped);
      const candidates = (scoped ? explorerRecords(workspaceId) : [...state.connections.values()])
        .filter(record => visibleToCaller(record, caller));
      if (connectorId && !candidates.some(record => record.connectorId === String(connectorId))) {
        return { ok: false, message: t('连接不存在、已停用或当前工作区不可见') };
      }
      if (connectionKey && !candidates.some((record) => record.key === connectionKey && (!connectorId || record.connectorId === connectorId))) {
        return { ok: false, message: t('连接不存在、已停用或当前工作区不可见') };
      }
      const targetIds = connectorId
        ? [String(connectorId)]
        : [...new Set(candidates.filter(record => !connectionKey || record.key === connectionKey).map((record) => record.connectorId).filter(Boolean))];
      const summaries = [];
      const checked = [];
      for (const id of targetIds) {
        const records = candidates.filter((record) => record.connectorId === id
          && (!connectionKey || record.key === connectionKey));
        const enabledRecords = records.filter((record) => record.enabled !== false);
        if (!enabledRecords.every(current)) return discoveryChanged();
        checked.push(...enabledRecords);
        if (records.length === 0 || enabledRecords.length === 0) {
          const summary = healthSummary(id, records, [], Date.now());
          if (!scoped) state.health.set(id, summary);
          summaries.push(summary);
          continue;
        }
        const immediateResults = [];
        const checkable = [];
        for (const record of enabledRecords) {
          const failure = grantFailure(record);
          if (failure) immediateResults.push(failure);
          else if (record.transport === 'stdio') {
            const registered = registeredStdioTools(record);
            if (registered.tools.length > 0) {
              immediateResults.push({
                ok: true,
                kind: 'connected',
                serverKey: record.serverKey,
                serverName: record.serverName,
                toolCount: registered.tools.length,
                message: t(`Host 已注册 {count} 个工具`, { count: registered.tools.length }),
              });
            } else {
              const code = registered.error
                ? 'host-status-error'
                : registered.supported ? 'host-tools-pending' : 'host-status-unavailable';
              immediateResults.push({
                ok: true,
                kind: 'managed',
                code,
                serverKey: record.serverKey,
                serverName: record.serverName,
                message: registered.error
                  ? t('Host 工具注册状态读取失败')
                  : registered.supported
                    ? t('Host 尚未注册该 stdio Server 的工具')
                    : t('当前 Host 无法读取 stdio 工具注册状态'),
              });
            }
          } else checkable.push(record);
        }
        const version = connectionKey && reconnectVersions.get(records[0]);
        let checkedResults = [];
        if (checkable.length > 0) {
          const validation = await validateConnectionRecords(checkable, {
            timeoutMs: Math.min(config.requestTimeoutMs, 5_000),
            concurrency: 4,
            fetchForRecord: record => discoveryFetch(() => current(record)),
            grants: grantMap(),
            t,
          });
          if (!enabledRecords.every(current)) return discoveryChanged();
          checkedResults = validation.detail.results;
          if (connectionKey && checkedResults[0]?.kind === 'auth'
              && version !== reconnectVersions.get(records[0])) return discoveryChanged();
        }
        const summary = cacheHealth(id, records, [...immediateResults, ...checkedResults]);
        if (connectionKey && state.connections.get(connectionKey) === records[0]) {
          const outcome = [...immediateResults, ...checkedResults][0];
          if (outcome && !outcome.ok) {
            const prior = discoveryPlans.get(connectionKey);
            discoveryPlans.set(connectionKey, { record: records[0], ...nextDiscovery(prior?.record === records[0] ? prior : null, { ok: false, errorKind: outcome.kind, retryAfterMs: outcome.retryAfterMs }) });
          } else if (outcome?.ok && clearAuthPause(records[0])) {
            scheduleDiscovery(records[0]);
          }
        }
        summaries.push(summary);
      }
      if (!checked.every(current)) return discoveryChanged();
      const healthy = summaries.filter((item) => item.connectionState === 'healthy').length;
      const unknown = summaries.filter((item) => item.connectionState === 'unknown').length;
      const attention = summaries.filter((item) => ['reauth', 'recovering', 'degraded', 'unavailable'].includes(item.connectionState)).length;
      return {
        ok: true,
        message: targetIds.length === 0
          ? t('暂无已配置连接')
          : t('已检查 {count} 个连接器：{healthy} 个正常{unknown}{attention}', {
            count: summaries.length,
            healthy,
            unknown: unknown ? t('，{count} 个状态未知', { count: unknown }) : '',
            attention: attention ? t('，{count} 个需处理', { count: attention }) : '',
          }),
        detail: { items: summaries, healthy, unknown, attention },
      };
    },

    async migrationPreview({ scanStored = false } = {}) {
      const { candidates, warnings } = await readLegacyGrantCandidates(ctx.storageDomain, { openClosed: scanStored, t });
      const plans = legacyMigrationPlans(candidates);
      const items = plans.map((plan) => plan.summary);
      const pendingCount = items.filter((item) => item.migratable && !item.alreadyMigrated).length;
      const blocked = items.find(item => item.blockedReason);
      const conflicts = [...state.connections.values()]
        .filter((record) => record.auth?.mode === 'oauth')
        .map((record) => grantFailure(record)?.legacyConflict).filter(Boolean);
      const pendingLegacyDisable = summarizeLegacyConflicts(conflicts);
      return {
        ok: true,
        message: pendingCount > 0
          ? t('检测到 {count} 个可迁移的旧企查查授权', { count: pendingCount })
          : blocked?.blockedReason ?? (conflicts.length ? conflicts[0].message : t('未发现待迁移的旧企查查授权')),
        detail: { items, pendingCount, pendingLegacyDisable, warnings, destructive: false },
      };
    },

    async migrateLegacy(candidateIds = []) {
      const { candidates, warnings } = await readLegacyGrantCandidates(ctx.storageDomain, { openClosed: true, t });
      const selected = candidateIds.length > 0 ? candidates.filter((candidate) => candidateIds.includes(candidate.id)) : candidates;
      const plans = legacyMigrationPlans(selected);
      const migrated = [];
      const skipped = [];
      const conflicts = [];
      let reauthRequired = false;
      for (const plan of plans) {
        if (plan.summary.blockedReason) {
          skipped.push(plan.summary.connectorName);
          warnings.push(plan.summary.blockedReason);
          continue;
        }
        if (!plan.summary.migratable) { skipped.push(t('{sourcePlugin}(未匹配当前目录)', { sourcePlugin: plan.summary.sourcePlugin })); continue; }
        const planConflicts = plan.matchedServers.map((server, index) =>
          legacyProvisionConflict(state.connections.get(plan.connectionKeys[index]) ?? server)).filter(Boolean);
        if (plan.candidate.grant.accessTokenExpiresAt <= Date.now() && !plan.candidate.grant.refreshToken) {
          for (const conflict of planConflicts) conflict.reauthRequired = true;
        }
        conflicts.push(...planConflicts);
        for (const conflict of planConflicts) warnLegacyConflict(conflict);
        if (plan.summary.alreadyMigrated) {
          skipped.push(t('{connectorName}(已迁移)', { connectorName: plan.summary.connectorName }));
          reauthRequired ||= plan.connectionKeys.some((key) => {
            const entry = state.grants.get(state.connections.get(key)?.auth?.grantKey);
            return !entry || entry.needsReauth || (!entry.grant.refreshToken && entry.grant.accessTokenExpiresAt <= Date.now());
          });
          continue;
        }
        const entry = await copyLegacyAuthorization(plan, planConflicts.length > 0);
        const grant = entry.grant;
        const grantKey = grant.key;
        const pending = grant.legacySource.pending;
        let provisionNow = !pending;
        let lastError;
        if (pending) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
          reauthRequired ||= grant.accessTokenExpiresAt <= Date.now() && !grant.refreshToken;
          lastError = planConflicts[0]?.message ?? t('旧授权等待交接，请完整退出并重启 DSH');
        } else if (grant.accessTokenExpiresAt <= Date.now()) {
          try { await refreshGrantWithRecovery(grantKey, 'legacy-migration'); }
          catch (error) {
            const permanent = error.refreshFailure?.permanent === true;
            reauthRequired ||= permanent;
            provisionNow = false;
            lastError = permanent
              ? t('旧授权已失效，请重新连接：{error}', { error: error.refreshFailure?.message ?? error.message })
              : t('旧授权刷新暂时失败，正在自动重试：{error}', { error: error.refreshFailure?.message ?? error.message });
          }
        } else {
          scheduleRefresh(grantKey);
        }
        const records = toConnectionRecords(plan, grantKey, { lastError }).filter((record) => !state.connections.has(record.key));
        for (const record of records) {
          if (provisionNow) await upsertRecord(record);
          else await persistRecord(record);
        }
        migrated.push({ connectorId: plan.connector.id, keys: records.map((record) => record.key), enabled: true, restartRequired: pending });
      }
      const pendingLegacyDisable = summarizeLegacyConflicts(conflicts, { reauthRequired });
      const detail = { migrated, skipped, warnings, sourceCredentialsPreserved: true, pendingLegacyDisable };
      const blocked = plans.find(plan => plan.summary.blockedReason);
      if (blocked && !migrated.length) return { ok: false, message: blocked.summary.blockedReason, detail };
      return {
        ok: true,
        message: !config.persistSecrets && (migrated.length || pendingLegacyDisable.restartRequired)
          ? t('当前仅在内存中保存授权。完整重启 DSH 后，请再次检测并复制旧授权。')
          : pendingLegacyDisable.restartRequired
            ? t('旧授权已复制。请处理 {plugins} 的迁移冲突，然后完整重启 DSH。', { plugins: pendingLegacyDisable.pluginIds.join('、') })
            : reauthRequired ? t('旧授权已失效，请在市场中重新授权。')
              : migrated.length === 0 ? t('没有需要迁移的旧授权')
                : t('已复制 {count} 组旧授权；原插件与原凭据均保留', { count: migrated.length }),
        detail,
      };
    },

    async renameConnection(key, name) {
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };
      if (!connectionDisplayNameEditable(record)) {
        return { ok: false, message: t('仅用户自定义或 JSON 导入的连接可修改显示名；市场连接器名称由目录维护') };
      }

      let nextName;
      try {
        nextName = normalizeConnectionDisplayName(name, { t });
      } catch (error) {
        return { ok: false, message: t(`重命名失败: {error}`, { error: error.message }) };
      }
      if (nextName === record.name) {
        return {
          ok: true,
          message: t(`连接显示名未变更："{name}"`, { name: record.name }),
          detail: { key: record.key, name: record.name, serverName: record.serverName, unchanged: true, snapshotId: null },
        };
      }

      let snapshot;
      try {
        snapshot = await captureConnectionSnapshot('rename', [key]);
        const next = { ...record, name: nextName, updatedAt: Date.now() };
        const persisted = await saveConnection(next);
        state.connections.set(key, persisted);
        return {
          ok: true,
          message: t(`已将连接显示名修改为 "{name}"`, { name: persisted.name }),
          detail: {
            key: persisted.key,
            name: persisted.name,
            serverName: persisted.serverName,
            enabled: persisted.enabled !== false,
            snapshotId: snapshot?.key ?? null,
          },
        };
      } catch (error) {
        await discardConnectionSnapshot(snapshot);
        return { ok: false, message: t(`重命名失败，已保留原显示名: {error}`, { error: error.message }) };
      }
    },

    async editableConnectionConfig(key, caller) {
      if (caller?.fromTool && restrictedKey(key)) return panelRequired();
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };
      try {
        return {
          ok: true,
          message: t(`已生成 "{name}" 的安全可编辑配置；保留标记将在本机合并，不会返回已有敏感值`, { name: record.name }),
          detail: editableConnectionConfiguration(record),
        };
      } catch (error) {
        return { ok: false, message: t(`读取可编辑配置失败: {error}`, { error: error.message }) };
      }
    },

    async editableLocalOverrides(key) {
      const record = state.connections.get(key);
      if (!record || !canEditLocalOverrides(record)) return { ok: false, message: t('仅无凭据的市场 stdio 连接支持本地参数覆盖') };
      return { ok: true, detail: { json: editableLocalOverrides(record) } };
    },

    async applyLocalOverrides(key, json, reset = false) {
      const current = state.connections.get(key);
      if (!current || (!canEditLocalOverrides(current) && !(reset === true && current.localOverrides))) {
        return { ok: false, message: t('当前连接不支持本地参数覆盖') };
      }
      let localOverrides;
      try { localOverrides = reset === true ? undefined : normalizeLocalOverrides(current, json); }
      catch (error) { return { ok: false, message: error.message }; }
      try {
        const next = { ...current, localOverrides, updatedAt: Date.now() };
        const { snapshot } = await commitWithSnapshot([next], 'local-overrides');
        return { ok: true, message: reset === true ? t('已清除本地覆盖，恢复市场参数') : t('已保存本地参数覆盖；启用的连接已重新加载'), detail: { key, snapshotId: snapshot?.key ?? null } };
      } catch (error) {
        // Startup/storage errors may contain command arguments or env values.
        if (error.rollbackErrors?.length) return {
          ok: false,
          message: error.recoverySnapshotId
            ? t('本地参数更新失败且自动回滚未完成，已保留操作前快照；请修复本机存储或启动问题后，从配置快照恢复并核对连接状态')
            : t('本地参数更新失败且自动回滚未完成；请检查本机存储、Host 日志与连接状态'),
          detail: { recoveryRequired: true, snapshotId: error.recoverySnapshotId ?? null },
        };
        return { ok: false, message: t('本地参数更新失败，已尝试恢复原配置；请检查本机 Host 日志与连接状态') };
      }
    },

    async reconfigureConnection(key, json) {
      const current = state.connections.get(key);
      if (!current) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };
      try {
        const next = normalizeConnectionReconfiguration(current, json, { t });
        const validation = await validateConnectionRecords([next], { timeoutMs: config.requestTimeoutMs });
        if (!validation.ok) {
          return {
            ...validation,
            message: `${validation.message.replace(t('。未保存连接，请修正后重试。'), '')}${t('。已保留原连接和配置，请修正后重试。')}`,
          };
        }
        const { committed: [committed], snapshot } = await commitWithSnapshot([next], 'reconfigure');
        await deleteLastSuccessfulTools(committed.key);
        if (committed.connectorId && committed.enabled !== false) {
          cacheHealth(committed.connectorId, [committed], readinessResults([committed], validation.detail.results));
        }
        return {
          ok: true,
          message: committed.enabled === false
            ? t('已保存 "{name}" 的配置；连接保持停用', { name: committed.name })
            : t('已保存并重新连接 "{name}"', { name: committed.name }),
          detail: {
            key: committed.key,
            name: committed.name,
            serverName: committed.serverName,
            transport: committed.transport,
            enabled: committed.enabled !== false,
            snapshotId: snapshot?.key ?? null,
          },
        };
      } catch (error) {
        return error?.connectionRecord
          ? connectionSetupFailure(error, t('更新配置失败'), t('已保留原连接和配置，请修正后重试'))
          : { ok: false, message: t(`更新配置失败，已保留原连接和配置: {error}`, { error: error.message }) };
      }
    },

    async setEnabled(key, enabled) {
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };
      if (record.pendingAuthorization && enabled) return { ok: false, message: t('请先点击进行身份验证') };
      const next = { ...record, enabled: !!enabled, updatedAt: Date.now() };
      if (next.enabled) {
        try {
          const { committed: [committed], snapshot } = await commitWithSnapshot([next], 'set-enabled');
          if (committed.connectorId) cacheHealth(committed.connectorId, [committed], readinessResults([committed]));
          return { ok: true, message: t(`已启用 "{name}"`, { name: committed.name }), detail: { snapshotId: snapshot?.key ?? null } };
        } catch (error) {
          return connectionSetupFailure(error, t('启用失败'), t('已保留启用前配置，请修正后重试'));
        }
      }
      let snapshot;
      try {
        snapshot = await captureConnectionSnapshot('set-enabled', [key]);
        await disable(ctx, config, next);
        await persistRecord(next);
      } catch (error) {
        await provision(ctx, config, record, grantMap(), { failOnStartupError: false }).catch((rollbackError) => {
          logger.error(`disable rollback "${record.key}" failed: ${rollbackError.message}`);
        });
        await discardConnectionSnapshot(snapshot);
        return { ok: false, message: t(`停用失败，已保留原连接: {error}`, { error: error.message }) };
      }
      return { ok: true, message: t(`已停用 "{name}"`, { name: next.name }), detail: { snapshotId: snapshot?.key ?? null } };
    },

    /**
     * 重新建立一条已启用连接的 Host 条目，并复检它的连接状态。
     *
     * Host 的 mcp-client 连续重连失败后会注销工具且不再自发重试（日志：giving up after
     * 10 consecutive failed reconnect attempts），此前只有停用/启用或重启 Host 能恢复。
     * 这里用与停用/启用相同的 loader 序列触发一次真正的重连，并在有界时间内等待 stdio
     * 工具重新注册；不修改连接记录、凭据、范围或注入模式。
     */
    async reconnect(key) {
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };
      if (record.enabled === false) return { ok: false, message: t(`连接 "{name}" 已停用；请先启用再重新连接`, { name: record.name }) };
      const failure = grantFailure(record);
      if (failure) return { ok: false, message: failure.message };
      try {
        await disable(ctx, config, record);
        if (state.connections.get(key) !== record) return { ok: false, message: t('连接配置已变化，请重新检查后重试') };
        await provision(ctx, config, record, grantMap(), { failOnStartupError: false });
      } catch (error) {
        return connectionSetupFailure(error, t('重新连接失败'), t('已保留连接配置，但 Host 条目可能仍停用；请检查后重新连接'));
      }
      // JSON and custom connections share a connectorId, not an access policy.
      // Only the entry just rebuilt may be probed or contribute tool counts.
      if (state.connections.get(key) !== record) return { ok: false, message: t('连接配置已变化，请重新检查状态') };
      let registeredTools = 0;
      let result;
      if (record.transport === 'stdio') {
        const registered = await waitForStdioToolRegistration(record);
        registeredTools = registered.tools.length;
        const server = { ok: true, serverKey: record.serverKey, serverName: record.serverName };
        result = registeredTools ? {
          ...server, kind: 'connected', toolCount: registeredTools,
          message: t(`Host 已注册 {count} 个工具`, { count: registeredTools }),
        } : {
          ...server, kind: 'managed',
          code: registered.error ? 'host-status-error' : registered.supported ? 'host-tools-pending' : 'host-status-unavailable',
          message: registered.error
            ? t('Host 工具注册状态读取失败')
            : registered.supported ? t('Host 尚未注册该 stdio Server 的工具') : t('当前 Host 无法读取 stdio 工具注册状态'),
        };
      } else {
        result = await validateConnectionRecord(record, {
          timeoutMs: Math.min(config.requestTimeoutMs, 5_000),
          grants: grantMap(), t,
        });
      }
      if (state.connections.get(key) !== record) return { ok: false, message: t('连接配置已变化，请重新检查状态') };
      const summary = cacheHealth(record.connectorId, [record], [result]);
      const healthy = summary.connectionState === 'healthy';
      if (healthy) {
        reconnectVersions.set(record, Symbol());
        clearAuthPause(record);
        scheduleDiscovery(record);
      }
      return {
        ok: healthy,
        message: healthy
          ? t('已重新连接 "{name}"{tools}', {
            name: record.name,
            tools: registeredTools > 0 ? t('：Host 已注册 {count} 个工具', { count: registeredTools }) : '',
          })
          : t('已重建 "{name}" 的 Host 条目，但当前仍为{state}：{message}', {
            name: record.name,
            state: summary.label,
            message: summary.diagnostic?.message ?? t('请稍后重试'),
          }),
        detail: { connectorId: record.connectorId, key: record.key, connectionState: summary.connectionState, registeredTools },
      };
    },

    async sessionAllowlist(key, owner) {
      if (owner !== true) return { ok: false, message: t('请从已验证的 Host 所有者界面管理会话允许列表') };
      try { domain.assertCurrent(); } catch (error) { return { ok: false, message: error.message }; }
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t('连接 "{key}" 不存在', { key }) };
      return { ok: true, detail: {
        injectionMode: normalizeInjectionMode(record.injectionMode, { t }),
        sessionIds: [...(record.sessionAllowlist?.sessionIds ?? [])],
        readOnlyReason: !config.persistSecrets && storedKeys.has(key) ? memoryPolicyError() : null,
        revision: injectionRevision(record),
        persistent: config.persistSecrets === true,
      } };
    },

    async retrySessionVisibility(key, owner) {
      if (owner !== true) return { ok: false, message: t('请从已验证的 Host 所有者界面管理会话允许列表') };
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t('连接 "{key}" 不存在', { key }) };
      try {
        domain.assertCurrent();
        if (pendingAccess(record)) return { ok: false, message: domain.issue() };
        hostSessionInjection.assertAvailable();
        // Reapply the current policy without rewriting IDs, revisions or snapshots.
        hostSessionInjection.refresh();
        if (hostSessionInjection.visibilityPending(record)) return pendingVisibilityResult(record);
        return { ok: true, message: t('已同步此连接的工具可见性') };
      } catch (error) { return { ok: false, message: error.message }; }
    },

    setInjectionMode: withInjectionWarnings(async (key, mode, input = {}, owner = false) => {
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };
      const restricted = mode === 'session-allowlist';
      const wasRestricted = record.injectionMode === 'session-allowlist';
      let snapshot;
      try {
        if (mode === undefined) throw new Error(t('工具注入模式无效'));
        const injectionMode = normalizeInjectionMode(mode, { t });
        if (restricted || wasRestricted) {
          if (owner !== true) throw new Error(t('请从已验证的 Host 所有者界面管理会话允许列表'));
          if (!config.persistSecrets && storedKeys.has(key)) throw new Error(memoryPolicyError());
          domain.assertCurrent();
          if (input.expectedRevision !== injectionRevision(record)) throw new Error(t('连接配置已变化，请重新检查后重试'));
        }
        if (injectionMode !== 'always') hostSessionInjection.assertAvailable();
        const previous = record.sessionAllowlist?.sessionIds ?? [];
        const sessionIds = restricted ? await checkedSessionIds(input.sessionIds, previous) : [];
        if (normalizeInjectionMode(record.injectionMode) === injectionMode
            && JSON.stringify(previous) === JSON.stringify(sessionIds)) {
          if (pendingAccess(record)) return { ok: false, message: domain.issue() };
          if (hostSessionInjection.visibilityPending(record)) {
            hostSessionInjection.refresh();
            if (hostSessionInjection.visibilityPending(record)) return pendingVisibilityResult(record, { unchanged: true });
          }
          return {
            ok: true,
            message: restricted ? t('会话允许列表未变化') : injectionMode === 'session'
              ? t('"{name}" 已是“按会话启用”', { name: record.name })
              : t('"{name}" 已是“始终注入”', { name: record.name }),
            detail: { key, injectionMode, unchanged: true },
          };
        }
        snapshot = await captureConnectionSnapshot('set-injection-mode', [key]);
        const next = { ...record, injectionMode, updatedAt: Date.now() };
        if (restricted) next.sessionAllowlist = { sessionIds };
        else delete next.sessionAllowlist;
        await whileProvisioning(restrictionTargets([next], [record]), async () => {
          await persistRecord(next);
          hostSessionInjection.forgetConnection(key);
          hostSessionInjection.refresh();
        });
        if (pendingAccess(next)) return { ok: false, message: domain.issue() };
        if (hostSessionInjection.visibilityPending(next)) {
          return pendingVisibilityResult(next, { snapshotId: snapshot?.key ?? null });
        }
        return {
          ok: true,
          message: restricted
            ? t('已保存会话允许列表，已选择 {count} 个会话', { count: sessionIds.length })
            : injectionMode === 'session'
              ? t('已将 "{name}" 设为按会话启用；连接保持在线，业务工具默认隐藏', { name: next.name })
              : t('已将 "{name}" 设为始终注入', { name: next.name }),
          detail: { key, injectionMode, snapshotId: snapshot?.key ?? null },
        };
      } catch (error) {
        if (pendingAccess(record)) return { ok: false, message: domain.issue() };
        await discardConnectionSnapshot(snapshot);
        return { ok: false, message: t(`修改工具注入模式失败，已保留原配置: {error}`, { error: error.message }) };
      }
    }),

    async sessionTools(input = {}, exec = {}) {
      try {
        const action = String(input.action ?? 'status');
        const agent = exec.agent;
        if (!agent) throw new Error(t('当前调用缺少 Agent 会话上下文'));
        if (action === 'status') {
          const detail = hostSessionInjection.status(agent);
          return {
            ok: true,
            message: t(`当前会话已激活 {activeCount} 个工具，会话层隐藏 {hiddenCount} 个工具（revision={revision}）`, { activeCount: detail.activeCount, hiddenCount: detail.hiddenCount, revision: detail.revision }),
            detail,
          };
        }
        if (action === 'search') {
          const workspaceId = workspaceIdForAgent(agent);
          // Scope the cache, discovery counts and session summary to the same workspace.
          // Filter before ranking so other connections cannot consume the result limit.
          const records = explorerRecords(workspaceId).filter((record) => record.injectionMode === 'session' && !pendingAccess(record));
          const searched = await api.toolSearch({
            query: input.query,
            connectionKey: input.connectionKey,
            connectorId: input.connectorId,
            limit: input.limit,
          }, records);
          if (!searched.ok) return searched;
          const session = hostSessionInjection.status(agent, {
            workspaceId, visibleKeys: new Set(records.map((record) => record.key)),
          });
          return {
            ok: true,
            message: t(`找到 {count} 个可按会话激活的精确工具`, { count: searched.detail.items.length }),
            detail: { ...searched.detail, session },
          };
        }
        if (action === 'preview-activate') {
          const detail = hostSessionInjection.previewActivation(agent, input);
          return {
            ok: true,
            message: t(`预览：将在当前会话激活 {count} 个精确工具，最长 {minutes} 分钟；需要用户确认`, { count: detail.publicNames.length, minutes: detail.ttlMinutes }),
            detail,
          };
        }
        if (action === 'activate') {
          const detail = hostSessionInjection.activate(agent, input);
          return {
            ok: true,
            message: t(`已在当前会话激活 {count} 个工具；从下一次模型推理边界生效`, { count: detail.activated.length }),
            detail,
          };
        }
        if (action === 'deactivate') {
          const detail = hostSessionInjection.deactivate(agent, input);
          return {
            ok: true,
            message: detail.changed
              ? t('已更新当前会话工具，剩余 {count} 个激活项', { count: detail.activeCount })
              : t('当前会话没有匹配的激活项'),
            detail,
          };
        }
        return { ok: false, message: t(`不支持的会话工具操作: {action}`, { action: action }) };
      } catch (error) {
        return { ok: false, message: t(`会话工具操作失败: {error}`, { error: error.message }) };
      }
    },

    async disconnect(key, signal, caller) {
      if (restrictedKey(key)) {
        if (caller?.owner !== true) return panelRequired();
        if (!config.persistSecrets && storedKeys.has(key)) return { ok: false, message: memoryPolicyError() };
      }
      const record = state.connections.get(key);
      if (!record) return { ok: false, message: t(`连接 "{key}" 不存在`, { key: key }) };

      const legacyOwnsAuthorization = record.auth?.mode === 'oauth' && legacyOwnsGrant(record.auth.grantKey);
      let snapshot;
      try {
        snapshot = await captureConnectionSnapshot('disconnect', [key]);
        await deleteConnectionRecordAtomically(record);
      } catch (error) {
        await discardConnectionSnapshot(snapshot);
        const failure = error?.connectionRecord
          ? connectionSetupFailure(error, t('断开失败'), t('已保留原连接，请修正后重试'))
          : { ok: false, message: t(`断开失败，已保留原连接: {error}`, { error: error.message }) };
        return { ...failure, detail: { ...failure.detail, disconnected: false,
          localCredentialsRemoved: false, remoteRevocation: 'not-attempted' } };
      }

      if (record.auth?.grantKey) {
        const grantKey = record.auth.grantKey;
        const outcome = await retireGrantIfUnused(grantKey, { revoke: !legacyOwnsAuthorization });
        const { localCredentialsRemoved, remoteRevocation, retained } = outcome;
        const name = record.name;
        let message, warning = false;
        if (retained === 'shared') {
          message = t('已断开 "{name}"（授权仍被其他连接共享）', { name });
        } else if (retained === 'pending') {
          warning = true;
          message = t('已断开 "{name}"，授权正在使用，待操作结束后再检查是否撤销', { name });
        } else if (retained) {
          warning = true;
          message = t('已断开 "{name}"（无法确认全部连接引用，已保留授权）', { name });
        } else if (legacyOwnsAuthorization && localCredentialsRemoved) {
          message = t('已断开 "{name}"，旧插件的授权已保留', { name });
        } else if (outcome.sharedToken && localCredentialsRemoved) {
          message = t('已断开 "{name}"（已移除本机授权记录，其他连接仍在使用该授权）', { name });
        } else if (remoteRevocation === 'succeeded' && localCredentialsRemoved) {
          message = t('已断开 "{name}"（已撤销授权；快照恢复仍需重新授权）', { name });
        } else {
          warning = true;
          const local = localCredentialsRemoved ? t('已移除本机授权记录。') : t('无法确认本机凭据已清理，请检查本机存储。');
          const remote = remoteRevocation === 'succeeded' ? t('服务端已确认撤销。')
            : remoteRevocation === 'failed' ? t('服务端撤销失败，请在服务商处检查授权。')
            : remoteRevocation === 'unknown' ? t('无法确认服务端撤销结果，请在服务商处检查授权。')
            : t('未向服务端发送撤销请求。');
          message = [t('已断开 "{name}"', { name }), local, remote].join(' ');
        }
        const active = state.grants.get(grantKey);
        return { ok: true, message, detail: {
          snapshotId: snapshot?.key ?? null, requiresReauthorization: !active || active.needsReauth,
          disconnected: true, localCredentialsRemoved, remoteRevocation, warning,
          ...(outcome.localCleanupFailed && { localCleanupFailed: true }),
        } };
      }

      return { ok: true, message: t(`已断开 "{name}"`, { name: record.name }), detail: { snapshotId: snapshot?.key ?? null, disconnected: true } };
    },

    async refreshCatalog() {
      if (!config.catalogUrl) {
        await recomputeMerged();
        const visibleCount = listCatalog(state.merged, { publishedOnly: true }).length;
        return { ok: true, message: t(`市场已刷新，共 {count} 个连接器`, { count: visibleCount }) };
      }
      try {
        clearTimeout(catalogTimer);
        await updateRemoteCatalog(undefined, { preferOrigin: true });
        const visibleCount = listCatalog(state.merged, { publishedOnly: true }).length;
        return { ok: true, message: t(`市场已刷新，共 {count} 个连接器`, { count: visibleCount }) };
      } catch (error) {
        return { ok: false, message: t(`刷新失败: {error}`, { error: error.message }) };
      }
    },

    async publish(connectorId, published) {
      const connector = state.merged.find((d) => d.id === connectorId);
      if (!connector) return { ok: false, message: t(`连接器 "{connectorId}" 不存在`, { connectorId: connectorId }) };
      state.overrides.set(connectorId, { id: connectorId, published: !!published });
      await catalogStore.putOverrides([...state.overrides.values()]).catch(() => {});
      await recomputeMerged();
      return { ok: true, message: published ? t('已将 "{name}" 上架', { name: connector.name }) : t('已将 "{name}" 下架', { name: connector.name }) };
    },

    async toolExplorer(input = {}) {
      const records = explorerRecords(input.workspaceId);
      const connections = records.map(explorerConnection);
      const selected = records.filter((record) => (!input.connectionKey || record.key === input.connectionKey)
        && (!input.serverName || record.serverName === input.serverName)
        && (!input.status || explorerConnection(record).status === input.status));
      const entries = selected.map((record) => cachedToolsForRecord(record)?.entry).filter(Boolean);
      const result = browseToolCatalog(entries, { query: input.query, offset: input.offset, limit: input.limit });
      const byKey = new Map(connections.map((item) => [item.connectionKey, item]));
      return { ok: true, message: t(`找到 {total} 个工具`, { total: result.total }), detail: {
        ...result, items: result.items.map((item) => ({ ...item, connection: byKey.get(item.connectionKey) })),
        connections, selectedConnections: selected.map(explorerConnection), discoveryOnly: true,
        scopeLabel: input.workspaceId ? t('当前工作区可见连接') : t('全局连接（未选择工作区）'),
      } };
    },

    async toolExplorerDetail(input = {}) {
      if (!explorerRecords(input.workspaceId).some((record) => record.key === input.connectionKey)) {
        return { ok: false, message: t('连接不存在、已停用或当前工作区不可见') };
      }
      return api.toolDetail(input);
    },

    async toolExplorerAction(input = {}) {
      const record = explorerRecords(input.workspaceId).find((item) => item.key === input.connectionKey);
      if (!record || !['discover', 'check'].includes(input.action)) return { ok: false, message: t('操作无效或连接当前不可见') };
      const pending = explorerActions.get(record);
      if (pending) return pending;
      const plan = discoveryPlans.get(record.key);
      if (plan?.record === record && plan.reason === 'rate-limit' && !discoveryDue(plan)) {
        return { ok: false, message: t('服务正在限流，请等待下一次允许重试时间'), detail: { retryAt: plan.nextAt } };
      }
      if (Date.now() - (explorerActionTimes.get(record.key) || 0) < 5_000) return { ok: false, message: t('操作过于频繁，请稍后重试') };
      explorerActionTimes.set(record.key, Date.now());
      const request = input.action === 'discover'
        ? api.toolsList(record.connectorId, input.workspaceId, false, record.key)
        : api.healthCheck(record.connectorId, input.workspaceId, record.key);
      explorerActions.set(record, request);
      try { return await request; }
      finally { explorerActions.delete(record); statusEvents.publish(input.action === 'discover' ? 'tools' : 'status'); }
    },

    async toolSearch(input = {}, sessionRecords, caller) {
      try {
        const records = sessionRecords ?? managementToolRecords(input.workspaceId, caller);
        const connectorId = String(input.connectorId ?? '').trim() || undefined;
        if (connectorId && !state.merged.some((connector) => connector.id === connectorId)
            && !records.some((record) => record.connectorId === connectorId)) {
          return { ok: false, message: t(`连接器 "{connectorId}" 不存在`, { connectorId: connectorId }) };
        }
        const visibleRecords = records.filter((record) => (!connectorId || record.connectorId === connectorId)
          && (!input.connectionKey || record.key === input.connectionKey));
        const items = searchToolCatalog(cachedToolEntries(visibleRecords, undefined, caller), {
          query: input.query,
          limit: input.limit,
        }).map((item) => {
          const record = state.connections.get(item.connectionKey);
          return {
            ...item,
            publicName: publicToolName(item.serverName, item.name),
            injectionMode: normalizeInjectionMode(record?.injectionMode),
          };
        });
        const staleCount = items.filter((item) => item.stale).length;
        const pendingServers = visibleRecords.filter((record) => !cachedToolsForRecord(record)
          && state.toolViews.get(record.key)?.record !== record).length;
        const failedServers = visibleRecords.filter((record) => {
          const view = state.toolViews.get(record.key);
          return view?.record === record && !view.server.ok;
        }).length;
        return {
          ok: true,
          message: [
            t('最后成功工具缓存中找到 {count} 个匹配项', { count: items.length }),
            staleCount ? t('，其中 {count} 个已超过 24 小时', { count: staleCount }) : '',
            pendingServers ? t('；{count} 个服务正在后台发现', { count: pendingServers }) : '',
            failedServers ? t('；{count} 个服务最近读取失败', { count: failedServers }) : '',
          ].join(''),
          detail: {
            items,
            source: 'last-success-cache',
            discoveryOnly: true,
            credentialsStored: false,
            pendingServers,
            failedServers,
          },
        };
      } catch (error) {
        return { ok: false, message: t(`搜索工具失败: {error}`, { error: error.message }) };
      }
    },

    async toolDetail(input = {}, caller) {
      try {
        const connectorId = String(input.connectorId ?? '').trim() || undefined;
        const serverName = String(input.serverName ?? '').trim() || undefined;
        const entries = cachedToolEntries(managementToolRecords(input.workspaceId, caller), input.connectionKey, caller);
        const matches = findToolDetails(entries, {
          toolName: input.toolName,
          connectorId,
          serverName,
        });
        if (matches.length === 0) {
          return { ok: false, message: t(`最后成功工具缓存中找不到 "{trim}"`, { trim: String(input.toolName ?? '').trim() }) };
        }
        if (matches.length > 1) {
          return {
            ok: false,
            message: t(`找到 {count} 个同名工具，请补充 connectorId 或 serverName`, { count: matches.length }),
            detail: {
              candidates: matches.map(({ connectorId: id, serverName: server, name }) => ({ connectorId: id, serverName: server, name })),
              discoveryOnly: true,
            },
          };
        }
        return {
          ok: true,
          message: matches[0].stale
            ? t('工具详情：{server}/{tool}（缓存已超过 24 小时）', { server: matches[0].serverName, tool: matches[0].name })
            : t('工具详情：{server}/{tool}', { server: matches[0].serverName, tool: matches[0].name }),
          detail: {
            tool: matches[0],
            source: 'last-success-cache',
            discoveryOnly: true,
            credentialsStored: false,
          },
        };
      } catch (error) {
        return { ok: false, message: t(`读取工具详情失败: {error}`, { error: error.message }) };
      }
    },

    /**
     * 从已连接的 MCP server 动态获取工具清单
     * 通过 MCP JSON-RPC 协议调用 tools/list 方法
     */
    async toolsList(connectorId, workspaceId, cachedOnly = false, connectionKey, caller) {
      const connector = state.merged.find((d) => d.id === connectorId);
      const current = record => discoveryCurrent(record, workspaceId, caller);

      const installed = [...state.connections.values()].filter((record) => record.connectorId === connectorId);
      const records = installed.filter((record) => (
        (!connectionKey || record.key === connectionKey)
        && record.enabled !== false
        && visibleToCaller(record, caller)
        && (!workspaceId || connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceId))
      ));
      if (!records.length && (connectionKey || (caller?.fromTool && installed.some(requiresSessionAllowlist)))) {
        return { ok: false, message: t('连接不存在、已停用或当前工作区不可见') };
      }
      if (!connector && !records.length) return { ok: false, message: t(`连接器 "{connectorId}" 不存在或当前工作区不可见`, { connectorId: connectorId }) };
      // A reachable remote endpoint does not establish that this Host owns the connection.
      const blockedServer = (record) => {
        const failure = grantFailure(record);
        if (!failure?.legacyConflict) return null;
        return {
          serverKey: record.serverKey || record.name, serverName: record.serverName,
          ok: false, errorKind: 'conflict', error: failure.message, legacyConflict: failure.legacyConflict,
          tools: [], policy: serverPolicy(record),
        };
      };
      if (cachedOnly && records.length) {
        const servers = records.map((record) => {
          const blocked = blockedServer(record);
          if (blocked) return blocked;
          const cached = cachedToolsForRecord(record);
          const view = state.toolViews.get(record.key);
          const current = view?.record === record ? view.server : null;
          return {
            serverKey: record.serverKey || record.name, serverName: record.serverName,
            ok: current?.ok === true, cached: Boolean(cached),
            unknown: !current || current.unknown === true,
            pending: current?.pending === true || (!current && !cached),
            error: current?.error || (!cached && !current ? t('正在后台发现工具，请稍候') : undefined),
            errorKind: current?.errorKind, errorStage: current?.errorStage, diagnosticCode: current?.diagnosticCode,
            policy: serverPolicy(record),
            ...(cached ? { cacheObservedAt: cached.observedAt, cacheAgeMs: cached.cacheAgeMs, stale: cached.stale, cacheTruncated: cached.entry.truncated === true } : {}),
            tools: toolsForCaller(record, cached?.entry.tools || [], caller).map((tool) => decorateToolPolicy(record, {
              name: tool.name, title: tool.title || tool.name, description: tool.description || '',
            })),
          };
        });
        const health = observedHealth(connectorId, records);
        return { ok: servers.some((server) => server.ok), message: t('最近工具发现状态'), detail: {
          connectorId, servers, ...countConnectorTools(servers),
          source: 'last-success-cache',
          connectionState: health.connectionState, diagnostic: health.diagnostic,
          discoveryDiagnostic: discoveryHealth(connectorId, records, servers).diagnostic,
        } };
      }
      if (!records.length) {
        const servers = (connector.toolsSnapshot ?? []).map((snapshot) => ({
          serverKey: snapshot.serverKey,
          serverName: snapshot.serverName ?? connector.servers.find((server) => server.serverKey === snapshot.serverKey)?.serverName,
          ok: true,
          preview: true,
          tools: snapshot.tools,
        }));
        if (servers.length === 0) return { ok: false, message: t(`连接器 "{name}" 尚未连接，且目录暂无工具快照`, { name: connector.name }) };
        const counts = countConnectorTools(servers);
        return {
          ok: true,
          message: t(`目录预览：{count} 个 server，{toolCount} 个工具`, { count: servers.length, toolCount: counts.uniqueToolCount }),
          detail: { connectorId, servers, ...counts, source: 'snapshot' },
        };
      }

      const servers = [];
      const observedNames = hostPublicToolNames();
      const versions = new Map();
      for (const record of records) {
        if (!current(record)) return discoveryChanged();
        const blocked = blockedServer(record);
        if (blocked) { servers.push(blocked); continue; }
        if (record.transport === 'stdio') {
          const registered = registeredStdioTools(record);
          const snapshot = (connector?.toolsSnapshot ?? []).find((item) =>
            item.serverKey === record.serverKey || item.serverName === record.serverName);
          const liveTools = registered.tools;
          let cached = cachedToolsForRecord(record);
          if (liveTools.length > 0) {
            state.toolInventories.set(record.serverName, {
              observed: true,
              observedAt: Date.now(),
              tools: new Set(liveTools.map((tool) => tool.name)),
            });
            await cacheLastSuccessfulTools(record, liveTools);
            cached = cachedToolsForRecord(record);
          }
          const cachedFallback = liveTools.length === 0 ? cached : null;
          const displayTools = liveTools.length > 0
            ? liveTools
            : cachedFallback?.entry.tools?.length > 0
              ? cachedFallback.entry.tools
              : snapshot?.tools ?? [];
          const diagnosticCode = registered.error
            ? 'host-status-error'
            : registered.supported ? 'host-tools-pending' : 'host-status-unavailable';
          const prior = discoveryPlans.get(record.key);
          const startupPending = liveTools.length === 0 && !cached && registered.supported && !registered.error
            && (prior?.record !== record || !prior.startupStartedAt || Date.now() - prior.startupStartedAt < 60_000);
          servers.push({
            serverKey: record.serverKey || record.name,
            serverName: record.serverName,
            ok: liveTools.length > 0,
            managed: true,
            live: liveTools.length > 0,
            cached: Boolean(cachedFallback),
            preview: liveTools.length === 0 && !cachedFallback && Boolean(snapshot),
            unknown: liveTools.length === 0,
            diagnosticCode,
            pending: startupPending,
            policy: serverPolicy(record),
            tools: displayTools.map((tool) => decorateToolPolicy(record, {
              name: tool.name,
              ...(tool.publicName ? { publicName: tool.publicName } : {}),
              title: tool.title || tool.name,
              description: tool.description || '',
            }, observedNames)),
            ...(cachedFallback ? {
              cacheObservedAt: cachedFallback.observedAt,
              cacheAgeMs: cachedFallback.cacheAgeMs,
              stale: cachedFallback.stale,
              cacheTruncated: cachedFallback.entry.truncated === true,
            } : {}),
            ...(liveTools.length === 0 ? {
              errorKind: registered.supported ? 'startup' : 'host-version',
              error: startupPending ? t('正在后台发现工具，请稍候') : registered.supported
                ? t('Host 尚未注册该 stdio Server 的工具，请检查启动日志后重试')
                : t('当前 DSH Host 不支持读取工具注册状态，请升级 Host 后重试'),
            } : {}),
          });
          continue;
        }
        try {
          const listed = await requestTools(record, () => current(record), versions);
          if (!listed || !current(record)) return discoveryChanged();
          state.toolInventories.set(record.serverName, {
            observed: true,
            observedAt: Date.now(),
            tools: new Set(listed.tools.map((tool) => tool.name)),
          });
          await cacheLastSuccessfulTools(record, listed.tools);
          servers.push({
            serverKey: record.serverKey || record.name,
            serverName: record.serverName,
            ok: true,
            connectionCheckedAt: listed.connectionCheckedAt,
            policy: serverPolicy(record),
            tools: listed.tools.map((t) => decorateToolPolicy(record, {
              name: t.name,
              title: t.title || t.name,
              description: t.description || '',
            }, observedNames)),
          });
        } catch (error) {
          if (!current(record)) return discoveryChanged();
          const cached = cachedToolsForRecord(record);
          const cachedFields = cached ? {
            cached: true,
            cacheObservedAt: cached.observedAt,
            cacheAgeMs: cached.cacheAgeMs,
            stale: cached.stale,
            cacheTruncated: cached.entry.truncated === true,
            tools: cached.entry.tools.map((tool) => decorateToolPolicy(record, {
              name: tool.name,
              title: tool.title || tool.name,
              description: tool.description || '',
            }, observedNames)),
          } : { tools: [] };
          if (error instanceof McpHttpError) {
            servers.push({
              serverKey: record.serverKey || record.name,
              serverName: record.serverName,
              ok: false,
              error: error.message,
              errorKind: error.kind,
              errorStage: error.stage,
              connectionCheckedAt: error.connectionCheckedAt,
              retryAfterMs: error.retryAfterMs,
              policy: serverPolicy(record),
              ...cachedFields,
            });
            continue;
          }
          const classified = classifyConnectionError(error, { t });
          servers.push({ serverKey: record.serverKey || record.name, serverName: record.serverName, ok: false, error: classified.message, errorKind: classified.kind,
            ...(classified.code ? { diagnosticCode: classified.code } : {}),
            errorStage: error.stage, connectionCheckedAt: error.connectionCheckedAt, policy: serverPolicy(record), ...cachedFields });
        }
      }

      if (!records.every(current)) return discoveryChanged();
      let staleAuth = false;
      records.forEach((record, index) => {
        if (state.connections.get(record.key) === record && record.enabled !== false) {
          if (servers[index].errorKind === 'auth' && versions.get(record) !== reconnectVersions.get(record)) {
            // A delayed 401 cannot re-pause a new client. A 429 still applies.
            staleAuth = true;
            scheduleDiscovery(record);
            return;
          }
          const at = Date.now();
          state.toolViews.set(record.key, { record, server: servers[index], at });
          const prior = discoveryPlans.get(record.key);
          discoveryPlans.set(record.key, { record, ...nextDiscovery(prior?.record === record ? prior : null, servers[index], at) });
          // Filter the caller's copy only. The background discovery cache is shared.
          if (caller?.fromTool) servers[index] = { ...servers[index], tools: toolsForCaller(record, servers[index].tools, caller) };
        }
      });
      if (staleAuth) return discoveryChanged();
      const counts = countConnectorTools(servers);
      const availableServers = servers.filter((server) => server.ok).length;
      const unknownServers = servers.filter((server) => server.unknown).length;
      const failedServers = servers.length - availableServers - unknownServers;
      const pendingManagedServers = unknownServers;
      const cachedServers = servers.filter((server) => server.cached).length;
      const health = cacheHealth(connectorId, records, servers.map((server) => server.ok || server.connectionCheckedAt !== undefined
        ? { ok: true, kind: 'connected', serverKey: server.serverKey, serverName: server.serverName, checkedAt: server.connectionCheckedAt }
        : server.unknown
          ? {
              ok: true,
              kind: 'managed',
              code: server.diagnosticCode,
              serverKey: server.serverKey,
              serverName: server.serverName,
              message: server.error,
            }
        : { ok: false, kind: server.errorKind ?? 'network', serverKey: server.serverKey, serverName: server.serverName,
            ...(server.diagnosticCode ? { code: server.diagnosticCode } : {}), message: server.error, legacyConflict: server.legacyConflict }));
      const discovery = discoveryHealth(connectorId, records, servers);
      const failureSummary = servers.filter((server) => !server.ok && !server.unknown).slice(0, 3)
        .map((server) => `${server.serverName || server.serverKey}${t('：')}${server.error}`).join(t('；'));
      const unknownSummary = servers.filter((server) => server.unknown).slice(0, 3)
        .map((server) => `${server.serverName || server.serverKey}${t('：')}${server.error}`).join(t('；'));
      return {
        ok: availableServers > 0,
        message: failedServers > 0
          ? t('工具加载失败：{summary}{more}{available}{cached}', {
            summary: failureSummary,
            more: failedServers > 3 ? t('；另有 {count} 个 Server 不可用', { count: failedServers - 3 }) : '',
            available: availableServers > 0 ? t('；{count} 个 Server 仍可用', { count: availableServers }) : '',
            cached: cachedServers > 0 ? t('；{count} 个 Server 显示最后成功缓存', { count: cachedServers }) : '',
          })
          : unknownServers > 0
            ? t('工具状态未知：{summary}{more}', {
              summary: unknownSummary,
              more: unknownServers > 3 ? t('；另有 {count} 个 Server 尚未确认', { count: unknownServers - 3 }) : '',
            })
          : t('共 {count} 个 server，{toolCount} 个工具', { count: servers.length, toolCount: counts.uniqueToolCount }),
        detail: {
          connectorId,
          servers,
          ...counts,
          availableServers,
          failedServers,
          unknownServers,
          pendingManagedServers,
          cachedServers,
          connectionState: health.connectionState,
          lastSuccessfulAt: health.lastSuccessfulAt,
          diagnostic: health.diagnostic,
          discoveryDiagnostic: discovery.diagnostic,
          governance: {
            revision: governancePolicies.snapshot().revision,
            connectionPolicy: directPolicyEffect('connection', connectorId),
            precedenceLabel: t('Tool > Server > Connection > 默认允许'),
            capabilities: hostGovernance.capabilities(),
          },
        },
      };
    },
  };

  /* ───────────────────────── 启动恢复 ───────────────────────── */

  // 官方 Host 边界：每个 Agent 在首轮 prompt 组装前安装 schema/lookup/dispatch
  // restriction；全局 guard 已在 controller 构造时注册，始终作为执行兜底。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['agents'], (agentCtx) => {
        agentCtx.effect(() => {
          const disposeGovernance = hostGovernance.mountAgents(agentCtx);
          const disposeScopes = hostScopes.mountAgents(agentCtx);
          return () => {
            disposeScopes?.();
            disposeGovernance?.();
          };
        }, 'mcp-connector.governance-and-scopes()');
      });
    } catch (error) {
      logger.warn(`MCP governance agent visibility unavailable: ${error.message}`);
    }
  }

  const savedConnections = await connectionStore.entries().catch(() => {
    connectionReadFailed = true;
    logger.warn('Connection table unavailable. MCP access is blocked until restart.');
    return [];
  });
  for (const [key, raw] of savedConnections) {
    storedKeys.add(key);
    try {
      const record = normalizeConnectionRecord(raw);
      if (record.key !== key) throw new Error('Mismatched connection key');
      state.connections.set(key, record);
    } catch (error) {
      unreadableKeys.add(key);
      // A still-registered tool for this key must not become an unmanaged tool.
      if (typeof raw?.serverName === 'string' && raw.serverName) pendingRestrictions.add({
        key, serverName: raw.serverName, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] },
      });
      else connectionReadFailed = true;
      logger.warn(`skip invalid stored connection "${key}". Access blocked. Repair the stored record or restore a verified backup, then reload.`);
    }
  }
  hostGovernance.refresh();
  hostScopes.refresh();
  policiesReady = true;
  hostSessionInjection.refresh();

  await loadCatalog();
  detectLegacyPluginConflicts();
  if (connectionStatistics.available) void connectionStatistics.baseline([...state.connections.values()]
    .map(record => record.connectorId).filter(id => state.merged.some(d => d.id === id)))
    .catch(() => { statisticsError(); });
  if (config.persistSecrets) {
    for (const [key, cached] of await toolCatalogStore.entries().catch(() => [])) {
      const record = state.connections.get(key);
      if (record
          && cached.connectorId === record.connectorId
          && cached.serverName === record.serverName
          && cached.connectionSignature === connectionToolCacheSignature(record)) {
        state.toolCatalogCache.set(key, cached);
      } else if (!connectionReadFailed && !unreadableKeys.has(key)) {
        await toolCatalogStore.delete(key).catch(() => {});
      }
    }
  }
  for (const [key, raw] of await grantStore.entries().catch(() => [])) {
    try {
      state.grants.set(key, grantRuntime(raw));
    } catch (error) {
      logger.warn(`skip invalid stored grant "${key}": ${error.message}`);
    }
  }

  await prepareLegacyHandoffs();
  const consolidatedGrantCount = connectionReadFailed || unreadableKeys.size ? 0 : await consolidatePersistedSharedGrants();
  if (consolidatedGrantCount > 0) logger.info(`consolidated ${consolidatedGrantCount} historical OAuth grant(s) during startup`);

  const prunedGrantCount = await pruneOrphanGrants();
  if (prunedGrantCount > 0) logger.info(`removed ${prunedGrantCount} unreferenced OAuth grant(s) from local storage`);

  for (const [grantKey, g] of state.grants) {
    if (legacyOwnsGrant(grantKey)) continue;
    if (g.grant.accessTokenExpiresAt <= Date.now()) {
      try {
        await refreshGrantWithRecovery(grantKey, 'startup');
      } catch {}
    } else {
      scheduleRefresh(grantKey);
    }
  }
  for (const [key, record] of state.connections) {
    if (record.enabled !== false) {
      if (record.localOverrides && !canEditLocalOverrides(record)) {
        logger.warn(t('skip provision "{key}" at startup: 当前市场配置不再允许本地参数覆盖，请先清除覆盖', { key }));
        continue;
      }
      const failure = grantFailure(record);
      if (failure) {
        logger.warn(`skip provision "${key}" at startup: ${failure.message}`);
        continue;
      }
      // Optional MCPs still participate in the Host loader's startup barrier.
      // Bound their stdio bootstrap RPCs at the transport, not with Promise.race
      // around loader.create(): an abandoned fiber would remain pending there.
      const startupRequestTimeoutMs = Math.max(100, Math.min(DEFAULT_REQUEST_TIMEOUT_MS, Math.trunc(Number(config.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS)));
      try {
        await provision(ctx, config, record, grantMap(), { startupRequestTimeoutMs });
        if (record.lastError && state.grants.get(record.auth?.grantKey)?.grant.legacySource) {
          await persistRecord({ ...record, lastError: undefined });
        }
      } catch (error) {
        logger.warn(`provision "${key}" failed: ${error.message}`);
      }
    }
  }

  hostGovernance.refresh();
  hostScopes.refresh();
  hostSessionInjection.refresh();

  // One background pass at a time; UI event refreshes read snapshots, never tools/list.
  let discoveryDisposed = false;
  let discoveryRunning = false;
  let fullDiscoveryPending = false;
  const discoveryTargets = new Set();
  let discoveryTimer = null;
  async function discoverTools() {
    if (discoveryDisposed || discoveryRunning) return;
    discoveryRunning = true;
    const targets = fullDiscoveryPending ? null : [...discoveryTargets];
    fullDiscoveryPending = false;
    discoveryTargets.clear();
    try {
      await smartRuntime?.reconcile();
      const records = (targets ?? [...state.connections.values()]).filter((record) => {
        const plan = discoveryPlans.get(record.key);
        return record.enabled !== false && discoveryDue(plan?.record === record ? plan : null);
      });
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(2, records.length) }, async () => {
        while (cursor < records.length && !discoveryDisposed) {
          const record = records[cursor++];
          if (state.connections.get(record.key) !== record || record.enabled === false) continue;
          await api.toolsList(record.connectorId, undefined, false, record.key).catch(() => {});
          if (!discoveryDisposed) statusEvents.publish('tools');
        }
      }));
    } finally {
      discoveryRunning = false;
      if (fullDiscoveryPending || discoveryTargets.size) armDiscovery();
    }
  }
  function clearAuthPause(record) {
    // A healthy handshake can resume an indefinite authorization pause.
    // Preserve finite deadlines, including the server's Retry-After.
    const plan = discoveryPlans.get(record.key);
    return plan?.record === record && plan.reason === 'auth' && discoveryPlans.delete(record.key);
  }
  function invalidateDiscoverySuccess(record) {
    // A replaced registration invalidates cached metadata, but does not
    // establish that credentials work or that the server permits a retry.
    const plan = discoveryPlans.get(record.key);
    if (plan?.record === record && plan.reason === 'success') discoveryPlans.delete(record.key);
  }
  function scheduleDiscovery(record) {
    if (discoveryDisposed) return;
    // Coalesce single-entry reconnects without expanding their scope. Startup
    // and independent periodic refreshes still examine all due connections.
    if (record) discoveryTargets.add(record);
    else fullDiscoveryPending = true;
    armDiscovery();
  }
  function armDiscovery() {
    if (discoveryDisposed || discoveryRunning || discoveryTimer) return;
    discoveryTimer = setTimeout(() => { discoveryTimer = null; void discoverTools(); }, 100);
    discoveryTimer.unref?.();
  }
  // Serialize same-record actions: a delayed reconnect must never reactivate a
  // connection the user has subsequently disabled or disconnected.
  const connectionActions = new Set(['reconnect', 'setEnabled', 'disconnect', 'reconfigureConnection', 'applyLocalOverrides', 'renameConnection', 'setInjectionMode', 'retrySessionVisibility']);
  async function queueConnectionAction(key, action) {
    const previous = connectionQueues.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    connectionQueues.set(key, pending);
    try { return await pending; }
    finally { if (connectionQueues.get(key) === pending) connectionQueues.delete(key); }
  }
  for (const name of ['applyConnectionScope', 'rollbackConnectionScope']) {
    const action = api[name];
    api[name] = (...args) => queueConnectionAction(scopeQueue, () => action.apply(api, args));
  }
  // Both operations replace the entire governance document. Check the
  // preview revision only after the previous edit has reached the runtime.
  const governanceQueue = Symbol('governance-publication');
  for (const name of ['applyPolicy', 'rollbackPolicy']) {
    const action = api[name];
    api[name] = (...args) => queueConnectionAction(governanceQueue, () => action.apply(api, args));
  }
  for (const name of connectionActions) {
    const action = api[name];
    api[name] = (key, ...args) => queueConnectionAction(key, () => {
      if (args.at(-1)?.fromTool && restrictedKey(key)) return panelRequired();
      return action.call(api, key, ...args);
    });
  }
  const migrateLegacyAction = api.migrateLegacy;
  const migrationQueue = Symbol('legacy-migration');
  api.migrateLegacy = (...args) => queueConnectionAction(migrationQueue, () => migrateLegacyAction.call(api, ...args));
  // First-time unauthenticated installation must share the edit/disable/disconnect queue.
  // Otherwise a delayed install can overwrite a newer overlay or resurrect a removed entry.
  // OAuth retains its independent shared-authorization deduplication path.
  const connectAction = api.connect;
  api.connect = (connectorId, serverKey, ...args) => {
    const connector = state.merged.find((item) => item.id === connectorId);
    const server = connector?.servers.find((item) => item.serverKey === serverKey) ?? connector?.servers[0];
    const run = () => connectAction.call(api, connectorId, serverKey, ...args);
    return connector?.auth.mode === 'none' && server
      ? queueConnectionAction(`${connector.id}-${server.serverKey}`, run)
      : run();
  };
  const discoveryMutations = new Set(['authorizeCustom', 'connect', 'configure', 'importJson', 'enableJsonImport', 'installFromUrl', 'reconfigureConnection', 'applyLocalOverrides', 'setEnabled', 'restoreSnapshot', 'migrateLegacy']);
  const discoveryApi = new Proxy(api, { get(target, property) {
    const value = target[property];
    if (!discoveryMutations.has(property)) return value;
    return async (...args) => {
      const result = await value.apply(target, args);
      if (result?.ok) scheduleDiscovery();
      return result;
    };
  } });
  observeConnectionSuccess(api, connectionStatistics, {
    known: id => state.merged.some(d => d.id === id) && !state.dynamic.has(id),
    onError: statisticsError,
  });
  const observableApi = observeStatusEvents(discoveryApi, statusEvents);
  scheduleDiscovery();
  const discoveryInterval = setInterval(() => {
    if (statusEvents.clients.size > 0 || [...discoveryPlans.values()].some((plan) => plan.reason === 'startup-pending')) scheduleDiscovery();
  }, 5_000);
  discoveryInterval.unref?.();
  const disposeTools = registerTools(ctx, observableApi, { compact: config.compactManagementTools === true, t });

  // New Host services are optional: legacy/CLI compositions retain their exact
  // behavior. Availability of authenticated controls does not enable a smart
  // default. The first mode selection remains one human preview/confirmation.
  if (typeof ctx.inject === 'function' && config.compactManagementTools !== true) {
    ctx.inject(['agents', 'sessions', 'sessionPersistence', 'profileContext', 'connection', 'sessionController', 'commands', 'webServer'], async (smartCtx) => {
      let disposed = false, runtime;
      smartCtx.effect(() => async () => {
        disposed = true;
        if (smartRuntime === runtime) smartRuntime = undefined;
        await runtime?.close();
      });
      try {
        runtime = await createSmartModeProduction(smartCtx, { account: config.account,
          getRecords: () => state.connections.values(), getGrants: () => state.grants,
          getDescriptors: () => state.merged,
          isRecordUsable: (record) => record.enabled !== false && grantFailure(record) === null,
          isRecordVisible: (record, agent) => !pendingAccess(record) && isSessionAllowed(record, agent)
            && connectionVisibleInWorkspace(connectionScopes.binding(record.key), workspaceIdForAgent(agent)),
          isToolAllowed: (name) => hostGovernance.inspect(name)?.policy.effect === 'allow',
          isManuallyActive: (name, record, agent) => hostSessionInjection.inspect(name, agent)?.active === true,
          requestDiscovery(keys) {
            for (const record of state.connections.values()) {
              if (record.connectorId !== 'qcc-company' || (keys && !keys.has(record.key))) continue;
              // A Host registration can change without replacing the record.
              // Do not join an older request or let it postpone the fresh probe.
              toolRequests.delete(record);
              invalidateDiscoverySuccess(record);
              scheduleDiscovery(record);
            }
          }, logger, t,
        });
        if (disposed) { await runtime.close(); return; }
        smartRuntime = runtime;
        // A startup discovery may have finished while optional services loaded.
        for (const record of state.connections.values()) if (record.connectorId === 'qcc-company') invalidateDiscoverySuccess(record);
        scheduleDiscovery();
      } catch (error) { logger.warn(`smart enterprise unavailable: ${error.code ?? 'SMART_HOST_UNAVAILABLE'}`); }
    });
  }

  /* ───────────────────────── web 半区（图形化市场）──────────────────────── */
  // webServer + 新版 webStartup 或旧版 webRuntime；纯对话部署不挂载 HTTP 路由。
  if (typeof ctx.inject === 'function') {
    try {
      injectWebRoutes(ctx, observableApi, {
        logger,
        eventHub: statusEvents,
        frameAncestors: config.frameAncestors,
        locale,
        localePreference: config.locale,
      });
    } catch (error) {
      logger.warn(`mcp-connector web UI not mounted (webServer unavailable): ${error.message}`);
    }
  }

  ctx.effect(() => () => {
    catalogDisposed = true;
    clearTimeout(catalogTimer);
    catalogController?.abort();
    for (const attempt of qccAttempts.values()) {
      clearTimeout(attempt.timer);
      attempt.controller.abort();
    }
    qccAttempts.clear();
    connectionStatistics.dispose();
    discoveryDisposed = true;
    clearTimeout(discoveryTimer);
    clearInterval(discoveryInterval);
    disposeTools();
    hostGovernance.dispose();
    toolInputGuard.dispose();
    hostScopes.dispose();
    liveWorkspace.dispose();
    statusEvents.dispose();
    versionStatusService.dispose();
    for (const g of state.grants.values()) if (g.timer) clearTimeout(g.timer);
  });

  if (catalogBackgroundCache) {
    catalogTimer = setTimeout(() => {
      void updateRemoteCatalog(catalogBackgroundCache).catch(error => {
        if (!catalogDisposed && error.name !== 'AbortError') logger.warn(`catalog background refresh failed (using cache): ${error.message}`);
      });
    }, 0);
    catalogTimer.unref?.();
  }

  logger.info(t('mcp-connector active（目录 {count} 个连接器，已连接 {connected} 条）', { count: state.merged.length, connected: state.connections.size }));
}

export { entryIdFor };
// Explicit APIs remain available to controlled integrations. Normal apply()
// now composes supported Host services; smart mode still requires human opt-in.
export { createSmartModeLifecycleAdapter } from './smart-mode-lifecycle.js';
export { SmartModeStore } from './smart-mode-store.js';
export { createSmartModeRestrictionController } from './smart-mode-restrictions.js';
export { createSourceSelector } from './source-selection.js';
export { createSmartModePrepareController, normalizeReadOnlyReview } from './smart-mode-prepare.js';
export { SMART_RESOURCE_HOST_CONTRACT, estimateSmartToolTokens } from './smart-mode-resources.js';
export { createSmartModeIntegration, SMART_INTEGRATION_HOST_CONTRACT } from './smart-mode-integration.js';
export { createSmartModeDiscoveryPublisher } from './smart-mode-discovery.js';
export { createSmartEnterpriseRecordView } from './smart-mode-bindings.js';
export { createSmartModeControl, createSmartSessionActions, SMART_SESSION_CONTROL_HOST_CONTRACT } from './smart-mode-control.js';
export { mountSmartModeControlRoutes } from './smart-mode-control-web.js';
export { createReadOnlyEvidenceVerifier, readOnlyEvidenceSigningBytes, readOnlyEvidenceDirectory } from './read-only-evidence.js';
