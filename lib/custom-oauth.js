/** Local custom connections: discovery does not open a browser or register a client. */
import { discoverProtectedResource, discoverServerMetadata } from './oauth.js';
import { validateConnectionRecord } from './mcp-validation.js';
import { assertSafeUrl, assertConnectionUrl } from './util.js';
import { createTranslator, DEFAULT_LOCALE } from './i18n/index.js';

export async function discoverCustomOAuth(record, timeoutMs) {
  // 内网/私网 MCP 服务（如 192.168.x.x）只有在用户显式确认时放行；
  // 公网 HTTP、域名、链路本地和元数据地址仍由 assertConnectionUrl 拒绝。
  const allowPrivate = record.allowInsecurePrivateNetwork === true;
  // 已确认的源 = 连接配置里的 MCP 地址；OAuth 各端点只在同源时享受私网明文例外。
  const guard = {
    allowInsecurePrivateNetwork: allowPrivate,
    confirmedOrigin: allowPrivate ? new URL(record.url).origin : '',
  };
  assertConnectionUrl(record.url, { allowInsecurePrivateNetwork: allowPrivate });
  const resource = await discoverProtectedResource(record.url, timeoutMs, guard);
  const resourceUrl = resource.resource || record.url;
  assertConnectionUrl(resourceUrl, { allowInsecurePrivateNetwork: allowPrivate });
  // Never infer a grant for another service from arbitrary metadata.
  if (new URL(resourceUrl).origin !== new URL(record.url).origin) throw new Error('OAuth resource origin mismatch');
  const issuer = resource.authorizationServers[0];
  const metadata = await discoverServerMetadata(issuer, timeoutMs, guard);
  if (metadata.codeChallengeMethodsSupported.length && !metadata.codeChallengeMethodsSupported.includes('S256')) throw new Error('OAuth PKCE S256 unavailable');
  if (metadata.tokenEndpointAuthMethodsSupported.length && !metadata.tokenEndpointAuthMethodsSupported.includes('none')) throw new Error('OAuth public client registration unavailable');
  return { issuer, resource: resourceUrl, scope: resource.challengeScope ?? resource.scopesSupported.join(' ') };
}

export async function prepareCustomConnections(records, { timeoutMs, t = createTranslator(DEFAULT_LOCALE) } = {}) {
  const prepared = [], results = [];
  for (const input of records) {
    const record = { ...input, pendingAuthorization: false, oauthDiscovery: undefined };
    const result = await validateConnectionRecord(record, { timeoutMs, t });
    // allowInsecurePrivateNetwork 只表示用户明确放行了私网明文，不应因此跳过 OAuth 探测。
    const eligible = ['streamable-http', 'sse'].includes(record.transport) && record.authDetection !== 'none'
      && !record.auth && !Object.keys(record.headers ?? {}).length;
    if (!result.ok && result.httpStatus === 401 && eligible) {
      try {
        const oauthDiscovery = await discoverCustomOAuth(record, timeoutMs);
        prepared.push({ ...record, enabled: false, pendingAuthorization: true, oauthDiscovery });
        results.push({ ...result, ok: true, kind: 'authorization-required', message: t('待身份验证') });
        continue;
      } catch {
        results.push({ ...result, message: t('服务要求认证，但未发现可自动使用的 OAuth 配置；请核对服务商的凭据或客户端准入要求') });
        prepared.push(record);
        continue;
      }
    }
    prepared.push(record);
    results.push(result);
  }
  const failures = results.filter(result => !result.ok);
  return { ok: failures.length === 0, records: prepared, detail: { results },
    message: failures.length ? t('连接验证失败：{summary}{more}。未保存连接，请修正后重试。', { summary: failures.map(result => `${result.serverName}: ${result.message}`).join('; '), more: '' }) : '' };
}

export function customOAuthDescriptor(record) {
  return { id: record.key, name: record.name,
    auth: { mode: 'oauth2-pkce', ...record.oauthDiscovery, clientName: 'DeepSeek Harness - MCP Connector', tokenEndpointAuthMethod: 'none', grantSharing: 'connector' },
    // 私网明文放行随连接记录一路带到授权/刷新阶段，否则 DCR 与 token 交换会被协议守卫拒绝。
    allowInsecurePrivateNetwork: record.allowInsecurePrivateNetwork === true,
    servers: [{ serverKey: record.serverName, serverName: record.serverName, url: record.url, oauthResource: record.oauthDiscovery.resource, transport: record.transport }] };
}
