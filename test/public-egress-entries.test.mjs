/**
 * 连接器侧六个受限出站入口的回归：
 *   定义下载 / 凭据校验+健康检查 / 工具发现 / OAuth / legacy SSE（插件侧与 Host bridge 配置）。
 *
 * 对生产 publicFetch 注入「地址已校验」桩，让请求真实连到本机 TLS fixture（证书 SAN 为
 * catalog.example.test）。域名在真实 DNS 中不存在，只有 lookup 返回 127.0.0.1 才能连通，
 * 从而证明每个入口都经过受约束 dispatcher 并使用校验后地址。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { apply } from '../lib/index.js';
import { validateConnectionRecord, validateConnectionRecords } from '../lib/mcp-validation.js';
import { listMcpTools } from '../lib/mcp-http.js';
import {
  discoverProtectedResource, discoverServerMetadata,
  registerClient, exchangeCode, refreshAccessToken, revokeRefreshToken,
} from '../lib/oauth.js';
import { buildEntryConfig } from '../lib/mcp-provision.js';
import { setPublicEgressTestHooks } from '../lib/public-egress.js';
import { auditDescriptor } from '../lib/catalog.js';
import { normalizeConnectorDescriptor } from '../lib/schema.js';

const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
const cert = readFileSync(new URL('cert.pem', fixture));
const key = readFileSync(new URL('key.pem', fixture));
const TARGET_HOST = 'catalog.example.test';

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY', 'DSH_MCP_CONNECTOR_TRUST_ENV_PROXY'];

function clearProxyEnv(t) {
  const saved = {};
  for (const name of PROXY_KEYS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  t.after(() => {
    for (const name of PROXY_KEYS) {
      if (saved[name] !== undefined) process.env[name] = saved[name];
    }
  });
}

function errorCodeInChain(error, code) {
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    if (current.code === code) return true;
    current = current.cause;
  }
  return false;
}

function errorHasProxyStatus(error, status) {
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    if (current.code === 'ERR_PROXY_CONNECT' && current.statusCode === status) return true;
    current = current.cause;
  }
  return false;
}

async function startTlsFixture(t, handler) {
  const server = https.createServer({ cert, key }, handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return { port, origin: `https://${TARGET_HOST}:${port}` };
}

async function startConnectProxy(t, { auth, reject } = {}) {
  const hits = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    const hit = { authority: req.url, host: req.headers.host, authorization: req.headers['proxy-authorization'], openedAt: Date.now(), closedAt: undefined };
    hits.push(hit);
    clientSocket.on('close', () => { hit.closedAt = Date.now(); });
    if (auth && req.headers['proxy-authorization'] !== auth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
      return;
    }
    const rejection = reject?.({ authority: req.url, host: req.headers.host, attempt: hits.length });
    if (rejection === 'reset') {
      clientSocket.destroy();
      return;
    }
    if (Number.isInteger(rejection)) {
      clientSocket.end(`HTTP/1.1 ${rejection} Rejected\r\n\r\n`);
      return;
    }
    const index = req.url.lastIndexOf(':');
    const host = req.url.slice(0, index).replace(/^\[|\]$/g, '');
    const port = Number(req.url.slice(index + 1));
    const upstream = net.connect({ host, port });
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${port}`, port, hits };
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => resolve(raw));
  });
}

function installPinnedFetch(t, { requireHttps = true } = {}) {
  const hostnames = [];
  setPublicEgressTestHooks({
    env: {},
    requireHttps,
    resolveAddresses: async (hostname) => {
      hostnames.push(hostname);
      return [{ address: '127.0.0.1', family: 4 }];
    },
    // 测试 fixture 监听 loopback；验证的是地址绑定链路（核心测试另行证明生产判定拒绝回环）。
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
  });
  t.after(() => setPublicEgressTestHooks(null));
  return hostnames;
}

/* ───────────────────────── 假 Host ctx（用于 installFromUrl 工具入口） ───────────────────────── */

function makeTable() {
  const map = new Map();
  return {
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    async delete(key) { return map.delete(key); },
    entries() { return [...map.entries()][Symbol.iterator](); },
  };
}

function makeLoader() {
  const entries = new Map();
  return {
    entries,
    async create({ id, name, config, disabled }) { entries.set(id, { id, name, options: { config }, disabled }); },
    async update(id, patch) {
      const entry = entries.get(id);
      if (!entry) throw new Error('entry ' + id + ' not found');
      if ('config' in patch) entry.options.config = patch.config;
      if ('disabled' in patch) entry.disabled = patch.disabled;
    },
    async remove(id) { entries.delete(id); },
    resolve(id) {
      const entry = entries.get(id);
      if (!entry) throw new Error('entry ' + id + ' not found');
      return entry;
    },
  };
}

function makeToolsRegistry() {
  const defs = new Map();
  return {
    defs,
    register(def) { defs.set(def.name, def); return () => defs.delete(def.name); },
    schemas() { return [...defs.values()].map(({ name, description = '', parameters = {} }) => ({ name, description, parameters })); },
  };
}

function makePluginContext() {
  const logs = [];
  const loader = makeLoader();
  const tools = makeToolsRegistry();
  const tables = new Map([
    ['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()],
    ['snapshots', makeTable()], ['governance', makeTable()], ['connection_scopes', makeTable()],
    ['tool_catalog', makeTable()], ['connection_statistics', makeTable()],
  ]);
  const domain = { tables, close: async () => {} };
  const disposers = [];
  const routes = new Map();
  const ctx = {
    loader,
    tools,
    storageDomain: { open: async () => domain },
    workspaceRegistry: {
      list: () => [{ id: 'workspace-1', title: 'Workspace 1', path: process.cwd(), sessionIds: [] }],
      get(id) { return this.list().find((workspace) => String(workspace.id) === String(id)); },
    },
    logger: () => ({
      info: (m) => logs.push('[info] ' + m),
      warn: (m) => logs.push('[warn] ' + m),
      error: (m) => logs.push('[error] ' + m),
    }),
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    inject(dependencies, callback) {
      if (!dependencies.includes('webServer')) return;
      if (!dependencies.includes('webRuntime') && !dependencies.includes('webStartup')) return;
      const admittedPeer = { id: 'owner-1', principal: { kind: 'owner' }, signal: { aborted: false } };
      const connection = {
        admit() { return { peer: admittedPeer }; },
        get: () => connection,
      };
      const wctx = {
        effect: ctx.effect,
        webRuntime: {},
        webStartup: {},
        get(name) { return name === 'connection' ? connection : undefined; },
        inject(deps, cb) {
          if (!deps.includes('connection.authentication')) return;
          cb({ effect: ctx.effect, get(name) { return name === 'connection' ? connection : undefined; } });
        },
        webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      };
      callback(wctx);
    },
  };
  async function webCall(method, params = {}) {
    const headers = {
      host: '127.0.0.1', origin: 'http://127.0.0.1',
      cookie: `dsh-auth-${'a'.repeat(43)}=v1.session`,
    };
    const req = {
      method: 'POST', headers, socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ method, params })); },
    };
    let output;
    await routes.get('/mcp-connector/api')(req, { writeHead() {}, end(body) { output = JSON.parse(body); } });
    return output;
  }
  return { ctx, loader, tools, tables, logs, disposers, webCall };
}

function baseConfig(overrides = {}) {
  return {
    catalogUrl: '', catalogTtlMs: 3600_000, connectors: [], persistSecrets: true,
    entryPrefix: 'mcp', callbackTimeoutMs: 30_000, requestTimeoutMs: 5_000,
    refreshSkewMs: 300_000, openBrowser: false, account: 'default', __grantJournalDir: null, ...overrides,
  };
}

function mcpInitializeBody(id = 1) {
  return JSON.stringify({
    jsonrpc: '2.0', id,
    result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'pinned-fixture', version: '1' } },
  });
}

/* ───────────────────────── 1. 定义下载 + 安装后自动建连 ───────────────────────── */

test('定义下载入口：installFromUrl 经公网约束 dispatcher 下载并自动建连', async (t) => {
  clearProxyEnv(t);
  const hostnames = installPinnedFetch(t);
  const hits = [];
  const methods = [];
  let origin;
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    hits.push({ method: req.method, url: req.url, host: req.headers.host });
    if (req.url === '/card.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'pinned-download', name: 'Pinned Download', auth: { mode: 'none' },
        servers: [{ serverKey: 'main', serverName: 'pinned-download', transport: 'streamable-http', url: `${origin}/mcp`, headers: {} }],
      }));
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      const message = JSON.parse(await readBody(req) || '{}');
      methods.push(message.method);
      if (message.id === undefined) { res.writeHead(202); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(message.method === 'tools/list'
        ? JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
        : mcpInitializeBody(message.id));
      return;
    }
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end();
  });
  origin = fixtureServer.origin;
  const host = makePluginContext();
  await apply(host.ctx, baseConfig());
  try {
    const installed = await host.tools.defs.get('mcp_connector_install_from_url').execute({ url: `${origin}/card.json` });
    assert.equal(installed.ok, true, installed.message);
    assert.ok(hits.some((hit) => hit.url === '/card.json' && hit.host === `${TARGET_HOST}:${fixtureServer.port}`));
    assert.ok(hits.some((hit) => hit.url === '/mcp' && hit.method === 'POST'), '安装后自动 connect 的 MCP 请求也必须经过约束通道');
    assert.ok(host.loader.entries.has('mcp-pinned-download-main'), '自动连接应生成 Host 条目');
    // main 的会话权限检查包装了 fetch，从插件入口验证包装后仍走受限通道。
    const target = { connectorId: 'pinned-download' };
    methods.length = 0;
    const health = await host.tools.defs.get('mcp_connector_health_check').execute(target);
    assert.equal(health.detail.items[0].connectionState, 'healthy', health.message);
    assert.ok(methods.includes('initialize'));
    const listed = await host.tools.defs.get('mcp_connector_tools_list').execute(target);
    assert.equal(listed.ok, true, listed.message);
    assert.ok(methods.includes('tools/list'));
    assert.ok(hostnames.length >= 2, '下载与自动建连各自在连接时通过 pinned lookup');
    assert.ok(hostnames.every((name) => name === TARGET_HOST), `只应用来解析目标域名: ${hostnames.join(',')}`);
  } finally {
    for (const dispose of host.disposers) await dispose();
  }
});

/* ───────────────────────── 2. 凭据校验 + 健康检查 ───────────────────────── */

test('凭据校验与健康检查入口（validateConnectionRecord(s)）走受约束通道', async (t) => {
  clearProxyEnv(t);
  const hostnames = installPinnedFetch(t);
  let authorizations = [];
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    authorizations.push(req.headers.authorization ?? req.headers['x-api-key'] ?? '');
    const message = JSON.parse(await readBody(req) || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(mcpInitializeBody(message.id));
  });
  const record = {
    key: 'pinned-remote-main', connectorId: 'pinned-remote', kind: 'oauth',
    serverKey: 'main', serverName: 'pinned-remote', transport: 'streamable-http',
    url: `${fixtureServer.origin}/mcp`, auth: { mode: 'api-key', apiKeyHeader: 'x-api-key', apiKeyValue: 'test-key' },
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const single = await validateConnectionRecord(record, { timeoutMs: 5000 });
  assert.equal(single.ok, true, single.message);
  const batch = await validateConnectionRecords([record], { timeoutMs: 5000 });
  assert.equal(batch.ok, true, batch.message);
  assert.ok(authorizations.every((value) => value === 'test-key'));
  assert.ok(authorizations.length >= 2);
  assert.ok(hostnames.length >= 2 && hostnames.every((name) => name === TARGET_HOST));
});

test('旧连接重启后按加载完成的目录区分本机配置和未知来源', async (t) => {
  const host = makePluginContext();
  t.after(async () => { for (const dispose of host.disposers) await dispose(); });
  const respond = async (_url, options) => new Response(mcpInitializeBody(JSON.parse(options.body).id), {
    headers: { 'content-type': 'application/json' },
  });
  const local = t.mock.method(globalThis, 'fetch', respond);
  const remote = t.mock.fn(respond);
  setPublicEgressTestHooks({ env: {}, fetchImpl: remote });
  t.after(() => setPublicEgressTestHooks(null));
  const connections = host.tables.get('connections');
  const localUrl = 'http://127.0.0.1:8080/mcp';
  const remoteUrl = 'https://remote.example.test/mcp';
  for (const [id, url] of [['local', localUrl], ['unknown', remoteUrl]]) {
    await connections.put(id, {
      key: id, connectorId: id, name: id, kind: 'manual', serverKey: 'main', serverName: id,
      transport: 'streamable-http', url, enabled: true, createdAt: 1, updatedAt: 1,
    });
  }
  await apply(host.ctx, baseConfig({ connectors: [{
    id: 'local', name: 'Local', auth: { mode: 'none' },
    servers: [{ serverKey: 'main', serverName: 'local', url: localUrl, transport: 'streamable-http' }],
  }] }));
  const health = await host.tools.defs.get('mcp_connector_health_check').execute({});
  assert.equal(health.ok, true, health.message);
  assert.deepEqual(local.mock.calls.map(call => call.arguments[0]), [localUrl]);
  assert.deepEqual(remote.mock.calls.map(call => call.arguments[0]), [remoteUrl]);
});

/* ───────────────────────── 3. 工具发现 ───────────────────────── */

test('工具发现入口（listMcpTools）走受约束通道', async (t) => {
  clearProxyEnv(t);
  const hostnames = installPinnedFetch(t);
  const methods = [];
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    const message = JSON.parse(await readBody(req) || '{}');
    methods.push(message.method ?? req.method);
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (message.method === 'tools/list') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'pinned-tool', inputSchema: { type: 'object' } }] } }));
      return;
    }
    res.end(mcpInitializeBody(message.id));
  });
  const record = {
    key: 'pinned-remote-main', connectorId: 'pinned-remote', serverKey: 'main',
    serverName: 'pinned-remote', transport: 'streamable-http', url: `${fixtureServer.origin}/mcp`,
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const listed = await listMcpTools(record, { timeoutMs: 5000, retryCount: 0 });
  assert.deepEqual(listed.tools.map((tool) => tool.name), ['pinned-tool']);
  assert.ok(methods.includes('initialize') && methods.includes('notifications/initialized') && methods.includes('tools/list'));
  assert.ok(hostnames.length >= 1 && hostnames.every((name) => name === TARGET_HOST));
});

/* ───────────────────────── 4. OAuth ───────────────────────── */

async function startOAuthFixture(t) {
  clearProxyEnv(t);
  const hostnames = installPinnedFetch(t);
  const seen = [];
  let origin;
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/mcp' && req.method === 'POST') {
      res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/resource-metadata"` });
      res.end();
      return;
    }
    if (req.url === '/resource-metadata') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
      return;
    }
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        revocation_endpoint: `${origin}/revoke`,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      }));
      return;
    }
    if (req.url === '/register') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ client_id: 'pinned-client', token_endpoint_auth_method: 'none' }));
      return;
    }
    if (req.url === '/token') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'pinned-access', token_type: 'Bearer', expires_in: 3600, refresh_token: 'pinned-refresh' }));
      return;
    }
    if (req.url === '/revoke') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(404); res.end();
  });
  origin = fixtureServer.origin;
  return { origin, hostnames, seen };
}

test('OAuth 入口：资源/服务器元数据发现、DCR、换 token、刷新与撤销全部走受约束通道', async (t) => {
  const { origin, hostnames, seen } = await startOAuthFixture(t);
  const resource = await discoverProtectedResource(`${origin}/mcp`, 5000, { requirePublicEgress: true });
  assert.deepEqual(resource.authorizationServers, [origin]);
  const metadata = await discoverServerMetadata(origin, 5000, { requirePublicEgress: true });
  assert.equal(metadata.tokenEndpoint, `${origin}/token`);
  const client = await registerClient(metadata.registrationEndpoint, {
    clientName: 'pinned', redirectUris: ['http://127.0.0.1:3000/callback'],
    tokenEndpointAuthMethod: 'none', timeoutMs: 5000, requirePublicEgress: true,
  });
  assert.equal(client.clientId, 'pinned-client');
  const token = await exchangeCode(metadata.tokenEndpoint, {
    clientId: client.clientId, tokenEndpointAuthMethod: 'none', code: 'auth-code',
    redirectUri: 'http://127.0.0.1:3000/callback', codeVerifier: 'v'.repeat(43),
    timeoutMs: 5000, requirePublicEgress: true,
  });
  assert.equal(token.accessToken, 'pinned-access');
  const refreshed = await refreshAccessToken(metadata.tokenEndpoint, {
    clientId: client.clientId, tokenEndpointAuthMethod: 'none', refreshToken: 'pinned-refresh',
    timeoutMs: 5000, requirePublicEgress: true,
  });
  assert.equal(refreshed.accessToken, 'pinned-access');
  assert.equal(await revokeRefreshToken(metadata.revocationEndpoint, {
    clientId: client.clientId, tokenEndpointAuthMethod: 'none', refreshToken: 'pinned-refresh',
    timeoutMs: 5000, requirePublicEgress: true,
  }), true);
  for (const expected of ['POST /mcp', 'GET /resource-metadata', 'GET /.well-known/oauth-authorization-server',
    'POST /register', 'POST /token', 'POST /revoke']) {
    assert.ok(seen.includes(expected), `OAuth 请求缺少 ${expected}: ${seen.join(', ')}`);
  }
  assert.ok(hostnames.length >= 6, `每个 OAuth 请求都应在连接时经过 pinned lookup，实际 ${hostnames.length}`);
  assert.ok(hostnames.every((name) => name === TARGET_HOST));
});

test('远端 OAuth 旧授权在启动刷新、最后一次断开撤销时沿用公网约束', async (t) => {
  const { origin, seen, hostnames } = await startOAuthFixture(t);
  const host = makePluginContext();
  t.after(async () => { for (const dispose of host.disposers) await dispose(); });
  const url = `${origin}/mcp`;
  const grant = {
    key: 'stored-grant', issuer: origin, clientId: 'pinned-client', scope: '', account: 'default',
    accessToken: 'expired', accessTokenExpiresAt: 1, refreshToken: 'initial-refresh',
    connectorIds: ['remote-oauth'], authorizedResources: [url], updatedAt: 1,
  };
  const record = {
    key: 'remote-oauth-main', connectorId: 'remote-oauth', serverKey: 'main', serverName: 'remote-oauth',
    name: 'OAuth', kind: 'oauth', transport: 'streamable-http', url,
    auth: { mode: 'oauth', grantKey: grant.key }, enabled: true, createdAt: 1, updatedAt: 1,
  };
  await host.tables.get('grants').put(grant.key, grant);
  await host.tables.get('connections').put(record.key, record);
  await apply(host.ctx, baseConfig());
  const stored = await host.tables.get('grants').get(grant.key);
  assert.equal(stored.refreshToken, 'pinned-refresh');
  const disconnected = await host.webCall('disconnect', { key: record.key });
  assert.equal(disconnected.ok, true, disconnected.message);
  assert.equal(disconnected.detail.remoteRevocation, 'succeeded');
  assert.deepEqual(seen, [
    'GET /.well-known/oauth-authorization-server', 'POST /token',
    'GET /.well-known/oauth-authorization-server', 'POST /revoke',
  ]);
  assert.deepEqual(hostnames, Array(4).fill(TARGET_HOST));
});

/* ───────────────────────── 5. legacy SSE ───────────────────────── */

test('legacy SSE 入口：插件侧校验/发现与 Host bridge 配置都走受约束通道', async (t) => {
  clearProxyEnv(t);
  const hostnames = installPinnedFetch(t);
  const hits = [];
  let stream;
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/sse') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages?session=pinned\n\n');
      req.on('close', () => { if (stream === res) stream = undefined; });
      return;
    }
    if (req.method === 'POST' && req.url === '/messages?session=pinned') {
      const message = JSON.parse(await readBody(req) || '{}');
      res.writeHead(202); res.end();
      if (message.id === undefined) return;
      const result = message.method === 'initialize'
        ? { protocolVersion: '2024-11-05', serverInfo: { name: 'legacy-pinned', version: '1' }, capabilities: { tools: {} } }
        : { tools: [{ name: 'legacy-tool', inputSchema: { type: 'object' } }] };
      stream?.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n\n');
      return;
    }
    res.writeHead(404); res.end();
  });
  const record = {
    key: 'pinned-sse-main', connectorId: 'pinned-sse', serverKey: 'main', serverName: 'pinned-sse',
    transport: 'sse', url: `${fixtureServer.origin}/sse`, headers: { apiKey: 'legacy-test-key' },
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const validation = await validateConnectionRecord(record, { timeoutMs: 5000 });
  assert.equal(validation.ok, true, validation.message);
  const listed = await listMcpTools(record, { timeoutMs: 5000, retryCount: 0 });
  assert.deepEqual(listed.tools.map((tool) => tool.name), ['legacy-tool']);
  assert.ok(hits.includes('GET /sse') && hits.includes('POST /messages?session=pinned'));
  assert.ok(hostnames.length >= 2 && hostnames.every((name) => name === TARGET_HOST));
  // Host 侧 legacy SSE bridge 由 connector 传入公网约束开关；本机来源不带。
  const remoteConfig = JSON.parse(buildEntryConfig(record, new Map()).env.DSH_LEGACY_SSE_CONFIG);
  const localConfig = JSON.parse(buildEntryConfig({ ...record, sourceTrust: 'local' }, new Map()).env.DSH_LEGACY_SSE_CONFIG);
  assert.equal(remoteConfig.requirePublicEgress, true);
  assert.equal(localConfig.requirePublicEgress, false);
});

/* ───────────────────────── 6. 代理拒绝分支与本地兼容 ───────────────────────── */

test('不支持的代理路径（如 SOCKS）各入口统一拒绝并说明原因，不回退直连', async (t) => {
  clearProxyEnv(t);
  process.env.DSH_MCP_CONNECTOR_TRUST_ENV_PROXY = '1';
  process.env.HTTPS_PROXY = 'socks5://127.0.0.1:9';
  t.after(() => { delete process.env.HTTPS_PROXY; });
  let fetchCalls = 0;
  const fetchImpl = t.mock.method(globalThis, 'fetch', async () => { fetchCalls += 1; return new Response('should-not-happen'); });
  setPublicEgressTestHooks({ fetchImpl });
  t.after(() => setPublicEgressTestHooks(null));
  const remoteRecord = {
    key: 'proxy-blocked', connectorId: 'proxy-blocked', serverKey: 'main', serverName: 'proxy-blocked',
    transport: 'streamable-http', url: 'https://proxy-blocked.example.test/mcp',
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const validation = await validateConnectionRecord(remoteRecord, { timeoutMs: 1000 });
  assert.equal(validation.ok, false);
  assert.equal(validation.kind, 'proxy-policy');
  assert.equal(validation.code, 'EGRESS_PROXY_UNVERIFIED');
  assert.match(validation.message, /代理/);
  await assert.rejects(
    () => listMcpTools(remoteRecord, { timeoutMs: 1000, retryCount: 0 }),
    (error) => errorCodeInChain(error, 'EGRESS_PROXY_UNVERIFIED') && /代理/.test(error.message),
  );
  await assert.rejects(
    () => discoverProtectedResource('https://proxy-blocked.example.test/mcp', 1000, { requirePublicEgress: true }),
    (error) => error.code === 'EGRESS_PROXY_UNVERIFIED' && /代理/.test(error.message),
  );
  const sseValidation = await validateConnectionRecord({ ...remoteRecord, transport: 'sse' }, { timeoutMs: 1000 });
  assert.equal(sseValidation.kind, 'proxy-policy');
  assert.equal(fetchCalls, 0, '代理拒绝分支不得调用 fetch 或静默直连');
});

test('代理默认拒绝：未开启显式信任时，受支持的 HTTP(S) 代理也统一拒绝且不连接代理', async (t) => {
  clearProxyEnv(t);
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  let fetchCalls = 0;
  const fetchImpl = t.mock.method(globalThis, 'fetch', async () => { fetchCalls += 1; return new Response('should-not-happen'); });
  setPublicEgressTestHooks({ fetchImpl });
  t.after(() => setPublicEgressTestHooks(null));
  const remoteRecord = {
    key: 'proxy-default-deny', connectorId: 'proxy-default-deny', serverKey: 'main', serverName: 'proxy-default-deny',
    transport: 'streamable-http', url: 'https://proxy-default-deny.example.test/mcp',
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const validation = await validateConnectionRecord(remoteRecord, { timeoutMs: 1000 });
  assert.equal(validation.ok, false);
  assert.equal(validation.kind, 'proxy-policy');
  assert.equal(validation.code, 'EGRESS_PROXY_UNVERIFIED');
  assert.match(validation.message, /代理/);
  await assert.rejects(
    () => listMcpTools(remoteRecord, { timeoutMs: 1000, retryCount: 0 }),
    (error) => errorCodeInChain(error, 'EGRESS_PROXY_UNVERIFIED') && /代理/.test(error.message),
  );
  await assert.rejects(
    () => discoverProtectedResource('https://proxy-default-deny.example.test/mcp', 1000, { requirePublicEgress: true }),
    (error) => error.code === 'EGRESS_PROXY_UNVERIFIED' && /代理/.test(error.message),
  );
  const sseValidation = await validateConnectionRecord({ ...remoteRecord, transport: 'sse' }, { timeoutMs: 1000 });
  assert.equal(sseValidation.kind, 'proxy-policy');
  assert.equal(fetchCalls, 0, '默认拒绝分支不得调用 fetch 或静默直连');
  const sseEntry = buildEntryConfig({ ...remoteRecord, transport: 'sse', url: 'https://proxy-default-deny.example.test/sse' }, new Map());
  assert.equal('DSH_MCP_CONNECTOR_TRUST_ENV_PROXY' in sseEntry.env, false, '未开启时不应向 SSE 子进程传信任开关');
});

test('legacy SSE 桥接子进程：默认拒绝代理；显式信任时收到代理配置与开关并实际经代理', async (t) => {
  clearProxyEnv(t);
  const hits = [];
  let stream;
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/sse') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages?session=pinned\n\n');
      req.on('close', () => { if (stream === res) stream = undefined; });
      return;
    }
    if (req.method === 'POST' && req.url === '/messages?session=pinned') {
      const message = JSON.parse(await readBody(req) || '{}');
      res.writeHead(202); res.end();
      if (message.id === undefined) return;
      const result = message.method === 'initialize'
        ? { protocolVersion: '2024-11-05', serverInfo: { name: 'legacy-pinned', version: '1' }, capabilities: { tools: {} } }
        : { tools: [] };
      stream?.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n\n');
      return;
    }
    res.writeHead(404); res.end();
  });
  const proxy = await startConnectProxy(t);
  const hook = new URL('./fixtures/public-egress-hooks.mjs', import.meta.url).href;
  const record = {
    key: 'sse-child', connectorId: 'sse-child', serverKey: 'main', serverName: 'sse-child',
    transport: 'sse', url: `${fixtureServer.origin}/sse`, headers: { apiKey: 'test-only-key' },
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const proxyEnv = { HTTPS_PROXY: proxy.url, NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' };
  function hostChildEnv(config) {
    // 模拟 Host buildChildEnv：scrubbedParentEnv 移除父进程 DSH_*，再叠加 config.env。
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^DSH_/i.test(key) && key !== 'NODE_OPTIONS') env[key] = value;
    }
    Object.assign(env, proxyEnv, config.env);
    return env;
  }
  function startChild() {
    const config = buildEntryConfig(record, new Map());
    const child = spawn(config.command, ['--import', hook, ...config.args], {
      env: hostChildEnv(config), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(8000) });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { child, config, exited, getStdout: () => stdout, getStderr: () => stderr };
  }

  delete process.env.DSH_MCP_CONNECTOR_TRUST_ENV_PROXY;
  const denied = startChild();
  assert.equal('DSH_MCP_CONNECTOR_TRUST_ENV_PROXY' in denied.config.env, false);
  denied.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
  }) + '\n');
  const [deniedCode] = await denied.exited;
  assert.equal(deniedCode, 1);
  assert.match(denied.getStderr(), /EGRESS_PROXY_UNVERIFIED/);
  assert.equal(hits.length, 0, '默认拒绝时 SSE 子进程不得连接目标');
  assert.equal(proxy.hits.length, 0, '默认拒绝时 SSE 子进程不得连接代理');

  process.env.DSH_MCP_CONNECTOR_TRUST_ENV_PROXY = '1';
  const allowed = startChild();
  assert.equal(allowed.config.env.DSH_MCP_CONNECTOR_TRUST_ENV_PROXY, '1');
  allowed.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
  }) + '\n');
  const deadline = Date.now() + 5000;
  let response;
  while (Date.now() < deadline) {
    const line = allowed.getStdout().split('\n').find(Boolean);
    if (line) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.id === 1) { response = parsed; break; }
      } catch {}
    }
    if (allowed.child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(response, `bridge should respond; stdout=${allowed.getStdout()} stderr=${allowed.getStderr()}`);
  assert.equal(response.result.serverInfo.name, 'legacy-pinned');
  allowed.child.stdin.end();
  const [allowedCode] = await allowed.exited;
  assert.equal(allowedCode, 0, allowed.getStderr());
  assert.ok(hits.includes('GET /sse') && hits.some((hit) => hit.startsWith('POST /messages')));
  assert.ok(proxy.hits.length >= 1, 'SSE 子进程请求应实际经过代理');
  assert.ok(proxy.hits.every((hit) => hit.authority === `127.0.0.1:${fixtureServer.port}`));
  assert.ok(proxy.hits.every((hit) => hit.host === `127.0.0.1:${fixtureServer.port}`));
});

test('代理路径：远端连接校验经代理隧道访问已校验 IP，不再被一律拒绝', async (t) => {
  clearProxyEnv(t);
  const fixtureServer = await startTlsFixture(t, async (req, res) => {
    if (req.method === 'POST') {
      const message = JSON.parse(await readBody(req) || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(message.method === 'initialize' ? mcpInitializeBody(message.id) : JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
      return;
    }
    res.writeHead(405);
    res.end();
  });
  const proxy = await startConnectProxy(t);
  setPublicEgressTestHooks({
    env: { HTTPS_PROXY: proxy.url, DSH_MCP_CONNECTOR_TRUST_ENV_PROXY: '1' },
    resolveAddresses: async (hostname) => {
      assert.equal(hostname, TARGET_HOST);
      return [{ address: '127.0.0.1', family: 4 }];
    },
    // 测试 fixture 监听 loopback；核心测试已另行证明生产判定拒绝回环。
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
  });
  t.after(() => setPublicEgressTestHooks(null));
  const record = {
    key: 'proxied', connectorId: 'proxied', serverKey: 'main', serverName: 'proxied',
    transport: 'streamable-http', url: `${fixtureServer.origin}/mcp`,
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const validation = await validateConnectionRecord(record, { timeoutMs: 5000 });
  assert.equal(validation.ok, true, validation.message);
  assert.equal(validation.kind, 'connected');
  assert.equal(proxy.hits.length, 1);
  assert.equal(proxy.hits[0].authority, `127.0.0.1:${fixtureServer.port}`);
  assert.equal(proxy.hits[0].host, `127.0.0.1:${fixtureServer.port}`);
});

test('代理 407：校验提示代理凭据，listMcpTools 不因 407 自动重试', async (t) => {
  clearProxyEnv(t);
  const proxy = await startConnectProxy(t, { reject: () => 407 });
  setPublicEgressTestHooks({
    env: { HTTPS_PROXY: proxy.url, DSH_MCP_CONNECTOR_TRUST_ENV_PROXY: '1' },
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }, { address: '127.0.0.2', family: 4 }],
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
  });
  t.after(() => setPublicEgressTestHooks(null));
  const record = {
    key: 'proxy-auth-407', connectorId: 'proxy-auth-407', serverKey: 'main', serverName: 'proxy-auth-407',
    transport: 'streamable-http', url: `https://${TARGET_HOST}/mcp`,
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const validation = await validateConnectionRecord(record, { timeoutMs: 2000 });
  assert.equal(validation.ok, false);
  assert.equal(validation.kind, 'proxy-policy');
  assert.equal(validation.code, 'ERR_PROXY_CONNECT');
  assert.match(validation.message, /代理/);
  assert.match(validation.message, /407/);
  assert.equal(proxy.hits.length, 1, '校验 407 只尝试一次 CONNECT');
  await assert.rejects(
    () => listMcpTools(record, { timeoutMs: 2000 }),
    (error) => errorCodeInChain(error, 'ERR_PROXY_CONNECT') && errorHasProxyStatus(error, 407),
  );
  assert.equal(proxy.hits.length, 2, 'listMcpTools 默认配置下也不因 407 自动重试');
});

test('代理提前 reset：listMcpTools 关闭重试时一次请求只发起一次 CONNECT', async (t) => {
  clearProxyEnv(t);
  const proxy = await startConnectProxy(t, { reject: () => 'reset' });
  setPublicEgressTestHooks({
    env: { HTTPS_PROXY: proxy.url, DSH_MCP_CONNECTOR_TRUST_ENV_PROXY: '1' },
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
    validateAddress: (address) => ({ address }),
  });
  t.after(() => setPublicEgressTestHooks(null));
  const record = {
    key: 'proxy-reset', connectorId: 'proxy-reset', serverKey: 'main', serverName: 'proxy-reset',
    transport: 'streamable-http', url: `https://${TARGET_HOST}/mcp`,
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const started = Date.now();
  await assert.rejects(
    () => listMcpTools(record, { timeoutMs: 2000, retryCount: 0 }),
    (error) => errorCodeInChain(error, 'ERR_PROXY_CONNECT'),
  );
  assert.equal(proxy.hits.length, 1, 'retryCount:0 时一次请求只发起一次 CONNECT');
  assert.ok(Date.now() - started < 1500, 'reset 应快速失败而不是等到超时');
});

test('远端端点审计默认严格，本机 config 来源可显式放行回环/私网（兼容）', () => {
  const loopback = {
    id: 'local-own', name: 'Local Own', auth: { mode: 'none' },
    servers: [{ serverKey: 'main', serverName: 'local-own', url: 'http://127.0.0.1:8765/mcp' }],
  };
  const descriptor = normalizeConnectorDescriptor(loopback);
  assert.throws(() => auditDescriptor(descriptor), /not allowed/);
  assert.doesNotThrow(() => auditDescriptor(descriptor, { allowLoopbackEndpoints: true }));
  // tolerant 只降级端点告警，不放过真正危险的结构/协议问题。
  assert.doesNotThrow(() => auditDescriptor(descriptor, { tolerant: true, onEndpointRejected: () => {} }));
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor({
    ...loopback, servers: [{ ...loopback.servers[0], url: 'ftp://example.com/mcp' }],
  })), /protocol not allowed/);
});
