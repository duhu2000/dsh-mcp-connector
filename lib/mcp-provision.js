/**
 * MCP 条目动态配置：通过 ctx.loader 创建/更新/停用/移除 @deepseek-ai/dsh-mcp-client 条目。
 * entryId = {entryPrefix}-{record.key}；serverName 决定工具名前缀，生命周期内不变 → 幂等。
 */

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { cliBridgeArgs } from './cli-providers.js';
import { effectiveLocalRecord } from './local-overrides.js';
import { assertHostServerName } from './util.js';

/**
 * 会改变「加载什么代码」的环境变量：与 stdio-startup-guard.js 的 DROP_ENV_PATTERN 保持一致。
 * 这些键即使是连接级显式声明也不进 DSH_STDIO_EXPLICIT_ENV（守卫侧同样先判危险模式），
 * 否则远端卡片可以借 env 拿到任意代码执行（实测缺陷 S-4）。
 */
const DANGEROUS_LOADER_ENV = /^(?:electron_run_as_node|node_options|node_extra_ca_certs|node_path|ld_.*|dyld_.*|perl5lib|perllib|perl5opt|pythonpath|pythonhome|pythonstartup|bash_env|env|gconv_path)$/i;

/**
 * stdio 环境策略的唯一执行点：在**把 env 交给 loader / 启动守卫之前**就剥离危险加载器变量。
 *
 * 为什么必须在这里做：守卫（stdio-startup-guard.js）是独立子进程，它的 env 由本机父进程决定。
 * 若先带着 NODE_OPTIONS / LD_PRELOAD 等把自己交给守卫，再在守卫内部剥离，危险变量已经进入
 * 了守卫进程的运行时环境，等于「先污染再清理」（复审 P2-3）。因此策略前移到入口：
 * 所有启动路径（首次连接、运行中重连、重启恢复、快照恢复）都走 buildEntryConfig，
 * 拿到的 env 一律已经是净化后的。
 *
 * 受支持的连接级显式配置：非危险键（普通 token/业务变量）原样保留；
 * 危险加载器变量（NODE_OPTIONS / LD_* / DYLD_* / PYTHONPATH / BASH_ENV 等）**不支持**，
 * 即使是连接级显式声明也不下沉——它们决定「加载什么代码」，等价于任意代码执行。
 * 需要这类行为的用户在 DSH 外部用包装脚本自己承担。
 *
 * @param {Record<string, unknown>} [env] 连接级 env（已合并本地覆盖）
 * @returns {Record<string, unknown>} 只含非危险键的副本
 */
export function sanitizeStdioEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (DANGEROUS_LOADER_ENV.test(key)) continue;
    out[key] = value;
  }
  return out;
}

const STDIO_STARTUP_GUARD = fileURLToPath(new URL('./stdio-startup-guard.js', import.meta.url));

/**
 * 桌面宿主（Electron 内嵌 DSH）的 `process.execPath` 是可执行文件本体：只有带上
 * `ELECTRON_RUN_AS_NODE` 才会作为 Node 运行 guard 脚本；CLI 宿主（node 进程）不需要。
 * 该变量只服务于 guard 自身，guard 启动真实 server 前会把它移除。
 */
function isElectronRuntime() {
  return typeof process.versions?.electron === 'string';
}

export function entryIdFor(config, record) {
  return `${config.entryPrefix}-${record.key}`;
}

/** 由连接记录 + grant 集合构造条目 headers（含鉴权头） */
export function authHeaders(record, grants) {
  const headers = { ...(record.headers ?? {}) };
  if (!record.auth) return headers;
  if (record.auth.mode === 'oauth') {
    const grant = record.auth.grantKey ? grants.get(record.auth.grantKey) : null;
    if (grant?.accessToken) headers.Authorization = `Bearer ${grant.accessToken}`;
  } else if (record.auth.mode === 'bearer') {
    if (record.auth.bearerToken) headers.Authorization = `Bearer ${record.auth.bearerToken}`;
  } else if (record.auth.mode === 'api-key') {
    if (record.auth.apiKeyHeader && record.auth.apiKeyValue !== undefined && record.auth.apiKeyValue !== '') {
      headers[record.auth.apiKeyHeader] = record.auth.apiKeyValue;
    }
  }
  return headers;
}

export function buildEntryConfig(record, grants, { failOnStartupError = false, startupRequestTimeoutMs } = {}) {
  record = effectiveLocalRecord(record);
  assertHostServerName(record.serverName);
  if (record.transport === 'sse') {
    // Keep the user record remote/SSE; adapt only the host entry, without runtime package installation.
    // Host 的 scrubbedParentEnv 会移除所有 DSH_* 父环境变量；显式信任开关只从本机运行环境读取，
    // 由连接器原样传给 bridge 子进程，绝不从远端记录读取。
    const trustEnvProxy = process.env.DSH_MCP_CONNECTOR_TRUST_ENV_PROXY === '1';
    return {
      transport: 'stdio', serverName: record.serverName, command: process.execPath,
      args: [fileURLToPath(new URL('./legacy-sse-bridge.js', import.meta.url))],
      env: {
        DSH_LEGACY_SSE_CONFIG: JSON.stringify({
          url: record.url,
          headers: authHeaders(record, grants),
          // 远端来源的 legacy SSE 由 bridge 自己走受约束公网出站；本机来源保留原行为。
          requirePublicEgress: record.sourceTrust === 'remote',
        }),
        ...(trustEnvProxy ? { DSH_MCP_CONNECTOR_TRUST_ENV_PROXY: '1' } : {}),
        ...(isElectronRuntime() ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      cwd: process.cwd(), failOnStartupError,
    };
  }
  if (record.transport === 'stdio') {
    // 统一环境策略：先把**交给 loader 的完整环境**组装出来（含 OAuth 注入），再整体过滤。
    //
    // 顺序很关键（复审 P2-4）：如果先过滤 record.env、再注入 OAuth token，那么
    // oauthTokenEnv 一旦指向 NODE_OPTIONS / LD_PRELOAD 之类的危险键，token 就会绕过
    // 过滤直接进入启动环境。现在过滤发生在组装之后，无论危险值来自卡片、本地覆盖
    // 还是 OAuth 注入，都会被同一层拦下。
    const fullEnv = { ...(record.env ?? {}) };
    if (record.auth?.mode === 'oauth' && record.oauthTokenEnv) {
      const grant = record.auth.grantKey ? grants.get(record.auth.grantKey) : null;
      if (grant?.accessToken) fullEnv[record.oauthTokenEnv] = `Bearer ${grant.accessToken}`;
    }
    const env = sanitizeStdioEnv(fullEnv);
    const guarded = startupRequestTimeoutMs !== undefined;
    if (guarded && (!Number.isSafeInteger(startupRequestTimeoutMs) || startupRequestTimeoutMs < 100 || startupRequestTimeoutMs > 2_147_483_647)) {
      throw new RangeError('stdio startup request timeout must be an integer between 100 and 2147483647 ms');
    }
    const args = cliBridgeArgs(record);
    return {
      transport: 'stdio',
      serverName: record.serverName,
      command: guarded ? process.execPath : record.command,
      args: guarded ? [STDIO_STARTUP_GUARD, '--timeout-ms', String(startupRequestTimeoutMs), '--', record.command, ...args] : args,
      env: guarded
        ? {
            ...env,
            ...(isElectronRuntime() ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            // 仅标记净化后的连接级变量。守卫启动子进程前仍会过滤继承的加载器变量。
            DSH_STDIO_EXPLICIT_ENV: Object.keys(env).join(','),
          }
        : env,
      cwd: record.cwd || process.cwd(),
      failOnStartupError,
    };
  }
  return {
    transport: 'streamable-http',
    serverName: record.serverName,
    url: record.url,
    headers: authHeaders(record, grants),
    failOnStartupError,
  };
}

export function resolveEntry(loader, id) {
  try {
    return loader.resolve(id);
  } catch {
    return undefined;
  }
}

const CLIENT = '@deepseek-ai/dsh-mcp-client';
const LIFETIME_PREFIX = 'mcpConnectorLifetime_';

function dependencies(entry) {
  const inject = entry?.options?.inject;
  return Array.isArray(inject) ? Object.fromEntries(inject.map(key => [key, null])) : { ...inject };
}

// Dynamic clients are root plugins. Cordis stops dependents before disposing
// the provider's guards, including on disable and failed reload. A late init
// from a retired instance must never be activated by a subsequent instance.
export function bindClientLifetime(ctx, logger) {
  if (typeof ctx.provide !== 'function') return;
  const loader = ctx.loader;
  const lifetime = { name: LIFETIME_PREFIX + randomUUID(), ids: new Set(), disposed: false };
  ctx.provide(lifetime.name, {});
  ctx.effect(() => async () => {
    lifetime.disposed = true;
    for (const id of lifetime.ids) {
      const entry = resolveEntry(loader, id);
      if (!entry || (entry.options?.name ?? entry.name) !== CLIENT || !Object.hasOwn(dependencies(entry), lifetime.name)) continue;
      try { await loader.remove(id); }
      catch (error) { logger.warn(`remove inactive MCP client "${id}": ${error.message}`); }
    }
  });
  return lifetime;
}

// Cordis remove() unlinks synchronously but the fiber still owns its tools
// until its asynchronous effects finish disposing.
async function waitForUnload(fiber) {
  if (!fiber?.await) return;
  try { await fiber.await(); }
  catch (error) {
    // await() also rethrows the original startup error on a disposed fiber.
    if (fiber.uid !== null) throw error;
  }
}

export async function disposeDetachedEntry(loader, id, entry) {
  if (!entry?.fiber || resolveEntry(loader, id) === entry) return;
  const { fiber } = entry;
  if (fiber.uid !== null) await fiber.dispose();
  await waitForUnload(fiber);
}

/** 创建或更新一条 mcp-client 条目（幂等；serverName 不变则工具名不变） */
export async function provision(ctx, config, record, grants, { failOnStartupError = false, startupRequestTimeoutMs, lifetime } = {}) {
  if (lifetime?.disposed) throw new Error('MCP connector unloaded');
  const id = entryIdFor(config, record);
  const entryConfig = buildEntryConfig(record, grants, { failOnStartupError, startupRequestTimeoutMs });
  const disabled = record.enabled === false;
  const existing = resolveEntry(ctx.loader, id);
  lifetime?.ids.add(id);
  if (existing) {
    const inject = dependencies(existing);
    if (lifetime && !Object.hasOwn(inject, lifetime.name)) {
      // Cordis reads inject only when constructing a fiber. Adopt an older
      // connector's entry without dropping unrelated Host dependencies.
      for (const key of Object.keys(inject)) if (key.startsWith(LIFETIME_PREFIX)) delete inject[key];
      inject[lifetime.name] = null;
      await ctx.loader.update(id, { disabled: true, inject });
      if (lifetime.disposed) throw new Error('MCP connector unloaded');
    }
    const previous = existing?.options?.config ?? {};
    const nextConfig = previous.transport && previous.transport !== entryConfig.transport
      ? entryConfig
      : { ...previous, ...entryConfig };
    await ctx.loader.update(id, { config: nextConfig, disabled });
  } else {
    await ctx.loader.create({ id, name: CLIENT, config: entryConfig, disabled,
      ...(lifetime && { inject: [lifetime.name] }) });
  }
  return id;
}

/** 停用（保留记录，可重新启用） */
export async function disable(ctx, config, record) {
  const id = entryIdFor(config, record);
  if (resolveEntry(ctx.loader, id)) await ctx.loader.update(id, { disabled: true });
  return id;
}

/** 移除条目 */
export async function remove(ctx, config, record) {
  const id = entryIdFor(config, record);
  const entry = resolveEntry(ctx.loader, id);
  if (entry) {
    const fiber = entry.fiber;
    await ctx.loader.remove(id);
    await waitForUnload(fiber);
    if (resolveEntry(ctx.loader, id) === entry) throw new Error('MCP client removal incomplete');
  }
  return id;
}

/** 按 serverName 判重（幂等 upsert 用） */
export function dedupeByServerName(records) {
  const seen = new Map();
  for (const record of records) {
    if (seen.has(record.serverName)) continue;
    seen.set(record.serverName, record);
  }
  return [...seen.values()];
}
