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
 * 及 NO_PROXY 例外）会走代理，则先在本地解析目标域名，全部结果通过公网判定后，
 * 以校验得到的 IP 作为 CONNECT 目标建立隧道（代理只能连接这个固定地址，不能自行解析或替换）。
 * 隧道内仍用原域名做 TLS SNI 与证书校验。SOCKS 等无法固定目标地址的代理仍然拒绝，
 * 不会静默绕过代理改走直连。
 */
import { lookup as dnsCallbackLookup } from 'node:dns';
import { isIP } from 'node:net';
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

/**
 * 为 HTTPS 目标创建经 HTTP(S) 代理的出站 Agent。
 *
 * 目标域名只在本进程解析并校验；CONNECT 的请求目标与 Host 头都只写已校验的 IP，
 * 代理无法通过再次解析域名绕开公网约束。TLS 升级时 servername 仍是原域名，
 * 证书校验与直连路径完全一致。代理 URL 仅支持 http(s)，其余协议（如 SOCKS）拒绝。
 */
function createProxyAgent({ proxyUrl, proxyVariable, resolveValidated, connectOptions, t }) {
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
  const proxyAuthorization = proxy.username || proxy.password
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : null;
  // 代理地址来自用户自己的环境变量，可以是本机/内网代理；只校验目标地址。
  const proxyPool = new Pool(proxy.origin);
  const targetConnector = buildConnector({ ...connectOptions });
  const agent = new Agent({
    connections: 1,
    connect: (options, callback) => {
      let tunnelSocket;
      (async () => {
        const validated = await resolveValidated(options.hostname);
        const targetPort = Number(options.port) || DEFAULT_PORTS[options.protocol];
        const authority = pinnedAuthority(validated[0].address, targetPort);
        const { socket, statusCode } = await proxyPool.connect({
          origin: proxy.origin,
          port: proxyPort,
          path: authority,
          signal: options.signal,
          headers: {
            ...(proxyAuthorization ? { 'proxy-authorization': proxyAuthorization } : {}),
            host: authority,
          },
          servername: isIP(proxyServername) ? undefined : proxyServername,
        });
        tunnelSocket = socket;
        if (statusCode !== 200) {
          socket.on('error', () => {}).destroy();
          const error = new Error(`Proxy CONNECT failed with HTTP ${statusCode}`);
          error.code = 'ERR_PROXY_CONNECT';
          throw error;
        }
        if (options.protocol !== 'https:') return socket;
        return await new Promise((resolve, reject) => {
          targetConnector({ ...options, servername: options.servername || undefined, httpSocket: socket }, (error, tlsSocket) => {
            if (error) reject(error);
            else resolve(tlsSocket);
          });
        });
      })().then((socket) => callback(null, socket), (error) => {
        tunnelSocket?.destroy();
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
      const proxyTransport = createProxyAgent({
        proxyUrl: route.value,
        proxyVariable: route.variable,
        resolveValidated,
        connectOptions,
        t,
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

/** 生产用受限公网 fetch：HTTPS + 公网地址；直连或经代理隧道连接已校验的地址。 */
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
