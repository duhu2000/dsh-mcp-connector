import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createMockQccServer } from './mock-oauth-server.mjs';
import { mockCardFetch, mockPublicFetch } from './mock-public-egress.mjs';
import { DEFAULT_CATALOG_URL, DEFAULT_CATALOG_FALLBACK_URLS, JSON_CONNECTOR_ID } from '../lib/constants.js';
import { REDIRECT_ERROR_CODES } from '../lib/credentialed-fetch.js';
import { catalogRecordSchema } from '../lib/schema.js';

const storageAnchor = process.env.DSH_HOST_INTEGRATION_ANCHOR;

/* ───────────────────────── fake cordis ctx ───────────────────────── */

function makeTable() {
  const map = new Map();
  return {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      return map.delete(key);
    },
    entries() {
      return [...map.entries()][Symbol.iterator]();
    },
  };
}

function makeLoader({ onCreate, onUpdate } = {}) {
  const entries = new Map();
  return {
    entries,
    async create({ id, name, config, disabled, inject }) {
      await onCreate?.({ id, name, config, disabled });
      entries.set(id, { id, name, options: { config, ...(inject && { inject }) }, disabled });
    },
    async update(id, patch) {
      const e = entries.get(id);
      if (!e) throw new Error(`entry ${id} not found`);
      await onUpdate?.({ id, patch, entry: e });
      if ('config' in patch) e.options.config = patch.config;
      if ('disabled' in patch) e.disabled = patch.disabled;
    },
    async remove(id) {
      entries.delete(id);
    },
    resolve(id) {
      const e = entries.get(id);
      if (!e) throw new Error(`entry ${id} not found`);
      return e;
    },
  };
}

function makeToolsRegistry() {
  const defs = new Map();
  const guards = new Set();
  return {
    defs,
    guards,
    register(def) {
      defs.set(def.name, def);
      return () => defs.delete(def.name);
    },
    schemas() {
      return [...defs.values()].map(({ name, description = '', parameters = {} }) => ({ name, description, parameters }));
    },
    definitions() { return [...defs.values()]; },
    guard(fn) {
      guards.add(fn);
      return () => guards.delete(fn);
    },
  };
}

function makePluginContext({ shared, loaderHooks, workspaces, withWeb = false } = {}) {
  const logs = [];
  const loader = makeLoader(loaderHooks);
  const tools = makeToolsRegistry();
  const tables = shared?.tables ?? new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()], ['snapshots', makeTable()], ['governance', makeTable()], ['connection_scopes', makeTable()], ['tool_catalog', makeTable()]]);
  if (!tables.has('snapshots')) tables.set('snapshots', makeTable());
  if (!tables.has('governance')) tables.set('governance', makeTable());
  if (!tables.has('connection_scopes')) tables.set('connection_scopes', makeTable());
  if (!tables.has('session_changes')) tables.set('session_changes', makeTable());
  if (!tables.has('tool_catalog')) tables.set('tool_catalog', makeTable());
  const domain = { tables, close: async () => {} };
  const disposers = [];
  const ctx = {
    loader,
    tools,
    storageDomain: { open: async () => domain },
    workspaceRegistry: {
      list: () => workspaces ?? [{ id: 'workspace-1', title: 'Workspace 1', path: process.cwd(), sessionIds: [] }],
      get(id) { return this.list().find((workspace) => String(workspace.id) === String(id)); },
    },
    logger: () => ({
      info: (m) => logs.push(`[info] ${m}`),
      warn: (m) => logs.push(`[warn] ${m}`),
      error: (m) => logs.push(`[error] ${m}`),
    }),
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
  };
  const routes = new Map();
  const legacyConnection = {};
  if (withWeb) ctx.inject = (dependencies, callback) => {
    if (dependencies.includes('webServer') && dependencies.includes('webRuntime')) callback({
      effect: ctx.effect,
      inject() {},
      get: (name) => name === 'connection' ? legacyConnection : undefined,
      webRuntime: {}, webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
    });
  };
  async function webCall(method, params = {}, handler = routes.get('/mcp-connector/api')) {
    const req = { method: 'POST', headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ method, params })); } };
    let output;
    await handler(req, { writeHead() {}, end(body) { output = JSON.parse(body); } });
    return output;
  }
  return { ctx, loader, tools, domain, tables, logs, disposers, webCall, routes, legacyConnection };
}

function baseConfig(overrides = {}) {
  return {
    catalogUrl: '',
    catalogTtlMs: 3600_000,
    connectors: [],
    persistSecrets: true,
    entryPrefix: 'mcp',
    callbackTimeoutMs: 30_000,
    requestTimeoutMs: 5_000,
    refreshSkewMs: 300_000,
    openBrowser: false,
    account: 'default',
    ...overrides,
  };
}

async function waitFor(fn, { timeout = 5000, interval = 20 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, interval));
  }
}

function catalogDescriptor(id) {
  return { id, name: id, auth: { mode: 'none' }, servers: [
    { serverKey: 'main', serverName: id, url: 'https://mcp.example.com/mcp' },
  ] };
}

function mockDiscoveryFetch(t, handle) {
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
    const request = JSON.parse(options.body || '{}');
    const override = await handle(request, url, options);
    if (override) return override;
    if (!request.id) return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: request.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'review', version: '1' } }
      : { tools: [{ name: 'probe_echo', inputSchema: { type: 'object' } }] } }), { headers: { 'Content-Type': 'application/json' } });
  });
}

test('toolsList counts distinct raw names across endpoints in preview, live discovery and cache', async (t) => {
  const toolSets = { all: [{ name: 'Lookup' }, { name: 'lookup' }], category: [{ name: 'lookup' }] };
  const descriptor = {
    id: 'overlap', name: 'Overlap', auth: { mode: 'none' },
    servers: Object.keys(toolSets).map(serverKey => ({
      serverKey, serverName: `overlap-${serverKey}`, url: `https://mcp.example.com/${serverKey}`,
    })),
    toolsSnapshot: Object.entries(toolSets).map(([serverKey, tools]) => ({ serverKey, tools })),
  };
  mockDiscoveryFetch(t, (request, url) => {
    if (request.method !== 'tools/list') return;
    const tools = toolSets[new URL(url).pathname.slice(1)];
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools } });
  });
  const host = makePluginContext({ withWeb: true });
  const target = { connectorId: descriptor.id };
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    const preview = await host.webCall('toolsList', target);
    for (const { serverKey } of descriptor.servers) {
      assert.equal((await host.webCall('connect', { ...target, serverKey })).ok, true);
    }
    const live = await host.webCall('toolsList', target);
    const cached = await host.webCall('toolsList', { ...target, cachedOnly: true });
    for (const result of [preview, live, cached]) {
      assert.equal(result.ok, true, result.message);
      assert.equal(result.detail.uniqueToolCount, 2);
      assert.equal(result.detail.totalToolEntries, 3);
      assert.equal(result.detail.totalTools, 3);
      assert.deepEqual(result.detail.servers.map(s => s.tools.map(tool => tool.name)), [['Lookup', 'lookup'], ['lookup']]);
    }
    assert.match(preview.message, /2 个工具/);
    assert.match(live.message, /2 个工具/);
    const category = await host.webCall('toolsList', { ...target, connectionKey: 'overlap-category' });
    assert.equal(category.detail.uniqueToolCount, 1);
    assert.equal(category.detail.totalToolEntries, 1);
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('toolsList keeps the same discovery on panel refresh but respects failures and smaller catalogs', async (t) => {
  const descriptor = catalogDescriptor('large-catalog');
  const target = { connectorId: descriptor.id };
  let tools = Array.from({ length: 186 }, (_, i) => ({ name: 'lookup' + i, description: '查'.repeat(1000) }));
  mockDiscoveryFetch(t, request => {
    if (request.method !== 'tools/list') return;
    if (!tools) return new Response('unavailable', { status: 503 });
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools } });
  });
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const list = (cachedOnly = false) => host.webCall('toolsList', { ...target, cachedOnly });
  try {
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    assert.equal((await host.webCall('connect', target)).ok, true);
    for (const result of [await list(), await list(true)]) {
      assert.equal(result.ok, true, result.message);
      assert.equal(result.detail.uniqueToolCount, tools.length);
      assert.equal(result.detail.servers[0].tools.at(-1).name, 'lookup185');
      assert.equal(result.detail.servers[0].cacheTruncated, true);
    }
    tools = null;
    for (const result of [await list(), await list(true)]) {
      assert.equal(result.ok, false);
      assert.equal(result.detail.servers[0].cacheTruncated, true);
      assert.ok(result.detail.uniqueToolCount > 0 && result.detail.uniqueToolCount < 186);
    }
    tools = [{ name: 'only_remaining' }];
    for (const result of [await list(), await list(true)]) {
      assert.equal(result.ok, true, result.message);
      assert.deepEqual(result.detail.servers[0].tools.map(tool => tool.name), ['only_remaining']);
      assert.ok(!result.detail.servers[0].cacheTruncated);
    }
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('versionStatus reads profile diagnostics once per request, including with cached version results', async (t) => {
  const { apply } = await import('../lib/index.js');
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ version: '0.2.102', tag_name: 'v0.2.102' })));
  const host = makePluginContext({ withWeb: true });
  let profile = { name: 'desktop', dir: 'private-directory', home: 'private-home' };
  let reads = 0;
  host.ctx.get = (key) => {
    if (key !== 'profileContext') return undefined;
    reads += 1;
    return profile;
  };
  await apply(host.ctx, baseConfig());
  try {
    for (const name of ['desktop', 'web', 'team-dev_2.1', null, 'custom name', 'node_modules', '']) {
      profile = name === null ? undefined : { name, dir: 'private-directory', home: 'private-home' };
      const previousReads = reads;
      const response = await host.webCall('versionStatus');
      assert.equal(response.ok, true);
      const status = name === null ? 'unavailable' : name === '' ? 'invalid-value'
        : ['custom name', 'node_modules'].includes(name) ? 'unsupported-name' : 'ready';
      assert.equal(response.detail.profileName, status === 'ready' ? name : null);
      assert.deepEqual(response.detail.profileInfo, { detectedName: name, status });
      assert.equal(reads, previousReads + 1);
      assert.equal(typeof response.detail.installedVersion, 'string');
      assert.doesNotMatch(JSON.stringify(response), /private-directory|private-home/);
    }
    host.ctx.get = () => { throw new Error('private-context-error'); };
    const failed = await host.webCall('versionStatus', { force: true });
    assert.equal(failed.detail.profileName, null);
    assert.deepEqual(failed.detail.profileInfo, { detectedName: null, status: 'read-error' });
    assert.doesNotMatch(JSON.stringify(failed), /private-context-error/);
    delete host.ctx.get;
    const missing = await host.webCall('versionStatus');
    assert.equal(missing.detail.profileName, null);
    assert.deepEqual(missing.detail.profileInfo, { detectedName: null, status: 'unavailable' });
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
});

test('#218 tool discovery failures retain handshake health and separate diagnostics', async (t) => {
  let failure;
  let rejectHandshake = false;
  let requests = 0;
  mockDiscoveryFetch(t, (request) => {
    requests += 1;
    if (request.method === 'initialize' && rejectHandshake) return new Response(null, { status: 401 });
    if (request.method !== 'tools/list') return;
    if (failure === 'timeout') throw new Error('tools/list timeout');
    if (failure === 'protocol') return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'tools/list unavailable' } }));
    if (failure === 'auth') return new Response(null, { status: 403 });
    if (failure === 'rate-limit') return new Response(null, { status: 429, headers: { 'retry-after': '600' } });
    if (failure === REDIRECT_ERROR_CODES.TOO_MANY) {
      return new Response(null, { status: 308, headers: { location: '/next' } });
    }
  });
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const execute = (name, input = {}) => host.tools.defs.get(`mcp_connector_${name}`).execute(input);
  const target = { connectorId: '__custom__', connectionKey: 'custom-review' };
  try {
    await apply(host.ctx, baseConfig());
    assert.equal((await execute('configure', { name: 'review', serverName: 'review', url: 'https://review.example/mcp' })).ok, true);
    assert.equal((await execute('tools_list', target)).ok, true);
    for (failure of ['timeout', 'protocol', 'auth', 'rate-limit', REDIRECT_ERROR_CODES.TOO_MANY]) {
      const listed = await execute('tools_list', target);
      assert.equal(listed.ok, false, failure);
      assert.equal(listed.detail.connectionState, 'healthy', failure);
      assert.equal(listed.detail.diagnostic.code, 'ok', failure);
      assert.equal(listed.detail.discoveryDiagnostic.stage, 'tool-discovery', failure);
      assert.equal(listed.detail.discoveryDiagnostic.code, failure);
      if (failure === REDIRECT_ERROR_CODES.TOO_MANY) {
        assert.equal(listed.detail.servers[0].errorKind, 'redirect');
        assert.match(listed.detail.discoveryDiagnostic.action, /检查重定向链/);
      }
      assert.equal(listed.detail.servers[0].cached, true);
      assert.deepEqual(listed.detail.servers[0].tools.map((tool) => tool.name), ['probe_echo']);
      // A subsequent connection check must not erase the separate discovery failure.
      assert.equal((await execute('health_check', target)).detail.items[0].connectionState, 'healthy');
      assert.equal((await execute('status')).detail.items[0].connectionState, 'healthy');
      const connection = (await host.webCall('toolExplorer', { connectionKey: target.connectionKey })).detail.selectedConnections[0];
      assert.equal(connection.status, 'failed');
      assert.equal(connection.diagnostic.state, 'healthy');
      assert.equal(connection.discoveryDiagnostic.stage, 'tool-discovery');
      assert.equal(connection.discoveryDiagnostic.code, failure);
      const checkpoint = requests;
      const cached = await host.webCall('toolsList', { ...target, cachedOnly: true });
      assert.equal(cached.detail.connectionState, 'healthy');
      assert.equal(cached.detail.discoveryDiagnostic.code, failure);
      assert.equal(cached.detail.discoveryDiagnostic.action, listed.detail.discoveryDiagnostic.action);
      assert.equal(requests, checkpoint, 'cached refresh must not perform network requests');
      if (failure === 'rate-limit') {
        // The next independent failure must run after the server's retry window.
        const now = Date.now;
        const delay = connection.nextDiscoveryAt - now();
        assert.ok(delay > 590_000);
        t.mock.method(Date, 'now', () => now() + delay);
      }
    }
    rejectHandshake = true;
    const denied = await execute('tools_list', target);
    assert.equal(denied.detail.connectionState, 'reauth');
    assert.equal(denied.detail.diagnostic.stage, 'authentication');
    assert.equal((await execute('status')).detail.items[0].connectionState, 'reauth');
    rejectHandshake = false;
    await execute('health_check', target);
    assert.equal((await execute('status')).detail.items[0].connectionState, 'healthy');
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('#218 scoped health checks retain other connections and project visibility', async (t) => {
  const requests = [];
  let rejectFirst = false;
  mockDiscoveryFetch(t, (request, url) => {
    requests.push(url);
    if (request.method === 'initialize' && rejectFirst && url.endsWith('/first')) return new Response(null, { status: 401 });
  });
  const host = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const execute = (name, input = {}) => host.tools.defs.get(`mcp_connector_${name}`).execute(input);
  try {
    await apply(host.ctx, baseConfig());
    for (const name of ['first', 'second']) {
      assert.equal((await execute('configure', { name, serverName: name, url: `https://review.example/${name}`,
        ...(name === 'first' ? { scope: 'project', workspaceId: 'workspace-1' } : {}) })).ok, true);
      await execute('tools_list', { connectorId: '__custom__', connectionKey: `custom-${name}`, workspaceId: 'workspace-1' });
    }
    rejectFirst = true;
    await execute('health_check', { connectionKey: 'custom-first', workspaceId: 'workspace-1' });
    const checkpoint = requests.length;
    await execute('health_check', { connectionKey: 'custom-second' });
    assert.ok(requests.slice(checkpoint).every((url) => url.endsWith('/second')));
    assert.equal((await execute('health_check', { connectionKey: 'custom-first' })).ok, false);
    const states = Object.fromEntries((await execute('status')).detail.items.map((item) => [item.key, item.connectionState]));
    assert.deepEqual(states, { 'custom-first': 'reauth', 'custom-second': 'healthy' });
    const all = await execute('health_check', { connectorId: '__custom__' });
    assert.equal(all.detail.items[0].configuredServers, 2);
    assert.equal(all.detail.items[0].connectionState, 'degraded');
  } finally { for (const dispose of host.disposers) await dispose(); }
});

for (const elapsed of [0, 100]) test(`#218 late discovery completion cannot overwrite a newer handshake failure (${elapsed} ms)`, async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  let hold = false;
  let denied = false;
  let entered;
  let release;
  const pending = new Promise((resolve) => { entered = resolve; });
  mockDiscoveryFetch(t, async (request) => {
    if (request.method === 'initialize' && denied) return new Response(null, { status: 401 });
    if (request.method === 'tools/list' && hold) {
      entered();
      await new Promise((resolve) => { release = resolve; });
    }
  });
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const execute = (name, input = {}) => host.tools.defs.get(`mcp_connector_${name}`).execute(input);
  const target = { connectorId: '__custom__', connectionKey: 'custom-review' };
  try {
    await apply(host.ctx, baseConfig());
    await execute('configure', { name: 'review', serverName: 'review', url: 'https://review.example/mcp' });
    await execute('tools_list', target);
    hold = true;
    const discovery = execute('tools_list', target);
    await pending;
    clock += elapsed;
    denied = true;
    await execute('health_check', target);
    release();
    assert.equal((await discovery).ok, true);
    assert.equal((await execute('status')).detail.items[0].connectionState, 'reauth');
    const connection = (await host.webCall('toolExplorer', { connectionKey: target.connectionKey })).detail.selectedConnections[0];
    assert.equal(connection.status, 'success');
    assert.equal(connection.diagnostic.state, 'reauth');
    assert.equal(connection.retryReason, 'auth', 'late discovery must not change the handshake retry plan');
    assert.equal(connection.nextDiscoveryAt, null);
  } finally { release?.(); for (const dispose of host.disposers) await dispose(); }
});

for (const [source, previousUrl, catalogUrl] of [
  ['default to custom', DEFAULT_CATALOG_URL, 'https://new-catalog.example.com/catalog.json'],
  ['custom to default', 'https://old-catalog.example.com/catalog.json', DEFAULT_CATALOG_URL],
  ['custom to custom', 'https://old-catalog.example.com/catalog.json', 'https://new-catalog.example.com/catalog.json'],
  ['legacy to default', undefined, DEFAULT_CATALOG_URL],
  ['legacy to custom', undefined, 'https://new-catalog.example.com/catalog.json'],
]) {
  for (const fresh of [true, false]) {
    test(`catalogUrl change (${source}, ${fresh ? 'fresh' : 'expired'}) fetches the new source without old entries or ETag (#219)`, async (t) => {
      const host = makePluginContext();
      const oldRecord = { key: 'remote', updatedAt: fresh ? Date.now() : 1, etag: 'old-etag', connectors: [catalogDescriptor('old-source')] };
      if (previousUrl !== undefined) oldRecord.catalogUrl = previousUrl;
      await host.tables.get('catalog').put('remote', oldRecord);
      const requests = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push({ url, etag: options.headers['If-None-Match'] });
        return new Response(JSON.stringify([catalogDescriptor('new-source')]), { headers: { etag: 'new-etag' } });
      });
      const { apply } = await import('../lib/index.js');
      try {
        await apply(host.ctx, baseConfig({ catalogUrl }));
        assert.deepEqual(requests, [{ url: catalogUrl, etag: undefined }]);
        const catalog = await host.tools.defs.get('mcp_connector_catalog').execute({});
        assert.ok(catalog.detail.items.some(item => item.id === 'new-source'));
        assert.ok(!catalog.detail.items.some(item => item.id === 'old-source'));
        const saved = await host.tables.get('catalog').get('remote');
        assert.equal(saved.catalogUrl, catalogUrl);
        assert.equal(saved.etag, 'new-etag');
      } finally { for (const dispose of host.disposers) await dispose(); }
    });
  }
}

for (const fresh of [true, false]) {
  test(`catalogUrl change does not expose ${fresh ? 'fresh' : 'expired'} old-source entries when the new source fails (#219)`, async (t) => {
    const host = makePluginContext();
    const record = { key: 'remote', updatedAt: fresh ? Date.now() : 1, catalogUrl: DEFAULT_CATALOG_URL, etag: 'old-etag', connectors: [catalogDescriptor('old-source')] };
    await host.tables.get('catalog').put('remote', record);
    const catalogUrl = 'https://new-catalog.example.com/catalog.json';
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push({ url, etag: options.headers['If-None-Match'] });
      throw new Error('new source offline');
    });
    const { apply } = await import('../lib/index.js');
    try {
      await apply(host.ctx, baseConfig({ catalogUrl }));
      assert.deepEqual(requests, [{ url: catalogUrl, etag: undefined }]);
      const catalog = await host.tools.defs.get('mcp_connector_catalog').execute({});
      assert.ok(!catalog.detail.items.some(item => item.id === 'old-source'));
      assert.ok(catalog.detail.items.some(item => item.id === 'qcc-company'));
      assert.equal(await host.tables.get('catalog').get('remote'), record, 'failed requests must not relabel the old source cache');
    } finally { for (const dispose of host.disposers) await dispose(); }
  });
}

test('catalog source survives storage validation, restart, and manual refresh (#219)', async (t) => {
  const host = makePluginContext();
  const catalogUrl = 'https://catalog.example.com/catalog.json';
  const table = host.tables.get('catalog');
  const put = table.put.bind(table);
  t.mock.method(table, 'put', (key, record) => put(key, catalogRecordSchema.parse(record)));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, etag: options.headers['If-None-Match'] });
    return new Response(JSON.stringify([catalogDescriptor(`source-${requests.length}`)]));
  });
  const { apply } = await import('../lib/index.js');
  const hosts = [host];
  try {
    await apply(host.ctx, baseConfig({ catalogUrl }));
    assert.equal((await table.get('remote')).catalogUrl, catalogUrl);
    for (const dispose of host.disposers.splice(0)) await dispose();
    const restarted = makePluginContext({ shared: host, withWeb: true });
    hosts.push(restarted);
    await apply(restarted.ctx, baseConfig({ catalogUrl }));
    assert.equal(requests.length, 1, 'same-source fresh cache must survive a restart without fetching');
    const catalog = await restarted.tools.defs.get('mcp_connector_catalog').execute({});
    assert.ok(catalog.detail.items.some(item => item.id === 'source-1'));
    assert.equal((await restarted.webCall('refreshCatalog')).ok, true);
    assert.equal((await table.get('remote')).catalogUrl, catalogUrl);
    assert.equal(requests.length, 2);
  } finally { for (const active of hosts) for (const dispose of active.disposers.splice(0)) await dispose(); }
});

test('fresh remote catalog cache skips startup fetch; manual refresh bypasses TTL (#219)', async (t) => {
  const host = makePluginContext({ withWeb: true });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('[]'); });
  await host.tables.get('catalog').put('remote', { catalogUrl: 'https://catalog.example.com/catalog.json', updatedAt: Date.now(), connectors: [] });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ catalogUrl: 'https://catalog.example.com/catalog.json' }));
    assert.equal(calls, 0);
    assert.equal((await host.webCall('refreshCatalog')).ok, true);
    assert.equal(calls, 1);
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('expired cache starts Host before network completes and 304 renews freshness (#219)', async (t) => {
  const host = makePluginContext();
  let release;
  const response = new Promise(resolve => { release = resolve; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls++;
    assert.equal(options.headers['If-None-Match'], 'cached-etag');
    return response;
  });
  await host.tables.get('catalog').put('remote', { catalogUrl: 'https://catalog.example.com/catalog.json', updatedAt: 1, etag: 'cached-etag', connectors: [] });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ catalogUrl: 'https://catalog.example.com/catalog.json' }));
    assert.ok(host.tools.defs.has('mcp_connector_health_check'));
    await waitFor(() => calls === 1);
    release(new Response(null, { status: 304 }));
    let saved;
    await waitFor(() => { host.tables.get('catalog').get('remote').then(value => { saved = value; }); return saved?.updatedAt > 1; });
    assert.equal(saved.etag, 'cached-etag');
    assert.equal(saved.catalogUrl, 'https://catalog.example.com/catalog.json');
  } finally { release(new Response(null, { status: 304 })); for (const dispose of host.disposers) await dispose(); }
});

test('disposing Host aborts stale catalog refresh without replacing cache (#219)', async (t) => {
  const host = makePluginContext();
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  await host.tables.get('catalog').put('remote', { catalogUrl: 'https://catalog.example.com/catalog.json', updatedAt: 1, connectors: [] });
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig({ catalogUrl: 'https://catalog.example.com/catalog.json' }));
  try { await waitFor(() => signal); }
  finally { for (const dispose of host.disposers) await dispose(); }
  assert.equal(signal.aborted, true);
  assert.equal((await host.tables.get('catalog').get('remote')).updatedAt, 1);
});

test('manual catalog refresh supersedes an older background response (#219)', async (t) => {
  const host = makePluginContext({ withWeb: true });
  let release;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return new Promise(resolve => { release = resolve; });
    return new Response('[]', { headers: { etag: 'manual' } });
  });
  await host.tables.get('catalog').put('remote', { catalogUrl: 'https://catalog.example.com/catalog.json', updatedAt: 1, connectors: [] });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ catalogUrl: 'https://catalog.example.com/catalog.json' }));
    await waitFor(() => release);
    assert.equal((await host.webCall('refreshCatalog')).ok, true);
    release(new Response('[]', { headers: { etag: 'obsolete' } }));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await host.tables.get('catalog').get('remote')).etag, 'manual');
  } finally { release?.(new Response('[]')); for (const dispose of host.disposers) await dispose(); }
});

test('failed stale catalog refresh preserves cached descriptors (#219)', async (t) => {
  const host = makePluginContext();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  await host.tables.get('catalog').put('remote', { catalogUrl: 'https://catalog.example.com/catalog.json', updatedAt: 1, connectors: [] });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ catalogUrl: 'https://catalog.example.com/catalog.json' }));
    await waitFor(() => host.logs.some(line => line.includes('catalog background refresh failed')));
    assert.equal((await host.tables.get('catalog').get('remote')).updatedAt, 1);
    assert.ok(host.tools.defs.has('mcp_connector_health_check'));
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('stdio first discovery becomes ready automatically without a manual recheck (#210)', { timeout: 15000 }, async () => {
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const descriptor = { id: 'startup-test', name: 'Startup test', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'startup-test', transport: 'stdio', command: 'node', args: ['server.js'] }] };
  try {
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    assert.equal((await host.webCall('connect', { connectorId: descriptor.id })).ok, true);
    await new Promise(resolve => setTimeout(resolve, 250));
    const pending = await host.webCall('toolsList', { connectorId: descriptor.id, cachedOnly: true });
    assert.equal(pending.detail.servers[0].pending, true);
    host.tools.register({ name: 'mcp__startup-test__search', description: 'Synthetic tool', parameters: {} });
    // Background registry reads work without an SSE client. No second spawn or tools/call.
    await new Promise(resolve => setTimeout(resolve, 10500));
    const ready = await host.webCall('toolsList', { connectorId: descriptor.id, cachedOnly: true });
    assert.equal(ready.detail.servers[0].ok, true);
    assert.equal(ready.detail.servers[0].pending, false);
    assert.equal(ready.detail.totalTools, 1);
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('精简工具配置保持旧默认；开启后仅两个入口且图形 API 仍可用（#161）', async () => {
  const { apply, Config } = await import('../lib/index.js');
  assert.equal(Config({}).compactManagementTools, false);
  assert.equal(Config({ compactManagementTools: true }).compactManagementTools, true);
  const { ctx, tools, webCall, disposers } = makePluginContext({ withWeb: true });
  try {
    await apply(ctx, baseConfig({ compactManagementTools: true }));
    assert.deepEqual([...tools.defs.keys()], ['mcp_connector_discover', 'mcp_connector_session_tools']);
    const status = await tools.defs.get('mcp_connector_discover').execute({ action: 'status' });
    assert.equal(status.ok, true);
    assert.equal((await webCall('status')).ok, true);
    const invalid = await webCall('configure', {});
    assert.equal(invalid.ok, false);
    assert.match(invalid.message, /name 必填/);
  } finally {
    for (const dispose of disposers) await dispose();
  }
  assert.equal(tools.defs.size, 0);
});

// Run the actual manual form handler through the Web route, including JSON
// serialization. Older panels may still send an empty string directly.
async function submitManualPanel(call, params) {
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  const method = html.match(/^    async submitConfig\([^]*?^    },/m)[0];
  const fields = {
    '#cfg-name': params.name, '#cfg-sname': params.serverName, '#cfg-transport': params.transport,
    '#cfg-command': params.command, '#cfg-url': params.url, '#cfg-auth': params.authMode,
  };
  return new Function('call', '$', `
    const t = x => x, selectedScopeParams = () => ({}), noop = () => {};
    const setModalBusy = noop, showModalError = noop, showToast = noop, closeModal = noop,
      markCommunityCtaEligible = noop, refresh = noop;
    return ({ ${method} }).submitConfig();
  `)(call, id => ({ value: fields[id] ?? '' }));
}

for (const transport of ['streamable-http', 'stdio']) {
  for (const [scenario, serverName, expected] of [
    ['empty', '', 'reports'], ['whitespace', '  \t ', 'reports'],
    ['explicit', ' Manual ', 'manual'], ['32 characters', 'x'.repeat(32), 'x'.repeat(32)],
    ['too long', 'x'.repeat(33), null], ['API omitted', undefined, 'reports'],
    ['API empty', '', 'reports'], ['API whitespace', '  \t ', 'reports'], ['API invalid type', false, null],
  ]) {
    test('manual serverName via ' + transport + ': ' + scenario, async t => {
      mockDiscoveryFetch(t, () => {});
      const host = oauthSessionHost(t);
      setOAuthOwner(host);
      const { apply } = await import('../lib/index.js');
      await apply(host.ctx, baseConfig({ __grantJournalDir: null }));
      const params = { name: 'Reports', serverName, transport, authMode: 'none',
        ...(transport === 'stdio' ? { command: 'node' } : { url: 'https://reports.example.test/mcp' }) };
      let result;
      if (scenario.startsWith('API')) result = await host.webCall('configure', params);
      else await submitManualPanel(async (method, input) => {
        assert.equal(method, 'configure');
        assert.equal(input.serverName, serverName.trim() || undefined);
        result = await host.webCall(method, input);
        return result;
      }, params);
      const rows = host.tables.get('connections');
      if (expected === null) {
        assert.equal(result.ok, false);
        assert.match(result.message, /serverName.*32/);
        assert.equal(host.loader.entries.size, 0);
        assert.equal([...rows.entries()].length, 0);
        return;
      }
      assert.equal(result.ok, true, result.message);
      assert.equal(result.detail.serverName, expected);
      assert.equal((await rows.get('custom-' + expected)).serverName, expected);
      assert.equal(host.loader.resolve('mcp-custom-' + expected).options.config.serverName, expected);
    });
  }
}

test('市场 stdio 本地覆盖：重连、快照恢复、停用保持及失败回滚（#146）', async () => {
  let failUpdate = false;
  const loaderHooks = { onUpdate: ({ patch }) => {
    if (failUpdate && patch.config?.args?.includes('synthetic-secret')) throw new Error('synthetic-secret');
  } };
  const { ctx, tools, tables, loader, webCall, disposers } = makePluginContext({ withWeb: true, loaderHooks });
  const { apply } = await import('../lib/index.js');
  const descriptor = { id: 'local-overlay', name: 'Overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'local-overlay', transport: 'stdio', command: 'node', args: ['server.js'], env: { BASE: 'original' } }] };
  try {
    await apply(ctx, baseConfig({ connectors: [descriptor] }));
    const connected = await webCall('connect', { connectorId: descriptor.id });
    assert.equal(connected.ok, true, connected.message);
    const key = 'local-overlay-main';
    const record = () => tables.get('connections').get(key);
    const entry = () => loader.entries.get(`mcp-${key}`);
    const first = await webCall('applyLocalOverrides', { key, json: JSON.stringify({ argsAppend: ['--safe'], env: { TOKEN: 'synthetic-secret' } }) });
    assert.equal(first.ok, true, first.message);
    assert.deepEqual(entry().options.config.args, ['server.js', '--safe']);
    assert.deepEqual((await record()).args, ['server.js']);
    const safe = await webCall('editableLocalOverrides', { key });
    assert.doesNotMatch(JSON.stringify(safe), /synthetic-secret/);
    assert.equal((await webCall('applyLocalOverrides', { key, json: safe.detail.json })).ok, true);
    tools.register({ name: 'mcp__local-overlay__search', description: 'Synthetic local tool', parameters: {} });
    assert.equal((await webCall('reconnect', { key })).ok, true);
    assert.deepEqual(entry().options.config.args, ['server.js', '--safe']);
    failUpdate = true;
    const failed = await webCall('applyLocalOverrides', { key, json: JSON.stringify({ argsAppend: ['synthetic-secret'] }) });
    assert.equal(failed.ok, false);
    assert.doesNotMatch(JSON.stringify(failed), /synthetic-secret/);
    assert.deepEqual(entry().options.config.args, ['server.js', '--safe']);
    assert.deepEqual((await record()).localOverrides.argsAppend, ['--safe']);
    failUpdate = false;
    assert.equal((await webCall('setEnabled', { key, enabled: false })).ok, true);
    assert.equal((await webCall('applyLocalOverrides', { key, json: '{"cwd":"/changed"}' })).ok, true);
    assert.equal((await record()).enabled, false);
    assert.equal(entry().disabled, true);
    assert.equal((await webCall('restoreSnapshot', { snapshotId: first.detail.snapshotId })).ok, true);
    assert.equal((await record()).localOverrides, undefined);
    assert.deepEqual(entry().options.config.args, ['server.js']);
    assert.equal((await webCall('applyLocalOverrides', { key, json: '{"argsAppend":["--again"]}' })).ok, true);
    assert.equal((await webCall('applyLocalOverrides', { key, reset: true })).ok, true);
    assert.equal((await record()).localOverrides, undefined);
    assert.deepEqual(entry().options.config.args, ['server.js']);
    assert.equal([...tools.defs.keys()].filter((name) => name.startsWith('mcp_connector_')).length, 25, 'no additional resident management tool');
  } finally { for (const dispose of disposers) await dispose(); }
});

function holdStartup(t) {
  // The real deadline is unref'ed. The fixture has no open transport.
  const keepAlive = setInterval(() => {}, 1000);
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  t.after(() => { resume(); clearInterval(keepAlive); });
  return { pending, resume };
}

for (const rejected of [false, true]) {
  test('session allowlist reconciles late create ' + (rejected ? 'failure' : 'success') + ' after timeout', { timeout: 10000 }, async t => {
    mockDiscoveryFetch(t, () => {});
    const { pending, resume } = holdStartup(t);
    const host = await allowlistFixture(t, { startupTimeoutMs: 1000 });
    const access = observeSessionAccess(host, host.agents[0]);
    const { loader, tools } = host;
    let unloading;
    t.mock.method(loader, 'create', async options => {
      // Cordis publishes the entry before startup, but its fiber only becomes
      // disposable later. Removing the entry too early can orphan the tool.
      const entry = { id: options.id, name: options.name, options };
      if (!rejected) loader.entries.set(entry.id, entry);
      await pending;
      if (rejected) loader.entries.set(entry.id, entry);
      const unregister = tools.register({ name: host.name, parameters: { type: 'object' } });
      entry.fiber = {
        uid: 1,
        dispose() {
          this.uid = null;
          return unloading ??= new Promise(resolve => setImmediate(resolve)).then(() => {
            access.sample('before unregister');
            unregister();
          });
        },
        async await() { await unloading; },
      };
      access.sample('registration');
      if (rejected) throw new Error('late failure after partial registration');
    });
    // Cordis remove() returns before the fiber's effects finish unloading.
    t.mock.method(loader, 'remove', id => {
      const entry = loader.resolve(id);
      loader.entries.delete(id);
      entry.fiber?.dispose();
    });
    const result = await host.install({ injectionMode: host.mode });
    assert.equal(result.ok, false);
    assert.equal(await host.record(), undefined);
    host.check();
    resume();
    await new Promise(resolve => setImmediate(resolve));
    await unloading;
    access.assertBlocked('registration');
    assert.equal(tools.defs.has(host.name), false, 'no orphaned tool after startup settles');
    assert.equal(loader.entries.has('mcp-' + host.key), false);
    assert.equal(await host.record(), undefined);
  });
}

test('session allowlist waits for actual client readiness and rolls back a failed fiber', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await allowlistFixture(t);
  const create = host.loader.create.bind(host.loader);
  let fail;
  const ready = new Promise((_, reject) => { fail = reject; });
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  t.mock.method(host.loader, 'create', async options => {
    await create(options);
    const fiber = {
      uid: 1,
      await() { started(); return ready; },
    };
    host.loader.resolve(options.id).fiber = fiber;
  });
  t.mock.method(host.loader, 'remove', id => {
    host.loader.resolve(id).fiber.uid = null;
    host.loader.entries.delete(id);
  });
  const install = host.install({ injectionMode: host.mode });
  await Promise.race([waiting, install.then(() => assert.fail('returned before client readiness'))]);
  assert.equal(await host.record(), undefined);
  host.check();
  fail(new Error('tool synchronization failed'));
  assert.equal((await install).ok, false);
  assert.equal(await host.record(), undefined);
  assert.equal(host.loader.entries.size, 0);
});

// The startup deadline is one second. Keep cleanup gated until after the
// response, with a generous watchdog so a regression cannot stall the suite.
async function expectStartupTimeout(request) {
  let timer;
  try {
    const result = await Promise.race([request, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('foreground request is waiting for Host cleanup')), 3000);
    })]);
    assert.equal(result.ok, false);
    assert.equal(result.detail?.kind, 'timeout', result.message);
    assert.equal(result.detail.cleanupPending, true);
    assert.match(result.message, /清理/);
  } finally {
    clearTimeout(timer);
  }
}

test('session allowlist bounds timeout rollback even when the removed startup fiber is still unloading', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await allowlistFixture(t, { startupTimeoutMs: 1000 });
  const { loader, tools, key, name } = host;
  const startup = holdStartup(t), cleanup = holdStartup(t);
  const create = loader.create.bind(loader);
  let removed = false;
  t.mock.method(loader, 'create', async options => {
    await create(options);
    loader.resolve(options.id).fiber = {
      uid: 1,
      await() { return this.uid === null ? cleanup.pending : startup.pending; },
    };
  }, { times: 1 });
  t.mock.method(loader, 'remove', id => {
    loader.resolve(id).fiber.uid = null;
    loader.entries.delete(id);
    removed = true;
    startup.resume();
  }, { times: 1 });
  await expectStartupTimeout(host.install({ injectionMode: host.mode }));
  assert.equal(removed, true);
  assert.equal(await host.record(), undefined);
  assert.equal(tools.defs.has(name), true, 'registration outlives unlink');
  host.check();
  // A second install may reuse the id while the detached fiber drains.
  const replacement = await host.install();
  assert.ok(replacement.ok, replacement.message);
  const next = loader.resolve('mcp-' + key);
  const rewrite = t.mock.method(loader, 'update');
  host.check();
  cleanup.resume();
  await waitFor(() => ![...host.agents[0].blocks].some(block => block.includes(name)));
  assert.equal(loader.resolve('mcp-' + key), next);
  assert.equal(rewrite.mock.callCount(), 0, 'old cleanup must not restart the replacement');
  host.check('private-a', 'private-b');
});

test('session allowlist keeps the guard after timeout when detached cleanup cannot be confirmed', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await allowlistFixture(t, { startupTimeoutMs: 1000 });
  const startup = holdStartup(t), cleanup = holdStartup(t);
  const create = host.loader.create.bind(host.loader);
  let detached = false;
  t.mock.method(host.loader, 'create', async options => {
    await create(options);
    host.loader.resolve(options.id).fiber = {
      uid: 1,
      async await() {
        if (!detached) return startup.pending;
        await cleanup.pending;
        throw new Error('still active');
      },
      async dispose() { throw new Error('cannot unregister'); },
    };
  });
  t.mock.method(host.loader, 'remove', id => {
    host.loader.entries.delete(id);
    detached = true;
    startup.resume();
  });
  await expectStartupTimeout(host.install({ injectionMode: host.mode }));
  host.check();
  cleanup.resume();
  await waitFor(() => host.logs.some(line => line.includes('late startup rollback')));
  assert.equal(await host.record(), undefined);
  assert.equal(host.tools.defs.has(host.name), true);
  host.check();
});

for (const source of ['import', 'snapshot']) {
  test('session allowlist bounds timeout rollback during a slow ' + source + ' update', async t => {
    mockDiscoveryFetch(t, () => {});
    const host = await installReports(t, { startupTimeoutMs: 1000 });
    await selectSession(host);
    const original = structuredClone(await host.record());
    const url = 'https://reports.example.test/replacement';
    const startup = holdStartup(t), rollback = holdStartup(t);
    const update = host.loader.update.bind(host.loader);
    let restoring = false;
    t.mock.method(host.loader, 'update', async (id, patch) => {
      if (patch.config?.url === url) {
        await update(id, patch);
        await startup.pending;
      } else {
        restoring = true;
        await rollback.pending;
        await update(id, patch);
      }
    });
    if (source === 'snapshot') {
      const snapshotId = 'restore-slow-client';
      await host.tables.get('snapshots').put(snapshotId, {
        key: snapshotId, reason: 'import', createdAt: Date.now(), updatedAt: Date.now(),
        targetKeys: [host.key], records: [{ ...original, url }], absentKeys: [],
      });
      await expectStartupTimeout(host.webCall('restoreSnapshot', { snapshotId }));
    } else {
      const json = JSON.stringify({ mcpServers: { reports: { url, injectionMode: host.mode } } });
      const [{ id, token, overwriteToken }] = (await host.webCall('previewJsonImport', { json })).detail.entries;
      await expectStartupTimeout(host.webCall('enableJsonImport', { json, selection: [{ id, token, overwriteToken }] }));
    }
    assert.ok(restoring);
    assert.deepEqual(await host.record(), original);
    host.check();
    // Both orders matter. Neither startup nor rollback alone can unmask the tool.
    const first = source === 'snapshot' ? rollback : startup;
    first.resume();
    await new Promise(resolve => setImmediate(resolve));
    host.check();
    startup.resume();
    rollback.resume();
    await waitFor(() => ![...host.agents[0].blocks].some(block => block.includes(host.name)));
    host.check('private-a');
    assert.equal(host.loader.resolve('mcp-' + host.key).options.config.url, original.url);
    assert.deepEqual(await host.record(), original);
  });
}

test('session allowlist bounds timeout rollback for earlier batch clients too', async t => {
  mockDiscoveryFetch(t, () => {});
  const startup = holdStartup(t), cleanup = holdStartup(t);
  const host = await allowlistFixture(t, { startupTimeoutMs: 1000 });
  const create = host.loader.create.bind(host.loader);
  const remove = host.loader.remove.bind(host.loader);
  let removing = false;
  t.mock.method(host.loader, 'create', async options => {
    await create(options);
    if (options.config.serverName === 'second') await startup.pending;
  });
  t.mock.method(host.loader, 'remove', async id => {
    if (id === 'mcp-' + host.key) {
      removing = true;
      await cleanup.pending;
    }
    return remove(id);
  });
  const json = JSON.stringify({ mcpServers: {
    // An earlier unrestricted client must not survive a failed mixed batch.
    reports: { url: 'https://reports.example.test/mcp', injectionMode: 'always' },
    second: { url: 'https://second.example.test/mcp', injectionMode: host.mode },
  } });
  await expectStartupTimeout(host.tools.defs.get('mcp_connector_import_json').execute({ json }));
  assert.ok(removing);
  assert.equal(await host.record(), undefined);
  startup.resume();
  await new Promise(resolve => setImmediate(resolve));
  host.check();
  cleanup.resume();
  await waitFor(() => !host.loader.entries.size && ![...host.agents[0].blocks].some(block => block.includes(host.name)));
  assert.equal([...host.tables.get('connections').entries()].length, 0);
});

test('session allowlist rebuilds the actual client after a delayed timeout rollback rejection', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t, { startupTimeoutMs: 1000 });
  await selectSession(host);
  const original = await host.record();
  const startup = holdStartup(t), rollback = holdStartup(t);
  const update = host.loader.update.bind(host.loader);
  const create = host.loader.create.bind(host.loader);
  let active = original.url;
  t.mock.method(host.loader, 'update', async (id, patch) => {
    const previous = host.loader.resolve(id).options.config;
    // Cordis assigns the options before its patch hook. A rejected hook
    // leaves the actual client untouched. Reapplying equal options is a no-op.
    await update(id, patch);
    if (previous.url === patch.config.url) return;
    if (patch.config.url === original.url) {
      await rollback.pending;
      throw new Error('restore hook failed');
    }
    active = patch.config.url;
    await startup.pending;
  });
  t.mock.method(host.loader, 'create', async options => {
    host.check();
    await create(options);
    active = options.config.url;
  });
  const url = 'https://reports.example.test/late';
  const json = JSON.stringify({ mcpServers: { reports: { url, injectionMode: host.mode } } });
  const [{ id, token, overwriteToken }] = (await host.webCall('previewJsonImport', { json })).detail.entries;
  await expectStartupTimeout(host.webCall('enableJsonImport', { json, selection: [{ id, token, overwriteToken }] }));
  startup.resume();
  assert.equal(host.loader.resolve('mcp-' + host.key).options.config.url, original.url);
  assert.equal(active, url);
  host.check();
  rollback.resume();
  await waitFor(() => ![...host.agents[0].blocks].some(block => block.includes(host.name)));
  assert.equal(active, original.url);
  host.check('private-a');
});

test('session allowlist reconciles late update failure after timeout', { timeout: 10000 }, async t => {
  mockDiscoveryFetch(t, () => {});
  const { pending, resume } = holdStartup(t);
  const host = await installReports(t, { startupTimeoutMs: 1000 });
  await selectSession(host);
  const original = structuredClone(await host.record());
  const access = observeSessionAccess(host, host.agents[0]);
  const url = 'https://reports.example.test/replacement';
  const update = host.loader.update.bind(host.loader);
  t.mock.method(host.loader, 'update', async (id, patch) => {
    if (patch.config?.url !== url) return update(id, patch);
    await pending;
    await update(id, patch);
    access.sample('partial update');
    throw new Error('late failure after changing the endpoint');
  });
  const json = JSON.stringify({ mcpServers: { reports: { url, injectionMode: host.mode } } });
  const [{ id, token, overwriteToken }] = (await host.webCall('previewJsonImport', { json })).detail.entries;
  const result = await host.webCall('enableJsonImport', { json, selection: [{ id, token, overwriteToken }] });
  assert.equal(result.ok, false);
  host.check();
  resume();
  await new Promise(resolve => setImmediate(resolve));
  access.assertBlocked('partial update');
  assert.equal(host.loader.resolve('mcp-' + host.key).options.config.url, original.url);
  assert.deepEqual(await host.record(), original);
  host.check('private-a');
});

for (const finalAction of ['disable', 'disconnect', 'edit']) {
  test(`超时启动迟到完成不能覆盖后续 ${finalAction}（#165）`, { timeout: 10000 }, async () => {
    // The production timeout is unref'ed; the fake Host has no process/socket
    // to keep older Node test runners alive while that deadline is pending.
    const keepAlive = setInterval(() => {}, 1000);
    let finish;
    let delayed = false;
    const pending = new Promise(resolve => { finish = resolve; });
    const host = makePluginContext({ withWeb: true, loaderHooks: {
      async onUpdate({ patch }) {
        if (!delayed && patch.config?.args?.includes('--slow')) {
          delayed = true;
          await pending;
        }
      },
    } });
    const { apply } = await import('../lib/index.js');
    const id = 'late-overlay';
    const key = `${id}-main`;
    const descriptor = { id, name: 'Late overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: id, transport: 'stdio', command: 'node', args: ['server.js'] }] };
    try {
      await apply(host.ctx, baseConfig({ connectors: [descriptor], startupTimeoutMs: 1000 }));
      assert.equal((await host.webCall('connect', { connectorId: id })).ok, true);
      const failed = await host.webCall('applyLocalOverrides', { key, json: '{"argsAppend":["--slow"]}' });
      assert.equal(failed.ok, false);
      const result = finalAction === 'disable'
        ? await host.webCall('setEnabled', { key, enabled: false })
        : finalAction === 'disconnect'
          ? await host.webCall('disconnect', { key })
          : await host.webCall('applyLocalOverrides', { key, json: '{"argsAppend":["--new"]}' });
      assert.equal(result.ok, true, result.message);
      finish();
      // Drain the resolved startup task and its queued reconciliation.
      await new Promise(resolve => setTimeout(resolve, 50));
      const record = await host.tables.get('connections').get(key);
      const entry = host.loader.entries.get(`mcp-${key}`);
      if (finalAction === 'disconnect') {
        assert.equal(record, undefined);
        assert.equal(entry, undefined);
      } else if (finalAction === 'disable') {
        assert.equal(record.enabled, false);
        assert.equal(entry.disabled, true);
      } else {
        assert.deepEqual(record.localOverrides.argsAppend, ['--new']);
        assert.deepEqual(entry.options.config.args, ['server.js', '--new']);
      }
    } finally { clearInterval(keepAlive); finish(); for (const dispose of host.disposers) await dispose(); }
  });
}

for (const finalAction of ['disable', 'disconnect']) {
  test(`首次 stdio 安装与本地覆盖编辑、${finalAction} 按请求顺序串行（#146）`, { timeout: 5000 }, async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    let creates = 0;
    const host = makePluginContext({ withWeb: true, loaderHooks: { onCreate: async () => {
      creates++;
      entered();
      await gate;
    } } });
    const { apply } = await import('../lib/index.js');
    const descriptor = { id: 'queued-overlay', name: 'Queued overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'queued-overlay', transport: 'stdio', command: 'node', args: ['server.js'] }] };
    const key = 'queued-overlay-main';
    try {
      await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
      const first = host.webCall('connect', { connectorId: descriptor.id, localOverrides: '{"argsAppend":["--first"]}' });
      await started;
      const second = host.webCall('connect', { connectorId: descriptor.id, localOverrides: '{"argsAppend":["--second"]}' });
      const edit = host.webCall('applyLocalOverrides', { key, json: '{"argsAppend":["--edited"]}' });
      const last = finalAction === 'disable'
        ? host.webCall('setEnabled', { key, enabled: false })
        : host.webCall('disconnect', { key });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(creates, 1, 'overlapping install must not start a second Host entry');
      release();
      for (const result of await Promise.all([first, second, edit, last])) assert.equal(result.ok, true, result.message);
      const record = await host.tables.get('connections').get(key);
      const entry = host.loader.entries.get(`mcp-${key}`);
      if (finalAction === 'disable') {
        assert.equal(record.enabled, false);
        assert.equal(entry.disabled, true);
        assert.deepEqual(record.localOverrides.argsAppend, ['--edited']);
        assert.deepEqual(entry.options.config.args, ['server.js', '--edited']);
      } else {
        assert.equal(record, undefined);
        assert.equal(entry, undefined);
      }
    } finally {
      release();
      for (const dispose of host.disposers) await dispose();
    }
  });
}

test('本地参数存储失败恢复旧记录和 Host，首次安装失败不残留（#146）', async () => {
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const descriptor = { id: 'storage-overlay', name: 'Storage overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'storage-overlay', transport: 'stdio', command: 'node', args: ['server.js'] }] };
  const table = host.tables.get('connections');
  const put = table.put.bind(table);
  table.put = async (key, record) => {
    if (record.localOverrides?.env?.FAIL === 'private-storage-value') throw new Error('private-storage-value');
    return put(key, record);
  };
  const json = '{"env":{"FAIL":"private-storage-value"}}';
  try {
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    const first = await host.webCall('connect', { connectorId: descriptor.id, localOverrides: json });
    assert.equal(first.ok, false);
    assert.doesNotMatch(JSON.stringify(first), /private-storage-value/);
    assert.equal([...table.entries()].length, 0);
    assert.equal(host.loader.entries.size, 0);
    assert.equal([...host.tables.get('snapshots').entries()].length, 0);
    assert.equal((await host.webCall('connect', { connectorId: descriptor.id, localOverrides: '{"argsAppend":["--safe"]}' })).ok, true);
    const key = 'storage-overlay-main';
    const snapshots = [...host.tables.get('snapshots').entries()].length;
    const failed = await host.webCall('applyLocalOverrides', { key, json });
    assert.equal(failed.ok, false);
    assert.doesNotMatch(JSON.stringify(failed), /private-storage-value/);
    assert.deepEqual((await table.get(key)).localOverrides, { argsAppend: ['--safe'] });
    assert.deepEqual(host.loader.entries.get(`mcp-${key}`).options.config.args, ['server.js', '--safe']);
    assert.equal([...host.tables.get('snapshots').entries()].length, snapshots);
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('持续存储失败保留恢复快照且不宣称回滚成功（#165）', async () => {
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const id = 'recovery-overlay';
  const key = `${id}-main`;
  const descriptor = { id, name: 'Recovery overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: id, transport: 'stdio', command: 'node', args: ['server.js'] }] };
  const table = host.tables.get('connections');
  const put = table.put.bind(table);
  let failWrites = false;
  table.put = async (...args) => {
    if (failWrites) throw new Error('private-storage-value');
    return put(...args);
  };
  try {
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    assert.equal((await host.webCall('connect', { connectorId: id, localOverrides: '{"argsAppend":["--safe"]}' })).ok, true);
    failWrites = true;
    const failed = await host.webCall('applyLocalOverrides', { key, json: '{"argsAppend":["--changed"]}' });
    assert.equal(failed.ok, false);
    assert.equal(failed.detail.recoveryRequired, true);
    assert.match(failed.message, /回滚未完成/);
    assert.doesNotMatch(JSON.stringify(failed), /private-storage-value|--safe|--changed/);
    const snapshot = await host.tables.get('snapshots').get(failed.detail.snapshotId);
    assert.deepEqual(snapshot.records[0].localOverrides.argsAppend, ['--safe']);
    failWrites = false;
    const restored = await host.webCall('restoreSnapshot', { snapshotId: failed.detail.snapshotId });
    assert.equal(restored.ok, true, restored.message);
    assert.deepEqual((await table.get(key)).localOverrides.argsAppend, ['--safe']);
    assert.deepEqual(host.loader.entries.get(`mcp-${key}`).options.config.args, ['server.js', '--safe']);
  } finally { failWrites = false; for (const dispose of host.disposers) await dispose(); }
});

test('本地参数持久化与回滚同时失败时不承诺未保存或恢复成功（#146）', async () => {
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const descriptor = { id: 'failed-rollback', name: 'Rollback failure', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'failed-rollback', transport: 'stdio', command: 'node', args: ['server.js'] }] };
  const table = host.tables.get('connections');
  const put = table.put.bind(table);
  table.put = async (key, record) => { await put(key, record); throw new Error('synthetic-private-storage-failure'); };
  table.delete = async () => { throw new Error('synthetic-private-rollback-failure'); };
  try {
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    const result = await host.webCall('connect', { connectorId: descriptor.id, localOverrides: '{"argsAppend":["--test"]}' });
    assert.equal(result.ok, false);
    assert.match(result.message, /已尝试恢复原配置.*检查本机 Host 日志与连接状态/);
    assert.doesNotMatch(JSON.stringify(result), /未保存|已恢复|synthetic-private/);
    assert.equal(host.loader.entries.size, 0, 'owned Host entry is still removed');
    assert.ok(await table.get('failed-rollback-main'), 'unrecoverable durable write is not misreported as absent');
    assert.match(host.logs.join('\n'), /storage rollback/);
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('本地参数重启恢复；停用连接不启动；市场授权变化阻止旧覆盖启动（#146）', async () => {
  const { apply } = await import('../lib/index.js');
  const descriptor = { id: 'restart-overlay', name: 'Restart overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'restart-overlay', transport: 'stdio', command: 'node', args: ['server.js'] }] };
  const key = 'restart-overlay-main';
  const first = makePluginContext({ withWeb: true });
  await apply(first.ctx, baseConfig({ connectors: [descriptor] }));
  try {
    assert.equal((await first.webCall('connect', { connectorId: descriptor.id, localOverrides: '{"argsAppend":["--safe"],"env":{"LOCAL":"test"},"cwd":"/tmp"}' })).ok, true);
  } finally { for (const dispose of first.disposers) await dispose(); }
  for (const mode of ['enabled', 'disabled', 'credential-bound']) {
    const table = first.tables.get('connections');
    await table.put(key, { ...await table.get(key), enabled: mode !== 'disabled' });
    const changed = structuredClone(descriptor);
    if (mode === 'credential-bound') {
      changed.auth = { mode: 'api-key', credentialFields: [{ key: 'apiKey', label: 'API Key', required: true, secret: true }] };
      changed.servers[0].credentialBindings = { TOKEN: 'apiKey' };
    }
    const restarted = makePluginContext({ shared: { tables: first.tables }, withWeb: true });
    try {
      await apply(restarted.ctx, baseConfig({ connectors: [changed] }));
      const entry = restarted.loader.entries.get(`mcp-${key}`);
      if (mode === 'enabled') {
        const args = entry.options.config.args;
        assert.match(args[0], /stdio-startup-guard\.js$/);
        assert.deepEqual(args.slice(args.indexOf('--') + 1), ['node', 'server.js', '--safe']);
        assert.equal(entry.options.config.env.LOCAL, 'test');
        assert.equal(entry.options.config.cwd, '/tmp');
      } else {
        assert.equal(entry, undefined, mode);
      }
      assert.deepEqual((await table.get(key)).localOverrides.argsAppend, ['--safe'], 'stored overlay preserved for recovery');
      if (mode === 'credential-bound') assert.match(restarted.logs.join('\n'), /不再允许本地参数覆盖/);
    } finally { for (const dispose of restarted.disposers) await dispose(); }
  }
});

test('首次市场连接前设置本地参数；失败不落库，修正可重试，授权配置拒绝覆盖（#146）', async () => {
  let starts = 0;
  const { ctx, loader, tables, webCall, disposers } = makePluginContext({ withWeb: true, loaderHooks: {
    onCreate: ({ config }) => {
      starts++;
      if (!config.args?.includes('--executablePath')) throw new Error('synthetic-private-startup');
    },
  } });
  const { apply } = await import('../lib/index.js');
  const connector = { id: 'first-overlay', name: 'First overlay', auth: { mode: 'none' }, servers: [{ serverKey: 'main', serverName: 'first-overlay', transport: 'stdio', command: 'node', args: ['server.js'] }] };
  const oauth = { id: 'oauth-overlay', name: 'OAuth', auth: { mode: 'oauth2-pkce' }, servers: [{ serverKey: 'main', serverName: 'oauth-overlay', url: 'https://example.com/mcp' }] };
  try {
    await apply(ctx, baseConfig({ connectors: [connector, oauth] }));
    const first = await webCall('connect', { connectorId: connector.id, localOverrides: '{"argsAppend":["--wrong"]}' });
    assert.equal(first.ok, false);
    assert.doesNotMatch(JSON.stringify(first), /synthetic-private-startup/);
    assert.equal([...tables.get('connections').entries()].length, 0);
    assert.equal([...tables.get('snapshots').entries()].length, 0);
    assert.equal(loader.entries.size, 0);
    const invalid = await webCall('connect', { connectorId: connector.id, localOverrides: '{"command":"other"}' });
    assert.equal(invalid.ok, false);
    assert.equal(starts, 1, 'invalid overrides rejected before starting');
    const denied = await webCall('connect', { connectorId: oauth.id, localOverrides: '{}' });
    assert.equal(denied.ok, false);
    assert.match(denied.message, /不可覆盖授权配置/);
    const result = await webCall('connect', { connectorId: connector.id, localOverrides: JSON.stringify({ argsAppend: ['--executablePath', 'C:\\Program Files\\Browser\\browser.exe'], env: { TEST: 'synthetic-value' } }) });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(loader.entries.get('mcp-first-overlay-main').options.config.args, ['server.js', '--executablePath', 'C:\\Program Files\\Browser\\browser.exe']);
    const record = await tables.get('connections').get('first-overlay-main');
    assert.deepEqual(record.args, ['server.js']);
    assert.equal(record.localOverrides.env.TEST, 'synthetic-value');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-value|Program Files/);
    assert.equal((await webCall('connect', { connectorId: connector.id })).ok, true);
    assert.deepEqual((await tables.get('connections').get('first-overlay-main')).localOverrides, record.localOverrides);
  } finally { for (const dispose of disposers) await dispose(); }
});

test('configure 无顶层 anyOf 时仍拒绝缺失参数且不创建连接、快照或 Host 服务（#89）', async () => {
  const { ctx, tools, tables, loader, disposers } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig());
    const before = JSON.stringify([...tables].map(([name, table]) => [name, [...table.entries()]]));
    for (const [args, message] of [
      [{}, /name 必填/],
      [{ name: 'Missing URL' }, /invalid url/],
      [{ name: 'Missing command', transport: 'stdio' }, /command 必填/],
      [{ connectorId: 'nonexistent-issue-89' }, /不存在/],
    ]) {
      const result = await tools.defs.get('mcp_connector_configure').execute(args);
      assert.equal(result.ok, false);
      assert.match(result.message, message);
      assert.equal(loader.entries.size, 0);
      assert.equal(JSON.stringify([...tables].map(([name, table]) => [name, [...table.entries()]])), before);
    }
  } finally { disposers.forEach((dispose) => dispose()); }
});

for (const compactManagementTools of [false, true]) {
  test(`会话搜索按当前工作区筛选，管理搜索保留可选范围 (compact=${compactManagementTools})`, async (t) => {
    mockDiscoveryFetch(t, () => {});
    const { ctx, tools, webCall, tables, disposers } = makePluginContext({ withWeb: true, workspaces: [
      { id: 'a', path: join(process.cwd(), 'a'), sessionIds: [] },
      { id: 'b', path: join(process.cwd(), 'b'), sessionIds: ['agent'] },
    ] });
    t.after(async () => { for (const dispose of disposers.reverse()) await dispose(); });
    const agent = { id: 'agent', session: {}, ctx: { tools: { restrict: () => () => {} } } };
    let cwd = join(process.cwd(), 'outside');
    ctx.workingDirectory = { get: () => cwd };
    tools.restrict = () => () => {};
    const inject = ctx.inject;
    ctx.inject = (deps, callback) => deps.includes('agents')
      ? callback({ agents: { list: () => [agent] }, effect: ctx.effect })
      : inject(deps, callback);
    const { apply } = await import('../lib/index.js');
    await apply(ctx, baseConfig({ compactManagementTools }));
    for (const name of ['always', 'project', 'shared']) {
      tools.register({ name: `mcp__${name}__probe_echo`, parameters: { type: 'object' } });
      const result = await webCall('configure', {
        name, serverName: name, url: `https://${name}.example/mcp`,
        injectionMode: name === 'always' ? 'always' : 'session',
        ...(name === 'project' ? { scope: 'project', workspaceId: 'b' } : {}),
      });
      assert.equal(result.ok, true, result.message);
    }
    await waitFor(() => [...tables.get('tool_catalog').entries()].length === 3);
    const session = tools.defs.get('mcp_connector_session_tools');
    const search = (args = {}) => session.execute({ action: 'search', query: 'probe_echo', ...args }, { agent });
    const servers = (result) => {
      assert.equal(result.ok, true, result.message);
      return result.detail.items.map((item) => item.serverName).sort();
    };

    const initial = await search();
    assert.deepEqual(servers(initial), ['shared']);
    assert.ok(initial.detail.items.every((item) => item.cached === true && item.hostObserved === true && item.activatable === true));
    assert.equal(initial.detail.session.hiddenCount, 1);
    cwd = join(process.cwd(), 'b');
    assert.deepEqual(servers(await search()), ['project', 'shared']);
    const target = { connectionKey: 'custom-project', publicNames: ['mcp__project__probe_echo'] };
    const preview = await session.execute({ action: 'preview-activate', ...target }, { agent });
    assert.equal(preview.ok, true, preview.message);
    const activated = await session.execute({
      action: 'activate', ...target, expectedRevision: preview.detail.baseRevision, confirmed: true,
    }, { agent });
    assert.equal(activated.ok, true, activated.message);

    cwd = join(process.cwd(), 'outside');
    const outside = await search();
    assert.equal(outside.detail.session.workspaceId, null);
    assert.deepEqual(servers(outside), ['shared']);
    assert.deepEqual(outside.detail.session.active, []);
    assert.equal(outside.detail.session.activeCount, 0);
    assert.equal(outside.detail.session.hiddenCount, 1);
    assert.deepEqual(servers(await search({ limit: 1 })), ['shared']);
    assert.deepEqual(await search({ connectionKey: 'custom-project' }), await search({ connectionKey: 'missing' }));
    const browse = (connectionKey) => session.execute({ action: 'search', connectionKey }, { agent });
    assert.deepEqual(await browse('custom-project'), await browse('missing'), '按 key 浏览不暴露隐藏连接的存在');
    const outsideStatus = await session.execute({ action: 'status' }, { agent });
    assert.equal(outsideStatus.detail.workspaceId, null);
    assert.deepEqual(outsideStatus.detail.connections.map((item) => item.connectionKey), ['custom-shared']);
    assert.deepEqual(outsideStatus.detail.active, []);
    assert.equal(outsideStatus.detail.hiddenCount, 1);

    const deactivate = (args) => session.execute({
      action: 'deactivate', expectedRevision: activated.detail.revision, ...args,
    }, { agent });
    const missing = await deactivate({ connectionKey: 'missing' });
    assert.equal(missing.ok, true, missing.message);
    assert.equal(missing.detail.changed, false);
    assert.equal(missing.detail.revision, activated.detail.revision);
    assert.deepEqual(await deactivate({ connectionKey: target.connectionKey }), missing);
    assert.deepEqual(await deactivate({}), missing, '清空时保留未知工作区下不可见的激活项');

    const manage = (args = {}) => compactManagementTools
      ? tools.defs.get('mcp_connector_discover').execute({ action: 'search', query: 'probe_echo', ...args }, { agent })
      : tools.defs.get('mcp_connector_tool_search').execute({ query: 'probe_echo', ...args }, { agent });
    assert.deepEqual(servers(await manage()), ['always', 'project', 'shared']);
    assert.deepEqual(servers(await manage({ workspaceId: 'a' })), ['always', 'shared']);
    assert.deepEqual(servers(await manage({ workspaceId: 'b' })), ['always', 'project', 'shared']);
    const detail = { toolName: 'probe_echo', connectionKey: target.connectionKey };
    assert.equal((await webCall('toolDetail', detail)).ok, true);
    assert.equal((await webCall('toolDetail', { ...detail, workspaceId: 'a' })).ok, false);

    cwd = join(process.cwd(), 'a');
    assert.deepEqual(servers(await search({ workspaceId: 'b' })), ['shared']);
    const byName = await deactivate({ publicNames: target.publicNames });
    assert.deepEqual(byName, await deactivate({ publicNames: ['mcp__missing__probe_echo'] }));
    assert.equal(byName.detail.changed, false);
    assert.equal(byName.detail.revision, activated.detail.revision);
    cwd = join(process.cwd(), 'b');
    assert.deepEqual((await search()).detail.session.active.map((item) => item.publicName), target.publicNames);
    const restoredStatus = await session.execute({ action: 'status' }, { agent });
    assert.deepEqual(restoredStatus.detail.active.map((item) => item.publicName), target.publicNames);
    assert.deepEqual(restoredStatus.detail.connections.map((item) => item.connectionKey).sort(), ['custom-project', 'custom-shared']);
    assert.deepEqual(restoredStatus.detail.active, activated.detail.active);
    const removed = await deactivate({ connectionKey: target.connectionKey });
    assert.equal(removed.detail.changed, true);
    assert.equal(removed.detail.revision, activated.detail.revision + 1);
    assert.equal(removed.detail.activeCount, 0);
  });
}

async function pagedSessionFixture(t, config = {}) {
  const names = Array.from({ length: 55 }, (_, i) => `lookup_${String(i).padStart(2, '0')}`);
  mockDiscoveryFetch(t, (request) => request.method === 'tools/list'
    ? Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) } })
    : undefined);
  const host = makePluginContext({ withWeb: true });
  t.after(async () => { for (const dispose of host.disposers.reverse()) await dispose(); });
  const agent = { id: 'pagination-agent', ctx: { tools: { restrict: () => () => {} } } };
  host.tools.restrict = () => () => {};
  const inject = host.ctx.inject;
  host.ctx.inject = (deps, callback) => deps.includes('agents')
    ? callback({ agents: { list: () => [agent] }, effect: host.ctx.effect })
    : inject(deps, callback);
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig(config));
  const configured = await host.webCall('configure', {
    name: 'Paged', serverName: 'paged', url: 'https://paged.example/mcp', injectionMode: 'session',
  });
  assert.equal(configured.ok, true, configured.message);
  await waitFor(() => [...host.tables.get('tool_catalog').entries()].some(([key, entry]) => key === 'custom-paged' && entry.tools?.length === 55));
  const session = host.tools.defs.get('mcp_connector_session_tools');
  return { session, agent, names };
}

test('仅凭连接 key 可分页浏览全部 55 个工具，最后一页没有续页 (#329)', async (t) => {
  const { session, agent, names } = await pagedSessionFixture(t);
  const seen = [];
  let offset = 0;
  for (let page = 0; page < 3; page += 1) {
    const args = { action: 'search', connectionKey: 'custom-paged', limit: 20, offset };
    const result = await session.execute(args, { agent });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.detail.total, 55);
    assert.equal(result.detail.offset, offset);
    assert.equal(result.detail.items.length, page === 2 ? 15 : 20);
    assert.ok(result.detail.items.every((item) => item.connectionKey === 'custom-paged'));
    seen.push(...result.detail.items.map((item) => item.name));
    assert.equal(result.detail.nextOffset, page === 2 ? null : offset + 20);
    const rendered = session.output.render(args, result).map((block) => block.text).join('\n');
    const summary = `连接 "custom-paged" 的缓存中共有 55 个工具，本页返回 ${result.detail.items.length} 个`;
    assert.ok(result.message.startsWith(summary), result.message);
    assert.equal(rendered.split('\n')[0], result.message);
    assert.match(rendered, new RegExp(`range=${offset + 1}-${offset + result.detail.items.length}.*total=55`));
    if (page < 2) {
      assert.match(rendered, new RegExp(`nextOffset=${offset + 20}`));
      assert.match(rendered, new RegExp(`设置 offset=${offset + 20}`));
      offset = result.detail.nextOffset;
    } else {
      assert.doesNotMatch(rendered, /nextOffset=/);
      assert.doesNotMatch(rendered, /继续浏览/);
    }
  }
  assert.equal(new Set(seen).size, 55);
  assert.deepEqual([...seen].sort(), [...names].sort());
});

test('精简模式的英文会话摘要区分缓存总数与本页数量，空页仍保留总数', async (t) => {
  const { session, agent } = await pagedSessionFixture(t, { compactManagementTools: true, locale: 'en' });
  for (const [offset, count] of [[0, 50], [50, 5], [55, 0]]) {
    const args = { action: 'search', connectionKey: 'custom-paged', limit: 50, offset };
    const result = await session.execute(args, { agent });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.detail.total, 55);
    assert.equal(result.detail.items.length, count);
    assert.equal(result.detail.unavailableCount, count);
    const summary = `Cached tools for connection "custom-paged" (55 total, ${count} on this page)`;
    assert.ok(result.message.startsWith(summary), result.message);
    const rendered = session.output.render(args, result).map((block) => block.text).join('\n');
    assert.equal(rendered.split('\n')[0], result.message);
  }
});

test('会话搜索只统计当前可见连接的待发现和失败服务', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockDiscoveryFetch(t, async (request) => {
    if (request.method === 'tools/list') {
      await gate;
      return new Response(null, { status: 503 });
    }
  });
  const { ctx, tools, disposers } = makePluginContext({ workspaces: [
    { id: 'project', sessionIds: ['member'] },
  ] });
  t.after(async () => {
    release();
    for (const dispose of disposers.reverse()) await dispose();
  });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());
  const configured = await tools.defs.get('mcp_connector_configure').execute({
    name: 'Scoped', serverName: 'scoped', url: 'https://scoped.example/mcp',
    injectionMode: 'session', scope: 'project', workspaceId: 'project',
  });
  assert.equal(configured.ok, true, configured.message);
  const search = async (id) => {
    const result = await tools.defs.get('mcp_connector_session_tools').execute(
      { action: 'search', query: 'probe' }, { agent: { id } });
    assert.equal(result.ok, true, result.message);
    return [result.detail.pendingServers, result.detail.failedServers];
  };
  const listing = tools.defs.get('mcp_connector_tools_list').execute({ connectorId: '__custom__' });
  assert.deepEqual(await search('member'), [1, 0]);
  assert.deepEqual(await search('outside'), [0, 0]);
  release();
  assert.equal((await listing).ok, false);
  assert.deepEqual(await search('member'), [0, 1]);
  assert.deepEqual(await search('outside'), [0, 0]);
  const management = await tools.defs.get('mcp_connector_tool_search').execute({ query: 'probe' });
  assert.equal(management.detail.failedServers, 1);
});

test('后台发现覆盖手动、JSON、目录连接，缓存隔离且断网恢复无需打开详情', { timeout: 15000 }, async () => {
  let offline = false;
  let generation = 1;
  const methods = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}');
    methods.push(request.method);
    if (offline) { res.writeHead(503); res.end(); return; }
    if (!request.id) { res.writeHead(202); res.end(); return; }
    const result = request.method === 'tools/list' ? { tools: [{
      name: `lookup_${generation}`, inputSchema: { type: 'object', properties: { default: { type: 'string', default: 'sensitive-test' } } },
    }] } : { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const plugin = makePluginContext({ workspaces: [
    { id: 'workspace-1', title: 'A', sessionIds: [] },
    { id: 'workspace-2', title: 'B', sessionIds: [] },
  ] });
  const { tools, tables, disposers } = plugin;
  const { apply } = await import('../lib/index.js');
  const connectors = [{ id: 'discovery-demo', name: 'Demo', auth: { mode: 'none' }, servers: [{ serverKey: 'one', serverName: 'catalog-demo', url }] }];
  const execute = (name, input) => tools.defs.get(`mcp_connector_${name}`).execute(input, { signal: new AbortController().signal });
  try {
    await apply(plugin.ctx, baseConfig({ connectors }));
    assert.equal((await execute('configure', { name: 'Manual', serverName: 'manual-demo', url, scope: 'project', workspaceId: 'workspace-1' })).ok, true);
    const scopeInput = { key: 'custom-manual-demo', mode: 'move', targetScope: 'project', targetWorkspaceIds: ['workspace-2', 'workspace-1', 'workspace-1'] };
    const scopePreview = await execute('scope', { ...scopeInput, action: 'preview' });
    assert.equal(scopePreview.ok, true, scopePreview.message);
    assert.deepEqual(scopePreview.detail.next.projects, ['workspace-1', 'workspace-2']);
    const badScope = await execute('scope', { ...scopeInput, action: 'apply', targetWorkspaceIds: ['workspace-1', 'missing'], expectedRevision: scopePreview.detail.baseRevision });
    assert.equal(badScope.ok, false);
    assert.match(badScope.message, /不存在/);
    const scopeApplied = await execute('scope', { ...scopeInput, action: 'apply', expectedRevision: scopePreview.detail.baseRevision });
    assert.equal(scopeApplied.ok, true, scopeApplied.message);
    assert.equal(scopeApplied.detail.connection.binding.global, false);
    assert.equal((await execute('import_json', { json: JSON.stringify({ mcpServers: { 'json-demo': { url } } }) })).ok, true);
    assert.equal((await execute('connect', { connectorId: 'discovery-demo' })).ok, true);
    await waitFor(() => [...tables.get('tool_catalog').entries()].length === 3);
    const search = await execute('tool_search', { query: 'lookup_1', workspaceId: 'workspace-1' });
    assert.equal(search.detail.items.length, 3);
    const secondWorkspace = await execute('tool_search', { query: 'lookup_1', workspaceId: 'workspace-2' });
    assert.equal(secondWorkspace.detail.items.length, 3);
    const other = await execute('tool_search', { query: 'lookup_1', workspaceId: 'workspace-other' });
    assert.equal(other.detail.items.length, 2);
    const custom = search.detail.items.find((item) => item.connectionKey === 'custom-manual-demo');
    assert.ok(custom);
    const detail = await execute('tool_detail', { toolName: 'lookup_1', connectionKey: custom.connectionKey, workspaceId: 'workspace-1' });
    assert.equal(detail.detail.tool.inputSchema.properties.default.type, 'string');
    assert.doesNotMatch(JSON.stringify(detail), /sensitive-test/);
    const denied = await execute('tools_list', { connectorId: custom.connectorId, connectionKey: custom.connectionKey, workspaceId: 'workspace-other' });
    assert.equal(denied.ok, false);
    offline = true;
    const failed = await execute('tools_list', { connectorId: custom.connectorId, connectionKey: custom.connectionKey, workspaceId: 'workspace-1' });
    assert.equal(failed.ok, false);
    assert.equal(failed.detail.servers[0].cached, true);
    assert.equal(failed.detail.servers[0].tools[0].name, 'lookup_1');
    offline = false; generation = 2;
    // A new connection does not bypass the failed server's backoff.
    assert.equal((await execute('configure', { name: 'Trigger', serverName: 'trigger', url })).ok, true);
    const recovered = await execute('tools_list', { connectorId: custom.connectorId, connectionKey: custom.connectionKey });
    assert.equal(recovered.ok, true);
    await waitFor(() => [...tables.get('tool_catalog').entries()].some(([key, entry]) => key === custom.connectionKey && entry.tools[0]?.name === 'lookup_2'));
    assert.equal((await execute('tool_search', { query: 'lookup_2', connectionKey: custom.connectionKey })).detail.items.length, 1);
    assert.ok(!methods.includes('tools/call'));
  } finally {
    disposers.forEach((dispose) => dispose());
    await new Promise((resolve) => server.close(resolve));
  }
});

test('同名工具参数增删改经真实 HTTP 发现更新缓存，失败不覆盖成功记录', { timeout: 15000 }, async () => {
  let offline = false;
  let inputSchema = { type: 'object', properties: { query: { type: 'string' } } };
  const methods = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}'); methods.push(request.method);
    if (offline) { res.writeHead(503); res.end(); return; }
    if (!request.id) { res.writeHead(202); res.end(); return; }
    const result = request.method === 'tools/list' ? { tools: [{ name: 'lookup', inputSchema }] }
      : { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'schema-fixture', version: '1' } };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const plugin = makePluginContext();
  const execute = (name, input) => plugin.tools.defs.get(`mcp_connector_${name}`).execute(input, { signal: new AbortController().signal });
  try {
    const { apply } = await import('../lib/index.js');
    await apply(plugin.ctx, baseConfig());
    assert.equal((await execute('configure', { name: 'Schema fixture', serverName: 'schema-fixture', url: `http://127.0.0.1:${server.address().port}/mcp` })).ok, true);
    await waitFor(() => [...plugin.tables.get('tool_catalog').entries()].length === 1);
    const detail = async () => (await execute('tool_detail', { connectionKey: 'custom-schema-fixture', toolName: 'lookup' })).detail.tool;
    const first = await detail();
    assert.deepEqual(first.inputSchema, inputSchema);
    const input = { connectorId: first.connectorId, connectionKey: first.connectionKey };
    for (const next of [inputSchema,
      { type: 'object', properties: { query: { type: 'string' }, page: { type: 'number' } } },
      { type: 'object', properties: { query: { type: 'string' } } },
      { type: 'object', properties: { query: { type: 'number' } }, required: ['query'] },
    ]) {
      inputSchema = next;
      assert.equal((await execute('tools_list', input)).ok, true);
      assert.deepEqual((await detail()).inputSchema, next);
    }
    const last = await detail();
    offline = true;
    const failed = await execute('tools_list', input);
    assert.equal(failed.ok, false);
    assert.equal(failed.detail.servers[0].cached, true);
    assert.deepEqual((await detail()).inputSchema, last.inputSchema);
    assert.equal((await detail()).observedAt, last.observedAt);
    offline = false;
    assert.equal((await execute('tools_list', input)).ok, true);
    inputSchema = { type: 'object', properties: { query: { type: 'string', default: 'private-schema-marker' } } };
    await execute('tools_list', input);
    assert.equal((await detail()).schemaTruncated, true);
    assert.doesNotMatch(JSON.stringify([...plugin.tables.get('tool_catalog').entries()]), /private-schema-marker/);
    assert.ok(!methods.includes('tools/call'));
  } finally {
    plugin.disposers.forEach((dispose) => dispose());
    await new Promise((resolve) => server.close(resolve));
  }
});

test('工具浏览 API：分页与筛选、无 Workspace 仅全局、只读搜索零请求、单连接动作与限流等待', { timeout: 15000 }, async () => {
  const requests = [];
  let limited = false;
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}'); requests.push({ path: req.url, method: request.method });
    if (limited && req.url === '/b') { res.writeHead(429, { 'retry-after': '600' }); res.end(); return; }
    if (!request.id) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: request.method === 'tools/list'
      ? { tools: Array.from({ length: 25 }, (_, i) => ({ name: `lookup_${i}`, description: 'demo', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } })) }
      : { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const { ctx, tools, tables, webCall, disposers } = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig());
    for (const name of ['a', 'b', 'c']) {
      const configured = await tools.defs.get('mcp_connector_configure').execute({ name, serverName: name, url: `${url}/${name}`,
        ...(name === 'a' ? { scope: 'project', workspaceId: 'workspace-1' } : {}) });
      assert.equal(configured.ok, true, configured.message);
    }
    await waitFor(() => [...tables.get('tool_catalog').entries()].length === 3);
    const before = requests.length;
    const all = await webCall('toolExplorer', {});
    assert.equal(all.detail.total, 50);
    assert.equal(all.detail.connections.length, 2);
    assert.equal((await webCall('toolExplorer', { workspaceId: 'workspace-1' })).detail.total, 75);
    assert.equal((await webCall('toolExplorer', { connectionKey: 'custom-b', serverName: 'b' })).detail.total, 25);
    assert.equal((await webCall('toolExplorer', { connectionKey: 'custom-b', serverName: 'c' })).detail.total, 0);
    const page = await webCall('toolExplorer', { query: 'lookup_1', limit: 1, offset: 1 });
    assert.equal(page.detail.items[0].name, 'lookup_1');
    assert.equal(page.detail.items[0].connection.connectionName, 'c');
    assert.equal((await webCall('toolExplorerDetail', { connectionKey: 'custom-a', toolName: 'lookup_1' })).ok, false);
    assert.equal((await webCall('toolExplorerAction', { connectionKey: 'custom-a', action: 'discover' })).ok, false);
    for (let i = 0; i < 20; i++) await webCall('toolExplorer', { query: 'lookup', status: 'success' });
    assert.equal(requests.length, before, '搜索、筛选、越权请求均不产生远端请求');
    const check = await webCall('toolExplorerAction', { connectionKey: 'custom-c', action: 'check' });
    assert.equal(check.ok, true, check.message);
    assert.ok(requests.slice(before).every((request) => request.path === '/c'));
    // #218: management health checks must honor exact keys and Workspace visibility.
    const health = tools.defs.get('mcp_connector_health_check');
    let checkpoint = requests.length;
    assert.equal((await health.execute({ connectionKey: 'custom-b' })).ok, true);
    assert.ok(requests.length > checkpoint);
    assert.ok(requests.slice(checkpoint).every(request => request.path === '/b'));
    checkpoint = requests.length;
    assert.equal((await health.execute({ connectionKey: 'custom-a' })).ok, false);
    assert.equal((await health.execute({ connectorId: 'wrong-id', connectionKey: 'custom-b' })).ok, false);
    assert.equal(requests.length, checkpoint);
    assert.equal((await health.execute({ workspaceId: 'workspace-other' })).ok, true);
    assert.ok(requests.slice(checkpoint).every(request => request.path !== '/a'));
    checkpoint = requests.length;
    assert.equal((await health.execute({ connectionKey: 'custom-a', workspaceId: 'workspace-1' })).ok, true);
    assert.ok(requests.slice(checkpoint).every(request => request.path === '/a'));
    limited = true;
    const failed = await tools.defs.get('mcp_connector_tools_list').execute({ connectorId: '__custom__', connectionKey: 'custom-b' });
    assert.equal(failed.ok, false);
    const status = await webCall('toolExplorer', { connectionKey: 'custom-b' });
    assert.equal(status.detail.selectedConnections[0].status, 'failed');
    assert.equal(status.detail.selectedConnections[0].retryReason, 'rate-limit');
    assert.ok(status.detail.selectedConnections[0].nextDiscoveryAt > Date.now() + 590_000);
    assert.equal(status.detail.total, 25, '限流时仍可搜索最后成功缓存');
    const count = requests.length;
    assert.equal((await webCall('toolExplorerAction', { connectionKey: 'custom-b', action: 'discover' })).ok, false);
    assert.equal((await webCall('toolExplorerAction', { connectionKey: 'custom-b', action: 'check' })).ok, false);
    assert.equal(requests.length, count);
    assert.ok(!requests.some((request) => request.method === 'tools/call'));
  } finally { disposers.forEach((dispose) => dispose()); await new Promise((resolve) => server.close(resolve)); }
});

for (const splitRegistry of [false, true]) {
  test(`自定义 stdio 在 Host 注册工具后自动入缓存，停用即不可搜索 (${splitRegistry ? 'alpha.3' : 'legacy'})`, async () => {
    const { ctx, tools, tables, disposers } = makePluginContext();
    if (splitRegistry) {
      delete tools.schemas;
      delete tools.definitions;
      tools.visible = () => tools.defs;
      tools.names = () => assert.fail('discovery should read the visible registrations');
    }
    const { apply } = await import('../lib/index.js');
    try {
      await apply(ctx, baseConfig());
      const configured = await tools.defs.get('mcp_connector_configure').execute({ name: 'Local', serverName: 'local-discovery', transport: 'stdio', command: 'node', args: ['server.js'] });
      assert.equal(configured.ok, true, configured.message);
      tools.register({ name: 'mcp__local-discovery__lookup', description: 'Lookup', parameters: { type: 'object', properties: { const: { type: 'string' } } } });
      await waitFor(() => [...tables.get('tool_catalog').entries()].length === 1);
      const result = await tools.defs.get('mcp_connector_tool_search').execute({ query: 'lookup', connectionKey: configured.detail.key });
      assert.equal(result.detail.items.length, 1);
      const toggle = tools.defs.get('mcp_connector_set_enabled');
      assert.ok(toggle);
      assert.equal((await toggle.execute({ key: configured.detail.key, enabled: false })).ok, true);
      assert.equal((await tools.defs.get('mcp_connector_tool_search').execute({ query: 'lookup', connectionKey: configured.detail.key })).detail.items.length, 0);
    } finally { disposers.forEach((dispose) => dispose()); }
  });
}

test('英文连接状态、切换和会话激活报告同一个 Host 兼容性原因', async () => {
  const { ctx, tools, disposers, webCall } = makePluginContext({ withWeb: true });
  delete tools.definitions;
  tools.restrict = () => () => {};
  const inject = ctx.inject;
  ctx.inject = (dependencies, callback) => {
    if (dependencies.includes('agents')) return callback({ agents: { list: () => [] }, effect: ctx.effect });
    return inject(dependencies, callback);
  };
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ locale: 'en' }));
    const configured = await tools.defs.get('mcp_connector_configure').execute({
      name: 'Local', serverName: 'local-session', transport: 'stdio', command: 'node', args: ['server.js'], injectionMode: 'session',
    });
    assert.equal(configured.ok, true, configured.message);
    const key = configured.detail.key;
    const status = await webCall('status');
    const { sessionInjectionIssue: issue, sessionInjectionMissingCapabilities } = status.detail.items.find((item) => item.key === key);
    assert.match(issue, /tool name API/);
    assert.match(issue, /Select Always inject/);
    assert.doesNotMatch(issue, /\p{Script=Han}|tools\.guard\(|Agent tools\.restrict\(/u);
    assert.deepEqual(sessionInjectionMissingCapabilities, status.detail.sessionInjection.missingCapabilities);
    assert.deepEqual(sessionInjectionMissingCapabilities, ['toolNames']);
    assert.equal(status.detail.sessionInjection.unavailableReason, issue);
    const statusTool = tools.defs.get('mcp_connector_status');
    assert.ok(statusTool.output.render({}, await statusTool.execute({}))[0].text.includes(issue));

    const activation = await tools.defs.get('mcp_connector_session_tools').execute({
      action: 'activate', connectionKey: key, publicNames: ['mcp__local-session__read'], expectedRevision: 0, confirmed: true,
    }, { agent: { id: 'agent' } });
    assert.equal(activation.ok, false);
    assert.ok(activation.message.includes(issue));
    const blocked = await webCall('setInjectionMode', { key, mode: 'session' });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.message.includes(issue));
    assert.equal((await webCall('setInjectionMode', { key, mode: 'always' })).ok, true);
  } finally { disposers.forEach((dispose) => dispose()); }
});

test('后台 tools/list 晚于断开返回时不复活已删除缓存', { timeout: 10000 }, async () => {
  let started = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}');
    if (!request.id) { res.writeHead(202); res.end(); return; }
    if (request.method === 'tools/list') { started = true; await gate; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: request.method === 'tools/list'
      ? { tools: [{ name: 'old_tool' }] }
      : { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { ctx, tools, tables, disposers } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig());
    const configured = await tools.defs.get('mcp_connector_configure').execute({ name: 'Race', url: `http://127.0.0.1:${server.address().port}/mcp` });
    assert.equal(configured.ok, true);
    await waitFor(() => started);
    assert.equal((await tools.defs.get('mcp_connector_disconnect').execute({ key: configured.detail.key }, { signal: new AbortController().signal })).ok, true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal([...tables.get('tool_catalog').entries()].length, 0);
    assert.equal((await tools.defs.get('mcp_connector_tool_search').execute({ query: 'old_tool' })).detail.items.length, 0);
  } finally {
    release(); disposers.forEach((dispose) => dispose());
    await new Promise((resolve) => server.close(resolve));
  }
});

function extractAuthorizeUrl(logs) {
  const line = logs.find((l) => l.includes('opening authorization page:'));
  return line.slice(line.indexOf('opening authorization page:') + 'opening authorization page:'.length).trim();
}

function extractAuthorizeUrls(logs) {
  return logs
    .filter((line) => line.includes('opening authorization page:'))
    .map((line) => line.slice(line.indexOf('opening authorization page:') + 'opening authorization page:'.length).trim());
}

async function autoApprove(logs) {
  const authorizeUrl = await waitFor(() => (logs.some((l) => l.includes('opening authorization page:')) ? extractAuthorizeUrl(logs) : null));
  await fetch(`${authorizeUrl}&auto=1`, { redirect: 'follow' });
}

async function autoApproveAt(logs, index) {
  const authorizeUrl = await waitFor(() => extractAuthorizeUrls(logs)[index]);
  await fetch(`${authorizeUrl}&auto=1`, { redirect: 'follow' });
}

/* ───────────────────────── tests ───────────────────────── */

async function startQccFixture(t, { callbackTimeoutMs = 5000, historyError } = {}) {
  const oauth = await createMockQccServer();
  t.after(() => oauth.close());
  const host = makePluginContext({ withWeb: true });
  t.after(() => host.disposers.forEach(dispose => dispose()));
  const historyUrl = 'https://agent.qcc.com/mcp/history/stream';
  const fixture = { ...host, historyError, historyLists: 0 };
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) !== historyUrl) return realFetch(url, options);
    const request = JSON.parse(options.body);
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (request.method === 'tools/list') {
      fixture.historyLists++;
      if (fixture.historyError) return Response.json({ jsonrpc: '2.0', id: request.id, error: { code: fixture.historyError, message: 'denied' } }, { status: 401 });
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result: request.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: {} } : { tools: [] } });
  });
  const connector = {
    id: 'qcc-company', name: 'QCC', auth: { mode: 'oauth2-pkce', issuer: oauth.base, clientName: 'Test QCC' },
    servers: ['company', 'risk', 'ipr', 'operation', 'executive', 'history'].map(serverKey => ({
      serverKey, serverName: 'qcc-' + serverKey, transport: 'streamable-http',
      url: serverKey === 'history' ? historyUrl : `${oauth.base}/mcp/${serverKey}/stream`,
    })),
  };
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig({ connectors: [connector], callbackTimeoutMs }));
  fixture.start = async () => (await host.webCall('startQccConnection', { scope: 'project', workspaceId: 'workspace-1' })).detail.id;
  fixture.until = async (id, stage) => {
    for (let i = 0; i < 300; i++) {
      const { detail } = await host.webCall('qccConnectionStatus', { id });
      if (detail.stage === stage) return detail.result;
      if (detail.stage === 'finished') assert.fail(detail.result.message);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Connection did not reach ' + stage);
  };
  return fixture;
}

test('QCC wait can be cancelled or expire; a fresh retry receives the callback and connects all services', async t => {
  const fixture = await startQccFixture(t, { callbackTimeoutMs: 500 });
  const first = await fixture.start();
  await fixture.until(first, 'waiting');
  await fixture.webCall('qccConnectionStatus', { id: first, cancel: true });
  assert.equal((await fixture.until(first, 'finished')).detail.kind, 'cancelled');
  const second = await fixture.start();
  assert.equal((await fixture.until(second, 'finished')).detail.kind, 'callback-timeout');
  assert.equal(fixture.loader.entries.size, 0);
  const third = await fixture.start();
  await fixture.until(third, 'waiting');
  const authorize = extractAuthorizeUrls(fixture.logs).at(-1);
  const callback = new URL(authorize).searchParams.get('redirect_uri');
  assert.equal((await fetch(callback + '?code=unused&state=wrong')).status, 400);
  const receipt = await fetch(authorize + '&auto=1');
  assert.match(await receipt.text(), /已收到授权结果/);
  const result = await fixture.until(third, 'finished');
  assert.deepEqual(result.detail.qccServices, { history: 'available', count: 6 });
});

test('explicit QCC history denial keeps five services; rechecking only adds history in the selected workspace', async t => {
  const fixture = await startQccFixture(t, { historyError: 300012 });
  const id = await fixture.start();
  await fixture.until(id, 'waiting');
  await autoApprove(fixture.logs);
  assert.deepEqual((await fixture.until(id, 'finished')).detail.qccServices, { history: 'denied', count: 5 });
  assert.equal(fixture.loader.entries.has('mcp-qcc-company-history'), false);
  assert.equal((await fixture.webCall('recheckQccHistory')).detail.available, false);
  fixture.historyError = undefined;
  assert.equal((await fixture.webCall('recheckQccHistory')).detail.available, true);
  assert.ok(fixture.loader.entries.has('mcp-qcc-company-history'));
  const status = await fixture.webCall('status');
  const history = status.detail.items.find(item => item.key === 'qcc-company-history');
  assert.deepEqual(history.scope.targets, [{ scope: 'project', workspaceId: 'workspace-1' }]);
});

test('a different QCC 401 does not downgrade to historical entitlement denial', async t => {
  const fixture = await startQccFixture(t, { historyError: 300001 });
  const id = await fixture.start();
  await fixture.until(id, 'waiting');
  await autoApprove(fixture.logs);
  const result = await fixture.until(id, 'finished');
  assert.equal(result.ok, false);
  assert.equal(result.detail?.qccServices, undefined);
  assert.equal(fixture.loader.entries.has('mcp-qcc-company-company'), false);
});

test('OAuth 一键连接：授权 → 挂载 mcp-client 条目 → 状态', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company', 'risk'] });
  const { ctx, loader, tools, logs } = makePluginContext();
  const { apply, Config } = await import('../lib/index.js');

  const connector = {
    id: 'acme',
    name: 'ACME 演示',
    category: '开发工具',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'test-client', grantSharing: 'issuer' },
    servers: [
      { serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'acme-company', transport: 'streamable-http', headers: {} },
      { serverKey: 'risk', url: `${oauth.base}/mcp/risk/stream`, serverName: 'acme-risk', transport: 'streamable-http', headers: {} },
    ],
  };

  await apply(ctx, baseConfig({ connectors: [connector] }));
  const connectTool = tools.defs.get('mcp_connector_connect');
  assert.ok(connectTool, 'connect tool registered');

  const promise = connectTool.execute({
    connectorId: 'acme', scope: 'project', workspaceId: 'workspace-1',
  }, { signal: undefined });
  await autoApprove(logs);
  const result = await promise;

  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.detail.keys.sort(), ['acme-company', 'acme-risk']);

  const e1 = loader.entries.get('mcp-acme-company');
  const e2 = loader.entries.get('mcp-acme-risk');
  assert.ok(e1 && e2, '两个受管条目已创建');
  assert.match(e1.options.config.headers.Authorization, /^Bearer /);
  assert.equal(e1.options.config.serverName, 'acme-company');

  const status = await tools.defs.get('mcp_connector_status').execute({});
  assert.equal(status.ok, true);
  assert.equal(status.detail.items.length, 2);
  assert.equal(status.detail.items[0].authMode, 'oauth');
  assert.ok(status.detail.items.every((item) => item.scope.binding.projects[0] === 'workspace-1'));

  const reauthorized = await connectTool.execute({ connectorId: 'acme' }, { signal: undefined });
  assert.equal(reauthorized.ok, true, reauthorized.message);
  const statusAfterReauthorize = await tools.defs.get('mcp_connector_status').execute({ workspaceId: 'workspace-1' });
  assert.ok(statusAfterReauthorize.detail.items.every((item) => item.scope.binding.global === false));
  assert.ok(statusAfterReauthorize.detail.items.every((item) => item.scope.binding.projects[0] === 'workspace-1'), '旧客户端重新授权不得把 project 范围静默提升为 global');

  const snapshotTool = tools.defs.get('mcp_connector_snapshot');
  const preview = await snapshotTool.execute({ action: 'preview', snapshotId: result.detail.snapshotId });
  assert.equal(preview.ok, true);
  assert.equal(preview.detail.oauthRemovalCount, 2);
  const restored = await snapshotTool.execute({ action: 'restore', snapshotId: result.detail.snapshotId });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(restored.detail.retiredGrantCount, 1);
  assert.equal(loader.entries.size, 0);
  assert.equal(oauth.state.revokedRefresh.size, 1, '恢复到连接前状态会撤销不再共享的 OAuth Grant');

  await oauth.close();
});

test('HTTP OAuth 用 oauthResource 解耦查询参数：authorizedResources 保持规范值（刷新不得带 ?tools=）', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['document'] });
  const canonical = `${oauth.base}/mcp/document/stream`;
  const queryUrl = `${canonical}?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_run`;
  const connector = {
    id: 'exa-like',
    name: 'Exa 同构卡片',
    category: '调研分析',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'exa-client', grantSharing: 'connector' },
    servers: [{
      serverKey: 'search',
      url: queryUrl,
      oauthResource: canonical,
      serverName: 'exa-like-search',
      transport: 'streamable-http',
      headers: { Accept: 'application/json, text/event-stream' },
    }],
  };
  const { ctx, loader, tools, tables, logs } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const pending = tools.defs.get('mcp_connector_connect').execute({ connectorId: connector.id }, { signal: undefined });
    await autoApprove(logs);
    const connected = await pending;
    assert.equal(connected.ok, true, connected.message);
    assert.deepEqual(connected.detail.keys, ['exa-like-search']);

    const entry = loader.entries.get('mcp-exa-like-search').options.config;
    assert.equal(entry.url, queryUrl, '真实请求 URL 必须保留 ?tools=，否则高级检索与 Agent 不会暴露');
    assert.equal(entry.headers.Accept, 'application/json, text/event-stream');
    assert.match(entry.headers.Authorization, /^Bearer /);

    const grants = [...tables.get('grants').entries()];
    assert.equal(grants.length, 1);
    assert.deepEqual(grants[0][1].authorizedResources, [canonical],
      'OAuth 资源标识与刷新参数必须使用规范值：带查询串会让 AS 按 invalid_target 拒绝续期');

    const persisted = await tables.get('connections').get('exa-like-search');
    assert.equal(persisted.url, queryUrl);
    assert.equal(persisted.oauthResource, canonical);
  } finally {
    await oauth.close();
  }
});

test('未声明 oauthResource 时带查询串的 OAuth Server 会把查询串写进 authorizedResources（E1 前的旧行为）', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['document'] });
  const canonical = `${oauth.base}/mcp/document/stream`;
  const queryUrl = `${canonical}?tools=web_search_exa,agent_run`;
  const connector = {
    id: 'exa-legacy',
    name: 'Exa 旧行为',
    category: '调研分析',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'exa-legacy-client' },
    servers: [{ serverKey: 'search', url: queryUrl, serverName: 'exa-legacy-search', transport: 'streamable-http' }],
  };
  const { ctx, tools, tables, logs } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const pending = tools.defs.get('mcp_connector_connect').execute({ connectorId: connector.id }, { signal: undefined });
    await autoApprove(logs);
    const connected = await pending;
    assert.equal(connected.ok, true, connected.message);
    const grants = [...tables.get('grants').entries()];
    assert.deepEqual(grants[0][1].authorizedResources, [queryUrl],
      '这是 E1 要消除的行为：刷新时会把 ?tools= 当作 resource 发送');
  } finally {
    await oauth.close();
  }
});

test('OAuth 一键授权同时挂载远程 HTTP 与本地 stdio，Token 仅在运行时注入', { timeout: 30000 }, async t => {
  const oauth = await createMockQccServer({ tokenResources: ['document'] });
  const connector = {
    id: 'document-oauth', name: '智能文档解析',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'document-client' },
    servers: [
      { serverKey: 'document', url: `${oauth.base}/mcp/document/stream`, serverName: 'document-remote', transport: 'streamable-http' },
      {
        serverKey: 'document-local', serverName: 'document-local', transport: 'stdio',
        command: 'npx', args: ['-y', 'document-mcp'],
        oauthResource: `${oauth.base}/mcp/document/stream`, oauthTokenEnv: 'DOCUMENT_AUTHORIZATION',
      },
    ],
  };
  const { ctx, loader, tools, tables, logs, disposers } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const started = t.mock.method(globalThis, 'setInterval');
  const cleared = t.mock.method(globalThis, 'clearInterval');
  try {
    const now = Date.now();
    await tables.get('connections').put('document-oauth-document', {
      key: 'document-oauth-document', connectorId: connector.id, kind: 'manual', name: connector.name,
      serverKey: 'document', transport: 'streamable-http', url: `${oauth.base}/mcp/document/stream`,
      serverName: 'document-remote', headers: {},
      auth: { mode: 'api-key', apiKeyHeader: 'Authorization', apiKeyValue: 'Bearer legacy-api-key' },
      enabled: true, createdAt: now, updatedAt: now,
    });
    await apply(ctx, baseConfig({ connectors: [connector] }));
    started.mock.restore();
    const promise = tools.defs.get('mcp_connector_connect').execute({ connectorId: connector.id }, { signal: undefined });
    await autoApprove(logs);
    const result = await promise;
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.detail.keys.sort(), ['document-oauth-document', 'document-oauth-document-local']);

    const remote = loader.entries.get('mcp-document-oauth-document').options.config;
    const local = loader.entries.get('mcp-document-oauth-document-local').options.config;
    assert.match(remote.headers.Authorization, /^Bearer /);
    assert.equal(local.transport, 'stdio');
    assert.match(local.env.DOCUMENT_AUTHORIZATION, /^Bearer /);
    assert.equal(local.env.DOCUMENT_AUTHORIZATION.slice(7), remote.headers.Authorization.slice(7));

    const persistedLocal = await tables.get('connections').get('document-oauth-document-local');
    const persistedRemote = await tables.get('connections').get('document-oauth-document');
    assert.equal(persistedLocal.oauthResource, connector.servers[0].url);
    assert.equal(persistedRemote.oauthResource, connector.servers[0].url);
    assert.equal(persistedLocal.env.DOCUMENT_AUTHORIZATION, undefined);
    assert.equal(persistedLocal.oauthTokenEnv, 'DOCUMENT_AUTHORIZATION');
    assert.deepEqual(persistedLocal.auth, { mode: 'oauth', grantKey: result.detail.grantKey });
    assert.deepEqual(persistedRemote.auth, { mode: 'oauth', grantKey: result.detail.grantKey });
    const catalog = await tools.defs.get('mcp_connector_catalog').execute({ keyword: connector.id });
    const status = await tools.defs.get('mcp_connector_status').execute({});
    const runtimeToken = remote.headers.Authorization.slice(7);
    assert.doesNotMatch(JSON.stringify({ result, persistedLocal, persistedRemote, catalog, status, logs }), new RegExp(runtimeToken));
    assert.doesNotMatch(JSON.stringify({ result, persistedLocal, persistedRemote, catalog, status, logs }), /legacy-api-key/);
  } finally {
    try {
      for (const dispose of disposers.splice(0).reverse()) await dispose();
    } finally {
      await oauth.close();
    }
  }

  await t.test('混合 OAuth 测试宿主退出后不遗留工具发现轮询', () => {
    // A later test can advance Date.now() and capture this Host's probes in its fetch mock.
    assert.ok(started.mock.calls.length > 0, 'expected a discovery interval during startup');
    for (const { result: timer } of started.mock.calls) {
      assert.ok(cleared.mock.calls.some(call => call.arguments[0] === timer), 'discovery interval still active');
    }
  });
});

test('OAuth DCR 403 明确识别客户端准入阶段，不误导用户重试浏览器授权', { timeout: 15000 }, async () => {
  const oauth = await createMockQccServer({ registrationFailureStatus: 403 });
  const { ctx, tools, logs } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const connector = {
    id: 'oauth-dcr-forbidden',
    name: 'OAuth 准入测试',
    category: '开发工具',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'unapproved-client' },
    servers: [{
      serverKey: 'company',
      url: `${oauth.base}/mcp/company/stream`,
      serverName: 'oauth-dcr-forbidden',
      transport: 'streamable-http',
      headers: {},
    }],
  };

  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const result = await tools.defs.get('mcp_connector_connect').execute(
      { connectorId: connector.id },
      { signal: undefined },
    );
    assert.equal(result.ok, false);
    assert.equal(result.detail.kind, 'oauth-client-registration-rejected');
    assert.equal(result.detail.stage, 'client-registration');
    assert.equal(result.detail.code, 'oauth-dcr-forbidden');
    assert.equal(result.detail.httpStatus, 403);
    assert.match(result.message, /客户端注册被服务商拒绝/);
    assert.match(result.message, /尚未进入浏览器授权/);
    assert.doesNotMatch(JSON.stringify({ result, logs }), /client is not on the approved catalog/);
    assert.equal(logs.some((line) => line.includes('opening authorization page:')), false);
  } finally {
    await oauth.close();
  }
});

test('OAuth DCR client_secret_post/basic：换取、刷新和撤销均使用动态客户端密钥且不对外泄露', { timeout: 30000 }, async () => {
  for (const tokenEndpointAuthMethod of ['client_secret_post', 'client_secret_basic']) {
    const oauth = await createMockQccServer({
      tokenResources: ['company'],
      tokenEndpointAuthMethod,
    });
    const { ctx, tools, logs, tables } = makePluginContext();
    const { apply } = await import('../lib/index.js');
    const connector = {
      id: `oauth-${tokenEndpointAuthMethod}`,
      name: `OAuth ${tokenEndpointAuthMethod}`,
      category: '开发工具',
      auth: {
        mode: 'oauth2-pkce',
        issuer: oauth.base,
        scope: 'mcp:tools',
        clientName: 'dcr-secret-test',
        tokenEndpointAuthMethod,
      },
      servers: [{
        serverKey: 'company',
        url: `${oauth.base}/mcp/company/stream`,
        serverName: `oauth-${tokenEndpointAuthMethod}`,
        transport: 'streamable-http',
        headers: {},
      }],
    };

    try {
      await apply(ctx, baseConfig({ connectors: [connector] }));
      const pending = tools.defs.get('mcp_connector_connect').execute({ connectorId: connector.id }, { signal: undefined });
      await autoApprove(logs);
      const connected = await pending;
      assert.equal(connected.ok, true, connected.message);

      const grants = [...tables.get('grants').entries()];
      assert.equal(grants.length, 1);
      assert.equal(grants[0][1].clientSecret, oauth.state.clientSecret);
      assert.equal(grants[0][1].tokenEndpointAuthMethod, tokenEndpointAuthMethod);

      const catalog = await tools.defs.get('mcp_connector_catalog').execute({ keyword: connector.id });
      const status = await tools.defs.get('mcp_connector_status').execute({});
      const publicOutput = JSON.stringify({ connected, catalog, status, logs });
      assert.doesNotMatch(publicOutput, new RegExp(oauth.state.clientSecret));

      const { discoverServerMetadata, refreshAccessToken } = await import('../lib/oauth.js');
      const metadata = await discoverServerMetadata(oauth.base, 5000);
      const refreshed = await refreshAccessToken(metadata.tokenEndpoint, {
        clientId: grants[0][1].clientId,
        clientSecret: grants[0][1].clientSecret,
        tokenEndpointAuthMethod: grants[0][1].tokenEndpointAuthMethod,
        refreshToken: grants[0][1].refreshToken,
        resource: grants[0][1].authorizedResources[0],
        scope: grants[0][1].scope,
        timeoutMs: 5000,
      });
      assert.ok(refreshed.accessToken.length > 0);
      assert.equal(oauth.state.refreshCount, 1);

      const disconnected = await tools.defs.get('mcp_connector_disconnect').execute({ key: `${connector.id}-company` }, { signal: undefined });
      assert.equal(disconnected.ok, true, disconnected.message);
      assert.ok(oauth.state.clientAuthMethods.length >= 3, '应至少覆盖 code exchange、refresh、revoke');
      assert.ok(oauth.state.clientAuthMethods.every((method) => method === tokenEndpointAuthMethod));
    } finally {
      await oauth.close();
    }
  }
});

test('同一连接器并发点击 OAuth 连接时只发起一次授权', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company'] });
  const { ctx, tools, logs, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const connector = {
    id: 'oauth-concurrent',
    name: '并发授权演示',
    category: '开发工具',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'test-client' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'oauth-concurrent-company', transport: 'streamable-http', headers: {} }],
  };

  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const connect = tools.defs.get('mcp_connector_connect');
    const first = connect.execute({ connectorId: connector.id }, { signal: undefined });
    const second = connect.execute({ connectorId: connector.id }, { signal: undefined });
    await autoApproveAt(logs, 0);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(firstResult.ok, true, firstResult.message);
    assert.equal(secondResult.ok, true, secondResult.message);
    assert.equal(firstResult.detail.grantKey, secondResult.detail.grantKey);
    assert.equal(extractAuthorizeUrls(logs).length, 1, '只应打开一个授权页面');
    assert.equal([...tables.get('grants').entries()].length, 1, '只应保存一组 grant');
  } finally {
    await oauth.close();
  }
});

test('grantSharing=issuer：第二张同 issuer 卡片复用首张授权，不再打开授权页', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company', 'risk'] });
  const { ctx, tools, logs, tables, loader } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const sharedAuth = {
    mode: 'oauth2-pkce',
    issuer: oauth.base,
    scope: 'mcp:tools',
    clientName: 'shared-grant-test',
    grantSharing: 'issuer',
  };
  const connectors = [
    {
      id: 'shared-company', name: '共享企业数据', auth: sharedAuth,
      servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'shared-company', transport: 'streamable-http', headers: {} }],
    },
    {
      id: 'shared-risk', name: '共享风险数据', auth: sharedAuth,
      servers: [{ serverKey: 'risk', url: `${oauth.base}/mcp/risk/stream`, serverName: 'shared-risk', transport: 'streamable-http', headers: {} }],
    },
  ];

  try {
    await apply(ctx, baseConfig({ connectors }));
    const connect = tools.defs.get('mcp_connector_connect');
    const first = connect.execute({ connectorId: 'shared-company' }, { signal: undefined });
    await autoApproveAt(logs, 0);
    const firstResult = await first;
    assert.equal(firstResult.ok, true, firstResult.message);
    assert.ok(loader.entries.has('mcp-shared-company-company'));
    assert.equal(loader.entries.has('mcp-shared-risk-risk'), false, '首次只启用用户点击的卡片');

    const secondResult = await connect.execute({ connectorId: 'shared-risk' }, { signal: undefined });
    assert.equal(secondResult.ok, true, secondResult.message);
    assert.equal(secondResult.detail.reusedGrant, true);
    assert.ok(loader.entries.has('mcp-shared-risk-risk'));
    assert.equal(extractAuthorizeUrls(logs).length, 1, '第二张卡片不得再次弹 OAuth 页面');
    assert.equal(oauth.state.registrationCount, 1, '同 issuer 只注册一个动态客户端');

    const grants = [...tables.get('grants').entries()];
    assert.equal(grants.length, 1);
    assert.deepEqual(grants[0][1].connectorIds.sort(), ['shared-company', 'shared-risk']);
    assert.deepEqual(grants[0][1].authorizedResources.sort(), [
      `${oauth.base}/mcp/company/stream`,
      `${oauth.base}/mcp/risk/stream`,
    ].sort());
  } finally {
    await oauth.close();
  }
});

test('grantSharing=issuer：不同卡片并发连接也只发起一次授权', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company', 'risk'] });
  const { ctx, tools, logs, loader } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const auth = { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'shared-concurrent', grantSharing: 'issuer' };
  const connectors = [
    { id: 'concurrent-company', name: '并发企业', auth, servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'concurrent-company', transport: 'streamable-http', headers: {} }] },
    { id: 'concurrent-risk', name: '并发风险', auth, servers: [{ serverKey: 'risk', url: `${oauth.base}/mcp/risk/stream`, serverName: 'concurrent-risk', transport: 'streamable-http', headers: {} }] },
  ];
  try {
    await apply(ctx, baseConfig({ connectors }));
    const connect = tools.defs.get('mcp_connector_connect');
    const first = connect.execute({ connectorId: 'concurrent-company' }, { signal: undefined });
    const second = connect.execute({ connectorId: 'concurrent-risk' }, { signal: undefined });
    await autoApproveAt(logs, 0);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true, firstResult.message);
    assert.equal(secondResult.ok, true, secondResult.message);
    assert.equal(extractAuthorizeUrls(logs).length, 1);
    assert.equal(oauth.state.registrationCount, 1);
    assert.deepEqual(firstResult.detail.keys, ['concurrent-company-company']);
    assert.deepEqual(secondResult.detail.keys, ['concurrent-risk-risk']);
    assert.ok(loader.entries.has('mcp-concurrent-company-company'));
    assert.ok(loader.entries.has('mcp-concurrent-risk-risk'));
  } finally {
    await oauth.close();
  }
});

function oauthSessionHost(t, options = {}) {
  const host = makePluginContext({ withWeb: true, workspaces: ['one', 'two', 'three'].map(id => ({ id, sessionIds: [] })), ...options });
  host.tools.restrict = () => () => {};
  const inject = host.ctx.inject;
  host.ctx.inject = (deps, callback) => deps.length === 1 && deps[0] === 'agents'
    ? callback({ agents: { list: () => [] }, effect: host.ctx.effect }) : inject(deps, callback);
  host.dispose = async () => { for (const dispose of host.disposers.splice(0).reverse()) await dispose(); };
  t.after(host.dispose);
  return host;
}

function setOAuthOwner({ legacyConnection }) {
  const browser = { id: 'browser', principal: { kind: 'owner' } };
  legacyConnection.browserPeer = browser;
  legacyConnection.admit = () => ({ peer: browser });
}

async function mountedOAuthStatus(loader, id) {
  const entry = loader.entries.get('mcp-' + id + '-main');
  if (!entry || entry.disabled) return null;
  const { url, headers } = entry.options.config;
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });
  await response.text();
  return response.status;
}

async function freshPanelOAuth(t, { sameClient = false, loaderHooks, journalDir = null, tokenResources, seedPrivate = true, startupTimeoutMs } = {}) {
  const oauth = await createMockQccServer({ tokenResources: tokenResources ?? (sameClient ? ['company'] : ['company', 'ipr', 'risk']) });
  t.after(() => oauth.close());
  const host = oauthSessionHost(t, { loaderHooks });
  const { ctx, tables } = host;
  const auth = { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools',
    clientName: 'session-sharing', grantSharing: 'issuer' };
  const connectors = ['company', 'ipr', 'risk'].map(id => ({ id, name: id, auth, servers: [{
    serverKey: 'main', serverName: id + '-main', url: oauth.base + '/mcp/' + id + '/stream',
    transport: 'streamable-http', headers: {},
  }] }));
  const { GrantStore } = await import('../lib/stores.js');
  const clientId = sameClient ? oauth.state.clientId : 'private-client';
  const grantKey = new GrantStore(host.domain, { journalDir: null }).keyFor('default', auth.issuer, clientId, auth.scope);
  const now = Date.now();
  const locked = { key: 'risk-main', connectorId: 'risk', name: 'private', kind: 'oauth',
    ...connectors[2].servers[0], auth: { mode: 'oauth', grantKey }, enabled: false, createdAt: now, updatedAt: now,
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const grant = {
    key: grantKey, issuer: auth.issuer, clientId, scope: auth.scope, account: 'default',
    accessToken: 'fixture', accessTokenExpiresAt: now + 3_600_000, refreshToken: 'fixture',
    authorizedResources: [locked.url], connectorIds: ['risk'], updatedAt: now,
  };
  if (seedPrivate) {
    await tables.get('connections').put(locked.key, structuredClone(locked));
    await tables.get('grants').put(grantKey, structuredClone(grant));
  }
  const { apply } = await import('../lib/index.js');
  const config = baseConfig({ connectors, __grantJournalDir: journalDir, startupTimeoutMs });
  await apply(ctx, config);
  const checkPrivate = async () => {
    assert.deepEqual(await tables.get('connections').get(locked.key), locked);
    assert.deepEqual(await tables.get('grants').get(grantKey), grant);
  };
  return { ...host, oauth, apply, config, grantKey, checkPrivate };
}

test('session allowlist keeps an unselected shared OAuth card disabled through new authorization and restart', { timeout: 30000 }, async t => {
  const { webCall, logs, oauth, loader, tables, dispose, apply, config, checkPrivate } = await freshPanelOAuth(t);
  const pending = ['company', 'ipr'].map(connectorId => webCall('connect', { connectorId }));
  await autoApproveAt(logs, 0);
  const [company, ipr] = await Promise.all(pending);
  assert.equal(company.ok, true, company.message);
  assert.equal(ipr.ok, true, ipr.message);
  assert.equal(extractAuthorizeUrls(logs).length, 1);
  assert.equal(oauth.state.registrationCount, 1);
  await checkPrivate();
  assert.equal(loader.entries.has('mcp-risk-main'), false);
  assert.deepEqual(company.detail.keys, ['company-main']);
  assert.deepEqual(ipr.detail.keys, ['ipr-main']);
  assert.equal(company.detail.grantKey, ipr.detail.grantKey);
  await dispose();
  const reopened = oauthSessionHost(t, { shared: { tables } });
  await apply(reopened.ctx, config);
  await checkPrivate();
  assert.equal(reopened.loader.entries.has('mcp-risk-main'), false);
});

async function connectedSharedOAuth(t) {
  const host = await freshPanelOAuth(t);
  const pending = host.webCall('connect', { connectorId: 'company' });
  await autoApproveAt(host.logs, 0);
  const first = await pending;
  assert.equal(first.ok, true, first.message);
  return { ...host, key: first.detail.grantKey };
}

test('session allowlist rechecks shared OAuth references after revocation metadata discovery', { timeout: 15000 }, async t => {
  const { webCall, oauth, tables, checkPrivate, key } = await connectedSharedOAuth(t);
  const originalFetch = globalThis.fetch;
  let attached;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/.well-known/oauth-authorization-server') && !attached) {
      attached = await webCall('connect', { connectorId: 'ipr' });
    }
    return originalFetch(url, options);
  });
  const removed = await webCall('disconnect', { key: 'company-main' });
  assert.equal(removed.ok, true, removed.message);
  assert.equal(attached?.ok, true, attached?.message);
  assert.equal(attached.detail.grantKey, key);
  assert.ok(await tables.get('grants').get(key));
  assert.equal(removed.detail.requiresReauthorization, false);
  assert.equal(oauth.state.revokedRefresh.size, 0);
  await checkPrivate();
});

for (const failAttachment of [false, true]) {
  test('session allowlist protects a shared OAuth grant until pending attachment ' + (failAttachment ? 'rolls back' : 'commits'),
    { timeout: 15000 }, async t => {
      const { webCall, oauth, loader, tables, checkPrivate, key } = await connectedSharedOAuth(t);
      const create = loader.create.bind(loader);
      let removed, stillAvailable;
      t.mock.method(loader, 'create', async input => {
        if (input.id === 'mcp-ipr-main') {
          // The new Host entry needs the grant before its connection is durable.
          removed = await webCall('disconnect', { key: 'company-main' });
          stillAvailable = Boolean(await tables.get('grants').get(key)) && !oauth.state.revokedRefresh.size;
          if (failAttachment) throw new Error('synthetic attachment failure');
        }
        return create(input);
      });
      const second = await webCall('connect', { connectorId: 'ipr' });
      assert.equal(removed?.ok, true, removed?.message);
      assert.equal(stillAvailable, true);
      assert.equal(second.ok, !failAttachment, second.message);
      assert.equal(await tables.get('connections').get('company-main'), undefined);
      if (failAttachment) {
        assert.equal(await tables.get('connections').get('ipr-main'), undefined);
      } else {
        assert.equal((await tables.get('connections').get('ipr-main')).auth.grantKey, key);
        assert.ok(await tables.get('grants').get(key));
        assert.equal(oauth.state.revokedRefresh.size, 0);
        assert.equal((await webCall('disconnect', { key: 'ipr-main' })).ok, true);
      }
      assert.equal(await tables.get('grants').get(key), undefined);
      assert.equal(oauth.state.revokedRefresh.size, 1);
      await checkPrivate();
    });
}

test('session allowlist preserves a shared OAuth grant while a snapshot is being restored', { timeout: 15000 }, async t => {
  const { webCall, oauth, loader, tables, checkPrivate, key } = await connectedSharedOAuth(t);
  assert.equal((await webCall('connect', { connectorId: 'ipr' })).ok, true);
  const snapshotId = (await webCall('disconnect', { key: 'ipr-main' })).detail.snapshotId;
  const create = loader.create.bind(loader);
  let removed;
  t.mock.method(loader, 'create', async input => {
    if (input.id === 'mcp-ipr-main') removed = await webCall('disconnect', { key: 'company-main' });
    return create(input);
  });
  const restored = await webCall('restoreSnapshot', { snapshotId });
  assert.equal(removed?.ok, true, removed?.message);
  assert.equal(restored.ok, true, restored.message);
  assert.equal((await tables.get('connections').get('ipr-main')).auth.grantKey, key);
  assert.ok(await tables.get('grants').get(key));
  assert.equal(oauth.state.revokedRefresh.size, 0);
  await checkPrivate();
});

test('session allowlist preserves the original OAuth grant for a partial snapshot rollback', { timeout: 15000 }, async t => {
  const { ConnectionStore } = await import('../lib/stores.js');
  const { webCall, legacyConnection, oauth, loader, tables, key } = await connectedSharedOAuth(t);
  const browser = { id: 'browser', principal: { kind: 'owner' } };
  legacyConnection.browserPeer = browser;
  legacyConnection.admit = () => ({ peer: browser });
  const peer = await webCall('connect', { connectorId: 'ipr' });
  assert.equal(peer.detail.grantKey, key);
  const grant = await tables.get('grants').get(key);
  const connections = tables.get('connections');
  const snapshotId = 'before-company-and-risk';
  const targetKeys = ['company-main', 'risk-main'];
  await tables.get('snapshots').put(snapshotId, {
    key: snapshotId, reason: 'oauth-connect', createdAt: Date.now(), updatedAt: Date.now(),
    targetKeys, records: [], absentKeys: targetKeys,
  });

  // Interleave before taking the second row's storage lock. The first row is
  // already absent, but rollback may still need its original credential.
  const remove = ConnectionStore.prototype.delete;
  let disconnected, firstWasAbsent;
  t.mock.method(ConnectionStore.prototype, 'delete', async function (id) {
    if (id !== 'risk-main') return remove.call(this, id);
    firstWasAbsent = !await connections.get('company-main');
    disconnected = await webCall('disconnect', { key: 'ipr-main' });
    throw new Error('synthetic second row failure');
  });
  const result = await webCall('restoreSnapshot', { snapshotId });
  assert.equal(firstWasAbsent, true, result.message);
  assert.equal(disconnected?.ok, true, disconnected?.message);
  assert.equal(disconnected.detail.remoteRevocation, 'not-attempted');
  assert.equal(disconnected.detail.localCredentialsRemoved, false);
  assert.equal(disconnected.detail.warning, true);
  assert.equal(result.ok, false);
  assert.equal(await connections.get('ipr-main'), undefined);
  assert.equal((await connections.get('company-main')).auth.grantKey, key);
  assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), false, 'rollback still needs the original grant');
  assert.ok(await tables.get('grants').get(key));
  const { url, headers } = loader.entries.get('mcp-company-main').options.config;
  assert.ok(headers.Authorization === 'Bearer ' + grant.accessToken);
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.serverInfo.name, 'qcc-company-mock');
  assert.equal((await webCall('disconnect', { key: 'company-main' })).ok, true);
  assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), true);
});

test('session allowlist restores a valid snapshot when the original OAuth grant is already missing', async t => {
  const shared = makePluginContext();
  const old = storedOAuthRecord('lost', 'lost', 'https://lost.example.test/mcp', 'missing-grant');
  await shared.tables.get('connections').put(old.key, old);
  const snapshotId = 'before-lost';
  await shared.tables.get('snapshots').put(snapshotId, {
    key: snapshotId, reason: 'oauth-connect', createdAt: Date.now(), updatedAt: Date.now(),
    targetKeys: [old.key], records: [], absentKeys: [old.key],
  });
  const host = await allowlistFixture(t, { shared });
  const restored = await host.webCall('restoreSnapshot', { snapshotId });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(await shared.tables.get('connections').get(old.key), undefined);
});

test('session allowlist rejects shared OAuth reuse or restore during revocation and accepts fresh login afterwards',
  { timeout: 15000 }, async t => {
    const { webCall, logs, oauth, tables, checkPrivate, key } = await connectedSharedOAuth(t);
    assert.equal((await webCall('connect', { connectorId: 'ipr' })).ok, true);
    const snapshotId = (await webCall('disconnect', { key: 'ipr-main' })).detail.snapshotId;
    const originalFetch = globalThis.fetch;
    let attached, restored;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const response = await originalFetch(url, options);
      // Revocation has reached the provider. The application has not yet
      // received the response, so a stale grant could otherwise be reused.
      if (new URL(url).pathname === '/oauth/revoke' && !attached) {
        attached = await webCall('connect', { connectorId: 'ipr' });
        restored = await webCall('restoreSnapshot', { snapshotId });
      }
      return response;
    });
    const removed = await webCall('disconnect', { key: 'company-main' });
    assert.equal(removed.ok, true, removed.message);
    assert.equal(attached?.ok, false);
    assert.match(attached.message, /正在移除/);
    assert.equal(restored?.ok, false);
    assert.equal(extractAuthorizeUrls(logs).length, 1);
    assert.equal(await tables.get('connections').get('ipr-main'), undefined);
    assert.equal(await tables.get('grants').get(key), undefined);
    assert.equal(oauth.state.revokedRefresh.size, 1);
    const login = webCall('connect', { connectorId: 'ipr' });
    await autoApproveAt(logs, 1);
    const fresh = await login;
    assert.equal(fresh.ok, true, fresh.message);
    const grant = await tables.get('grants').get(fresh.detail.grantKey);
    assert.ok(grant?.refreshToken && !oauth.state.revokedRefresh.has(grant.refreshToken));
    await checkPrivate();
  });

test('session allowlist checks each shared OAuth request against grants covering its own resource', { timeout: 30000 }, async t => {
  const { webCall, logs, oauth, tables, grantKey } = await freshPanelOAuth(t, { sameClient: true });
  // The owner deliberately selects both cards. Only the old grant covers risk.
  const requests = ['company', 'risk'].map(connectorId => webCall('connect', { connectorId }));
  await autoApproveAt(logs, 0);
  const [company, risk] = await Promise.all(requests);
  assert.equal(company.ok, true, company.message);
  assert.equal(risk.ok, true, risk.message);
  assert.equal(oauth.state.registrationCount, 1);
  assert.notEqual(company.detail.grantKey, grantKey);
  assert.equal(risk.detail.grantKey, grantKey);
  const saved = await tables.get('connections').get('risk-main');
  assert.equal(saved.enabled, true);
  assert.equal(saved.auth.grantKey, grantKey);
  assert.deepEqual(saved.sessionAllowlist.sessionIds, []);
});

test('session allowlist requests a separate shared OAuth login if the first grant lacks the second resource', { timeout: 15000 }, async t => {
  const { webCall, logs, oauth, checkPrivate } = await freshPanelOAuth(t, { sameClient: true });
  const company = webCall('connect', { connectorId: 'company' });
  await waitFor(() => extractAuthorizeUrls(logs)[0]);
  const ipr = webCall('connect', { connectorId: 'ipr' });
  await autoApproveAt(logs, 0);
  const first = await company;
  assert.equal(first.ok, true, first.message);
  const secondUrl = await waitFor(() => extractAuthorizeUrls(logs)[1]);
  assert.equal(new URL(secondUrl).searchParams.get('resource'), oauth.base + '/mcp/ipr/stream');
  oauth.state.tokenResources.splice(0, 1, 'ipr');
  await autoApproveAt(logs, 1);
  const second = await ipr;
  assert.equal(second.ok, true, second.message);
  assert.deepEqual(second.detail.keys, ['ipr-main']);
  assert.notEqual(second.detail.grantKey, first.detail.grantKey);
  await checkPrivate();
});

for (const failLoader of [false, true]) {
  test('session allowlist preserves a private shared OAuth grant on client ID reuse and ' + (failLoader ? 'rollback' : 'success'),
    { timeout: 30000 }, async t => {
      let attempted = false;
      const loaderHooks = { onCreate({ id }) {
        if (id !== 'mcp-company-main') return;
        attempted = true;
        if (failLoader) throw new Error('fixture startup failure');
      } };
      const { webCall, logs, tables, grantKey, checkPrivate } = await freshPanelOAuth(t, { sameClient: true, loaderHooks });
      const pending = webCall('connect', { connectorId: 'company' });
      await autoApproveAt(logs, 0);
      const result = await pending;
      assert.equal(attempted, true);
      assert.equal(result.ok, !failLoader, result.message);
      await checkPrivate();
      const saved = await tables.get('connections').get('company-main');
      assert.equal([...tables.get('grants').entries()].length, failLoader ? 1 : 2);
      if (failLoader) assert.equal(saved, undefined);
      else {
        assert.notEqual(result.detail.grantKey, grantKey);
        assert.equal(saved.auth.grantKey, result.detail.grantKey);
        assert.ok((await tables.get('grants').get(saved.auth.grantKey)).authorizedResources.includes(saved.url));
      }
    });
}

async function sharedSessionOAuth(t) {
  mockDiscoveryFetch(t, () => {});
  const host = oauthSessionHost(t);
  const auth = { mode: 'oauth2-pkce', issuer: 'https://oauth.example.test', scope: 'mcp:tools',
    clientName: 'session-sharing', grantSharing: 'issuer' };
  const card = (id, ...keys) => ({ id, name: id, auth, servers: keys.map(serverKey => ({
    serverKey, serverName: id + '-' + serverKey, url: auth.issuer + '/' + id + '/' + serverKey,
    transport: 'streamable-http', headers: {},
  })) });
  const connectors = [card('company', 'main'), card('risk', 'public', 'private'), card('reports', 'main')];
  const now = Date.now();
  const grantKey = 'grant:default:session-sharing';
  await host.tables.get('grants').put(grantKey, {
    key: grantKey, issuer: auth.issuer, clientId: 'shared-client', scope: auth.scope, account: 'default',
    accessToken: 'fixture', accessTokenExpiresAt: now + 3_600_000, refreshToken: 'fixture',
    authorizedResources: connectors.flatMap(c => c.servers.map(s => s.url)), connectorIds: ['risk'], updatedAt: now,
  });
  const locked = { key: 'risk-private', connectorId: 'risk', name: 'private', kind: 'oauth',
    ...connectors[1].servers[1], auth: { mode: 'oauth', grantKey }, enabled: false, createdAt: now, updatedAt: now,
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const rows = host.tables.get('connections');
  await rows.put(locked.key, structuredClone(locked));
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig({ connectors, __grantJournalDir: null }));
  const projects = async key => (await host.tables.get('connection_scopes').get('active'))
    ?.bindings.find(binding => binding.connectionKey === key)?.projects;
  const tool = args => host.tools.defs.get('mcp_connector_connect').execute(args, {});
  const checkDisabled = async () => {
    assert.deepEqual(await rows.get(locked.key), locked);
    assert.equal(await projects(locked.key), undefined);
    assert.equal(host.loader.entries.has('mcp-risk-private'), false);
  };
  return { ...host, tool, projects, rows, grantKey, checkDisabled };
}

for (const order of ['panel only', 'tool only', 'panel first', 'tool first']) {
  test('session allowlist isolates shared OAuth panel and tool requests: ' + order, async t => {
    const { ctx, webCall, tool, rows, projects, grantKey, checkDisabled } = await sharedSessionOAuth(t);
    const scope = { scope: 'project', workspaceId: 'one' };
    const panel = () => webCall('connect', { connectorId: 'company', ...scope });
    const fromTool = () => tool({ connectorId: 'risk', serverKey: 'public', ...scope });
    let panelResult, toolResult;
    if (order === 'panel only') panelResult = await panel();
    else if (order === 'tool only') toolResult = await fromTool();
    else {
      // Start both requests in the same turn around the panel's scope check,
      // before the first request can finish looking up the reusable Grant.
      const lookup = ctx.workspaceRegistry.get.bind(ctx.workspaceRegistry);
      let pending;
      ctx.workspaceRegistry.get = id => {
        ctx.workspaceRegistry.get = lookup;
        if (order === 'tool first') pending = fromTool();
        else queueMicrotask(() => { pending = fromTool(); });
        return lookup(id);
      };
      panelResult = await panel();
      toolResult = await pending;
    }
    await checkDisabled();
    assert.equal(await rows.get('risk-public'), undefined);
    if (order !== 'panel only') assert.equal(toolResult.ok, false);
    if (order !== 'tool only') {
      assert.equal(panelResult.ok, true, panelResult.message);
      assert.deepEqual(panelResult.detail.keys, ['company-main']);
      assert.equal(panelResult.detail.grantKey, grantKey);
      assert.deepEqual(await projects('company-main'), ['one']);
    } else assert.equal(await rows.get('company-main'), undefined);
  });
}

test('session allowlist rechecks a shared OAuth tool request after another attachment finishes', { timeout: 10000 }, async t => {
  const { webCall, legacyConnection, tool, loader, rows, projects } = await sharedSessionOAuth(t);
  const peer = { id: 'browser', principal: { kind: 'owner' } };
  legacyConnection.browserPeer = peer;
  legacyConnection.admit = () => ({ peer });
  const key = 'reports-main';
  const installed = await webCall('connect', { connectorId: 'reports', scope: 'project', workspaceId: 'one' });
  assert.equal(installed.ok, true, installed.message);
  const { detail: { revision } } = await webCall('sessionAllowlist', { key });
  const create = loader.create.bind(loader);
  let pending, saved;
  t.mock.method(loader, 'create', async input => {
    if (input.id === 'mcp-company-main') {
      // The tool request is valid on arrival. The owner restricts its card
      // while it waits for the first connection to finish using the grant.
      pending = tool({ connectorId: 'reports', scope: 'global' });
      saved = await webCall('setInjectionMode', {
        key, mode: 'session-allowlist', sessionIds: [], expectedRevision: revision,
      });
    }
    return create(input);
  });
  const company = await webCall('connect', { connectorId: 'company' });
  assert.equal(company.ok, true, company.message);
  assert.equal(saved.ok, true, saved.message);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.message, /连接器面板/);
  assert.deepEqual(await projects(key), ['one']);
  assert.deepEqual((await rows.get(key)).sessionAllowlist.sessionIds, []);
});

test('session allowlist limits a shared OAuth panel request to the selected server', async t => {
  const { webCall, rows, checkDisabled } = await sharedSessionOAuth(t);
  const result = await webCall('connect', { connectorId: 'risk', serverKey: 'public' });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.detail.keys, ['risk-public']);
  assert.equal((await rows.get('risk-public')).enabled, true);
  await checkDisabled();
});

test('session allowlist rejects an unknown shared OAuth server instead of connecting every server', async t => {
  const { webCall, rows, checkDisabled } = await sharedSessionOAuth(t);
  const result = await webCall('connect', { connectorId: 'risk', serverKey: 'missing' });
  assert.equal(result.ok, false);
  assert.equal(await rows.get('risk-public'), undefined);
  await checkDisabled();
});

test('session allowlist isolates mixed OAuth HTTP selection from a restricted pending stdio sibling', async t => {
  mockDiscoveryFetch(t, () => {});
  const connectorId = 'qcc-document';
  const serverKey = 'document-local';
  const key = connectorId + '-' + serverKey;
  const grantKey = 'grant:default:document';
  const now = Date.now();
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const rows = shared.tables.get('connections');
  const original = {
    key, connectorId, serverKey, name: 'Local', kind: 'oauth', auth: { mode: 'oauth', grantKey },
    transport: 'stdio', command: 'npx', args: ['-y', 'qcc-document-mcp'], serverName: 'qcc-document-mcp',
    sourceTrust: 'remote', oauthTokenEnv: 'QCC_DOCUMENT_AUTHORIZATION', enabled: false,
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['private-a'] }, createdAt: now, updatedAt: now,
  };
  await rows.put(key, structuredClone(original));
  await shared.tables.get('grants').put(grantKey, {
    key: grantKey, issuer: 'https://agent.qcc.com', clientId: 'fixture', tokenEndpointAuthMethod: 'none',
    scope: 'mcp:tools', account: 'default', accessToken: 'synthetic', accessTokenExpiresAt: now + 3_600_000,
    refreshToken: 'synthetic', authorizedResources: ['https://agent.qcc.com/mcp/document/stream'],
    connectorIds: [connectorId], updatedAt: now,
  });
  const { webCall, tools, loader } = await allowlistFixture(t, { shared, key });
  const http = { connectorId, serverKey: 'document' };
  const tool = await tools.defs.get('mcp_connector_connect').execute(http, {});
  assert.equal(tool.ok, false);
  assert.equal((await webCall('connect', { connectorId })).detail.requiresManualConfirmation, true);
  const selected = await webCall('connect', http);
  assert.equal(selected.ok, true, selected.message);
  assert.equal(selected.detail.reusedGrant, true);
  assert.deepEqual(selected.detail.keys, ['qcc-document-document']);
  assert.deepEqual(await rows.get(key), original);
  assert.equal(loader.entries.has('mcp-' + key), false);
  const pending = await webCall('stdioPendingLaunch', { key });
  const confirmed = await webCall('confirmStdioLaunch', {
    connectorId, serverKey, acknowledgedFingerprint: pending.detail.launchCommands[0].fingerprint,
  });
  assert.equal(confirmed.ok, true, confirmed.message);
  const saved = await rows.get(key);
  assert.equal(saved.stdioLaunchConfirmed, true);
  assert.equal(saved.enabled, false);
  assert.deepEqual(saved.sessionAllowlist, original.sessionAllowlist);
  assert.notEqual(loader.entries.get('mcp-' + key)?.disabled, false);
});

test('session allowlist keeps shared OAuth results and multi-project scopes request-local', async t => {
  const { webCall, projects, grantKey, checkDisabled } = await sharedSessionOAuth(t);
  const targets = [['company', ['one', 'two']], ['reports', ['three', 'two']]];
  const results = await Promise.all(targets.map(([connectorId, workspaceIds]) =>
    webCall('connect', { connectorId, scope: 'project', workspaceIds })));
  for (const [index, [connectorId, workspaceIds]] of targets.entries()) {
    const result = results[index];
    assert.equal(result.ok, true, result.message);
    assert.equal(result.detail.grantKey, grantKey);
    assert.deepEqual(result.detail.keys, [connectorId + '-main']);
    assert.deepEqual(await projects(connectorId + '-main'), workspaceIds);
  }
  await checkDisabled();
});

async function historicalSharedGrants() {
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const auth = { mode: 'oauth2-pkce', issuer: 'https://oauth.example.com', scope: 'mcp:tools', clientName: 'upgrade-shared', grantSharing: 'issuer' };
  const connectors = [
    { id: 'upgrade-company', name: '历史企业', auth, servers: [{ serverKey: 'company', url: 'https://mcp.example.com/company', serverName: 'upgrade-company', transport: 'streamable-http', headers: {} }] },
    { id: 'upgrade-risk', name: '历史风险', auth, servers: [{ serverKey: 'risk', url: 'https://mcp.example.com/risk', serverName: 'upgrade-risk', transport: 'streamable-http', headers: {} }] },
  ];
  const resources = connectors.flatMap((connector) => connector.servers.map((server) => server.url));
  const now = Date.now();
  const oldKey = 'grant:default:historical-old';
  const newKey = 'grant:default:historical-new';
  await shared.tables.get('grants').put(oldKey, {
    key: oldKey, issuer: auth.issuer, clientId: 'old-client', scope: auth.scope, account: 'default',
    accessToken: 'old-access', accessTokenExpiresAt: now + 3_600_000, refreshToken: 'old-refresh',
    authorizedResources: resources, connectorIds: ['upgrade-company'], updatedAt: now - 10_000,
  });
  await shared.tables.get('grants').put(newKey, {
    key: newKey, issuer: auth.issuer, clientId: 'new-client', scope: auth.scope, account: 'default',
    accessToken: 'new-access', accessTokenExpiresAt: now + 3_600_000, refreshToken: 'new-refresh',
    authorizedResources: resources, connectorIds: ['upgrade-risk'], updatedAt: now,
  });
  for (const [connector, grantKey] of [[connectors[0], oldKey], [connectors[1], newKey]]) {
    const server = connector.servers[0];
    await shared.tables.get('connections').put(`${connector.id}-${server.serverKey}`, {
      key: `${connector.id}-${server.serverKey}`, connectorId: connector.id, kind: 'oauth', name: connector.name,
      serverKey: server.serverKey, transport: server.transport, url: server.url, serverName: server.serverName,
      headers: {}, auth: { mode: 'oauth', grantKey }, enabled: true, createdAt: now, updatedAt: now,
    });
  }

  return { ...makePluginContext({ shared }), connectors, oldKey, newKey, resources };
}

test('升级启动时把历史同 issuer 多 Grant 归并为最新共享授权', async () => {
  const { ctx, tools, tables, logs, connectors, newKey } = await historicalSharedGrants();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors }));

  const status = await tools.defs.get('mcp_connector_status').execute({});
  assert.deepEqual([...new Set(status.detail.items.map((item) => item.grant.grantKey))], [newKey]);
  assert.equal([...tables.get('grants').entries()].length, 1);
  assert.deepEqual((await tables.get('grants').get(newKey)).connectorIds.sort(), ['upgrade-company', 'upgrade-risk']);
  assert.ok(logs.some((line) => line.includes('historical OAuth grant')));
});

for (const scenario of ['memory', 'failed cleanup', 'DSH JSON']) {
  const real = scenario === 'DSH JSON';
  test('startup OAuth consolidation isolates the previous grant catalog: ' + scenario, { skip: real && !storageAnchor }, async t => {
    const { apply } = await import('../lib/index.js');
    const { createToolCatalogRecord } = await import('../lib/tool-catalog-cache.js');
    const { tables, connectors, newKey } = await historicalSharedGrants();
    const { openDomain } = real ? await realStorageFixture(t) : {};
    const seed = real ? await openDomain() : { tables };
    if (real) {
      for (const name of ['connections', 'grants']) {
        for (const [id, row] of tables.get(name).entries()) await seed.tables.get(name).put(id, row);
      }
    }
    const key = 'upgrade-company-company', peer = 'upgrade-risk-risk';
    for (const [id, name] of [[key, 'old_only'], [peer, 'peer_only']]) {
      const row = await seed.tables.get('connections').get(id);
      await seed.tables.get('tool_catalog').put(id, createToolCatalogRecord(row, [{ name, description: name }]));
    }
    if (real) await seed.close();
    const failDelete = scenario === 'failed cleanup';
    if (failDelete) t.mock.method(tables.get('tool_catalog'), 'delete', async () => {
      throw new Error('synthetic cache cleanup failure');
    }, { times: 1 });
    let authorized = false;
    mockDiscoveryFetch(t, request => {
      if (request.method === 'tools/list' && !authorized) return new Response(null, { status: 401 });
    });
    for (let i = 0; i < 2; i++) {
      const shared = real ? await openDomain() : seed;
      const rows = shared.tables.get('connections'), catalog = shared.tables.get('tool_catalog');
      const host = oauthSessionHost(t, { shared });
      if (real) host.ctx.storageDomain.open = async () => shared;
      await apply(host.ctx, baseConfig({ connectors }));
      assert.equal((await rows.get(key)).auth.grantKey, newKey);
      const read = async (connectionKey, cachedOnly) => {
        const { connectorId } = await rows.get(connectionKey);
        return (await host.webCall('toolsList', { connectorId, connectionKey, cachedOnly })).detail.servers[0];
      };
      assert.deepEqual((await read(key, true)).tools, []);
      const failed = await read(key, false);
      assert.equal(failed.errorKind, 'auth');
      assert.ok(!failed.cached);
      assert.deepEqual(failed.tools, []);
      assert.equal((await read(key, true)).cached, false);
      assert.equal((await read(peer, true)).tools[0].name, 'peer_only');
      assert.equal(Boolean(await catalog.get(key)), failDelete && i === 0);
      if (i === 1) {
        authorized = true;
        assert.equal((await read(key, false)).tools[0].name, 'probe_echo');
        assert.equal((await read(key, true)).tools[0].name, 'probe_echo');
      }
      await host.dispose();
    }
  });
}

test('shared OAuth rotation narrowing a startup candidate preserves both original grants', async t => {
  const { ctx, tools, tables, connectors, newKey, oldKey, resources } = await historicalSharedGrants();
  const { apply } = await import('../lib/index.js');
  const grants = tables.get('grants');
  const current = await grants.get(newKey);
  const get = grants.get.bind(grants);
  t.mock.method(grants, 'get', async key => {
    // Startup read the complete set via entries(). The next locked read
    // discovers that the winner can no longer cover the first connection.
    await grants.put(newKey, { ...current, authorizedResources: [resources[1]], refreshToken: 'rotated' });
    return get(key);
  }, { times: 1 });
  await apply(ctx, baseConfig({ connectors, __grantJournalDir: null }));
  const status = await tools.defs.get('mcp_connector_status').execute({});
  assert.deepEqual(status.detail.items.map(item => item.grant.grantKey).sort(), [oldKey, newKey].sort());
  assert.ok(await grants.get(oldKey));
  assert.deepEqual((await grants.get(newKey)).connectorIds, ['upgrade-risk']);
});

// Only the stdio service was installed. Its HTTP sibling supplies the
// canonical OAuth resource in the catalog, but has no connection row.
async function historicalStdio(t) {
  mockDiscoveryFetch(t, () => {});
  const seed = await historicalSharedGrants();
  const { tables, connectors, oldKey, newKey, resources } = seed;
  const grants = tables.get('grants'), rows = tables.get('connections');
  const key = 'upgrade-company-company';
  const old = { ...await grants.get(oldKey), authorizedResources: [resources[0]] };
  const next = await grants.get(newKey);
  await grants.put(oldKey, old);
  const http = connectors[0].servers[0];
  const local = { serverKey: http.serverKey, serverName: http.serverName, transport: 'stdio',
    command: 'node', args: ['local-only.js'], oauthTokenEnv: 'COMPANY_AUTH' };
  Object.assign(http, { serverKey: 'remote', serverName: 'remote-company' });
  const server = { ...local, oauthResource: resources[0] };
  connectors[0].servers.push(server);
  const row = { ...await rows.get(key), ...local, url: undefined, sourceTrust: 'local' };
  await rows.put(key, row);
  return { ...seed, key, grants, rows, old, next, row, server };
}

for (const scenario of ['partial', 'full', 'narrowed under lock', 'changed command', 'missing server',
  'different account', 'different issuer', 'stale confirmation', 'ambiguous legacy', 'saved resource', 'disabled', 'allowlisted']) {
  test('session allowlist startup OAuth consolidation checks stdio resources: ' + scenario, async t => {
    const { apply, stdioLaunchFingerprint } = await import('../lib/index.js');
    const { tables, key, grants, rows, old, next, row, server, resources, connectors } = await historicalStdio(t);
    let narrowed = false;
    const partial = { ...next, authorizedResources: [resources[1]] };
    if (scenario === 'partial') await grants.put(next.key, partial);
    if (scenario === 'narrowed under lock') {
      const get = grants.get.bind(grants);
      t.mock.method(grants, 'get', async id => {
        narrowed = id === next.key;
        await grants.put(next.key, partial);
        return get(id);
      }, { times: 1 });
    }
    if (scenario === 'changed command') server.args = ['different.js'];
    if (scenario === 'missing server') connectors[0].servers.pop();
    if (scenario === 'different account') await grants.put(next.key, { ...next, account: 'other' });
    if (scenario === 'different issuer') await grants.put(old.key, { ...old, issuer: 'https://old.example.com' });
    if (scenario === 'ambiguous legacy' || scenario === 'saved resource') {
      // A broad grant alone cannot tell us which resource the command used
      // before the catalog changed. A saved resource removes the ambiguity.
      await grants.put(old.key, { ...old, authorizedResources: resources });
      if (scenario === 'ambiguous legacy') {
        connectors[0].servers[0].url = server.oauthResource = resources[1];
        await grants.put(next.key, partial);
      } else await rows.put(key, { ...row, oauthResource: resources[0] });
    }
    if (scenario === 'stale confirmation' || scenario === 'full') await rows.put(key, {
      ...row, sourceTrust: 'remote', stdioLaunchConfirmed: true,
      stdioLaunchFingerprint: scenario === 'full' ? stdioLaunchFingerprint(server) : 'stale',
    });
    if (scenario === 'disabled') await rows.put(key, { ...row, enabled: false });
    if (scenario === 'allowlisted') await rows.put(key, {
      ...row, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['private-a'] },
    });
    const host = oauthSessionHost(t, { shared: { tables } });
    await apply(host.ctx, baseConfig({ connectors }));
    const merged = scenario === 'full' || scenario === 'saved resource';
    assert.equal(narrowed, scenario === 'narrowed under lock');
    assert.equal((await rows.get(key)).auth.grantKey, merged ? next.key : old.key);
    if (merged) assert.equal((await rows.get(key)).oauthResource, resources[0]);
    assert.equal(Boolean(await grants.get(old.key)), !merged);
    assert.deepEqual((await grants.get(next.key)).connectorIds.sort(), merged ? ['upgrade-company', 'upgrade-risk'] : ['upgrade-risk']);
    const entry = host.loader.entries.get('mcp-' + key);
    if (['disabled', 'stale confirmation', 'missing server'].includes(scenario)) assert.equal(entry, undefined);
    else assert.ok(entry?.options.config.env.COMPANY_AUTH === 'Bearer ' + (merged ? next : old).accessToken);
  });
}

for (const scenario of ['canonical', 'query only', 'changed endpoint', 'changed resource', 'saved resource differs', 'ambiguous legacy']) {
  test('startup OAuth consolidation checks HTTP resources: ' + scenario, async t => {
    mockDiscoveryFetch(t, () => {});
    const { tables, connectors, resources, oldKey, newKey } = await historicalSharedGrants();
    const { apply } = await import('../lib/index.js');
    const rows = tables.get('connections'), grants = tables.get('grants');
    const key = 'upgrade-company-company';
    const url = resources[0] + '?tools=search';
    const old = await grants.get(oldKey), next = await grants.get(newKey);
    const broad = scenario === 'saved resource differs' || scenario === 'ambiguous legacy';
    const changed = scenario === 'changed resource' || broad;
    Object.assign(connectors[0].servers[0], {
      url: scenario === 'changed endpoint' ? resources[0] + '?tools=other' : url,
      oauthResource: changed ? resources[1] : resources[0],
    });
    await rows.put(key, { ...await rows.get(key), url,
      ...(scenario === 'saved resource differs' && { oauthResource: resources[0] }) });
    if (!broad) await grants.put(oldKey, { ...old, authorizedResources: [resources[0]] });
    if (scenario !== 'canonical') await grants.put(newKey, { ...next, authorizedResources: [url, resources[1]] });
    const host = oauthSessionHost(t, { shared: { tables } });
    await apply(host.ctx, baseConfig({ connectors }));
    const merged = scenario === 'canonical';
    assert.equal((await rows.get(key)).auth.grantKey, merged ? newKey : oldKey);
    if (merged) assert.equal((await rows.get(key)).oauthResource, resources[0]);
    assert.equal(Boolean(await grants.get(oldKey)), !merged);
    const entry = host.loader.entries.get('mcp-' + key);
    if (changed && scenario !== 'ambiguous legacy') assert.equal(entry, undefined);
    if (merged || scenario === 'query only' || scenario === 'ambiguous legacy') {
      assert.equal(entry.options.config.url, url);
      assert.ok(entry.options.config.headers.Authorization === 'Bearer ' + (merged ? next : old).accessToken);
    }
  });
}

for (const phase of ['selection', 'locked read', 'saved mapping', 'full legacy coverage']) {
  test('startup OAuth consolidation guards a removed HTTP resource mapping at ' + phase, async t => {
    mockDiscoveryFetch(t, () => {});
    const { tables, connectors, resources, oldKey, newKey } = await historicalSharedGrants();
    const { apply } = await import('../lib/index.js');
    const rows = tables.get('connections'), grants = tables.get('grants');
    const key = 'upgrade-company-company';
    // The catalog now defaults to the transport URL. Without a persisted
    // mapping we cannot exclude the original, distinct resource.
    const url = resources[0] + '?tools=search';
    connectors[0].servers[0].url = url;
    const known = phase === 'saved mapping';
    await rows.put(key, { ...await rows.get(key), url, ...(known && { oauthResource: url }) });
    await grants.put(oldKey, { ...await grants.get(oldKey), authorizedResources: [resources[0], url] });
    const next = await grants.get(newKey);
    const direct = { ...next, authorizedResources: [url, resources[1]] };
    let narrowed = false;
    const full = phase === 'full legacy coverage';
    await grants.put(newKey, full || phase === 'locked read' ? { ...next, authorizedResources: [...resources, url] } : direct);
    if (phase === 'locked read') {
      const get = grants.get.bind(grants);
      t.mock.method(grants, 'get', async id => {
        narrowed = id === newKey;
        await grants.put(newKey, direct);
        return get(id);
      }, { times: 1 });
    }
    const host = oauthSessionHost(t, { shared: { tables } });
    await apply(host.ctx, baseConfig({ connectors }));
    assert.equal(narrowed, phase === 'locked read');
    const merged = known || full;
    assert.equal((await rows.get(key)).auth.grantKey, merged ? newKey : oldKey);
    // Full coverage allows a rebind but cannot prove the old mapping on the next restart.
    assert.equal((await rows.get(key)).oauthResource, known ? url : undefined);
    assert.equal(Boolean(await grants.get(oldKey)), !merged);
    assert.deepEqual((await grants.get(newKey)).connectorIds.sort(), merged ? ['upgrade-company', 'upgrade-risk'] : ['upgrade-risk']);
  });
}

test('session allowlist startup OAuth consolidation preserves the stdio grant across DSH JSON restarts', {
  skip: !storageAnchor, timeout: 15000,
}, async t => {
  const { apply } = await import('../lib/index.js');
  const { tables, key, old, next, resources, connectors, grants } = await historicalStdio(t);
  await grants.put(next.key, { ...next, authorizedResources: [resources[1]] });
  const { openDomain } = await realStorageFixture(t);
  const writer = await openDomain();
  for (const name of ['connections', 'grants']) {
    for (const [id, row] of tables.get(name).entries()) await writer.tables.get(name).put(id, row);
  }
  await writer.close();
  for (let i = 0; i < 2; i++) {
    const shared = await openDomain();
    const host = oauthSessionHost(t, { shared });
    host.ctx.storageDomain.open = async () => shared;
    await apply(host.ctx, baseConfig({ connectors }));
    assert.equal((await shared.tables.get('connections').get(key)).auth.grantKey, old.key);
    assert.ok(await shared.tables.get('grants').get(old.key));
    assert.ok(host.loader.resolve('mcp-' + key).options.config.env.COMPANY_AUTH === 'Bearer ' + old.accessToken);
    await host.dispose();
  }
});

test('历史最新 Grant 已失效时先验证并选择仍可刷新的共享授权', { timeout: 10000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company', 'risk'] });
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const auth = { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'upgrade-validated', grantSharing: 'issuer' };
  const connectors = [
    { id: 'validated-company', name: '历史企业', auth, servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'validated-company', transport: 'streamable-http', headers: {} }] },
    { id: 'validated-risk', name: '历史风险', auth, servers: [{ serverKey: 'risk', url: `${oauth.base}/mcp/risk/stream`, serverName: 'validated-risk', transport: 'streamable-http', headers: {} }] },
  ];
  const resources = connectors.map((connector) => connector.servers[0].url);
  const now = Date.now();
  const validKey = 'grant:default:older-but-valid';
  const invalidKey = 'grant:default:newer-but-invalid';
  oauth.state.clients.set('valid-client', { clientSecret: undefined, tokenEndpointAuthMethod: 'none' });
  oauth.state.clients.set('invalid-client', { clientSecret: undefined, tokenEndpointAuthMethod: 'none' });
  oauth.state.refreshTokens.set('valid-refresh', { accessToken: 'expired', clientId: 'valid-client', expiresIn: 3600 });
  await shared.tables.get('grants').put(validKey, {
    key: validKey, issuer: oauth.base, clientId: 'valid-client', tokenEndpointAuthMethod: 'none',
    scope: auth.scope, account: 'default', accessToken: 'expired-valid', accessTokenExpiresAt: now - 1_000,
    refreshToken: 'valid-refresh', authorizedResources: resources, connectorIds: ['validated-company'], updatedAt: now - 10_000,
  });
  await shared.tables.get('grants').put(invalidKey, {
    key: invalidKey, issuer: oauth.base, clientId: 'invalid-client', tokenEndpointAuthMethod: 'none',
    scope: auth.scope, account: 'default', accessToken: 'expired-invalid', accessTokenExpiresAt: now - 1_000,
    refreshToken: 'invalid-refresh', authorizedResources: resources, connectorIds: ['validated-risk'], updatedAt: now,
  });
  for (const [connector, grantKey] of [[connectors[0], validKey], [connectors[1], invalidKey]]) {
    const server = connector.servers[0];
    await shared.tables.get('connections').put(`${connector.id}-${server.serverKey}`, {
      key: `${connector.id}-${server.serverKey}`, connectorId: connector.id, kind: 'oauth', name: connector.name,
      serverKey: server.serverKey, transport: server.transport, url: server.url, serverName: server.serverName,
      headers: {}, auth: { mode: 'oauth', grantKey }, enabled: true, createdAt: now, updatedAt: now,
    });
  }

  const { ctx, tools, tables } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ connectors }));
    const status = await tools.defs.get('mcp_connector_status').execute({});
    assert.deepEqual([...new Set(status.detail.items.map((item) => item.grant.grantKey))], [validKey]);
    assert.equal([...tables.get('grants').entries()].length, 1);
    assert.equal(oauth.state.refreshAttempts, 2, '应先拒绝新的失效 Grant，再刷新较旧的有效 Grant');
    assert.equal(oauth.state.refreshCount, 1);
  } finally {
    await oauth.close();
  }
});

async function rotatingSharedGrant(t, options = {}) {
  const { GrantJournal } = await import('../lib/grant-journal.js');
  const journalDir = await mkdtemp(join(tmpdir(), 'mcp-shared-rotation-'));
  t.after(() => rm(journalDir, { recursive: true, force: true }));
  const host = await freshPanelOAuth(t, { ...options, journalDir });
  // Capture this grant's scheduled refresh without relying on a wall-clock race.
  host.oauth.state.expiresIn = 900;
  const schedule = globalThis.setTimeout;
  let refresh;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay > 780_000 && delay <= 810_000) refresh = fn;
    return schedule(fn, delay, ...args);
  });
  const pending = host.webCall('connect', { connectorId: 'company' });
  await autoApproveAt(host.logs, 0);
  const result = await pending;
  assert.ok(result.ok, result.message);
  assert.equal(typeof refresh, 'function');
  host.oauth.state.expiresIn = 3600;
  const key = result.detail.grantKey;
  const journal = new GrantJournal({ rootDir: journalDir });
  return { ...host, key, journal, refresh, get scheduledRefresh() { return refresh; }, original: await journal.get(key) };
}

for (const outcome of ['read failure', 'narrowed resources', 'old grant rotation', 'success']) {
  test('shared OAuth rebind protects rollback credentials through final reconciliation: ' + outcome,
    { timeout: 15000 }, async t => {
      const { GrantStore } = await import('../lib/stores.js');
      const tokenResources = ['company', 'ipr'];
      const host = await rotatingSharedGrant(t, { tokenResources, seedPrivate: false });
      setOAuthOwner(host);
      const { webCall, loader, logs, tables, key, original, journal, oauth } = host;
      const rows = tables.get('connections');
      const peer = await webCall('connect', { connectorId: 'ipr' });
      assert.equal(peer.detail.grantKey, key);
      assert.ok((await webCall('setEnabled', { key: 'ipr-main', enabled: false })).ok);
      assert.equal(await mountedOAuthStatus(loader, 'company'), 200);

      // Only a newly covered card forces fresh authorization. The active
      // company card moves too, while the disabled peer stays on the old grant.
      tokenResources.push('risk');
      const lock = GrantStore.prototype.withRefreshLock;
      let replacement, detached, protectedDuringCommit, rollbackGrant = original;
      t.mock.method(GrantStore.prototype, 'withRefreshLock', async function (id, action, options) {
        if (!replacement && id !== key && (await rows.get('company-main'))?.auth.grantKey === id) {
          replacement = id;
          if (outcome === 'old grant rotation') rollbackGrant = await rotateInJournal(host, key);
          detached = await webCall('disconnect', { key: 'ipr-main' });
          protectedDuringCommit = Boolean(await journal.get(key)) && !oauth.state.revokedRefresh.has(original.refreshToken);
          if (outcome === 'read failure' || outcome === 'old grant rotation') throw new Error('synthetic final grant read failure');
          if (outcome === 'narrowed resources') await journal.withLock(id, async () => {
            const latest = await journal.get(id);
            await journal.put({ ...latest, updatedAt: Date.now(),
              authorizedResources: latest.authorizedResources.filter(url => !url.includes('/company/')) });
          });
        }
        return lock.call(this, id, action, options);
      });
      const attaching = webCall('connect', { connectorId: 'risk' });
      await autoApproveAt(logs, 1);
      const result = await attaching;
      assert.equal(detached?.ok, true, detached?.message);
      assert.equal(await rows.get('ipr-main'), undefined);
      assert.equal(result.ok, outcome === 'success', result.message);
      assert.equal((await rows.get('company-main')).auth.grantKey, result.ok ? replacement : key);
      assert.equal(await mountedOAuthStatus(loader, 'company'), 200, 'published client must have a live credential');
      assert.equal(protectedDuringCommit, true);
      assert.equal(detached.detail.remoteRevocation, 'not-attempted');
      assert.equal(oauth.state.revokedRefresh.has(original.refreshToken), result.ok);
      assert.equal(Boolean(await tables.get('grants').get(key)), !result.ok);
      assert.equal(Boolean(await journal.get(key)), !result.ok);
      assert.equal(Boolean(await journal.get(replacement)), result.ok);
      if (!result.ok) {
        assert.equal(await rows.get('risk-main'), undefined);
        assert.ok((await webCall('disconnect', { key: 'company-main' })).ok);
        assert.equal(oauth.state.revokedRefresh.has(rollbackGrant.refreshToken), true);
      }
    });
}

async function rotateInJournal({ journal, oauth }, key, exclude) {
  const { refreshAccessToken } = await import('../lib/oauth.js');
  return journal.withLock(key, async () => {
    const row = await journal.get(key);
    const token = await refreshAccessToken(oauth.base + '/oauth/token', row);
    return journal.put({ ...row, updatedAt: Date.now(), accessToken: token.accessToken, refreshToken: token.refreshToken,
      authorizedResources: row.authorizedResources.filter(url => !exclude || !url.includes('/' + exclude + '/')) });
  });
}

for (const phase of ['auth pause', 'late 401', 'lost resource']) {
  test('discovery publication rechecks a rotated OAuth client after ' + phase, { timeout: 10000 }, async t => {
    const host = await rotatingSharedGrant(t);
    const { key, refresh, loader, webCall, oauth } = host;
    const target = { connectorId: 'company', connectionKey: 'company-main' };
    const plan = async () => (await webCall('toolExplorer', target)).detail.selectedConnections[0];
    // Drain any startup probe that captured fetch before the test hook.
    await webCall('toolsList', target);
    const fetch = globalThis.fetch;
    let release, lists = 0, prime = phase === 'late 401';
    const gate = new Promise(resolve => { release = resolve; });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (String(url) !== oauth.base + '/mcp/company/stream') return fetch(url, init);
      const request = JSON.parse(init.body ?? '{}');
      if (request.method !== 'tools/list') return fetch(url, init);
      if (prime) return new Response(null, { status: 401 });
      if (++lists === 1) {
        if (phase !== 'auth pause') await gate;
        if (phase !== 'lost resource') return new Response(null, { status: 401 });
      }
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] } });
    });
    // Reproduce a manual retry of an auth-paused endpoint. A previous
    // success or finite retry deadline is intentionally not due on rotation.
    if (prime) {
      await webCall('toolsList', target);
      assert.equal((await plan()).retryReason, 'auth');
      prime = false;
    }
    const pending = webCall('toolsList', target);
    try {
      await waitFor(() => lists === 1);
      if (phase === 'auth pause') {
        assert.equal((await pending).ok, false);
        assert.equal((await plan()).retryReason, 'auth');
      }
      const lost = phase === 'lost resource';
      const next = await rotateInJournal(host, key, lost ? 'company' : undefined);
      refresh();
      await waitFor(() => {
        const client = loader.resolve('mcp-company-main');
        return lost ? client.disabled : client.options.config.headers.Authorization === 'Bearer ' + next.accessToken;
      });
    } finally { release(); }
    const result = await pending;
    assert.equal(result.ok, false);
    if (phase === 'lost resource') {
      assert.equal(result.detail.servers[0].errorKind, 'auth');
      assert.equal((await plan()).toolCount, 0);
    } else {
      assert.notEqual((await plan()).retryReason, 'auth');
      await waitFor(() => lists === 2);
      assert.equal((await plan()).retryReason, 'success');
    }
  });
}

for (const shared of [false, true]) {
  test('snapshot preview warns before replacing an ' + (shared ? 'OAuth grant still in use' : 'exclusive OAuth grant'),
    { timeout: 15000 }, async t => {
      const tokenResources = ['company', 'ipr'];
      const host = await rotatingSharedGrant(t, { tokenResources, seedPrivate: false });
      setOAuthOwner(host);
      const { webCall, tables, key, journal, logs, oauth, loader } = host;
      const companyGrant = async () => (await tables.get('connections').get('company-main')).auth.grantKey;

      // The disabled peer keeps the snapshot's grant available during reauthorization.
      assert.equal((await webCall('connect', { connectorId: 'ipr' })).detail.grantKey, key);
      assert.ok((await webCall('setEnabled', { key: 'ipr-main', enabled: false })).ok);
      const snapshotId = (await webCall('createSnapshot')).detail.id;
      const preview = () => webCall('previewSnapshot', { snapshotId });
      const unchanged = await preview();
      assert.equal(unchanged.detail.oauthRemovalCount, 0);
      assert.doesNotMatch(unchanged.message, /撤销/);

      tokenResources.push('risk');
      const connecting = webCall('connect', { connectorId: 'risk' });
      await autoApproveAt(logs, 1);
      const connected = await connecting;
      assert.ok(connected.ok, connected.message);
      const replacement = connected.detail.grantKey;
      assert.notEqual(replacement, key);
      assert.equal(await companyGrant(), replacement);
      if (!shared) assert.ok((await webCall('disconnect', { key: 'risk-main' })).ok);
      const grant = await journal.get(replacement);
      const before = await preview();
      assert.deepEqual(before.detail.removeKeys, []);
      assert.equal(before.detail.oauthRemovalCount, 1);
      assert.match(before.message, /解除 1 条连接与原 OAuth 授权的绑定/);
      assert.match(before.message, /尝试撤销不再被其他连接使用的授权/);
      assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), false);

      const restored = await webCall('restoreSnapshot', { snapshotId });
      assert.ok(restored.ok, restored.message);
      assert.equal(await companyGrant(), key);
      assert.equal(await mountedOAuthStatus(loader, 'company'), 200);
      assert.equal(restored.detail.retiredGrantCount, shared ? 0 : 1);
      assert.equal(Boolean(await tables.get('grants').get(replacement)), shared);
      assert.equal(Boolean(await journal.get(replacement)), shared);
      assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), !shared);
      if (shared) assert.equal(await mountedOAuthStatus(loader, 'risk'), 200);
      assert.equal((await preview()).detail.oauthRemovalCount, 0);
    });
}

for (const change of ['scheduled rotation', 'journal rotation', 'resource loss', 'second rotation']) {
  test('shared OAuth snapshot reconciles ' + change + ' during Host startup', { timeout: 15000 }, async t => {
    const host = await rotatingSharedGrant(t);
    setOAuthOwner(host);
    const { key, original, webCall, refresh, journal, loader, tables, oauth } = host;
    assert.equal((await webCall('connect', { connectorId: 'ipr' })).detail.grantKey, key);
    const removed = await webCall('disconnect', { key: 'ipr-main' });
    assert.equal(removed.ok, true, removed.message);
    assert.equal(await mountedOAuthStatus(loader, 'ipr'), null);
    const create = loader.create.bind(loader);
    const update = loader.update.bind(loader);
    let attempts = 0;
    t.mock.method(loader, 'create', async input => {
      if (input.id === 'mcp-ipr-main') {
        attempts++;
        if (change === 'scheduled rotation') {
          refresh();
          await waitFor(() => loader.resolve('mcp-company-main').options.config.headers.Authorization !== 'Bearer ' + original.accessToken);
        } else await rotateInJournal(host, key, change === 'resource loss' ? 'ipr' : undefined);
      }
      return create(input);
    });
    t.mock.method(loader, 'update', async (id, patch) => {
      if (id === 'mcp-ipr-main' && patch.config) {
        attempts++;
        if (change === 'second rotation') await rotateInJournal(host, key);
      }
      return update(id, patch);
    });
    const restored = await webCall('restoreSnapshot', { snapshotId: removed.detail.snapshotId });
    const success = change === 'scheduled rotation' || change === 'journal rotation';
    assert.equal(restored.ok, success, restored.message);
    const row = await tables.get('connections').get('ipr-main');
    assert.equal(row?.auth.grantKey, success ? key : undefined);
    assert.equal(await mountedOAuthStatus(loader, 'ipr'), success ? 200 : null);
    assert.equal(attempts, change === 'resource loss' ? 1 : 2);
    assert.equal(await mountedOAuthStatus(loader, 'company'), 200, 'existing client must follow the latest rotation even after rollback');
    assert.equal(oauth.state.refreshCount, change === 'second rotation' ? 2 : 1);
    const current = await journal.get(key);
    assert.ok(current.accessToken !== original.accessToken);
    assert.ok((await tables.get('grants').get(key)).accessToken === current.accessToken);
    assert.equal(loader.entries.has('mcp-ipr-main'), success);
    await host.checkPrivate();
  });
}

test('shared OAuth snapshot reconciles a timed-out re-mount without waiting for late cleanup', { timeout: 10000 }, async t => {
  const host = await rotatingSharedGrant(t, { startupTimeoutMs: 1000 });
  const { key, loader, webCall, tables, tools } = host;
  assert.equal((await webCall('connect', { connectorId: 'ipr' })).detail.grantKey, key);
  const removed = await webCall('disconnect', { key: 'ipr-main' });
  const create = loader.create.bind(loader);
  const update = loader.update.bind(loader);
  const remove = loader.remove.bind(loader);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let cleaning = false;
  t.mock.method(loader, 'create', async input => {
    if (input.id === 'mcp-ipr-main') await rotateInJournal(host, key);
    return create(input);
  });
  t.mock.method(loader, 'update', async (id, patch) => {
    if (id === 'mcp-ipr-main' && patch.config) await gate;
    return update(id, patch);
  });
  t.mock.method(loader, 'remove', async id => {
    if (id === 'mcp-ipr-main') { cleaning = true; await gate; }
    return remove(id);
  });
  const denied = () => [...tools.guards].some(guard => guard({ name: 'mcp__ipr-main__lookup', agent: { id: 'other' } }));
  try {
    await expectStartupTimeout(webCall('restoreSnapshot', { snapshotId: removed.detail.snapshotId }));
    assert.ok(cleaning && denied());
    assert.equal(await tables.get('connections').get('ipr-main'), undefined);
  } finally { release(); }
  await waitFor(() => !loader.entries.has('mcp-ipr-main') && !denied());
  assert.equal(await mountedOAuthStatus(loader, 'company'), 200);
});

// Keep the original startup in flight until the foreground rollback returns.
// Its late update must not win over the credential published during cleanup.
async function timeOutOAuthRestore(t, host, snapshotId, { onStart, onCleanup, onRemount } = {}) {
  const { loader, tools, webCall } = host;
  const update = loader.update.bind(loader);
  const gate = holdStartup(t);
  let started = false, cleaning = false;
  t.mock.method(loader, 'update', async (id, patch) => {
    if (id === 'mcp-company-main' && patch.config) {
      if (!started) {
        started = true;
        await onStart?.();
        await gate.pending;
      } else if (cleaning && onRemount) {
        await onRemount();
        onRemount = undefined;
      }
    }
    return update(id, patch);
  });
  const denied = () => [...tools.guards].some(guard => guard({ name: 'mcp__company-main__lookup', agent: { id: 'other' } }));
  try {
    await expectStartupTimeout(webCall('restoreSnapshot', { snapshotId }));
    assert.ok(started && denied());
    await onCleanup?.();
    assert.ok(denied(), 'a peer rotation must not release the pending client');
  } finally {
    cleaning = true;
    gate.resume();
  }
  await waitFor(() => !denied());
  assert.equal(onRemount, undefined);
}

for (const change of ['rotation before timeout', 'rotation during cleanup', 'rotation during remount', 'resource loss during cleanup']) {
  test('shared OAuth timeout rollback reconciles the original grant: ' + change, { timeout: 15000 }, async t => {
    const tokenResources = ['company', 'ipr'];
    const host = await rotatingSharedGrant(t, { tokenResources, seedPrivate: false, startupTimeoutMs: 1000 });
    setOAuthOwner(host);
    const { key, webCall, tables, loader, logs, journal } = host;
    // Keep the snapshot grant on a disabled peer. Rollback must reload the
    // current binding shared with risk, not the snapshot's target grant.
    assert.equal((await webCall('connect', { connectorId: 'ipr' })).detail.grantKey, key);
    assert.ok((await webCall('setEnabled', { key: 'ipr-main', enabled: false })).ok);
    const snapshotId = (await webCall('createSnapshot')).detail.id;
    tokenResources.push('risk');
    const connecting = webCall('connect', { connectorId: 'risk' });
    await autoApproveAt(logs, 1);
    const connected = await connecting;
    assert.ok(connected.ok, connected.message);
    const original = connected.detail.grantKey;
    assert.notEqual(original, key);
    assert.equal(await mountedOAuthStatus(loader, 'company'), 200);
    const excluded = change === 'resource loss during cleanup';
    const rotate = () => rotateInJournal(host, original, excluded ? 'company' : undefined);
    await timeOutOAuthRestore(t, host, snapshotId, {
      onStart: change === 'rotation before timeout' ? rotate : undefined,
      onCleanup: change.endsWith('during cleanup') ? rotate : undefined,
      onRemount: change === 'rotation during remount' ? rotate : undefined,
    });
    assert.equal((await tables.get('connections').get('company-main')).auth.grantKey, original);
    assert.equal(await mountedOAuthStatus(loader, 'company'), excluded ? null : 200);
    assert.equal(await mountedOAuthStatus(loader, 'risk'), 200);
    const latest = await journal.get(original);
    assert.ok((await tables.get('grants').get(original)).accessToken === latest.accessToken);
    if (!excluded) {
      assert.equal(loader.resolve('mcp-company-main').options.config.failOnStartupError, false);
      assert.ok((await webCall('reconnect', { key: 'company-main' })).ok);
      assert.equal(await mountedOAuthStatus(loader, 'company'), 200);
    }
  });
}

test('shared OAuth timeout rollback adopts a peer refresh after foreground return: DSH JSON', {
  skip: !storageAnchor, timeout: 15000,
}, async t => {
  const seed = await rotatingSharedGrant(t, { seedPrivate: false, startupTimeoutMs: 1000 });
  const { key, original, journal, apply, config } = seed;
  const connection = await seed.tables.get('connections').get('company-main');
  await seed.dispose();
  const { openDomain, openOAuthHost } = await realStorageFixture(t);
  const initial = await openDomain();
  await initial.tables.get('connections').put(connection.key, connection);
  await initial.tables.get('grants').put(key, original);
  await initial.close();
  const reader = await openOAuthHost();
  await apply(reader.ctx, config);
  const snapshotId = (await reader.webCall('createSnapshot')).detail.id;
  const writer = await openOAuthHost();
  await apply(writer.ctx, config);
  const refreshWriter = seed.scheduledRefresh;
  const header = host => host.loader.entries.get('mcp-company-main')?.options.config.headers.Authorization;
  await timeOutOAuthRestore(t, reader, snapshotId, { onCleanup: async () => {
    refreshWriter();
    await waitFor(() => header(writer) && header(writer) !== 'Bearer ' + original.accessToken);
    assert.equal(await mountedOAuthStatus(writer.loader, 'company'), 200);
  } });
  assert.equal(await mountedOAuthStatus(reader.loader, 'company'), 200);
  assert.equal(seed.oauth.state.refreshAttempts, 1);
  const latest = await journal.get(key);
  assert.ok(header(reader) === 'Bearer ' + latest.accessToken);
  assert.ok((await reader.tables.get('grants').get(key)).accessToken === latest.accessToken);
});

for (const action of ['restore', 'rebind']) {
  test('shared OAuth resource loss during ' + action + ' never passes the narrowed credential to an existing client',
    { timeout: 15000 }, async t => {
      const host = await rotatingSharedGrant(t);
      setOAuthOwner(host);
      const { key, loader, webCall, tables, dispose, apply, config } = host;
      assert.equal((await webCall('connect', { connectorId: 'ipr' })).detail.grantKey, key);
      const snapshot = await webCall('createSnapshot');
      const update = loader.update.bind(loader);
      let narrowed, received = false;
      t.mock.method(loader, 'update', async (id, patch) => {
        if (id === 'mcp-ipr-main' && patch.config) {
          narrowed ??= await rotateInJournal(host, key, 'ipr');
          received ||= patch.config.headers.Authorization === 'Bearer ' + narrowed.accessToken;
        }
        return update(id, patch);
      });
      const result = action === 'restore' ? await webCall('restoreSnapshot', { snapshotId: snapshot.detail.id })
        : await webCall('connect', { connectorId: 'ipr' });
      assert.ok(narrowed);
      assert.equal(result.ok, false, result.message);
      assert.equal(received, false, 'rollback supplied a credential that no longer covers the resource');
      assert.equal((await tables.get('connections').get('ipr-main')).auth.grantKey, key);
      assert.equal(await mountedOAuthStatus(loader, 'ipr'), null);
      assert.equal((await webCall('reconnect', { key: 'ipr-main' })).ok, false);
      const listed = await webCall('toolsList', { connectorId: 'ipr', connectionKey: 'ipr-main' });
      assert.equal(listed.detail.servers[0].errorKind, 'auth');
      assert.equal(received, false);
      await dispose();
      const reopened = oauthSessionHost(t, { shared: { tables } });
      await apply(reopened.ctx, config);
      assert.equal(await mountedOAuthStatus(reopened.loader, 'ipr'), null);
      assert.equal(await mountedOAuthStatus(reopened.loader, 'company'), 200);
    });
}

for (const rotateAgain of [false, true]) {
  test('shared OAuth snapshot reconciles two grants ' + (rotateAgain ? 'and rejects a late rotation of the first' : 'independently'),
    { timeout: 15000 }, async t => {
      const tokenResources = ['company'];
      const host = await rotatingSharedGrant(t, { tokenResources, seedPrivate: false });
      const { key, logs, webCall, loader, journal, tables } = host;
      setOAuthOwner(host);
      tokenResources[0] = 'risk';
      const pending = webCall('connect', { connectorId: 'risk' });
      await autoApproveAt(logs, 1);
      const second = await pending;
      assert.ok(second.ok, second.message);
      assert.notEqual(second.detail.grantKey, key);
      tokenResources.push('company');
      const grants = new Map([['company', key], ['risk', second.detail.grantKey]]);
      const snapshot = await webCall('createSnapshot');
      assert.equal(snapshot.detail.oauthConnectionCount, 2);
      for (const id of grants.keys()) {
        assert.ok((await webCall('setEnabled', { key: id + '-main', enabled: false })).ok);
      }
      // Rotate both after the first two configs have been built. A second
      // change to the first grant during the last re-mount invalidates the batch.
      const update = loader.update.bind(loader);
      let launches = 0;
      t.mock.method(loader, 'update', async (id, patch) => {
        if (patch.config && !patch.disabled) {
          launches++;
          if (launches === 2) for (const grant of grants.values()) await rotateInJournal(host, grant);
          if (launches === 4 && rotateAgain) await rotateInJournal(host, key);
        }
        return update(id, patch);
      });
      const result = await webCall('restoreSnapshot', { snapshotId: snapshot.detail.id });
      assert.equal(result.ok, !rotateAgain, result.message);
      for (const [id, grant] of grants) {
        const row = await tables.get('connections').get(id + '-main');
        assert.equal(row.auth.grantKey, grant);
        assert.equal(row.enabled, !rotateAgain);
        assert.equal(await mountedOAuthStatus(loader, id), rotateAgain ? null : 200);
        assert.ok((await tables.get('grants').get(grant)).accessToken === (await journal.get(grant)).accessToken);
      }
      assert.equal(launches, 4);
    });
}

for (const action of ['disconnect', 'restore removal', 'disable', 'failed disconnect']) {
  test('session allowlist shared OAuth rotation respects ' + action + ' while the Host is detached',
    { timeout: 15000 }, async t => {
      const { ConnectionStore } = await import('../lib/stores.js');
      const host = await rotatingSharedGrant(t);
      const { webCall, legacyConnection, loader, refresh, oauth, tables, original, tools } = host;
      const browser = { id: 'browser', principal: { kind: 'owner' } };
      legacyConnection.browserPeer = browser;
      legacyConnection.admit = () => ({ peer: browser });
      const key = 'company-main', id = 'mcp-company-main';
      const peer = await webCall('connect', { connectorId: 'ipr' });
      assert.ok(peer.ok, peer.message);
      const { detail: { revision } } = await webCall('sessionAllowlist', { key });
      const saved = await webCall('setInjectionMode', {
        key, mode: 'session-allowlist', sessionIds: [], expectedRevision: revision,
      });
      assert.ok(saved.ok, saved.message);
      const denied = () => [...tools.guards].some(guard => guard({ name: 'mcp__company-main__lookup', agent: { id: 'other' } }));
      assert.ok(denied());

      // The Host is already gone (or disabled), but the old row is still
      // live until storage commits. Another client must rotate independently.
      const disable = action === 'disable', rollback = action === 'failed disconnect';
      const method = disable ? 'put' : 'delete';
      const write = ConnectionStore.prototype[method];
      const peerConfig = () => loader.entries.get('mcp-ipr-main').options.config;
      let remounted;
      t.mock.method(ConnectionStore.prototype, method, async function (value) {
        if ((disable ? value.key : value) === key && remounted === undefined) {
          refresh();
          await waitFor(() => peerConfig().headers.Authorization !== 'Bearer ' + original.accessToken);
          remounted = loader.entries.get(id)?.disabled === false;
          if (rollback) throw new Error('synthetic write failure after rotation');
        }
        return write.call(this, value);
      });
      let result;
      if (action === 'restore removal') {
        const snapshotId = 'before-company';
        await tables.get('snapshots').put(snapshotId, {
          key: snapshotId, reason: 'oauth-connect', createdAt: Date.now(), updatedAt: Date.now(),
          targetKeys: [key], records: [], absentKeys: [key],
        });
        result = await webCall('restoreSnapshot', { snapshotId });
      } else {
        result = await webCall(disable ? 'setEnabled' : 'disconnect', { key, enabled: false });
      }
      assert.equal(result.ok, !rollback, result.message);
      assert.equal(remounted, false, 'refresh must not recreate or enable the detached client');
      assert.equal(oauth.state.refreshCount, 1);
      const stored = await tables.get('connections').get(key);
      if (disable || rollback) {
        assert.equal(stored.enabled, !disable);
        assert.equal(loader.entries.get(id)?.disabled, disable);
        assert.ok(denied());
      } else {
        assert.equal(stored, undefined);
        assert.equal(loader.entries.has(id), false);
      }
      if (!rollback) {
        const again = disable ? await webCall('setEnabled', { key, enabled: true })
          : await webCall('connect', { connectorId: 'company' });
        assert.ok(again.ok, again.message);
      }
      const { url, headers } = loader.entries.get(id).options.config;
      assert.ok(headers.Authorization === peerConfig().headers.Authorization);
      assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 200);
      await host.dispose();
      const restarted = oauthSessionHost(t, { shared: { tables } });
      await host.apply(restarted.ctx, host.config);
      const restored = restarted.loader.entries.get(id).options.config;
      assert.ok(restored.headers.Authorization === headers.Authorization);
      assert.equal(oauth.state.refreshCount, 1, 'restart should reuse the saved rotation');
    });
}

for (const fail of [false, true]) {
  test('shared OAuth rotation survives ' + (fail ? 'failed Host attachment' : 'concurrent attachment publication'),
    { timeout: 15000 }, async t => {
      const { GrantStore } = await import('../lib/stores.js');
      const { existsSync } = await import('node:fs');
      const { key, journal, refresh, original, oauth, loader, tables, webCall } = await rotatingSharedGrant(t);
      const locked = () => existsSync(journal.lockPath(key));
      let refreshed = false, lockedInHost = false, triggered = false;
      const update = loader.update.bind(loader);
      t.mock.method(loader, 'update', async (id, patch) => {
        if (id === 'mcp-company-main' && oauth.state.refreshCount) {
          lockedInHost ||= locked();
          refreshed = true;
        }
        return update(id, patch);
      });
      if (fail) {
        t.mock.method(loader, 'create', async input => {
          assert.equal(input.id, 'mcp-ipr-main');
          lockedInHost ||= locked();
          triggered = true;
          refresh();
          await waitFor(() => refreshed);
          throw new Error('synthetic Host failure after rotation');
        });
      } else {
        const put = GrantStore.prototype.put;
        t.mock.method(GrantStore.prototype, 'put', async function (grant) {
          const saved = await put.call(this, grant);
          if (!triggered && grant.key === key && grant.connectorIds.includes('ipr')) {
            triggered = true;
            refresh();
            // Without serialization the refresh can finish before put returns.
            // With the journal lock it must wait until publication completes.
            if (!locked()) await waitFor(() => refreshed);
          }
          return saved;
        });
      }
      const attached = await webCall('connect', { connectorId: 'ipr' });
      assert.ok(triggered);
      assert.equal(attached.ok, !fail, attached.message);
      await waitFor(() => refreshed);
      assert.equal(oauth.state.refreshCount, 1);
      const stored = await tables.get('grants').get(key);
      const durable = await journal.get(key);
      const status = (await webCall('status')).detail.items.find(item => item.key === 'company-main');
      assert.equal(status.grant.accessTokenExpiresAt, stored.accessTokenExpiresAt);
      assert.ok(stored.accessTokenExpiresAt > original.accessTokenExpiresAt, 'the rotated grant must remain active');
      assert.ok(oauth.state.refreshTokens.has(stored.refreshToken));
      assert.ok(durable.refreshToken === stored.refreshToken && durable.accessToken === stored.accessToken);
      assert.deepEqual(durable.connectorIds.sort(), fail ? ['company'] : ['company', 'ipr']);
      assert.deepEqual(stored.connectorIds.sort(), durable.connectorIds);
      assert.equal(lockedInHost, false, 'Host callbacks must run outside the refresh lock');
      if (!fail) await webCall('disconnect', { key: 'ipr-main' });
      await webCall('disconnect', { key: 'company-main' });
      assert.ok(oauth.state.revokedRefresh.has(stored.refreshToken), 'disconnect must use the rotated in-memory token');
    });
}

test('shared OAuth rotation during a successful Host startup updates the new client', { timeout: 15000 }, async t => {
  const { key, journal, original, loader, refresh, webCall } = await rotatingSharedGrant(t);
  const create = loader.create.bind(loader);
  const update = loader.update.bind(loader);
  let refreshed = false;
  t.mock.method(loader, 'update', async (id, patch) => {
    if (id === 'mcp-company-main') refreshed = true;
    return update(id, patch);
  });
  t.mock.method(loader, 'create', async input => {
    refresh();
    await waitFor(() => refreshed);
    return create(input);
  });
  const result = await webCall('connect', { connectorId: 'ipr' });
  assert.equal(result.ok, true, result.message);
  const current = await journal.get(key);
  assert.ok(current.accessToken !== original.accessToken);
  const { url, headers } = loader.entries.get('mcp-ipr-main').options.config;
  assert.ok(headers.Authorization === 'Bearer ' + current.accessToken, 'new attachment must use the rotated token');
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 200);
});

test('shared OAuth rotation narrowing during Host startup rolls the attachment back', { timeout: 15000 }, async t => {
  const { key, journal, loader, tables, webCall } = await rotatingSharedGrant(t);
  const create = loader.create.bind(loader);
  t.mock.method(loader, 'create', async input => {
    await create(input);
    await journal.withLock(key, async () => {
      const current = await journal.get(key);
      await journal.put({ ...current, refreshToken: 'narrower-refresh', accessToken: 'narrower-access',
        authorizedResources: current.authorizedResources.filter(url => !url.includes('/ipr/')) });
    });
  });
  const result = await webCall('connect', { connectorId: 'ipr' });
  assert.equal(result.ok, false);
  assert.equal(loader.entries.has('mcp-ipr-main'), false);
  assert.equal(await tables.get('connections').get('ipr-main'), undefined);
  const current = await journal.get(key);
  assert.ok(current.refreshToken === 'narrower-refresh');
  assert.deepEqual(current.connectorIds, ['company']);
  assert.ok((await tables.get('grants').get(key)).refreshToken === current.refreshToken);
});

test('shared OAuth rotation coalesces concurrent refreshes before waiting for the lock', async t => {
  const { refresh, oauth, webCall } = await rotatingSharedGrant(t);
  refresh();
  refresh();
  const result = await webCall('connect', { connectorId: 'ipr' });
  assert.equal(result.ok, true, result.message);
  assert.equal(oauth.state.refreshCount, 1);
});

test('shared OAuth rotation keeps the live credential across a failed write and later membership edit', async t => {
  const { GrantJournal } = await import('../lib/grant-journal.js');
  const { key, journal, original, refresh, oauth, logs, tables, webCall } = await rotatingSharedGrant(t);
  t.mock.method(GrantJournal.prototype, 'put', async () => { throw new Error('synthetic journal failure'); }, { times: 1 });
  refresh();
  await waitFor(() => logs.some(line => line.includes('OAuth grant refresh failed')));
  // Another writer changed only membership while the rotated token was in memory.
  await journal.withLock(key, () => journal.put({
    ...original, connectorIds: ['company', 'risk'], updatedAt: Date.now(),
  }));
  const result = await webCall('connect', { connectorId: 'ipr' });
  assert.ok(result.ok, result.message);
  const current = await journal.get(key);
  assert.ok(oauth.state.refreshTokens.has(current.refreshToken), 'a membership edit is not a newer credential');
  assert.deepEqual(current.connectorIds.sort(), ['company', 'ipr', 'risk']);
  assert.ok((await tables.get('grants').get(key)).refreshToken === current.refreshToken);
  await webCall('disconnect', { key: 'ipr-main' });
  await webCall('disconnect', { key: 'company-main' });
  assert.equal(oauth.state.refreshTokens.size, 0);
});

test('disconnect revokes the live OAuth rotation even if writing its journal failed', async t => {
  const { GrantJournal } = await import('../lib/grant-journal.js');
  const { refresh, oauth, logs, webCall } = await rotatingSharedGrant(t);
  t.mock.method(GrantJournal.prototype, 'put', async () => { throw new Error('synthetic journal failure'); }, { times: 1 });
  refresh();
  await waitFor(() => logs.some(line => line.includes('OAuth grant refresh failed')));
  assert.equal(oauth.state.refreshCount, 1);
  const removed = await webCall('disconnect', { key: 'company-main' });
  assert.equal(removed.detail.remoteRevocation, 'succeeded');
  assert.equal(oauth.state.refreshTokens.size, 0, 'revoking an obsolete token can also return 200');
});

test('session allowlist shared OAuth rotation protection prevents a stale DSH JSON Host recreating a retired journal', {
  skip: !storageAnchor, timeout: 15000,
}, async t => {
  const { key, original, config, tables, journal, apply, dispose } = await rotatingSharedGrant(t);
  const connection = await tables.get('connections').get('company-main');
  await dispose();
  const { openDomain, openOAuthHost } = await realStorageFixture(t);
  const initial = await openDomain();
  await initial.tables.get('connections').put(connection.key, connection);
  await initial.tables.get('grants').put(key, original);
  await initial.close();
  const boot = async () => {
    const host = await openOAuthHost();
    await apply(host.ctx, config);
    return host;
  };
  const first = await boot(), stale = await boot();
  assert.equal((await first.webCall('disconnect', { key: 'company-main' })).ok, true);
  assert.equal(await journal.get(key), undefined);
  const result = await stale.webCall('connect', { connectorId: 'ipr' });
  assert.equal(result.ok, false);
  assert.ok(!await journal.get(key), 'failed stale attachment must not resurrect a retired journal');
});

for (const covered of [true, false]) {
  test('session allowlist DSH JSON Host adopts a peer rotation ' + (covered ? 'for an existing client' : 'without granting an excluded resource'), {
    skip: !storageAnchor, timeout: 15000,
  }, async t => {
    const seed = await rotatingSharedGrant(t);
    const { key, journal, original, oauth, apply, config } = seed;
    const company = await seed.tables.get('connections').get('company-main');
    const disabled = await seed.tables.get('connections').get('risk-main');
    await seed.dispose();
    const { openDomain, openOAuthHost } = await realStorageFixture(t);
    const initial = await openDomain();
    const sessionIds = ['private-a', 'private-c'];
    await initial.tables.get('connections').put(company.key, {
      ...company, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds },
    });
    await initial.tables.get('connections').put(disabled.key, { ...disabled, auth: { mode: 'oauth', grantKey: key } });
    await initial.tables.get('grants').put(key, original);
    await initial.close();

    const boot = async () => {
      const host = await openOAuthHost({ workspaces: [
        { id: 'one', sessionIds: ['private-a', 'private-b'] }, { id: 'two', sessionIds: ['private-c'] },
      ] });
      setOAuthOwner(host);
      await apply(host.ctx, config);
      return host;
    };
    const writer = await boot();
    const refreshWriter = seed.scheduledRefresh;
    assert.notEqual(refreshWriter, seed.refresh);
    const move = { key: company.key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'one' };
    const preview = await writer.webCall('previewConnectionScope', move);
    assert.ok(preview.ok, preview.message);
    const moved = await writer.webCall('applyConnectionScope', { ...move, expectedRevision: preview.detail.baseRevision });
    assert.ok(moved.ok, moved.message);
    const reader = await boot();
    assert.notEqual(reader.tables, writer.tables);
    assert.notEqual(seed.scheduledRefresh, refreshWriter);
    assert.equal(await mountedOAuthStatus(writer.loader, 'company'), 200);
    assert.equal(await mountedOAuthStatus(reader.loader, 'company'), 200);

    refreshWriter();
    await waitFor(() => {
      const auth = writer.loader.entries.get('mcp-company-main')?.options.config.headers.Authorization;
      return auth && auth !== 'Bearer ' + original.accessToken;
    });
    assert.equal(await mountedOAuthStatus(writer.loader, 'company'), 200);
    const rotated = await journal.get(key);
    if (!covered) {
      await journal.withLock(key, () => journal.put({ ...rotated, updatedAt: Date.now(),
        authorizedResources: rotated.authorizedResources.filter(url => url !== company.url) }));
    }

    // Connecting another card adopts the journal credential. Existing clients
    // keep their bindings and must not need a second authorization or refresh.
    const attached = await reader.webCall('connect', { connectorId: 'ipr' });
    assert.ok(attached.ok, attached.message);
    assert.equal(attached.detail.grantKey, key);
    assert.equal(oauth.state.refreshAttempts, 1);
    assert.ok((await reader.tables.get('grants').get(key)).accessToken === rotated.accessToken);
    assert.equal(await mountedOAuthStatus(reader.loader, 'ipr'), 200);
    assert.equal(reader.loader.entries.has('mcp-risk-main'), false);
    assert.equal((await reader.tables.get('connections').get(disabled.key)).enabled, false);
    const row = await reader.tables.get('connections').get(company.key);
    assert.equal(row.auth.grantKey, key);
    assert.deepEqual(row.sessionAllowlist.sessionIds, sessionIds);
    if (covered) {
      assert.equal(await mountedOAuthStatus(reader.loader, 'company'), 200);
      const denied = id => [...reader.tools.guards].some(guard =>
        guard({ name: 'mcp__company-main__lookup', agent: { id, session: { id } } }));
      assert.equal(denied('private-a'), false);
      assert.ok(denied('private-b'), 'not in the session allowlist');
      assert.ok(denied('private-c'), 'not in the bound project');
    } else {
      assert.notEqual(await mountedOAuthStatus(reader.loader, 'company'), 200, 'excluded client must not receive the new token');
    }
  });
}

for (const confirmed of [true, false]) {
  test('session allowlist adopts a shared OAuth rotation respecting stdio confirmation=' + confirmed, async t => {
    const seed = await rotatingSharedGrant(t);
    const { key, tables, apply, config } = seed;
    await seed.dispose();
    const old = await tables.get('connections').get('company-main');
    const server = { serverKey: old.serverKey, serverName: old.serverName, transport: 'stdio', command: 'fixture',
      args: [], oauthResource: old.url, oauthTokenEnv: 'COMPANY_AUTH' };
    const { stdioLaunchFingerprint } = await import('../lib/index.js');
    config.connectors[0].servers = [{ ...config.connectors[0].servers[0], serverKey: 'http', serverName: 'company-http' }, server];
    await tables.get('connections').put(old.key, {
      ...old, ...server, url: undefined, oauthResource: undefined, sourceTrust: 'remote',
      stdioLaunchConfirmed: true, stdioLaunchFingerprint: confirmed ? stdioLaunchFingerprint(server) : 'outdated',
      injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['private-a'] },
    });
    const reader = oauthSessionHost(t, { shared: { tables } });
    await apply(reader.ctx, config);
    const entry = () => reader.loader.entries.get('mcp-company-main');
    assert.equal(Boolean(entry()), confirmed);
    const current = await rotateInJournal(seed, key);
    const attached = await reader.webCall('connect', { connectorId: 'ipr' });
    assert.ok(attached.ok, attached.message);
    assert.equal(Boolean(entry()), confirmed);
    if (confirmed) assert.ok(entry().options.config.env.COMPANY_AUTH === 'Bearer ' + current.accessToken);
    assert.equal(await mountedOAuthStatus(reader.loader, 'ipr'), 200);
  });
}

test('session allowlist adopts a shared OAuth rotation even when connector membership is unchanged', async t => {
  const host = await rotatingSharedGrant(t);
  const { key, journal, tables, oauth, config, apply } = host;
  assert.equal((await host.webCall('connect', { connectorId: 'ipr' })).detail.grantKey, key);
  await host.dispose();
  const company = await tables.get('connections').get('company-main');
  await tables.get('connections').put(company.key, {
    ...company, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['private-a'] },
  });
  const reader = oauthSessionHost(t, { shared: { tables } });
  setOAuthOwner(reader);
  await apply(reader.ctx, config);
  const rotated = await rotateInJournal(host, key);
  const attached = await reader.webCall('connect', { connectorId: 'ipr' });
  assert.equal(attached.ok, true, attached.message);
  assert.equal(attached.detail.grantKey, key);
  assert.equal(await mountedOAuthStatus(reader.loader, 'ipr'), 200);
  assert.equal(await mountedOAuthStatus(reader.loader, 'company'), 200);
  assert.ok((await tables.get('grants').get(key)).accessToken === rotated.accessToken);
  assert.equal((await journal.get(key)).updatedAt, rotated.updatedAt);
  assert.equal(oauth.state.refreshAttempts, 1);
});

test('disconnect does not reuse an OAuth grant after a journal read error', async t => {
  const { GrantJournal } = await import('../lib/grant-journal.js');
  const { webCall } = await rotatingSharedGrant(t);
  t.mock.method(GrantJournal.prototype, 'get', async () => { throw new Error('synthetic read failure'); }, { times: 1 });
  const removed = await webCall('disconnect', { key: 'company-main' });
  assert.equal(removed.detail.localCleanupFailed, true);
  assert.equal(removed.detail.requiresReauthorization, true);
  assert.equal(removed.detail.remoteRevocation, 'not-attempted');
  const restore = await webCall('restoreSnapshot', { snapshotId: removed.detail.snapshotId });
  assert.equal(restore.ok, false);
});

for (const coversTarget of [true, false]) {
  test('shared OAuth rotation in another Host ' + (coversTarget ? 'is adopted before mounting' : 'can narrow the authorized resources'),
    { timeout: 15000 }, async t => {
      const { key, journal, original, tables, loader, webCall, oauth } = await rotatingSharedGrant(t);
      const { refreshAccessToken } = await import('../lib/oauth.js');
      // Same millisecond, different tokens. The domain table is still cached.
      const newer = await journal.withLock(key, async () => {
        const token = await refreshAccessToken(oauth.base + '/oauth/token', original);
        return journal.put({ ...original, accessToken: token.accessToken, refreshToken: token.refreshToken,
          authorizedResources: original.authorizedResources.filter(url => coversTarget || !url.includes('/ipr/')) });
      });
      const result = await webCall('connect', { connectorId: 'ipr' });
      assert.equal(result.ok, coversTarget, result.message);
      assert.ok((await journal.get(key)).refreshToken === newer.refreshToken);
      const mounted = loader.entries.get('mcp-ipr-main');
      if (coversTarget) {
        assert.ok(mounted.options.config.headers.Authorization === 'Bearer ' + newer.accessToken);
        assert.ok((await tables.get('grants').get(key)).refreshToken === newer.refreshToken);
      } else {
        assert.equal(mounted, undefined);
        assert.equal(await tables.get('connections').get('ipr-main'), undefined);
      }
      const { url, headers } = loader.entries.get('mcp-company-main').options.config;
      assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 200, 'existing client must follow the adopted rotation');
      assert.equal(oauth.state.refreshAttempts, 1);
    });
}

test('并发进程轮换 refresh token 后重读持久化 Grant，避免误判重新授权', { timeout: 10000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company'] });
  const baseGrantTable = makeTable();
  let storageReads = 0;
  const grantKey = 'grant:default:rotated-elsewhere';
  const oldRefreshToken = 'refresh-token-used-by-other-process';
  const newRefreshToken = 'refresh-token-persisted-by-other-process';
  const now = Date.now();
  const connector = {
    id: 'refresh-rotation', name: '跨进程轮换',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'rotation-test' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'refresh-rotation-company', transport: 'streamable-http', headers: {} }],
  };
  oauth.state.clients.set('stored-client', { clientSecret: undefined, tokenEndpointAuthMethod: 'none' });
  oauth.state.refreshTokens.set(newRefreshToken, { accessToken: 'expired', clientId: 'stored-client', expiresIn: 3600 });
  const oldGrant = {
    key: grantKey, issuer: oauth.base, clientId: 'stored-client', tokenEndpointAuthMethod: 'none',
    scope: 'mcp:tools', account: 'default', accessToken: 'expired-access', accessTokenExpiresAt: now - 1_000,
    refreshToken: oldRefreshToken, authorizedResources: [connector.servers[0].url], connectorIds: [connector.id], updatedAt: now - 10_000,
  };
  const rotatedGrant = { ...oldGrant, refreshToken: newRefreshToken, updatedAt: now };
  await baseGrantTable.put(grantKey, oldGrant);
  const grants = {
    ...baseGrantTable,
    async get(key) {
      storageReads += 1;
      if (storageReads === 1) await baseGrantTable.put(grantKey, rotatedGrant);
      return baseGrantTable.get(key);
    },
  };
  const shared = { tables: new Map([['connections', makeTable()], ['grants', grants], ['catalog', makeTable()]]) };
  await shared.tables.get('connections').put('refresh-rotation-company', {
    key: 'refresh-rotation-company', connectorId: connector.id, kind: 'oauth', name: connector.name,
    serverKey: 'company', transport: 'streamable-http', url: connector.servers[0].url,
    serverName: 'refresh-rotation-company', headers: {}, auth: { mode: 'oauth', grantKey },
    enabled: true, createdAt: now, updatedAt: now,
  });
  const { ctx, tools, loader, logs } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const status = await tools.defs.get('mcp_connector_status').execute({});
    assert.equal(status.detail.items[0].grant.needsReauth, false);
    assert.ok(loader.entries.has('mcp-refresh-rotation-company'));
    assert.equal(oauth.state.refreshCount, 1);
    assert.ok(logs.some((line) => /concurrent rotation|cross-process journal token/.test(line)));
  } finally {
    await oauth.close();
  }
});

test('两个 DSH Host 同时刷新时只轮换一次 Refresh Token', { timeout: 15000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company'] });
  const journalDir = await mkdtemp(join(tmpdir(), 'mcp-cross-process-'));
  const grantKey = 'grant:default:cross-process';
  const now = Date.now();
  const connector = {
    id: 'cross-process', name: '跨 Host 刷新',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'cross-process-test' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'cross-process-company', transport: 'streamable-http', headers: {} }],
  };
  oauth.state.clients.set('cross-process-client', { clientSecret: undefined, tokenEndpointAuthMethod: 'none' });
  oauth.state.refreshTokens.set('cross-process-refresh', {
    accessToken: 'expired', clientId: 'cross-process-client', expiresIn: 3600,
  });
  const storedGrant = {
    key: grantKey, issuer: oauth.base, clientId: 'cross-process-client', tokenEndpointAuthMethod: 'none',
    scope: 'mcp:tools', account: 'default', accessToken: 'expired-access', accessTokenExpiresAt: now - 1_000,
    refreshToken: 'cross-process-refresh', authorizedResources: [connector.servers[0].url],
    connectorIds: [connector.id], updatedAt: now - 10_000,
  };
  function hostState() {
    const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
    return shared.tables.get('grants').put(grantKey, { ...storedGrant }).then(async () => {
      await shared.tables.get('connections').put('cross-process-company', {
        key: 'cross-process-company', connectorId: connector.id, kind: 'oauth', name: connector.name,
        serverKey: 'company', transport: 'streamable-http', url: connector.servers[0].url,
        serverName: 'cross-process-company', headers: {}, auth: { mode: 'oauth', grantKey },
        enabled: true, createdAt: now, updatedAt: now,
      });
      return shared;
    });
  }
  try {
    const [sharedA, sharedB] = await Promise.all([hostState(), hostState()]);
    const hostA = makePluginContext({ shared: sharedA });
    const hostB = makePluginContext({ shared: sharedB });
    const { apply } = await import('../lib/index.js');
    await Promise.all([
      apply(hostA.ctx, baseConfig({ connectors: [connector], __grantJournalDir: journalDir })),
      apply(hostB.ctx, baseConfig({ connectors: [connector], __grantJournalDir: journalDir })),
    ]);

    assert.equal(oauth.state.refreshCount, 1, '一次性 Refresh Token 只能被一个 Host 消耗');
    for (const host of [hostA, hostB]) {
      const status = await host.tools.defs.get('mcp_connector_status').execute({});
      assert.equal(status.detail.items[0].grant.needsReauth, false);
      assert.ok(host.loader.entries.has('mcp-cross-process-company'));
    }
    assert.ok(
      [...hostA.logs, ...hostB.logs].some((line) => line.includes('cross-process journal token')),
      '等待者应采用首个 Host 写入的新 Token',
    );
  } finally {
    await oauth.close();
    await rm(journalDir, { recursive: true, force: true });
  }
});

test('grantSharing=issuer 不跨 MCP 资源域复用 Bearer Token', { timeout: 30000 }, async () => {
  const firstOAuth = await createMockQccServer({ tokenResources: ['company'] });
  const secondOAuth = await createMockQccServer({ tokenResources: ['risk'] });
  const { ctx, tools, logs } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const auth = { mode: 'oauth2-pkce', issuer: firstOAuth.base, scope: 'mcp:tools', clientName: 'origin-fence', grantSharing: 'issuer' };
  const connectors = [
    { id: 'origin-first', name: '域一', auth, servers: [{ serverKey: 'company', url: `${firstOAuth.base}/mcp/company/stream`, serverName: 'origin-first', transport: 'streamable-http', headers: {} }] },
    { id: 'origin-second', name: '域二', auth, servers: [{ serverKey: 'risk', url: `${secondOAuth.base}/mcp/risk/stream`, serverName: 'origin-second', transport: 'streamable-http', headers: {} }] },
  ];
  try {
    await apply(ctx, baseConfig({ connectors }));
    const connect = tools.defs.get('mcp_connector_connect');
    const first = connect.execute({ connectorId: 'origin-first' }, { signal: undefined });
    await autoApproveAt(logs, 0);
    assert.equal((await first).ok, true);

    const second = connect.execute({ connectorId: 'origin-second' }, { signal: undefined });
    await autoApproveAt(logs, 1);
    const secondResult = await second;
    assert.equal(secondResult.ok, true, secondResult.message);
    assert.equal(secondResult.detail.reusedGrant, undefined);
    assert.equal(extractAuthorizeUrls(logs).length, 2, '不同资源域必须分别授权，不能复用现有 Bearer Token');
    assert.equal(firstOAuth.state.registrationCount, 1);
    assert.equal(secondOAuth.state.registrationCount, 1);
  } finally {
    await firstOAuth.close();
    await secondOAuth.close();
  }
});

test('重新 OAuth 授权成功后撤销并删除已不再引用的旧 grant', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company'], uniqueClientIds: true });
  const { ctx, tools, logs, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  const connector = {
    id: 'oauth-reauth',
    name: '重新授权演示',
    category: '开发工具',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'test-client' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'oauth-reauth-company', transport: 'streamable-http', headers: {} }],
  };

  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const connect = tools.defs.get('mcp_connector_connect');

    const first = connect.execute({ connectorId: connector.id }, { signal: undefined });
    await autoApproveAt(logs, 0);
    const firstResult = await first;
    assert.equal(firstResult.ok, true, firstResult.message);

    const second = connect.execute({ connectorId: connector.id }, { signal: undefined });
    await autoApproveAt(logs, 1);
    const secondResult = await second;
    assert.equal(secondResult.ok, true, secondResult.message);
    assert.notEqual(secondResult.detail.grantKey, firstResult.detail.grantKey);
    assert.equal(secondResult.detail.retiredGrantCount, 1);
    assert.equal(await tables.get('grants').get(firstResult.detail.grantKey), undefined, '旧 grant 应从本地存储删除');
    assert.equal([...tables.get('grants').entries()].length, 1, '重新授权后只保留当前 grant');
    assert.equal(oauth.state.revokedRefresh.size, 1, '旧 refresh token 应尽力撤销');
  } finally {
    await oauth.close();
  }
});

test('启动时自动清理历史孤立 grant，并保留连接仍引用的 grant', async () => {
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const now = Date.now();
  const referencedKey = 'grant:default:referenced';
  const orphanKey = 'grant:default:orphan';
  const grantBase = {
    issuer: 'https://oauth.example.com',
    clientName: 'startup-prune-test',
    scope: 'mcp:tools',
    account: 'default',
    accessToken: 'test-access-token',
    accessTokenExpiresAt: now + 60_000,
    refreshToken: 'test-refresh-token',
    authorizedResources: ['https://mcp.example.com/stream'],
    connectorIds: ['startup-prune'],
    updatedAt: now,
  };
  await shared.tables.get('grants').put(referencedKey, { ...grantBase, key: referencedKey, clientId: 'referenced-client' });
  await shared.tables.get('grants').put(orphanKey, { ...grantBase, key: orphanKey, clientId: 'orphan-client' });
  await shared.tables.get('connections').put('startup-prune-server', {
    key: 'startup-prune-server',
    connectorId: 'startup-prune',
    kind: 'oauth',
    name: '启动清理演示',
    serverKey: 'server',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/stream',
    serverName: 'startup-prune-server',
    headers: {},
    auth: { mode: 'oauth', grantKey: referencedKey },
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });

  const { ctx, logs } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());

  assert.ok(await shared.tables.get('grants').get(referencedKey), '连接仍引用的 grant 必须保留');
  assert.equal(await shared.tables.get('grants').get(orphanKey), undefined, '历史孤立 grant 应删除');
  assert.equal([...shared.tables.get('grants').entries()].length, 1);
  assert.ok(logs.some((line) => line.includes('removed 1 unreferenced OAuth grant(s)')));
});

test('启动刷新遇到暂时性 OAuth 故障时记录原因、自动重试且不要求重新授权', { timeout: 10000 }, async () => {
  const oauth = await createMockQccServer({ refreshFailures: 1 });
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const grantKey = 'grant:default:transient';
  const refreshToken = 'sensitive-refresh-token-transient';
  const connector = {
    id: 'refresh-transient', name: '刷新暂时故障',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'refresh-test' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'refresh-transient-company', transport: 'streamable-http', headers: {} }],
  };
  oauth.state.clients.set('stored-client', { clientSecret: undefined, tokenEndpointAuthMethod: 'none' });
  oauth.state.refreshTokens.set(refreshToken, { accessToken: 'expired', clientId: 'stored-client', expiresIn: 3600 });
  await shared.tables.get('grants').put(grantKey, {
    key: grantKey, issuer: oauth.base, clientId: 'stored-client', tokenEndpointAuthMethod: 'none',
    scope: 'mcp:tools', account: 'default', accessToken: 'expired-access-token',
    accessTokenExpiresAt: Date.now() - 1_000, refreshToken,
    authorizedResources: [`${oauth.base}/mcp/company/stream`], connectorIds: [connector.id], updatedAt: Date.now(),
  });
  await shared.tables.get('connections').put('refresh-transient-company', {
    key: 'refresh-transient-company', connectorId: connector.id, kind: 'oauth', name: connector.name,
    serverKey: 'company', transport: 'streamable-http', url: `${oauth.base}/mcp/company/stream`,
    serverName: 'refresh-transient-company', headers: {}, auth: { mode: 'oauth', grantKey },
    enabled: true, createdAt: Date.now(), updatedAt: Date.now(),
  });
  const { ctx, tools, logs, loader } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ connectors: [connector], refreshRetryBaseMs: 1_000, refreshRetryMaxMs: 1_000 }));
    const statusDuringRetry = await tools.defs.get('mcp_connector_status').execute({});
    assert.equal(statusDuringRetry.detail.items[0].connectionState, 'recovering');
    assert.equal(statusDuringRetry.detail.items[0].grant.needsReauth, false);
    assert.equal(statusDuringRetry.detail.items[0].grant.refreshFailureKind, 'transient');
    assert.ok(logs.some((line) => line.includes('phase=startup') && line.includes('code=server_error') && line.includes('classification=transient')));
    assert.doesNotMatch(logs.join('\n'), new RegExp(refreshToken));

    await waitFor(() => oauth.state.refreshCount === 1 && loader.entries.has('mcp-refresh-transient-company'), { timeout: 5000 });
    const stored = await shared.tables.get('grants').get(grantKey);
    assert.ok(stored.accessTokenExpiresAt > Date.now() + 3_000_000, '成功刷新后应保存真实过期时间而不是减去 skew');
    assert.equal(oauth.state.refreshAttempts, 2);
  } finally {
    await oauth.close();
  }
});

test('启动刷新收到 invalid_grant 时才标记需重新授权，并记录可诊断错误码', { timeout: 10000 }, async () => {
  const oauth = await createMockQccServer();
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const grantKey = 'grant:default:permanent';
  const refreshToken = 'sensitive-refresh-token-permanent';
  const connector = {
    id: 'refresh-permanent', name: '刷新永久失效',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'refresh-test' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'refresh-permanent-company', transport: 'streamable-http', headers: {} }],
  };
  oauth.state.clients.set('stored-client', { clientSecret: undefined, tokenEndpointAuthMethod: 'none' });
  await shared.tables.get('grants').put(grantKey, {
    key: grantKey, issuer: oauth.base, clientId: 'stored-client', tokenEndpointAuthMethod: 'none',
    scope: 'mcp:tools', account: 'default', accessToken: 'expired-access-token',
    accessTokenExpiresAt: Date.now() - 1_000, refreshToken,
    authorizedResources: [`${oauth.base}/mcp/company/stream`], connectorIds: [connector.id], updatedAt: Date.now(),
  });
  await shared.tables.get('connections').put('refresh-permanent-company', {
    key: 'refresh-permanent-company', connectorId: connector.id, kind: 'oauth', name: connector.name,
    serverKey: 'company', transport: 'streamable-http', url: `${oauth.base}/mcp/company/stream`,
    serverName: 'refresh-permanent-company', headers: {}, auth: { mode: 'oauth', grantKey },
    enabled: true, createdAt: Date.now(), updatedAt: Date.now(),
  });
  const { ctx, tools, logs, loader } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig({ connectors: [connector] }));
    const status = await tools.defs.get('mcp_connector_status').execute({});
    assert.equal(status.detail.items[0].connectionState, 'reauth');
    assert.equal(status.detail.items[0].grant.needsReauth, true);
    assert.equal(status.detail.items[0].grant.refreshFailureKind, 'permanent');
    assert.equal(status.detail.items[0].grant.refreshRetryAt, null);
    assert.equal(loader.entries.has('mcp-refresh-permanent-company'), false, '不得用已过期 Token 启动 mcp-client');
    assert.ok(logs.some((line) => line.includes('phase=startup') && line.includes('code=invalid_grant') && line.includes('classification=permanent')));
    assert.doesNotMatch(logs.join('\n'), new RegExp(refreshToken));
  } finally {
    await oauth.close();
  }
});

test('检测到旧企查查 OAuth 插件仍启用时阻断同名 Server，避免凭据覆盖', async () => {
  const { ctx, tools, logs, loader } = makePluginContext();
  loader.entries.set('qcc-mcp-oauth', { id: 'qcc-mcp-oauth', disabled: false, options: { config: {} } });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());
  const result = await tools.defs.get('mcp_connector_connect').execute({ connectorId: 'qcc-company' }, { signal: undefined });
  assert.equal(result.ok, false);
  assert.equal(result.detail.kind, 'plugin-conflict');
  assert.equal(result.detail.pluginId, 'qcc-mcp-oauth');
  assert.match(result.message, /停用旧插件并重启 DSH/);
  assert.ok(logs.some((line) => line.includes('legacy OAuth plugin conflict')));
  assert.equal(extractAuthorizeUrls(logs).length, 0);
});

test('旧插件条目位于嵌套 include 子树时仍能识别冲突', async () => {
  const { ctx, tools, loader, disposers } = makePluginContext();
  // 真实 DSH profile 的条目挂在 include 子树中，根 loader.resolve(plainId) 会抛错。
  ctx.loader = {
    ...loader,
    *entries() {
      yield { options: { id: 'include', name: 'cordis:include' } };
      yield { options: { id: 'qcc-mcp-oauth', name: 'qcc-dsh-mcp-oauth', config: {} }, disabled: false };
    },
    resolve() { throw new Error('cannot resolve entry'); },
  };
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig());
    const result = await tools.defs.get('mcp_connector_connect').execute({ connectorId: 'qcc-company' }, { signal: undefined });
    assert.equal(result.ok, false);
    assert.equal(result.detail.kind, 'plugin-conflict');
    assert.equal(result.detail.pluginId, 'qcc-mcp-oauth');
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

test('迁移旧授权时明确提示停用旧插件并完整重启 DSH', async () => {
  const { ctx, tools, tables, loader, disposers } = makePluginContext();
  const legacyGrants = new Map([['grant:default', {
    issuer: 'https://agent.qcc.com',
    clientId: 'legacy-client',
    scope: 'mcp:tools',
    accessToken: 'legacy-access-token',
    accessTokenExpiresAt: Date.now() + 600_000,
    refreshToken: 'legacy-refresh-token',
    authorizedResources: ['https://agent.qcc.com/mcp/company/stream'],
    entryResource: 'https://agent.qcc.com/mcp/company/stream',
    clientName: 'Legacy QCC',
    updatedAt: Date.now(),
  }]]);
  ctx.storageDomain.get = (name) => name === 'qcc_mcp_oauth'
    ? { tables: new Map([['grants', { entries: () => legacyGrants.entries() }]]) }
    : undefined;
  loader.entries.set('qcc-mcp-oauth', { id: 'qcc-mcp-oauth', disabled: false, options: { config: {} } });

  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig());
    const result = await tools.defs.get('mcp_connector_migrate_legacy').execute({});
    assert.equal(result.ok, true);
    assert.deepEqual(result.detail.pendingLegacyDisable, {
      pluginIds: ['qcc-mcp-oauth'], serverNames: ['qcc-company'], restartRequired: true,
      persistent: true, reauthRequired: false, conflicts: [{
        pluginId: 'qcc-mcp-oauth', packageName: 'qcc-dsh-mcp-oauth', kind: 'plugin',
        entryIds: [], pluginEntryIds: ['qcc-mcp-oauth'], serverNames: ['qcc-company'], legacyServerNames: [], reauthRequired: false,
      }],
    });
    assert.match(result.message, /qcc-mcp-oauth.*完整重启 DSH/);
    assert.doesNotMatch(result.message, /确认新连接可用/);
    assert.equal(loader.entries.has('mcp-qcc-company-company'), false, '冲突期间不得抢先注册同名 Host 条目');
    const record = await tables.get('connections').get('qcc-company-company');
    assert.ok(record, '授权与连接记录必须保留，供重启后恢复');
    assert.match(record.lastError, /停用旧插件并重启 DSH/);
    assert.doesNotMatch(JSON.stringify(result), /legacy-access-token|legacy-refresh-token/);
    const setEnabled = tools.defs.get('mcp_connector_set_enabled');
    const oldPlugin = loader.entries.get('qcc-mcp-oauth');
    oldPlugin.disabled = true;
    loader.entries.set('qcc-legal-mcp-oauth', { options: { id: 'qcc-legal-mcp-oauth' } });
    const waiting = await tools.defs.get('mcp_connector_status').execute({});
    const restart = waiting.detail.items.find(item => item.key === record.key).diagnostic.legacyConflict;
    assert.equal(restart.kind, 'restart');
    assert.equal(restart.pluginId, 'qcc-mcp-oauth');
    assert.deepEqual(restart.entryIds, []);
    const earlyEnable = await setEnabled.execute({ key: record.key, enabled: true });
    assert.equal(earlyEnable.detail.legacyConflict.kind, 'restart');
    assert.doesNotMatch(earlyEnable.message, /停用.*插件/);
    assert.equal(loader.entries.has('mcp-qcc-company-company'), false);
    oldPlugin.disabled = false;
    const disabled = await setEnabled.execute({ key: record.key, enabled: false });
    assert.equal(disabled.ok, true);
    const enable = await setEnabled.execute({ key: record.key, enabled: true });
    assert.equal(enable.ok, false);
    assert.equal(enable.detail.legacyConflict.pluginId, 'qcc-mcp-oauth');
    const restore = await tools.defs.get('mcp_connector_snapshot').execute({ action: 'restore', snapshotId: disabled.detail.snapshotId });
    assert.equal(restore.ok, false);
    assert.equal(restore.detail.legacyConflict.pluginId, 'qcc-mcp-oauth');
    assert.equal(loader.entries.has('mcp-qcc-company-company'), false);
    assert.equal((await tables.get('connections').get(record.key)).enabled, false);
  } finally {
    for (const dispose of disposers) await dispose();
  }
});

function legacyGrantFixture(paths, clientId) {
  const resources = paths.map((path) => `https://agent.qcc.com/mcp/${path}/stream`);
  return { issuer: 'https://agent.qcc.com', clientId, scope: 'mcp:tools', clientName: 'Migration test',
    accessToken: 'before-handoff', accessTokenExpiresAt: Date.now() - 1000, refreshToken: 'refresh-before-handoff',
    authorizedResources: resources, entryResource: resources[0], updatedAt: Date.now() - 10000 };
}

function exposeLegacyGrant(host, grants) {
  host.ctx.storageDomain.get = (name) => ({ tables: new Map([['grants',
    new Map(grants[name] ? [['grant:default', grants[name]]] : [])]]) });
}

for (const [scenario, entry, authorized, pending] of [
  ['both resources', 'regulation', ['regulation', 'case'], false],
  ['uncovered entry first', 'regulation', ['case'], false],
  ['uncovered entry last', 'case', ['regulation'], false],
  ['empty authorization', 'regulation', [], false],
  ['deferred handoff', 'regulation', ['case'], true],
]) {
  test('legacy migration copies only authorized resources: ' + scenario, async t => {
    const { apply } = await import('../lib/index.js');
    mockDiscoveryFetch(t, () => {});
    const grant = legacyGrantFixture(authorized, 'legacy-legal');
    grant.entryResource = 'https://agent.qcc.com/mcp/' + entry + '/stream';
    grant.accessTokenExpiresAt = Date.now() + 3600_000;
    const original = structuredClone(grant);
    const keys = authorized.map(name => 'qcc-legal-' + name);
    const clients = keys.map(key => 'mcp-' + key);
    const boot = async shared => {
      const host = makePluginContext({ shared, withWeb: true });
      exposeLegacyGrant(host, { qcc_legal_mcp_oauth: grant });
      if (!shared && pending) host.loader.entries.set('qcc-legal-mcp-oauth', { options: { id: 'qcc-legal-mcp-oauth' } });
      await apply(host.ctx, baseConfig({ __grantJournalDir: null }));
      return host;
    };
    const first = await boot();
    try {
      const preview = await first.webCall('migrationPreview', { scanStored: true });
      const result = await first.webCall('migrateLegacy');
      const grants = [...first.tables.get('grants').entries()].map(([, row]) => row.authorizedResources);
      const rows = [...first.tables.get('connections').entries()].map(([key]) => key);
      assert.deepEqual({ ok: result.ok, grants, rows }, {
        ok: true, grants: keys.length ? [original.authorizedResources] : [], rows: keys,
      }, result.message);
      const [item] = preview.detail.items;
      assert.equal(item.migratable, keys.length > 0);
      assert.equal(item.matchedServerCount, keys.length);
      assert.deepEqual(item.matchedServerNames, authorized.map(name => 'qcc-' + name));
      assert.deepEqual(result.detail.migrated.flatMap(group => group.keys), keys);
      assert.equal(result.detail.skipped.length, keys.length ? 0 : 1);
      assert.deepEqual([...first.loader.entries.keys()], pending ? ['qcc-legal-mcp-oauth'] : clients);
    } finally {
      for (const dispose of first.disposers) await dispose();
    }
    const restarted = await boot(first);
    t.after(async () => { for (const dispose of restarted.disposers) await dispose(); });
    assert.deepEqual([...restarted.loader.entries.keys()], clients);
    assert.equal((await restarted.webCall('migrationPreview')).detail.pendingCount, 0);
    assert.deepEqual(grant, original);
  });
}

function storedOAuthRecord(key, serverName, url, grantKey) {
  const now = Date.now();
  return { key, serverName, name: serverName, connectorId: 'qcc-company', kind: 'oauth',
    transport: 'streamable-http', url, auth: { mode: 'oauth', grantKey },
    enabled: true, createdAt: now, updatedAt: now };
}

for (const pending of [true, false]) {
  test('quarantined allowlist prevents legacy migration before ' + (pending ? 'handoff' : 'failed refresh'), async t => {
    const { apply } = await import('../lib/index.js');
    const grant = legacyGrantFixture(['company', 'risk'], 'legacy-quarantine');
    if (!pending) grant.refreshToken = ''; // Expired with no refresh token.
    const key = 'qcc-company-company';
    const broken = { ...storedOAuthRecord(key, 'qcc-company', grant.entryResource, 'original-grant'),
      injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: 'damaged' } };
    const host = makePluginContext({ withWeb: true });
    const table = host.tables.get('connections');
    await table.put(key, structuredClone(broken));
    if (pending) host.loader.entries.set('qcc-mcp-oauth', { options: { id: 'qcc-mcp-oauth' } });
    exposeLegacyGrant(host, { qcc_mcp_oauth: grant });
    const config = baseConfig({ __grantJournalDir: null });
    await apply(host.ctx, config);
    const preview = await host.webCall('migrationPreview', { scanStored: true });
    const result = await host.webCall('migrateLegacy');
    for (const dispose of host.disposers) await dispose();
    assert.deepEqual(await table.get(key), broken);
    assert.equal(await table.get('qcc-company-risk'), undefined, 'no partial migration of the same grant');
    assert.deepEqual([...host.tables.get('grants').entries()], [], 'the grant was never copied');
    assert.equal(result.ok, false);
    assert.match(result.message, /修复存储/);
    assert.equal(preview.detail.pendingCount, 0);
    assert.equal(preview.detail.items[0].migratable, false);
    const restarted = makePluginContext({ shared: host, withWeb: true });
    t.after(async () => { for (const dispose of restarted.disposers) await dispose(); });
    await apply(restarted.ctx, config);
    assert.deepEqual(await table.get(key), broken);
    assert.equal(restarted.loader.entries.has('mcp-' + key), false);
  });
}

test('quarantined allowlist skips its whole grant but permits an independent legacy migration', async t => {
  const { apply } = await import('../lib/index.js');
  const host = makePluginContext({ withWeb: true });
  t.after(async () => { for (const dispose of host.disposers) await dispose(); });
  const company = legacyGrantFixture(['company', 'risk'], 'legacy-quarantine');
  const key = 'qcc-company-company';
  const broken = { ...storedOAuthRecord(key, 'qcc-company', company.entryResource, 'original-grant'),
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: 'damaged' } };
  const table = host.tables.get('connections');
  await table.put(key, structuredClone(broken));
  host.loader.entries.set('qcc-legal-mcp-oauth', { options: { id: 'qcc-legal-mcp-oauth' } });
  exposeLegacyGrant(host, {
    qcc_mcp_oauth: company,
    qcc_legal_mcp_oauth: legacyGrantFixture(['case'], 'legacy-legal'),
  });
  await apply(host.ctx, baseConfig({ __grantJournalDir: null }));
  const preview = await host.webCall('migrationPreview');
  assert.equal(preview.detail.pendingCount, 1);
  const result = await host.webCall('migrateLegacy');
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.detail.migrated.map(group => group.keys), [['qcc-legal-case']]);
  assert.equal(result.detail.skipped.length, 1);
  assert.match(result.detail.warnings.join(' '), /修复存储/);
  assert.deepEqual(await table.get(key), broken);
  assert.equal(await table.get('qcc-company-risk'), undefined);
  assert.deepEqual([...host.tables.get('grants').entries()].map(([, grant]) => grant.clientId), ['legacy-legal']);
});

// The OAuth fixture listens on loopback, so register it as an explicit local provider.
function localOAuthConnectors(issuer) {
  return [{
    id: 'qcc-company', name: 'QCC', auth: { mode: 'oauth2-pkce', issuer, clientName: 'Test QCC' },
    servers: ['company', 'risk', 'reports'].map(serverKey => ({
      serverKey, serverName: serverKey, transport: 'streamable-http', url: `${issuer}/mcp/${serverKey}/stream`,
    })),
  }];
}

test('quarantined allowlist preserves shared OAuth until the repaired last connection disconnects', async t => {
  const oauth = await createMockQccServer();
  t.after(() => oauth.close());
  const shared = makePluginContext();
  const table = shared.tables.get('connections');
  const grants = shared.tables.get('grants');
  const resources = ['company', 'risk'].map(path => oauth.base + '/mcp/' + path + '/stream');
  const grant = { ...legacyGrantFixture([], oauth.state.clientId), key: 'shared-reference', account: 'default',
    issuer: oauth.base, tokenEndpointAuthMethod: 'none', connectorIds: ['qcc-company'], authorizedResources: resources,
    accessTokenExpiresAt: Date.now() + 3600_000 };
  oauth.state.clients.set(grant.clientId, { tokenEndpointAuthMethod: 'none' });
  oauth.state.refreshTokens.set(grant.refreshToken, { clientId: grant.clientId, accessToken: grant.accessToken });
  await grants.put(grant.key, grant);
  const healthy = storedOAuthRecord('healthy', 'company', resources[0], grant.key);
  const isolated = { ...storedOAuthRecord('isolated', 'reports', resources[1], grant.key),
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: 'damaged' } };
  await table.put(healthy.key, healthy);
  await table.put(isolated.key, isolated);
  const connectors = localOAuthConnectors(oauth.base);
  const first = await allowlistFixture(t, { shared, connectors });
  first.check();
  const disconnected = await first.webCall('disconnect', { key: healthy.key });
  assert.equal(disconnected.ok, true, disconnected.message);
  assert.equal(await table.get(healthy.key), undefined);
  assert.deepEqual(await table.get(isolated.key), isolated);
  assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), false, 'no revocation while references are incomplete');
  assert.deepEqual(await grants.get(grant.key), grant);
  assert.equal(disconnected.detail.requiresReauthorization, false);
  assert.match(disconnected.message, /保留/);
  await first.dispose();

  await table.put(isolated.key, { ...isolated, sessionAllowlist: { sessionIds: ['private-a'] } });
  const repaired = await allowlistFixture(t, { shared, connectors });
  repaired.check('private-a');
  assert.equal(repaired.loader.entries.get('mcp-isolated').options.config.headers.Authorization, 'Bearer ' + grant.accessToken);
  const last = await repaired.webCall('disconnect', { key: isolated.key });
  assert.equal(last.ok, true, last.message);
  assert.equal(last.detail.requiresReauthorization, true);
  assert.equal(await grants.get(grant.key), undefined);
  assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), true);
});

test('session allowlist preserves a shared OAuth refresh token across distinct local grant keys', async t => {
  const oauth = await createMockQccServer();
  t.after(() => oauth.close());
  const shared = makePluginContext();
  const grants = shared.tables.get('grants');
  const rows = shared.tables.get('connections');
  const grant = { ...legacyGrantFixture([], oauth.state.clientId), account: 'default', issuer: oauth.base,
    tokenEndpointAuthMethod: 'none', connectorIds: ['qcc-company'], accessTokenExpiresAt: Date.now() + 3600_000 };
  oauth.state.clients.set(grant.clientId, { tokenEndpointAuthMethod: 'none' });
  oauth.state.refreshTokens.set(grant.refreshToken, { clientId: grant.clientId, accessToken: grant.accessToken });
  for (const id of ['company', 'reports']) {
    const url = oauth.base + '/mcp/' + id + '/stream';
    const key = 'grant-' + id;
    await grants.put(key, { ...grant, key, authorizedResources: [url] });
    const row = storedOAuthRecord(id, id, url, key);
    if (id === 'reports') Object.assign(row, { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } });
    await rows.put(id, row);
  }
  const host = await allowlistFixture(t, { shared, connectors: localOAuthConnectors(oauth.base) });
  const first = await host.webCall('disconnect', { key: 'company' });
  assert.equal(first.ok, true, first.message);
  assert.equal(await grants.get('grant-company'), undefined);
  assert.ok(await grants.get('grant-reports'));
  assert.equal(oauth.state.revokedRefresh.size, 0);
  assert.doesNotMatch(first.message, /已撤销/);
  assert.equal((await host.webCall('disconnect', { key: 'reports' })).ok, true);
  assert.equal(oauth.state.revokedRefresh.has(grant.refreshToken), true);
});

test('停用或移除等待交接的法律连接时不更改同 ID 的旧服务', async (t) => {
  const host = makePluginContext({ withWeb: true });
  t.after(async () => { for (const dispose of host.disposers) await dispose(); });
  exposeLegacyGrant(host, { qcc_legal_mcp_oauth: legacyGrantFixture(['case'], 'legacy-case') });
  const key = 'qcc-legal-case';
  const id = 'mcp-' + key;
  await host.loader.create({ id, name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'legal-case' }, disabled: false });
  const oldEntry = host.loader.resolve(id);
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig());
  const result = await host.webCall('migrateLegacy');
  assert.equal(result.detail.pendingLegacyDisable.conflicts[0].kind, 'residual');
  assert.equal((await host.webCall('setEnabled', { key, enabled: false })).ok, true);
  assert.equal(oldEntry.disabled, false);
  assert.equal((await host.webCall('disconnect', { key })).ok, true);
  assert.equal(host.loader.resolve(id), oldEntry);
  assert.equal(oldEntry.options.config.serverName, 'legal-case');
});

test('旧插件交接期间不刷新；重启按最后轮换的工商与法律授权接管各自服务', async (t) => {
  const { apply } = await import('../lib/index.js');
  let refreshCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('/.well-known/')) refreshCalls++;
    throw new Error('offline migration test');
  });
  const grants = {
    qcc_mcp_oauth: legacyGrantFixture(['company', 'risk'], 'same-client'),
    qcc_legal_mcp_oauth: legacyGrantFixture(['case'], 'same-client'),
  };
  const hosts = [];
  t.after(async () => { for (const host of hosts) for (const dispose of host.disposers) await dispose(); });
  async function start(shared, active) {
    const host = makePluginContext({ shared, withWeb: true });
    hosts.push(host);
    exposeLegacyGrant(host, grants);
    if (active) for (const id of ['qcc-mcp-oauth', 'qcc-legal-mcp-oauth']) host.loader.entries.set(id, { options: { id } });
    else host.loader.entries.set('mcp-qcc-legal-case', { id: 'mcp-qcc-legal-case', name: '@deepseek-ai/dsh-mcp-client',
      disabled: true, options: { config: { serverName: 'legal-case' } } });
    await apply(host.ctx, baseConfig());
    return host;
  }
  const first = await start(undefined, true);
  const migration = await first.webCall('migrateLegacy');
  assert.deepEqual(migration.detail.pendingLegacyDisable.serverNames, ['qcc-company', 'qcc-risk', 'qcc-case']);
  const market = await first.webCall('catalog');
  const company = market.detail.items.find((item) => item.id === 'qcc-company');
  assert.deepEqual(company.diagnostic.legacyConflict.serverNames, ['qcc-company', 'qcc-risk']);
  const installed = await first.webCall('status');
  for (const item of installed.detail.items) assert.deepEqual(item.diagnostic.legacyConflict.serverNames, [item.serverName]);
  const blocked = await first.webCall('status', { includeScenarios: true });
  assert.ok(blocked.detail.items.every(item => !item.prompts), 'do not offer scenarios for conflicting providers');
  assert.equal(first.loader.entries.size, 2);
  assert.deepEqual((await first.webCall('migrationPreview', { scanStored: true })).detail.pendingLegacyDisable.pluginIds,
    ['qcc-mcp-oauth', 'qcc-legal-mcp-oauth']);
  const stillActive = await start({ tables: first.tables }, true);
  assert.equal(stillActive.loader.entries.size, 2);
  assert.equal(refreshCalls, 0);
  for (const [name, grant] of Object.entries(grants)) Object.assign(grant, {
    accessToken: 'latest-' + name, refreshToken: 'rotated-' + name,
    accessTokenExpiresAt: Date.now() + 600000, updatedAt: Date.now(),
  });
  const clean = await start({ tables: first.tables }, false);
  assert.equal(refreshCalls, 0);
  assert.equal(clean.loader.entries.get('mcp-qcc-company-company').options.config.headers.Authorization, 'Bearer latest-qcc_mcp_oauth');
  assert.equal(clean.loader.entries.get('mcp-qcc-legal-case').options.config.headers.Authorization, 'Bearer latest-qcc_legal_mcp_oauth');
  assert.equal(clean.loader.entries.get('mcp-qcc-legal-case').disabled, false);
  assert.equal(clean.loader.entries.get('mcp-qcc-legal-case').options.config.serverName, 'qcc-case');
  assert.deepEqual((await clean.webCall('migrationPreview', { scanStored: true })).detail.pendingLegacyDisable.conflicts, []);
  assert.ok((await clean.webCall('status')).detail.items.every(item => !item.prompts));
  const scoped = await clean.webCall('status', { includeScenarios: true });
  const scenarios = Object.fromEntries(scoped.detail.items.map(item => [item.serverName, item.prompts?.map(p => p.scenario.id)]));
  assert.deepEqual(scenarios['qcc-company'], ['P01','P02','P03','P04','P05','P06','X01']);
  assert.deepEqual(scenarios['qcc-risk'], ['P07','P08','P09','P10']);
  assert.deepEqual(scenarios['qcc-case'], ['P29','P30']);
});

test('升级前已停用旧插件时，旧格式连接采用较新授权并保留已轮换的新凭据', async () => {
  const { apply } = await import('../lib/index.js');
  for (const sourceIsNewer of [true, false]) {
    const host = makePluginContext({ withWeb: true });
    const original = legacyGrantFixture(['company'], 'old-client-id');
    const stamp = Date.now();
    const key = 'historical-grant';
    const connection = { key: 'qcc-company-company', connectorId: 'qcc-company', kind: 'oauth', name: 'QCC',
      transport: 'streamable-http', serverName: 'qcc-company', url: original.entryResource, auth: { mode: 'oauth', grantKey: key },
      enabled: true, createdAt: stamp - 5000, updatedAt: stamp - 5000 };
    const migrated = { ...original, key, account: 'default', connectorIds: ['qcc-company'], accessToken: 'connector-copy',
      refreshToken: 'connector-refresh', updatedAt: stamp - 1000, accessTokenExpiresAt: stamp + 180000 };
    const lastLegacy = { ...original, accessToken: 'legacy-copy', refreshToken: 'legacy-refresh', accessTokenExpiresAt: stamp + 180000,
      updatedAt: sourceIsNewer ? stamp : stamp - 2000 };
    await host.tables.get('connections').put(connection.key, connection);
    await host.tables.get('grants').put(key, migrated);
    exposeLegacyGrant(host, { qcc_mcp_oauth: lastLegacy });
    await apply(host.ctx, baseConfig());
    try {
      const restored = host.loader.entries.get('mcp-qcc-company-company');
      assert.equal(restored.options.config.headers.Authorization, sourceIsNewer ? 'Bearer legacy-copy' : 'Bearer connector-copy');
      assert.equal((await host.tables.get('grants').get(key)).legacySource.pending, false);
    } finally { for (const dispose of host.disposers) await dispose(); }
  }
});

test('交接读取到损坏的旧授权时不启动或刷新过时副本', async (t) => {
  const { apply } = await import('../lib/index.js');
  const first = makePluginContext({ withWeb: true });
  first.loader.entries.set('qcc-mcp-oauth', { options: { id: 'qcc-mcp-oauth' } });
  const grant = legacyGrantFixture(['company'], 'legacy-read-failure');
  exposeLegacyGrant(first, { qcc_mcp_oauth: grant });
  await apply(first.ctx, baseConfig());
  try { assert.equal((await first.webCall('migrateLegacy')).ok, true); }
  finally { for (const dispose of first.disposers) await dispose(); }
  const next = makePluginContext({ shared: { tables: first.tables }, withWeb: true });
  t.after(async () => { for (const dispose of next.disposers) await dispose(); });
  exposeLegacyGrant(next, { qcc_mcp_oauth: { ...grant, refreshToken: null } });
  await apply(next.ctx, baseConfig());
  const row = (await next.webCall('status')).detail.items[0];
  assert.equal(row.diagnostic.legacyConflict.sourceUnreadable, true);
  assert.equal(next.loader.entries.has('mcp-qcc-company-company'), false);
});

test('失效旧授权交接后要求重新授权，内存模式明确提示重启后再次扫描', async () => {
  const { apply } = await import('../lib/index.js');
  const grant = { ...legacyGrantFixture(['company'], 'legacy-expired'), refreshToken: '' };
  for (const persistent of [true, false]) {
    const first = makePluginContext({ withWeb: true });
    exposeLegacyGrant(first, { qcc_mcp_oauth: grant });
    first.loader.entries.set('qcc-mcp-oauth', { options: { id: 'qcc-mcp-oauth' } });
    const config = baseConfig({ persistSecrets: persistent });
    await apply(first.ctx, config);
    try {
      const migration = await first.webCall('migrateLegacy');
      assert.equal(migration.detail.pendingLegacyDisable.reauthRequired, true);
      assert.equal(migration.detail.pendingLegacyDisable.persistent, persistent);
      if (!persistent) assert.match(migration.message, /内存.*重启.*再次检测/);
    } finally { for (const dispose of first.disposers) await dispose(); }
    // The old build disabled the connection and recorded a migration-specific error.
    if (persistent) {
      const row = await first.tables.get('connections').get('qcc-company-company');
      await first.tables.get('connections').put(row.key, { ...row, enabled: false, lastError: '旧授权已失效，请重新连接：invalid_grant' });
      const stored = await first.tables.get('grants').get(row.auth.grantKey);
      const { legacySource, ...oldFormat } = stored;
      await first.tables.get('grants').put(row.auth.grantKey, oldFormat);
    }
    const clean = makePluginContext({ shared: { tables: first.tables }, withWeb: true });
    exposeLegacyGrant(clean, { qcc_mcp_oauth: grant });
    await apply(clean.ctx, config);
    try {
      const { detail } = await clean.webCall('status');
      if (persistent) {
        assert.equal(detail.items[0].enabled, false, 'preserve the stored enable/disable choice');
        assert.equal(detail.items[0].connectionState, 'reauth');
      } else assert.equal(detail.items.length, 0);
      assert.equal(clean.loader.entries.size, 0);
    } finally { for (const dispose of clean.disposers) await dispose(); }
  }
});

test('无鉴权 / api-key 连接器：none 直连、api-key 引导 configure', { timeout: 15000 }, async () => {
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'none', version: '1' } } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const { ctx, loader, tools, tables } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');

  const connectors = [
    {
      id: 'none-demo',
      name: '免鉴权演示',
      auth: { mode: 'none' },
      servers: [{ serverKey: 'a', url, serverName: 'none-a', transport: 'streamable-http', headers: {} }],
    },
    {
      id: 'apikey-demo',
      name: '密钥演示',
      auth: { mode: 'api-key', apiKeyHeader: 'X-Api-Key' },
      servers: [{ serverKey: 'a', url: 'https://mcp.example.com/stream', serverName: 'key-a', transport: 'streamable-http', headers: {} }],
    },
  ];
  await apply(ctx, baseConfig({ connectors }));

  try {
    const connect = tools.defs.get('mcp_connector_connect');
    const none = await connect.execute({
      connectorId: 'none-demo', scope: 'project', workspaceId: 'workspace-1',
    }, { signal: undefined });
    assert.equal(none.ok, true, none.message);
    assert.ok(loader.entries.has('mcp-none-demo-a'));

    const status = await tools.defs.get('mcp_connector_status').execute({ workspaceId: 'workspace-1' });
    assert.deepEqual(status.detail.items[0].scope.binding, {
      connectionKey: 'none-demo-a', global: false, projects: ['workspace-1'],
    });
    assert.equal(status.detail.items[0].scope.visibleInWorkspace, true);
    assert.equal(status.detail.items[0].canRename, false);
    const rejectedRename = await tools.defs.get('mcp_connector_rename').execute({ key: 'none-demo-a', name: '本机别名' });
    assert.equal(rejectedRename.ok, false);
    assert.match(rejectedRename.message, /市场连接器名称由目录维护/);

    const scopeTool = tools.defs.get('mcp_connector_scope');
    const preview = await scopeTool.execute({
      action: 'preview', key: 'none-demo-a', mode: 'copy', targetScope: 'global',
    });
    assert.equal(preview.ok, true, preview.message);
    assert.equal(preview.detail.credentialsCopied, false);
    assert.deepEqual(preview.detail.impact.servers.map((item) => item.serverName), ['none-a']);
    const promoted = await scopeTool.execute({
      action: 'apply', key: 'none-demo-a', mode: 'copy', targetScope: 'global',
      expectedRevision: preview.detail.baseRevision,
    });
    assert.equal(promoted.ok, true, promoted.message);
    assert.deepEqual(promoted.detail.connection.binding, {
      connectionKey: 'none-demo-a', global: true, projects: ['workspace-1'],
    });
    const scopeDocument = await tables.get('connection_scopes').get('active');
    assert.doesNotMatch(JSON.stringify(scopeDocument), /token|secret|header|grant|authorization/i);

    const movedPreview = await scopeTool.execute({
      action: 'preview', key: 'none-demo-a', mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1',
    });
    const moved = await scopeTool.execute({
      action: 'apply', key: 'none-demo-a', mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1',
      expectedRevision: movedPreview.detail.baseRevision,
    });
    assert.equal(moved.ok, true, moved.message);

    const rollbackPreview = await scopeTool.execute({
      action: 'preview-rollback', rollbackRevision: moved.detail.rollbackRevision,
    });
    assert.equal(rollbackPreview.ok, true, rollbackPreview.message);
    assert.deepEqual(rollbackPreview.detail.impact.servers.map((item) => item.serverName), ['none-a']);
    const rolledBack = await scopeTool.execute({
      action: 'rollback', rollbackRevision: moved.detail.rollbackRevision,
      expectedRevision: rollbackPreview.detail.baseRevision,
    });
    assert.equal(rolledBack.ok, true, rolledBack.message);
    const restoreProjectPreview = await scopeTool.execute({
      action: 'preview', key: 'none-demo-a', mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1',
    });
    const restoredProject = await scopeTool.execute({
      action: 'apply', key: 'none-demo-a', mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1',
      expectedRevision: restoreProjectPreview.detail.baseRevision,
    });
    assert.equal(restoredProject.ok, true, restoredProject.message);

    const duplicate = await tools.defs.get('mcp_connector_configure').execute({
      name: 'Duplicate server owner', serverName: 'none-a', url, authMode: 'none', scope: 'global',
    });
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.message, /不能静默覆盖/);

    const restarted = makePluginContext({ shared });
    await apply(restarted.ctx, baseConfig({ connectors }));
    const restoredStatus = await restarted.tools.defs.get('mcp_connector_status').execute({ workspaceId: 'workspace-1' });
    assert.deepEqual(restoredStatus.detail.items[0].scope.binding.projects, ['workspace-1']);
    assert.equal(restoredStatus.detail.items[0].scope.binding.global, false);

    const key = await connect.execute({ connectorId: 'apikey-demo' }, { signal: undefined });
    assert.equal(key.ok, false);
    assert.match(key.message, /mcp_connector_configure/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('自定义 configure + JSON 导入 + 无中断重命名 + 停用/断开', { timeout: 15000 }, async () => {
  const manualServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    if (req.headers.authorization === 'Bearer denied') {
      res.writeHead(401); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'manual', version: '1' } } }));
  });
  await new Promise((resolve) => manualServer.listen(0, '127.0.0.1', resolve));
  const manualUrl = `http://127.0.0.1:${manualServer.address().port}/mcp`;
  const { ctx, loader, tools, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());

  try {
    const conf = await tools.defs.get('mcp_connector_configure').execute({
      name: '我的数据源',
      url: manualUrl,
      serverName: 'my',
      authMode: 'bearer',
      bearerToken: 'tok',
    });
    assert.equal(conf.ok, true, conf.message);
    const key = conf.detail.key;
    assert.equal(key, 'custom-my');
    assert.equal(loader.entries.get('mcp-custom-my').options.config.headers.Authorization, 'Bearer tok');

    const imp = await tools.defs.get('mcp_connector_import_json').execute({
      json: JSON.stringify({ mcpServers: { vendor: { type: 'streamablehttp', url: manualUrl, headers: { Authorization: 'Bearer vtok' } } } }),
    });
    assert.equal(imp.ok, true, imp.message);
    assert.equal(imp.detail.keys.length, 1);
    assert.equal(loader.entries.get('mcp-json-vendor').options.config.transport, 'streamable-http');
    assert.equal(loader.entries.get('mcp-json-vendor').options.config.headers.Authorization, 'Bearer vtok');

    const editable = await tools.defs.get('mcp_connector_get_editable_config').execute({ key: 'json-vendor' });
    assert.equal(editable.ok, true, editable.message);
    assert.match(editable.detail.json, /<KEEP_EXISTING>/);
    assert.doesNotMatch(editable.detail.json, /vtok/);
    const rejectedDocument = JSON.parse(editable.detail.json);
    rejectedDocument.connections[0].bearerToken = 'denied';
    const rejectedUpdate = await tools.defs.get('mcp_connector_reconfigure').execute({
      key: 'json-vendor', json: JSON.stringify(rejectedDocument),
    });
    assert.equal(rejectedUpdate.ok, false);
    assert.match(rejectedUpdate.message, /已保留原连接和配置/);
    assert.equal(loader.entries.get('mcp-json-vendor').options.config.headers.Authorization, 'Bearer vtok');

    const updatedDocument = JSON.parse(editable.detail.json);
    updatedDocument.connections[0].bearerToken = 'next-token';
    updatedDocument.connections[0].headers['X-Tenant'] = 'qcc';
    const updated = await tools.defs.get('mcp_connector_reconfigure').execute({
      key: 'json-vendor', json: JSON.stringify(updatedDocument),
    });
    assert.equal(updated.ok, true, updated.message);
    assert.equal(updated.detail.key, 'json-vendor');
    assert.equal(loader.entries.get('mcp-json-vendor').options.config.headers.Authorization, 'Bearer next-token');
    assert.equal(loader.entries.get('mcp-json-vendor').options.config.headers['X-Tenant'], 'qcc');
    assert.equal((await tables.get('snapshots').get(updated.detail.snapshotId)).reason, 'reconfigure');

    updatedDocument.connections[0].serverName = 'renamed-server';
    const identityChange = await tools.defs.get('mcp_connector_reconfigure').execute({
      key: 'json-vendor', json: JSON.stringify(updatedDocument),
    });
    assert.equal(identityChange.ok, false);
    assert.match(identityChange.message, /serverName 是连接身份/);

    const beforeRenameConfig = structuredClone(loader.entries.get('mcp-json-vendor').options.config);
    const renamed = await tools.defs.get('mcp_connector_rename').execute({ key: 'json-vendor', name: '  生产数据  ' });
    assert.equal(renamed.ok, true, renamed.message);
    assert.equal(renamed.detail.name, '生产数据');
    assert.equal(renamed.detail.serverName, 'vendor');
    assert.equal(renamed.detail.enabled, true);
    assert.ok(renamed.detail.snapshotId);
    assert.deepEqual(loader.entries.get('mcp-json-vendor').options.config, beforeRenameConfig, '重命名不应重配 Host 条目');
    const renamedStatus = await tools.defs.get('mcp_connector_status').execute({});
    const renamedItem = renamedStatus.detail.items.find((item) => item.key === 'json-vendor');
    assert.equal(renamedItem.name, '生产数据');
    assert.equal(renamedItem.serverName, 'vendor');
    assert.equal(renamedItem.enabled, true);
    assert.equal(renamedItem.canRename, true);
    assert.equal(renamedItem.canEditConfiguration, true);
    const exported = await tools.defs.get('mcp_connector_export_config').execute({});
    assert.equal(JSON.parse(exported.detail.json).connections.find((item) => item.serverName === 'vendor').name, '生产数据');
    assert.equal((await tables.get('snapshots').get(renamed.detail.snapshotId)).reason, 'rename');

    for (const invalidName of ['  ', '生产\n数据', 'x'.repeat(81)]) {
      const invalid = await tools.defs.get('mcp_connector_rename').execute({ key: 'json-vendor', name: invalidName });
      assert.equal(invalid.ok, false);
    }
    const afterInvalidStatus = await tools.defs.get('mcp_connector_status').execute({});
    assert.equal(afterInvalidStatus.detail.items.find((item) => item.key === 'json-vendor').name, '生产数据');

    const restarted = makePluginContext({ shared: { tables } });
    await apply(restarted.ctx, baseConfig());
    const restartedStatus = await restarted.tools.defs.get('mcp_connector_status').execute({});
    assert.equal(restartedStatus.detail.items.find((item) => item.key === 'json-vendor').name, '生产数据');
    assert.equal(restarted.loader.entries.get('mcp-json-vendor').options.config.serverName, 'vendor');

    const off = await tools.defs.get('mcp_connector_set_enabled').execute({ key, enabled: false });
    assert.equal(off.ok, true);
    assert.equal(loader.entries.get(`mcp-${key}`).disabled, true);

    const disabledEditable = await tools.defs.get('mcp_connector_get_editable_config').execute({ key });
    const disabledDocument = JSON.parse(disabledEditable.detail.json);
    disabledDocument.connections[0].headers['X-Mode'] = 'disabled-edit';
    const disabledUpdate = await tools.defs.get('mcp_connector_reconfigure').execute({
      key, json: JSON.stringify(disabledDocument),
    });
    assert.equal(disabledUpdate.ok, true, disabledUpdate.message);
    assert.equal(disabledUpdate.detail.enabled, false);
    assert.match(disabledUpdate.message, /连接保持停用/);
    assert.equal(loader.entries.get(`mcp-${key}`).disabled, true);
    assert.equal(loader.entries.get(`mcp-${key}`).options.config.headers['X-Mode'], 'disabled-edit');

    const dis = await tools.defs.get('mcp_connector_disconnect').execute({ key }, { signal: undefined });
    assert.equal(dis.ok, true);
    assert.equal(loader.entries.has(`mcp-${key}`), false);
  } finally {
    await new Promise((resolve) => manualServer.close(resolve));
  }
});

test('脱敏导出、配置快照预览与原子恢复可重复执行', { timeout: 15000 }, async () => {
  const manualServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'snapshot', version: '1' } } }));
  });
  await new Promise((resolve) => manualServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${manualServer.address().port}/mcp`;
  const { ctx, loader, tools, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());

  try {
    const configure = tools.defs.get('mcp_connector_configure');
    const first = await configure.execute({ name: 'Snapshot Demo', serverName: 'snapshot-demo', url, authMode: 'bearer', bearerToken: 'old-token' });
    assert.equal(first.ok, true, first.message);
    assert.ok(first.detail.snapshotId);

    const second = await configure.execute({ name: 'Snapshot Demo', serverName: 'snapshot-demo', url, authMode: 'bearer', bearerToken: 'new-token' });
    assert.equal(second.ok, true, second.message);
    assert.equal(loader.entries.get('mcp-custom-snapshot-demo').options.config.headers.Authorization, 'Bearer new-token');

    const exported = await tools.defs.get('mcp_connector_export_config').execute({});
    assert.equal(exported.ok, true);
    assert.doesNotMatch(exported.detail.json, /old-token|new-token/);
    assert.match(exported.detail.json, /<REDACTED:REENTER>/);

    const snapshotTool = tools.defs.get('mcp_connector_snapshot');
    const listed = await snapshotTool.execute({ action: 'list' });
    assert.equal(listed.ok, true);
    assert.ok(listed.detail.items.some((item) => item.id === second.detail.snapshotId));
    assert.doesNotMatch(JSON.stringify(listed), /old-token|new-token/);

    const preview = await snapshotTool.execute({ action: 'preview', snapshotId: second.detail.snapshotId });
    assert.equal(preview.ok, true);
    assert.equal(preview.detail.restorable, true);
    assert.deepEqual(preview.detail.restoreKeys, ['custom-snapshot-demo']);

    const restored = await snapshotTool.execute({ action: 'restore', snapshotId: second.detail.snapshotId });
    assert.equal(restored.ok, true, restored.message);
    assert.equal(loader.entries.get('mcp-custom-snapshot-demo').options.config.headers.Authorization, 'Bearer old-token');
    const restoredAgain = await snapshotTool.execute({ action: 'restore', snapshotId: second.detail.snapshotId });
    assert.equal(restoredAgain.ok, true, restoredAgain.message);
    assert.equal([...tables.get('connections').entries()].length, 1);

    const disconnected = await tools.defs.get('mcp_connector_disconnect').execute({ key: 'custom-snapshot-demo' }, { signal: undefined });
    assert.equal(disconnected.ok, true);
    assert.equal(loader.entries.has('mcp-custom-snapshot-demo'), false);
    const undoDisconnect = await snapshotTool.execute({ action: 'restore', snapshotId: disconnected.detail.snapshotId });
    assert.equal(undoDisconnect.ok, true, undoDisconnect.message);
    assert.equal(loader.entries.get('mcp-custom-snapshot-demo').options.config.headers.Authorization, 'Bearer old-token');
  } finally {
    await new Promise((resolve) => manualServer.close(resolve));
  }
});

test('手动 HTTP initialize 失败时不保存、不启用且保留可操作错误', { timeout: 15000 }, async () => {
  const invalidServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(503); res.end();
  });
  await new Promise((resolve) => invalidServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${invalidServer.address().port}/mcp`;
  const { ctx, loader, tools, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());

  try {
    const configured = await tools.defs.get('mcp_connector_configure').execute({
      name: 'qa-unreachable',
      serverName: 'qa-unreachable',
      transport: 'streamable-http',
      url,
      authMode: 'none',
    });
    assert.equal(configured.ok, false);
    assert.match(configured.message, /连接验证失败/);
    assert.match(configured.message, /未保存连接/);
    assert.equal(loader.entries.size, 0);
    assert.equal((await tools.defs.get('mcp_connector_status').execute({})).detail.items.length, 0);
    assert.equal([...tables.get('connections').entries()].length, 0);
  } finally {
    await new Promise((resolve) => invalidServer.close(resolve));
  }
});

test('stdio Host 启动失败时不保存且返回进程诊断', { timeout: 15000 }, async () => {
  const startupError = Object.assign(new Error('spawn uvx ENOENT'), { code: 'ENOENT' });
  const { ctx, loader, tools, tables } = makePluginContext({
    loaderHooks: {
      onCreate: async ({ name }) => {
        if (name === '@deepseek-ai/dsh-mcp-client') throw startupError;
      },
    },
  });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({
    connectors: [{
      id: 'stdio-failure', name: 'Stdio Failure', auth: { mode: 'none' },
      servers: [{ serverKey: 'main', transport: 'stdio', serverName: 'stdio-failure', command: 'uvx', args: ['missing-server'] }],
    }],
  }));

  const connected = await tools.defs.get('mcp_connector_connect').execute({
    connectorId: 'stdio-failure', scope: 'project', workspaceId: 'workspace-1',
  }, { signal: undefined });
  assert.equal(connected.ok, false);
  assert.equal(connected.detail.kind, 'process-not-found');
  assert.match(connected.message, /启动命令不存在/);
  assert.match(connected.message, /未保存连接/);
  assert.equal(loader.entries.size, 0);
  assert.equal((await tools.defs.get('mcp_connector_status').execute({})).detail.items.length, 0);
  assert.equal([...tables.get('connections').entries()].length, 0);
  const scopeAfterFailure = await tables.get('connection_scopes').get('active');
  assert.deepEqual(scopeAfterFailure.bindings, [], '连接提交失败必须回滚作用域绑定');
});

test('session allowlist reconnect checks only the selected HTTP endpoint, including follow-up discovery', { timeout: 10000 }, async t => {
  const requests = [];
  let rejectSibling = false;
  mockDiscoveryFetch(t, (request, url) => {
    const path = new URL(url).pathname;
    requests.push([path, request.method]);
    if (rejectSibling && path === '/private') return new Response(null, { status: 503 });
  });
  const host = await allowlistFixture(t);
  const exec = (name, args) => host.tools.defs.get('mcp_connector_' + name).execute(args, { agent: host.agents[1] });
  const json = JSON.stringify({ mcpServers: {
    reports: { url: 'https://reports.example.test/public' },
    private: { url: 'https://reports.example.test/private', injectionMode: host.mode },
  } });
  const installed = await exec('import_json', { json });
  assert.equal(installed.ok, true, installed.message);
  assert.deepEqual((await exec('status', {})).detail.items.map(item => item.key), [host.key]);
  // Finish normal startup discovery, then make both endpoints due again
  // without triggering an independent scheduled poll.
  await waitFor(() => [...host.tables.get('tool_catalog').entries()].length === 2);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 301_000);
  const sibling = async () => (await host.webCall('status', {})).detail.items.find(item => item.key === 'json-private');
  const previous = await sibling();
  assert.equal(previous.connectionState, 'healthy');
  requests.length = 0;
  rejectSibling = true;
  const result = await exec('reconnect', { key: host.key });
  assert.deepEqual(requests, [['/public', 'initialize']]);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.detail.connectionState, 'healthy');
  assert.equal(result.detail.registeredTools, 0);
  await waitFor(() => requests.some(([, method]) => method === 'tools/list'));
  assert.ok(requests.every(([path]) => path === '/public'), 'reconnect must not schedule unrelated probes');
  assert.equal((await sibling()).healthCheckedAt, previous.healthCheckedAt);
});

test('session allowlist reconnect resumes only the selected auth-paused discovery after a healthy handshake', async t => {
  const requests = [];
  let status = 401;
  mockDiscoveryFetch(t, (request, url) => {
    requests.push([new URL(url).pathname, request.method]);
    if (status && request.method === 'tools/list') return new Response(null, { status });
  });
  const host = await allowlistFixture(t);
  const installed = await host.tools.defs.get('mcp_connector_import_json').execute({ json: JSON.stringify({ mcpServers: {
    reports: { url: 'https://reports.example.test/public' },
    private: { url: 'https://reports.example.test/private', injectionMode: host.mode },
  } }) });
  assert.equal(installed.ok, true, installed.message);
  const plan = async connectionKey => (await host.webCall('toolExplorer', { connectionKey })).detail.selectedConnections[0];
  await waitFor(() => requests.filter(([, method]) => method === 'tools/list').length === 2);
  for (const key of [host.key, 'json-private']) {
    const paused = await plan(key);
    assert.equal(paused.retryReason, 'auth');
    assert.equal(paused.nextDiscoveryAt, null);
  }
  const reconnect = () => host.webCall('reconnect', { key: host.key });
  requests.length = 0;
  status = 0;
  const result = await reconnect();
  assert.equal(result.ok, true, result.message);
  assert.notEqual((await plan(host.key)).retryReason, 'auth');
  await waitFor(() => requests.some(([, method]) => method === 'tools/list'));
  assert.deepEqual(requests.filter(([, method]) => method === 'tools/list'), [['/public', 'tools/list']]);
  assert.ok(requests.every(([path]) => path === '/public'));
  const recovered = await plan(host.key);
  assert.equal(recovered.retryReason, 'success');
  assert.equal(recovered.toolCount, 1);
  assert.equal((await plan('json-private')).retryReason, 'auth');
});

for (const status of [401, 429]) {
  test('session allowlist reconnect handles a late discovery HTTP ' + status, async t => {
    let release, lists = 0;
    const gate = new Promise(resolve => { release = resolve; });
    mockDiscoveryFetch(t, async request => {
      if (request.method !== 'tools/list') return;
      if (++lists === 1) return new Response(null, { status: 401 });
      if (lists === 2) {
        await gate;
        return new Response(null, { status, headers: { 'retry-after': '600' } });
      }
    });
    const host = await installReports(t);
    const connectionKey = host.key;
    const plan = async () => (await host.webCall('toolExplorer', { connectionKey })).detail.selectedConnections[0];
    await waitFor(() => lists === 1);
    assert.equal((await plan()).retryReason, 'auth');
    const prior = host.webCall('toolExplorerAction', { connectionKey, action: 'discover' });
    try {
      await waitFor(() => lists === 2);
      const result = await host.webCall('reconnect', { key: connectionKey });
      assert.ok(result.ok, result.message);
      // Keep the old request alive until the scheduled pass has joined it.
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally { release(); }
    await prior;
    if (status === 401) {
      assert.notEqual((await plan()).retryReason, 'auth');
      await waitFor(() => lists === 3);
      assert.equal((await plan()).retryReason, 'success');
    } else {
      const limited = await plan();
      assert.equal(limited.retryReason, 'rate-limit');
      assert.ok(limited.nextDiscoveryAt > Date.now() + 590_000);
      assert.equal(lists, 2);
    }
  });
}

for (const [status, reason] of [[401, 'auth'], [429, 'rate-limit'], [503, 'retry']]) {
  test('session allowlist reconnect preserves discovery backoff for ' + reason, async t => {
    const requests = [];
    let reconnecting = false;
    mockDiscoveryFetch(t, request => {
      requests.push(request.method);
      if (request.method === 'tools/list' || (reconnecting && status === 401)) {
        return new Response(null, { status, headers: { 'retry-after': '600' } });
      }
    });
    const host = await installReports(t);
    const connectionKey = host.key;
    const plan = async () => (await host.webCall('toolExplorer', { connectionKey })).detail.selectedConnections[0];
    // A 5xx triggers one transport retry before the scheduler sees a failure.
    await waitFor(() => requests.filter(method => method === 'tools/list').length === (status === 503 ? 2 : 1));
    const before = await plan();
    assert.equal(before.retryReason, reason);
    if (status === 429) assert.ok(before.nextDiscoveryAt > Date.now() + 590_000);
    requests.length = 0;
    reconnecting = true;
    const result = await host.tools.defs.get('mcp_connector_reconnect').execute({ key: connectionKey });
    assert.equal(result.ok, status !== 401, result.message);
    // The explicit handshake is allowed. The follow-up pass must honor the old deadline.
    await new Promise(resolve => setTimeout(resolve, 200));
    const after = await plan();
    assert.equal(after.retryReason, reason);
    assert.equal(after.nextDiscoveryAt, before.nextDiscoveryAt);
    if (status === 429) {
      const manual = await host.webCall('toolExplorerAction', { connectionKey, action: 'discover' });
      assert.equal(manual.detail.retryAt, before.nextDiscoveryAt);
    }
    assert.deepEqual(requests, ['initialize']);
  });
}

// Run the detail handlers and tool list renderer against the Web route.
async function discoveryDetailPanel(call, installedItems, view) {
  const html = (await readFile(new URL('../ui/index.html', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const method = name => html.match(new RegExp('^    async ' + name + '\\([^]*?^    },', 'm'))[0];
  const helper = name => html.match(new RegExp('^  (?:async )?function ' + name + '\\([^]*?^  }', 'm'))[0];
  const listener = html.slice(html.indexOf("  $('#detail-try-btn').addEventListener("),
    html.indexOf("  $('#detail-disconnect-btn').addEventListener("));
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', style: {}, classList: { contains: () => true },
      insertAdjacentHTML(position, block) { assert.equal(position, 'afterbegin'); this.innerHTML = block + this.innerHTML; },
      addEventListener(event, handler) { this[event] = handler; },
    });
    return nodes.get(id);
  };
  return new Function('call', 'installedItems', 'view', '$', `
    ${helper('interpolate')}
    const t = interpolate, esc = String, isImageIcon = () => false, connectionLabels = () => [];
    const marketItems = {}, workspaceParams = () => ({ workspaceId: 'workspace-1' });
    const noop = () => {}, refresh = noop, loadMarket = noop, showToast = noop, setDetailOpen = noop,
      cancelToolParameters = noop, renderPromptPage = noop, resetDetailTools = noop, syncGovernanceBar = noop,
      recordLocalConversion = noop, sessionInjectionIssueText = () => '';
    const detailToolSources = new Map(), toolRenderLimit = 50;
    ${['isDeprecatedTool', 'policyOptions', 'policySelect', 'policyBadge'].map(helper).join('\n')}
    ${html.slice(html.indexOf('  function normalizeToolSearchText('), html.indexOf('  function openModal('))}
    let detailConnector, detailFailureState, detailNeedsReconfigure, detailReconnectKey, detailPrompts,
      promptPage, detailGovernance, detailToolServers, detailLoadId = 0;
    ${['isDetailOpenFor', 'detailTryLabel', 'refreshOpenToolDetail'].map(helper).join('\n')}
    const window = { __mcp: { ${['showDetail', 'showConnectionTools', 'reconnect'].map(method).join('\n')} } };
    ${listener}
    return { ...window.__mcp, refreshOpenToolDetail, list: $('#detail-tools'), button: $('#detail-try-btn'), server: () => detailToolServers[0] };
  `)(call, installedItems, view, $);
}

for (const elapsed of [0, 60_001]) {
  test(`#210 stdio discovery stays unknown and reconnectable after ${elapsed} ms`, async t => {
    const host = makePluginContext({ withWeb: true });
    t.after(async () => { for (const dispose of host.disposers.reverse()) await dispose(); });
    const { apply } = await import('../lib/index.js');
    const connectorId = 'slow-stdio';
    const descriptor = { id: connectorId, name: 'Slow', auth: { mode: 'none' }, servers: [
      { serverKey: 'main', serverName: connectorId, transport: 'stdio', command: 'node', args: ['server.js'] },
    ] };
    await apply(host.ctx, baseConfig({ connectors: [descriptor] }));
    assert.ok((await host.webCall('connect', { connectorId })).ok);
    const items = (await host.webCall('status')).detail.items;
    const panel = await discoveryDetailPanel(host.webCall, items, 'market');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = await host.webCall('toolsList', { connectorId });
    assert.equal(first.detail.servers[0].pending, true);
    now += elapsed;
    await panel.showDetail(connectorId, { ...descriptor, connected: [items[0].key] });
    const initial = panel.list.innerHTML;
    assert.equal(panel.server().pending, elapsed === 0);
    assert.doesNotMatch(initial, /tools-error|加载失败|重新检查|暂无可用工具/);
    if (elapsed) {
      assert.match(initial, /可继续等待.*重新连接/);
      assert.doesNotMatch(initial, /正在发现/);
    } else {
      assert.equal(initial.match(/正在后台发现工具/g)?.length, 1);
      assert.doesNotMatch(initial, /Host 日志|重新连接/);
    }
    assert.match(panel.button.textContent, /重新连接/);
    assert.equal(panel.button.style.display, '');
    await panel.refreshOpenToolDetail();
    assert.equal(panel.list.innerHTML, initial);
    assert.match(panel.button.textContent, /重新连接/);
    const cached = await host.webCall('toolsList', { connectorId, cachedOnly: true });
    for (const diagnostic of [cached.detail.diagnostic, cached.detail.discoveryDiagnostic]) {
      assert.equal(diagnostic.code, 'host-tools-pending');
      if (elapsed) assert.match(diagnostic.action, /可继续等待/);
      else assert.doesNotMatch(diagnostic.action, /日志|重新检查|重新连接/);
    }
    host.tools.register({ name: 'mcp__slow-stdio__search', description: 'Search', parameters: {} });
    await host.webCall('toolsList', { connectorId });
    await panel.refreshOpenToolDetail();
    assert.match(panel.list.innerHTML, /class="tool-name">search</);
    assert.doesNotMatch(panel.list.innerHTML, /正在发现|可继续等待|tools-error/);
    assert.doesNotMatch(panel.button.textContent, /重新连接/);
  });
}

for (const action of ['reconnect with open detail', 'reopen installed tools']) {
  test('session allowlist panel honors Retry-After on ' + action, { timeout: 10000 }, async t => {
    const reconnect = action.startsWith('reconnect');
    const requests = [];
    let retryAfter;
    mockDiscoveryFetch(t, request => {
      requests.push(request.method);
      if (request.method === 'tools/list' && retryAfter) {
        return new Response(null, { status: 429, headers: { 'retry-after': retryAfter } });
      }
    });
    const host = makePluginContext({ withWeb: true });
    t.after(async () => { for (const dispose of host.disposers.reverse()) await dispose(); });
    const { apply } = await import('../lib/index.js');
    const connectorId = 'reports';
    await apply(host.ctx, baseConfig({ connectors: [catalogDescriptor(connectorId)] }));
    assert.ok((await host.webCall('connect', { connectorId })).ok);
    const items = (await host.webCall('status')).detail.items;
    const { key } = items[0];
    const plan = async () => (await host.webCall('toolExplorer', { connectionKey: key })).detail.selectedConnections[0];
    await waitFor(() => host.tables.get('tool_catalog').entries().next().value);
    const calls = [];
    let release, limited;
    const gate = new Promise(resolve => { release = resolve; });
    const received = new Promise(resolve => { limited = resolve; });
    const panel = await discoveryDetailPanel(async (method, params) => {
      const result = await host.webCall(method, params);
      calls.push(method);
      if (method === 'toolsList' && retryAfter === '600') {
        limited(result);
        if (reconnect) await gate;
      }
      return result;
    }, items, reconnect ? 'market' : 'installed');

    retryAfter = '600';
    // The market card still has its initial unknown state while the first
    // detail response is in transit. The server already knows about the 429.
    const opening = reconnect
      ? panel.showDetail(connectorId, { id: connectorId, connected: [key], connectionState: 'unknown' })
      : panel.showConnectionTools(key);
    try {
      if (!reconnect) await opening;
      assert.equal((await received).detail.servers[0].errorKind, 'rate-limit');
      const before = await plan();
      assert.equal(before.retryReason, 'rate-limit');
      assert.ok(before.nextDiscoveryAt > Date.now() + 590_000);
      requests.length = calls.length = 0;
      retryAfter = reconnect ? null : '20';
      if (reconnect) {
        assert.equal(panel.button.style.display, '');
        assert.match(panel.button.textContent, /重新连接/);
        await panel.button.click();
        assert.equal(calls[0], 'reconnect');
      } else {
        assert.equal(panel.button.style.display, 'none');
        await panel.showConnectionTools(key);
      }
      assert.ok(calls.includes('toolsList'));
      assert.deepEqual(requests, reconnect ? ['initialize'] : []);
      assert.equal(panel.server().cached, true);
      assert.equal(panel.server().ok, false);
      assert.equal(panel.server().errorKind, 'rate-limit');
      assert.equal(panel.server().retryAt, before.nextDiscoveryAt);
      assert.deepEqual(panel.server().tools.map(tool => tool.name), ['probe_echo']);
      const after = await plan();
      assert.equal(after.retryReason, 'rate-limit');
      assert.equal(after.nextDiscoveryAt, before.nextDiscoveryAt);
      assert.equal(after.checkedAt, before.checkedAt);
      assert.equal(after.diagnostic.state, 'healthy');

      if (!reconnect) {
        const now = Date.now;
        t.mock.method(Date, 'now', () => now() + 601_000);
        retryAfter = null;
        await panel.showConnectionTools(key);
        assert.deepEqual(requests.filter(method => method === 'tools/list'), ['tools/list']);
        assert.ok(panel.server().ok);
        assert.equal((await plan()).retryReason, 'success');
      }
    } finally {
      release();
      await opening;
    }
  });
}

for (const [status, reason] of [[200, 'success'], [401, 'auth'], [429, 'rate-limit'], [503, 'retry']]) {
  test('discovery publication keeps a newer single-member HTTP ' + status + ' while a batch awaits a sibling', async t => {
    let gate, release, entered = false, newer = false;
    mockDiscoveryFetch(t, async (request, url) => {
      if (request.method !== 'tools/list') return;
      if (new URL(url).pathname === '/peer') {
        if (!gate) return;
        entered = true;
        await gate;
      } else if (newer) {
        if (status !== 200) return new Response(null, { status, headers: status === 429 ? { 'retry-after': '600' } : {} });
        return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'fresh', inputSchema: { type: 'object' } }] } });
      }
    });
    const host = await allowlistFixture(t);
    const installed = await host.tools.defs.get('mcp_connector_import_json').execute({ json: JSON.stringify({ mcpServers: {
      reports: { url: 'https://reports.example.test/reports' }, peer: { url: 'https://reports.example.test/peer' },
    } }) });
    assert.ok(installed.ok, installed.message);
    await waitFor(() => [...host.tables.get('tool_catalog').entries()].length === 2);
    const { connectorId } = await host.record();
    const single = { connectorId, connectionKey: host.key };
    const plan = async () => (await host.webCall('toolExplorer', single)).detail.selectedConnections[0];
    gate = new Promise(resolve => { release = resolve; });
    const batch = host.webCall('toolsList', { connectorId });
    let expected, latest;
    try {
      await waitFor(() => entered);
      newer = true;
      latest = (await host.webCall('toolsList', single)).detail.servers[0];
      expected = await plan();
      assert.equal(expected.retryReason, reason);
    } finally { release(); }
    const { servers } = (await batch).detail;
    const current = servers.find(row => row.serverName === 'reports');
    assert.ok(servers.find(row => row.serverName === 'peer').ok);
    assert.equal(current.ok, latest.ok);
    assert.equal(current.errorKind, latest.errorKind);
    assert.deepEqual(current.tools.map(row => row.name), latest.tools.map(row => row.name));
    const after = await plan();
    assert.equal(after.retryReason, reason);
    assert.equal(after.nextDiscoveryAt, expected.nextDiscoveryAt);
    assert.equal(after.checkedAt, expected.checkedAt);
  });
}

test('discovery publication counts one shared 503 only once for retry scheduling', async t => {
  let lists = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  mockDiscoveryFetch(t, async request => {
    if (request.method !== 'tools/list' || ++lists === 1) return;
    await gate;
    return new Response(null, { status: 503 });
  });
  const host = await installReports(t);
  await waitFor(() => [...host.tables.get('tool_catalog').entries()].length === 1);
  const target = { connectorId: (await host.record()).connectorId, connectionKey: host.key };
  const calls = [host.webCall('toolsList', target), host.webCall('toolsList', target)];
  try { await waitFor(() => lists === 2); } finally { release(); }
  for (const result of await Promise.all(calls)) assert.equal(result.ok, false);
  assert.equal(lists, 3, 'one initial discovery, one shared list and its transport retry');
  const plan = (await host.webCall('toolExplorer', target)).detail.selectedConnections[0];
  assert.equal(plan.retryReason, 'retry');
  assert.equal(plan.nextDiscoveryAt - plan.checkedAt, 30_000);
});

for (const limitedFirst of [true, false]) {
  test('session allowlist honors Retry-After during a slow batch, limited first: ' + limitedFirst, { timeout: 10000 }, async t => {
    let pause, resume, limited = false;
    const sent = [];
    mockDiscoveryFetch(t, async (request, url) => {
      const path = new URL(url).pathname;
      sent.push([path, request.method]);
      if (request.method !== 'tools/list') return;
      if (path === '/peer' && pause) await pause;
      if (path === '/reports' && limited) return new Response(null, { status: 429, headers: { 'retry-after': '600' } });
    });
    const host = await allowlistFixture(t);
    const installed = await host.tools.defs.get('mcp_connector_import_json').execute({ json: JSON.stringify({ mcpServers: {
      reports: { url: 'https://reports.example.test/reports' },
      peer: { url: 'https://reports.example.test/peer' },
    } }) });
    assert.ok(installed.ok, installed.message);
    await waitFor(() => [...host.tables.get('tool_catalog').entries()].length === 2);
    const { connectorId } = await host.record();
    const single = { connectorId, connectionKey: host.key };
    const plan = async () => (await host.webCall('toolExplorer', single)).detail.selectedConnections[0];
    sent.length = 0;
    limited = limitedFirst;
    pause = new Promise(resolve => { resume = resolve; });
    const batch = host.webCall('toolsList', { connectorId });
    let before;
    try {
      await waitFor(() => sent.some(([path, method]) => path === '/peer' && method === 'tools/list'));
      if (!limitedFirst) {
        limited = true;
        assert.equal((await host.webCall('toolsList', single)).ok, false);
      }
      before = await plan();
      assert.equal(before.retryReason, 'rate-limit');
      limited = false;
      sent.length = 0;
      const held = await host.tools.defs.get('mcp_connector_tools_list').execute(single);
      assert.deepEqual(sent, []);
      assert.equal(held.detail.servers[0].errorKind, 'rate-limit');
    } finally { resume(); }
    const result = await batch;
    assert.equal(result.detail.servers.find(row => row.serverName === 'reports').errorKind, 'rate-limit');
    assert.equal((await plan()).nextDiscoveryAt, before.nextDiscoveryAt);
    sent.length = 0;
    const next = await host.webCall('toolsList', { connectorId });
    assert.equal(next.detail.availableServers, 1);
    assert.equal(next.detail.connectionState, 'healthy');
    assert.equal(next.detail.servers.find(row => row.serverName === 'reports').cached, true);
    assert.deepEqual(sent.filter(([, method]) => method === 'tools/list'), [['/peer', 'tools/list']]);
    assert.ok(sent.every(([path]) => path === '/peer'));
    assert.equal((await plan()).nextDiscoveryAt, before.nextDiscoveryAt);
  });
}

test('session allowlist honors Retry-After without a cache and across health checks', async t => {
  const requests = [];
  let fail = 'tools/list', retry = '600';
  mockDiscoveryFetch(t, request => {
    requests.push(request.method);
    if (request.method === fail) return new Response(null, { status: 429, headers: { 'retry-after': retry } });
  });
  const host = await installReports(t);
  const target = { connectorId: (await host.record()).connectorId, connectionKey: host.key };
  const plan = async () => (await host.webCall('toolExplorer', target)).detail.selectedConnections[0];
  await waitFor(() => requests.includes('tools/list'));
  const first = await plan();
  assert.equal(first.retryReason, 'rate-limit');
  assert.equal(first.toolCount, 0);
  fail = 'initialize';
  retry = '20';
  await host.webCall('healthCheck', target);
  assert.equal((await plan()).nextDiscoveryAt, first.nextDiscoveryAt);
  retry = '1200';
  await host.webCall('healthCheck', target);
  const extended = await plan();
  assert.ok(extended.nextDiscoveryAt > first.nextDiscoveryAt + 590_000);
  requests.length = 0;
  fail = null;
  for (const cachedOnly of [false, true]) {
    const result = await host.webCall('toolsList', { ...target, cachedOnly });
    const server = result.detail.servers[0];
    assert.equal(result.ok, false);
    assert.equal(server.retryAt, extended.nextDiscoveryAt);
    assert.equal(server.errorKind, 'rate-limit');
    assert.equal(server.cached, false);
    assert.equal(server.pending, false);
    assert.deepEqual(server.tools, []);
  }
  assert.deepEqual(requests, []);
  assert.equal((await plan()).nextDiscoveryAt, extended.nextDiscoveryAt);
});

test('session allowlist honors Retry-After when a shared list outlives a shorter health limit', { timeout: 10000 }, async t => {
  let release, waiting = false, limited = false;
  const gate = new Promise(resolve => { release = resolve; });
  let lists = 0;
  mockDiscoveryFetch(t, async request => {
    if (request.method === 'initialize' && limited) return new Response(null, { status: 429, headers: { 'retry-after': '20' } });
    if (request.method !== 'tools/list') return;
    lists++;
    if (lists === 1) return;
    waiting = true;
    await gate;
    return new Response(null, { status: 429, headers: { 'retry-after': '180' } });
  });
  const host = await installReports(t);
  const target = { connectorId: (await host.record()).connectorId, connectionKey: host.key };
  const plan = async () => (await host.webCall('toolExplorer', target)).detail.selectedConnections[0];
  await waitFor(() => host.tables.get('tool_catalog').entries().next().value);
  const calls = [host.webCall('toolsList', target), host.webCall('toolsList', target)];
  try {
    await waitFor(() => waiting);
    limited = true;
    await host.webCall('healthCheck', target);
    const short = await plan();
    assert.equal(short.retryReason, 'rate-limit');
    assert.ok(short.nextDiscoveryAt <= Date.now() + 60_000);
  } finally { release(); }
  const replies = await Promise.all(calls);
  assert.equal(lists, 2, 'one startup discovery and one shared request');
  assert.ok(replies.every(r => r.detail.servers[0].errorKind === 'rate-limit'));
  const longer = await plan();
  const remaining = longer.nextDiscoveryAt - Date.now();
  // Counting the same response twice would yield 240 seconds of local backoff.
  assert.ok(remaining > 170_000 && remaining <= 180_000, 'unexpected remaining backoff: ' + remaining);
});

test('session allowlist reconnect counts only the selected stdio tools', async t => {
  const host = await allowlistFixture(t);
  const exec = (name, args) => host.tools.defs.get('mcp_connector_' + name).execute(args, { agent: host.agents[1] });
  const server = { command: 'node', args: ['server.js'] };
  const json = JSON.stringify({ mcpServers: {
    reports: server, private: { ...server, injectionMode: host.mode },
  } });
  const installed = await exec('import_json', { json });
  assert.equal(installed.ok, true, installed.message);
  for (const name of ['first', 'second']) host.tools.register({ name: 'mcp__private__' + name, parameters: {} });
  const result = await exec('reconnect', { key: host.key });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.detail.registeredTools, 1);
  assert.match(result.message, /Host 已注册 1 个工具/);
  const panel = await host.webCall('reconnect', { key: 'json-private' });
  assert.equal(panel.ok, true, panel.message);
  assert.equal(panel.detail.registeredTools, 2);
});

test('重连保留记录，串行处理停用，并安全报告 provision 失败', async () => {
  let failReconnect = false;
  const updates = [];
  const { ctx, tools, tables, loader, disposers } = makePluginContext({
    loaderHooks: { onUpdate({ patch }) {
      updates.push(patch.disabled);
      if (failReconnect && patch.disabled === false) throw new Error('startup failed');
    } },
  });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(ctx, baseConfig());
    const configured = await tools.defs.get('mcp_connector_configure').execute({
      name: 'Reconnect', serverName: 'reconnect-test', transport: 'stdio', command: 'node', args: ['server.js'],
    });
    assert.equal(configured.ok, true);
    const key = configured.detail.key;
    const reconnect = tools.defs.get('mcp_connector_reconnect');
    const toggle = tools.defs.get('mcp_connector_set_enabled');
    tools.register({ name: 'mcp__reconnect-test__lookup', parameters: {} });
    const before = await tables.get('connections').get(key);
    assert.equal((await reconnect.execute({ key: 'missing' })).ok, false);
    const result = await reconnect.execute({ key });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(await tables.get('connections').get(key), before);
    assert.deepEqual(updates.slice(-2), [true, false]);
    const pending = reconnect.execute({ key });
    const disabled = toggle.execute({ key, enabled: false });
    await pending;
    assert.equal((await disabled).ok, true);
    assert.equal(loader.entries.get('mcp-' + key).disabled, true);
    assert.equal((await reconnect.execute({ key })).ok, false);
    assert.equal((await toggle.execute({ key, enabled: true })).ok, true);
    failReconnect = true;
    const failure = await reconnect.execute({ key });
    assert.equal(failure.ok, false);
    assert.match(failure.message, /Host 条目可能仍停用/);
    assert.equal(loader.entries.get('mcp-' + key).disabled, true);
    assert.equal((await tables.get('connections').get(key)).enabled, true);
  } finally { disposers.forEach((dispose) => dispose()); }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function reconnectFixture(t, { loaderHooks, transport = 'stdio', bindLifetime = false } = {}) {
  const host = makePluginContext({ withWeb: true, loaderHooks });
  if (bindLifetime) host.ctx.provide = () => {};
  const dispose = async () => { for (const fn of host.disposers.splice(0).reverse()) await fn(); };
  t.after(dispose);
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig({ locale: 'en' }));
  const serverName = 'reconnect-test';
  const configured = await host.webCall('configure', transport === 'stdio'
    ? { name: 'Reconnect', serverName, transport, command: 'node', args: ['first.js'] }
    : { name: 'Reconnect', serverName, url: 'https://reconnect.example.test/mcp', authMode: 'none' });
  assert.equal(configured.ok, true, configured.message);
  const { key } = configured.detail;
  const handler = host.routes.get('/mcp-connector/api');
  const { execute: toolReconnect } = host.tools.defs.get('mcp_connector_reconnect');
  return { ...host, dispose, key, serverName,
    status: async () => (await host.webCall('status', {}, handler)).detail.items.find(row => row.key === key),
    panelReconnect: () => host.webCall('reconnect', { key }), toolReconnect: () => toolReconnect({ key }),
    entry: () => host.loader.entries.get(`mcp-${key}`) };
}

for (const [firstEntry, next] of [
  ['panel', 'panel'], ['panel', 'tool'], ['tool', 'panel'],
  ['panel', 'edit'], ['panel', 'disable'], ['panel', 'disconnect'],
]) {
  test(`#442 reconnect preserves the same-key queue: ${firstEntry} then ${next}`, { timeout: 5000 }, async t => {
    const blocked = deferred();
    const started = deferred();
    const updates = [];
    const host = await reconnectFixture(t, { loaderHooks: { async onUpdate({ patch }) {
      updates.push({ disabled: patch.disabled, args: patch.config?.args });
      if (updates.length === 1) { started.resolve(); await blocked.promise; }
    } } });
    host.tools.register({ name: `mcp__${host.serverName}__lookup`, parameters: {} });
    const { key } = host;
    const document = JSON.parse((await host.webCall('editableConnectionConfig', { key })).detail.json);
    document.connections[0].args = ['second.js'];
    const first = firstEntry === 'panel' ? host.panelReconnect() : host.toolReconnect();
    let other, last;
    try {
      await started.promise;
      if (next === 'panel') other = host.panelReconnect();
      else if (next === 'tool') other = host.toolReconnect();
      else {
        other = next === 'edit' ? host.webCall('reconfigureConnection', { key, json: JSON.stringify(document) })
          : next === 'disable' ? host.webCall('setEnabled', { key, enabled: false }) : host.webCall('disconnect', { key });
        last = host.panelReconnect();
      }
      // Let the panel requests enter the API queue before unblocking the first action.
      await new Promise(resolve => setImmediate(resolve));
    } finally { blocked.resolve(); }
    const [reconnected, intervening, subsequent] = await Promise.all([first, other, last]);
    assert.equal(reconnected.ok, true, reconnected.message);
    if (!last) {
      assert.deepEqual(updates.map(update => update.disabled), [true, false]);
      assert.equal(intervening.ok, false);
      assert.equal(intervening.detail.kind, 'reconnect-in-progress');
    } else {
      assert.equal(intervening.ok, true, intervening.message);
      if (next === 'edit') {
        assert.equal(subsequent.ok, true, subsequent.message);
        assert.deepEqual(updates[1].args, ['first.js']);
        assert.deepEqual(updates.slice(-2), [{ disabled: true, args: undefined }, { disabled: false, args: ['second.js'] }]);
        assert.deepEqual(host.entry().options.config.args, ['second.js']);
      } else {
        assert.equal(subsequent.ok, false);
        assert.match(subsequent.message, next === 'disable' ? /disabled/ : /does not exist/);
        assert.deepEqual(updates.map(update => update.disabled), next === 'disable' ? [true, false, true] : [true, false]);
        if (next === 'disable') assert.equal(host.entry().disabled, true);
        else assert.equal(host.entry(), undefined);
      }
    }
  });
}

test('#442 reconnect stops waiting for stdio registration after unload', { timeout: 5000 }, async t => {
  const host = await reconnectFixture(t, { bindLifetime: true });
  const before = await host.status();
  assert.notEqual(before.connectionState, 'healthy');
  const firstPoll = deferred();
  let reads = 0;
  const schemas = host.tools.schemas.bind(host.tools);
  host.tools.schemas = () => { reads++; firstPoll.resolve(); return schemas(); };
  const reconnecting = host.panelReconnect();
  await firstPoll.promise;
  await host.dispose();
  assert.equal(host.loader.entries.size, 0);
  // The retired Host could still report a late registration on the next poll.
  host.tools.register({ name: `mcp__${host.serverName}__late`, parameters: {} });
  await new Promise(resolve => setTimeout(resolve, 300));
  const result = await reconnecting;
  assert.equal(result.ok, false);
  assert.match(result.message, /unloaded/i);
  assert.equal(reads, 1, 'must not poll the retired registry or discover tools again');
  assert.deepEqual(await host.status(), before, 'must not overwrite the health observation');
  assert.equal(host.tables.get('tool_catalog').entries().next().done, true);
});

for (const step of ['disable', 'provision']) {
  test(`#442 reconnect stops after unload during ${step}`, { timeout: 5000 }, async t => {
    const started = deferred();
    const blocked = deferred();
    const updates = [];
    let reconnectStarted = false;
    let creates = 0;
    const host = await reconnectFixture(t, { bindLifetime: true, loaderHooks: {
      onCreate() { if (reconnectStarted) creates++; },
      async onUpdate({ patch }) {
        if (!reconnectStarted) return;
        updates.push(patch.disabled);
        if (patch.disabled === (step === 'disable')) { started.resolve(); await blocked.promise; }
      },
    } });
    const before = await host.status();
    assert.notEqual(before.connectionState, 'healthy');
    const schemas = t.mock.method(host.tools, 'schemas');
    reconnectStarted = true;
    const reconnecting = host.panelReconnect();
    try {
      await started.promise;
      await host.dispose();
      assert.equal(host.loader.entries.size, 0);
      host.tools.register({ name: `mcp__${host.serverName}__late`, parameters: {} });
    } finally { blocked.resolve(); }
    const result = await reconnecting;
    assert.equal(result.ok, false);
    assert.notEqual(result.detail?.connectionState, 'healthy');
    assert.match(result.message, /unloaded/i);
    assert.deepEqual(updates, step === 'disable' ? [true] : [true, false]);
    assert.equal(creates, 0, 'must not create another Host entry after unload');
    assert.equal(host.loader.entries.size, 0);
    assert.equal(schemas.mock.callCount(), 0, 'must not probe registration or discover tools after unload');
    assert.deepEqual(await host.status(), before, 'must not overwrite the health observation');
    assert.equal(host.tables.get('tool_catalog').entries().next().done, true);
  });
}

for (const interruption of ['unload', 'disabled', 'record replacement']) {
  test(`#442 reconnect ignores a late HTTP health probe after ${interruption}`, { timeout: 5000 }, async t => {
    const probe = deferred();
    const started = deferred();
    const requests = [];
    let probing = false;
    mockDiscoveryFetch(t, async request => {
      requests.push(request.method);
      if (probing && request.method === 'initialize') { started.resolve(); await probe.promise; }
    });
    const host = await reconnectFixture(t, { transport: 'http', bindLifetime: true });
    await waitFor(() => host.tables.get('tool_catalog').entries().next().value);
    if (interruption !== 'unload') {
      // Expose the record published by rename so a change outside the normal
      // API queue can race the probe.
      const { ConnectionStore } = await import('../lib/stores.js');
      const put = ConnectionStore.prototype.put;
      t.mock.method(ConnectionStore.prototype, 'put', async function (record) {
        await put.call(this, record);
        return this.get(record.key);
      });
    }
    const renamed = await host.webCall('renameConnection', { key: host.key, name: 'Before probe' });
    assert.equal(renamed.ok, true, renamed.message);
    const before = await host.status();
    assert.notEqual(before.connectionState, 'healthy');
    let connections, capture, oldRecord;
    if (interruption === 'record replacement') {
      oldRecord = await host.tables.get('connections').get(host.key);
      const get = Map.prototype.get;
      // Capture the live map from reconnect's read, not from the fake table.
      capture = t.mock.method(Map.prototype, 'get', function (key) {
        const value = get.call(this, key);
        if (key === host.key && value === oldRecord) connections ??= this;
        return value;
      });
    }
    requests.length = 0;
    probing = true;
    const reconnecting = host.toolReconnect();
    const healthWrites = [];
    let expected;
    try {
      await started.promise;
      if (interruption === 'unload') {
        await host.dispose();
        assert.equal(host.loader.entries.size, 0);
      } else if (interruption === 'disabled') {
        const row = await host.tables.get('connections').get(host.key);
        row.enabled = false;
        assert.equal((await host.status()).connectionState, 'disabled');
      } else {
        capture.mock.restore();
        assert.ok(connections, 'must capture the live connection map');
        connections.set(host.key, { ...oldRecord, name: 'Replacement' });
        const replacement = await host.status();
        assert.equal(replacement.name, 'Replacement', 'status must read the new in-memory record');
        assert.equal(replacement.enabled, true, 'must invalidate by identity, not by disabling');
        const set = Map.prototype.set;
        t.mock.method(Map.prototype, 'set', function (key, value) {
          if ((key === oldRecord.connectorId && value?.connectionState) || (key === host.key && value?.record === oldRecord && value.summary)) {
            healthWrites.push(key);
          }
          return set.call(this, key, value);
        });
      }
      expected = await host.status();
    } finally { probe.resolve(); }
    const result = await reconnecting;
    assert.equal(result.ok, false);
    assert.notEqual(result.detail?.connectionState, 'healthy');
    assert.match(result.message, interruption === 'unload' ? /unloaded/i : /configuration changed/i);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(requests, ['initialize'], 'must not trigger a follow-up discovery');
    assert.deepEqual(await host.status(), expected, 'must not overwrite the health observation');
    assert.deepEqual(healthWrites, [], 'must not write a health cache entry for the retired record');
  });
}

test('stdio 市场连接、自定义配置与 JSON 导入均透传给 dsh-mcp-client', { timeout: 15000 }, async () => {
  const httpServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'switch', version: '1' } } }));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpUrl = `http://127.0.0.1:${httpServer.address().port}/mcp`;
  const { ctx, loader, tools } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({
    connectors: [{
      id: 'local-market', name: 'Local Market', auth: { mode: 'none' },
      servers: [{
        serverKey: 'main', transport: 'stdio', serverName: 'local-market', command: 'uvx',
        args: ['trusted-local-server'], env: { LOG_LEVEL: 'info' }, cwd: '/tmp',
      }],
    }],
  }));

  try {
    const connected = await tools.defs.get('mcp_connector_connect').execute({ connectorId: 'local-market' }, { signal: undefined });
    assert.equal(connected.ok, true, connected.message);
    assert.deepEqual(loader.entries.get('mcp-local-market-main').options.config, {
      transport: 'stdio', serverName: 'local-market', command: 'uvx', args: ['trusted-local-server'],
      env: { LOG_LEVEL: 'info' }, cwd: '/tmp', failOnStartupError: true,
    });
    const pendingHealth = await tools.defs.get('mcp_connector_health_check').execute({ connectorId: 'local-market' });
    assert.equal(pendingHealth.detail.items[0].connectionState, 'unknown');
    assert.equal(pendingHealth.detail.items[0].diagnostic.code, 'host-tools-pending');
    assert.match(pendingHealth.detail.items[0].diagnostic.action, /Host 日志|重新检查/);
    const pendingTools = await tools.defs.get('mcp_connector_tools_list').execute({ connectorId: 'local-market' });
    assert.equal(pendingTools.ok, false);
    assert.equal(pendingTools.detail.servers[0].errorKind, 'startup');
    assert.equal(pendingTools.detail.connectionState, 'unknown');
    assert.equal(pendingTools.detail.unknownServers, 1);
    assert.equal(pendingTools.detail.diagnostic.code, 'host-tools-pending');
    tools.register({ name: 'mcp__local-market__search', description: 'Search local market', parameters: {} });
    const readyHealth = await tools.defs.get('mcp_connector_health_check').execute({ connectorId: 'local-market' });
    assert.equal(readyHealth.detail.items[0].connectionState, 'healthy');
    const listed = await tools.defs.get('mcp_connector_tools_list').execute({ connectorId: 'local-market' });
    assert.equal(listed.ok, true, listed.message);
    assert.equal(listed.detail.servers[0].live, true);
    assert.equal(listed.detail.servers[0].tools[0].name, 'search');

    const configured = await tools.defs.get('mcp_connector_configure').execute({
    name: 'Local Files', transport: 'stdio', serverName: 'local-files', command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
    envJson: JSON.stringify({ LOG_LEVEL: 'info' }), cwd: '/tmp',
  });
    assert.equal(configured.ok, true, configured.message);
    assert.deepEqual(loader.entries.get('mcp-custom-local-files').options.config, {
    transport: 'stdio', serverName: 'local-files', command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      env: { LOG_LEVEL: 'info' }, cwd: '/tmp', failOnStartupError: true,
    });

    const switchedToHttp = await tools.defs.get('mcp_connector_configure').execute({
    name: 'Local Files', transport: 'streamable-http', serverName: 'local-files',
      url: httpUrl, authMode: 'none',
    });
    assert.equal(switchedToHttp.ok, true, switchedToHttp.message);
    assert.deepEqual(loader.entries.get('mcp-custom-local-files').options.config, {
      transport: 'streamable-http', serverName: 'local-files', url: httpUrl,
      headers: {}, failOnStartupError: true,
    });

    const switchedBackToStdio = await tools.defs.get('mcp_connector_configure').execute({
    name: 'Local Files', transport: 'stdio', serverName: 'local-files', command: 'uvx', args: ['trusted-server'],
  });
    assert.equal(switchedBackToStdio.ok, true, switchedBackToStdio.message);
    assert.deepEqual(loader.entries.get('mcp-custom-local-files').options.config, {
    transport: 'stdio', serverName: 'local-files', command: 'uvx', args: ['trusted-server'],
      env: {}, cwd: process.cwd(), failOnStartupError: true,
    });

    const imported = await tools.defs.get('mcp_connector_import_json').execute({
    json: JSON.stringify({ mcpServers: { memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] } } }),
  });
    assert.equal(imported.ok, true, imported.message);
    assert.equal(loader.entries.get('mcp-json-memory').options.config.transport, 'stdio');
    assert.equal(loader.entries.get('mcp-json-memory').options.config.command, 'npx');
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('stdio 市场凭据绑定：多字段只在本机注入 env，目录和状态不返回真实值', { timeout: 15000 }, async () => {
  const connector = {
    id: 'stdio-secure-market',
    name: 'Stdio Secure Market',
    auth: {
      mode: 'api-key',
      credentialFields: [
        { key: 'apiToken', label: 'API Token', required: true, secret: true },
        { key: 'region', label: '区域', required: true, secret: false },
      ],
    },
    servers: [{
      serverKey: 'main',
      transport: 'stdio',
      serverName: 'stdio-secure-market',
      command: 'uvx',
      args: ['vendor-mcp'],
      env: { LOG_LEVEL: 'info' },
      credentialBindings: { VENDOR_API_TOKEN: 'apiToken', VENDOR_REGION: 'region' },
    }],
  };
  const { ctx, loader, tools, tables, logs, webCall } = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors: [connector] }));

  const connect = await tools.defs.get('mcp_connector_connect').execute({ connectorId: connector.id }, { signal: undefined });
  assert.equal(connect.ok, false);
  assert.equal(connect.detail.transport, 'stdio');
  assert.equal(connect.detail.command, 'uvx');
  assert.equal(connect.detail.credentialFields.length, 2);

  const missing = await tools.defs.get('mcp_connector_configure').execute({
    connectorId: connector.id,
    credentialValues: { apiToken: 'stdio-local-secret' },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /区域 必填/);
  assert.equal([...tables.get('connections').entries()].length, 0);

  const configured = await tools.defs.get('mcp_connector_configure').execute({
    connectorId: connector.id,
    credentialValues: { apiToken: 'stdio-local-secret', region: 'cn-east-1' },
  });
  assert.equal(configured.ok, true, configured.message);
  assert.deepEqual(loader.entries.get('mcp-stdio-secure-market-main').options.config, {
    transport: 'stdio',
    serverName: 'stdio-secure-market',
    command: 'uvx',
    args: ['vendor-mcp'],
    env: {
      LOG_LEVEL: 'info',
      VENDOR_API_TOKEN: 'stdio-local-secret',
      VENDOR_REGION: 'cn-east-1',
    },
    cwd: process.cwd(),
    failOnStartupError: true,
  });
  assert.equal([...tables.get('connections').entries()][0][1].env.VENDOR_API_TOKEN, 'stdio-local-secret');

  const catalog = await tools.defs.get('mcp_connector_catalog').execute({ keyword: connector.id });
  const status = await tools.defs.get('mcp_connector_status').execute({});
  assert.deepEqual(catalog.detail.items[0].servers[0].credentialBindings, {
    VENDOR_API_TOKEN: 'apiToken',
    VENDOR_REGION: 'region',
  });
  assert.doesNotMatch(JSON.stringify({ connect, configured, catalog, status, logs }), /stdio-local-secret/);
  assert.equal(status.detail.items[0].canEditLocalOverrides, false);
  const denied = await webCall('applyLocalOverrides', { key: 'stdio-secure-market-main', json: '{"env":{"VENDOR_API_TOKEN":"replacement"}}' });
  assert.equal(denied.ok, false, 'credential bindings must not be replaceable through the overlay API');
  assert.equal((await webCall('editableLocalOverrides', { key: 'stdio-secure-market-main' })).ok, false);
  assert.equal(loader.entries.get('mcp-stdio-secure-market-main').options.config.env.VENDOR_API_TOKEN, 'stdio-local-secret');
});

test('目录识别旧版 API Key 单入口并提示升级 OAuth 一键授权', async () => {
  const now = Date.now();
  const connections = makeTable();
  await connections.put('qcc-document-document', {
    key: 'qcc-document-document',
    connectorId: 'qcc-document',
    kind: 'manual',
    name: '企查查·智能文档解析',
    serverKey: 'document',
    transport: 'streamable-http',
    url: 'https://agent.qcc.com/mcp/document/stream',
    serverName: 'qcc-document',
    headers: {},
    auth: { mode: 'api-key', apiKeyHeader: 'Authorization', apiKeyValue: 'Bearer existing-key' },
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });
  const shared = {
    tables: new Map([
      ['connections', connections],
      ['grants', makeTable()],
      ['catalog', makeTable()],
    ]),
  };
  const connector = {
    id: 'qcc-document',
    name: '企查查·智能文档解析',
    auth: {
      mode: 'oauth2-pkce', issuer: 'https://agent.qcc.com', scope: 'mcp:tools',
    },
    servers: [
      { serverKey: 'document', url: 'https://agent.qcc.com/mcp/document/stream', serverName: 'qcc-document', transport: 'streamable-http' },
      {
        serverKey: 'document-local', serverName: 'qcc-document-mcp', transport: 'stdio',
        command: 'npx', args: ['-y', 'qcc-document-mcp'],
        oauthResource: 'https://agent.qcc.com/mcp/document/stream', oauthTokenEnv: 'QCC_DOCUMENT_AUTHORIZATION',
      },
    ],
  };
  const { ctx, tools } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors: [connector] }));

  const catalog = await tools.defs.get('mcp_connector_catalog').execute({ keyword: 'qcc-document' });
  const item = catalog.detail.items[0];
  assert.equal(item.connectionComplete, false);
  assert.deepEqual(item.missingServers, [{
    serverKey: 'document-local',
    serverName: 'qcc-document-mcp',
    transport: 'stdio',
  }]);
  assert.doesNotMatch(JSON.stringify(item), /existing-key/);
});

test('市场 Bearer 连接器一次填写凭据批量连接全部 Server', { timeout: 15000 }, async () => {
  const marketServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    if (req.headers.authorization !== 'Bearer shared-token') {
      res.writeHead(401); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'legal', version: '1' } } }));
  });
  await new Promise((resolve) => marketServer.listen(0, '127.0.0.1', resolve));
  const marketBase = `http://127.0.0.1:${marketServer.address().port}`;
  const connectors = [{
    id: 'legal-market',
    name: '法律数据市场',
    auth: { mode: 'bearer' },
    servers: [
      { serverKey: 'law', url: `${marketBase}/mcp-law`, serverName: 'legal-law', headers: { Accept: 'application/json, text/event-stream' } },
      { serverKey: 'case', url: `${marketBase}/mcp-case`, serverName: 'legal-case' },
    ],
  }];
  const { ctx, loader, tools } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors }));

  try {
    const configured = await tools.defs.get('mcp_connector_configure').execute({
      connectorId: 'legal-market',
      bearerToken: 'shared-token',
    });
    assert.equal(configured.ok, true, configured.message);
    assert.deepEqual(configured.detail.keys, ['legal-market-law', 'legal-market-case']);
    assert.equal(loader.entries.get('mcp-legal-market-law').options.config.headers.Authorization, 'Bearer shared-token');
    assert.equal(loader.entries.get('mcp-legal-market-law').options.config.headers.Accept, 'application/json, text/event-stream');
    assert.equal(loader.entries.get('mcp-legal-market-case').options.config.headers.Authorization, 'Bearer shared-token');

    const status = await tools.defs.get('mcp_connector_status').execute({});
    assert.equal(status.detail.items.filter((item) => item.connectorId === 'legal-market').length, 2);
    const catalog = await tools.defs.get('mcp_connector_catalog').execute({});
    assert.equal(catalog.detail.items.find((item) => item.id === 'legal-market')?.connected.length, 2);
    assert.equal(catalog.detail.items.find((item) => item.id === 'legal-market')?.connectionState, 'healthy');
  } finally {
    await new Promise((resolve) => marketServer.close(resolve));
  }
});

test('市场凭据校验失败时不进入已安装、不持久化 Key', { timeout: 15000 }, async () => {
  const authServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(401); res.end();
  });
  await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${authServer.address().port}/mcp`;
  const connectors = [{
    id: 'wind-invalid',
    name: 'Wind Invalid',
    auth: { mode: 'bearer' },
    servers: [{ serverKey: 'stock', url, serverName: 'wind-invalid', headers: {} }],
  }];
  const { ctx, loader, tools, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors }));
  try {
    const configured = await tools.defs.get('mcp_connector_configure').execute({ connectorId: 'wind-invalid', bearerToken: 'wrong-key' });
    assert.equal(configured.ok, false);
    assert.match(configured.message, /连接验证失败/);
    assert.match(configured.message, /未保存连接/);
    assert.equal(loader.entries.size, 0);
    assert.equal((await tools.defs.get('mcp_connector_status').execute({})).detail.items.length, 0);
    assert.equal([...tables.get('connections').entries()].length, 0);
  } finally {
    await new Promise((resolve) => authServer.close(resolve));
  }
});

test('多 Server 严格启动中途失败时原子回滚已创建条目与连接记录', { timeout: 15000 }, async () => {
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'batch', version: '1' } } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const connectors = [{
    id: 'batch-startup',
    name: 'Batch Startup',
    auth: { mode: 'bearer' },
    servers: [
      { serverKey: 'first', url, serverName: 'batch-first', headers: {} },
      { serverKey: 'second', url, serverName: 'batch-second', headers: {} },
    ],
  }];
  const { ctx, loader, tools, tables } = makePluginContext({
    loaderHooks: {
      onCreate: async ({ id }) => {
        if (id === 'mcp-batch-startup-second') throw new Error('initial tool synchronization failed');
      },
    },
  });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors }));

  try {
    const configured = await tools.defs.get('mcp_connector_configure').execute({
      connectorId: 'batch-startup', bearerToken: 'batch-token',
    });
    assert.equal(configured.ok, false);
    assert.match(configured.message, /未保存连接/);
    assert.equal(loader.entries.size, 0, '首个已创建 Host 条目必须回滚');
    assert.equal([...tables.get('connections').entries()].length, 0);
    assert.equal([...tables.get('snapshots').entries()].length, 0, '失败操作不保留无效的预变更快照');
    assert.equal((await tools.defs.get('mcp_connector_status').execute({})).detail.items.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('多 Server 快照恢复中途失败时原子保留恢复前 Host 与持久化配置', { timeout: 15000 }, async () => {
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'restore', version: '1' } } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const connectors = [{
    id: 'batch-restore',
    name: 'Batch Restore',
    auth: { mode: 'bearer' },
    servers: [
      { serverKey: 'first', url, serverName: 'restore-first', headers: {} },
      { serverKey: 'second', url, serverName: 'restore-second', headers: {} },
    ],
  }];
  let failRestore = false;
  const { ctx, loader, tools, tables } = makePluginContext({
    loaderHooks: {
      onUpdate: async ({ id, patch }) => {
        if (failRestore && id === 'mcp-batch-restore-second'
          && patch.config?.headers?.Authorization === 'Bearer old-token') {
          throw new Error('simulated second restore failure');
        }
      },
    },
  });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors }));

  try {
    const configure = tools.defs.get('mcp_connector_configure');
    const initial = await configure.execute({ connectorId: 'batch-restore', bearerToken: 'old-token' });
    assert.equal(initial.ok, true, initial.message);
    const changed = await configure.execute({ connectorId: 'batch-restore', bearerToken: 'new-token' });
    assert.equal(changed.ok, true, changed.message);

    failRestore = true;
    const restored = await tools.defs.get('mcp_connector_snapshot').execute({ action: 'restore', snapshotId: changed.detail.snapshotId });
    assert.equal(restored.ok, false);
    assert.match(restored.message, /快照恢复失败/);
    for (const id of ['mcp-batch-restore-first', 'mcp-batch-restore-second']) {
      assert.equal(loader.entries.get(id).options.config.headers.Authorization, 'Bearer new-token');
    }
    for (const [, record] of tables.get('connections').entries()) {
      assert.equal(record.auth.bearerToken, 'new-token');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('凭据型连接器在有状态会话中携带 Bearer Token 并加载全部工具分页', { timeout: 15000 }, async () => {
  const seen = { methods: [], authorization: [], sessionIds: [], protocolVersions: [], cursors: [] };
  const sessionId = 'session-for-tools-list';
  const mcpServer = createServer(async (req, res) => {
    seen.authorization.push(req.headers.authorization);
    seen.sessionIds.push(req.headers['mcp-session-id']);
    seen.protocolVersions.push(req.headers['mcp-protocol-version']);
    if (req.method === 'DELETE') {
      seen.methods.push('DELETE');
      res.writeHead(req.headers['mcp-session-id'] === sessionId ? 204 : 400);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const method = body.method;
    seen.methods.push(method);
    if (method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'wind', version: '1' } } }));
      return;
    }
    if (req.headers['mcp-session-id'] !== sessionId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing session id' }));
      return;
    }
    if (method === 'notifications/initialized') {
      res.writeHead(202); res.end(); return;
    }
    seen.cursors.push(body.params?.cursor);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body.params?.cursor
      ? { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'history', description: '查询历史行情' }] } }
      : { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'quote', description: '查询行情', inputSchema: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] } }], nextCursor: 'page-2' } }));
  });
  await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const port = mcpServer.address().port;

  try {
    const connectors = [{
      id: 'wind-demo',
      name: 'Wind Demo',
      auth: { mode: 'bearer' },
      servers: [{ serverKey: 'stock', url: `http://127.0.0.1:${port}/mcp`, serverName: 'wind-demo', headers: {} }],
    }];
    const { ctx, tools, tables } = makePluginContext();
    const { apply } = await import('../lib/index.js');
    await apply(ctx, baseConfig({ connectors }));

    const configured = await tools.defs.get('mcp_connector_configure').execute({
      connectorId: 'wind-demo',
      bearerToken: 'wind-key',
    });
    assert.equal(configured.ok, true, configured.message);

    const listed = await tools.defs.get('mcp_connector_tools_list').execute({ connectorId: 'wind-demo' });
    assert.equal(listed.ok, true, listed.message);
    assert.equal(listed.detail.totalTools, 2);
    assert.deepEqual(listed.detail.servers[0].tools.map((tool) => tool.name), ['quote', 'history']);
    assert.deepEqual(seen.methods, ['initialize', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE']);
    assert.deepEqual(seen.cursors, [undefined, 'page-2']);
    assert.ok(seen.authorization.every((header) => header === 'Bearer wind-key'));
    assert.equal(seen.sessionIds[2], sessionId, 'initialized 通知必须携带会话头');
    assert.equal(seen.sessionIds[3], sessionId, 'tools/list 必须携带会话头');
    assert.equal(seen.protocolVersions[3], '2025-03-26');
    assert.equal(seen.protocolVersions[4], '2025-03-26');

    const searched = await tools.defs.get('mcp_connector_tool_search').execute({ query: '行情', connectorId: 'wind-demo' });
    assert.equal(searched.ok, true, searched.message);
    assert.deepEqual(searched.detail.items.map((tool) => tool.name), ['quote', 'history']);
    assert.equal(searched.detail.discoveryOnly, true);
    assert.doesNotMatch(JSON.stringify(searched), /wind-key/);

    const detail = await tools.defs.get('mcp_connector_tool_detail').execute({
      toolName: 'quote', connectorId: 'wind-demo', serverName: 'wind-demo',
    });
    assert.equal(detail.ok, true, detail.message);
    assert.deepEqual(detail.detail.tool.inputSchema.required, ['symbol']);
    assert.equal(tables.get('tool_catalog').entries().next().value[1].tools.length, 2);

    await new Promise((resolve) => mcpServer.close(resolve));
    const cached = await tools.defs.get('mcp_connector_tools_list').execute({ connectorId: 'wind-demo' });
    assert.equal(cached.ok, false);
    assert.equal(cached.detail.cachedServers, 1);
    assert.equal(cached.detail.servers[0].cached, true);
    assert.deepEqual(cached.detail.servers[0].tools.map((tool) => tool.name), ['quote', 'history']);

    const restarted = makePluginContext({ shared: { tables } });
    await apply(restarted.ctx, baseConfig({ connectors }));
    const afterRestart = await restarted.tools.defs.get('mcp_connector_tool_search').execute({ query: '行情', connectorId: 'wind-demo' });
    assert.deepEqual(afterRestart.detail.items.map((tool) => tool.name), ['quote', 'history']);
    const status = await restarted.tools.defs.get('mcp_connector_status').execute({});
    const disconnected = await restarted.tools.defs.get('mcp_connector_disconnect').execute(
      { key: status.detail.items[0].key },
      { signal: new AbortController().signal },
    );
    assert.equal(disconnected.ok, true, disconnected.message);
    assert.equal([...tables.get('tool_catalog').entries()].length, 0, '断开连接同时清理最后成功工具缓存');
  } finally {
    if (mcpServer.listening) await new Promise((resolve) => mcpServer.close(resolve));
  }
});

test('历史凭据失效导致所有 Server 失败时 toolsList 明确返回不可用', { timeout: 15000 }, async () => {
  let allow = true;
  const mcpServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!allow) { res.writeHead(401); res.end(); return; }
    const method = JSON.parse(Buffer.concat(chunks).toString('utf8')).method;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(method === 'initialize'
      ? { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'wind', version: '1' } } }
      : { jsonrpc: '2.0', id: 1, result: { tools: [] } }));
  });
  await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${mcpServer.address().port}/mcp`;
  const connectors = [{ id: 'wind-expired', name: 'Wind Expired', auth: { mode: 'bearer' }, servers: [{ serverKey: 'stock', url, serverName: 'wind-expired', headers: {} }] }];
  const { ctx, tools } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig({ connectors }));
  try {
    const configured = await tools.defs.get('mcp_connector_configure').execute({ connectorId: 'wind-expired', bearerToken: 'initially-valid' });
    assert.equal(configured.ok, true, configured.message);
    allow = false;
    const listed = await tools.defs.get('mcp_connector_tools_list').execute({ connectorId: 'wind-expired' });
    assert.equal(listed.ok, false);
    assert.equal(listed.detail.availableServers, 0);
    assert.equal(listed.detail.failedServers, 1);
    assert.match(listed.detail.servers[0].error, /凭据无效|权限/);
    assert.equal(listed.detail.connectionState, 'reauth');
    assert.equal(listed.detail.diagnostic.stage, 'authentication');
    assert.ok(Number.isInteger(listed.detail.lastSuccessfulAt));
    const health = await tools.defs.get('mcp_connector_health_check').execute({ connectorId: 'wind-expired' });
    assert.equal(health.ok, true);
    assert.equal(health.detail.items[0].connectionState, 'reauth');
    const catalog = await tools.defs.get('mcp_connector_catalog').execute({ keyword: 'Wind Expired' });
    assert.equal(catalog.detail.items[0].connectionState, 'reauth');
    assert.equal(catalog.detail.items[0].connectionLabel, '需重新授权');
    assert.equal(catalog.detail.items[0].diagnostic.code, 'auth');
    assert.equal(catalog.detail.items[0].lastSuccessfulAt, listed.detail.lastSuccessfulAt);
    const status = await tools.defs.get('mcp_connector_status').execute({});
    assert.equal(status.detail.items[0].connectionState, 'reauth');
    assert.equal(status.detail.items[0].diagnostic.stage, 'authentication');
    assert.equal(status.detail.items[0].lastSuccessfulAt, listed.detail.lastSuccessfulAt);
  } finally {
    await new Promise((resolve) => mcpServer.close(resolve));
  }
});

test('未配置远程目录时刷新市场也返回正常用户提示', async () => {
  const { ctx, tools } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());
  const refreshed = await tools.defs.get('mcp_connector_refresh_catalog').execute({});
  assert.equal(refreshed.ok, true);
  assert.match(refreshed.message, /^市场已刷新，共 \d+ 个连接器$/);
  assert.doesNotMatch(refreshed.message, /catalogUrl|无远程目录/);
});

test('URL 安装在发出定义下载请求前拒绝非 HTTPS 和非公网目标', async (t) => {
  const fetch = mockPublicFetch(t, async () => {
    throw new Error('blocked definition URLs must not reach fetch');
  });
  const { ctx, tools } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());
  const install = tools.defs.get('mcp_connector_install_from_url');
  const nonHttps = await install.execute({ url: 'http://downloads.example.test/connector.json' });
  assert.equal(nonHttps.ok, false);
  assert.match(nonHttps.message, /must use HTTPS/);

  for (const host of [
    'localhost.', 'child.localhost', 'metadata.google.internal',
    '127.0.0.2', '127.1', '0.0.0.0', '10.0.0.1', '172.31.0.1', '192.168.0.1',
    '169.254.0.1', '100.64.0.1', '192.0.2.1', '198.18.0.1', '224.0.0.1',
    '[::]', '[::1]', '[fc00::1]', '[fe80::1]', '[ff02::1]', '[2001:db8::1]',
    '[::ffff:192.168.0.1]', '[::ffff:a9fe:1]',
  ]) {
    const result = await install.execute({ url: `https://${host}/connector.json` });
    assert.equal(result.ok, false, host);
    assert.match(result.message, /must use a public host/, host);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('URL 安装拒绝跟随定义下载的同源重定向', async (t) => {
  const { fetch, MockAgent } = await import('undici');
  const dispatcher = new MockAgent();
  t.after(() => dispatcher.close());
  dispatcher.disableNetConnect();
  const origin = 'https://downloads.example.test';
  const pool = dispatcher.get(origin);
  pool.intercept({ path: '/connector.json' }).reply(302, '', { headers: { location: '/moved.json' } });
  pool.intercept({ path: '/moved.json' }).reply(200, '{}');
  mockPublicFetch(t, (url, options) => fetch(url, { ...options, dispatcher }));

  const { ctx, tools, tables } = makePluginContext();
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());
  const result = await tools.defs.get('mcp_connector_install_from_url').execute({ url: `${origin}/connector.json` });
  assert.equal(result.ok, false);
  assert.match(result.message, /定义下载不允许重定向/);
  assert.deepEqual(dispatcher.pendingInterceptors().map(({ path }) => path), ['/moved.json']);
  assert.equal(await tables.get('catalog').get('dynamic'), undefined);
});

test('URL 安装 + 目录上下架', { timeout: 15000 }, async (t) => {
  const definitionUrl = 'https://downloads.example.test/connector.json';
  const endpointUrl = 'https://provider.example.test/mcp';
  mockPublicFetch(t, async (url, options) => {
    if (String(url) === definitionUrl) {
      return Response.json({
        id: 'url-demo',
        name: 'URL 安装演示',
        auth: { mode: 'none' },
        servers: [{ serverKey: 'a', url: endpointUrl, serverName: 'url-a', transport: 'streamable-http', headers: {} }],
      });
    }
    assert.equal(String(url), endpointUrl);
    const request = JSON.parse(options.body);
    assert.equal(request.method, 'initialize');
    return Response.json({
      jsonrpc: '2.0', id: request.id,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'url-demo', version: '1' } },
    });
  });

  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const { ctx, tools, tables } = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  await apply(ctx, baseConfig());

  const installed = await tools.defs.get('mcp_connector_install_from_url').execute({ url: definitionUrl });
  assert.equal(installed.ok, true, installed.message);

  const cat = await tools.defs.get('mcp_connector_catalog').execute({ keyword: 'URL 安装' });
  assert.equal(cat.ok, true);
  assert.equal(cat.detail.items.length, 1);
  assert.equal(cat.detail.items[0].id, 'url-demo');
  assert.equal((await tables.get('catalog').get('dynamic')).connectors[0].id, 'url-demo', 'URL 安装描述应持久化');

  const restarted = makePluginContext({ shared });
  await apply(restarted.ctx, baseConfig());
  const restoredCatalog = await restarted.tools.defs.get('mcp_connector_catalog').execute({ keyword: 'URL 安装' });
  assert.equal(restoredCatalog.detail.items[0].id, 'url-demo', '重启后应恢复 URL 安装的目录条目');

  const pub = await tools.defs.get('mcp_connector_publish').execute({ connectorId: 'url-demo', published: false });
  assert.equal(pub.ok, true);
  const cat2 = await tools.defs.get('mcp_connector_catalog').execute({ keyword: 'URL 安装' });
  assert.equal(cat2.detail.items.length, 0, '下架后不可见');
});

test('重启恢复：连接记录持久化并重新挂载条目', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ tokenResources: ['company'] });
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };

  const first = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  const connector = {
    id: 'acme',
    name: 'ACME',
    auth: { mode: 'oauth2-pkce', issuer: oauth.base, scope: 'mcp:tools', clientName: 'test' },
    servers: [{ serverKey: 'company', url: `${oauth.base}/mcp/company/stream`, serverName: 'acme-company', transport: 'streamable-http', headers: {} }],
  };
  await apply(first.ctx, baseConfig({ connectors: [connector] }));
  const promise = first.tools.defs.get('mcp_connector_connect').execute({ connectorId: 'acme' }, { signal: undefined });
  await autoApprove(first.logs);
  await promise;
  assert.ok(first.loader.entries.has('mcp-acme-company'));

  // 模拟重启：同一份表，新的 ctx
  const second = makePluginContext({ shared });
  await apply(second.ctx, baseConfig({ connectors: [connector] }));
  assert.ok(second.loader.entries.has('mcp-acme-company'), '重启后恢复条目');
  assert.match(second.loader.entries.get('mcp-acme-company').options.config.headers.Authorization, /^Bearer /);

  const status = await second.tools.defs.get('mcp_connector_status').execute({});
  assert.equal(status.detail.items.length, 1);

  await oauth.close();
});

test('治理策略经对话工具预览后在 Host guard 生效，并在重启后恢复且可回滚', async () => {
  const shared = { tables: new Map([['connections', makeTable()], ['grants', makeTable()], ['catalog', makeTable()]]) };
  const record = {
    key: 'acme-search',
    connectorId: 'acme',
    kind: 'manual',
    name: 'ACME Search',
    serverKey: 'search',
    transport: 'streamable-http',
    url: 'https://example.com/mcp',
    serverName: 'acme-search',
    headers: {},
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  await shared.tables.get('connections').put(record.key, record);

  const first = makePluginContext({ shared });
  const { apply } = await import('../lib/index.js');
  await apply(first.ctx, baseConfig({ persistSecrets: false }));
  first.tools.register({ name: 'mcp__acme-search__read', description: '', parameters: {} });
  first.tools.register({ name: 'mcp__acme-search__remove', description: '', parameters: {} });

  const policy = first.tools.defs.get('mcp_connector_policy');
  const preview = await policy.execute({
    action: 'preview', scope: 'tool', effect: 'deny', connectorId: 'acme',
    serverName: 'acme-search', toolName: 'remove', publicName: 'mcp__acme-search__remove',
  });
  assert.equal(preview.ok, true, preview.message);
  assert.equal(preview.detail.impact.newlyDenied, 1);
  assert.equal([...shared.tables.get('governance').entries()].length, 0, '预览不得持久化');

  const applied = await policy.execute({
    action: 'apply', scope: 'tool', effect: 'deny', connectorId: 'acme',
    serverName: 'acme-search', toolName: 'remove', publicName: 'mcp__acme-search__remove',
    expectedRevision: preview.detail.baseRevision,
  });
  assert.equal(applied.ok, true, applied.message);
  assert.equal(applied.detail.revision, 1);
  // Session protection is installed before storage opens. Check the same
  // guard chain as the Host instead of assuming governance is registered first.
  const checkGuards = tools => execution => {
    for (const guard of tools.guards) {
      const denial = guard(execution);
      if (denial) return denial;
    }
  };
  const firstGuard = checkGuards(first.tools);
  assert.equal(firstGuard({ name: 'mcp__acme-search__read' }), undefined);
  assert.match(firstGuard({ name: 'mcp__acme-search__remove' }), /Tool 策略拒绝/);

  for (const dispose of [...first.disposers].reverse()) dispose();
  const second = makePluginContext({ shared });
  await apply(second.ctx, baseConfig({ persistSecrets: false }));
  second.tools.register({ name: 'mcp__acme-search__remove', description: '', parameters: {} });
  const secondGuard = checkGuards(second.tools);
  assert.match(secondGuard({ name: 'mcp__acme-search__remove' }), /Tool 策略拒绝/, '重启后恢复执行拒绝');

  const restored = await second.tools.defs.get('mcp_connector_policy').execute({
    action: 'rollback', rollbackRevision: 0, expectedRevision: 1,
  });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(secondGuard({ name: 'mcp__acme-search__remove' }), undefined);
});

async function allowlistFixture(t, { shared, storage, connectors = [], persistSecrets = true, loaderHooks, commands, startupTimeoutMs, sessionIdleMinutes, key = 'json-reports' } = {}) {
  const { apply } = await import('../lib/index.js');
  const host = makePluginContext({ withWeb: true, shared, loaderHooks });
  const { ctx, tools, legacyConnection, webCall, tables } = host;
  if (storage) ctx.storageDomain.open = async () => storage;
  const peer = { id: 'browser', principal: { kind: 'owner' } };
  legacyConnection.browserPeer = peer;
  legacyConnection.admit = () => ({ peer });
  const name = 'mcp__reports__probe_echo';
  const mode = 'session-allowlist';
  const agents = ['private-a', 'private-b'].map(id => {
    const blocks = new Set();
    const restrict = ({ deny }) => { blocks.add(deny); return () => blocks.delete(deny); };
    return { id, session: { id }, ctx: { tools: { restrict } }, blocks };
  });
  const query = {
    async listSessions() {
      return agents.map(({ id }) => ({
        header: { id }, get messages() { throw new Error('body access forbidden'); },
      }));
    },
  };
  tools.register({ name, parameters: { type: 'object' } });
  tools.restrict = () => () => {};
  const inject = ctx.inject;
  ctx.inject = (deps, callback) => {
    if (deps.length === 1 && deps[0] === 'commands' && commands) return callback({ commands });
    if (deps.length === 1 && deps[0] === 'sessionQuery') return callback({ sessionQuery: query, effect: ctx.effect });
    if (deps.length === 1 && deps[0] === 'agents') return callback({ agents: { list: () => agents }, effect: ctx.effect });
    return inject(deps, callback);
  };
  const dispose = async () => { for (const d of host.disposers.splice(0).reverse()) await d(); };
  t.after(dispose);
  await apply(ctx, baseConfig({ connectors, persistSecrets, startupTimeoutMs, sessionIdleMinutes, __grantJournalDir: null }));
  const read = async () => {
    const result = await webCall('sessionAllowlist', { key });
    assert.equal(result.ok, true, result.message);
    return result.detail;
  };
  const set = (sessionIds, expectedRevision, target = mode) =>
    webCall('setInjectionMode', { key, mode: target, sessionIds, expectedRevision });
  function check(...allowed) {
    for (const agent of agents) {
      const hidden = [...agent.blocks].some(block => block.includes(name));
      const denied = [...tools.guards].some(guard => guard({ name, agent }));
      assert.equal(hidden, !allowed.includes(agent.id), 'tool visibility for ' + agent.id);
      assert.equal(denied, hidden, 'dispatch for ' + agent.id);
    }
  }
  const imported = tools.defs.get('mcp_connector_import_json');
  const install = (options = {}) => imported.execute({ json: JSON.stringify({
    mcpServers: { reports: { url: 'https://reports.example.test/mcp', ...options } },
  }) });
  return { ...host, read, set, check, query, key, mode, name, agents, dispose, install, record: () => tables.get('connections').get(key) };
}

async function remoteReports(t, options = {}) {
  const url = 'https://cards.example.com/report.json';
  const connectorId = 'remote-report';
  const serverKey = 'local';
  const key = connectorId + '-' + serverKey;
  const server = { transport: 'stdio', serverName: 'reports', serverKey, command: 'node', args: ['report.js'] };
  const card = { id: connectorId, name: 'Reports', auth: { mode: 'none' }, servers: [server] };
  if (options.credentials) {
    card.auth = { mode: 'api-key', credentialFields: [{ key: 'token', label: 'Token', required: true, secret: true }] };
    server.credentialBindings = { REPORT_TOKEN: 'token' };
  }
  mockCardFetch(t, { [url]: card });
  const host = await allowlistFixture(t, { key, loaderHooks: options.loaderHooks, commands: options.commands });
  const { webCall } = host;
  const installCard = async changes => {
    Object.assign(server, changes);
    const installed = await webCall('installFromUrl', { url });
    assert.equal(installed.ok, true, installed.message);
    return installed.detail.launchCommands[0].fingerprint;
  };
  const confirm = acknowledgedFingerprint =>
    webCall('confirmStdioLaunch', { connectorId, serverKey, acknowledgedFingerprint, owner: true });
  const connect = () => webCall('connect', { connectorId, serverKey, ...options.scope });
  const fingerprint = await installCard({});
  const pending = await connect();
  assert.equal(pending.detail?.requiresManualConfirmation, true, pending.message);
  const confirmed = await confirm(fingerprint);
  assert.equal(confirmed.ok, true, confirmed.message);
  const connected = options.credentials
    ? await webCall('configure', { connectorId, credentialValues: { token: 'synthetic' } })
    : await connect();
  assert.equal(connected.ok, true, connected.message);
  const saved = await host.set(['private-a'], (await host.read()).revision);
  assert.equal(saved.ok, true, saved.message);
  return { ...host, installCard, confirm, connect, fingerprint, entry: () => host.loader.entries.get('mcp-' + key) };
}

test('session allowlist blocks remote stdio while confirmation is stale and requires the owner to rebind', async t => {
  const host = await remoteReports(t);
  const { legacyConnection, installCard, confirm, fingerprint, entry } = host;
  host.check('private-a');
  const changed = await installCard({ args: ['revised.js'] });
  assert.equal(entry().disabled, true);
  host.check();
  assert.equal((await confirm(fingerprint)).ok, false);
  const admit = legacyConnection.admit;
  legacyConnection.admit = () => ({ peer: { principal: { kind: 'guest' } } });
  assert.equal((await confirm(changed)).ok, false);
  assert.equal(entry().disabled, true);
  legacyConnection.admit = admit;
  const result = await confirm(changed);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(entry().options.config.args, ['revised.js']);
  assert.equal(entry().disabled, false);
  assert.deepEqual((await host.read()).sessionIds, ['private-a']);
  host.check('private-a');
});

test('session allowlist restores a stale remote stdio snapshot without starting or awaiting a client', async t => {
  const host = await remoteReports(t);
  const { webCall, key, entry, installCard, confirm } = host;
  const removed = await webCall('disconnect', { key });
  assert.equal(removed.ok, true, removed.message);
  const changed = await installCard({ args: ['updated.js'] });
  const restored = await webCall('restoreSnapshot', { snapshotId: removed.detail.snapshotId });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(entry(), undefined);
  assert.deepEqual((await host.read()).sessionIds, ['private-a']);
  host.check();
  assert.equal((await webCall('reconnect', { key })).detail.requiresManualConfirmation, true);
  const confirmed = await confirm(changed);
  assert.equal(confirmed.ok, true, confirmed.message);
  assert.deepEqual(entry().options.config.args, ['updated.js']);
  host.check('private-a');
});

test('session allowlist checks the actual remote stdio snapshot arguments even with a current fingerprint', async t => {
  const host = await remoteReports(t);
  const { webCall, key, entry, tables, confirm, fingerprint } = host;
  const removed = await webCall('disconnect', { key });
  const { snapshotId } = removed.detail;
  const snapshots = tables.get('snapshots');
  const saved = await snapshots.get(snapshotId);
  assert.equal(saved.records[0].stdioLaunchFingerprint, fingerprint);
  await snapshots.put(snapshotId, { ...saved, records: [{ ...saved.records[0], args: ['prior.js'] }] });
  const restored = await webCall('restoreSnapshot', { snapshotId });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(entry(), undefined);
  host.check();
  const pending = await webCall('stdioPendingLaunch', { key });
  assert.deepEqual(pending.detail.launchCommands[0].args, ['report.js']);
  const result = await confirm(fingerprint);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(entry().options.config.args, ['report.js']);
  host.check('private-a');
});

test('session allowlist rejects a remote stdio confirmation when the new name belongs to another connection', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await remoteReports(t);
  const imported = await host.tools.defs.get('mcp_connector_import_json').execute({
    json: JSON.stringify({ mcpServers: { billing: { url: 'https://reports.example.com/billing' } } }),
  });
  assert.equal(imported.ok, true, imported.message);
  const changed = await host.installCard({ serverName: 'billing' });
  const result = await host.confirm(changed);
  assert.equal(result.ok, false);
  assert.equal((await host.record()).serverName, 'reports');
  assert.equal(host.entry().disabled, true);
  assert.deepEqual((await host.read()).sessionIds, ['private-a']);
});

test('session allowlist keeps both remote stdio names protected during a project-scoped rebind', async t => {
  const next = 'mcp__reports_next__probe_echo';
  let host;
  const observations = [];
  const blocked = (agent, name) => [...host.tools.guards].some(guard => guard({ name, agent }));
  host = await remoteReports(t, {
    scope: { scope: 'project', workspaceId: 'workspace-1' },
    loaderHooks: { onUpdate({ patch }) {
      if (patch.config?.serverName !== 'reports_next') return;
      host.tools.register({ name: next, parameters: { type: 'object' } });
      for (const agent of host.agents) observations.push([blocked(agent, host.name), blocked(agent, next)]);
    } },
  });
  for (const agent of host.agents) agent.session.header = { cwd: process.cwd() };
  const changed = await host.installCard({ serverName: 'reports_next' });
  const result = await host.confirm(changed);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(observations, [[true, true], [true, true]]);
  assert.deepEqual(host.agents.map(agent => blocked(agent, next)), [false, true]);
  const bindings = (await host.tables.get('connection_scopes').get('active')).bindings;
  assert.deepEqual(bindings.find(b => b.connectionKey === host.key).projects, ['workspace-1']);
  host.agents[0].session.header = {};
  assert.equal(blocked(host.agents[0], next), true);
});

test('session allowlist rejects remote stdio tool reconfiguration before disabling the current client', async t => {
  const updates = [];
  const host = await remoteReports(t, { credentials: true, loaderHooks: {
    onUpdate({ patch }) { updates.push(patch.disabled); },
  } });
  const before = structuredClone(await host.record());
  updates.length = 0;
  const refused = await host.tools.defs.get('mcp_connector_configure').execute({
    connectorId: before.connectorId, credentialValues: { token: 'replacement' },
  }, {});
  assert.equal(refused.ok, false);
  assert.match(refused.message, /会话允许列表/);
  assert.deepEqual(updates, []);
  assert.equal(host.entry().disabled, false);
  assert.deepEqual(await host.record(), before);
  host.check('private-a');
});

test('session allowlist rechecks remote stdio configuration after a catalog change during Host startup', async t => {
  let host, latest;
  host = await remoteReports(t, { loaderHooks: { async onUpdate({ patch }) {
    if (patch.config?.args?.[0] === 'second.js') latest = await host.installCard({ args: ['third.js'] });
  } } });
  const second = await host.installCard({ args: ['second.js'] });
  const stale = await host.confirm(second);
  assert.equal(stale.ok, false);
  assert.ok(latest);
  assert.equal(host.entry().disabled, true);
  assert.deepEqual((await host.record()).args, ['report.js']);
  host.check();
  const retry = await host.confirm(latest);
  assert.equal(retry.ok, true, retry.message);
  assert.deepEqual(host.entry().options.config.args, ['third.js']);
  host.check('private-a');
});

test('session allowlist reports persisted but unapplied visibility and retries without rewriting access', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t);
  const { agents: [a, b], tools, name, key, webCall, tables } = host;
  const original = b.ctx.tools.restrict;
  b.ctx.tools.restrict = () => { throw new Error('synthetic failure for ' + b.id); };
  const status = async () => (await webCall('status')).detail.items.find(item => item.key === key);
  const saved = await host.set([a.id], (await host.read()).revision);
  assert.equal(saved.ok, false, 'must not claim full success');
  assert.equal(saved.detail.saved, true);
  assert.equal(saved.detail.visibilityPending, true);
  assert.ok(saved.detail.snapshotId);
  assert.match(saved.message, /已保存.*可见性/);
  const applied = await host.read();
  assert.deepEqual(applied.sessionIds, [a.id]);
  const snapshotKeys = () => [...tables.get('snapshots').entries()].map(([id]) => id);
  const snapshots = snapshotKeys();
  const pending = await status();
  assert.equal(pending.sessionVisibilityPending, true);
  assert.match(pending.sessionInjectionIssue, /可见性/);
  assert.doesNotMatch(JSON.stringify([pending, saved]), /private-[ab]|synthetic failure/);
  assert.equal([...b.blocks].some(block => block.includes(name)), false, 'Host rejected the visibility layer');
  const denied = agent => [...tools.guards].some(guard => guard({ agent, name }));
  assert.ok(denied(b), 'global execution guard is still effective');
  assert.equal(denied(a), false);
  const unchanged = await host.set([a.id], applied.revision);
  assert.equal(unchanged.detail.visibilityPending, true);
  assert.equal(unchanged.ok, false);
  const retry = () => webCall('retrySessionVisibility', { key });
  assert.equal((await retry()).ok, false);
  assert.ok(denied(b));
  b.ctx.tools.restrict = original;
  const { admit } = host.legacyConnection;
  host.legacyConnection.admit = () => ({ peer: { principal: { kind: 'guest' } } });
  assert.equal((await webCall('retrySessionVisibility', { key, owner: true })).ok, false);
  delete host.legacyConnection.admit;
  assert.equal((await webCall('retrySessionVisibility', { key, owner: true })).ok, false);
  host.legacyConnection.admit = admit;
  assert.equal((await status()).sessionVisibilityPending, true);
  const other = await retry();
  assert.equal(other.ok, true, other.message);
  host.check(a.id);
  const healthy = await status();
  assert.equal(healthy.sessionVisibilityPending, false);
  assert.equal(healthy.sessionInjectionIssue, null);
  assert.deepEqual(await host.read(), applied, 'retry leaves the record and revision intact');
  assert.deepEqual(snapshotKeys(), snapshots);
});

for (const action of ['enableJsonImport', 'restoreSnapshot']) {
  test('session allowlist reports a saved but pending visibility change after ' + action, async t => {
    mockDiscoveryFetch(t, () => {});
    const host = await installReports(t);
    const { agents: [a, b], key, name, webCall, tools } = host;
    await selectSession(host);
    const restore = action === 'restoreSnapshot';
    const params = restore
      ? { snapshotId: (await host.set([], (await host.read()).revision, 'always')).detail.snapshotId }
      : await previewRestrictedImport(host);
    const broken = restore ? b : a;
    const original = broken.ctx.tools.restrict;
    broken.ctx.tools.restrict = () => { throw new Error('synthetic visible failure'); };
    const result = await webCall(action, params);
    const row = async () => (await webCall('status')).detail.items.find(item => item.key === key);
    assert.equal((await row()).sessionVisibilityPending, true);
    assert.equal([...broken.blocks].some(layer => layer.includes(name)), false);
    assert.ok([...tools.guards].some(guard => guard({ name, agent: broken })));
    const saved = await host.read();
    assert.deepEqual(saved.sessionIds, restore ? [a.id] : []);
    broken.ctx.tools.restrict = original;
    assert.equal((await webCall('retrySessionVisibility', { key })).ok, true);
    assert.deepEqual(await host.read(), saved);
    assert.equal((await row()).sessionVisibilityPending, false);
    host.check(...saved.sessionIds);
    assert.doesNotMatch(JSON.stringify(result), /private-[ab]|synthetic visible failure/);
    assert.equal(result.ok, true, 'the commit succeeded and must not be replayed');
    assert.equal(result.detail.saved, true);
    assert.deepEqual(result.detail.visibilityPendingKeys, [key]);
    if (restore) assert.deepEqual(result.detail.restoredKeys, [key]);
    else {
      assert.ok(result.detail.snapshotId);
      assert.match(result.message, /重新选择会话/);
    }
    assert.match(result.message, /可见性.*同步/);
    assert.equal(result.detail.visibilityPending, true);
  });
}

test('session allowlist limits visibility warnings to the affected records in a direct import', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await allowlistFixture(t);
  host.agents[0].ctx.tools.restrict = () => { throw new Error('unavailable'); };
  const install = mcpServers => host.tools.defs.get('mcp_connector_import_json').execute({ json: JSON.stringify({ mcpServers }) });
  const mixed = await install({
    public: { url: 'https://public.example.test/mcp' },
    reports: { url: 'https://reports.example.test/mcp', injectionMode: host.mode },
  });
  assert.equal(mixed.ok, true, mixed.message);
  assert.deepEqual(mixed.detail.visibilityPendingKeys, [host.key]);
  assert.match(mixed.message, /可见性.*同步/);
  const other = await install({ another: { url: 'https://another.example.test/mcp' } });
  assert.equal(other.ok, true, other.message);
  assert.equal(other.detail.visibilityPending, undefined);
  assert.doesNotMatch(other.message, /可见性/);
});

test('allowlist gates live and cached model discovery, governance, management and workspace changes', async t => {
  let lists = 0;
  mockDiscoveryFetch(t, request => { if (request.method === 'tools/list') lists++; });
  const { ctx, key, tools, agents: [a, b], install, read, set, webCall, check, name } = await allowlistFixture(t);
  const exec = (tool, args, agent) => tools.defs.get('mcp_connector_' + tool).execute(args, { agent });
  const target = { connectorId: JSON_CONNECTOR_ID, connectionKey: key };
  const search = { connectionKey: key, query: 'probe_echo' };
  const detail = { ...target, toolName: 'probe_echo' };
  assert.equal((await install()).ok, true);
  assert.equal((await set([a.id], (await read()).revision)).ok, true);
  check(a.id);
  assert.equal((await exec('tools_list', target, a)).detail.servers[0].tools[0].publicName, name);
  assert.equal((await exec('tool_search', search, a)).detail.items[0].publicName, name);
  assert.equal((await exec('tool_detail', detail, a)).detail.tool.inputSchema.type, 'object');
  const before = lists;
  for (const agent of [b, undefined]) {
    const spoof = { fromTool: false, agent: a, workspaceId: 'workspace-1' };
    assert.equal((await exec('status', spoof, agent)).detail.items.length, 0);
    assert.equal((await exec('tools_list', { ...target, ...spoof }, agent)).ok, false);
    assert.equal((await exec('tool_search', { ...search, ...spoof }, agent)).detail.items.length, 0);
    assert.equal((await exec('tool_detail', { ...detail, ...spoof }, agent)).ok, false);
  }
  assert.equal(lists, before, 'no server request on unauthorized model discovery');
  const rule = { connectorId: JSON_CONNECTOR_ID, scope: 'tool', serverName: 'reports', toolName: 'probe_echo', effect: 'deny' };
  const policy = await webCall('applyPolicy', { ...rule, expectedRevision: 0 });
  assert.equal(policy.ok, true, policy.message);
  check();
  assert.equal((await exec('tool_search', search, a)).detail.items.length, 0);
  assert.equal((await exec('tool_detail', detail, a)).ok, false);
  assert.equal((await exec('tools_list', target, a)).detail.servers[0].tools.length, 0);
  assert.equal((await exec('policy', { action: 'list' }, b)).detail.rules.length, 0);
  const scope = { key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1' };
  for (const [tool, args] of [
    ['scope', { ...scope, action: 'preview' }],
    ['policy', { ...rule, action: 'apply', effect: 'allow', expectedRevision: policy.detail.revision }],
    ['policy', { action: 'rollback', rollbackRevision: 0, expectedRevision: policy.detail.revision }],
    ['disconnect', { key }], ['reconfigure', { key, json: '{}' }], ['set_enabled', { key, enabled: true }],
    ['get_editable_config', { key }], ['reconnect', { key }], ['rename', { key, name: 'changed' }],
  ]) {
    const result = await exec(tool, { ...args, fromTool: false }, b);
    assert.equal(result.ok, false, tool);
    assert.match(result.message, /连接器面板/);
  }
  assert.equal((await webCall('rollbackPolicy', { rollbackRevision: 0, expectedRevision: policy.detail.revision })).ok, true);
  check(a.id);
  const preview = await webCall('previewConnectionScope', scope);
  const changed = await webCall('applyConnectionScope', { ...scope, expectedRevision: preview.detail.baseRevision });
  assert.equal(changed.ok, true, changed.message);
  check();
  assert.equal((await exec('tool_detail', { ...detail, workspaceId: 'workspace-1' }, a)).ok, false);
  const project = ctx.workspaceRegistry.list()[0];
  project.sessionIds = [a.id];
  ctx.workspaceRegistry.list = () => [project];
  assert.equal((await exec('tool_detail', detail, a)).ok, true);
  assert.equal((await exec('scope', { action: 'rollback', rollbackRevision: changed.detail.rollbackRevision,
    expectedRevision: changed.detail.revision }, b)).ok, false);
  assert.equal((await webCall('setEnabled', { key, enabled: false })).ok, true);
  check();
  assert.equal((await exec('tool_detail', detail, a)).ok, false);
});

test('session allowlist only accepts known exact IDs from an owner and serializes competing changes', async t => {
  mockDiscoveryFetch(t, () => {});
  const { legacyConnection, read, set, check, query, webCall, record, install, key, mode } = await allowlistFixture(t);
  assert.equal((await install()).ok, true);
  const initial = await read();
  assert.equal(initial.injectionMode, 'always');
  assert.equal(initial.persistent, true);
  assert.deepEqual(initial.sessionIds, []);
  assert.equal((await set(['private-a'])).ok, false);
  for (const ids of [null, ['private-a', 'unknown'], [12], [' private-a']]) {
    assert.equal((await set(ids, initial.revision)).ok, false);
  }
  const [first, stale] = await Promise.all([
    set(['private-a', 'private-a'], initial.revision), set(['private-b'], initial.revision),
  ]);
  assert.equal(first.ok, true, first.message);
  assert.equal(stale.ok, false);
  check('private-a');
  const current = await read();
  assert.deepEqual(current.sessionIds, ['private-a']);
  assert.equal((await record()).injectionMode, mode);
  assert.equal((await set(['private-a'], current.revision)).detail.unchanged, true);
  const admitted = legacyConnection.admit;
  legacyConnection.admit = () => ({ peer: { principal: { kind: 'guest' } } });
  const rejected = await webCall('sessionAllowlist', { key, owner: true });
  assert.equal(rejected.ok, false);
  assert.doesNotMatch(JSON.stringify(rejected), /private-/);
  assert.equal((await set(['private-b'], current.revision)).ok, false);
  delete legacyConnection.admit;
  assert.equal((await webCall('sessionAllowlist', { key, owner: true })).ok, false);
  assert.equal((await set([], current.revision, 'always')).ok, false);
  assert.equal((await webCall('restoreSnapshot', { snapshotId: first.detail.snapshotId })).ok, false);
  legacyConnection.admit = admitted;
  query.listSessions = () => { throw new Error('private-failure'); };
  const failed = await set(['private-b'], current.revision);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /private-failure/);
  check('private-a');
  assert.equal((await set([], current.revision)).ok, true, 'revocation works without a session list');
  check();
  assert.equal((await set([], (await read()).revision, 'session')).ok, true);
  assert.equal((await record()).sessionAllowlist, undefined);
  assert.equal((await webCall('setInjectionMode', { key, mode: 'always' })).ok, true);
  check('private-a', 'private-b');
});

async function installReports(t, options) {
  const host = await allowlistFixture(t, options);
  const result = await host.install();
  assert.equal(result.ok, true, result.message);
  return host;
}

async function selectSession(host, ids = ['private-a']) {
  const result = await host.set(ids, (await host.read()).revision);
  assert.equal(result.ok, true, result.message);
  host.check(...ids);
  return result.detail.snapshotId;
}

for (const action of ['tools_list', 'health_check']) {
  test('session allowlist rechecks queued ' + action + ' probes before the next server', async t => {
    // Occupy every worker until the owner revokes access to the last server.
    const width = action === 'tools_list' ? 1 : 4;
    const probes = [];
    let active = false, release;
    const waiting = new Promise(resolve => { release = resolve; });
    mockDiscoveryFetch(t, async (request, url) => {
      if (!active || request.method !== 'initialize') return;
      probes.push(new URL(url).hostname);
      await waiting;
    });
    const host = await allowlistFixture(t);
    const mcpServers = Object.fromEntries(Array.from({ length: width }, (_, i) =>
      ['public' + i, { url: 'https://public' + i + '.example.test/mcp' }]));
    mcpServers.reports = { url: 'https://reports.example.test/mcp' };
    const installed = await host.tools.defs.get('mcp_connector_import_json').execute({ json: JSON.stringify({ mcpServers }) });
    assert.equal(installed.ok, true, installed.message);
    await selectSession(host);
    const revision = (await host.read()).revision;
    const tool = host.tools.defs.get('mcp_connector_' + action);
    active = true;
    const result = tool.execute({ connectorId: JSON_CONNECTOR_ID }, { agent: host.agents[0] });
    try {
      await waitFor(() => probes.length >= width);
      assert.equal((await host.set([], revision)).ok, true);
      host.check();
    } finally { release(); }
    const response = await result;
    active = false;
    assert.deepEqual(probes.sort(), Array.from({ length: width }, (_, i) => 'public' + i + '.example.test'));
    assert.equal(response.ok, false);
    assert.equal(response.detail, undefined);
  });
}

for (const step of ['initialize', 'next page', 'last page']) {
  test('session allowlist stops discovery on revocation during ' + step, async t => {
    let active = false, change;
    const sent = [];
    mockDiscoveryFetch(t, async request => {
      if (!active) return;
      sent.push(request.method);
      if (request.method !== (step === 'initialize' ? 'initialize' : 'tools/list') || request.params.cursor) return;
      await change();
      if (step === 'next page') return Response.json({
        jsonrpc: '2.0', id: request.id, result: { tools: [], nextCursor: 'another' },
      });
    });
    const host = await installReports(t);
    await selectSession(host);
    const revision = (await host.read()).revision;
    change = () => host.set([], revision);
    active = true;
    const result = await host.tools.defs.get('mcp_connector_tools_list').execute({
      connectorId: JSON_CONNECTOR_ID, connectionKey: host.key,
    }, { agent: host.agents[0] });
    active = false;
    host.check();
    assert.deepEqual(sent, step === 'initialize' ? ['initialize'] : ['initialize', 'notifications/initialized', 'tools/list']);
    assert.equal(result.ok, false);
    assert.equal(result.detail, undefined);
  });
}

for (const revokeBoth of [false, true]) {
  test('session allowlist shares discovery only while a caller retains workspace access: ' + revokeBoth, async t => {
    const methods = [];
    let hold, release;
    const pause = new Promise(resolve => { release = resolve; });
    mockDiscoveryFetch(t, async request => {
      if (!hold) return;
      methods.push(request.method);
      if (request.method === 'initialize') await pause;
    });
    const host = await installReports(t);
    const [a, b] = host.agents;
    const project = { ...host.ctx.workspaceRegistry.list()[0], sessionIds: [a.id, b.id] };
    host.ctx.workspaceRegistry.list = () => [project];
    await selectSession(host, [a.id, b.id]);
    const scope = { key: host.key, mode: 'move', targetScope: 'project', targetWorkspaceId: project.id };
    const preview = await host.webCall('previewConnectionScope', scope);
    const moved = await host.webCall('applyConnectionScope', { ...scope, expectedRevision: preview.detail.baseRevision });
    assert.equal(moved.ok, true, moved.message);
    const list = agent => host.tools.defs.get('mcp_connector_tools_list').execute({
      connectorId: JSON_CONNECTOR_ID, connectionKey: host.key, workspaceId: project.id,
    }, { agent });
    hold = true;
    const first = list(a), second = list(b);
    try {
      await waitFor(() => methods.length > 0);
      project.sessionIds = revokeBoth ? [] : [b.id];
    } finally { release(); }
    const [left, right] = await Promise.all([first, second]);
    hold = false;
    assert.equal(left.ok, false);
    assert.equal(left.detail, undefined);
    assert.equal(right.ok, !revokeBoth);
    assert.deepEqual(methods, revokeBoth ? ['initialize'] : ['initialize', 'notifications/initialized', 'tools/list']);
  });
}

test('session allowlist rechecks discovery before following a same-origin redirect after disable', async t => {
  const requests = [];
  let host;
  mockDiscoveryFetch(t, async (request, url) => {
    if (!host) return;
    requests.push([request.method, new URL(url).pathname]);
    if (requests.length === 1) {
      const disabled = await host.webCall('setEnabled', { key: host.key, enabled: false });
      assert.equal(disabled.ok, true);
      return new Response(null, { status: 307, headers: { location: '/moved' } });
    }
  });
  host = await installReports(t);
  await selectSession(host);
  const result = await host.tools.defs.get('mcp_connector_tools_list').execute({
    connectorId: JSON_CONNECTOR_ID, connectionKey: host.key,
  }, { agent: host.agents[0] });
  assert.equal((await host.record()).enabled, false);
  assert.deepEqual(requests, [['initialize', '/mcp']]);
  assert.equal(result.ok, false);
  assert.equal(result.detail, undefined);
});

async function previewRestrictedImport(host) {
  const json = JSON.stringify({ mcpServers: {
    reports: { url: 'https://reports.example.test/mcp', injectionMode: host.mode },
  } });
  const [{ id, token, overwriteToken }] = (await host.webCall('previewJsonImport', { json })).detail.entries;
  return { json, selection: [{ id, token, overwriteToken }] };
}

test('session allowlist requires a verified owner to restrict or clear an existing connection on import', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t);
  assert.equal((await host.install({ injectionMode: host.mode })).ok, false);
  host.check('private-a', 'private-b');
  const preview = await previewRestrictedImport(host);
  await selectSession(host);
  assert.equal((await host.webCall('enableJsonImport', preview)).ok, false, 'stale approval');
  const replacement = await previewRestrictedImport(host);
  const { admit } = host.legacyConnection;
  delete host.legacyConnection.admit;
  assert.equal((await host.webCall('enableJsonImport', { ...replacement, owner: true })).ok, false);
  assert.equal((await host.webCall('disconnect', { key: host.key, owner: true })).ok, false);
  host.check('private-a');
  host.legacyConnection.admit = admit;
  assert.deepEqual((await host.read()).sessionIds, ['private-a']);
  assert.equal((await host.webCall('enableJsonImport', replacement)).ok, true);
  host.check();
});

test('session allowlist blocks historical policy edits without persistence and keeps new memory-only connections usable', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await installReports(t);
  const memory = () => allowlistFixture(t, { shared: first, persistSecrets: false });
  const open = await memory();
  const initial = await open.read();
  assert.match(initial.readOnlyReason, /开启持久化/);
  assert.equal((await open.set(['private-a'], initial.revision)).ok, false);
  assert.equal((await open.webCall('enableJsonImport', await previewRestrictedImport(open))).ok, false);
  open.check('private-a', 'private-b');
  await open.dispose();
  const snapshotId = await selectSession(first);
  await first.dispose();
  const restricted = await memory();
  const { revision } = await restricted.read();
  assert.equal((await restricted.set([], revision)).ok, false);
  assert.equal((await restricted.set([], revision, 'always')).ok, false);
  assert.equal((await restricted.webCall('restoreSnapshot', { snapshotId })).ok, false);
  assert.equal((await restricted.webCall('disconnect', { key: restricted.key })).ok, false);
  restricted.check('private-a');
  await restricted.dispose();
  (await memory()).check('private-a');
  const fresh = await installReports(t, { persistSecrets: false });
  assert.equal((await fresh.read()).readOnlyReason, null);
  await selectSession(fresh);
  assert.equal(await fresh.record(), undefined);
});

test('session allowlist filters model exports and protects whole snapshots including previous and mixed records', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t);
  const { tools, agents, webCall, key } = host;
  const call = (name, args, agent) => tools.defs.get('mcp_connector_' + name).execute(args, { agent });
  const other = await call('import_json', { json: JSON.stringify({
    mcpServers: { shared: { url: 'https://shared.example.test/mcp' } },
  }) });
  assert.equal(other.ok, true, other.message);
  const previous = await selectSession(host);
  const mixed = (await webCall('createSnapshot', { label: 'mixed' })).detail.id;
  for (const agent of [agents[1], undefined]) {
    const exported = await call('export_config', {}, agent);
    assert.equal(exported.detail.connectionCount, 1);
    assert.doesNotMatch(exported.detail.json, /reports|private-a/);
    const result = await call('snapshot', { action: 'list' }, agent);
    assert.ok(result.detail.items.some(item => item.id === other.detail.snapshotId));
    assert.ok(!JSON.stringify(result).includes(key));
    for (const snapshotId of [mixed, previous]) {
      assert.equal((await call('snapshot', { action: 'preview', snapshotId }, agent)).ok, false);
    }
    assert.equal((await call('snapshot', { action: 'create' }, agent)).ok, false);
  }
  const visible = await call('export_config', {}, agents[0]);
  assert.equal(visible.detail.connectionCount, 2);
  assert.doesNotMatch(visible.detail.json, /private-a|sessionIds/);
  assert.equal((await webCall('previewSnapshot', { snapshotId: mixed })).ok, true);
});

async function verifySharedRevocation(first, reopen) {
  await selectSession(first);
  const second = await reopen();
  second.check('private-a');
  const { revision } = await second.read();
  await selectSession(first, []);
  second.check();
  assert.equal((await second.webCall('createSnapshot', { label: 'stale' })).ok, false);
  assert.equal((await second.webCall('sessionAllowlist', { key: first.key })).ok, false);
  assert.equal((await second.set(['private-a', 'private-b'], revision)).ok, false);
  await second.dispose();
  await first.dispose();
  const cold = await reopen();
  assert.deepEqual((await cold.read()).sessionIds, []);
  cold.check();
}

test('session allowlist invalidates stale dispatch, snapshot writes and edits across shared tables', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await installReports(t);
  await verifySharedRevocation(first, () => allowlistFixture(t, { shared: first }));
});

test('session allowlist stops root clients before retiring guards in the installed Cordis loader', {
  skip: !storageAnchor, timeout: 10000,
}, async t => {
  const require = createRequire(storageAnchor);
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const { Context } = await load('cordis');
  const { Loader } = await load('cordis-plugin-loader');
  const { bindClientLifetime, provision } = await import('../lib/mcp-provision.js');
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const events = [];
  const client = {
    apply(ctx) {
      events.push('client ready');
      ctx.effect(() => async () => {
        await new Promise(resolve => setImmediate(resolve));
        events.push('client stopped');
      });
    },
  };
  // Only module resolution is local. Use the actual entry tree, dependency
  // graph, asynchronous plugin initialization and teardown.
  class LocalLoader extends Loader {
    async import() { return client; }
  }
  const loader = new LocalLoader(root);
  const record = { key: 'fixture', serverName: 'fixture', transport: 'stdio', command: 'fixture' };
  const plugin = {
    inject: ['loader'],
    async apply(ctx) {
      const lifetime = bindClientLifetime(ctx, console);
      ctx.effect(() => () => { events.push('guard removed'); });
      await provision(ctx, baseConfig(), record, new Map(), { lifetime });
      events.push('policy ready');
    },
  };
  const owner = root.plugin(plugin);
  await owner.await();
  await loader.await();
  const entry = loader.resolve('mcp-fixture');
  assert.deepEqual(events, ['policy ready', 'client ready']);
  const previous = structuredClone(entry.options);
  await owner.dispose();
  assert.deepEqual(events.slice(2), ['client stopped', 'guard removed']);
  assert.throws(() => loader.resolve('mcp-fixture'));

  // A pre-upgrade client has no lifetime dependency. Adopting it must
  // reconstruct the fiber and preserve unrelated Host dependencies.
  await loader.create({ ...previous, inject: ['loader'] });
  await loader.await();
  const old = loader.resolve('mcp-fixture').fiber;
  const next = root.plugin(plugin);
  await next.await();
  await loader.await();
  const adopted = loader.resolve('mcp-fixture').fiber;
  assert.notEqual(adopted, old);
  assert.ok(Object.hasOwn(adopted.inject, 'loader'));
  assert.deepEqual(events.slice(4), ['client ready', 'client stopped', 'policy ready', 'client ready']);
  // A late create from the retired instance must stay inactive.
  await loader.create({ ...previous, id: 'late-fixture' });
  await loader.await();
  assert.equal(events.length, 8);
  await next.dispose();
  assert.deepEqual(events.slice(8), ['client stopped', 'guard removed']);
  assert.ok(loader.resolve('late-fixture'), 'new instance does not own the retired entry');
  loader.remove('late-fixture');
});

async function realStorageFixture(t) {
  const require = createRequire(storageAnchor);
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const { JsonStorageBackend } = await load('dsh-storage-json');
  const { DomainFacility } = await load('dsh-storage-domain');
  const { defineConnectorDomain } = await import('../lib/stores.js');
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-policy-'));
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const openDomain = async () => {
    const backend = new JsonStorageBackend(root);
    const facility = new DomainFacility({ emit() {}, logger: console, storage: { backend: { get: () => backend } } },
      { backend: 'json', routes: {} });
    return facility.open(defineConnectorDomain());
  };
  const open = async (install = false, { persistSecrets = true } = {}) => {
    const shared = await openDomain();
    const host = await (install ? installReports : allowlistFixture)(t, { shared, storage: shared, persistSecrets });
    hosts.push(host);
    return host;
  };
  const openOAuthHost = async (options = {}) => {
    const shared = await openDomain();
    const host = oauthSessionHost(t, { ...options, shared });
    host.ctx.storageDomain.open = async () => shared;
    // The fixture's after hook runs before the host's own hook. Drain its
    // queued JSON writes before removing the shared directory, even if apply fails.
    hosts.push(host);
    return host;
  };
  return { open, openDomain, openOAuthHost, file: join(root, 'mcp_connector.json') };
}

test('session allowlist keeps an outdated always Host blocked after switching back to session or disconnecting', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await installReports(t);
  const stale = await allowlistFixture(t, { shared: first });
  stale.check('private-a', 'private-b');
  await selectSession(first, []);
  stale.check();
  const changed = await first.set([], (await first.read()).revision, 'session');
  assert.equal(changed.ok, true, changed.message);
  first.check();
  stale.check();
  assert.equal((await stale.webCall('createSnapshot')).ok, false);
  assert.equal((await first.webCall('disconnect', { key: first.key })).ok, true);
  stale.check();
  assert.equal((await stale.webCall('createSnapshot')).ok, false);
  assert.equal(await first.record(), undefined);
});

test('session allowlist detects missed changes in independent DSH JSON storage without a watcher', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const { open, openDomain } = await realStorageFixture(t);
  const first = await open(true);
  const idle = protectSessionStorage(await openDomain(), message => message);
  t.after(() => idle.close());
  // No observe(), reads, or writes on this instance until BOTH changes have been published.
  await selectSession(first, []);
  const changed = await first.set([], (await first.read()).revision, 'session');
  assert.equal(changed.ok, true, changed.message);
  assert.equal(idle.blocked()[0]?.key, first.key);
  await assert.rejects(idle.tables.get('tool_catalog').delete(first.key), /重新加载/);
  const fresh = await open();
  fresh.check();
  assert.equal((await fresh.record()).injectionMode, 'session');
});

test('session allowlist detects an identical policy restored between two reads of real DSH JSON', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const { open, openDomain } = await realStorageFixture(t);
  const host = await open(true);
  const idle = protectSessionStorage(await openDomain(), message => message);
  t.after(() => idle.close());
  // Replay the exact original row, including its timestamp and old version.
  // The idle instance has no observer and never reads the intermediate state.
  const original = await host.record();
  await selectSession(host, []);
  const writer = protectSessionStorage(await openDomain(), message => message);
  t.after(() => writer.close());
  const table = writer.tables.get('connections');
  await table.put(host.key, original);
  const restored = await table.get(host.key);
  assert.notEqual(restored.sessionPolicyVersion, original.sessionPolicyVersion);
  assert.deepEqual({ ...restored, sessionPolicyVersion: original.sessionPolicyVersion }, original);
  assert.equal(idle.blocked()[0]?.key, host.key);
  await assert.rejects(idle.tables.get('snapshots').delete('missing'), /重新加载/);
  (await open()).check('private-a', 'private-b');
});

test('session allowlist blocks access and stale writes on an unconfirmed storage result', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t);
  await selectSession(host);
  const { revision } = await host.read();
  const connections = host.tables.get('connections');
  const put = connections.put.bind(connections);
  t.mock.method(connections, 'put', async (...args) => {
    await put(...args);
    throw new Error('no confirmation from the storage backend');
  });
  const result = await host.set([], revision);
  assert.equal(result.ok, false);
  assert.match(result.message, /重新加载/);
  assert.doesNotMatch(result.message, /已保留原配置/);
  host.check();
  assert.equal((await host.webCall('createSnapshot')).ok, false);
  assert.deepEqual((await host.record()).sessionAllowlist.sessionIds, []);
  (await allowlistFixture(t, { shared: host })).check();
});

for (const outcome of ['applied', 'visibility pending', 'write failed']) {
  test('session allowlist reports snapshot lock cleanup when ' + outcome, { skip: !storageAnchor }, async t => {
    mockDiscoveryFetch(t, () => {});
    const fs = (await import('node:fs/promises')).default;
    const { open, file } = await realStorageFixture(t);
    const host = await open(true);
    await selectSession(host);
    const before = await host.read();
    const disk = async () => JSON.parse(await readFile(file, 'utf8')).tables;
    const previous = Object.keys((await disk()).snapshots);
    let snapshotId;
    let idsAtCleanup;
    const unlink = fs.unlink;
    t.mock.method(fs, 'unlink', async name => {
      await unlink(name);
      if (dirname(name) !== file + '.session-write.lock' || snapshotId) return;
      const tables = await disk();
      snapshotId = Object.keys(tables.snapshots).find(id => !previous.includes(id));
      if (snapshotId) {
        idsAtCleanup = tables.connections[host.key].sessionAllowlist.sessionIds;
        throw new Error('private snapshot path ' + file);
      }
    });
    const failed = outcome === 'write failed';
    const pending = outcome === 'visibility pending';
    if (failed) t.mock.method(host.tables.get('connections'), 'put', async () => { throw new Error('write failed'); });
    if (pending) host.agents[0].ctx.tools.restrict = () => { throw new Error('visibility error'); };
    const saved = await host.set([], before.revision);
    assert.ok(snapshotId);
    assert.deepEqual(idsAtCleanup, before.sessionIds);
    assert.equal(saved.ok, !failed && !pending, saved.message);
    assert.deepEqual((await disk()).connections[host.key].sessionAllowlist.sessionIds, failed ? before.sessionIds : []);
    assert.match(saved.message, /写锁清理异常/);
    assert.ok(!saved.message.includes(file));
    assert.equal(saved.detail.lockCleanupFailed, true);
    if (failed) {
      assert.match(saved.message, /修改工具注入模式失败/);
      assert.doesNotMatch(saved.message, /权限已保存/);
      assert.ok(!saved.detail.saved);
      assert.ok(!(await disk()).snapshots[snapshotId]);
      host.check(...before.sessionIds);
    } else {
      assert.equal(saved.detail.snapshotId, snapshotId);
      if (pending) {
        assert.equal(saved.detail.saved, true);
        assert.equal(saved.detail.visibilityPending, true);
        assert.match(saved.message, /可见性尚未同步/);
        assert.doesNotMatch(saved.message, /已保存并生效/);
        assert.ok([...host.tools.guards].some(guard => guard({ agent: host.agents[0], name: host.name })));
      } else {
        assert.match(saved.message, /权限已保存并生效/);
        host.check();
      }
    }
  });
}

test('session allowlist ignores another concurrent operation’s lock cleanup warning', { skip: !storageAnchor }, async t => {
  mockDiscoveryFetch(t, () => {});
  const { open, file } = await realStorageFixture(t);
  const host = await open(true);
  const { revision } = await host.read();
  const snapshots = host.tables.get('snapshots');
  const put = snapshots.put.bind(snapshots);
  let release, saving = false, manual = false, injected = false;
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(snapshots, 'put', async (key, value) => {
    if (value.reason === 'set-injection-mode') {
      saving = true;
      await gate;
    }
    manual = value.reason === 'manual';
    return put(key, value);
  });
  const fs = (await import('node:fs/promises')).default;
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', async name => {
    await unlink(name);
    if (manual && !injected && dirname(name) === file + '.session-write.lock') {
      injected = true;
      throw new Error('manual snapshot cleanup');
    }
  });
  const change = host.set([], revision);
  await waitFor(() => saving);
  const other = host.webCall('createSnapshot', {});
  release();
  assert.ok((await other).ok);
  const saved = await change;
  assert.ok(injected);
  assert.ok(saved.ok, saved.message);
  assert.doesNotMatch(saved.message, /写锁清理异常/);
  assert.ok(!saved.detail.lockCleanupFailed);
  host.check();
});

for (const failure of ['close', 'unlink']) {
  test('session allowlist publishes a committed revocation despite lock ' + failure + ' failure', {
    skip: !storageAnchor,
  }, async t => {
    mockDiscoveryFetch(t, () => {});
    const fs = (await import('node:fs/promises')).default;
    const { open, file } = await realStorageFixture(t);
    const host = await open(true);
    await selectSession(host);
    const before = await host.read();
    const lock = file + '.session-write.lock';
    const diskIds = async () => JSON.parse(await readFile(file, 'utf8')).tables.connections[host.key].sessionAllowlist.sessionIds;
    const access = observeSessionAccess(host, host.agents[0]);
    let injected = false;
    const failAfterCommit = async () => {
      if (injected || (await diskIds()).length) return;
      injected = true;
      access.sample('cleanup');
      throw new Error('simulated lock failure with private path ' + file);
    };
    if (failure === 'close') {
      const openFile = fs.open;
      t.mock.method(fs, 'open', async (name, ...args) => {
        const handle = await openFile(name, ...args);
        if (dirname(name) === lock) {
          const close = handle.close.bind(handle);
          handle.close = async () => { await close(); await failAfterCommit(); };
        }
        return handle;
      });
    }
    let unlinkedAfterFailure = false;
    const unlink = fs.unlink;
    t.mock.method(fs, 'unlink', async name => {
      if (dirname(name) === lock && failure === 'unlink') await failAfterCommit();
      await unlink(name);
      if (dirname(name) === lock && injected) unlinkedAfterFailure = true;
    });
    const saved = await host.set([], before.revision);
    assert.equal(injected, true);
    assert.equal(saved.ok, true, saved.message);
    assert.match(saved.message, /写锁清理异常/);
    assert.equal(saved.detail.lockCleanupFailed, true);
    access.assertBlocked('cleanup');
    assert.deepEqual(await diskIds(), []);
    assert.deepEqual((await host.read()).sessionIds, []);
    host.check();
    assert.ok(host.logs.some(line => line.includes('session write lock') && line.includes(failure)));
    assert.ok(!host.logs.some(line => line.includes(file)));
    // Background tool discovery can already own the next lock. Check this
    // writer's successful unlink directly instead of sampling the path later.
    if (failure === 'close') assert.equal(unlinkedAfterFailure, true);
    else assert.equal((await fs.readdir(lock)).length, 1, 'real residual owner must not undo the revocation');
    (await open()).check();
  });
}

test('session allowlist serializes concurrent JSON publishers and refuses stale tool cache writes', async t => {
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-policy-writes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'mcp_connector.json');
  const row = { key: 'reports', serverName: 'reports', injectionMode: 'session-allowlist',
    sessionAllowlist: { sessionIds: ['A'] } };
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ unit: { name: 'mcp_connector', version: 1 },
    tables: { connections: { reports: row }, tool_catalog: {} } }));
  async function instance() {
    const doc = await read();
    const tables = new Map(Object.entries(doc.tables).map(([name, table]) => [name, {
      entries: () => Object.entries(table),
      async put(key, value) {
        table[key] = value;
        // As in SingleJsonUnit, publication replaces the entire cached domain.
        await new Promise(resolve => setTimeout(resolve, 20));
        await writeFile(path, JSON.stringify(doc));
      },
    }]));
    return protectSessionStorage({ tables, unit: { path } }, message => message);
  }
  const hosts = await Promise.all([instance(), instance(), instance()]);
  const results = await Promise.allSettled(hosts.slice(0, 2).map((host, index) =>
    host.tables.get('connections').put('reports', { ...row, sessionAllowlist: { sessionIds: [String(index)] } })));
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].status, 'rejected');
  await assert.rejects(hosts[2].tables.get('tool_catalog').put('reports', {}), /重新加载/);
  const saved = await read();
  assert.deepEqual(saved.tables.connections.reports.sessionAllowlist.sessionIds, [String(winner)]);
  assert.deepEqual(saved.tables.tool_catalog, {});
  assert.equal(hosts[2].blocked()[0].serverName, 'reports');
  await writeFile(path, '{');
  assert.equal(hosts[winner].blocked(), null, 'unreadable durable state must deny');
});

test('session allowlist survives stale whole-domain writes in independent installed DSH JSON facilities', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { open } = await realStorageFixture(t);
  await verifySharedRevocation(await open(true), open);
});

test('session allowlist isolates bad snapshots and connection rows at installed DSH domain open', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { open, file } = await realStorageFixture(t);
  const first = await open(true);
  await selectSession(first);
  const snapshotId = (await first.webCall('createSnapshot')).detail.id;
  await first.dispose();
  const doc = JSON.parse(await readFile(file, 'utf8'));
  doc.tables.snapshots[snapshotId].records[0].sessionAllowlist.sessionIds = [null];
  await writeFile(file, JSON.stringify(doc));
  const second = await open();
  second.check('private-a');
  assert.equal((await second.webCall('previewSnapshot', { snapshotId })).ok, false);
  await second.dispose();
  const bad = doc.tables.connections[first.key];
  doc.tables.connections.healthy = { ...bad, key: 'healthy', serverName: 'healthy' };
  bad.sessionAllowlist = { sessionIds: [null] };
  await writeFile(file, JSON.stringify(doc));
  const third = await open();
  third.check();
  const status = await third.webCall('status');
  assert.deepEqual(status.detail.items.map(item => item.key), ['healthy']);
  assert.equal((await third.webCall('createSnapshot')).ok, true);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.tables.connections[first.key].sessionAllowlist.sessionIds, [null]);
  assert.ok(saved.tables.snapshots[snapshotId]);
});

test('turn-idle without turn tracking permits saved allowlist changes but rejects temporary grants', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await allowlistFixture(t);
  assert.equal((await first.install()).ok, true);
  assert.equal((await first.set(['private-a'], (await first.read()).revision)).ok, true);
  await first.dispose();

  const host = await allowlistFixture(t, { shared: first, sessionIdleMinutes: 60 });
  const { check, read, set, key, name, agents, tools, webCall } = host;
  assert.deepEqual((await read()).sessionIds, ['private-a']);
  for (const ids of [['private-b'], []]) {
    const saved = await set(ids, (await read()).revision);
    assert.equal(saved.ok, true, saved.message);
    assert.deepEqual((await host.record()).sessionAllowlist.sessionIds, ids);
    check(...ids);
  }
  const { detail } = await webCall('status', {});
  assert.equal(detail.sessionInjection.expiryMode, 'turn-idle');
  assert.equal(detail.sessionInjection.idleMinutes, 60);
  const row = detail.items.find(item => item.key === key);
  assert.deepEqual(row.sessionInjectionMissingCapabilities, []);
  assert.equal(row.sessionInjectionIssue, null);
  assert.equal((await set([], (await read()).revision, 'always')).ok, true);
  check('private-a', 'private-b');
  assert.equal((await set(['private-a'], (await read()).revision)).ok, true);
  check('private-a');
  assert.equal((await set([], (await read()).revision, 'session')).ok, true);
  const session = tools.defs.get('mcp_connector_session_tools');
  for (const action of ['preview-activate', 'activate']) {
    const result = await session.execute({ action, connectionKey: key, publicNames: [name], confirmed: true, expectedRevision: 0 }, { agent: agents[0] });
    assert.equal(result.ok, false);
    assert.match(result.message, /轮次/);
  }
  check();
});

test('session allowlist survives restart, redacted overwrite revokes access, protected snapshot restores it', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await allowlistFixture(t);
  assert.equal((await first.install()).ok, true);
  const saved = await first.set(['private-a'], (await first.read()).revision);
  assert.equal(saved.ok, true, saved.message);
  first.check('private-a');
  await first.dispose();
  const { webCall, tools, install, tables, check, key, name, agents, read, mode } = await allowlistFixture(t, { shared: first });
  check('private-a');
  assert.deepEqual((await read()).sessionIds, ['private-a']);
  const session = tools.defs.get('mcp_connector_session_tools');
  for (const action of ['preview-activate', 'activate']) {
    const rejected = await session.execute({ action, connectionKey: key, publicNames: [name], confirmed: true, expectedRevision: 0 }, { agent: agents[1] });
    assert.equal(rejected.ok, false);
  }
  const snapshot = tools.defs.get('mcp_connector_snapshot');
  assert.equal((await snapshot.execute({ action: 'restore', snapshotId: saved.detail.snapshotId })).ok, false);
  assert.equal((await install({ injectionMode: 'always' })).ok, false, 'model cannot overwrite a restricted connection');
  const replacement = { json: JSON.stringify({ mcpServers: {
    reports: { url: 'https://reports.example.test/new', injectionMode: 'always' },
  } }) };
  const [row] = (await webCall('previewJsonImport', replacement)).detail.entries;
  const replaced = await webCall('enableJsonImport', {
    ...replacement, selection: [{ id: row.id, token: row.token, overwriteToken: row.overwriteToken }],
  });
  assert.equal(replaced.ok, true, replaced.message);
  assert.deepEqual((await read()).sessionIds, ['private-a']);
  check('private-a');
  const exported = await webCall('exportConfig');
  const json = exported.detail.json;
  assert.equal(JSON.parse(json).connections[0].injectionMode, mode);
  assert.doesNotMatch(json, /sessionPolicyVersion|session_changes/);
  const preview = await webCall('previewJsonImport', { json });
  const { id, token, overwriteToken, sessionNotice } = preview.detail.entries[0];
  assert.match(sessionNotice, /重新选择会话/);
  const imported = await webCall('enableJsonImport', { json, selection: [{ id, token, overwriteToken }] });
  assert.equal(imported.ok, true, imported.message);
  assert.match(imported.message, /重新选择会话/);
  assert.deepEqual((await read()).sessionIds, []);
  assert.equal((await read()).injectionMode, mode);
  check();
  const snapshotId = imported.detail.snapshotId;
  const snapshots = tables.get('snapshots');
  const stored = await snapshots.get(snapshotId);
  assert.deepEqual(stored.records[0].sessionAllowlist.sessionIds, ['private-a']);
  const summary = await webCall('previewSnapshot', { snapshotId });
  const status = await webCall('status');
  const modelRestore = await snapshot.execute({ action: 'restore', snapshotId });
  assert.equal(modelRestore.ok, false);
  const restored = await webCall('restoreSnapshot', { snapshotId });
  assert.equal(restored.ok, true, restored.message);
  assert.doesNotMatch(JSON.stringify({ exported, preview, imported, summary, status, restored, modelRestore }), /private-[ab]|sessionIds/);
  check('private-a');
  for (const invalid of [{ injectionMode: 'future' }, { sessionAllowlist: { sessionIds: [null] } }]) {
    await snapshots.put(snapshotId, { ...stored, records: [{ ...stored.records[0], ...invalid }] });
    assert.equal((await webCall('restoreSnapshot', { snapshotId })).ok, false);
    check('private-a');
  }
});

test('session allowlist keeps the last policy after a failed write and suppresses new registrations before commit', async t => {
  mockDiscoveryFetch(t, () => {});
  let seen;
  const host = await allowlistFixture(t, { loaderHooks: {
    onCreate() { host.check(); seen = true; },
  } });
  const imported = await host.install({ injectionMode: host.mode, sessionAllowlist: { sessionIds: ['private-a'] } });
  assert.equal(imported.ok, true, imported.message);
  assert.ok(seen);
  assert.deepEqual((await host.read()).sessionIds, []);
  host.check();
  const before = await host.read();
  const snapshots = host.tables.get('snapshots');
  const count = [...snapshots.entries()].length;
  t.mock.method(host.tables.get('connections'), 'put', async () => { throw new Error('write failed'); });
  assert.equal((await host.set(['private-a'], before.revision)).ok, false);
  assert.deepEqual(await host.read(), before);
  assert.equal([...snapshots.entries()].length, count);
  host.check();
});

test('session allowlist rejects incompatible serverName before validation, import or key collisions', async t => {
  const requests = [];
  mockDiscoveryFetch(t, (_, url) => requests.push(url));
  const host = makePluginContext({ withWeb: true });
  t.after(async () => { for (const dispose of host.disposers.reverse()) await dispose(); });
  const { apply } = await import('../lib/index.js');
  const bad = catalogDescriptor('oversized');
  bad.servers[0].serverName = 's'.repeat(55);
  await apply(host.ctx, baseConfig({ locale: 'en', connectors: [bad, catalogDescriptor('valid-entry')] }));
  const { items } = (await host.webCall('catalog')).detail;
  assert.ok(items.some(item => item.id === 'valid-entry'));
  assert.ok(!items.some(item => item.id === bad.id));
  const url = 'https://reports.example.test/mcp';
  const boundary = 's'.repeat(32);
  const long = boundary + 'x';
  const manual = await host.webCall('configure', { name: long, url });
  assert.equal(manual.ok, false);
  assert.match(manual.message, /serverName.*32.*characters/);
  const json = JSON.stringify({ mcpServers: {
    [boundary]: { url, injectionMode: 'session-allowlist' }, [long]: { url },
  } });
  const imported = await host.tools.defs.get('mcp_connector_import_json').execute({ json });
  assert.equal(imported.ok, false);
  assert.match(imported.message, /serverName.*32.*characters/);
  const [valid, invalid] = (await host.webCall('previewJsonImport', { json })).detail.entries;
  assert.ok(valid.token);
  assert.equal(invalid.status, 'invalid');
  assert.match(invalid.issues[0].message, /serverName.*32.*characters/);
  assert.equal((await host.webCall('testJsonImport', { json, selection: { id: invalid.id, token: valid.token } })).ok, false);
  assert.deepEqual(requests, []);
  assert.equal(host.loader.entries.size, 0);
  for (const table of ['connections', 'snapshots', 'connection_scopes']) assert.deepEqual([...host.tables.get(table).entries()], []);
});

test('session allowlist quarantines an old oversized identity without renaming or mounting it', async t => {
  mockDiscoveryFetch(t, () => {});
  const shared = makePluginContext();
  const serverName = 'a'.repeat(55);
  const key = 'json-' + serverName;
  const row = { key, name: 'Legacy', connectorId: JSON_CONNECTOR_ID, kind: 'json', serverName,
    transport: 'streamable-http', url: 'https://legacy.example.test/mcp', createdAt: 1, updatedAt: 1,
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };
  const table = shared.tables.get('connections');
  await table.put(key, row);
  const host = await allowlistFixture(t, { shared });
  assert.equal(host.loader.entries.has('mcp-' + key), false);
  const { publicToolName } = await import('../lib/governance.js');
  const name = publicToolName(serverName, 'query');
  assert.ok([...host.tools.guards].some(guard => guard({ name, agent: host.agents[0] })));
  assert.equal((await host.install()).ok, true);
  host.check('private-a', 'private-b');
  assert.deepEqual(await table.get(key), row);
  assert.equal(await table.get('json-' + serverName.slice(0, 32)), undefined);
});

test('session allowlist denies stale Host registrations when a stored policy or table cannot be read', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await allowlistFixture(t);
  assert.equal((await first.install()).ok, true);
  const row = await first.record();
  const table = first.tables.get('connections');
  await first.dispose();
  for (const policy of [
    { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['private-a', 1] } },
    { injectionMode: 'future' },
  ]) {
    await table.put(row.key, { ...row, ...policy });
    const host = await allowlistFixture(t, { shared: first });
    host.check();
    assert.equal(host.loader.entries.has('mcp-json-reports'), false);
    await host.dispose();
  }
  t.mock.method(table, 'entries', () => { throw new Error('unavailable'); });
  const failed = await allowlistFixture(t, { shared: first });
  failed.check();
  assert.equal(failed.loader.entries.size, 0);
});

for (const restrictedFirst of [true, false]) {
  test('direct JSON import rejects duplicate keys before probing or writing, session allowlist ' +
    (restrictedFirst ? 'first' : 'last'), async t => {
    const requests = [];
    mockDiscoveryFetch(t, (request, url) => { requests.push(url); });
    const host = await allowlistFixture(t);
    const puts = ['connections', 'connection_scopes', 'snapshots', 'session_changes']
      .map(name => t.mock.method(host.tables.get(name), 'put'));
    const create = t.mock.method(host.loader, 'create');
    const entries = [
      ['Reports', { injectionMode: host.mode, url: 'https://reports.example.test/limited' }],
      ['reports', { url: 'https://reports.example.test/unrestricted' }],
    ];
    const json = JSON.stringify({ mcpServers: {
      wiki: { url: 'https://wiki.example.test/mcp' },
      ...Object.fromEntries(restrictedFirst ? entries : entries.reverse()),
    } });
    const result = await host.tools.defs.get('mcp_connector_import_json').execute({
      json, scope: 'project', workspaceId: 'workspace-1',
    });
    assert.equal(result.ok, false, result.message);
    assert.match(result.message, /第 2 项.*第 3 项.*json-reports/);
    assert.deepEqual(requests, []);
    assert.equal(create.mock.callCount(), 0);
    for (const put of puts) assert.equal(put.mock.callCount(), 0);
  });
}

test('direct JSON import detects conflicting serverName overrides across transports in connections', async t => {
  const host = makePluginContext();
  const { apply } = await import('../lib/index.js');
  mockDiscoveryFetch(t, () => {});
  await apply(host.ctx, baseConfig({ locale: 'en' }));
  t.after(async () => { for (const dispose of [...host.disposers].reverse()) await dispose(); });
  const json = JSON.stringify({ connections: [
    { name: 'local', serverName: 'Team Reports', command: 'node' },
    { name: 'remote', serverName: 'team-reports', url: 'https://reports.example.test/private' },
  ] });
  const result = await host.tools.defs.get('mcp_connector_import_json').execute({ json });
  assert.equal(result.ok, false, result.message);
  assert.match(result.message, /Import failed: .*1 and 2.*json-team-reports/);
  assert.doesNotMatch(result.message, /reports\.example\.test|private/);
  assert.equal(host.loader.entries.size, 0);
});

test('Web 编辑配置切换到 CGNAT HTTP，确认前保留原连接，确认后校验并重连', async (t) => {
  const host = makePluginContext({ withWeb: true });
  t.after(async () => { for (const dispose of [...host.disposers].reverse()) await dispose(); });
  const probes = [];
  mockDiscoveryFetch(t, (request, url) => {
    if (request.method === 'initialize') probes.push(String(url));
  });
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig());
  const original = 'https://demo.example.test/mcp';
  const target = 'http://100.96.1.2/mcp';
  const created = await host.webCall('configure', { name: 'demo', url: original, authMode: 'none' });
  assert.equal(created.ok, true, created.message);
  const { key } = created.detail;
  const read = async () => JSON.parse((await host.webCall('editableConnectionConfig', { key })).detail.json);
  const document = await read();
  const save = () => host.webCall('reconfigureConnection', { key, json: JSON.stringify(document) });
  document.connections[0].url = target;
  const denied = await save();
  assert.equal(denied.ok, false);
  assert.match(denied.message, /explicit confirmation/);
  assert.equal(probes.includes(target), false);
  assert.equal((await read()).connections[0].url, original);
  assert.equal(host.loader.entries.get(`mcp-${key}`).options.config.url, original);
  document.connections[0].allowInsecurePrivateNetwork = true;
  const approved = await save();
  assert.equal(approved.ok, true, approved.message);
  assert.ok(probes.includes(target));
  assert.equal(host.loader.entries.get(`mcp-${key}`).options.config.url, target);
  const [saved] = (await read()).connections;
  assert.equal(saved.url, target);
  assert.equal(saved.allowInsecurePrivateNetwork, true);
  document.connections[0].url = original;
  assert.equal((await save()).ok, true);
  assert.equal((await read()).connections[0].allowInsecurePrivateNetwork, undefined);
});

test('Web JSON import reviews and enables only selected entries, while keeping the Agent result contract', async (t) => {
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const requests = [];
  mockDiscoveryFetch(t, (request, url) => {
    if (new URL(url).hostname !== 'import.example.test') return undefined;
    if (request.method !== 'initialize') return undefined;
    requests.push(new URL(url).pathname);
    return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'import-test', version: '1' } } });
  });
  await apply(host.ctx, baseConfig());
  t.after(async () => { for (const dispose of [...host.disposers].reverse()) await dispose(); });
  const { webCall, loader, tables, tools } = host;
  const agentImport = tools.defs.get('mcp_connector_import_json');
  const draft = (mcpServers, skipped) => ({ json: JSON.stringify({ mcpServers }), scope: 'project', workspaceId: 'workspace-1', skipped });
  const select = ({ id, token }) => ({ id, token });
  const preview = async (input) => {
    const result = await webCall('previewJsonImport', input);
    assert.equal(result.ok, true, result.message);
    return result.detail.entries;
  };
  const url = name => `https://import.example.test/${name}`;
  const state = () => ({
    connections: [...tables.get('connections').entries()],
    scopes: [...tables.get('connection_scopes').entries()],
    snapshots: [...tables.get('snapshots').entries()],
    grants: [...tables.get('grants').entries()],
    rules: [...tables.get('governance').entries()],
    loader: [...loader.entries.keys()],
    registeredTools: [...tools.defs.keys()],
  });

  const old = await agentImport.execute(draft({ wiki: { url: url('old'), headers: { Authorization: 'Bearer test-value' } } }));
  assert.equal(old.ok, true, old.message);
  assert.deepEqual(Object.keys(old.detail), ['keys', 'skipped', 'snapshotId', 'scopeRevision', 'scopeRollbackRevision']);
  const policy = tools.defs.get('mcp_connector_policy');
  const denyWiki = { scope: 'server', effect: 'deny', connectorId: JSON_CONNECTOR_ID, serverName: 'wiki' };
  const policyPreview = await policy.execute({ action: 'preview', ...denyWiki });
  assert.equal(policyPreview.ok, true, policyPreview.message);
  const policyResult = await policy.execute({ action: 'apply', ...denyWiki, expectedRevision: policyPreview.detail.baseRevision });
  assert.equal(policyResult.ok, true, policyResult.message);
  const before = structuredClone(state());
  requests.length = 0;
  const mixed = { explicit: { enabled: true, url: url('want-later') }, local: { command: 'node', args: ['keep', 42] }, wiki: { url: url('new') } };
  const first = await preview(draft(mixed));
  assert.deepEqual(first.map(row => row.status), ['ready', 'invalid', 'existing-conflict']);
  assert.equal(first[0].explicitEnabled, true);
  assert.equal(first[1].startsProgram, true);
  assert.equal(first[1].issues[0].path, 'mcpServers.local.args[1]');
  assert.equal(first[2].existing[0].target, url('old'));
  assert.doesNotMatch(JSON.stringify(first), /test-value/);
  assert.deepEqual(await preview(draft(mixed)), first);
  assert.deepEqual(requests, []);
  assert.deepEqual(state(), before);

  mixed.local.args[1] = 'Team notes';
  const repaired = draft(mixed, [2]);
  const rows = await preview(repaired);
  assert.deepEqual(rows.map(row => row.status), ['ready', 'ready', 'skipped']);
  assert.equal(rows[0].token, first[0].token, 'the unrelated selected row retains its review token');
  const rejected = await webCall('enableJsonImport', { ...repaired, selection: [select(first[2])] });
  assert.equal(rejected.ok, false);
  const done = await webCall('enableJsonImport', { ...repaired, selection: [select(rows[1])] });
  assert.equal(done.ok, true, done.message);
  assert.deepEqual(done.detail.keys, ['json-local']);
  assert.deepEqual(requests, []);
  assert.equal(loader.entries.has('mcp-json-explicit'), false);
  assert.deepEqual(loader.entries.get('mcp-json-local').options.config.args, ['keep', 'Team notes']);
  assert.deepEqual(await tables.get('connections').get('json-wiki'), before.connections.find(([key]) => key === 'json-wiki')[1]);
  assert.deepEqual(state().grants, before.grants);
  assert.deepEqual(state().rules, before.rules);

  const flipped = draft({ local_explicit: { enabled: true, command: 'node' }, remote_default: { url: url('remote-default') } });
  const flippedRows = await preview(flipped);
  const remote = await webCall('enableJsonImport', { ...flipped, selection: [select(flippedRows[1])] });
  assert.equal(remote.ok, true, remote.message);
  assert.deepEqual(remote.detail.keys, ['json-remote_default']);
  assert.equal(loader.entries.has('mcp-json-local_explicit'), false);
  const local = await webCall('enableJsonImport', { ...flipped, selection: [select(flippedRows[0])] });
  assert.equal(local.ok, true, local.message);
  assert.equal(loader.entries.has('mcp-json-local_explicit'), true);
  const explicit = await webCall('enableJsonImport', { ...repaired, selection: [select(rows[0])] });
  assert.equal(explicit.ok, true, explicit.message);
  assert.deepEqual(requests, ['/remote-default', '/want-later']);

  const collisions = { 'Team Docs': { url: url('one') }, 'team-docs': { url: url('two') }, wiki: { url: url('new') } };
  const collisionRows = await preview(draft(collisions));
  assert.deepEqual(collisionRows.map(row => row.status), ['batch-conflict', 'batch-conflict', 'existing-conflict']);
  assert.equal(collisionRows[0].peers[0].name, 'team-docs');
  assert.equal(collisionRows[1].peers[0].name, 'Team Docs');
  const noOverwrite = await webCall('enableJsonImport', { ...draft(collisions), selection: [select(collisionRows[2])] });
  assert.equal(noOverwrite.ok, false);
  collisions['Team Docs'].serverName = 'team-docs-east';
  const renamedInput = draft(collisions);
  const renamed = await preview(renamedInput);
  assert.deepEqual(renamed.map(row => row.status), ['ready', 'ready', 'existing-conflict']);
  const replacement = { ...select(renamed[2]), overwriteToken: renamed[2].overwriteToken };
  const overwritten = await webCall('enableJsonImport', { ...renamedInput, selection: [replacement] });
  assert.equal(overwritten.ok, true, overwritten.message);
  assert.equal((await tables.get('connections').get('json-wiki')).url, url('new'));
  const stale = await webCall('enableJsonImport', { ...renamedInput, selection: [replacement] });
  assert.equal(stale.ok, false);
  assert.equal((await webCall('importJson', repaired)).ok, false, 'the Web mutation requires the reviewed selection');

  const oldFormat = draft({ legacy: { command: 'node', args: [42], enabled: false } });
  assert.equal((await preview(oldFormat))[0].status, 'invalid');
  const legacy = await agentImport.execute(oldFormat);
  assert.equal(legacy.ok, true, legacy.message);
  assert.equal(loader.entries.get('mcp-json-legacy').disabled, true);
  assert.deepEqual(loader.entries.get('mcp-json-legacy').options.config.args, ['42']);
});

test('Web JSON overwrite rechecks the confirmed binding after waiting for a scope change', async t => {
  const url = 'https://reports.example.test/replacement';
  let probed = false;
  mockDiscoveryFetch(t, (request, target) => {
    if (String(target) === url && request.method === 'initialize') probed = true;
  });
  const host = await installReports(t);
  const [inside, outside] = host.agents;
  const project = host.ctx.workspaceRegistry.list()[0];
  host.ctx.workspaceRegistry.list = () => [{ ...project, sessionIds: [inside.id] }];
  const original = structuredClone(await host.record());
  const draft = { scope: 'global', json: JSON.stringify({ mcpServers: { reports: { url } } }) };
  const confirm = async () => {
    const [{ id, token, overwriteToken }] = (await host.webCall('previewJsonImport', draft)).detail.entries;
    assert.ok(overwriteToken);
    return { ...draft, selection: [{ id, token, overwriteToken }] };
  };
  const approved = await confirm();
  const move = { key: host.key, mode: 'move', targetScope: 'project', targetWorkspaceId: project.id };
  const preview = await host.webCall('previewConnectionScope', move);
  const scopes = host.tables.get('connection_scopes');
  const put = scopes.put.bind(scopes);
  let queued;
  t.mock.method(scopes, 'put', async (...args) => {
    // Keep the old global binding visible until the mocked probe and review
    // have completed and the import is waiting for the scope writer.
    queued = host.webCall('enableJsonImport', approved);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(probed, 'the overwrite reached validation during the scope write');
    return put(...args);
  }, { times: 1 });
  const moved = await host.webCall('applyConnectionScope', { ...move, expectedRevision: preview.detail.baseRevision });
  assert.equal(moved.ok, true, moved.message);
  const stale = await queued;
  assert.equal(stale.ok, false, stale.message);
  assert.match(stale.message, /重新预览/);
  assert.deepEqual(await host.record(), original);
  const binding = (await scopes.get('active')).bindings.find(row => row.connectionKey === host.key);
  assert.equal(binding.global, false);
  assert.deepEqual(binding.projects, [project.id]);
  host.check(inside.id);

  const fresh = await host.webCall('enableJsonImport', await confirm());
  assert.equal(fresh.ok, true, fresh.message);
  assert.equal((await host.record()).url, url);
  host.check(inside.id, outside.id);
});

test('Web JSON import active HTTP test returns the localized redirect diagnostic without connection details', async (t) => {
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  mockDiscoveryFetch(t, () => new Response(null, { status: 302 }));
  await apply(host.ctx, baseConfig({ locale: 'en' }));
  t.after(async () => { for (const dispose of [...host.disposers].reverse()) await dispose(); });

  const input = { json: JSON.stringify({ mcpServers: { example: {
    url: 'https://import.example.test/private-endpoint', headers: { 'X-Api-Key': 'fixture-only' },
  } } }) };
  const preview = await host.webCall('previewJsonImport', input);
  assert.equal(preview.ok, true, preview.message);
  const { id, token } = preview.detail.entries[0];
  const result = await host.webCall('testJsonImport', { ...input, selection: { id, token } });
  assert.deepEqual(result, {
    ok: false,
    message: 'The redirect target is not a valid URL',
    detail: { kind: 'redirect', code: REDIRECT_ERROR_CODES.INVALID },
  });
});

test('Web JSON import active HTTP and stdio tests leave no connections, snapshots or registered business tools', { timeout: 25_000 }, async (t) => {
  const host = makePluginContext({ withWeb: true });
  const dir = await mkdtemp(join(tmpdir(), 'mcp-import-probe-'));
  const marker = join(dir, 'server.json');
  const { apply } = await import('../lib/index.js');
  let requests = 0;
  mockDiscoveryFetch(t, (_request, url) => {
    if (new URL(url).hostname !== 'import.example.test') return undefined;
    requests++;
    return new URL(url).pathname === '/fail' ? new Response('', { status: 503 })
      : Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'import-test', version: '1' } } });
  });
  await apply(host.ctx, baseConfig());
  t.after(async () => {
    for (const dispose of [...host.disposers].reverse()) await dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const initialTools = [...host.tools.defs.keys()];
  const script = `
    const fs = require('node:fs');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    fs.writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, arg: process.argv[3] }));
    lines.on('line', line => {
      const message = JSON.parse(line);
      const result = { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'local-test', version: '1' } };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
    });
  `;
  const fixture = join(dir, 'fixture server.cjs');
  await writeFile(fixture, script);
  const input = { json: JSON.stringify({ connections: [
    { name: 'http', url: 'https://import.example.test/ready' },
    { name: 'http-fail', url: 'https://import.example.test/fail' },
    { name: 'stdio', command: process.execPath, args: [fixture, marker, 'Team notes'] },
    { name: 'stdio-fail', command: join(dir, 'absent-server') },
  ] }) };
  const preview = await host.webCall('previewJsonImport', input);
  assert.equal(preview.ok, true, preview.message);
  assert.equal(requests, 0);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  const results = [];
  for (const { id, token } of preview.detail.entries) results.push(await host.webCall('testJsonImport', { ...input, selection: { id, token } }));
  assert.deepEqual(results.map(result => result.ok), [true, false, true, false], JSON.stringify(results));
  assert.equal(requests, 2);
  const { pid, arg } = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(arg, 'Team notes');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(host.loader.entries.size, 0);
  assert.deepEqual([...host.tables.get('connections').entries()], []);
  assert.deepEqual([...host.tables.get('connection_scopes').entries()], []);
  assert.deepEqual([...host.tables.get('snapshots').entries()], []);
  assert.deepEqual([...host.tools.defs.keys()], initialTools);
});

test('custom JSON and manual URL: pending OAuth, explicit authorize, restart and isolated resources', { timeout: 30000 }, async () => {
  const oauth = await createMockQccServer({ uniqueClientIds: true });
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  let restarted;
  try {
    await apply(host.ctx, baseConfig());
    const draft = { json: JSON.stringify({ mcpServers: { custom_company: { url: `${oauth.base}/mcp/company/stream` } } }), scope: 'project', workspaceId: 'workspace-1' };
    const preview = await host.webCall('previewJsonImport', draft);
    assert.equal(preview.ok, true, preview.message);
    const { id, token } = preview.detail.entries[0];
    const imported = await host.webCall('enableJsonImport', { ...draft, selection: [{ id, token }] });
    assert.equal(imported.ok, true, imported.message);
    assert.equal(oauth.state.registrationCount, 0, 'import must not register or open authorization');
    assert.equal(host.loader.entries.size, 0, 'pending drafts never mount Host tools');
    let status = await host.webCall('status');
    const key = status.detail.items[0].key;
    assert.equal(status.detail.items[0].connectionState, 'authorization-required');
    assert.equal((await host.webCall('setEnabled', { key, enabled: true })).ok, false);
    // Pending state survives a restart without provisioning.
    for (const dispose of host.disposers) await dispose();
    restarted = makePluginContext({ shared: host, withWeb: true });
    await apply(restarted.ctx, baseConfig());
    assert.equal(restarted.loader.entries.size, 0);
    const pending = restarted.webCall('authorizeCustom', { key });
    await autoApprove(restarted.logs);
    const authorized = await pending;
    assert.equal(authorized.ok, true, authorized.message);
    status = await restarted.webCall('status');
    assert.equal(status.detail.items[0].pendingAuthorization, false);
    assert.equal(status.detail.items[0].authMode, 'oauth');
    assert.equal(status.detail.items[0].scope.binding.projects[0], 'workspace-1');
    assert.match(restarted.loader.entries.get(`mcp-${key}`).options.config.headers.Authorization, /^Bearer /);
    const second = await restarted.webCall('configure', { name: 'custom-risk', url: `${oauth.base}/mcp/risk/stream` });
    assert.equal(second.detail.pendingAuthorization, true);
    assert.equal(oauth.state.registrationCount, 1, 'same issuer does not silently grant another resource');
    const nextStatus = await restarted.webCall('status');
    assert.equal(nextStatus.detail.items.filter(item => item.pendingAuthorization).length, 1);
  } finally {
    for (const dispose of (restarted || host).disposers) await dispose();
    await oauth.close();
  }
});

async function customOAuthDraft(t, source = 'manual') {
  const oauth = await createMockQccServer({ uniqueClientIds: true, tokenResources: ['company'] });
  t.after(() => oauth.close());
  const host = oauthSessionHost(t);
  setOAuthOwner(host);
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig({ __grantJournalDir: null }));
  const url = oauth.base + '/mcp/company/stream';
  let draft;
  if (source === 'manual') {
    draft = await host.webCall('configure', { name: 'reports', url });
  } else {
    const input = { json: JSON.stringify({ mcpServers: { reports: { url } } }) };
    const preview = await host.webCall('previewJsonImport', input);
    const { id, token } = preview.detail.entries[0];
    draft = await host.webCall('enableJsonImport', { ...input, selection: [{ id, token }] });
  }
  assert.ok(draft.ok, draft.message);
  const item = async () => (await host.webCall('status')).detail.items[0];
  const { key, serverName, pendingAuthorization } = await item();
  const id = 'mcp-' + key;
  assert.equal(pendingAuthorization, true);
  assert.equal(host.loader.entries.has(id), false);
  let approvals = 0;
  const authorize = async () => {
    const pending = host.webCall('authorizeCustom', { key });
    await autoApproveAt(host.logs, approvals++);
    return pending;
  };
  const row = () => host.tables.get('connections').get(key);
  const denied = () => [...host.tools.guards].some(guard =>
    guard({ name: 'mcp__' + serverName + '__lookup', agent: { id: 'other' } }));
  const restore = async (method = 'restoreSnapshot') => {
    const list = await host.webCall('listSnapshots');
    const snapshot = list.detail.items.find(entry => entry.reason === 'custom-oauth');
    assert.ok(snapshot);
    return host.webCall(method, { snapshotId: snapshot.id });
  };
  return { ...host, oauth, id, row, item, authorize, restore, denied };
}

for (const source of ['manual', 'json']) {
  test('session allowlist custom OAuth draft restore unloads the ' + source + ' client before retiring its grant',
    { timeout: 15000 }, async t => {
      const { loader, tables, id, item, row, authorize, restore, denied, oauth } = await customOAuthDraft(t, source);
      const authorized = await authorize();
      assert.ok(authorized.ok, authorized.message);
      const original = await row();
      const grants = tables.get('grants');
      const grant = await grants.get(original.auth.grantKey);
      assert.equal(denied(), false);
      let drained = false, guarded = false;
      loader.resolve(id).fiber = { async await() {
        guarded = denied();
        drained = !(await row()).pendingAuthorization && Boolean(await grants.get(grant.key))
          && !oauth.state.revokedRefresh.has(grant.refreshToken);
      } };
      const result = await restore();
      assert.ok(result.ok, result.message);
      assert.equal((await row()).pendingAuthorization, true);
      assert.equal((await row()).enabled, false);
      assert.equal((await item()).connectionState, 'authorization-required');
      assert.equal(loader.entries.has(id), false, 'restoring a draft must unload the authenticated client');
      assert.ok(drained && guarded, 'keep the old grant and deny dispatch until the Host finishes unloading');
      assert.equal(await grants.get(grant.key), undefined);
      assert.ok(oauth.state.revokedRefresh.has(grant.refreshToken));
      assert.ok((await restore()).ok);
      assert.equal(loader.entries.has(id), false);
      assert.equal(oauth.state.registrationCount, 1);
      const again = await authorize();
      assert.ok(again.ok, again.message);
      const next = await grants.get((await row()).auth.grantKey);
      assert.notEqual(next.key, grant.key);
      assert.ok(loader.resolve(id).options.config.headers.Authorization === 'Bearer ' + next.accessToken);
      assert.equal(denied(), false);
    });
}

test('snapshot preview warns when the same key returns to non-OAuth authentication', async t => {
  const oauth = await createMockQccServer();
  t.after(() => oauth.close());
  const host = oauthSessionHost(t);
  setOAuthOwner(host);
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig({ locale: 'en', __grantJournalDir: null }));
  const input = { name: 'reports', url: oauth.base + '/mcp/company/stream' };
  const key = 'custom-reports';
  assert.ok((await host.webCall('configure', { ...input, authMode: 'bearer', bearerToken: 'mock-at-reports' })).ok);
  const { snapshotId } = (await host.webCall('disconnect', { key })).detail;
  assert.ok((await host.webCall('configure', input)).ok);
  const pending = host.webCall('authorizeCustom', { key });
  await autoApproveAt(host.logs, 0);
  assert.ok((await pending).ok);
  const preview = await host.webCall('previewSnapshot', { snapshotId });
  assert.deepEqual(preview.detail.removeKeys, []);
  assert.equal(preview.detail.oauthRemovalCount, 1);
  assert.match(preview.message, /unlink.*OAuth/i);
  assert.match(preview.message, /try to revoke.*no longer in use/i);
});

test('custom OAuth draft restore preview distinguishes credential removal from connection deletion', async t => {
  const { authorize, restore } = await customOAuthDraft(t);
  assert.ok((await authorize()).ok);
  const preview = await restore('previewSnapshot');
  assert.equal(preview.detail.oauthRemovalCount, 1);
  assert.deepEqual(preview.detail.removeKeys, []);
  assert.match(preview.message, /OAuth/);
  assert.ok((await restore()).ok);
  assert.equal((await restore('previewSnapshot')).detail.oauthRemovalCount, 0);
});

for (const phase of ['unload', 'persistence']) {
  test('custom OAuth draft restore rolls back a failed ' + phase + ' with the original live grant', async t => {
    const { loader, tables, id, row, authorize, restore, denied, oauth } = await customOAuthDraft(t);
    assert.ok((await authorize()).ok);
    const grant = await tables.get('grants').get((await row()).auth.grantKey);
    const connections = tables.get('connections');
    const put = connections.put.bind(connections);
    const remove = loader.remove.bind(loader);
    let detached = false;
    t.mock.method(loader, 'remove', async target => {
      await remove(target);
      detached = target === id && !loader.entries.has(id);
      if (phase === 'unload') throw new Error('synthetic failure after unlinking');
    }, { times: 1 });
    if (phase === 'persistence') t.mock.method(connections, 'put', async (key, value) => {
      if (value.pendingAuthorization) throw new Error('synthetic draft persistence failure');
      return put(key, value);
    }, { times: 1 });
    const result = await restore();
    assert.equal(result.ok, false);
    assert.ok(detached);
    assert.equal((await row()).auth.grantKey, grant.key);
    assert.equal((await row()).enabled, true);
    assert.ok(!oauth.state.revokedRefresh.has(grant.refreshToken));
    assert.ok(await tables.get('grants').get(grant.key));
    assert.equal(denied(), false);
    const { url, headers } = loader.resolve(id).options.config;
    assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 200);
    assert.ok((await restore()).ok);
    assert.equal(loader.entries.has(id), false);
  });
}

for (const phase of ['registration', 'persistence']) {
  test('custom OAuth draft rollback removes a partially mounted client after failed ' + phase, async t => {
    const { loader, tables, id, row, authorize } = await customOAuthDraft(t);
    const create = loader.create.bind(loader);
    let mounted = false;
    t.mock.method(loader, 'create', async input => {
      await create(input);
      mounted = loader.entries.has(id);
      if (phase === 'registration') throw new Error('synthetic late registration failure');
    }, { times: 1 });
    if (phase === 'persistence') t.mock.method(tables.get('connections'), 'put', async () => {
      throw new Error('synthetic authorized row failure');
    }, { times: 1 });
    assert.equal((await authorize()).ok, false);
    assert.ok(mounted);
    assert.equal((await row()).pendingAuthorization, true);
    assert.equal((await row()).enabled, false);
    assert.equal(loader.entries.has(id), false);
    assert.equal([...tables.get('grants').entries()].length, 0);
    assert.ok((await authorize()).ok);
  });
}

test('session allowlist rechecks a pending custom OAuth draft against a queued manual install', { timeout: 10000 }, async t => {
  const issuer = 'https://auth.example.com';
  const draftUrl = issuer + '/protected';
  const url = 'https://reports.example.com/mcp';
  let discovered = false;
  mockDiscoveryFetch(t, (_, target) => {
    if (target === draftUrl) return new Response(null, { status: 401 });
    if (target.includes('/.well-known/oauth-protected-resource')) {
      return Response.json({ resource: draftUrl, authorization_servers: [issuer] });
    }
    if (target.includes('/.well-known/oauth-authorization-server')) {
      discovered = true;
      return Response.json({
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        registration_endpoint: issuer + '/register', revocation_endpoint: issuer + '/revoke',
      });
    }
  });
  const { pending, resume } = holdStartup(t);
  let creating = false;
  const host = makePluginContext({ withWeb: true, loaderHooks: {
    async onCreate() { creating = true; await pending; },
  } });
  t.after(async () => { for (const dispose of host.disposers.reverse()) await dispose(); });
  const { apply } = await import('../lib/index.js');
  await apply(host.ctx, baseConfig());
  const install = host.webCall('configure', {
    name: 'Reports', url, scope: 'project', workspaceId: 'workspace-1',
  });
  await waitFor(() => creating);
  const draft = host.webCall('configure', { name: 'reports', url: draftUrl, scope: 'global' });
  // Drain the in-memory discovery response before letting the first write commit.
  await waitFor(() => discovered);
  await new Promise(resolve => setImmediate(resolve));
  resume();
  const [first, second] = await Promise.all([install, draft]);
  assert.equal(first.ok, true, first.message);
  assert.equal(second.ok, false, second.message);
  assert.match(second.message, /同名连接已存在/);
  const { key } = first.detail;
  const record = await host.tables.get('connections').get(key);
  const entry = host.loader.resolve('mcp-' + key);
  const { items } = (await host.webCall('status', { workspaceId: 'workspace-1' })).detail;
  assert.equal(items.length, 1);
  for (const row of [record, items[0]]) {
    assert.equal(row.key, key);
    assert.equal(row.url, url);
    assert.equal(row.enabled, true);
    assert.equal(row.pendingAuthorization, false);
  }
  assert.deepEqual(items[0].scope.binding.projects, ['workspace-1']);
  assert.equal(entry.options.config.url, url);
  assert.equal(entry.disabled, false);
  assert.equal([...host.tables.get('snapshots').entries()].length, 1);
});

test('custom OAuth cancellation retains draft and never enables tools', { timeout: 15000 }, async () => {
  const oauth = await createMockQccServer();
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig());
    const result = await host.webCall('configure', { name: 'cancel-custom', url: `${oauth.base}/mcp/company/stream` });
    assert.equal(result.ok, true, result.message);
    const key = result.detail.key;
    const pending = host.webCall('authorizeCustom', { key });
    await waitFor(() => host.logs.find(line => line.includes('opening authorization page:')));
    assert.equal((await host.webCall('authorizeCustom', { key })).ok, false);
    await host.webCall('cancelCustomAuthorization', { key });
    assert.equal((await pending).ok, false);
    assert.equal((await host.webCall('status')).detail.items[0].pendingAuthorization, true);
    assert.equal(host.loader.entries.size, 0);
  } finally {
    for (const dispose of host.disposers) await dispose();
    await oauth.close();
  }
});

test('custom OAuth Host startup failure rolls back to pending without a live grant', { timeout: 15000 }, async () => {
  const oauth = await createMockQccServer({ uniqueClientIds: true });
  const host = makePluginContext({ withWeb: true, loaderHooks: { onCreate() { throw Error('synthetic Host startup failure'); } } });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig());
    const draft = await host.webCall('configure', { name: 'host-failure', url: `${oauth.base}/mcp/company/stream` });
    assert.equal(draft.ok, true);
    const pending = host.webCall('authorizeCustom', { key: draft.detail.key });
    await autoApprove(host.logs);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal((await host.webCall('status')).detail.items[0].pendingAuthorization, true);
    assert.equal(host.loader.entries.size, 0);
    assert.equal([...host.tables.get('grants').entries()].length, 0);
  } finally {
    for (const dispose of host.disposers) await dispose();
    await oauth.close();
  }
});


test('manual default registry refresh prefers origin over stale successful CDN and discards origin ETag', async (t) => {
  const host = makePluginContext({ withWeb: true });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, etag: options.headers['If-None-Match'] });
    const items = url === DEFAULT_CATALOG_URL
      ? [catalogDescriptor('old-a'), catalogDescriptor('old-b')]
      : [catalogDescriptor('quandashi-trademark')];
    return new Response(JSON.stringify(items), { headers: { ETag: url === DEFAULT_CATALOG_URL ? 'cdn-old' : 'origin-new' } });
  });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ catalogUrl: DEFAULT_CATALOG_URL }));
    assert.equal((await host.webCall('refreshCatalog')).ok, true);
    assert.deepEqual(requests, [
      { url: DEFAULT_CATALOG_URL, etag: undefined },
      { url: DEFAULT_CATALOG_FALLBACK_URLS[0], etag: undefined },
    ]);
    const saved = await host.tables.get('catalog').get('remote');
    assert.deepEqual(saved.connectors.map(c => c.id), ['quandashi-trademark']);
    assert.equal(saved.etag, undefined, 'origin ETag must never be reused for CDN background refresh');
    assert.equal(saved.catalogUrl, DEFAULT_CATALOG_URL);
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('manual default registry refresh falls back to CDN when origin is unreachable', async (t) => {
  const host = makePluginContext({ withWeb: true });
  await host.tables.get('catalog').put('remote', { catalogUrl: DEFAULT_CATALOG_URL, updatedAt: Date.now(), connectors: [] });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    if (url === DEFAULT_CATALOG_FALLBACK_URLS[0]) throw new Error('origin offline');
    return new Response(JSON.stringify([catalogDescriptor('cdn-available')]));
  });
  const { apply } = await import('../lib/index.js');
  try {
    await apply(host.ctx, baseConfig({ catalogUrl: DEFAULT_CATALOG_URL }));
    assert.equal((await host.webCall('refreshCatalog')).ok, true);
    assert.deepEqual(requests, [DEFAULT_CATALOG_FALLBACK_URLS[0], DEFAULT_CATALOG_URL]);
    assert.equal((await host.tables.get('catalog').get('remote')).connectors[0].id, 'cdn-available');
  } finally { for (const dispose of host.disposers) await dispose(); }
});

test('HTTP market card binds both credentials, validates before request, and redacts exports', async (t) => {
  const seen = [];
  mockDiscoveryFetch(t, (request, url, options) => {
    seen.push(new Headers(options.headers));
  });
  const connector = {
    id: 'dual-header', name: 'Dual header', auth: { mode: 'api-key',
      headerCredentialFields: [
        { key: 'clientId', label: 'Client ID', required: true, secret: true },
        { key: 'clientSecret', label: 'Client Secret', required: true, secret: true },
      ] },
    servers: [{ serverKey: 'main', serverName: 'dual', url: 'https://example.com/mcp',
      headers: { 'X-Region': 'cn' },
      headerCredentialBindings: { 'X-Client-Id': 'clientId', 'X-Client-Secret': 'clientSecret' } }],
  };
  const host = makePluginContext({ withWeb: true });
  const { apply } = await import('../lib/index.js');
  const execute = (name, input = {}) => host.tools.defs.get('mcp_connector_' + name).execute(input);
  try {
    await apply(host.ctx, baseConfig({ connectors: [connector] }));
    const before = seen.length;
    const missing = await execute('configure', { connectorId: connector.id, credentialValues: { clientId: 'synthetic-id' } });
    assert.equal(missing.ok, false);
    assert.equal(seen.length, before);
    const bad = await execute('configure', { connectorId: connector.id, credentialValues: { clientId: 'synthetic-id', clientSecret: 'synthetic-secret\r\ninjected' } });
    assert.equal(bad.ok, false);
    assert.equal(seen.length, before);
    assert.doesNotMatch(JSON.stringify(bad), /synthetic-secret/);
    const result = await execute('configure', { connectorId: connector.id, credentialValues: { clientId: 'synthetic-id', clientSecret: 'synthetic-secret' } });
    assert.equal(result.ok, true, result.message);
    assert.ok(seen.length > before);
    for (const headers of seen.slice(before)) {
      assert.equal(headers.get('X-Client-Id'), 'synthetic-id');
      assert.equal(headers.get('X-Client-Secret'), 'synthetic-secret');
      assert.equal(headers.get('X-Region'), 'cn');
      assert.equal(headers.get('X-Api-Key'), null);
    }
    const catalog = await execute('catalog', { keyword: connector.id });
    const status = await execute('status');
    assert.deepEqual(catalog.detail.items[0].servers[0].headerCredentialBindings, connector.servers[0].headerCredentialBindings);
    const { exportRedactedConnections } = await import('../lib/connection-backup.js');
    const records = [...host.tables.get('connections').entries()].map(([, r]) => r);
    assert.equal(records[0].headers['X-Client-Secret'], 'synthetic-secret');
    assert.doesNotMatch(JSON.stringify({ result, catalog, status, logs: host.logs, backup: exportRedactedConnections(records) }), /synthetic-(id|secret)/);
  } finally { for (const dispose of host.disposers.reverse()) await dispose(); }
});

test('会话目录只经 session_tools status 实时返回，systemPrompt 保持固定发现提示，并可用 connectionKey 单独浏览 (#320/#329)', async (t) => {
  mockDiscoveryFetch(t, (request, url) => {
    if (request.method !== 'tools/list' || new URL(url).hostname !== 'crm.example') return;
    return Response.json({ jsonrpc: '2.0', id: request.id, result: {
      tools: [{ name: 'read' }, { name: 'write' }, { name: 'denied' }],
    } });
  });
  const host = makePluginContext({
    withWeb: true,
    workspaces: [
      { id: 'workspace-1', title: 'WS 1', path: process.cwd(), sessionIds: ['a1'] },
      { id: 'workspace-2', title: 'WS 2', path: join(process.cwd(), 'ws-2'), sessionIds: ['a2'] },
    ],
  });
  const registeredSections = new Map();
  const sectionsDisposed = [];
  const agents = [];
  const baseInject = host.ctx.inject;
  host.ctx.inject = (dependencies, callback) => {
    if (dependencies.includes('systemPrompt')) {
      const inner = {
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') host.disposers.push(d);
        },
        systemPrompt: {
          getSectionOrder: (name) => (name === 'MCP_SERVERS' ? 3100 : 9999),
          section(def) {
            registeredSections.set(def.name, def);
            return () => {
              registeredSections.delete(def.name);
              sectionsDisposed.push(def.name);
            };
          },
        },
      };
      callback(inner);
      return;
    }
    if (dependencies.includes('agents')) {
      callback({
        agents: { list: () => agents },
        on: () => () => {},
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') host.disposers.push(d);
        },
      });
      return;
    }
    return baseInject?.(dependencies, callback);
  };

  // 注册业务工具到 Host tools registry（测试工具计数与不泄漏 schema）。
  host.tools.restrict = () => () => {};
  const sensitiveSchema = {
    type: 'object',
    properties: { secretFieldNameMustNotLeak: { type: 'string', description: 'UNIQUE_SCHEMA_LEAK_MARKER' } },
  };
  for (const name of ['mcp__crm__read', 'mcp__crm__write', 'mcp__crm__denied', 'mcp__notes__list', 'mcp__ws2__query']) {
    host.tools.defs.set(name, { name, description: 'biz', parameters: sensitiveSchema });
  }
  const makeAgent = (id, workspaceId) => {
    const a = {
      id,
      workspaceId,
      sessionId: id === 'a1' ? 's1' : 's2',
      ctx: { tools: { restrict: () => () => {} } },
    };
    agents.push(a);
    return a;
  };
  const agent1 = makeAgent('a1', 'workspace-1');
  const agent2 = makeAgent('a2', 'workspace-2');

  const connectors = [
    {
      id: 'conn-summary',
      name: 'CRM\nINJECTED',
      summary: '  Short\n\tsummary   from   catalog  ',
      description: 'Longer fallback description',
      auth: { mode: 'none' },
      servers: [{ serverKey: 'main', serverName: 'crm', url: 'https://crm.example/mcp' }],
    },
    {
      id: 'conn-desc-only',
      name: 'Notes',
      description: `First line\r\nSecond line\u0007 {{unsafe_var}} ${'x'.repeat(240)}`,
      auth: { mode: 'none' },
      servers: [{ serverKey: 'main', serverName: 'notes', url: 'https://notes.example/mcp' }],
    },
  ];
  const { apply, SESSION_CATALOG_HINT } = await import('../lib/index.js');
  const execute = (name, args = {}, exec = {}) => host.tools.defs.get(`mcp_connector_${name}`).execute(args, exec);
  try {
    await apply(host.ctx, baseConfig({ connectors }));
    const section = registeredSections.get('mcp-connector:session-catalog');
    assert.ok(section, 'registers the fixed systemPrompt section');
    assert.equal(section.order, 3100);
    assert.equal(section.interpolate, false);

    // 固定发现提示：逐字等于导出的常量，不含任何工作区/连接/工具数据 (#329 P1)。
    // Host 会把段落作为 system 消息写进历史，动态目录会在切换工作区后残留旧文本。
    assert.equal(section.text(), SESSION_CATALOG_HINT);
    assert.equal(section.text({}), SESSION_CATALOG_HINT);
    assert.equal(section.text({ agent: agent1 }), SESSION_CATALOG_HINT);
    assert.equal(section.text({ scope: agent2 }), SESSION_CATALOG_HINT);
    assert.match(SESSION_CATALOG_HINT, /mcp_connector_session_tools/);
    assert.match(SESSION_CATALOG_HINT, /action=status/);
    assert.match(SESSION_CATALOG_HINT, /connectionKey/);

    // 配置两个 session 连接与一个 ws2 专属连接 + 治理拒绝条
    const connectCrm = await host.webCall('connect', { connectorId: 'conn-summary' });
    assert.equal(connectCrm.ok, true, connectCrm.message);
    const crmKey = [...host.tables.get('connections').entries()].map(([, r]) => r).find((r) => r.serverName === 'crm').key;
    const modeCrm = await host.webCall('setInjectionMode', { key: crmKey, mode: 'session' });
    assert.equal(modeCrm.ok, true, modeCrm.message);

    const connectNotes = await host.webCall('connect', { connectorId: 'conn-desc-only' });
    assert.equal(connectNotes.ok, true, connectNotes.message);
    const notesKey = [...host.tables.get('connections').entries()].map(([, r]) => r).find((r) => r.serverName === 'notes').key;
    const modeNotes = await host.webCall('setInjectionMode', { key: notesKey, mode: 'session' });
    assert.equal(modeNotes.ok, true, modeNotes.message);

    const cfgWs2 = await execute('configure', {
      name: 'Custom WS2', serverName: 'ws2', url: 'https://ws2.example/mcp',
      description: '  Custom   purpose\nline2  ', injectionMode: 'session',
    });
    assert.equal(cfgWs2.ok, true, cfgWs2.message);
    const ws2Key = [...host.tables.get('connections').entries()].map(([, r]) => r).find((r) => r.serverName === 'ws2').key;
    const previewScope = await execute('scope', {
      action: 'preview', key: ws2Key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-2',
    });
    assert.equal((await execute('scope', {
      action: 'apply', key: ws2Key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-2',
      expectedRevision: previewScope.detail.baseRevision,
    })).ok, true);

    const govPreview = await execute('policy', {
      action: 'preview', scope: 'tool', connectorId: 'conn-summary', serverName: 'crm', toolName: 'denied', effect: 'deny',
    });
    assert.equal((await execute('policy', {
      action: 'apply', scope: 'tool', connectorId: 'conn-summary', serverName: 'crm', toolName: 'denied', effect: 'deny',
      expectedRevision: govPreview.detail.baseRevision,
    })).ok, true);

    // 实时目录只经 status 返回：净化后的描述、真实工具计数、稳定 connectionKey。
    const sessStatus = await execute('session_tools', { action: 'status' }, { agent: agent1 });
    assert.equal(sessStatus.ok, true, sessStatus.message);
    const crmEntry = sessStatus.detail.connections.find((item) => item.connectionKey === crmKey);
    assert.equal(crmEntry.description, 'Short summary from catalog');
    assert.equal(crmEntry.toolCount, 2);
    assert.equal(Object.hasOwn(crmEntry, 'key'), false, '目录条目只暴露 connectionKey，不再复制 key');
    const notesEntry = sessStatus.detail.connections.find((item) => item.connectionKey === notesKey);
    assert.equal(notesEntry.toolCount, 1);
    assert.equal(notesEntry.description.length, 200, '描述在 status 里仍按单行截断');
    // 工作区 2 的 Agent 看到全局 CRM/Notes 与工作区 2 专属 WS2。
    const sessStatusWs2 = await execute('session_tools', { action: 'status' }, { agent: agent2 });
    assert.deepEqual(sessStatusWs2.detail.connections.map((item) => item.connectionKey).sort(), [crmKey, notesKey, ws2Key].sort());
    // 提示文本在任何工作区、任何 Agent 下都不含这些目录内容。
    for (const text of [section.text({ agent: agent1 }), section.text({ agent: agent2 })]) {
      assert.doesNotMatch(text, /CRM|Notes|Custom WS2|probe_echo/);
    }

    // mcp_connector_status 仍展示连接用途摘要（工具结果，不进入 system prompt）。
    const statusRes = await execute('status');
    assert.equal(statusRes.detail.items.find((it) => it.key === crmKey).description, 'Short summary from catalog');

    // 只给 connectionKey 就能浏览该连接的工具：显示名可改可重名，复制它匹配不到工具 (#329 P2)。
    await waitFor(() => [...host.tables.get('tool_catalog').entries()].length >= 2);
    const browseNotes = await execute('session_tools', { action: 'search', connectionKey: notesKey }, { agent: agent1 });
    assert.equal(browseNotes.ok, true, browseNotes.message);
    assert.ok(browseNotes.detail.items.length >= 1, 'connectionKey 单独即可浏览该连接的工具');
    assert.ok(browseNotes.detail.items.every((item) => item.connectionKey === notesKey));
    assert.equal(browseNotes.detail.items[0].injectionMode, 'session');
    assert.equal(browseNotes.detail.items[0].cached, true);
    assert.equal(browseNotes.detail.items[0].hostObserved, false);
    assert.equal(browseNotes.detail.items[0].activatable, false);
    assert.equal(browseNotes.detail.items[0].unavailableReason, 'host-not-observed');
    assert.match(browseNotes.message, /Host 尚未观察到/);
    const previewNotes = await execute('session_tools', {
      action: 'preview-activate', connectionKey: notesKey, publicNames: [browseNotes.detail.items[0].publicName],
    }, { agent: agent1 });
    assert.equal(previewNotes.ok, false);
    assert.match(previewNotes.message, /Host 尚未观察到工具/);

    // 负对照：同一不可见工具名仅切换 Host 全局注册状态，可见连接 key 的
    // preview/activate 归属拒绝必须逐字一致，不能泄露隐藏工具的注册状态。
    const hiddenProbe = 'mcp__ws2__query';
    const hiddenDef = host.tools.defs.get(hiddenProbe);
    assert.ok(hiddenDef, '负对照工具初始已注册到 Host');
    const hiddenOutcomes = [];
    try {
      host.tools.defs.delete(hiddenProbe);
      hiddenOutcomes.push(await execute('session_tools', {
        action: 'preview-activate', connectionKey: crmKey, publicNames: [hiddenProbe],
      }, { agent: agent1 }));
      hiddenOutcomes.push(await execute('session_tools', {
        action: 'activate', connectionKey: crmKey, publicNames: [hiddenProbe],
        expectedRevision: sessStatus.detail.revision, confirmed: true,
      }, { agent: agent1 }));
      host.tools.defs.set(hiddenProbe, hiddenDef);
      hiddenOutcomes.push(await execute('session_tools', {
        action: 'preview-activate', connectionKey: crmKey, publicNames: [hiddenProbe],
      }, { agent: agent1 }));
      hiddenOutcomes.push(await execute('session_tools', {
        action: 'activate', connectionKey: crmKey, publicNames: [hiddenProbe],
        expectedRevision: sessStatus.detail.revision, confirmed: true,
      }, { agent: agent1 }));
    } finally {
      host.tools.defs.set(hiddenProbe, hiddenDef);
    }
    for (const outcome of hiddenOutcomes) {
      assert.equal(outcome.ok, false);
      assert.match(outcome.message, /不属于连接/);
      assert.doesNotMatch(outcome.message, /Host 尚未观察到工具/);
    }
    assert.equal(hiddenOutcomes[0].message, hiddenOutcomes[2].message, '未注册/已注册的 preview 归属拒绝一致');
    assert.equal(hiddenOutcomes[1].message, hiddenOutcomes[3].message, '未注册/已注册的 activate 归属拒绝一致');
    assert.equal((await execute('session_tools', { action: 'status' }, { agent: agent1 })).detail.revision,
      sessStatus.detail.revision, '归属拒绝不得改变激活状态');

    const browseCrm = await execute('session_tools', { action: 'search', connectionKey: crmKey }, { agent: agent1 });
    assert.equal(browseCrm.ok, true, browseCrm.message);
    const allowedCrm = browseCrm.detail.items.find((item) => item.publicName === 'mcp__crm__read');
    assert.equal(allowedCrm.activatable, true, '可激活项才给出正向承诺');
    const deniedCrm = browseCrm.detail.items.find((item) => item.publicName === 'mcp__crm__denied');
    assert.ok(deniedCrm, '搜索仍列出治理拒绝工具并说明不可激活');
    assert.equal(deniedCrm.hostObserved, true);
    assert.equal(deniedCrm.activatable, false);
    assert.equal(deniedCrm.unavailableReason, 'policy-denied');
    assert.match(browseCrm.message, /当前不可激活/);
    assert.doesNotMatch(browseCrm.message, /Host 尚未观察到/);
    const previewDenied = await execute('session_tools', {
      action: 'preview-activate', connectionKey: crmKey, publicNames: ['mcp__crm__denied'],
    }, { agent: agent1 });
    assert.equal(previewDenied.ok, false);
    assert.match(previewDenied.message, /治理策略拒绝/);
    const directBrowse = await execute('tool_search', { connectionKey: notesKey }, { agent: agent1 });
    assert.equal(directBrowse.ok, true, directBrowse.message);
    assert.ok(directBrowse.detail.items.length >= 1);
    assert.ok(directBrowse.detail.items.every((item) => item.connectionKey === notesKey));
    assert.equal(directBrowse.detail.items[0].injectionMode, 'session');
    const byDisplayName = await execute('session_tools', { action: 'search', query: 'Notes' }, { agent: agent1 });
    assert.equal(byDisplayName.detail.items.length, 0, '显示名不是工具关键词');
    const emptySearch = await execute('session_tools', { action: 'search' }, { agent: agent1 });
    assert.equal(emptySearch.ok, false);
    assert.match(emptySearch.message, /connectionKey/);
    const unknownKey = await execute('session_tools', { action: 'search', connectionKey: 'missing-connection' }, { agent: agent1 });
    assert.equal(unknownKey.ok, false);

    // 切换注入模式 always -> 实时目录立即移除该连接，但提示文本保持逐字不变。
    assert.equal((await host.webCall('setInjectionMode', { key: crmKey, mode: 'always' })).ok, true);
    const afterMode = await execute('session_tools', { action: 'status' }, { agent: agent1 });
    assert.equal(afterMode.detail.connections.some((item) => item.connectionKey === crmKey), false);
    assert.equal(section.text({ agent: agent1 }), SESSION_CATALOG_HINT);

    // 提示文本不读 Host 工具注册表：注册表读取失败时仍稳定、不抛错。
    const origDefs = host.tools.definitions;
    host.tools.definitions = () => { throw new Error('definitions down'); };
    assert.equal(section.text({ agent: agent1 }), SESSION_CATALOG_HINT);
    host.tools.definitions = origDefs;
  } finally {
    for (const dispose of host.disposers.reverse()) await dispose();
  }
  assert.ok(sectionsDisposed.includes('mcp-connector:session-catalog'));
});

test('session allowlist shares activation with /mcp and hides a stale connection after a peer edit', async t => {
  mockDiscoveryFetch(t, () => {});
  const registered = new Set();
  const first = await installReports(t, { commands: { register(command) {
    registered.add(command);
    return () => registered.delete(command);
  } } });
  assert.equal(registered.size, 1);
  const [command] = registered;
  assert.equal(command.name, 'mcp');
  const agent = first.agents[1];
  const run = rawInput => command.handler({ rawInput, agent });
  const summary = () => first.tools.defs.get('mcp_connector_session_tools').execute({ action: 'status' }, { agent });
  assert.equal((await first.set([], (await first.read()).revision, 'session')).ok, true);
  assert.match((await run('')).text, /server:reports/);
  assert.equal((await run('add server:reports')).kind, 'success');
  assert.equal((await summary()).detail.activeCount, 1);
  assert.equal((await run('drop server:reports')).kind, 'success');
  assert.equal((await summary()).detail.activeCount, 0);
  const peer = await allowlistFixture(t, { shared: first });
  await selectSession(peer);
  assert.deepEqual((await summary()).detail.connections, []);
  assert.doesNotMatch((await run('')).text, /server:reports/);
  assert.equal((await run('add server:reports')).kind, 'error');
  first.check();
  await first.dispose();
  assert.equal(registered.size, 0);
});

test('session allowlist keeps /mcp and the session catalog in sync with remote stdio confirmation', async t => {
  let command;
  const host = await remoteReports(t, { commands: { register(def) { command = def; } } });
  assert.equal((await host.set([], (await host.read()).revision, 'session')).ok, true);
  const agent = host.agents[0];
  const check = async visible => {
    const status = await host.tools.defs.get('mcp_connector_session_tools').execute({ action: 'status' }, { agent });
    assert.deepEqual(status.detail.connections.map(item => item.connectionKey), visible ? [host.key] : []);
    assert.equal((await command.handler({ rawInput: '', agent })).text.includes('server:reports'), visible);
  };
  await check(true);
  const changed = await host.installCard({ args: ['updated.js'] });
  await check(false);
  host.check();
  assert.equal((await host.confirm(changed)).ok, true);
  await check(true);
});

test('session status and action results do not expose a stale allowlist connection', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await allowlistFixture(t);
  assert.equal((await first.install()).ok, true);
  assert.equal((await first.set([], (await first.read()).revision, 'session')).ok, true);
  const sessionA = first.tools.defs.get('mcp_connector_session_tools');
  const agentA = first.agents[1];
  const before = await sessionA.execute({ action: 'status' }, { agent: agentA });
  assert.equal(before.ok, true, before.message);
  assert.ok(before.detail.connections.some((item) => item.connectionKey === first.key));

  const second = await allowlistFixture(t, { shared: first });
  assert.equal((await second.set(['private-a'], (await second.read()).revision)).ok, true);
  const sessionB = second.tools.defs.get('mcp_connector_session_tools');
  const agentB = second.agents[1];
  for (const action of ['preview-activate', 'activate']) {
    const known = await sessionB.execute({
      action, connectionKey: first.key, publicNames: [first.name], expectedRevision: 0, confirmed: true,
    }, { agent: agentB });
    const missing = await sessionB.execute({
      action, connectionKey: 'missing-connection', publicNames: [first.name], expectedRevision: 0, confirmed: true,
    }, { agent: agentB });
    assert.equal(known.ok, false);
    assert.equal(known.message, missing.message, `新鲜 Host private-b 的 ${action} 不泄露已知 key`);
    assert.match(known.message, /连接不存在或不可见/);
    assert.doesNotMatch(known.message, /json-reports|Reports/);
  }

  const after = await sessionA.execute({ action: 'status' }, { agent: agentA });
  assert.equal(after.ok, true, after.message);
  assert.equal(after.detail.connections.some((item) => item.connectionKey === first.key), false);
  for (const action of ['preview-activate', 'activate']) {
    const known = await sessionA.execute({
      action, connectionKey: first.key, publicNames: [first.name], expectedRevision: 0, confirmed: true,
    }, { agent: agentA });
    const missing = await sessionA.execute({
      action, connectionKey: 'missing-connection', publicNames: [first.name], expectedRevision: 0, confirmed: true,
    }, { agent: agentA });
    assert.equal(known.ok, false);
    assert.equal(known.message, missing.message, `陈旧 Host 的 ${action} 不泄露已知 key`);
    assert.match(known.message, /连接不存在或不可见/);
    assert.doesNotMatch(known.message, /json-reports|Reports/);
  }
  const deactivated = await sessionA.execute({ action: 'deactivate', expectedRevision: 0 }, { agent: agentA });
  assert.equal(deactivated.ok, true, deactivated.message);
  assert.equal(deactivated.detail.connections.some((item) => item.connectionKey === first.key), false);

  const statusB = await second.tools.defs.get('mcp_connector_session_tools').execute({ action: 'status' }, { agent: second.agents[0] });
  assert.equal(statusB.ok, true, statusB.message);
  assert.equal(statusB.detail.connections.some((item) => item.connectionKey === first.key), false);
});

test('session allowlist covers a late registration until its queued rollback completes', async t => {
  mockDiscoveryFetch(t, () => {});
  const hold = setInterval(() => {}, 1000);
  t.after(() => clearInterval(hold));
  let resume;
  const delayed = new Promise(resolve => { resume = resolve; });
  const host = await allowlistFixture(t, { startupTimeoutMs: 1000, loaderHooks: {
    async onCreate() { await delayed; },
  } });
  const result = await host.install({ injectionMode: host.mode });
  assert.equal(result.ok, false);
  assert.equal(await host.record(), undefined);
  host.check();
  let removed = false;
  t.mock.method(host.loader, 'remove', async () => {
    host.check();
    removed = true;
  });
  resume();
  await waitFor(() => removed);
});

// Inspect the live Agent inside storage callbacks, before control returns to the
// caller. Assert afterwards: storage failures are normally caught by the API.
function observeSessionAccess(host, agent) {
  const observations = [];
  return {
    sample(phase) {
      const hidden = [...agent.blocks].some(block => block.includes(host.name));
      const denied = [...host.tools.guards].some(guard => guard({ name: host.name, agent }));
      observations.push({ phase, hidden, denied });
    },
    assertBlocked(...phases) {
      for (const phase of phases) assert.ok(observations.some(o => o.phase === phase), 'missing phase: ' + phase);
      assert.deepEqual(observations.filter(o => !o.hidden || !o.denied), []);
      observations.length = 0;
    },
  };
}

async function reviewedProjectImport(host, url) {
  const [inside] = host.agents;
  const project = host.ctx.workspaceRegistry.list()[0];
  host.ctx.workspaceRegistry.list = () => [{ ...project, sessionIds: [inside.id] }];
  const draft = {
    scope: 'project', workspaceId: project.id,
    json: JSON.stringify({ mcpServers: { reports: { url, injectionMode: 'always' } } }),
  };
  const [{ id, token, overwriteToken }] = (await host.webCall('previewJsonImport', draft)).detail.entries;
  return { ...draft, selection: [{ id, token, overwriteToken }] };
}

for (const persistSecrets of [true, false]) {
  test('session allowlist guards project-only registration before publication, persistSecrets=' + persistSecrets, async t => {
    mockDiscoveryFetch(t, () => {});
    const host = await allowlistFixture(t, { persistSecrets });
    const [inside, outside] = host.agents;
    const access = observeSessionAccess(host, outside);
    const create = host.loader.create.bind(host.loader);
    t.mock.method(host.loader, 'create', async options => {
      await create(options);
      access.sample('registered before publish');
    });
    const draft = await reviewedProjectImport(host, 'https://reports.example.test/project');
    const result = await host.webCall('enableJsonImport', draft);
    assert.ok(result.ok, result.message);
    access.assertBlocked('registered before publish');
    assert.equal(Boolean(await host.record()), persistSecrets);
    host.check(inside.id);
  });

  test('session allowlist guards a project-only update while timeout cleanup drains, persistSecrets=' + persistSecrets, async t => {
    mockDiscoveryFetch(t, () => {});
    const host = await installReports(t, { persistSecrets, startupTimeoutMs: 1000 });
    const startup = holdStartup(t);
    const url = 'https://reports.example.test/project';
    const current = () => host.loader.resolve('mcp-' + host.key).options.config.url;
    const original = current();
    const access = observeSessionAccess(host, host.agents[1]);
    const update = host.loader.update.bind(host.loader);
    t.mock.method(host.loader, 'update', async (id, patch) => {
      // A loader may queue the restoration until its active update settles.
      if (patch.config?.url === original) await startup.pending;
      await update(id, patch);
      if (patch.config?.url === url) {
        access.sample('project update');
        await startup.pending;
      }
    });
    const draft = await reviewedProjectImport(host, url);
    await expectStartupTimeout(host.webCall('enableJsonImport', draft));
    // The original global binding returns before the replacement client is gone.
    assert.deepEqual((await host.tables.get('connection_scopes').get('active')).bindings, []);
    assert.equal(current(), url);
    access.sample('scope rolled back');
    startup.resume();
    await waitFor(() => current() === original && ![...host.agents[0].blocks].some(block => block.includes(host.name)));
    access.assertBlocked('project update', 'scope rolled back');
    host.check('private-a', 'private-b');
  });
}

test('session allowlist removes a project-only client after partial registration fails', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await allowlistFixture(t);
  const create = host.loader.create.bind(host.loader);
  t.mock.method(host.loader, 'create', async options => {
    await create(options);
    throw new Error('registration failed after publishing the client');
  });
  const draft = await reviewedProjectImport(host, 'https://reports.example.test/project');
  const result = await host.webCall('enableJsonImport', draft);
  assert.equal(result.ok, false);
  assert.equal(await host.record(), undefined);
  assert.equal(host.loader.entries.size, 0);
});

async function projectReportsFixture(t) {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t);
  const [inside, outside] = host.agents;
  const project = host.ctx.workspaceRegistry.list()[0];
  host.ctx.workspaceRegistry.list = () => [{ ...project, sessionIds: [inside.id] }];
  const move = { key: host.key, mode: 'move', targetScope: 'project', targetWorkspaceId: project.id };
  const preview = await host.webCall('previewConnectionScope', move);
  const scoped = await host.webCall('applyConnectionScope', { ...move, expectedRevision: preview.detail.baseRevision });
  assert.equal(scoped.ok, true, scoped.message);
  host.check(inside.id);
  const replace = async () => host.webCall('enableJsonImport', { ...await previewRestrictedImport(host), scope: 'global' });
  return { host, inside, outside, replace };
}

test('session allowlist protects an expanded workspace scope through snapshot, save and rollback', async t => {
  const { host, inside, outside, replace } = await projectReportsFixture(t);
  const access = observeSessionAccess(host, outside);
  const scopes = host.tables.get('connection_scopes');
  const snapshots = host.tables.get('snapshots');
  const connections = host.tables.get('connections');
  const putScope = scopes.put.bind(scopes);
  const putSnapshot = snapshots.put.bind(snapshots);
  const putConnection = connections.put.bind(connections);
  t.mock.method(scopes, 'put', async (key, doc) => {
    const target = doc.bindings.find(row => row.connectionKey === host.key);
    access.sample(target.global ? 'expand scope' : 'restore scope');
    return putScope(key, doc);
  });
  t.mock.method(snapshots, 'put', async (...args) => {
    access.sample('snapshot');
    return putSnapshot(...args);
  });
  let fail = true;
  t.mock.method(connections, 'put', async (key, row) => {
    access.sample(row.injectionMode === host.mode ? 'save' : 'restore connection');
    if (fail) {
      fail = false;
      throw new Error('simulated connection write failure');
    }
    return putConnection(key, row);
  });
  assert.equal((await replace()).ok, false);
  access.assertBlocked('expand scope', 'snapshot', 'save', 'restore connection', 'restore scope');
  host.check(inside.id);
  assert.equal((await host.record()).injectionMode, 'always');

  const saved = await replace();
  assert.equal(saved.ok, true, saved.message);
  access.assertBlocked('expand scope', 'snapshot', 'save');
  host.check();
  assert.deepEqual((await host.record()).sessionAllowlist.sessionIds, []);
  await selectSession(host, [outside.id]);
});

async function addWiki(host) {
  const added = await host.tools.defs.get('mcp_connector_import_json').execute({ json: JSON.stringify({
    mcpServers: { wiki: { url: 'https://wiki.example.test/mcp' } },
  }) });
  assert.equal(added.ok, true, added.message);
}

test('session allowlist serializes competing scope updates with rollback of a failed import', async t => {
  const { host, inside, replace } = await projectReportsFixture(t);
  await addWiki(host);
  const move = { key: 'json-wiki', mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1' };
  const applyMove = async () => {
    const preview = await host.webCall('previewConnectionScope', move);
    return host.webCall('applyConnectionScope', { ...move, expectedRevision: preview.detail.baseRevision });
  };
  let competing;
  t.mock.method(host.tables.get('snapshots'), 'put', async () => {
    competing = applyMove();
    await new Promise(resolve => setImmediate(resolve));
    throw new Error('snapshot failed during scope update');
  });
  assert.equal((await replace()).ok, false);
  const stale = await competing;
  assert.equal(stale.ok, false, 'preview taken during the failed import must expire');
  assert.match(stale.message, /重新预览/);
  host.check(inside.id);
  const fresh = await applyMove();
  assert.equal(fresh.ok, true, fresh.message);
  host.check(inside.id);
});

test('session allowlist stays enforced if the previous workspace scope cannot be restored', async t => {
  const { host, outside, replace } = await projectReportsFixture(t);
  const access = observeSessionAccess(host, outside);
  const scopes = host.tables.get('connection_scopes');
  const put = scopes.put.bind(scopes);
  t.mock.method(scopes, 'put', async (key, doc) => {
    if (doc.bindings.find(row => row.connectionKey === host.key).global) return put(key, doc);
    access.sample('rollback');
    throw new Error('simulated scope rollback failure');
  });
  t.mock.method(host.tables.get('snapshots'), 'put', async () => {
    access.sample('snapshot');
    throw new Error('simulated snapshot failure');
  });
  assert.equal((await replace()).ok, false);
  access.sample('after failed rollback');
  access.assertBlocked('snapshot', 'rollback', 'after failed rollback');
  await host.dispose();
  const reopened = await allowlistFixture(t, { shared: host });
  reopened.check();
  const result = await reopened.webCall('sessionAllowlist', { key: reopened.key });
  assert.equal(result.ok, false);
  assert.match(result.message, /完整存储备份/);
  assert.equal((await reopened.webCall('createSnapshot')).ok, false);
});

test('session allowlist protects a new DSH JSON reader opened between scope publication and rollback', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const { open, openDomain } = await realStorageFixture(t);
  const host = await open(true);
  const move = { key: host.key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1' };
  const preview = await host.webCall('previewConnectionScope', move);
  const result = await host.webCall('applyConnectionScope', { ...move, expectedRevision: preview.detail.baseRevision });
  assert.equal(result.ok, true, result.message);
  let reader, during;
  t.mock.method(host.tables.get('snapshots'), 'put', async () => {
    reader = protectSessionStorage(await openDomain(), message => message);
    t.after(() => reader.close());
    during = reader.blocked();
    throw new Error('interrupted snapshot');
  });
  const saved = await host.webCall('enableJsonImport', { ...await previewRestrictedImport(host), scope: 'global' });
  assert.equal(saved.ok, false);
  assert.equal(during[0]?.serverName, 'reports');
  assert.equal(reader.blocked()[0]?.serverName, 'reports');
  assert.throws(() => reader.assertCurrent(), /重新加载/);
  host.check();
  const clean = await open();
  clean.check();
  assert.equal((await clean.webCall('createSnapshot')).ok, true);
});

async function prepareTwoConnectionRestore(host) {
  await addWiki(host);
  const snapshot = await host.webCall('createSnapshot');
  assert.equal(snapshot.ok, true, snapshot.message);
  await selectSession(host, []);
  return snapshot.detail.id;
}

test('session allowlist guards an independent JSON reader through multi-record restore and successful publication', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const { open, openDomain } = await realStorageFixture(t);
  const host = await open(true);
  const snapshotId = await prepareTwoConnectionRestore(host);
  const tab = host.tables.get('connections');
  const put = tab.put.bind(tab);
  let reader, during;
  t.mock.method(tab, 'put', async (key, row) => {
    if (key === 'json-wiki') {
      reader = protectSessionStorage(await openDomain(), message => message);
      t.after(() => reader.close());
      during = reader.blocked();
    }
    return put(key, row);
  });
  const restored = await host.webCall('restoreSnapshot', { snapshotId });
  assert.equal(restored.ok, true, restored.message);
  assert.equal((await reader.tables.get('connections').get(host.key)).injectionMode, 'always');
  assert.equal(during[0]?.serverName, 'reports');
  assert.equal(reader.blocked()[0]?.serverName, 'reports');
  await assert.rejects(reader.tables.get('tool_catalog').delete(host.key), /重新加载/);
  host.check('private-a', 'private-b');
  (await open()).check('private-a', 'private-b');
});

test('session allowlist blocks a partially restored JSON file across restart when rollback also fails', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { open } = await realStorageFixture(t);
  const host = await open(true);
  const snapshotId = await prepareTwoConnectionRestore(host);
  const table = host.tables.get('connections');
  const put = table.put.bind(table);
  t.mock.method(table, 'put', async (key, row) => {
    if (key === 'json-wiki' || row.injectionMode === host.mode) throw new Error('storage unavailable');
    return put(key, row);
  });
  const result = await host.webCall('restoreSnapshot', { snapshotId });
  assert.equal(result.ok, false);
  assert.match(result.message, /完整存储备份/);
  host.check();
  await host.dispose();
  const restarted = await open();
  assert.equal((await restarted.record()).injectionMode, 'always', 'first row was published before the failure');
  restarted.check();
  assert.equal((await restarted.webCall('createSnapshot')).ok, false);
});

test('session allowlist stays enforced until the whole snapshot restore commits or rolls back', async t => {
  mockDiscoveryFetch(t, () => {});
  const host = await installReports(t);
  const snapshotId = await prepareTwoConnectionRestore(host);

  const access = observeSessionAccess(host, host.agents[0]);
  const connections = host.tables.get('connections');
  const put = connections.put.bind(connections);
  let fail = true;
  t.mock.method(connections, 'put', async (key, row) => {
    if (key === host.key) {
      access.sample(row.injectionMode === host.mode ? 'restore original' : 'first write');
    } else if (key === 'json-wiki') {
      access.sample('second write');
      if (fail) {
        fail = false;
        throw new Error('simulated second write failure');
      }
    }
    return put(key, row);
  });
  const restore = () => host.webCall('restoreSnapshot', { snapshotId });
  assert.equal((await restore()).ok, false);
  access.assertBlocked('first write', 'second write', 'restore original');
  host.check();
  assert.deepEqual((await host.record()).sessionAllowlist.sessionIds, []);

  const restored = await restore();
  assert.equal(restored.ok, true, restored.message);
  access.assertBlocked('first write', 'second write');
  host.check('private-a', 'private-b');
  assert.equal((await host.record()).injectionMode, 'always');
});

for (const phase of ['storage open', 'catalog read']) {
  test('session allowlist protects surviving tools during hot reload at ' + phase, { timeout: 10000 }, async t => {
    mockDiscoveryFetch(t, () => {});
    const { apply } = await import('../lib/index.js');
    const host = await installReports(t);
    await selectSession(host);
    const { tools, agents: [a, b], ctx, loader, key, name } = host;
    // The Host owns this MCP entry independently of the connector fiber.
    // Keep its loader, tool definition and live Agents across the restart.
    const entry = loader.resolve('mcp-' + key);
    const control = 'unrelated_local_tool';
    tools.register({ name: control, parameters: { type: 'object' } });
    tools.register({ name: 'mcp__other__read', parameters: { type: 'object' } });
    const access = (agent, tool) => ({
      visible: tools.schemas().some(schema => schema.name === tool)
        && ![...agent.blocks].some(block => block.includes(tool)),
      denied: [...tools.guards].some(guard => guard({ name: tool, agent })),
    });
    const allowed = { visible: true, denied: false };
    const blocked = { visible: false, denied: true };
    assert.deepEqual(access(a, name), allowed);
    assert.deepEqual(access(b, name), blocked);
    await host.dispose();

    const [target, method] = phase === 'storage open'
      ? [ctx.storageDomain, 'open'] : [host.tables.get('catalog'), 'get'];
    const original = target[method].bind(target);
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    t.mock.method(target, method, async (...args) => {
      enter();
      await gate;
      return original(...args);
    });
    const restart = apply(ctx, baseConfig({ __grantJournalDir: null }));
    await Promise.race([entered, restart.then(() => assert.fail('reload skipped ' + phase))]);
    try {
      assert.equal(loader.resolve('mcp-' + key), entry);
      assert.ok(tools.defs.has(name), 'retained MCP tool must actually be registered');
      assert.deepEqual(access(b, name), blocked, phase);
      assert.deepEqual(access(b, control), allowed);
    } finally {
      release();
      await restart;
    }
    assert.deepEqual(access(a, name), allowed);
    assert.deepEqual(access(b, name), blocked);
    assert.deepEqual(access(b, control), allowed);
    assert.deepEqual(access(b, 'mcp__other__read'), allowed);
  });
}

test('session allowlist blocks stale memory-only dispatch after a workspace change in real DSH JSON', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { open, file } = await realStorageFixture(t);
  const first = await open(true, { persistSecrets: false });
  const stale = await open(true, { persistSecrets: false });
  const [inside, outside] = first.agents;
  const project = first.ctx.workspaceRegistry.list()[0];
  for (const host of [first, stale]) {
    host.ctx.workspaceRegistry.list = () => [{ ...project, sessionIds: [inside.id] }];
    assert.equal(await host.record(), undefined);
    host.check(inside.id, outside.id);
  }
  const moved = await first.webCall('applyConnectionScope', {
    key: first.key, mode: 'move', targetScope: 'project', targetWorkspaceId: project.id, expectedRevision: 0,
  });
  assert.equal(moved.ok, true, moved.message);
  first.check(inside.id);
  const tables = JSON.parse(await readFile(file, 'utf8')).tables;
  assert.equal(tables.connections?.[first.key], undefined);
  assert.deepEqual(tables.connection_scopes.active.bindings, [
    { connectionKey: first.key, global: false, projects: [project.id] },
  ]);
  // The old runtime still holds a global binding. Both discovery and dispatch
  // must stay blocked until it reloads the affected connection.
  const denied = [...stale.tools.guards].some(guard => guard({ name: stale.name, agent: stale.agents[1] }));
  assert.equal(denied, true, 'the stale Host must reject dispatch outside the new workspace');
  stale.check();
  const write = await stale.webCall('applyPolicy', {
    connectorId: JSON_CONNECTOR_ID, scope: 'connection', effect: 'deny', expectedRevision: 0,
  });
  assert.equal(write.ok, false, write.message);
  assert.match(write.message, /重新加载/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).tables.connection_scopes, tables.connection_scopes);
});

test('session allowlist refuses an old workspace binding on a reviewed import with no persistent writes', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { open } = await realStorageFixture(t);
  const first = await open(true, { persistSecrets: false });
  const stale = await open(true, { persistSecrets: false });
  const draft = { scope: 'global', json: JSON.stringify({ mcpServers: {
    reports: { url: 'https://reports.example.test/replacement' },
  } }) };
  const [{ id, token, overwriteToken }] = (await stale.webCall('previewJsonImport', draft)).detail.entries;
  assert.ok(overwriteToken);
  const moved = await first.webCall('applyConnectionScope', {
    key: first.key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1', expectedRevision: 0,
  });
  assert.equal(moved.ok, true, moved.message);
  const update = t.mock.method(stale.loader, 'update');
  const result = await stale.webCall('enableJsonImport', { ...draft, selection: [{ id, token, overwriteToken }] });
  assert.equal(result.ok, false, result.message);
  assert.match(result.message, /重新加载/);
  assert.equal(update.mock.callCount(), 0);
  stale.check();
});

test('session allowlist prevents an empty Host overwriting a workspace-only edit in real DSH JSON', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const { open, openDomain, file } = await realStorageFixture(t);
  const first = await open(true, { persistSecrets: false });
  const reader = async () => {
    const domain = protectSessionStorage(await openDomain(), message => message);
    t.after(() => domain.close());
    return domain;
  };
  const stale = await reader();
  const idle = await reader(); // No watcher, local connection or read until after rollback.
  const moved = await first.webCall('applyConnectionScope', {
    key: first.key, mode: 'move', targetScope: 'project', targetWorkspaceId: 'workspace-1', expectedRevision: 0,
  });
  assert.equal(moved.ok, true, moved.message);
  const write = host => host.tables.get('snapshots').put('unrelated', { key: 'unrelated' });
  const readScope = async () => JSON.parse(await readFile(file, 'utf8')).tables.connection_scopes?.active;
  const project = await readScope();
  assert.equal(project.bindings[0].global, false);
  const error = await write(stale).then(() => null, reason => reason);
  assert.deepEqual(await readScope(), project, 'an unrelated write must not erase the project binding');
  assert.match(error?.message ?? '', /重新加载/);
  const back = await first.webCall('rollbackConnectionScope', { rollbackRevision: 0, expectedRevision: project.revision });
  assert.equal(back.ok, true, back.message);
  await assert.rejects(write(idle), /重新加载/);
  const fresh = await reader();
  await write(fresh);
  const restored = await readScope();
  assert.equal(restored.revision, 2);
  assert.deepEqual(restored.bindings, []);
  assert.deepEqual(restored.history.at(-1).bindings, project.bindings);
});

test('session allowlist blocks stale dispatch and whole-domain writes after a governance-only deny', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const { protectSessionStorage } = await import('../lib/session-storage.js');
  const { open, openDomain, file } = await realStorageFixture(t);
  const first = await open(true);
  await selectSession(first);
  const second = await open();
  const idle = protectSessionStorage(await openDomain(), message => message);
  t.after(() => idle.close());
  const unrelated = 'mcp__other__read';
  second.tools.register({ name: unrelated, parameters: { type: 'object' } });
  second.check('private-a');
  const rule = { connectorId: JSON_CONNECTOR_ID, scope: 'tool', serverName: 'reports', toolName: 'probe_echo', effect: 'deny' };
  const result = await first.webCall('applyPolicy', { ...rule, expectedRevision: 0 });
  assert.equal(result.ok, true, result.message);
  first.check();
  second.check();
  for (const agent of second.agents) {
    assert.equal([...agent.blocks].some(block => block.includes(unrelated)), false);
    assert.equal([...second.tools.guards].some(guard => guard({ name: unrelated, agent })), false);
  }
  assert.equal((await second.webCall('createSnapshot')).ok, false);
  assert.equal((await first.webCall('createSnapshot')).ok, true);
  const readPolicy = async () => JSON.parse(await readFile(file, 'utf8')).tables.governance.active;
  assert.equal((await readPolicy()).rules[0].effect, 'deny');
  const fresh = await open();
  fresh.check();
  assert.equal((await fresh.webCall('createSnapshot')).ok, true);
  const rollback = await first.webCall('rollbackPolicy', { rollbackRevision: 0, expectedRevision: result.detail.revision });
  assert.equal(rollback.ok, true, rollback.message);
  first.check('private-a');
  second.check();
  fresh.check();
  // A separate reader never observed the intermediate deny.
  await assert.rejects(idle.tables.get('tool_catalog').delete(first.key), /重新加载/);
  assert.equal((await readPolicy()).revision, 2);
  (await open()).check('private-a');
});

for (const method of ['applyPolicy', 'rollbackPolicy']) {
  test('session allowlist serializes a governance deny with a concurrent ' + method, async t => {
    mockDiscoveryFetch(t, () => {});
    const host = await installReports(t);
    await selectSession(host);
    const connection = { connectorId: JSON_CONNECTOR_ID, scope: 'connection' };
    const initial = await host.webCall('applyPolicy', { ...connection, effect: 'allow', expectedRevision: 0 });
    assert.equal(initial.ok, true, initial.message);
    const expectedRevision = initial.detail.revision;
    const [denied, stale] = await Promise.all([
      host.webCall('applyPolicy', {
        connectorId: JSON_CONNECTOR_ID, scope: 'tool', serverName: 'reports', toolName: 'probe_echo',
        effect: 'deny', expectedRevision,
      }),
      host.webCall(method, method === 'applyPolicy'
        ? { ...connection, effect: 'inherit', expectedRevision }
        : { rollbackRevision: 0, expectedRevision }),
    ]);
    assert.equal(denied.ok, true, denied.message);
    assert.equal(stale.ok, false, 'the stale preview cannot clear the concurrent deny');
    assert.match(stale.message, /策略已变化/);
    host.check();
    const saved = await host.tables.get('governance').get('active');
    assert.equal(saved.revision, expectedRevision + 1);
    assert.ok(saved.rules.some(rule => rule.scope === 'tool' && rule.effect === 'deny'));
  });
}

test('session allowlist fences memory-only connections on governance changes', async t => {
  mockDiscoveryFetch(t, () => {});
  const first = await installReports(t, { persistSecrets: false });
  const second = await installReports(t, { persistSecrets: false, shared: first });
  await selectSession(first);
  await selectSession(second);
  assert.equal(await second.record(), undefined);
  const result = await first.webCall('applyPolicy', {
    connectorId: JSON_CONNECTOR_ID, scope: 'connection', effect: 'deny', expectedRevision: 0,
  });
  assert.equal(result.ok, true, result.message);
  first.check();
  second.check();
});

test('session allowlist guards the governance writer during JSON lock cleanup', {
  skip: !storageAnchor,
}, async t => {
  mockDiscoveryFetch(t, () => {});
  const fs = (await import('node:fs/promises')).default;
  const { open, file } = await realStorageFixture(t);
  const host = await open(true);
  await selectSession(host);
  const unlink = fs.unlink;
  let denied;
  t.mock.method(fs, 'unlink', async name => {
    if (dirname(name) === file + '.session-write.lock' && denied === undefined) {
      const policy = JSON.parse(await readFile(file, 'utf8')).tables.governance?.active;
      if (policy?.rules[0]?.effect === 'deny') {
        denied = [...host.tools.guards].some(guard => guard({ name: host.name, agent: host.agents[0] }));
      }
    }
    await unlink(name);
  });
  const result = await host.webCall('applyPolicy', {
    connectorId: JSON_CONNECTOR_ID, scope: 'connection', effect: 'deny', expectedRevision: 0,
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(denied, true, 'the old in-memory policy cannot allow dispatch after deny reaches disk');
  host.check();
});
