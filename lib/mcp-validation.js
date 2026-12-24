/**
 * 连接落库前的 MCP 连通性与凭据校验。
 * 只在内存中组装鉴权头并发起 initialize；校验失败时不持久化连接或凭据。
 */
import { MCP_PROTOCOL_VERSION } from './constants.js';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { authHeaders } from './mcp-provision.js';
import { parseRetryAfter } from './discovery-policy.js';
import { legacySseFetch } from './legacy-sse.js';
import { readSseResponse } from './mcp-sse.js';
import { fetchCredentialed, REDIRECT_ERROR_CODES } from './credentialed-fetch.js';
import { fetchForRecord } from './public-egress.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REDIRECT_MESSAGES = {
  [REDIRECT_ERROR_CODES.CROSS_ORIGIN]: '拒绝跨源重定向',
  [REDIRECT_ERROR_CODES.TOO_MANY]: '重定向次数超出上限',
  [REDIRECT_ERROR_CODES.INVALID]: '重定向目标不是合法 URL',
};

// SSE may remain open after initialize. Consume complete events, not EOF,
// and ignore notifications / responses for another JSON-RPC request.
async function readInitializePayload(response, { t }) {
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
    return parseMcpPayload(await readLimitedText(response, MAX_RESPONSE_BYTES, { t }));
  }
  const { payload } = await readSseResponse(response, {
    id: 1, maxBytes: MAX_RESPONSE_BYTES, tooLarge: () => new Error(t('MCP 响应过大')),
  });
  return payload;
}

async function readLimitedText(response, maxBytes = MAX_RESPONSE_BYTES, { t = tZh } = {}) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(t('MCP 响应过大'));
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
      throw new Error(t('MCP 响应过大'));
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

function errorChain(error) {
  const chain = [];
  let current = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

/**
 * 把底层连接错误归类为面向用户的失败结果。
 *
 * `code`/`kind` 是稳定标识（UI 与 lib 用正则匹配），**永远不翻译**；
 * 只翻译人类可读的 `message`。
 *
 * @param {unknown} error 原始错误
 * @param {{ transport?: string, t?: (msgid: string, params?: object) => string }} [options]
 */
export function classifyConnectionError(error, { transport, t = createTranslator(DEFAULT_LOCALE) } = {}) {
  const chain = errorChain(error);
  const redirectCode = chain.find(({ code }) => Object.hasOwn(REDIRECT_MESSAGES, code))?.code;
  if (redirectCode) return { kind: 'redirect', code: redirectCode, message: t(REDIRECT_MESSAGES[redirectCode]) };
  const egressCode = chain.find(({ code }) => typeof code === 'string' && code.startsWith('EGRESS_'))?.code;
  if (egressCode === 'EGRESS_PROXY_UNVERIFIED') {
    return {
      kind: 'proxy-policy',
      code: egressCode,
      message: t('代理路径无法验证同等的公网地址约束，已拒绝连接；不会绕过代理改走直连'),
    };
  }
  if (egressCode) {
    return {
      kind: 'egress-policy',
      code: egressCode,
      message: t('目标地址未通过公网出站校验，已拒绝连接'),
    };
  }

  const proxyError = chain.find(({ code }) => code === 'ERR_PROXY_CONNECT');
  if (proxyError) {
    if (proxyError.statusCode === 407) {
      return {
        kind: 'proxy-policy',
        code: proxyError.code,
        message: t('代理认证失败（HTTP 407）：请检查代理用户名和密码是否正确'),
      };
    }
    return {
      kind: 'proxy-policy',
      code: proxyError.code,
      message: t('无法通过代理连接目标服务，请检查代理地址、代理服务状态和目标可达性'),
    };
  }

  const text = chain.flatMap(({ code, name, message }) => [code, name, message]).filter(Boolean).join(' ');
  if (text.includes('[CLI_AUTH_REQUIRED]')) {
    return { kind: 'authorization-required', message: t('钉钉待授权：官方 CLI 当前未登录。若已确认企业尚未开放 CLI，请等待管理员处理，无需反复登录、重启或填写 API Key；具备授权条件后再完成官方登录并连接') };
  }
  if (text.includes('[CLI_AUTH_STATUS_INVALID]')) {
    return { kind: 'authorization-unknown', message: t('钉钉授权状态未知：官方 CLI 返回异常或不完整响应，请检查 CLI 诊断；不能据此判断为未登录或管理员限制') };
  }
  if (/AbortError|timeout|timed out|ETIMEDOUT/i.test(text)) {
    return {
      kind: 'timeout',
      message: transport === 'stdio'
        ? t('本地 MCP Server 启动或工具同步超时，请检查运行环境、命令和 Host 日志')
        : t('连接超时，请检查网络、VPN/专线或服务状态'),
    };
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) {
    return { kind: 'dns', message: t('域名解析失败，请检查当前网络 DNS') };
  }
  if (/ECONNRESET|ERR_SSL|TLS|certificate|socket disconnected|connection reset/i.test(text)) {
    return { kind: 'tls', message: t('TLS/网络连接被远端重置，服务可能要求专线、VPN 或来源 IP 白名单') };
  }
  if (/ECONNREFUSED/i.test(text)) {
    return { kind: 'refused', message: t('目标服务拒绝连接，请检查 MCP URL 和服务状态') };
  }
  if (/ENOENT|command not found|spawn[^\n]*not found/i.test(text)) {
    return { kind: 'process-not-found', message: t('本地 MCP 启动命令不存在，请先安装所需运行时或检查 command 配置') };
  }
  if (/exit(?:ed)?\s+(?:with\s+)?code|process[^\n]*(?:closed|exited)|subprocess[^\n]*(?:closed|exited)/i.test(text)) {
    const exitCode = text.match(/(?:exit(?:ed)?\s+(?:with\s+)?code|code)\s*[:=]?\s*(-?\d+)/i)?.[1];
    return {
      kind: 'process-exit',
      message: exitCode !== undefined
        ? t('本地 MCP 进程在初始化期间退出（退出码 {code}），请检查命令、参数和 Host 日志', { code: exitCode })
        : t('本地 MCP 进程在初始化期间退出，请检查命令、参数和 Host 日志'),
      ...(exitCode !== undefined ? { exitCode: Number(exitCode) } : {}),
    };
  }
  if (/initial (?:connection|tool synchronization)|tool synchronization failed|initialize(?: handshake)? failed/i.test(text)) {
    return { kind: 'startup', message: transport === 'stdio'
      ? t('本地 MCP 初始化或首次工具同步失败，Host 未提供可识别的具体原因；请检查官方 CLI 状态、启动命令和 Host 日志，不能仅据此判断为授权失败')
      : t('MCP 初始化或首次工具同步失败，请检查服务配置和 Host 日志') };
  }
  if (transport === 'stdio') {
    return { kind: 'startup', message: t('本地 MCP Server 启动或初始化失败，请检查命令、参数、运行环境和 Host 日志') };
  }
  return { kind: 'network', message: t('无法连接 MCP 服务，请检查网络和 MCP URL') };
}

function failed(record, kind, message, extra = {}) {
  return {
    ok: false,
    kind,
    serverKey: record.serverKey,
    serverName: record.serverName,
    message,
    ...extra,
  };
}

export async function validateConnectionRecord(record, {
  timeoutMs = 15_000,
  fetchImpl,
  grants = new Map(),
  t = createTranslator(DEFAULT_LOCALE),
} = {}) {
  if (record.transport === 'stdio') {
    return {
      ok: true,
      kind: 'managed',
      serverKey: record.serverKey,
      serverName: record.serverName,
      message: t('stdio 进程已交由 dsh-mcp-client 托管；工具可用性以 Host 注册结果为准'),
    };
  }
  fetchImpl ??= fetchForRecord(record);
  const legacy = record.transport === 'sse' ? legacySseFetch(record.url, fetchImpl) : null;
  if (legacy) fetchImpl = legacy.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    let response = await fetchCredentialed(fetchImpl, record.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...authHeaders(record, grants),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'dsh-mcp-connector', version: '1.0' },
        },
      }),
      signal: controller.signal,
    }, {
      t,
      // 自定义鉴权头会在跨源跳转时被 undici 原样转发，因此逐跳校验。
      allowInsecurePrivateNetwork: record.allowInsecurePrivateNetwork === true,
    });

    if (response.status === 401 || response.status === 403) {
      return failed(record, 'auth', t('Key/Token 无效、已过期或当前账号没有该 Server 权限（HTTP {status}）', { status: response.status }), { httpStatus: response.status });
    }
    if (response.status === 429) {
      return failed(record, 'rate-limit', t('服务请求过于频繁（HTTP {status}），请稍后重试', { status: response.status }), { httpStatus: response.status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) });
    }
    if (!response.ok) {
      const message = response.status >= 500
        ? t('MCP 服务暂时异常（HTTP {status}）', { status: response.status })
        : t('MCP 端点拒绝连接（HTTP {status}）', { status: response.status });
      return failed(record, 'http', message, { httpStatus: response.status });
    }

    const payload = await readInitializePayload(response, { t });
    if (!payload || payload.jsonrpc !== '2.0') {
      return failed(record, 'protocol', t('目标地址可访问，但未返回有效的 MCP 初始化响应'));
    }
    if (payload.error) {
      const rawMessage = String(payload.error.message ?? '').replace(/\s+/g, ' ').slice(0, 180);
      if (/unauthori[sz]ed|forbidden|invalid.?token|invalid.?key|credential|access.?denied|未授权|无权|密钥|令牌/i.test(rawMessage)) {
        return failed(record, 'auth', rawMessage
          ? t('Key/Token 无效或没有权限：{detail}', { detail: rawMessage })
          : t('Key/Token 无效或没有权限'));
      }
      return failed(record, 'protocol', rawMessage
        ? t('MCP 初始化失败：{detail}', { detail: rawMessage })
        : t('MCP 初始化失败'));
    }
    const result = payload.result;
    if (!result || typeof result !== 'object' || !(result.protocolVersion || result.serverInfo || result.capabilities)) {
      return failed(record, 'protocol', t('目标地址未完成 MCP initialize 握手'));
    }
    return {
      ok: true,
      kind: 'connected',
      serverKey: record.serverKey,
      serverName: record.serverName,
      httpStatus: response.status,
      protocolVersion: result.protocolVersion ?? '',
    };
  } catch (error) {
    const { kind, message, code } = classifyConnectionError(error, { t });
    return failed(record, kind, message, code ? { code } : undefined);
  } finally {
    clearTimeout(timer);
    legacy?.close();
  }
}

export async function validateConnectionRecords(records, options = {}) {
  const t = options.t ?? createTranslator(DEFAULT_LOCALE);
  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || records.length || 1, records.length || 1));
  const results = new Array(records.length);
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= records.length) return;
      const record = records[index];
      const request = options.fetchForRecord ? { ...options, fetchImpl: options.fetchForRecord(record) } : options;
      results[index] = await validateConnectionRecord(record, request);
    }
  });
  await Promise.all(workers);
  const failures = results.filter((result) => !result.ok);
  if (failures.length === 0) {
    return { ok: true, message: t('已验证 {count} 个 MCP Server', { count: results.length }), detail: { results } };
  }
  // 分隔符也走词典：英文行文里用 ": " / "; "，中文保持全角。
  const summary = failures.slice(0, 3)
    .map((result) => `${result.serverName || result.serverKey || 'MCP Server'}${t('：')}${result.message}`)
    .join(t('；'));
  const more = failures.length > 3 ? t('；另有 {count} 个 Server 未通过', { count: failures.length - 3 }) : '';
  return {
    ok: false,
    message: t('连接验证失败：{summary}{more}。未保存连接，请修正后重试。', { summary, more }),
    detail: { results },
  };
}
