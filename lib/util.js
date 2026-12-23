/**
 * 平台工具：打开系统默认浏览器（macOS/Linux/Windows）+ 通用小工具。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

/** 缺省译文：中文（未传入 t 的调用点保持原样）。 */
const tZh = createTranslator(DEFAULT_LOCALE);

/**
 * 按平台构建打开命令（纯函数，便于单测）。
 */
export function buildOpenCommand(url, platform = process.platform) {
  if (platform === 'darwin') {
    return { command: 'open', args: [url], options: { detached: true, stdio: 'ignore' } };
  }
  if (platform === 'win32') {
    // Windows 关键修复：cmd.exe 会把未加引号的 `&` 当作命令分隔符，导致授权 URL
    // 查询参数丢失。必须用双引号包裹 URL、`start` 空标题占位、verbatimArguments 原样传参。
    return {
      command: 'cmd',
      args: ['/c', 'start', '""', `"${url}"`],
      options: { detached: true, stdio: 'ignore', windowsVerbatimArguments: true },
    };
  }
  return { command: 'xdg-open', args: [url], options: { detached: true, stdio: 'ignore' } };
}

export function openBrowser(url, logger) {
  const { command, args, options } = buildOpenCommand(url);
  const child = spawn(command, args, options);
  child.on('error', (error) => {
    logger?.warn(`mcp-connector: failed to open browser via '${command}': ${error.message}`);
  });
  child.unref();
}

/** 稳定短哈希（用于 grant key 等） */
export function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// Both DSH transports use this exact namespace. Truncation would silently
// merge distinct connection keys and could attach an unrelated policy.
export const HOST_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export function serverNameMessage(t = tZh) {
  return t('serverName 必须为 1 至 32 个英文字母、数字、下划线或连字符。请使用较短的 serverName，显示名可以保留。');
}

export class ServerNameError extends Error {}

export function assertHostServerName(value, { t = tZh } = {}) {
  if (typeof value !== 'string' || !HOST_SERVER_NAME_PATTERN.test(value)) throw new ServerNameError(serverNameMessage(t));
  return value;
}

/** Normalize only user input. Stored identities must never be renamed. */
export function slugServerName(input, { t = tZh } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new ServerNameError(serverNameMessage(t));
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '');
  // 中文等非 ASCII 名称归一后可能为空：回退到稳定 ASCII 名，保证可连接
  return assertHostServerName(slug || `srv-${shortHash(input)}`, { t });
}

/**
 * 归一化用户可编辑的连接显示名；不用于 serverName / 工具前缀。
 *
 * @param {unknown} input 用户输入
 * @param {{t?: (msgid: string) => string}} [options] `t` 缺省为中文译文
 * @returns {string} 归一化后的名称
 */
export function normalizeConnectionDisplayName(input, { t = createTranslator(DEFAULT_LOCALE) } = {}) {
  const name = String(input ?? '').trim();
  if (!name) throw new Error(t('连接显示名不能为空'));
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error(t('连接显示名不能包含控制字符'));
  if ([...name].length > 80) throw new Error(t('连接显示名不能超过 80 个字符'));
  return name;
}

function parseUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`invalid url: ${rawUrl}`);
  }
  return url;
}

function normalizedHostname(hostname) {
  return String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

/** 只接受字面量 RFC1918 IPv4 或 RFC4193 IPv6 ULA，不解析域名，避免 DNS rebinding。 */
export function isPrivateNetworkHost(hostname) {
  const host = normalizedHostname(hostname);
  const version = isIP(host);
  if (version === 4) {
    const octets = host.split('.').map(Number);
    return octets[0] === 10
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168);
  }
  if (version === 6) {
    const firstHextet = Number.parseInt(host.split(':', 1)[0], 16);
    return Number.isFinite(firstHextet) && (firstHextet & 0xfe00) === 0xfc00;
  }
  return false;
}

function isLoopbackHost(hostname) {
  return ['127.0.0.1', 'localhost', '::1'].includes(normalizedHostname(hostname));
}

/** URL 协议白名单：仅 https / 回环 http。用于目录、OAuth 和其他公共边界。 */
export function assertSafeUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url;
  throw new Error(`url protocol not allowed (only https or loopback http): ${rawUrl}`);
}

function isNonPublicIpv4(host) {
  const [first, second, third, fourth] = host.split('.').map(Number);
  return isPrivateNetworkHost(host)
    || first === 0
    || first === 127
    || (first === 169 && second === 254)
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 192 && second === 0 && third === 0 && fourth !== 9 && fourth !== 10)
    || (first === 192 && second === 0 && third === 2)
    || (first === 192 && second === 88 && third === 99)
    || (first === 198 && (second === 18 || second === 19))
    || (first === 198 && second === 51 && third === 100)
    || (first === 203 && second === 0 && third === 113)
    || first >= 224;
}

function isNonPublicInstallHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') return true;

  // URL serializes IPv4-mapped IPv6 as a pair of hextets.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return isNonPublicIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }

  const version = isIP(host);
  if (version === 4) return isNonPublicIpv4(host);
  if (version === 6) {
    const [first, second] = host.split(':', 2).map((part) => Number.parseInt(part || '0', 16));
    // Allow ordinary global unicast literals. Exclude special-purpose,
    // documentation, and transition prefixes from this download policy.
    return first < 0x2000 || first >= 0x4000
      || (first === 0x2001 && (second < 0x0200 || second === 0x0db8))
      || first === 0x2002
      || (first === 0x3fff && second < 0x1000);
  }
  return false;
}

/** Validate a remote definition download URL using only its literal URL components. */
export function assertPublicInstallUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url.protocol !== 'https:') throw new Error('remote definition URL must use HTTPS');
  const host = normalizedHostname(url.hostname).replace(/\.$/, '');
  if (isNonPublicInstallHost(host)) throw new Error('remote definition URL must use a public host');
  return url;
}

/**
 * 用户自建 MCP 连接的窄范围例外：默认仍拒绝局域网 HTTP，只在用户显式确认且
 * host 为私有 IP 字面量时放行。公网 HTTP、域名、链路本地和元数据地址仍拒绝。
 */
export function assertConnectionUrl(rawUrl, { allowInsecurePrivateNetwork = false } = {}) {
  const url = parseUrl(rawUrl);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) return url;
  if (url.protocol === 'http:' && isPrivateNetworkHost(url.hostname)) {
    if (allowInsecurePrivateNetwork === true) return url;
    const error = new Error(`insecure private-network HTTP requires explicit confirmation: ${rawUrl}`);
    error.code = 'INSECURE_PRIVATE_NETWORK_REQUIRES_CONFIRMATION';
    throw error;
  }
  throw new Error(`url protocol not allowed (only https, loopback http, or explicitly approved private-network http): ${rawUrl}`);
}

/**
 * 同源重定向守卫：为带凭据的请求提供统一的 `redirect` 策略与跳转校验。
 *
 * 背景：Node 的 fetch（undici）在**跨源**重定向时只剥离 `authorization` 与 `cookie`，
 * 其余自定义鉴权头（如 `x-api-key`、目录卡片声明的头）与 `Mcp-Session-Id` 会被继续发送到
 * 跳转目标，构成凭据外泄通道。因此凡是携带鉴权头的请求都必须显式处理跳转。
 *
 * 携带凭据的请求用 `'manual'`。调用方用 `resolveCredentialedRedirect` 逐跳校验，
 * 拒绝跨源跳转，同源最多跟进 `maxHops` 次。
 */
/** 判断两个 URL 是否严格同源（协议 + 主机名 + 端口，忽略路径与查询）。 */
export function isSameOrigin(a, b) {
  const left = parseUrl(a);
  const right = parseUrl(b);
  return left.origin === right.origin;
}

/**
 * 校验一次带凭据的重定向是否可以安全跟进。
 *
 * @param {Response} response 上一次请求的响应
 * @param {string} currentUrl 该请求使用的 URL
 * @param {{ maxHops?: number, hops?: number, allowInsecurePrivateNetwork?: boolean, t?: (msgid: string, params?: object) => string }} [options]
 * @returns {{ follow: false } | { follow: true, url: string }} 允许跟进时返回绝对目标 URL
 */
export function resolveCredentialedRedirect(response, currentUrl, { maxHops = 1, hops = 0, allowInsecurePrivateNetwork = false, t: translate } = {}) {
  const t = typeof translate === 'function' ? translate : tZh;
  const status = Number(response?.status ?? 0);
  if (![301, 302, 303, 307, 308].includes(status)) return { follow: false };
  const location = response?.headers?.get?.('location');
  if (!location) throw new Error(t('重定向响应缺少 Location'));
  if (hops >= maxHops) throw new Error(t('重定向次数超出上限'));
  let target;
  try {
    target = new URL(location, currentUrl).toString();
  } catch {
    throw new Error(t('重定向目标不是合法 URL'));
  }
  // 跨源跳转会把仍挂在请求上的自定义鉴权头带到第三方：拒绝而不是降级。
  if (!isSameOrigin(currentUrl, target)) throw new Error(t('拒绝跨源重定向'));
  // 目标必须仍是 https / 回环 http；用户显式批准过的私网 HTTP 连接允许同源跳转继续走 http。
  assertConnectionUrl(target, { allowInsecurePrivateNetwork });
  return { follow: true, url: target };
}

/** header 名白名单 */
export function assertSafeHeaderName(name) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(name))) {
    throw new Error(`invalid header name: ${name}`);
  }
  return String(name);
}
