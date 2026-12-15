import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCustomConnections } from '../lib/custom-oauth.js';
import { buildManualRecord } from '../lib/connectors/manual-connector.js';
import { normalizeJsonImport } from '../lib/connectors/json-connector.js';
import { grantGuard, refreshAccessToken, revokeRefreshToken } from '../lib/oauth.js';

for (const name of ['qcc-company', 'tradesparq-trade-data']) {
  test(`${name}: standard URL-only import detects authorization without provider metadata`, async (t) => {
    const url = `https://mcp.example.com/${name}`;
    let registrations = 0;
    t.mock.method(globalThis, 'fetch', async (target, options) => {
      if (target === url) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/metadata", scope="read"' } });
      if (target.endsWith('/metadata')) return Response.json({ resource: url, authorization_servers: ['https://auth.example.com'], scopes_supported: ['read', 'write'] });
      if (target.includes('well-known')) return Response.json({ issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: 'https://auth.example.com/token', registration_endpoint: 'https://auth.example.com/register', revocation_endpoint: 'https://auth.example.com/revoke' });
      registrations++;
      throw new Error('unexpected request');
    });
    const { records } = normalizeJsonImport({ mcpServers: { [name]: { type: 'streamable-http', url } } });
    const result = await prepareCustomConnections(records);
    assert.equal(result.ok, true);
    assert.equal(result.records[0].oauthDiscovery.scope, 'read');
    assert.equal(result.records[0].enabled, false);
    assert.equal(result.records[0].pendingAuthorization, true);
    assert.equal(registrations, 0);
  });
}

test('API keys, explicit none and arbitrary headers do not initiate OAuth discovery', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return new Response(null, {status: 401}); });
  for (const options of [{authMode:'none'}, {authMode:'bearer', bearerToken:'synthetic'}, {headersJson:{'X-Tenant':'test'}}]) {
    const record = buildManualRecord({name:'test',url:'https://mcp.example.com/mcp',...options});
    const before = requests;
    assert.equal((await prepareCustomConnections([record])).ok, false);
    assert.equal(requests - before, 1);
  }
});


test('403 is not an OAuth challenge; stdio remains supported with default auto', async (t) => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => { count++; return new Response(null, { status: 403 }); });
  const result = await prepareCustomConnections([buildManualRecord({name:'denied',url:'https://mcp.example.com/mcp'})]);
  assert.equal(result.ok, false);
  assert.equal(count, 1);
  assert.equal(result.records[0].pendingAuthorization, false);
  assert.equal(buildManualRecord({name:'local',transport:'stdio',command:'node',authMode:'auto'}).transport, 'stdio');
});

test('discovered cross-origin resource cannot create an OAuth draft', async (t) => {
  t.mock.method(globalThis, 'fetch', async (target) => target.endsWith('/metadata')
    ? Response.json({resource:'https://other.example.com/mcp',authorization_servers:['https://auth.example.com']})
    : new Response(null,{status:401,headers:{'www-authenticate':'Bearer resource_metadata="https://mcp.example.com/metadata"'}}));
  const result = await prepareCustomConnections([buildManualRecord({name:'mismatch',url:'https://mcp.example.com/mcp'})]);
  assert.equal(result.ok, false);
  assert.equal(result.records[0].pendingAuthorization, false);
});

/* 私网明文 MCP 服务：仅在连接记录显式 allowInsecurePrivateNetwork=true 时放行 OAuth 发现。 */

function privateRecord(url, { allow = true, name = 'lan' } = {}) {
  return {
    key: 'json-' + name,
    connectorId: '__json__',
    name,
    transport: 'streamable-http',
    url,
    serverName: name,
    headers: {},
    auth: undefined,
    authDetection: 'auto',
    allowInsecurePrivateNetwork: allow,
    enabled: true,
  };
}

function mockPrivateLan(t, url, origin) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target) => {
    requests.push(String(target));
    if (target === url) {
      return new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } });
    }
    if (target.endsWith('/.well-known/oauth-protected-resource')) {
      return Response.json({ resource: url, authorization_servers: [origin] });
    }
    if (target.includes('well-known')) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
      });
    }
    throw new Error(`unexpected request: ${target}`);
  });
  return requests;
}

test('lan plain-http MCP: explicit allowInsecurePrivateNetwork enables OAuth discovery', async (t) => {
  const url = 'http://192.168.1.10/mcp';
  mockPrivateLan(t, url, 'http://192.168.1.10');
  const result = await prepareCustomConnections([privateRecord(url, { allow: true })]);
  assert.equal(result.ok, true);
  assert.equal(result.records[0].pendingAuthorization, true);
  assert.equal(result.records[0].oauthDiscovery.issuer, 'http://192.168.1.10');
  assert.equal(result.records[0].oauthDiscovery.resource, url);
});

test('lan plain-http MCP: without the explicit flag OAuth discovery still fails closed', async (t) => {
  const url = 'http://192.168.1.10/mcp';
  mockPrivateLan(t, url, 'http://192.168.1.10');
  const result = await prepareCustomConnections([privateRecord(url, { allow: false })]);
  assert.equal(result.ok, false);
  assert.equal(result.records[0].pendingAuthorization, false);
});

test('public plain-http hosts stay rejected even with allowInsecurePrivateNetwork', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  for (const url of ['http://example.com/mcp', 'http://8.8.8.8/mcp']) {
    const result = await prepareCustomConnections([privateRecord(url, { allow: true })]);
    assert.equal(result.ok, false, url);
    assert.equal(result.records[0].pendingAuthorization, false, url);
  }
});

test('link-local and cloud metadata addresses stay rejected even with allowInsecurePrivateNetwork', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return new Response(null, { status: 401 }); });
  for (const url of ['http://169.254.169.254/mcp', 'http://0.0.0.0/mcp']) {
    const result = await prepareCustomConnections([privateRecord(url, { allow: true })]);
    assert.equal(result.ok, false, url);
    assert.equal(result.records[0].pendingAuthorization, false, url);
  }
  // 两个地址都在放行前的守卫阶段被拒，不应发出任何网络请求。
  assert.equal(requests, 2);
});

test('loopback plain http still works without the flag', async (t) => {
  const url = 'http://127.0.0.1:8765/mcp';
  mockPrivateLan(t, url, 'http://127.0.0.1:8765');
  const result = await prepareCustomConnections([privateRecord(url, { allow: false })]);
  assert.equal(result.ok, true);
  assert.equal(result.records[0].pendingAuthorization, true);
});

/* 回归：服务端声明的其他私网 HTTP 源不搭用户确认的便车（P1-1）。 */

test('metadata declared on another private http origin is never fetched', async (t) => {
  const url = 'http://192.168.1.10/mcp';
  const otherOrigin = 'http://10.0.0.9';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target) => {
    requests.push(String(target));
    if (target === url) {
      return new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${otherOrigin}/.well-known/oauth-protected-resource"` } });
    }
    throw new Error(`unexpected request: ${target}`);
  });
  const result = await prepareCustomConnections([privateRecord(url, { allow: true })]);
  assert.equal(result.ok, false);
  assert.equal(result.records[0].pendingAuthorization, false);
  // 未确认的私网源 10.0.0.9 不得收到任何请求；所有请求（含同源 fallback）都留在已确认源上。
  const otherHits = requests.filter((r) => r.startsWith(otherOrigin));
  assert.equal(otherHits.length, 0);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((r) => r.startsWith('http://192.168.1.10')));
});

/* 回归：已确认范围随授权记录保留，刷新与撤销沿用（P1-2）。 */

const TOKEN_BODY = {
  access_token: 'refreshed-token',
  token_type: 'Bearer',
  expires_in: 43200,
  refresh_token: 'rotated-refresh',
  refresh_token_expires_in: 2592000,
};

test('grantGuard maps persisted fields and defaults to closed', async (t) => {
  assert.deepEqual(grantGuard({ allowInsecurePrivateNetwork: true, confirmedOrigin: 'http://192.168.1.10' }),
    { allowInsecurePrivateNetwork: true, confirmedOrigin: 'http://192.168.1.10' });
  assert.deepEqual(grantGuard({}), { allowInsecurePrivateNetwork: false, confirmedOrigin: '' });
  assert.deepEqual(grantGuard(undefined), { allowInsecurePrivateNetwork: false, confirmedOrigin: '' });
  assert.deepEqual(grantGuard({ allowInsecurePrivateNetwork: 'yes', confirmedOrigin: 42 }),
    { allowInsecurePrivateNetwork: false, confirmedOrigin: '' });
});

test('expired token refresh after restart reuses the confirmed private-network scope', async (t) => {
  const origin = 'http://192.168.1.10';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target) => {
    requests.push(String(target));
    if (String(target) === `${origin}/oauth/token`) return Response.json(TOKEN_BODY);
    if (String(target).includes('well-known')) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
      });
    }
    throw new Error(`unexpected request: ${target}`);
  });
  const guard = grantGuard({ allowInsecurePrivateNetwork: true, confirmedOrigin: origin });
  const metadata = await import('../lib/oauth.js').then((m) => m.discoverServerMetadata(origin, 8000, guard));
  assert.equal(metadata.tokenEndpoint, `${origin}/oauth/token`);
  const token = await refreshAccessToken(metadata.tokenEndpoint, {
    clientId: 'mcp-test',
    tokenEndpointAuthMethod: 'none',
    refreshToken: 'old-refresh',
    scope: 'mcp:tools',
    timeoutMs: 8000,
    allowInsecurePrivateNetwork: guard.allowInsecurePrivateNetwork,
    confirmedOrigin: guard.confirmedOrigin,
  });
  assert.equal(token.accessToken, 'refreshed-token');
  assert.equal(token.refreshToken, 'rotated-refresh');
  assert.ok(requests.some((r) => r === `${origin}/oauth/token`));
});

test('refresh without the persisted scope still fails closed before any request', async (t) => {
  const origin = 'http://192.168.1.10';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (target) => { requests++; return Response.json(TOKEN_BODY); });
  await assert.rejects(
    () => refreshAccessToken(`${origin}/oauth/token`, {
      clientId: 'mcp-test',
      tokenEndpointAuthMethod: 'none',
      refreshToken: 'old-refresh',
      timeoutMs: 8000,
    }),
    /protocol not allowed/,
  );
  assert.equal(requests, 0);
});

test('disconnect revoke reuses the confirmed scope and reaches the server', async (t) => {
  const origin = 'http://192.168.1.10';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target) => {
    requests.push(String(target));
    if (String(target).includes('well-known')) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
      });
    }
    if (String(target) === `${origin}/oauth/revoke`) return new Response(null, { status: 200 });
    throw new Error(`unexpected request: ${target}`);
  });
  const guard = grantGuard({ allowInsecurePrivateNetwork: true, confirmedOrigin: origin });
  const metadata = await import('../lib/oauth.js').then((m) => m.discoverServerMetadata(origin, 8000, guard));
  assert.equal(metadata.revocationEndpoint, `${origin}/oauth/revoke`);
  const ok = await revokeRefreshToken(metadata.revocationEndpoint, {
    clientId: 'mcp-test',
    tokenEndpointAuthMethod: 'none',
    refreshToken: 'refresh-to-revoke',
    timeoutMs: 8000,
    allowInsecurePrivateNetwork: guard.allowInsecurePrivateNetwork,
    confirmedOrigin: guard.confirmedOrigin,
  });
  assert.equal(ok, true);
  assert.ok(requests.some((r) => r === `${origin}/oauth/revoke`));
});

test('revoke without the persisted scope still fails closed before any request', async (t) => {
  const origin = 'http://192.168.1.10';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return new Response(null, { status: 200 }); });
  await assert.rejects(
    () => revokeRefreshToken(`${origin}/oauth/revoke`, {
      clientId: 'mcp-test',
      tokenEndpointAuthMethod: 'none',
      refreshToken: 'refresh-to-revoke',
      timeoutMs: 8000,
    }),
    /protocol not allowed/,
  );
  assert.equal(requests, 0);
});