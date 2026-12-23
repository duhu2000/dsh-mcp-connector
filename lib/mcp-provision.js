/**
 * MCP 条目动态配置：通过 ctx.loader 创建/更新/停用/移除 @deepseek-ai/dsh-mcp-client 条目。
 * entryId = {entryPrefix}-{record.key}；serverName 决定工具名前缀，生命周期内不变 → 幂等。
 */

import { randomUUID } from 'node:crypto';
import { cliBridgeArgs } from './cli-providers.js';
import { effectiveLocalRecord } from './local-overrides.js';
import { assertHostServerName } from './util.js';
import { fileURLToPath } from 'node:url';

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
    return {
      transport: 'stdio', serverName: record.serverName, command: process.execPath,
      args: [fileURLToPath(new URL('./legacy-sse-bridge.js', import.meta.url))],
      env: {
        DSH_LEGACY_SSE_CONFIG: JSON.stringify({ url: record.url, headers: authHeaders(record, grants) }),
        ...(isElectronRuntime() ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      cwd: process.cwd(), failOnStartupError,
    };
  }
  if (record.transport === 'stdio') {
    const env = { ...(record.env ?? {}) };
    if (record.auth?.mode === 'oauth' && record.oauthTokenEnv) {
      const grant = record.auth.grantKey ? grants.get(record.auth.grantKey) : null;
      if (grant?.accessToken) env[record.oauthTokenEnv] = `Bearer ${grant.accessToken}`;
    }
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
      env: guarded && isElectronRuntime() ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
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
