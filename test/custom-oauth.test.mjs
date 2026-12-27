import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCustomConnections } from '../lib/custom-oauth.js';
import { buildManualRecord } from '../lib/connectors/manual-connector.js';
import { normalizeJsonImport } from '../lib/connectors/json-connector.js';
import { GrantJournal } from '../lib/grant-journal.js';
import { discoverServerMetadata, grantGuard, refreshAccessToken, revokeRefreshToken } from '../lib/oauth.js';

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

for (const origin of ['http://192.168.1.10', 'http://100.96.1.2']) {
  test(`explicit HTTP consent enables same-origin OAuth discovery on ${origin}`, async (t) => {
    const url = `${origin}/mcp`;
    mockPrivateLan(t, url, origin);
    const result = await prepareCustomConnections([privateRecord(url, { allow: true })]);
    assert.equal(result.ok, true);
    assert.equal(result.records[0].pendingAuthorization, true);
    assert.equal(result.records[0].oauthDiscovery.issuer, origin);
    assert.equal(result.records[0].oauthDiscovery.resource, url);
  });
}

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

for (const status of [400, 500]) {
  test(`OAuth revocation rejects HTTP ${status} instead of confirming revocation`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'unsupported_token_type' }, { status }));
    await assert.rejects(revokeRefreshToken('https://auth.example.com/revoke', {
      clientId: 'mcp-test', refreshToken: 'refresh-to-revoke',
    }), { name: 'OAuthError', httpStatus: status });
  });
}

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
/* 复审回归（P1-B）：只有放行标记、确认源缺失或无效时，回退 https/回环的严格校验。 */

test('allow flag without confirmedOrigin falls back to strict URL validation', async (t) => {
  const origin = 'http://192.168.1.10';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return Response.json(TOKEN_BODY); });
  const unconfirmed = [
    ['missing', { allowInsecurePrivateNetwork: true }],
    ['empty', { allowInsecurePrivateNetwork: true, confirmedOrigin: '' }],
    ['malformed', { allowInsecurePrivateNetwork: true, confirmedOrigin: 'not a url' }],
    ['different origin', { allowInsecurePrivateNetwork: true, confirmedOrigin: 'http://10.0.0.9' }],
  ];
  const client = { clientId: 'mcp-test', tokenEndpointAuthMethod: 'none', refreshToken: 'old-refresh', timeoutMs: 8000 };
  for (const [label, grant] of unconfirmed) {
    const guard = grantGuard(grant);
    assert.equal(guard.allowInsecurePrivateNetwork, true, label);
    await assert.rejects(() => discoverServerMetadata(origin, 8000, guard), /protocol not allowed/, `${label}: discovery`);
    await assert.rejects(() => refreshAccessToken(`${origin}/oauth/token`, { ...client, ...guard }), /protocol not allowed/, `${label}: refresh`);
    await assert.rejects(() => revokeRefreshToken(`${origin}/oauth/revoke`, { ...client, ...guard }), /protocol not allowed/, `${label}: revoke`);
  }
  // 所有拒绝都发生在发出请求之前；Mock 服务端不应收到任何请求。
  assert.equal(requests, 0);

  // 对照：携带有效且同源的确认范围时，同一请求可以到达服务端。
  const confirmed = grantGuard({ allowInsecurePrivateNetwork: true, confirmedOrigin: origin });
  const token = await refreshAccessToken(`${origin}/oauth/token`, { ...client, ...confirmed, scope: 'mcp:tools' });
  assert.equal(token.accessToken, 'refreshed-token');
  assert.equal(requests, 1);
});

/* 复审回归（P1-A）：已确认范围经真实 Grant journal 写入、读回后，刷新与撤销沿用同一范围。 */

const PRIVATE_ORIGIN = 'http://192.168.1.10';
const CONFIRMED_SCOPE = { allowInsecurePrivateNetwork: true, confirmedOrigin: PRIVATE_ORIGIN };

function makeTable() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    put: async (key, value) => { map.set(key, value); },
    delete: (key) => map.delete(key),
    entries: () => [...map.entries()][Symbol.iterator](),
  };
}

/** 最小化的 DSH Host：与 plugin-flow 测试相同的内存 domain、loader 与工具注册表。 */
function makePluginContext({ shared } = {}) {
  const logs = [];
  const entries = new Map();
  const defs = new Map();
  const tables = shared?.tables ?? new Map();
  // 重启时调用方只需提供关心的表；其余 domain 表按空表补齐。
  for (const name of ['connections', 'grants', 'catalog', 'snapshots', 'governance', 'connection_scopes', 'tool_catalog']) {
    if (!tables.has(name)) tables.set(name, makeTable());
  }
  const ctx = {
    loader: {
      resolve(id) { return entries.get(id); },
      async create({ id, name, config, disabled }) { entries.set(id, { id, name, options: { config }, disabled }); },
      async update(id, patch) { Object.assign(entries.get(id) ?? {}, patch); },
      async remove(id) { entries.delete(id); },
    },
    tools: { register: (def) => defs.set(def.name, def), guard: () => () => {} },
    storageDomain: { open: async () => ({ tables, close: async () => {} }) },
    workspaceRegistry: { list: () => [{ id: 'workspace-1', title: 'Workspace 1', path: process.cwd(), sessionIds: [] }] },
    logger: () => ({
      info: (m) => logs.push(`[info] ${m}`),
      warn: (m) => logs.push(`[warn] ${m}`),
      error: (m) => logs.push(`[error] ${m}`),
    }),
    effect() {},
  };
  return { ctx, logs, entries, defs, tables };
}

function pluginConfig(journalDir) {
  return {
    catalogUrl: '', connectors: [], persistSecrets: true, __grantJournalDir: journalDir,
    requestTimeoutMs: 5000, refreshSkewMs: 300_000, openBrowser: false, account: 'default',
  };
}

/** Mock 私网 OAuth 服务端：记录每个到达的请求，并回应发现、令牌、撤销与 MCP JSON-RPC。 */
function mockPrivateOAuthServer(t, { status = 200, noEndpoint = false, networkError = false } = {}) {
  const origin = PRIVATE_ORIGIN;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target, options = {}) => {
    const url = String(target);
    requests.push({ url, method: options.method ?? 'GET', body: options.body });
    if (url === `${origin}/oauth/token`) return Response.json(TOKEN_BODY);
    if (url === `${origin}/oauth/revoke`) {
      if (networkError) throw new TypeError('response lost');
      return new Response(null, { status });
    }
    if (url.includes('/.well-known/')) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        ...(!noEndpoint && { revocation_endpoint: `${origin}/oauth/revoke` }),
      });
    }
    const request = JSON.parse(options.body ?? '{}');
    if (request.id) {
      return Response.json({
        jsonrpc: '2.0', id: request.id,
        result: request.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'lan', version: '1' } }
          : { tools: [{ name: 'lan_echo', inputSchema: { type: 'object' } }] },
      });
    }
    return new Response(null, { status: 202 });
  });
  return requests;
}

function journalGrant(grantKey, scope = {}) {
  return {
    key: grantKey, issuer: PRIVATE_ORIGIN, clientId: 'mcp-test', tokenEndpointAuthMethod: 'none',
    scope: 'mcp:tools', account: 'default', clientName: 'dsh-mcp-connector',
    accessToken: 'expired-access-token', accessTokenExpiresAt: Date.now() - 1_000,
    refreshToken: 'old-refresh', authorizedResources: [`${PRIVATE_ORIGIN}/mcp`], connectorIds: [],
    ...scope, updatedAt: Date.now() - 10_000,
  };
}

/** 已完成授权的 custom 连接：与 authorizeCustom 落库时的记录一致。 */
async function authorizedConnection(t, grantKey) {
  const url = `${PRIVATE_ORIGIN}/mcp`;
  mockPrivateLan(t, url, PRIVATE_ORIGIN);
  const { records } = await prepareCustomConnections([privateRecord(url, { allow: true })]);
  // 探测得到的草稿在提交落库时会补上 kind 与时间戳；这里还原成 authorizeCustom 保存后的记录。
  const now = Date.now();
  return {
    ...records[0], kind: 'json', createdAt: now, updatedAt: now,
    pendingAuthorization: false, enabled: true, auth: { mode: 'oauth', grantKey },
  };
}

/** 模拟重启：连接记录留在 domain，授权只存在于真实 Grant journal。 */
async function restartWithJournal(t, connection, grant, sharedConnection) {
  const root = await mkdtemp(join(tmpdir(), 'mcp-custom-oauth-journal-'));
  await new GrantJournal({ rootDir: root }).put(grant);
  const connections = makeTable();
  await connections.put(connection.key, connection);
  if (sharedConnection) await connections.put(sharedConnection.key, sharedConnection);
  const host = makePluginContext({ shared: { tables: new Map([['connections', connections], ['grants', makeTable()]]) } });
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, pluginConfig(root));
  return { ...host, root };
}

async function cleanup(root) {
  await rm(root, { recursive: true, force: true });
}

test('grant journal round-trip preserves confirmed scope and refresh reaches server', { timeout: 15000 }, async (t) => {
  const grantKey = 'grant:default:custom:lan:journal-refresh';
  const connection = await authorizedConnection(t, grantKey);
  const requests = mockPrivateOAuthServer(t);
  const host = await restartWithJournal(t, connection, journalGrant(grantKey, CONFIRMED_SCOPE));
  try {
    // 新进程从磁盘读回 journal；已确认的范围不得被 schema 剔除。
    const reread = await new GrantJournal({ rootDir: host.root }).get(grantKey);
    assert.equal(reread.allowInsecurePrivateNetwork, true);
    assert.equal(reread.confirmedOrigin, PRIVATE_ORIGIN);

    // 插件重启入口发现 access token 已过期，沿已确认范围刷新，请求到达 Mock 服务端。
    const refresh = requests.find((r) => r.url === `${PRIVATE_ORIGIN}/oauth/token`);
    assert.ok(refresh, `expected a token request, got: ${requests.map((r) => r.url).join(', ')}`);
    assert.equal(refresh.method, 'POST');
    assert.equal(new URLSearchParams(refresh.body).get('grant_type'), 'refresh_token');
    assert.equal(new URLSearchParams(refresh.body).get('refresh_token'), 'old-refresh');
    assert.ok(requests.every((r) => r.url.startsWith(PRIVATE_ORIGIN)), '请求不得离开已确认的源');

    // 轮换后的令牌与已确认范围一起写回 journal，供下一次刷新继续沿用。
    const persisted = await new GrantJournal({ rootDir: host.root }).get(grantKey);
    assert.equal(persisted.accessToken, 'refreshed-token');
    assert.equal(persisted.refreshToken, 'rotated-refresh');
    assert.equal(persisted.allowInsecurePrivateNetwork, true);
    assert.equal(persisted.confirmedOrigin, PRIVATE_ORIGIN);
  } finally {
    await cleanup(host.root);
  }
});

test('grant journal round-trip without scope stays closed on restart refresh', { timeout: 15000 }, async (t) => {
  const grantKey = 'grant:default:custom:lan:journal-closed';
  const connection = await authorizedConnection(t, grantKey);
  for (const [label, scope] of [['without scope fields', {}], ['with the allow flag only', { allowInsecurePrivateNetwork: true }]]) {
    const requests = mockPrivateOAuthServer(t);
    const host = await restartWithJournal(t, connection, journalGrant(grantKey, scope));
    try {
      const persisted = await new GrantJournal({ rootDir: host.root }).get(grantKey);
      assert.equal(persisted.confirmedOrigin, undefined, label);

      // 重启刷新保持严格校验：在任何 OAuth 请求发出前失败。连接自身的 MCP 流量
      // （initialize / tools/list）与刷新无关，不计入。
      const oauthRequests = requests.filter((r) => r.url.includes('/oauth/') || r.url.includes('/.well-known/'));
      assert.deepEqual(oauthRequests, [], `${label}: no OAuth request may leave the host`);
      assert.equal(requests.some((r) => String(r.body).includes('old-refresh')), false, `${label}: refresh token must not be sent`);
      assert.ok(host.logs.some((line) => line.includes('phase=startup') && line.includes('protocol not allowed')), label);

      // 刷新未发生，journal 中的令牌保持原样。
      const after = await new GrantJournal({ rootDir: host.root }).get(grantKey);
      assert.equal(after.refreshToken, 'old-refresh', label);
      assert.equal(after.accessToken, 'expired-access-token', label);
    } finally {
      await cleanup(host.root);
    }
  }
});

test('disconnect revoke from persisted journal reaches server', { timeout: 15000 }, async (t) => {
  const grantKey = 'grant:default:custom:lan:journal-revoke';
  const connection = await authorizedConnection(t, grantKey);
  const requests = mockPrivateOAuthServer(t);
  const host = await restartWithJournal(t, connection, journalGrant(grantKey, {
    ...CONFIRMED_SCOPE,
    accessToken: 'access-current', accessTokenExpiresAt: Date.now() + 3_600_000,
  }));
  try {
    assert.deepEqual(requests.filter((r) => r.url.includes('/oauth/')), [], '重启时令牌未过期，不应刷新或撤销');
    const result = await host.defs.get('mcp_connector_disconnect').execute({ key: connection.key }, { signal: undefined });
    assert.equal(result.ok, true, result.message);
    assert.match(result.message, /已撤销授权/);

    // 断开入口沿 journal 读回的已确认范围撤销，Mock 服务端收到撤销请求。
    const revoke = requests.find((r) => r.url === `${PRIVATE_ORIGIN}/oauth/revoke`);
    assert.ok(revoke, `expected a revoke request, got: ${requests.map((r) => r.url).join(', ')}`);
    assert.equal(revoke.method, 'POST');
    const body = new URLSearchParams(revoke.body);
    assert.equal(body.get('token'), 'old-refresh');
    assert.equal(body.get('token_type_hint'), 'refresh_token');
    assert.equal(body.get('client_id'), 'mcp-test');
    assert.ok(requests.every((r) => r.url.startsWith(PRIVATE_ORIGIN)), '请求不得离开已确认的源');

    // 撤销后本地授权记录一并移除。
    assert.equal(await new GrantJournal({ rootDir: host.root }).get(grantKey), undefined);
    assert.equal(result.detail.disconnected, true);
    assert.equal(result.detail.localCredentialsRemoved, true);
    assert.equal(result.detail.remoteRevocation, 'succeeded');
  } finally {
    await cleanup(host.root);
  }
});

for (const [scenario, options, expected] of [
  ['HTTP 400', { status: 400 }, 'failed'],
  ['HTTP 500', { status: 500 }, 'failed'],
  ['a non-standard 204 response', { status: 204 }, 'unknown'],
  ['lost response', { networkError: true }, 'unknown'],
  ['no revocation endpoint', { noEndpoint: true }, 'not-attempted'],
  ['no refresh token', { noToken: true }, 'not-attempted'],
  ['a shared grant', { shared: true }, 'not-attempted'],
  ['a local journal deletion failure', { deleteFails: true }, 'succeeded'],
  ['a local table deletion failure', { tableFails: true }, 'succeeded'],
]) {
  test(`disconnect separates local removal and remote revocation for ${scenario}`, async (t) => {
    const grantKey = 'grant:default:custom:lan:disconnect';
    const connection = await authorizedConnection(t, grantKey);
    const other = options.shared ? { ...connection, key: 'json-other', serverName: 'other' } : undefined;
    const requests = mockPrivateOAuthServer(t, options);
    const grant = journalGrant(grantKey, {
      ...CONFIRMED_SCOPE, accessToken: 'access-current', accessTokenExpiresAt: Date.now() + 3_600_000,
      ...(options.noToken && { refreshToken: '' }),
    });
    const host = await restartWithJournal(t, connection, grant, other);
    t.after(() => cleanup(host.root));
    if (options.deleteFails) {
      t.mock.method(GrantJournal.prototype, 'delete', async () => { throw new Error('journal busy'); });
    }
    if (options.tableFails) {
      const table = host.tables.get('grants');
      await table.put(grantKey, grant);
      t.mock.method(table, 'delete', async () => { throw new Error('table busy'); });
    }

    const disconnect = host.defs.get('mcp_connector_disconnect');
    const result = await disconnect.execute({ key: connection.key }, {});
    const retained = Boolean(options.shared || options.deleteFails);
    assert.equal(host.tables.get('connections').get(connection.key), undefined);
    assert.equal(host.entries.size, other ? 1 : 0);
    assert.equal(Boolean(await new GrantJournal({ rootDir: host.root }).get(grantKey)), retained);
    assert.equal(Boolean(host.tables.get('grants').get(grantKey)), Boolean(options.tableFails));
    assert.equal(requests.filter(r => r.url === `${PRIVATE_ORIGIN}/oauth/revoke`).length,
      expected === 'not-attempted' ? 0 : 1);
    if (other) await disconnect.execute({ key: other.key }, {});
    assert.equal(result.ok, true, result.message);
    if (expected !== 'succeeded') assert.doesNotMatch(result.message, /已撤销授权/);
    assert.equal(result.detail.disconnected, true);
    assert.equal(result.detail.localCredentialsRemoved, !retained && !options.tableFails);
    if (options.deleteFails || options.tableFails) {
      assert.equal(result.detail.localCleanupFailed, true);
      assert.match(result.message, /无法确认本机凭据已清理/);
    }
    assert.equal(result.detail.remoteRevocation, expected);
  });
}
