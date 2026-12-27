/**
 * 平台工具：打开系统默认浏览器（macOS/Linux/Windows）+ 通用小工具。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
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
  // 小写、去空白、去 IPv6 方括号与 FQDN 尾点；只做字面量归一，不解析域名。
  return String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/** 只接受字面量 RFC1918 IPv4 或 RFC4193 IPv6 ULA（含 IPv4-mapped），不解析域名。 */
export function isPrivateNetworkHost(hostname) {
  const host = normalizedHostname(hostname);
  const mapped = mappedV4ToV4(host);
  if (mapped) return isPrivateNetworkHost(mapped);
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
  const host = normalizedHostname(hostname);
  const mapped = mappedV4ToV4(host);
  if (mapped) return isLoopbackHost(mapped);
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}

/** 把 IPv4-mapped IPv6（::ffff:a.b.c.d / ::ffff:xxxx:xxxx）还原成 IPv4 字面量。 */
function mappedV4ToV4(host) {
  if (!host.startsWith('::ffff:')) return null;
  const tail = host.slice('::ffff:'.length);
  const dotted = tail.split('.');
  if (dotted.length === 4) {
    const octets = dotted.map((part) => (/^[0-9]+$/.test(part) ? Number.parseInt(part, 10) : Number.NaN));
    if (octets.every((o) => Number.isFinite(o) && o >= 0 && o <= 255)) return octets.join('.');
  }
  const hextets = tail.split(':');
  if (hextets.length === 2) {
    const hi = Number.parseInt(hextets[0], 16);
    const lo = Number.parseInt(hextets[1], 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    }
  }
  return null;
}

/** 把 IPv6 字面量展开成 8 个 16 位 hextet；非法返回 null。 */
function expandIpv6(address) {
  let text = String(address ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!text.includes(':')) return null;
  const v4Tail = text.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const octets = v4Tail[2].split('.').map(Number);
    if (!octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) return null;
    text = `${v4Tail[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const compressed = halves.length === 2;
  const missing = 8 - head.length - tail.length;
  if (compressed ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...(compressed ? Array(missing).fill('0') : []), ...tail];
  const hextets = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
  return hextets.every((value) => Number.isFinite(value)) ? hextets : null;
}

/** RFC 6052 NAT64（64:ff9b::/96）内嵌 IPv4；否则 null。 */
function nat64ToV4(hextets) {
  if (!hextets) return null;
  if (hextets[0] !== 0x0064 || hextets[1] !== 0xff9b) return null;
  if (hextets[2] || hextets[3] || hextets[4] || hextets[5]) return null;
  return `${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.${hextets[7] & 0xff}`;
}

/** 6to4（2002::/16）按 RFC 3056 取出内嵌 IPv4；否则 null。 */
function sixToFourToV4(hextets) {
  if (!hextets || hextets[0] !== 0x2002) return null;
  return `${hextets[1] >> 8}.${hextets[1] & 0xff}.${hextets[2] >> 8}.${hextets[2] & 0xff}`;
}

function isSharedV4([a, b]) {
  return a === 100 && b >= 64 && b <= 127;
}

/** 各类非公网 IPv4 段统一判定（私网、回环、链路本地、CGNAT、文档/基准/组播/保留）。 */
function isNonPublicV4(octets) {
  const [a, b, c] = octets;
  return (a === 10)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a === 0
    || a === 127
    || a >= 224
    || (a === 169 && b === 254)
    || isSharedV4(octets)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);
}

/**
 * 统一 IPv4 公网判定。回环（127/8）、0/8、私网、链路本地、CGNAT、文档/基准/组播/保留段
 * 全部视为不可用。所有地址路径都必须走这里，避免分支间标准漂移。
 *
 * @param {string} address 点分 IPv4 字面量
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function classifyPublicV4(address) {
  const octets = String(address).split('.').map(Number);
  if (octets.length !== 4 || !octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
    return { ok: false, reason: 'invalid ipv4' };
  }
  if (octets[0] === 127) return { ok: false, reason: 'loopback' };
  if (octets[0] === 0) return { ok: false, reason: 'unspecified' };
  if (isPrivateNetworkHost(address)) return { ok: false, reason: 'private network' };
  if (isNonPublicV4(octets)) return { ok: false, reason: 'non-public ipv4' };
  return { ok: true };
}

/**
 * 统一 IPv6 公网判定：回环 / 未指定 / ULA / 链路本地 / 组播 / 非全局单播一律拒绝；
 * IPv4-mapped 还原后走 classifyPublicV4；NAT64、6to4 的内嵌 IPv4 同样走 IPv4 判定；
 * 其余只有 2000::/3 全局单播中的普通全局地址放行（文档、Teredo/ORCHID 等前缀拒绝）。
 */
export function classifyPublicV6(address) {
  const host = normalizedHostname(address);
  const mapped = mappedV4ToV4(host);
  if (mapped) {
    const verdict = classifyPublicV4(mapped);
    return verdict.ok ? verdict : { ok: false, reason: `${verdict.reason} ${mapped}` };
  }
  const hextets = expandIpv6(host);
  if (!hextets) return { ok: false, reason: 'invalid ipv6' };
  if (!hextets.some((value) => value !== 0)) return { ok: false, reason: 'ipv6 unspecified' };
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return { ok: false, reason: 'ipv6 loopback' };
  if ((hextets[0] & 0xfe00) === 0xfc00) return { ok: false, reason: 'ipv6 unique-local' };
  if ((hextets[0] & 0xffc0) === 0xfe80) return { ok: false, reason: 'ipv6 link-local' };
  if ((hextets[0] & 0xff00) === 0xff00) return { ok: false, reason: 'ipv6 multicast' };
  const nat64 = nat64ToV4(hextets);
  if (nat64) {
    const verdict = classifyPublicV4(nat64);
    return verdict.ok ? verdict : { ok: false, reason: `${verdict.reason} (nat64) ${nat64}` };
  }
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b) return { ok: false, reason: 'nat64 prefix cannot be resolved' };
  const sixToFour = sixToFourToV4(hextets);
  if (sixToFour) {
    const verdict = classifyPublicV4(sixToFour);
    return verdict.ok ? verdict : { ok: false, reason: `${verdict.reason} (6to4) ${sixToFour}` };
  }
  if ((hextets[0] & 0xe000) !== 0x2000) return { ok: false, reason: 'ipv6 not global unicast' };
  if (hextets[0] === 0x2001 && (hextets[1] < 0x0200 || hextets[1] === 0x0db8)) {
    return { ok: false, reason: 'ipv6 special-purpose prefix' };
  }
  return { ok: true };
}

const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'fd00:ec2::254']);

function isBlockedMetadataHost(bareHost) {
  if (!bareHost) return false;
  return BLOCKED_METADATA_HOSTS.has(bareHost) || BLOCKED_METADATA_HOSTS.has(bareHost.replace(/^\[|\]$/g, ''));
}

function isLoopbackLikeHost(hostname) {
  const host = normalizedHostname(hostname);
  return isLoopbackHost(host) || host.endsWith('.localhost');
}

/** URL 协议白名单：仅 https / 回环 http。用于目录、OAuth 和其他公共边界。 */
export function assertSafeUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url;
  throw new Error(`url protocol not allowed (only https or loopback http): ${rawUrl}`);
}

/** 远端定义安装入口专用：只允许公网 https（字面量判定，不联网）。 */
export function assertPublicInstallUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (url.protocol !== 'https:') throw new Error('remote definition URL must use HTTPS');
  const host = normalizedHostname(url.hostname);
  const fail = (reason) => {
    const error = new Error(`remote definition URL must use a public host (${reason})`);
    error.code = 'EGRESS_TARGET_NOT_PUBLIC';
    return error;
  };
  if (isBlockedMetadataHost(host)) throw fail('metadata endpoint');
  if (isLoopbackLikeHost(host)) throw fail('loopback');
  const mapped = mappedV4ToV4(host);
  if (mapped) {
    const verdict = classifyPublicV4(mapped);
    if (!verdict.ok) throw fail(verdict.reason);
    return url;
  }
  if (host.includes(':')) {
    const verdict = classifyPublicV6(host);
    if (!verdict.ok) throw fail(verdict.reason);
    return url;
  }
  if (isIP(host) === 4 || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const verdict = classifyPublicV4(host);
    if (!verdict.ok) throw fail(verdict.reason);
  }
  return url;
}

/**
 * 远端声明/远端安装卡片的服务器端点专用校验：默认拒绝回环、私网、链路本地、元数据、
 * 保留/文档/组播地址。仅本机所有者来源（config.connectors、本机诊断探针）显式放行回环。
 *
 * @param {string} rawUrl
 * @param {{ allowLoopback?: boolean }} [options]
 */
export function assertPublicServerUrl(rawUrl, { allowLoopback = false } = {}) {
  const url = parseUrl(rawUrl);
  const host = normalizedHostname(url.hostname);
  const fail = (reason) => {
    const error = new Error(`connector server endpoint host is not allowed (${reason}): ${rawUrl}`);
    error.code = 'EGRESS_TARGET_NOT_PUBLIC';
    return error;
  };
  if (isLoopbackLikeHost(host)) {
    if (allowLoopback) return url;
    throw fail('loopback');
  }
  const mapped = mappedV4ToV4(host);
  if (mapped) {
    const verdict = classifyPublicV4(mapped);
    if (!verdict.ok) throw fail(verdict.reason);
    return url;
  }
  if (host.includes(':')) {
    const verdict = classifyPublicV6(host);
    if (!verdict.ok) throw fail(verdict.reason);
    return url;
  }
  if (isBlockedMetadataHost(host)) throw fail('metadata endpoint');
  if (isPrivateNetworkHost(host)) throw fail('private network');
  if (isIP(host) === 4 || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const verdict = classifyPublicV4(host);
    if (!verdict.ok) throw fail(verdict.reason);
  }
  return url;
}

/**
 * 校验一个已解析/已连接的对端地址是否为公网。仅做判定；生产出站路径由
 * public-egress.js 的 pinned lookup 在连接时调用并把返回地址直接交给 socket。
 *
 * @param {string} remoteAddress
 * @param {string} [rawUrl]
 * @returns {{ address: string }}
 */
export function assertPublicPeerAddress(remoteAddress, rawUrl = '') {
  const host = normalizedHostname(remoteAddress);
  const fail = (reason) => {
    const error = new Error(`target address is not public (${reason})${rawUrl ? `: ${rawUrl}` : ''}`);
    error.code = 'EGRESS_ADDRESS_NOT_PUBLIC';
    return error;
  };
  if (!host) throw fail('unknown peer address');
  const mapped = mappedV4ToV4(host);
  if (mapped) {
    const verdict = classifyPublicV4(mapped);
    if (!verdict.ok) throw fail(verdict.reason);
    return { address: mapped };
  }
  if (host.includes(':')) {
    const verdict = classifyPublicV6(host);
    if (!verdict.ok) throw fail(verdict.reason);
    return { address: host };
  }
  const verdict = classifyPublicV4(host);
  if (!verdict.ok) throw fail(verdict.reason);
  return { address: host };
}

/**
 * 解析并校验一个 URL 的全部地址（测试/诊断与独立预检使用）。
 * 生产建连不再采用「先解析后 fetch 再解析」的两段流程，而由公共出站 dispatcher 的
 * lookup 钩子把本次校验通过的地址直接交给 socket。
 */
export async function assertResolvedPublicAddress(rawUrl, { lookup = dnsLookup } = {}) {
  const { hostname } = new URL(rawUrl);
  const bare = String(hostname).replace(/^\[|\]$/g, '');
  if (isIP(bare)) return [assertPublicPeerAddress(bare, rawUrl)];
  let entries;
  try {
    entries = await lookup(bare, { all: true, verbatim: true });
  } catch (error) {
    const failure = new Error(`target address lookup failed (${error?.code ?? 'lookup failed'})${rawUrl ? `: ${rawUrl}` : ''}`, { cause: error });
    failure.code = 'EGRESS_DNS_FAILED';
    throw failure;
  }
  const list = Array.isArray(entries) ? entries : [entries];
  if (!list.length) {
    const failure = new Error(`target address lookup returned no address${rawUrl ? `: ${rawUrl}` : ''}`);
    failure.code = 'EGRESS_DNS_FAILED';
    throw failure;
  }
  return list.map((entry) => assertPublicPeerAddress(typeof entry === 'string' ? entry : entry.address, rawUrl));
}

// 仅用于自建连接的明文 HTTP 确认。共享地址不能证明流量经过 Tailscale。
// https://tailscale.com/docs/reference/reserved-ip-addresses
function canApproveHttp(hostname) {
  const host = normalizedHostname(hostname);
  const address = mappedV4ToV4(host) ?? host;
  if (isBlockedMetadataHost(address) || address === 'fd7a:115c:a1e0::53') return false;
  if (isPrivateNetworkHost(address)) return true;
  if (isIP(address) !== 4) return false;
  const octets = address.split('.').map(Number);
  if (!isSharedV4(octets)) return false;
  // Tailscale 内部保留段（包括 Quad100 和阿里云元数据地址所在的 /24）及 tshello。
  const [, b, c] = octets;
  return !(b === 100 && (c === 0 || c === 100))
    && !(b === 115 && (c === 92 || c === 93))
    && address !== '100.101.102.103';
}

/** 自建连接仅在显式确认后允许符合条件的私有或共享 IP 字面量使用 HTTP。 */
export function assertConnectionUrl(rawUrl, { allowInsecurePrivateNetwork = false } = {}) {
  const url = parseUrl(rawUrl);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) return url;
  if (url.protocol === 'http:' && canApproveHttp(url.hostname)) {
    if (allowInsecurePrivateNetwork === true) return url;
    const error = new Error(`insecure private-network HTTP requires explicit confirmation: ${rawUrl}`);
    error.code = 'INSECURE_PRIVATE_NETWORK_REQUIRES_CONFIRMATION';
    throw error;
  }
  throw new Error(`url protocol not allowed (use https, loopback http, or explicitly approved http on eligible private or shared IP addresses): ${rawUrl}`);
}

/** 新建、导入和恢复连接共用同一校验。仅在确实用到 HTTP 例外时保留确认标记。 */
export function normalizeHttpEndpoint(rawUrl, allowInsecurePrivateNetwork) {
  const url = assertConnectionUrl(rawUrl, { allowInsecurePrivateNetwork });
  return {
    url: url.toString(),
    ...(allowInsecurePrivateNetwork === true && url.protocol === 'http:' && !isLoopbackHost(url.hostname)
      ? { allowInsecurePrivateNetwork: true }
      : {}),
  };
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
