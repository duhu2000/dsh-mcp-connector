import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountWebRoutes, isTrustedWebRequest, resolveUiFile, splitUiPath, buildCsp, normalizeFrameAncestors, injectPanelLocale } from '../lib/web.js';
import { StatusEventHub } from '../lib/status-events.js';

/* ───────────────────────── fake http 对象 ───────────────────────── */

class FakeRes {
  constructor() {
    this.status = 0;
    this.headers = {};
    this.body = '';
  }
  writeHead(status, headers) {
    this.status = status;
    Object.assign(this.headers, headers ?? {});
  }
  end(body) {
    if (body !== undefined) this.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
  }
  write(body) {
    this.body += String(body);
    return true;
  }
}

function fakeReq({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = {
    method,
    url,
    headers,
  };
  if (body !== undefined) {
    const data = Buffer.from(body);
    req[Symbol.asyncIterator] = async function* () {
      yield data;
    };
  } else {
    req[Symbol.asyncIterator] = async function* () {};
  }
  return req;
}

function makeWctx() {
  const routes = new Map();
  return {
    routes,
    webRuntime: { trustedHosts: [] },
    get: () => ({ admit: (req) => isTrustedWebRequest(req) ? { peer: {} } : { rejection: 403 } }),
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => {};
      },
    },
  };
}

const api = {
  versionStatus: async (force) => ({ ok: true, message: 'v0.2.23', detail: { installedVersion: '0.2.23', force } }),
  governance: async () => ({ ok: true, message: 'revision=2', detail: { revision: 2 } }),
  previewPolicy: async (input) => ({ ok: true, message: 'preview', detail: input }),
  applyPolicy: async (input) => ({ ok: true, message: 'applied', detail: input }),
  rollbackPolicy: async (revision) => ({ ok: true, message: 'rolled back', detail: { revision } }),
  scopeContext: async (workspaceId) => ({ ok: true, message: 'scope context', detail: { workspaceId } }),
  previewConnectionScope: async (input) => ({ ok: true, message: 'scope preview', detail: input }),
  applyConnectionScope: async (input) => ({ ok: true, message: 'scope applied', detail: input }),
  previewConnectionScopeRollback: async (revision) => ({ ok: true, message: 'scope rollback preview', detail: { revision } }),
  rollbackConnectionScope: async (revision) => ({ ok: true, message: 'scope rolled back', detail: { revision } }),
  catalog: async () => ({ ok: true, message: '3 个连接器', detail: { items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } }),
  status: async () => ({ ok: true, message: '0 条', detail: { items: [] } }),
  connect: async (connectorId) => ({ ok: true, message: `connected ${connectorId}`, detail: {} }),
  renameConnection: async (key, name) => ({ ok: true, message: 'renamed', detail: { key, name } }),
  editableConnectionConfig: async (key) => ({ ok: true, message: 'editable', detail: { key, json: '{"connections":[]}' } }),
  reconfigureConnection: async (key, json) => ({ ok: true, message: 'reconfigured', detail: { key, jsonLength: json.length } }),
  setInjectionMode: async (key, mode) => ({ ok: true, message: 'mode updated', detail: { key, mode } }),
  reconnect: async (key) => ({ ok: true, message: `reconnected ${key}`, detail: { key, connectionState: 'healthy' } }),
  exportConfig: async () => ({ ok: true, message: 'redacted', detail: { json: '{"redacted":true}' } }),
  toolSearch: async (input) => ({ ok: true, message: 'found', detail: { items: [{ name: input.query }] } }),
  toolDetail: async (input) => ({ ok: true, message: 'detail', detail: { tool: { name: input.toolName } } }),
};

/* ───────────────────────── 测试 ───────────────────────── */

test('仅开放本机统计 API，已撤回社区统计 API 不可调用', async () => {
  const wctx = makeWctx();
  mountWebRoutes(wctx, { connectionStatistics: async () => ({ ok: true, detail: { scope: 'local-profile' } }) }, { logger: { warn() {} } });
  const route = wctx.routes.get('/mcp-connector/api');
  for (const method of ['connectionStatistics', 'communityStatistics', 'communityAggregate', 'setStatisticsParticipation']) {
    const res = new FakeRes();
    await route.handler(fakeReq({
      method: 'POST', url: '/mcp-connector/api',
      headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
      body: JSON.stringify({ method, params: {} }),
    }), res);
    if (method === 'connectionStatistics') {
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(res.body).detail.scope, 'local-profile');
    } else {
      assert.equal(JSON.parse(res.body).ok, false);
    }
  }
});

test('fence：回环 + 同源放行', () => {
  assert.equal(isTrustedWebRequest({ headers: { host: '127.0.0.1:62929' } }), true);
  assert.equal(isTrustedWebRequest({ headers: { host: 'localhost:62929', 'sec-fetch-site': 'same-origin', origin: 'http://localhost:62929' } }), true);
});

test('fence：跨站 / 外部域名 / 协议或端口不一致的 Origin 拒绝', () => {
  assert.equal(isTrustedWebRequest({ headers: { host: '127.0.0.1:62929', 'sec-fetch-site': 'cross-site' } }), false);
  assert.equal(isTrustedWebRequest({ headers: { host: 'evil.example.com' } }), false);
  assert.equal(isTrustedWebRequest({ headers: { host: '127.0.0.1:62929', origin: 'http://evil.example.com' } }), false);
  assert.equal(isTrustedWebRequest({ headers: { host: 'localhost:62929', origin: 'https://localhost:62929' } }), false);
  assert.equal(isTrustedWebRequest({ headers: { host: 'localhost:62929', origin: 'https://localhost:62929' }, socket: { encrypted: true } }), true);
  assert.equal(isTrustedWebRequest({ headers: { host: 'localhost:62929', origin: 'http://localhost:62930' } }), false);
  assert.equal(isTrustedWebRequest({ headers: { host: 'localhost:62929', origin: 'null' } }), false);
  assert.equal(isTrustedWebRequest({ headers: {} }), false);
});

test('session-tool 路由：严格校验 application/json 媒体类型并脱敏异常', async () => {
  const wctx = makeWctx();
  const slashControl = {
    slashCatalog: async () => {
      throw new Error('boom http://user:pass@127.0.0.1:9999/secret');
    },
    grantSessionTool: async () => ({ ok: true }),
    revokeSessionTool: async () => {
      throw new Error('revoke fail token=sk-supersecret');
    },
  };
  mountWebRoutes(wctx, api, { logger: { warn() {} }, slashControl });
  const grantRoute = wctx.routes.get('/mcp-connector/session-tool-grant');
  const revokeRoute = wctx.routes.get('/mcp-connector/session-tool-revoke');
  const catalogRoute = wctx.routes.get('/mcp-connector/slash-catalog');

  const okCharset = new FakeRes();
  await grantRoute.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/session-tool-grant',
    headers: { host: '127.0.0.1:62929', 'content-type': 'APPLICATION/JSON; charset=utf-8' },
    body: JSON.stringify({ sessionId: 's1', connectionKey: 'k1', publicName: 'mcp__a__t' }),
  }), okCharset);
  assert.equal(okCharset.status, 200);

  for (const contentType of ['text/plain; note=application/json', 'application/json-patch+json', 'text/plain; application/json', '']) {
    const res = new FakeRes();
    await grantRoute.handler(fakeReq({
      method: 'POST',
      url: '/mcp-connector/session-tool-grant',
      headers: { host: '127.0.0.1:62929', ...(contentType ? { 'content-type': contentType } : {}) },
      body: JSON.stringify({ sessionId: 's1', connectionKey: 'k1', publicName: 'mcp__a__t' }),
    }), res);
    assert.equal(res.status, 415, `expected 415 for content-type=${JSON.stringify(contentType)}`);
  }

  const catErr = new FakeRes();
  await catalogRoute.handler(fakeReq({
    method: 'GET',
    url: '/mcp-connector/slash-catalog?sessionId=s1',
    headers: { host: '127.0.0.1:62929' },
  }), catErr);
  assert.equal(catErr.status, 400);
  assert.equal(catErr.body.includes('user:pass'), false);

  const revErr = new FakeRes();
  await revokeRoute.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/session-tool-revoke',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', connectionKey: 'k1', publicName: 'mcp__a__t' }),
  }), revErr);
  assert.equal(revErr.status, 400);
  assert.equal(revErr.body.includes('sk-supersecret'), false);
});

test('stdio confirmation receives only the Host-verified owner and the selected connection scope', async () => {
  for (const owner of [false, true]) {
    const wctx = makeWctx();
    const peer = { principal: { kind: 'owner' } };
    if (owner) wctx.get = () => ({ browserPeer: peer, admit: () => ({ peer }) });
    const calls = [];
    mountWebRoutes(wctx, {
      confirmStdioLaunch(...args) { calls.push(args); return { ok: true }; },
      healthCheck(...args) { calls.push(args); return { ok: true }; },
    });
    const route = wctx.routes.get('/mcp-connector/api');
    const localOverrides = { argsAppend: ['--local'] };
    for (const [method, params] of [
      ['confirmStdioLaunch', { connectorId: 'shared', serverKey: 'one', acknowledgedFingerprint: 'current', localOverrides, owner: !owner }],
      ['healthCheck', { connectorId: 'shared', workspaceId: 'workspace', connectionKey: 'first' }],
    ]) {
      const res = new FakeRes();
      await route.handler(fakeReq({
        method: 'POST',
        url: '/mcp-connector/api',
        headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
      }), res);
      assert.equal(res.status, 200);
    }
    assert.deepEqual(calls, [
      ['shared', 'one', { acknowledgedFingerprint: 'current', localOverrides, owner }],
      ['shared', 'workspace', 'first'],
    ]);
  }
});

test('api 路由：method 白名单调度 + 非 POST/未知方法', async () => {
  const wctx = makeWctx();
  mountWebRoutes(wctx, api, { logger: { warn() {} } });
  const route = wctx.routes.get('/mcp-connector/api');
  assert.ok(route, 'api 路由已注册');

  const res = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'catalog', params: {} }),
  }), res);
  assert.equal(res.status, 200);
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.detail.items.length, 3);

  const versionRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'versionStatus', params: { force: true } }),
  }), versionRes);
  assert.equal(versionRes.status, 200);
  assert.deepEqual(JSON.parse(versionRes.body).detail, { installedVersion: '0.2.23', force: true });

  const exportRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'exportConfig', params: {} }),
  }), exportRes);
  assert.equal(exportRes.status, 200);
  assert.equal(JSON.parse(exportRes.body).detail.json, '{"redacted":true}');

  const renameRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'renameConnection', params: { key: 'json-demo', name: '生产数据' } }),
  }), renameRes);
  assert.equal(renameRes.status, 200);
  assert.deepEqual(JSON.parse(renameRes.body).detail, { key: 'json-demo', name: '生产数据' });

  const editableRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'editableConnectionConfig', params: { key: 'json-demo' } }),
  }), editableRes);
  assert.equal(editableRes.status, 200);
  assert.equal(JSON.parse(editableRes.body).detail.key, 'json-demo');

  const reconfigureRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'reconfigureConnection', params: { key: 'json-demo', json: '{}' } }),
  }), reconfigureRes);
  assert.equal(reconfigureRes.status, 200);
  assert.deepEqual(JSON.parse(reconfigureRes.body).detail, { key: 'json-demo', jsonLength: 2 });

  const searchRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'toolSearch', params: { query: 'lookup' } }),
  }), searchRes);
  assert.equal(JSON.parse(searchRes.body).detail.items[0].name, 'lookup');

  const injectionRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'setInjectionMode', params: { key: 'a', mode: 'session' } }),
  }), injectionRes);
  assert.deepEqual(JSON.parse(injectionRes.body).detail, { key: 'a', mode: 'session' });

  const reconnectRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'reconnect', params: { key: 'a' } }),
  }), reconnectRes);
  assert.equal(reconnectRes.status, 200);
  assert.deepEqual(JSON.parse(reconnectRes.body), { ok: true, message: 'reconnected a', detail: { key: 'a', connectionState: 'healthy' } });

  const detailRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'toolDetail', params: { toolName: 'lookup' } }),
  }), detailRes);
  assert.equal(JSON.parse(detailRes.body).detail.tool.name, 'lookup');

  const policyRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'previewPolicy', params: { scope: 'tool', effect: 'deny', connectorId: 'a' } }),
  }), policyRes);
  assert.equal(policyRes.status, 200);
  assert.equal(JSON.parse(policyRes.body).detail.scope, 'tool');

  const scopeRes = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'previewConnectionScope', params: {
      key: 'a', mode: 'copy', targetScope: 'project', targetWorkspaceId: 'workspace-1',
    } }),
  }), scopeRes);
  assert.equal(scopeRes.status, 200);
  assert.equal(JSON.parse(scopeRes.body).detail.targetWorkspaceId, 'workspace-1');

  const res2 = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929' },
    body: JSON.stringify({ method: 'stealSecrets' }),
  }), res2);
  assert.equal(res2.status, 400);
  assert.equal(JSON.parse(res2.body).ok, false);

  const res3 = new FakeRes();
  await route.handler(fakeReq({ method: 'GET', url: '/mcp-connector/api', headers: { host: '127.0.0.1:62929' } }), res3);
  assert.equal(res3.status, 405);
});

test('events 路由：同源 GET 建立 SSE，跨站与非 GET 被拒绝', async () => {
  const wctx = makeWctx();
  const eventHub = new StatusEventHub({ heartbeatMs: 60_000 });
  mountWebRoutes(wctx, api, { logger: { warn() {} }, eventHub });
  const route = wctx.routes.get('/mcp-connector/events');
  assert.ok(route, 'events 路由已注册');

  const res = new FakeRes();
  await route.handler(fakeReq({ method: 'GET', url: '/mcp-connector/events', headers: { host: '127.0.0.1:62929' } }), res);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.match(res.body, /event: ready/);

  const methodRes = new FakeRes();
  await route.handler(fakeReq({ method: 'POST', url: '/mcp-connector/events', headers: { host: '127.0.0.1:62929' } }), methodRes);
  assert.equal(methodRes.status, 405);

  const forbiddenRes = new FakeRes();
  await route.handler(fakeReq({ method: 'GET', url: '/mcp-connector/events', headers: { host: 'evil.example.com' } }), forbiddenRes);
  assert.equal(forbiddenRes.status, 403);
  eventHub.dispose();
});

test('api 路由：跨站被 fence 拒绝', async () => {
  const wctx = makeWctx();
  mountWebRoutes(wctx, api, { logger: { warn() {} } });
  const route = wctx.routes.get('/mcp-connector/api');
  const res = new FakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    url: '/mcp-connector/api',
    headers: { host: '127.0.0.1:62929', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ method: 'status' }),
  }), res);
  assert.equal(res.status, 403);
});

test('ui 路由：返回 SPA 首页 / 目录穿越 404', async () => {
  const wctx = makeWctx();
  mountWebRoutes(wctx, api, { logger: { warn() {} } });
  const route = wctx.routes.get('/mcp-connector/ui');
  assert.ok(route, 'ui 路由已注册');

  const res = new FakeRes();
  await route.handler(fakeReq({ method: 'GET', url: '/mcp-connector/ui/', headers: { host: '127.0.0.1:62929' } }), res);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  // 未传 frameAncestors 时仍是默认同源白名单（零行为变化），且 frame-ancestors 后
  // 紧跟 base-uri，证明没有默认追加任何额外源。
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'self'; base-uri 'none'/);
  assert.equal(res.headers['content-security-policy'], buildCsp(undefined));
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.body, /MCP连接器/);

  const logoRes = new FakeRes();
  await route.handler(fakeReq({ method: 'GET', url: '/mcp-connector/ui/assets/qcc-logo.svg', headers: { host: '127.0.0.1:62929' } }), logoRes);
  assert.equal(logoRes.status, 200);
  assert.equal(logoRes.headers['content-type'], 'image/svg+xml');
  assert.match(logoRes.body, /aria-label="企查查"/);

  const res2 = new FakeRes();
  await route.handler(fakeReq({ method: 'GET', url: '/mcp-connector/ui/../../package.json', headers: { host: '127.0.0.1:62929' } }), res2);
  assert.equal(res2.status, 404);
});

test('ui 路由：frameAncestors 可配置——显式多源 / 注入被过滤 / 空数组回退', async () => {
  const cspOf = async (frameAncestors) => {
    const wctx = makeWctx();
    mountWebRoutes(wctx, api, { logger: { warn() {} }, frameAncestors });
    const res = new FakeRes();
    await wctx.routes.get('/mcp-connector/ui').handler(
      fakeReq({ method: 'GET', url: '/mcp-connector/ui/', headers: { host: '127.0.0.1:62929' } }),
      res,
    );
    assert.equal(res.status, 200);
    return res.headers['content-security-policy'];
  };

  // 桌面壳场景：显式追加外壳源（含自定义协议）后，三者都进 frame-ancestors
  const shellCsp = await cspOf(['self', 'http://tauri.localhost', 'tauri://localhost']);
  assert.match(shellCsp, /frame-ancestors 'self' http:\/\/tauri\.localhost tauri:\/\/localhost;/);
  assert.equal(shellCsp, buildCsp(['self', 'http://tauri.localhost', 'tauri://localhost']));

  // 注入尝试：带 `;` 的值整条丢弃（不拆出 self），合法值保留；指令数不增加
  const injected = await cspOf(['self; script-src *', 'https://ok.example.com']);
  assert.equal(injected, buildCsp(['https://ok.example.com']));
  assert.match(injected, /frame-ancestors https:\/\/ok\.example\.com;/);
  assert.equal(injected.match(/script-src/g).length, 1, 'CSP 中只应有一条 script-src');

  // 只有注入值时整体回退到 'self'，而不是放行任意源
  assert.equal(await cspOf(['*; frame-ancestors *']), buildCsp(undefined));

  // 空数组 → fail-safe 回退 'self'
  assert.equal(await cspOf([]), buildCsp(['self']));
  assert.match(await cspOf([]), /frame-ancestors 'self';/);
});

/* ───────────────────────── CSP 纯函数 ───────────────────────── */

// 0.2.70 及以前硬编码在 lib/web.js 里的那一条，作为「默认零行为变化」的冻结基线。
const LEGACY_CSP =
  "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; " +
  "script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'; " +
  "base-uri 'none'; form-action 'none'";

test('buildCsp：默认仍等于历史硬编码 CSP（零行为变化）', () => {
  assert.equal(buildCsp(undefined), LEGACY_CSP);
  assert.equal(buildCsp(['self']), LEGACY_CSP);
  assert.equal(buildCsp([]), LEGACY_CSP, '空数组回退 self 而非放行');
  assert.equal(buildCsp(null), LEGACY_CSP);
  assert.match(buildCsp(undefined), /frame-ancestors 'self'; base-uri 'none'/);
});

test('buildCsp：自定义源只替换 frame-ancestors 指令，不新增指令', () => {
  const csp = buildCsp(['self', 'http://tauri.localhost', 'tauri://localhost']);
  assert.equal(
    csp,
    LEGACY_CSP.replace(
      "frame-ancestors 'self'",
      "frame-ancestors 'self' http://tauri.localhost tauri://localhost",
    ),
  );
  assert.equal(csp.match(/;/g).length, LEGACY_CSP.match(/;/g).length, '指令数与基线一致（未注入新指令）');
});

test('normalizeFrameAncestors：关键字与 host-source 归一化、去重保序', () => {
  assert.deepEqual(normalizeFrameAncestors(['self', 'NONE', '*']), ["'self'", "'none'", '*']);
  assert.deepEqual(normalizeFrameAncestors(["'self'", "'none'"]), ["'self'", "'none'"], '已带引号写法幂等');
  assert.deepEqual(normalizeFrameAncestors([' self ', 'self']), ["'self'"], 'trim + 去重');
  assert.deepEqual(
    normalizeFrameAncestors([
      'tauri://localhost',
      'http://tauri.localhost',
      'http://tauri.localhost:1420',
      'https://*.example.com',
      '127.0.0.1:3080',
    ]),
    ['tauri://localhost', 'http://tauri.localhost', 'http://tauri.localhost:1420', 'https://*.example.com', '127.0.0.1:3080'],
  );
  assert.deepEqual(normalizeFrameAncestors(['https://a.example.com:443/path']), ['https://a.example.com:443/path']);
  assert.deepEqual(normalizeFrameAncestors(normalizeFrameAncestors(['self', 'https://a.example.com'])), ["'self'", 'https://a.example.com'], '幂等');
});

test('normalizeFrameAncestors：注入与非 host-source 一律拒绝并回退 self', () => {
  const rejected = [
    '',
    '   ',
    'self; script-src *',
    'self;',
    "self 'unsafe-inline'",
    '*; frame-ancestors *',
    "'unsafe-inline'",
    "'unsafe-eval'",
    "'strict-dynamic'",
    'data:',
    'https:',
    'self\r\nx-injected: 1',
    'http://evil.example.com/; script-src *',
    'evil.example.com, https://other.example.com',
    'http://tauri.localhost:99999',
    'http://tauri.localhost:0',
    'http://ta uri.localhost',
  ];
  for (const value of rejected) {
    assert.deepEqual(normalizeFrameAncestors([value]), ["'self'"], `应拒绝 ${JSON.stringify(value)}`);
  }
  // 非字符串 / 非数组入参
  for (const value of [42, null, undefined, true, {}, ['self']]) {
    assert.deepEqual(normalizeFrameAncestors([value]), ["'self'"], `应拒绝 ${JSON.stringify(value)}`);
  }
  assert.deepEqual(normalizeFrameAncestors(undefined), ["'self'"]);
  assert.deepEqual(normalizeFrameAncestors('self'), ["'self'"], '非数组整包回退，不按字符串处理');
  // 混合：非法被丢弃，合法保留
  assert.deepEqual(normalizeFrameAncestors(['self; script-src *', 'https://ok.example.com']), ['https://ok.example.com']);
});

test('Windows 路径：URL 始终按正斜杠分段且静态资源不误报 404', () => {
  assert.deepEqual(splitUiPath('/assets/qcc-logo.svg'), ['assets', 'qcc-logo.svg']);
  assert.deepEqual(splitUiPath('\\assets\\qcc-logo.svg'), ['assets', 'qcc-logo.svg']);
  assert.equal(splitUiPath('/assets/%2e%2e/package.json'), undefined);
  assert.equal(splitUiPath('\\..\\package.json'), undefined);

  const asset = resolveUiFile('\\assets\\qcc-logo.svg');
  assert.equal(asset.ok, true);
  assert.equal(asset.rel, 'assets/qcc-logo.svg');
  assert.equal(resolveUiFile('\\..\\package.json').ok, false);
});

test('面板语言注入：中英文均注入安全常量、非法值不产生脚本载荷', () => {
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body></body></html>';
  const buffer = Buffer.from(html);

  // Explicit Chinese must not be overridden by a stale English client URL.
  for (const locale of ['zh-CN', 'zh', undefined, 'fr']) {
    assert.ok(injectPanelLocale(buffer, locale).includes('window.__MCP_CONNECTOR_LOCALE__="zh-CN"'));
  }

  const injected = injectPanelLocale(buffer, 'en').toString('utf8');
  assert.ok(injected.includes('<script>window.__MCP_CONNECTOR_LOCALE__="en";window.__MCP_CONNECTOR_LOCALE_EXPLICIT__=false</script>'));
  for (const preference of ['zh', 'zh-CN', 'en-US']) {
    assert.ok(injectPanelLocale(buffer, preference, preference).includes('window.__MCP_CONNECTOR_LOCALE_EXPLICIT__=true'));
  }
  for (const preference of ['auto', undefined, 'fr', '</script>']) {
    assert.ok(injectPanelLocale(buffer, 'en', preference).includes('window.__MCP_CONNECTOR_LOCALE_EXPLICIT__=false'));
  }
  assert.ok(injected.indexOf('__MCP_CONNECTOR_LOCALE__') < injected.indexOf('</head>'), '注入必须在 head 内');
  assert.ok(injected.includes('<body></body>'), '其余内容保持不变');
  assert.equal(injectPanelLocale(buffer, 'en-US').toString('utf8').match(/"en"/) !== null, true, 'en-US 归一化为 en');

  // 注入值只可能是归一化后的语言 id；任何注入载荷都归一化失败并回退中文（不注入）。
  for (const evil of ['"><script>alert(1)</script>', 'en"</script><script>alert(1)', '</script>']) {
    const result = injectPanelLocale(buffer, evil);
    assert.equal(result.includes('alert(1)'), false, `不得注入载荷：${evil}`);
  }

  // 没有 </head> 时原样返回，面板回退到 <html lang>。
  const headless = Buffer.from('<html><body>plain</body></html>');
  assert.equal(injectPanelLocale(headless, 'en'), headless);
});
