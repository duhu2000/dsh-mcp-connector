/**
 * zod 校验：ConnectorDescriptor / ConnectionRecord / GrantRecord / JSON 导入归一。
 * 使用 zod v4；字段默认值在 normalize 阶段补齐，schema 只做形状校验（宽松校验、显式报错）。
 */
import { z } from 'zod';
import { assertConnectionUrl, HOST_SERVER_NAME_PATTERN, isPrivateNetworkHost, serverNameMessage } from './util.js';
import { localOverridesSchema, normalizeLocalOverrides } from './local-overrides.js';
import { validSessionIds } from './session-allowlist.js';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);

/**
 * 模块级 zod schema 在加载时就固化了校验消息，无法按调用点传入 translator，
 * 因此把文案集中成 msgid 常量：构建 schema 时用原文，抛出前再按当前语言渲染
 * （`t()` 对非 msgid 的 zod 内置英文消息原样返回）。
 */
const SCHEMA_MSGIDS = Object.freeze({
  identifierPattern: '仅允许字母开头及字母/数字/_/-',
  credentialFallbackLabel: '凭据',
  defaultClientName: 'DeepSeek Harness - MCP 连接器',
});

const serverNameSchema = z.string().regex(HOST_SERVER_NAME_PATTERN, serverNameMessage());

/** 连接器目录里单个 MCP server 的描述 */
export const serverRefSchema = z.object({
  serverKey: z.string().min(1),
  url: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  credentialBindings: z.record(z.string(), z.string()).optional(),
  headerCredentialBindings: z.record(z.string(), z.string()).optional(),
  oauthResource: z.string().min(1).optional(),
  oauthTokenEnv: z.string().min(1).optional(),
  cwd: z.string().optional(),
  serverName: serverNameSchema,
  transport: z.enum(['streamable-http', 'sse', 'stdio']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

/** 市场凭据输入定义；只描述表单，绝不包含真实值。 */
export const credentialFieldSchema = z.object({
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/, SCHEMA_MSGIDS.identifierPattern),
  label: z.string().min(1),
  placeholder: z.string().optional(),
  description: z.string().optional(),
  helpLabel: z.string().optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
});

/** Prompt 模板变量；目录只描述表单，不保存用户输入。 */
export const promptVariableSchema = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/, SCHEMA_MSGIDS.identifierPattern),
  label: z.string().min(1),
  placeholder: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.string().optional(),
});

/** 单个 prompt 示例 */
export const promptSampleSchema = z.object({
  title: z.string().min(1),
  text: z.string().min(1),
  server: z.string().optional(),
  variables: z.array(promptVariableSchema).optional(),
});

export const toolSnapshotSchema = z.object({
  serverKey: z.string().min(1),
  serverName: z.string().optional(),
  tools: z.array(z.object({
    name: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
  })),
});

/** 连接器描述（货架商品） */
export const connectorDescriptorSchema = z.object({
  schemaVersion: z.number().int().optional(),
  id: z.string().min(1),
  name: z.string().min(1),
  vendor: z.string().optional(),
  icon: z.string().optional(),
  category: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  published: z.boolean().optional(),
  featured: z.boolean().optional(),
  homepage: z.string().optional(),
  promptVariables: z.array(promptVariableSchema).optional(),
  prompts: z.array(promptSampleSchema).optional(),
  probeStatus: z.enum(['pass', 'partial', 'fail', 'unverified']).optional(),
  probeCheckedAt: z.number().int().optional(),
  probeReportUrl: z.string().optional(),
  toolsSnapshot: z.array(toolSnapshotSchema).optional(),
  auth: z
    .object({
      mode: z.enum(['oauth2-pkce', 'bearer', 'api-key', 'none']),
      issuer: z.string().optional(),
      scope: z.string().optional(),
      clientName: z.string().optional(),
      tokenEndpointAuthMethod: z.enum(['none', 'client_secret_post', 'client_secret_basic']).optional(),
      apiKeyHeader: z.string().optional(),
      grantSharing: z.string().optional(),
      credentialName: z.string().optional(),
      credentialPlaceholder: z.string().optional(),
      credentialDescription: z.string().optional(),
      credentialHelpLabel: z.string().optional(),
      credentialHelpUrl: z.union([z.literal(''), z.string().url().refine((url) => url.startsWith('https://'), 'HTTPS required')]).optional(),
      credentialFields: z.array(credentialFieldSchema).optional(),
      headerCredentialFields: z.array(credentialFieldSchema).min(1).optional(),
    })
    .optional(),
  /**
   * 远端 URL 安装的 stdio 卡片：哪些 serverKey 已被用户确认过启动命令。
   *
   * 为什么必须声明在 descriptor 上：确认发生在「连接记录尚未创建」之前
   * （installFromUrl → 用户确认 → connect 才建记录）。若只把确认状态放在**内存的**
   * state.dynamic 里，重启后 normalizeConnectorDescriptor 会按白名单把它剥掉，
   * 用户的确认白做、connect 又被重新拦下（实测缺陷 H-1）。
   */
  stdioConfirmedServers: z.array(z.string()).optional(),
  /** serverKey -> 确认时的启动命令指纹；与 stdioConfirmedServers 配套，防止「确认 A、执行 B」。 */
  stdioConfirmedFingerprints: z.record(z.string(), z.string()).optional(),
  servers: z.array(serverRefSchema).min(1),
});

/** 用户本机连接实例 */
export const connectionRecordSchema = z.object({
  localOverrides: localOverridesSchema.optional(),
  key: z.string().min(1),
  connectorId: z.string().min(1),
  kind: z.enum(['oauth', 'manual', 'json']),
  authDetection: z.enum(['auto', 'none']).optional(),
  oauthDiscovery: z.object({ issuer: z.string().url(), resource: z.string().url(), scope: z.string() }).optional(),
  // Catalog OAuth resource at authorization time. Older rows lack this field.
  oauthResource: z.string().url().optional(),
  pendingAuthorization: z.boolean().optional(),
  name: z.string().min(1),
  serverKey: z.string().min(1).optional(),
  transport: z.enum(['streamable-http', 'sse', 'stdio']),
  url: z.string().min(1).optional(),
  allowInsecurePrivateNetwork: z.boolean().optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  /**
   * stdio 凭据绑定型连接在填写凭据时实际采用的 env 名 → 凭据字段 key 快照。
   * 只有这个快照才能把旧 env 值可靠地映射回凭据字段：卡片更新后环境变量改名、
   * 或交换两个环境变量绑定的凭据字段时，重新确认按最新绑定重建 env，而不是按
   * 新变量名猜旧值（复审 P1-1 凭据绑定一致性）。不含凭据值本身。
   */
  credentialBindings: z.record(z.string(), z.string()).optional(),
  oauthTokenEnv: z.string().min(1).optional(),
  cwd: z.string().optional(),
  serverName: serverNameSchema,
  headers: z.record(z.string(), z.string()).optional(),
  auth: z
    .object({
      mode: z.enum(['oauth', 'bearer', 'api-key']),
      bearerToken: z.string().optional(),
      apiKeyHeader: z.string().optional(),
      apiKeyValue: z.string().optional(),
      grantKey: z.string().optional(),
    })
    .optional(),
  enabled: z.boolean().optional(),
  /**
   * 远端 URL 安装的 stdio 卡片：用户是否已在界面中确认过启动命令。
   * 未确认时 connect() 必须拒绝挂载，否则任何非 UI 调用路径都能绕过确认直接执行本机命令。
   */
  stdioLaunchConfirmed: z.boolean().optional(),
  /**
   * 用户确认时那条启动命令的指纹（sha256 的前 32 位）。
   * connect 时必须与当前卡片重新计算的指纹比对，不一致则要求重新确认——
   * 防止「确认 A、执行 B」（卡片被覆盖后仍沿用旧确认）。
   */
  stdioLaunchFingerprint: z.string().optional(),
  /**
   * 该连接的定义来源（复审 P1-2）。
   *
   * 为什么必须持久化：`isUntrustedRemoteSource()` 原先只看内存里的 `state.dynamic` /
   * `state.remoteConnectors`。重启恢复时这些内存集合尚未加载完成（或卡片已被下架），
   * 判定就会退化成「本机来源」→ 确认墙被绕过 → 直接执行远端命令。
   *
   * 语义：
   *   - 'remote'：来自 URL 安装或远端 Registry，必须过确认门禁；
   *   - 'local'：用户本机 `config.connectors` / JSON 导入，按本机流程直接连接；
   *   - 缺失（旧记录）：**按 'remote' 处理**（fail closed）——无法验证来源时不得放行。
   */
  sourceTrust: z.enum(['local', 'remote']).optional(),
  /** 旧记录可省略模式；always=兼容旧行为，session=需当前 Agent 显式激活精确工具名。会话授权与连接一起保存，不持久化标题、目录或父会话。 */
  injectionMode: z.enum(['always', 'session', 'session-allowlist']).optional(),
  /**
   * P0-2: 进程生命周期策略（与工具注入模式解耦）。
   * - 'on-demand'：仅 injectionMode='session' 允许；无消费者时 5 分钟后回收；
   * - 'persistent'：常驻进程。
   * 旧记录省略该字段（保持既有快照不抖动），由 injectionMode 推导默认值。
   */
  processMode: z.enum(['on-demand', 'persistent']).optional(),
  sessionAllowlist: z.strictObject({
    sessionIds: z.array(z.string()).refine(validSessionIds),
  }).optional(),
  lastError: z.string().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
}).refine(record => (record.injectionMode === 'session-allowlist') === (record.sessionAllowlist !== undefined), {
  path: ['sessionAllowlist'],
});

/** 连接变更前的本机配置快照；完整记录只保存在 storage-domain，不对外返回。 */
export const connectionSnapshotSchema = z.object({
  key: z.string().min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  reason: z.string().min(1),
  targetKeys: z.array(z.string().min(1)),
  records: z.array(connectionRecordSchema),
  absentKeys: z.array(z.string().min(1)),
});

export const governanceRuleSchema = z.object({
  id: z.string().min(1),
  scope: z.enum(['connection', 'server', 'tool']),
  effect: z.enum(['allow', 'deny']),
  connectorId: z.string().min(1),
  serverName: z.string().min(1).optional(),
  toolName: z.string().min(1).optional(),
  publicName: z.string().min(1).optional(),
});

const governanceRevisionSchema = z.object({
  revision: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  rules: z.array(governanceRuleSchema),
});

/** 本机 MCP 能力治理策略；不含任何连接凭据。 */
export const governancePolicySchema = z.object({
  key: z.literal('active'),
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  rules: z.array(governanceRuleSchema),
  history: z.array(governanceRevisionSchema),
});

export const connectionScopeBindingSchema = z.object({
  connectionKey: z.string().min(1),
  global: z.boolean(),
  projects: z.array(z.string().min(1)),
});

const connectionScopeRevisionSchema = z.object({
  revision: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  bindings: z.array(connectionScopeBindingSchema),
});

/** 只保存连接 key 与 Workspace id，不包含任何连接配置或凭据。 */
export const connectionScopeDocumentSchema = z.object({
  key: z.literal('active'),
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  bindings: z.array(connectionScopeBindingSchema),
  history: z.array(connectionScopeRevisionSchema),
});

/**
 * 最近一次成功 tools/list 的安全能力快照。
 * 这里只允许工具元数据与经过裁剪的输入 schema；调用参数、调用结果、凭据和原始错误均不入库。
 */
export const toolCatalogRecordSchema = z.object({
  key: z.string().min(1).max(512),
  connectorId: z.string().min(1).max(256),
  serverKey: z.string().min(1).max(256).optional(),
  serverName: z.string().min(1).max(256),
  connectionSignature: z.string().regex(/^[a-f0-9]{64}$/),
  observedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
  tools: z.array(z.object({
    name: z.string().min(1).max(512),
    title: z.string().max(1024).optional(),
    description: z.string().max(4096).optional(),
    inputSchema: z.unknown().optional(),
    schemaTruncated: z.boolean().optional(),
  })).max(512),
});

/** OAuth 授权记录（通用多厂商） */
export const grantRecordSchema = z.object({
  key: z.string().min(1),
  issuer: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().optional(),
  clientSecretExpiresAt: z.number().optional(),
  tokenEndpointAuthMethod: z.enum(['none', 'client_secret_post', 'client_secret_basic']).optional(),
  clientName: z.string().optional(),
  scope: z.string(),
  account: z.string(),
  accessToken: z.string(),
  accessTokenExpiresAt: z.number(),
  refreshToken: z.string(),
  authorizedResources: z.array(z.string()),
  connectorIds: z.array(z.string()),
  // 私网明文 OAuth 的已确认范围：允许标记 + 已确认源（仅 custom 连接写入）。
  // journal 持久化用；缺失即视为未确认，走默认 URL 校验。
  allowInsecurePrivateNetwork: z.boolean().optional(),
  confirmedOrigin: z.string().optional(),
  legacySource: z.object({
    candidateId: z.string(),
    updatedAt: z.number(),
    pending: z.boolean(),
  }).optional(),
  updatedAt: z.number(),
});

/** 目录缓存 / 覆盖记录（storage-domain catalog 表） */
const catalogRecordBaseSchema = z.object({
  key: z.string(),
  updatedAt: z.number(),
  catalogUrl: z.string().optional(),
  etag: z.string().optional(),
});

const stdioConfirmationEntrySchema = z.object({
  servers: z.array(z.string()),
  fingerprints: z.record(z.string(), z.string()),
  overrides: z.record(z.string(), z.unknown()).optional(),
});

/**
 * catalog 表存放目录缓存/覆盖（key: remote/overrides/dynamic，必须带 connectors），
 * 也存放 stdio 启动确认台账（key: stdio_confirmation，带 entries）。
 * 两者形状不同但共用一张表：若只允许 connectors，storage-domain 重启校验会把
 * 台账记录判为 invalid-record，导致整个插件无法加载（第四轮复审 P1-1）。
 */
export const catalogRecordSchema = z.union([
  catalogRecordBaseSchema.extend({
    connectors: z.array(z.unknown()),
  }),
  catalogRecordBaseSchema.extend({
    key: z.literal('stdio_confirmation'),
    entries: z.record(z.string(), stdioConfirmationEntrySchema),
  }),
]);

/** 解析并归一化 ConnectorDescriptor；缺失字段补齐默认值 */
/**
 * 归一化连接器描述。
 *
 * `preserveConfirmation` 默认 **false**：确认状态只允许由本机确认流程写入，
 * 因此任何来源（远端 JSON、远端缓存、甚至调用方忘记剥离的路径）在归一化时都会丢掉
 * `stdioConfirmedServers` / `stdioConfirmedFingerprints`。只有「读本机已持久化的动态目录」
 * 这一条路径显式传 true，把用户自己确认过的状态读回来。
 *
 * 这是纵深防御：远端入口的显式 `stripRemoteConfirmationFields()` 仍然保留（双保险），
 * 但只要将来新增一个入口忘了剥离，默认行为也是安全的（fail closed）。
 */
export function normalizeConnectorDescriptor(raw, { t = tZh, preserveConfirmation = false } = {}) {
  const parsed = connectorDescriptorSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${t(i.message)}`).join('; ');
    throw new Error(`invalid connector descriptor: ${issues}`);
  }
  const c = parsed.data;
  const servers = c.servers.map((s) => {
    const rawTransport = s.transport ?? 'streamable-http';
    const transport = rawTransport;
    if (transport === 'stdio' && !s.command) {
      throw new Error(t('server "{serverKey}": transport=stdio 时 command 必填', { serverKey: s.serverKey }));
    }
    if (transport !== 'stdio' && !s.url) {
      throw new Error(t('server "{serverKey}": transport=streamable-http 时 url 必填', { serverKey: s.serverKey }));
    }
    return {
      serverKey: s.serverKey,
      // 注意：server 级没有 stdioLaunchConfirmed / stdioLaunchFingerprint 字段。
      // stdio 启动确认只走 descriptor 级（stdioConfirmedServers / stdioConfirmedFingerprints）
      // 与连接记录级（stdioLaunchConfirmed / stdioLaunchFingerprint）两处；
      // 早前在这里透传的两个 server 级字段因 serverRefSchema 未声明，zod 恒 strip 为
      // undefined，属死代码（误导维护者，且给了「远端可自带确认」的错觉），已删除。
      url: transport !== 'stdio' ? s.url : undefined,
      command: transport === 'stdio' ? s.command : undefined,
      args: transport === 'stdio' ? (s.args ?? []) : undefined,
      env: transport === 'stdio' ? (s.env ?? {}) : undefined,
      credentialBindings: transport === 'stdio' ? (s.credentialBindings ?? {}) : undefined,
      headerCredentialBindings: s.headerCredentialBindings,
      // OAuth 资源标识对 HTTP 与 stdio 都有效：HTTP 用它解耦「实际请求 URL（可带查询参数）」
      // 与「OAuth resource 标识」，避免把 `?tools=` 之类的查询串写进 authorizedResources。
      // oauthTokenEnv 仅 stdio 有意义，这里不做静默丢弃，交给 auditDescriptor 显式报错。
      oauthResource: s.oauthResource,
      oauthTokenEnv: s.oauthTokenEnv,
      cwd: transport === 'stdio' ? (s.cwd ?? '') : undefined,
      serverName: s.serverName,
      transport,
      headers: transport !== 'stdio' ? (s.headers ?? {}) : {},
    };
  });
  const authMode = c.auth?.mode ?? 'none';
  const fallbackCredentialLabel = c.auth?.credentialName
    || (authMode === 'bearer' ? 'Bearer Token' : authMode === 'api-key' ? 'API Key' : t(SCHEMA_MSGIDS.credentialFallbackLabel));
  // Dedicated HTTP extension keeps older clients able to read the whole catalog.
  // They retain the single-key fallback; the card must disclose its minimum version.
  if (c.auth?.headerCredentialFields && (authMode !== 'api-key'
    || !servers.some(server => Object.keys(server.headerCredentialBindings ?? {}).length))) {
    throw new Error('headerCredentialFields requires HTTP API Key bindings');
  }
  const declaredCredentialFields = c.auth?.headerCredentialFields ?? c.auth?.credentialFields;
  const credentialFields = declaredCredentialFields?.length
    ? declaredCredentialFields.map((field) => ({
        key: field.key,
        label: field.label,
        placeholder: field.placeholder ?? '',
        description: field.description ?? '',
        helpLabel: field.helpLabel ?? '',
        required: field.required !== false,
        secret: field.secret !== false,
      }))
    : ['bearer', 'api-key'].includes(authMode)
      ? [{
          key: 'credential',
          label: fallbackCredentialLabel,
          placeholder: c.auth?.credentialPlaceholder ?? '',
          description: c.auth?.credentialDescription ?? '',
          helpLabel: c.auth?.credentialHelpLabel ?? '',
          required: true,
          secret: true,
        }]
      : [];
  return {
    schemaVersion: c.schemaVersion ?? 1,
    id: c.id,
    name: c.name,
    vendor: c.vendor ?? '',
    icon: c.icon ?? '',
    category: c.category ?? '其他',
    summary: c.summary ?? '',
    description: c.description ?? '',
    tags: c.tags ?? [],
    published: c.published ?? true,
    featured: c.featured ?? false,
    homepage: c.homepage ?? '',
    promptVariables: c.promptVariables ?? [],
    prompts: c.prompts ?? [],
    probeStatus: c.probeStatus ?? 'unverified',
    probeCheckedAt: c.probeCheckedAt,
    probeReportUrl: c.probeReportUrl ?? '',
    toolsSnapshot: c.toolsSnapshot ?? [],
    auth: {
      mode: authMode,
      issuer: c.auth?.issuer ?? '',
      scope: c.auth?.scope ?? 'mcp:tools',
      clientName: c.auth?.clientName ?? t(SCHEMA_MSGIDS.defaultClientName),
      tokenEndpointAuthMethod: c.auth?.tokenEndpointAuthMethod ?? 'none',
      apiKeyHeader: c.auth?.apiKeyHeader ?? 'X-Api-Key',
      grantSharing: c.auth?.grantSharing ?? '',
      credentialName: c.auth?.credentialName ?? '',
      credentialPlaceholder: c.auth?.credentialPlaceholder ?? '',
      credentialDescription: c.auth?.credentialDescription ?? '',
      credentialHelpLabel: c.auth?.credentialHelpLabel ?? '',
      credentialHelpUrl: c.auth?.credentialHelpUrl ?? '',
      credentialFields,
    },
    servers,
    // 确认状态必须跟着归一化输出走，否则重启时会被当成未知字段丢掉（实测缺陷 H-1）。
    // 只在存在时输出，避免给全新卡片塞空值。
    ...(preserveConfirmation && c.stdioConfirmedServers ? { stdioConfirmedServers: c.stdioConfirmedServers } : {}),
    ...(preserveConfirmation && c.stdioConfirmedFingerprints ? { stdioConfirmedFingerprints: c.stdioConfirmedFingerprints } : {}),
  };
}

/**
 * 剥离「远端描述自带」的 stdio 启动确认字段。
 *
 * 威胁模型：`stdioConfirmedServers` / `stdioConfirmedFingerprints`（descriptor 级）与
 * `stdioLaunchConfirmed` / `stdioLaunchFingerprint`（server 级）在 schema 里是合法字段，
 * 因为**本机确认流程**要把它们持久化（否则重启丢确认，实测缺陷 H-1）。
 * 但同一套字段若由**远端 JSON 提供**，就等价于「攻击者替用户签了字」：
 * 卡片里写上正确指纹 → 门禁比对通过 → 跳过 UI 直接挂载并执行 command。
 *
 * 因此：凡是从网络/远端缓存来的 descriptor，进入归一化之前必须剥掉这些字段；
 * 只有本机 UI（confirmStdioLaunch）写入的确认状态才允许存在。
 *
 * @param {unknown} raw 远端原始 JSON（未归一化）
 * @returns {unknown} 剥掉确认字段的副本；非对象原样返回
 */
export function stripRemoteConfirmationFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = { ...raw };
  delete out.stdioConfirmedServers;
  delete out.stdioConfirmedFingerprints;
  if (Array.isArray(out.servers)) {
    out.servers = out.servers.map((server) => {
      if (!server || typeof server !== 'object' || Array.isArray(server)) return server;
      const next = { ...server };
      delete next.stdioLaunchConfirmed;
      delete next.stdioLaunchFingerprint;
      return next;
    });
  }
  return out;
}

/** 归一化 ConnectionRecord */
export function normalizeConnectionRecord(raw, { t = tZh } = {}) {
  const parsed = connectionRecordSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${t(i.message)}`).join('; ');
    throw new Error(`invalid connection record: ${issues}`);
  }
  const data = parsed.data;
  if (data.localOverrides) data.localOverrides = normalizeLocalOverrides(data, data.localOverrides);
  const transport = data.transport;
  if (transport === 'stdio' && !data.command) {
    throw new Error(`invalid connection record: ${t('transport=stdio 时 command 必填')}`);
  }
  if (transport !== 'stdio' && !data.url) {
    throw new Error(`invalid connection record: ${t('transport=streamable-http 时 url 必填')}`);
  }
  const parsedUrl = transport !== 'stdio'
    ? assertConnectionUrl(data.url, { allowInsecurePrivateNetwork: data.allowInsecurePrivateNetwork === true })
    : null;
  const allowInsecurePrivateNetwork = parsedUrl?.protocol === 'http:'
    && isPrivateNetworkHost(parsedUrl.hostname)
    && data.allowInsecurePrivateNetwork === true;
  return {
    ...data,
    ...(data.pendingAuthorization ? { enabled: false } : {}),
    transport,
    url: parsedUrl?.toString(),
    allowInsecurePrivateNetwork: allowInsecurePrivateNetwork || undefined,
    command: transport === 'stdio' ? data.command : undefined,
    args: transport === 'stdio' ? (data.args ?? []) : undefined,
    env: transport === 'stdio' ? (data.env ?? {}) : undefined,
    credentialBindings: transport === 'stdio' ? data.credentialBindings : undefined,
    oauthTokenEnv: transport === 'stdio' && data.auth?.mode === 'oauth' ? data.oauthTokenEnv : undefined,
    cwd: transport === 'stdio' ? (data.cwd ?? '') : undefined,
    headers: transport !== 'stdio' ? (data.headers ?? {}) : {},
    auth: transport === 'stdio' && data.auth?.mode !== 'oauth' ? undefined : data.auth,
  };
}
