/**
 * 连接器自己发起的受限出站请求。
 *
 * 威胁模型：远端安装 / 远端 registry 的描述可以指定任意的 MCP / OAuth / SSE / 下载地址。
 * 只在请求前做一次 DNS 预检，连接层仍会再次解析，存在 DNS rebinding 的 TOCTOU 窗口。
 * 这里的受限通道把地址校验放进 Undici Agent 的 `connect.lookup`：socket 建立连接时
 * 才解析目标，**全部**解析结果必须通过公网判定，并且只把通过校验的地址交还给
 * net/tls。TLS 的 SNI 与证书主机名校验仍使用原始域名（Undici 的 host/servername）。
 *
 * 代理：直连按上述规则执行。若本次请求按环境变量（HTTP_PROXY / HTTPS_PROXY / ALL_PROXY，
 * 及 NO_PROXY 例外）会走代理，默认拒绝该请求（EGRESS_PROXY_UNVERIFIED），不回退直连。
 * 只有本机运行环境显式设置 DSH_MCP_CONNECTOR_TRUST_ENV_PROXY=1 才信任运行环境选出的
 * HTTP(S) 代理：连接器仍先在本地解析目标域名并全量校验公网地址，再以校验得到的 IP 作为
 * CONNECT 目标和 Host 建立隧道，隧道内仍用原域名做 TLS SNI 与证书校验。
 * 但该固定只约束连接器向代理请求的目标，连接器无法证明代理实际连接到该 IP：代理可能按域名
 * 嗅探或 override 实际目标。开启期间的信任适用于运行环境为各次请求选出的所有适用代理，
 * 包括之后更换的代理及其上游节点。SOCKS、无效代理配置或代理建连失败仍拒绝且不回退直连。
 */
import { lookup as dnsCallbackLookup } from 'node:dns';
import { isIP } from 'node:net';
import { TLSSocket } from 'node:tls';
import { Agent, Pool, buildConnector, fetch as undiciFetch } from 'undici';
import { assertPublicPeerAddress, assertPublicServerUrl } from './util.js';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

const tZh = createTranslator(DEFAULT_LOCALE);

export const EGRESS_ERROR_CODES = Object.freeze({
  TARGET_NOT_PUBLIC: 'EGRESS_TARGET_NOT_PUBLIC',
  ADDRESS_NOT_PUBLIC: 'EGRESS_ADDRESS_NOT_PUBLIC',
  PROXY_UNVERIFIED: 'EGRESS_PROXY_UNVERIFIED',
  TARGET_INVALID: 'EGRESS_TARGET_INVALID',
});

const DEFAULT_PORTS = Object.freeze({ 'http:': 80, 'https:': 443 });
const TRUST_ENV_PROXY_VARIABLE = 'DSH_MCP_CONNECTOR_TRUST_ENV_PROXY';

function envProxyTrusted(env) {
  return env?.[TRUST_ENV_PROXY_VARIABLE] === '1';
}

function policyError(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.name = 'EgressPolicyError';
  error.code = code;
  return error;
}

function readEnv(env, lower, upper) {
  if (env?.[lower] !== undefined) return { value: env[lower], name: lower };
  if (env?.[upper] !== undefined) return { value: env[upper], name: upper };
  return { value: '', name: upper };
}

function shouldBypassProxy(url, noProxyValue) {
  if (!noProxyValue) return false;
  if (noProxyValue === '*') return true;
  // 与 undici EnvHttpProxyAgent 相同的 NO_PROXY 解析规则（host、host:port、* 前缀、*）。
  const hostname = url.host.replace(/:\d*$/, '').toLowerCase();
  const port = Number.parseInt(url.port, 10) || (url.protocol === 'https:' ? 443 : 80);
  for (const entry of noProxyValue.split(/[,\s]/)) {
    if (!entry) continue;
    const parsed = entry.match(/^(.+):(\d+)$/);
    const entryHost = (parsed ? parsed[1] : entry).toLowerCase();
    const entryPort = parsed ? Number.parseInt(parsed[2], 10) : 0;
    if (entryPort && entryPort !== port) continue;
    if (!/^[.*]/.test(entryHost)) {
      if (hostname === entryHost) return true;
    } else if (hostname.endsWith(entryHost.replace(/^\*/, ''))) {
      return true;
    }
  }
  return false;
}

/** 决定出站路径，并带上实际要连接的代理地址（仅供内部建连使用）。 */
function proxyRouteDetails(input, env) {
  const url = input instanceof URL ? input : new URL(String(input));
  const http = readEnv(env, 'http_proxy', 'HTTP_PROXY');
  const https = readEnv(env, 'https_proxy', 'HTTPS_PROXY');
  const all = readEnv(env, 'all_proxy', 'ALL_PROXY');
  let proxy = null;
  if (url.protocol === 'https:') {
    if (https.value) proxy = https;
    else if (http.value) proxy = http;
  } else if (http.value) {
    proxy = http;
  }
  // undici EnvHttpProxyAgent 只读 HTTP(S)_PROXY；ALL_PROXY 虽不在其实现里，但若本机设置了
  // 它而我们直接连接，也属于绕开用户代理配置，因此同样按「配置了代理」处理。
  if (!proxy && all.value) proxy = all;
  if (!proxy) return { direct: true };
  const noProxy = readEnv(env, 'no_proxy', 'NO_PROXY').value;
  if (shouldBypassProxy(url, noProxy)) return { direct: true };
  return { direct: false, variable: proxy.name, value: proxy.value };
}

/**
 * 决定一次请求按环境变量实际选择的出站路径。
 * 返回值只描述策略，不会连接任何代理。
 *
 * @param {string|URL} input 目标 URL
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ direct: true } | { direct: false, variable: string }}
 */
export function proxyRouteFor(input, env = process.env) {
  const route = proxyRouteDetails(input, env);
  return route.direct ? { direct: true } : { direct: false, variable: route.variable };
}

function defaultResolveAddresses(hostname) {
  return new Promise((resolve, reject) => {
    dnsCallbackLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });
}

function familyOf(address) {
  return isIP(address) === 6 ? 6 : 4;
}

function createAddressResolver({ resolveAddresses, validateAddress }) {
  return function resolveValidated(hostname) {
    return Promise.resolve().then(() => resolveAddresses(hostname)).then((entries) => {
      const list = Array.isArray(entries) ? entries : [entries];
      if (!list.length) {
        const error = new Error(`DNS lookup returned no address for ${hostname}`);
        error.code = 'ENOTFOUND';
        throw error;
      }
      // 全量校验：多地址中混入任一内网/回环地址即拒绝，而不是只检查第一个。
      return list.map((entry) => {
        const raw = typeof entry === 'string' ? entry : entry?.address;
        const verdict = validateAddress(raw);
        const address = verdict?.address ?? raw;
        return { address, family: verdict?.family ?? familyOf(address) };
      });
    });
  };
}

function createPinnedLookup(resolveValidated) {
  return function pinnedLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    resolveValidated(hostname).then((validated) => {
      if (options?.all) callback(null, validated);
      else callback(null, validated[0].address, validated[0].family);
    }).catch((error) => callback(error));
  };
}

function pinnedAuthority(address, port) {
  return `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
}

const RETRYABLE_PROXY_STATUS_CODES = new Set([502, 503, 504]);

/**
 * 统一包装代理侧错误。Undici Client 会把原始 `UND_ERR_SOCKET` 当成可恢复错误，
 * 在排队请求上立即再次 connect；代理 CONNECT 阶段被 reset 时这会形成紧密重连循环。
 * 包装后的 `ERR_PROXY_CONNECT` 不是该可恢复错误码，上层会失败本次请求而不是重连风暴。
 */
function proxyConnectError(cause, { statusCode, attempts } = {}) {
  const error = new Error(
    statusCode === undefined ? 'Proxy connection failed' : `Proxy CONNECT failed with HTTP ${statusCode}`,
    cause ? { cause } : undefined,
  );
  error.name = 'ProxyConnectError';
  error.code = 'ERR_PROXY_CONNECT';
  if (statusCode !== undefined) error.statusCode = statusCode;
  if (attempts !== undefined) error.proxyAttempts = attempts;
  return error;
}

function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'UND_ERR_ABORTED';
}

function abortErrorFor(signal) {
  return signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

/**
 * 及时清理尚未交给目标 Agent 的隧道 socket。
 * TLSSocket 也继承 net.Socket 的 resetAndDestroy()，但它底层是 TLS handle；对 HTTPS 代理的
 * 外层 TLSSocket 调用会抛 ERR_INVALID_HANDLE_TYPE（未捕获会终止 Node 进程）。因此只对普通
 * TCP socket 使用 resetAndDestroy 发送 RST，TLSSocket 使用 destroy()；两者都防御性兜底。
 */
function destroyTunnelSocket(socket, tlsSocket) {
  if (!socket) return;
  const canReset = typeof socket.resetAndDestroy === 'function'
    && !(socket instanceof TLSSocket)
    && socket.encrypted !== true;
  try {
    if (canReset) socket.resetAndDestroy();
    else socket.destroy();
  } catch {
    try { socket.destroy(); } catch {}
  }
  try { tlsSocket?.destroy(); } catch {}
}

/**
 * 为 HTTPS 目标创建经 HTTP(S) 代理的出站 Agent。
 *
 * 仅在运行环境显式设置 DSH_MCP_CONNECTOR_TRUST_ENV_PROXY=1 后调用。目标域名只在本进程解析
 * 并全量校验；CONNECT 的请求目标与 Host 头写已校验 IP，但这只限定连接器请求的目标，不能证明
 * 代理实际按该 IP 建连（代理可能按域名嗅探/override）。TLS 升级时 servername 仍是原域名，
 * 证书校验与直连路径完全一致。代理 URL 仅支持 http(s)，其余协议（如 SOCKS）拒绝。
 * 已校验的多个地址按顺序尝试，网络错误或代理 502/503/504 才换下一个地址；
 * 407/403 等认证或策略拒绝立即失败。所有尝试总数不超过已校验地址数。
 */
function createProxyAgent({ proxyUrl, proxyVariable, resolveValidated, connectOptions, proxyConnectOptions = {}, t, signal: requestSignal }) {
  let proxy;
  try {
    proxy = new URL(String(proxyUrl).trim());
  } catch {
    proxy = null;
  }
  if (!proxy || !['http:', 'https:'].includes(proxy.protocol) || !proxy.hostname) {
    throw policyError(
      EGRESS_ERROR_CODES.PROXY_UNVERIFIED,
      t('检测到为本次请求配置了代理（{variable}），但无法验证代理会对最终目标执行同等的公网地址约束；已拒绝请求，且不会绕过代理改走直连', {
        variable: proxyVariable,
      }),
    );
  }
  const proxyPort = Number(proxy.port) || DEFAULT_PORTS[proxy.protocol];
  const proxyServername = proxy.hostname.replace(/^\[|\]$/g, '');
  let proxyAuthorization = null;
  if (proxy.username || proxy.password) {
    let username;
    let password;
    try {
      username = decodeURIComponent(proxy.username);
      password = decodeURIComponent(proxy.password);
    } catch (cause) {
      throw policyError(
        EGRESS_ERROR_CODES.PROXY_UNVERIFIED,
        t('检测到为本次请求配置了代理（{variable}），但无法验证代理会对最终目标执行同等的公网地址约束；已拒绝请求，且不会绕过代理改走直连', {
          variable: proxyVariable,
        }),
        cause,
      );
    }
    proxyAuthorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }
  // 代理地址来自用户自己的环境变量，可以是本机/内网代理；只校验目标地址。
  // 代理 TLS 默认使用 Node 的系统信任库；测试可通过 proxyConnectOptions 注入本地 HTTPS 代理 CA。
  const proxyPool = Object.keys(proxyConnectOptions).length > 0
    ? new Pool(proxy.origin, { connect: { ...proxyConnectOptions } })
    : new Pool(proxy.origin);
  const targetConnector = buildConnector({ ...connectOptions });
  // fetch() 的请求 signal 不会自动出现在 Undici Client 的 connect 参数里，必须由调用方显式传入。
  // 离开代理连接池、尚未交给目标 Agent 的隧道 socket 记在这里，取消或销毁时立即释放。
  const pendingSockets = new Set();
  const agent = new Agent({
    connections: 1,
    connect: (options, callback) => {
      let tunnelSocket;
      const signal = requestSignal ?? options.signal;
      (async () => {
        const validated = await resolveValidated(options.hostname);
        const targetPort = Number(options.port) || DEFAULT_PORTS[options.protocol];
        let lastError;
        for (let index = 0; index < validated.length; index += 1) {
          if (signal?.aborted) {
            throw abortErrorFor(signal);
          }
          const authority = pinnedAuthority(validated[index].address, targetPort);
          let result;
          try {
            result = await proxyPool.connect({
              origin: proxy.origin,
              port: proxyPort,
              path: authority,
              signal,
              headers: {
                ...(proxyAuthorization ? { 'proxy-authorization': proxyAuthorization } : {}),
                host: authority,
              },
              servername: isIP(proxyServername) ? undefined : proxyServername,
            });
          } catch (error) {
            if (isAbortError(error, signal)) throw error;
            lastError = proxyConnectError(error, { attempts: index + 1 });
            continue;
          }
          const { socket, statusCode } = result;
          tunnelSocket = socket;
          if (statusCode !== 200) {
            socket.on('error', () => {}).destroy();
            tunnelSocket = undefined;
            const error = proxyConnectError(undefined, { statusCode, attempts: index + 1 });
            if (RETRYABLE_PROXY_STATUS_CODES.has(statusCode)) {
              lastError = error;
              continue;
            }
            throw error;
          }
          if (options.protocol !== 'https:') return socket;
          pendingSockets.add(socket);
          try {
            const tlsSocket = await new Promise((resolve, reject) => {
              let settled = false;
              let tlsSocket;
              const onAbort = () => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener('abort', onAbort);
                const error = abortErrorFor(signal);
                pendingSockets.delete(socket);
                destroyTunnelSocket(socket, tlsSocket);
                reject(error);
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener('abort', onAbort, { once: true });
              try {
                const returned = targetConnector({ ...options, servername: options.servername || undefined, httpSocket: socket }, (error, connectedSocket) => {
                  if (settled) {
                    connectedSocket?.destroy();
                    return;
                  }
                  settled = true;
                  signal?.removeEventListener('abort', onAbort);
                  if (error) reject(error);
                  else resolve(connectedSocket);
                });
                if (settled) returned?.destroy();
                else tlsSocket = returned;
              } catch (error) {
                if (!settled) {
                  settled = true;
                  signal?.removeEventListener('abort', onAbort);
                  reject(error);
                }
              }
            });
            pendingSockets.delete(socket);
            return tlsSocket;
          } catch (error) {
            pendingSockets.delete(socket);
            destroyTunnelSocket(socket);
            tunnelSocket = undefined;
            throw error;
          }
        }
        throw lastError ?? proxyConnectError(new Error('Proxy CONNECT returned no address'));
      })().then((socket) => callback(null, socket), (error) => {
        if (tunnelSocket) destroyTunnelSocket(tunnelSocket);
        if (tunnelSocket) pendingSockets.delete(tunnelSocket);
        callback(error);
      });
    },
  });
  return {
    agent,
    // 先等目标侧响应结束、Agent 释放隧道，再关闭代理连接池。
    async close() {
      await Promise.allSettled([agent.close()]);
      await Promise.allSettled([proxyPool.close()]);
    },
    async destroy(error) {
      for (const socket of pendingSockets) destroyTunnelSocket(socket);
      pendingSockets.clear();
      await Promise.allSettled([agent.destroy(error), proxyPool.destroy(error)]);
    },
  };
}

/**
 * 创建一条受约束的 fetch 实现。每次请求使用独立 Agent；其 connect.lookup 在真正
 * 建立 socket 时解析并校验地址，返回的 IP 直接被 net/tls 使用。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   resolveAddresses?: (hostname: string) => Promise<Array<string|{address: string, family?: number}>>,
 *   validateAddress?: (address: string) => { address?: string, family?: number } | void,
 *   fetchImpl?: Function,
 *   connectOptions?: object,
 *   proxyConnectOptions?: object,
 *   requireHttps?: boolean,
 *   t?: Function,
 * }} [options]
 */
export function createConstrainedFetch({
  env = process.env,
  resolveAddresses = defaultResolveAddresses,
  validateAddress = (address) => assertPublicPeerAddress(address),
  fetchImpl,
  connectOptions = {},
  proxyConnectOptions = {},
  requireHttps = true,
  t = tZh,
} = {}) {
  const resolveValidated = createAddressResolver({ resolveAddresses, validateAddress });
  const lookup = createPinnedLookup(resolveValidated);
  return async function constrainedFetch(input, init = {}) {
    let url;
    try {
      url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : String(input?.url ?? input));
    } catch (error) {
      throw policyError(EGRESS_ERROR_CODES.TARGET_INVALID, `connector egress target is not a valid URL`, error);
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw policyError(EGRESS_ERROR_CODES.TARGET_INVALID, 'connector egress requires http(s) transport');
    }
    if (requireHttps && url.protocol !== 'https:') {
      throw policyError(EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC, 'connector egress requires HTTPS for public targets');
    }
    // 字面量回环/私网/元数据地址立刻拒绝，不给 fetch/连接层任何尝试机会。
    try {
      assertPublicServerUrl(url.href);
    } catch (cause) {
      throw policyError(
        EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC,
        t('连接器请求的目标不是公网地址，已拒绝连接：{host}', { host: url.hostname }),
        cause,
      );
    }
    const requestSignal = init.signal ?? (input && typeof input === 'object' && 'signal' in input ? input.signal : undefined);
    const route = proxyRouteDetails(url, env);
    let agent;
    let closeTransport;
    let destroyTransport;
    if (route.direct) {
      agent = new Agent({
        connect: { ...connectOptions, lookup },
        connections: 1,
      });
      closeTransport = () => agent.close();
      destroyTransport = (error) => agent.destroy(error);
    } else {
      if (!envProxyTrusted(env)) {
        throw policyError(
          EGRESS_ERROR_CODES.PROXY_UNVERIFIED,
          t('检测到为本次请求配置了代理（{variable}），但无法验证代理会对最终目标执行同等的公网地址约束；已拒绝请求，且不会绕过代理改走直连', {
            variable: route.variable,
          }),
        );
      }
      const proxyTransport = createProxyAgent({
        proxyUrl: route.value,
        proxyVariable: route.variable,
        resolveValidated,
        connectOptions,
        proxyConnectOptions,
        t,
        signal: requestSignal,
      });
      agent = proxyTransport.agent;
      closeTransport = () => proxyTransport.close();
      destroyTransport = (error) => proxyTransport.destroy(error);
    }
    // Node 26 内置 fetch 的 dispatcher 接口与项目依赖的 Undici 6 不兼容。
    // 默认使用同一份 Undici 的 fetch 和 Agent，保留显式注入供测试使用。
    const doFetch = fetchImpl ?? undiciFetch;
    let response;
    try {
      response = await doFetch(url.href, { ...init, dispatcher: agent });
    } catch (error) {
      await destroyTransport(error).catch(() => {});
      throw error;
    }
    // Agent 只服务本次请求：fetch 已拿到响应头后让它开始优雅关闭（不再接收新请求，
    // 当前响应体仍可继续读取；socket 回到空闲后释放），避免每请求 Agent 泄漏连接。
    void closeTransport().catch(() => {});
    return response;
  };
}

/** 生产用受限公网 fetch：HTTPS + 公网地址；直连，或显式信任环境代理时经隧道连接已校验地址。 */
let publicFetchCache = null;
let publicFetchHooks = {};

/**
 * 仅供测试：注入地址解析/校验桩，让真实 socket 测试能连接本机 fixture。
 * 传 null / undefined 恢复生产默认（公网地址判定 + 真实 DNS）。
 */
export function setPublicEgressTestHooks(hooks) {
  publicFetchHooks = hooks ?? {};
  publicFetchCache = null;
}

export function publicFetch(input, init) {
  publicFetchCache ??= createConstrainedFetch(publicFetchHooks);
  return publicFetchCache(input, init);
}

/**
 * 连接记录默认的 fetch：只有显式标记为远端来源（URL 安装 / 远端 registry）的记录
 * 才走受约束的公网通道；本机 config.connectors / 手工 / JSON 导入保持用户既有行为。
 */
export function fetchForRecord(record) {
  return record?.sourceTrust === 'remote' ? publicFetch : globalThis.fetch;
}
