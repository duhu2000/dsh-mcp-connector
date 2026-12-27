/**
 * Streamable HTTP MCP 会话客户端。
 *
 * 详情页不能直接向有状态的 MCP Server 发送 tools/list：必须先
 * initialize，保留响应的 Mcp-Session-Id，发送 notifications/initialized，
 * 再在后续每个请求中携带会话头和凭据。
 */
import { MCP_PROTOCOL_VERSION } from './constants.js';
import { authHeaders } from './mcp-provision.js';
import { parseRetryAfter } from './discovery-policy.js';
import { legacySseFetch } from './legacy-sse.js';
import { readSseResponse } from './mcp-sse.js';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { fetchCredentialed } from './credentialed-fetch.js';
import { fetchForRecord } from './public-egress.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_PAGES = 100;
const MAX_TOOLS = 10_000;

export class McpHttpError extends Error {
  constructor(message, { kind = 'protocol', status, retryAfterMs, rpcCode } = {}) {
    super(message);
    this.name = 'McpHttpError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.rpcCode = rpcCode;
  }
}

async function readLimitedText(response, maxBytes = MAX_RESPONSE_BYTES, { t = tZh } = {}) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new McpHttpError(t('MCP 响应过大'));
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new McpHttpError(t('MCP 响应过大'));
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function parseMcpPayload(text, contentType = '') {
  if (contentType.includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try { return JSON.parse(line.slice(5).trim()); } catch {}
    }
    return undefined;
  }
  try { return JSON.parse(text); } catch { return undefined; }
}

function responseError(response, payload, text, { t = tZh } = {}) {
  const rawMessage = String(payload?.error?.message ?? text ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (response.status === 401 || response.status === 403) {
    return new McpHttpError(t('凭据无效、已过期或权限不足（HTTP {status}）', { status: response.status }), { kind: 'auth', status: response.status, rpcCode: payload?.error?.code });
  }
  if (response.status === 429) {
    return new McpHttpError(t('服务请求过于频繁（HTTP 429），请稍后重试'), { kind: 'rate-limit', status: response.status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) });
  }
  const suffix = rawMessage ? `${t('：')}${rawMessage}` : '';
  return new McpHttpError(t('MCP 请求失败（HTTP {status}）{suffix}', { status: response.status, suffix }), { kind: 'http', status: response.status });
}

function payloadError(payload, { t = tZh } = {}) {
  if (!payload?.error) return null;
  const rawMessage = String(payload.error.message ?? '').replace(/\s+/g, ' ').slice(0, 180);
  const kind = /unauthori[sz]ed|forbidden|invalid.?token|invalid.?key|credential|access.?denied|未授权|无权|密钥|令牌/i.test(rawMessage)
    ? 'auth'
    : 'protocol';
  return new McpHttpError(t('MCP 返回错误{detail}', { detail: rawMessage ? `${t('：')}${rawMessage}` : '' }), { kind, rpcCode: payload.error.code });
}

function requestHeaders(record, grants, { sessionId, protocolVersion } = {}) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...authHeaders(record, grants),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
}

// A streamable-HTTP response may stay open after the matching JSON-RPC reply
// (persistent SSE). Consume complete events until that reply arrives instead of
// waiting for EOF, and ignore notifications / unrelated request ids.
async function readResponsePayload(response, { id, t = tZh } = {}) {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (id === undefined || !contentType.includes('text/event-stream')) {
    const text = await readLimitedText(response, MAX_RESPONSE_BYTES, { t });
    return { text, payload: parseMcpPayload(text, contentType) };
  }
  return readSseResponse(response, {
    id, maxBytes: MAX_RESPONSE_BYTES, tooLarge: () => new McpHttpError(t('MCP 响应过大')),
  });
}

/**
 * 带鉴权头的请求统一交给 `fetchCredentialed`：跨源一律拒绝，同源最多 1 跳，
 * 并按 Fetch 规范处理 301/302/303 的方法改写。否则自定义鉴权头会被转发给第三方
 * （见 util.js 与 credentialed-fetch.js 的说明）。
 */
async function post(record, payload, { grants, sessionId, protocolVersion, signal, fetchImpl, t = tZh }) {
  const response = await fetchCredentialed(fetchImpl, record.url, {
    method: 'POST',
    headers: requestHeaders(record, grants, { sessionId, protocolVersion }),
    body: JSON.stringify(payload),
    signal,
  }, { t, allowInsecurePrivateNetwork: record.allowInsecurePrivateNetwork === true });
  const { text, payload: parsed } = await readResponsePayload(response, { id: payload?.id, t });
  return { response, text, payload: parsed };
}

async function closeSession(record, { grants, sessionId, protocolVersion, fetchImpl }) {
  if (!sessionId) return;
  try {
    // 会话关闭同样携带鉴权头与会话头，因此跨源仍必须拒绝；
    // 但同源单跳要跟随——否则端点搬迁后 DELETE 永远到不了真实端点，
    // 服务端会话只能等自己超时回收。
    const response = await fetchCredentialed(fetchImpl, record.url, {
      method: 'DELETE',
      headers: requestHeaders(record, grants, { sessionId, protocolVersion }),
      signal: AbortSignal.timeout(3_000),
    }, { allowInsecurePrivateNetwork: record.allowInsecurePrivateNetwork === true });
    await response.body?.cancel().catch(() => {});
  } catch {}
}

async function listMcpToolsOnce(record, {
  timeoutMs = 15_000,
  fetchImpl,
  grants = new Map(),
  t = tZh,
} = {}) {
  if (record.transport && !['streamable-http', 'sse'].includes(record.transport)) {
      throw new McpHttpError(t('动态工具加载暂不支持 {transport} 传输', { transport: record.transport }), { kind: 'protocol' });
  }
  fetchImpl ??= fetchForRecord(record);
  const legacy = record.transport === 'sse' ? legacySseFetch(record.url, fetchImpl) : null;
  if (legacy) fetchImpl = legacy.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  let sessionId = '';
  let protocolVersion = MCP_PROTOCOL_VERSION;
  let stage = 'mcp-initialize';
  let connectionCheckedAt;
  try {
    const initialized = await post(record, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-mcp-connector', version: '1.0' },
      },
    }, { grants, signal: controller.signal, fetchImpl, t });
    if (!initialized.response.ok) throw responseError(initialized.response, initialized.payload, initialized.text, { t });
    const initPayloadError = payloadError(initialized.payload, { t });
    if (initPayloadError) throw initPayloadError;
    if (!initialized.payload?.result || typeof initialized.payload.result !== 'object') {
      throw new McpHttpError(t('MCP Server 未返回有效的 initialize 结果'));
    }
    protocolVersion = initialized.payload.result.protocolVersion || MCP_PROTOCOL_VERSION;
    sessionId = initialized.response.headers.get('mcp-session-id') ?? '';

    const notification = await post(record, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }, { grants, sessionId, protocolVersion, signal: controller.signal, fetchImpl, t });
    if (!notification.response.ok) {
      throw responseError(notification.response, notification.payload, notification.text, { t });
    }

    connectionCheckedAt = Date.now();
    stage = 'tool-discovery';
    const tools = [];
    const seenCursors = new Set();
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listed = await post(record, {
        jsonrpc: '2.0',
        id: page + 2,
        method: 'tools/list',
        params: cursor ? { cursor } : {},
      }, { grants, sessionId, protocolVersion, signal: controller.signal, fetchImpl, t });
      if (!listed.response.ok) throw responseError(listed.response, listed.payload, listed.text, { t });
      const listPayloadError = payloadError(listed.payload, { t });
      if (listPayloadError) throw listPayloadError;
      const pageTools = listed.payload?.result?.tools;
      if (!Array.isArray(pageTools)) throw new McpHttpError(t('MCP tools/list 未返回工具数组'));
      tools.push(...pageTools);
      if (tools.length > MAX_TOOLS) {
        throw new McpHttpError(t('MCP 工具数量超过安全上限（{maxTools}）', { maxTools: MAX_TOOLS }));
      }

      const nextCursor = listed.payload?.result?.nextCursor;
      if (typeof nextCursor !== 'string' || nextCursor.length === 0) {
        return { tools, protocolVersion, sessionful: Boolean(sessionId), pages: page + 1, connectionCheckedAt };
      }
      if (seenCursors.has(nextCursor)) {
        throw new McpHttpError(t('MCP tools/list 返回了重复分页游标'));
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    throw new McpHttpError(t('MCP tools/list 分页超过安全上限（{maxPages} 页）', { maxPages: MAX_TOOL_PAGES }));
  } catch (error) {
    // Keep transport errors and their causes intact for retry/error classification.
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.stage = stage;
    failure.connectionCheckedAt = connectionCheckedAt;
    throw failure;
  } finally {
    clearTimeout(timer);
    legacy?.close();
    await closeSession(record, { grants, sessionId, protocolVersion, fetchImpl });
  }
}

function errorChain(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    parts.push(current.code, current.name, current.message);
    current = current.cause;
  }
  return parts.filter(Boolean).join(' ');
}

function isRetryableDiscoveryError(error) {
  if (error instanceof McpHttpError) {
    return error.kind === 'http' && Number(error.status) >= 500;
  }
  const text = errorChain(error);
  if (/AbortError|timeout|timed out|ETIMEDOUT/i.test(text)) return false;
  // 代理认证/策略拒绝（407/403 等明确状态码）不重试；网络重置或 502/503/504
  // 属于瞬时故障，是否再试仍由调用方的 retryCount 控制。
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    if (current.code === 'ERR_PROXY_CONNECT') {
      if (current.statusCode !== undefined) return [502, 503, 504].includes(current.statusCode);
      return true;
    }
    current = current.cause;
  }
  return /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket disconnected|connection reset|network error/i.test(text);
}

/**
 * 获取完整工具目录。瞬时网络错误或 5xx 最多自动重试一次；鉴权、协议、
 * 4xx 和超时不会重试，避免掩盖无效凭据或延长确定性失败。
 */
export async function listMcpTools(record, options = {}) {
  const retryCount = Math.max(0, Math.min(Number(options.retryCount ?? 1), 2));
  const retryDelayMs = Math.max(0, Math.min(Number(options.retryDelayMs ?? 250), 2_000));
  const requestOptions = { ...options };
  delete requestOptions.retryCount;
  delete requestOptions.retryDelayMs;

  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await listMcpToolsOnce(record, requestOptions);
      return { ...result, attempts: attempt + 1 };
    } catch (error) {
      if (attempt >= retryCount || !isRetryableDiscoveryError(error)) throw error;
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}
