/**
 * 通用 OAuth 客户端（RFC 8414/9728 + Authorization Code + PKCE S256 + DCR）。
 * 与 qcc-dsh-mcp-oauth 同源，但所有端点/scope/clientName 均来自调用参数，不硬编码任何厂商。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  DEFAULT_SCOPE,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MCP_PROTOCOL_VERSION,
  VERIFIER_CHARSET,
  VERIFIER_MIN_LENGTH,
  VERIFIER_MAX_LENGTH,
} from './constants.js';
import { assertSafeUrl, assertConnectionUrl } from './util.js';
import { publicFetch } from './public-egress.js';

/**
 * OAuth 端点/资源的协议校验：默认仍是 https + 回环 http，与 assertSafeUrl 一致。
 * 仅当调用方显式放行（用户确认的私网明文连接，allowInsecurePrivateNetwork）时，
 * 才允许非回环的内网 http 字面量；公网 HTTP、域名、链路本地与元数据地址一律继续拒绝。
 * 见 README「局域网明文 MCP 服务」一节。
 */
function assertOAuthUrl(rawUrl, { allowInsecurePrivateNetwork = false, confirmedOrigin = '' } = {}) {
  if (allowInsecurePrivateNetwork !== true) return assertSafeUrl(rawUrl);
  // 私网明文例外必须有明确且同源的确认：confirmedOrigin 缺失、无效或与目标
  // 不同源时一律沿用默认校验。只带放行标记的记录（例如被 journal 剔除了
  // confirmedOrigin 的旧数据）不享受例外，避免范围被意外放大。
  let confirmed;
  try { confirmed = confirmedOrigin ? new URL(confirmedOrigin).origin : ''; } catch { confirmed = ''; }
  if (!confirmed) return assertSafeUrl(rawUrl);
  let target;
  try { target = new URL(rawUrl).origin; } catch { throw new Error(`invalid url: ${rawUrl}`); }
  if (target !== confirmed) return assertSafeUrl(rawUrl);
  return assertConnectionUrl(rawUrl, { allowInsecurePrivateNetwork: true });
}

/** 从持久化的授权记录读取已确认的私网明文范围，供刷新与撤销沿用。 */
export function grantGuard(grant) {
  return {
    allowInsecurePrivateNetwork: grant?.allowInsecurePrivateNetwork === true,
    confirmedOrigin: typeof grant?.confirmedOrigin === 'string' ? grant.confirmedOrigin : '',
  };
}

export class OAuthError extends Error {
  constructor(code, description, httpStatus = undefined) {
    super(description ?? code);
    this.name = 'OAuthError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class OAuthNetworkError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'OAuthNetworkError';
  }
}

async function fetchJson(url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, guardOptions = {}) {
  assertOAuthUrl(url, guardOptions);
  const requestFetch = guardOptions.requirePublicEgress === true ? publicFetch : fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const response = await requestFetch(url, { ...options, redirect: 'error', signal: controller.signal });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    if (!response.ok) {
      if (body && typeof body === 'object' && typeof body.error === 'string') {
        throw new OAuthError(body.error, body.error_description, response.status);
      }
      throw new OAuthError('http_error', `HTTP ${response.status}: ${text.slice(0, 300)}`, response.status);
    }
    return body;
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    if (typeof error?.code === 'string' && error.code.startsWith('EGRESS_')) {
      const failure = new OAuthNetworkError(error.message, error);
      failure.code = error.code;
      throw failure;
    }
    throw new OAuthNetworkError(`request failed: ${url}`, error);
  } finally {
    clearTimeout(timer);
  }
}

function formEncode(params) {
  return new URLSearchParams(params).toString();
}

/* ─────────────────────────── WWW-Authenticate 探测 ─────────────────────────── */

function parseWwwAuthenticateParam(header, key) {
  if (!header) return null;
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim().replace(/^[A-Za-z][A-Za-z0-9_-]*\s+/, '');
    let v = part.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"');
    if (k === key) return v;
  }
  return null;
}

/** 对 stream 端点发一次 initialize，尝试从 WWW-Authenticate 读出 resource_metadata 地址。 */
export async function probeResourceMetadataFromChallenge(streamUrl, timeoutMs, options = {}) {
  try {
    assertOAuthUrl(streamUrl, options);
    const requestFetch = options.requirePublicEgress === true ? publicFetch : fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    const response = await requestFetch(streamUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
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
    });
    clearTimeout(timer);
    const auth = response.headers.get('www-authenticate');
    void response.body?.cancel().catch(() => {});
    return { url: parseWwwAuthenticateParam(auth, 'resource_metadata'), scope: parseWwwAuthenticateParam(auth, 'scope') };
  } catch {
    return null;
  }
}

/** 由 stream URL 推导 protected resource metadata 地址（fallback 启发式）。 */
export function resourceMetadataUrlFallback(streamUrl) {
  const u = new URL(streamUrl);
  const marker = '/mcp/';
  const index = u.pathname.indexOf(marker);
  if (index !== -1) {
    return `${u.origin}${u.pathname.slice(0, index + marker.length)}.well-known/oauth-protected-resource/${u.pathname.slice(index + marker.length)}`;
  }
  return `${u.origin}/.well-known/oauth-protected-resource${u.pathname}`;
}

/* ─────────────────────────── 阶段一：Protected Resource Metadata ─────────────────────────── */

export async function discoverProtectedResource(streamUrl, timeoutMs, options = {}) {
  const fromChallenge = await probeResourceMetadataFromChallenge(streamUrl, timeoutMs, options);
  const url = fromChallenge?.url ?? resourceMetadataUrlFallback(streamUrl);
  assertOAuthUrl(url, options);
  const body = await fetchJson(url, { method: 'GET' }, timeoutMs, options);
  if (!Array.isArray(body.authorization_servers) || body.authorization_servers.length === 0) {
    throw new OAuthError('invalid_metadata', 'protected resource metadata missing authorization_servers');
  }
  return {
    challengeScope: fromChallenge?.scope,
    resource: body.resource,
    authorizationServers: body.authorization_servers,
    scopesSupported: body.scopes_supported ?? [],
    bearerMethodsSupported: body.bearer_methods_supported ?? [],
    resourceName: body.resource_name,
  };
}

/* ─────────────────────────── 阶段二：OAuth Server Metadata ─────────────────────────── */

function serverMetadataUrls(issuer, suffix) {
  const url = new URL(issuer);
  if (url.search || url.hash || url.username || url.password) {
    throw new OAuthError('invalid_metadata', 'OAuth issuer must not contain query, fragment or credentials');
  }
  const path = url.pathname.replace(/\/+$/, '');
  // RFC 8414 inserts before the issuer path; retain suffix-form compatibility.
  return [...new Set([
    `${url.origin}/.well-known/${suffix}${path}`,
    `${issuer.replace(/\/+$/, '')}/.well-known/${suffix}`,
  ])];
}

function validateServerMetadata(body, issuer) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.issuer !== issuer) {
    throw new OAuthError('invalid_metadata', 'OAuth metadata issuer must exactly match the requested issuer');
  }
  return body;
}

async function fetchServerMetadata(issuer, suffix, timeoutMs, options = {}) {
  const urls = serverMetadataUrls(issuer, suffix);
  for (let index = 0; index < urls.length; index++) {
    try {
      return validateServerMetadata(await fetchJson(urls[index], { method: 'GET' }, timeoutMs, options), issuer);
    } catch (error) {
      // Do not mask issuer mismatches, access denial, rate limits or outages.
      if (index === urls.length - 1 || ![404, 405].includes(error.httpStatus)) throw error;
    }
  }
}

export async function discoverServerMetadata(issuer, timeoutMs, options = {}) {
  assertOAuthUrl(issuer, options);
  const oauthBody = await fetchServerMetadata(issuer, 'oauth-authorization-server', timeoutMs, options);

  // 一些兼容 OIDC 的服务会把 DCR / token revoke 端点只发布在
  // openid-configuration 中。优先使用 RFC 8414 元数据，仅在扩展端点缺失时合并 OIDC 元数据。
  let oidcBody = {};
  if (!oauthBody.registration_endpoint || !oauthBody.revocation_endpoint) {
    try {
      oidcBody = await fetchServerMetadata(issuer, 'openid-configuration', timeoutMs, options);
    } catch {
      // OIDC 发现是可选兼容路径；OAuth-only 服务不应因此失败。
    }
  }
  const body = { ...oidcBody, ...oauthBody };

  // 当前一键 OAuth 流程依赖动态客户端注册；撤销端点则是 RFC 8414 的可选元数据。
  for (const field of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
    if (typeof body[field] !== 'string' || body[field].length === 0) {
      throw new OAuthError('invalid_metadata', `oauth server metadata missing ${field}`);
    }
    assertOAuthUrl(body[field], options);
  }
  if (typeof body.revocation_endpoint === 'string' && body.revocation_endpoint.length > 0) {
    assertOAuthUrl(body.revocation_endpoint, options);
  }
  return {
    issuer: body.issuer ?? issuer,
    authorizationEndpoint: body.authorization_endpoint,
    tokenEndpoint: body.token_endpoint,
    registrationEndpoint: body.registration_endpoint,
    revocationEndpoint: body.revocation_endpoint || undefined,
    responseTypesSupported: body.response_types_supported ?? [],
    grantTypesSupported: body.grant_types_supported ?? [],
    codeChallengeMethodsSupported: body.code_challenge_methods_supported ?? [],
    tokenEndpointAuthMethodsSupported: body.token_endpoint_auth_methods_supported ?? [],
    scopesSupported: body.scopes_supported ?? [],
  };
}

/* ─────────────────────────── 阶段三：动态注册客户端 ─────────────────────────── */

export async function registerClient(registrationEndpoint, {
  clientName,
  redirectUris,
  scope = DEFAULT_SCOPE,
  tokenEndpointAuthMethod = 'none',
  timeoutMs,
  allowInsecurePrivateNetwork = false,
  confirmedOrigin = '',
  requirePublicEgress = false,
}) {
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    throw new OAuthError('invalid_client_metadata', 'redirect_uris is required');
  }
  const body = await fetchJson(
    registrationEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: tokenEndpointAuthMethod,
        scope,
      }),
    },
    timeoutMs,
    { allowInsecurePrivateNetwork, confirmedOrigin, requirePublicEgress },
  );
  if (typeof body.client_id !== 'string' || body.client_id.length === 0) {
    throw new OAuthError('invalid_client_metadata', 'registration response missing client_id');
  }
  const resolvedAuthMethod = body.token_endpoint_auth_method ?? tokenEndpointAuthMethod;
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(resolvedAuthMethod)) {
    throw new OAuthError('invalid_client_metadata', `unsupported token_endpoint_auth_method: ${resolvedAuthMethod}`);
  }
  const clientSecret = typeof body.client_secret === 'string' && body.client_secret.length > 0
    ? body.client_secret
    : undefined;
  if (resolvedAuthMethod !== 'none' && !clientSecret) {
    throw new OAuthError('invalid_client_metadata', `registration response missing client_secret for ${resolvedAuthMethod}`);
  }
  const expiresAt = Number(body.client_secret_expires_at);
  return {
    clientId: body.client_id,
    clientSecret,
    clientSecretExpiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
    tokenEndpointAuthMethod: resolvedAuthMethod,
    clientIdIssuedAt: body.client_id_issued_at,
    clientName: body.client_name,
  };
}

/* ─────────────────────────── PKCE ─────────────────────────── */

export function generateVerifier() {
  const bytes = randomBytes(48);
  let verifier = '';
  for (const byte of bytes) {
    verifier += VERIFIER_CHARSET[byte % VERIFIER_CHARSET.length];
  }
  if (verifier.length < VERIFIER_MIN_LENGTH || verifier.length > VERIFIER_MAX_LENGTH) {
    throw new OAuthError('pkce_generation', `unexpected verifier length ${verifier.length}`);
  }
  return verifier;
}

export function generateCodeChallenge(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function pkcePair() {
  const verifier = generateVerifier();
  return { verifier, challenge: generateCodeChallenge(verifier), method: 'S256' };
}

/* ─────────────────────────── 阶段四：发起授权 ─────────────────────────── */

export function buildAuthorizeUrl(metadata, { clientId, redirectUri, state, challenge, challengeMethod = 'S256', resource, scope = DEFAULT_SCOPE }) {
  const url = new URL(metadata.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', challengeMethod);
  if (resource) url.searchParams.set('resource', resource);
  return url.toString();
}

/* ─────────────────────────── 阶段五：换 token / 刷新 / 撤销 ─────────────────────────── */

function formComponent(value) {
  return new URLSearchParams({ value: String(value) }).toString().slice('value='.length);
}

function clientAuthentication({ clientId, clientSecret, tokenEndpointAuthMethod = 'none' }) {
  if (!clientId) throw new OAuthError('invalid_client', 'client_id is required');
  if (tokenEndpointAuthMethod === 'none') {
    return { params: { client_id: clientId }, headers: {} };
  }
  if (!clientSecret) {
    throw new OAuthError('invalid_client', `client_secret is required for ${tokenEndpointAuthMethod}`);
  }
  if (tokenEndpointAuthMethod === 'client_secret_post') {
    return { params: { client_id: clientId, client_secret: clientSecret }, headers: {} };
  }
  if (tokenEndpointAuthMethod === 'client_secret_basic') {
    const encoded = Buffer.from(`${formComponent(clientId)}:${formComponent(clientSecret)}`).toString('base64');
    return { params: {}, headers: { Authorization: `Basic ${encoded}` } };
  }
  throw new OAuthError('invalid_client', `unsupported token endpoint auth method: ${tokenEndpointAuthMethod}`);
}

export async function exchangeCode(tokenEndpoint, {
  clientId,
  clientSecret,
  tokenEndpointAuthMethod = 'none',
  code,
  redirectUri,
  codeVerifier,
  resource,
  scope,
  timeoutMs,
  allowInsecurePrivateNetwork = false,
  confirmedOrigin = '',
  requirePublicEgress = false,
}) {
  const clientAuth = clientAuthentication({ clientId, clientSecret, tokenEndpointAuthMethod });
  const params = {
    grant_type: 'authorization_code',
    ...clientAuth.params,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  };
  if (resource) params.resource = resource;
  if (scope) params.scope = scope;
  const body = await fetchJson(
    tokenEndpoint,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...clientAuth.headers }, body: formEncode(params) },
    timeoutMs,
    { allowInsecurePrivateNetwork, confirmedOrigin, requirePublicEgress },
  );
  return parseTokenResponse(body, scope);
}

export async function refreshAccessToken(tokenEndpoint, {
  clientId,
  clientSecret,
  tokenEndpointAuthMethod = 'none',
  refreshToken,
  resource,
  scope,
  timeoutMs,
  allowInsecurePrivateNetwork = false,
  confirmedOrigin = '',
  requirePublicEgress = false,
}) {
  const clientAuth = clientAuthentication({ clientId, clientSecret, tokenEndpointAuthMethod });
  const params = {
    grant_type: 'refresh_token',
    ...clientAuth.params,
    refresh_token: refreshToken,
  };
  if (resource) params.resource = resource;
  if (scope) params.scope = scope;
  const body = await fetchJson(
    tokenEndpoint,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...clientAuth.headers }, body: formEncode(params) },
    timeoutMs,
    { allowInsecurePrivateNetwork, confirmedOrigin, requirePublicEgress },
  );
  return parseTokenResponse(body, scope);
}

export async function revokeRefreshToken(revocationEndpoint, {
  clientId,
  clientSecret,
  tokenEndpointAuthMethod = 'none',
  refreshToken,
  timeoutMs,
  allowInsecurePrivateNetwork = false,
  confirmedOrigin = '',
  requirePublicEgress = false,
}) {
  const clientAuth = clientAuthentication({ clientId, clientSecret, tokenEndpointAuthMethod });
  assertOAuthUrl(revocationEndpoint, { allowInsecurePrivateNetwork, confirmedOrigin });
  const requestFetch = requirePublicEgress === true ? publicFetch : fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const response = await requestFetch(revocationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...clientAuth.headers },
      body: formEncode({ ...clientAuth.params, token: refreshToken, token_type_hint: 'refresh_token' }),
      signal: controller.signal,
      // 请求体含 refresh_token + client_secret，绝不跟随重定向（同文件 token/授权端点均如此）。
      redirect: 'error',
    });
    // RFC 7009 §2.2 also specifies 200 for an already invalid token.
    if (response.status === 200) return true;
    throw new OAuthError('revoke_failed', `revoke returned HTTP ${response.status}`, response.status);
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    if (typeof error?.code === 'string' && error.code.startsWith('EGRESS_')) {
      const failure = new OAuthNetworkError(error.message, error);
      failure.code = error.code;
      throw failure;
    }
    throw new OAuthNetworkError('revoke request failed', error);
  } finally {
    clearTimeout(timer);
  }
}

/* ─────────────────────────── 公共 ─────────────────────────── */

function base64UrlDecode(input) {
  let s = input.replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - (s.length % 4)) % 4);
  return Buffer.from(s, 'base64').toString('utf8');
}

/** 从 JWT access_token 提取 resource claim（RFC 9068）；非 JWT/无 claim 返回 null。 */
export function extractTokenResources(accessToken) {
  try {
    const segments = accessToken.split('.');
    if (segments.length !== 3) return null;
    const payload = JSON.parse(base64UrlDecode(segments[1]));
    if (Array.isArray(payload.resource)) return payload.resource.map(String);
    return null;
  } catch {
    return null;
  }
}

function parseTokenResponse(body, fallbackScope) {
  if (typeof body.access_token !== 'string' || body.access_token.length === 0) {
    throw new OAuthError('invalid_token_response', 'token response missing access_token');
  }
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : Number(body.expires_in);
  return {
    accessToken: body.access_token,
    tokenType: body.token_type ?? 'Bearer',
    expiresIn: Number.isFinite(expiresIn) ? expiresIn : 3600,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
    scope: body.scope ?? fallbackScope ?? DEFAULT_SCOPE,
  };
}

export function generateState() {
  return randomBytes(16).toString('base64url');
}
