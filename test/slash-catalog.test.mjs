import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mountWebRoutes } from '../lib/web.js';
import { buildSlashCatalogPayload, createSlashControl } from '../lib/slash-catalog.js';
import { isSessionAllowed } from '../lib/session-allowlist.js';

function createMockWctx({ admit } = {}) {
  const routes = new Map();
  const wctx = {
    routes,
    webServer: {
      register(spec) {
        routes.set(spec.path, spec);
        return () => {
          if (routes.get(spec.path) === spec) routes.delete(spec.path);
        };
      },
    },
    get(name) {
      if (name === 'connection') {
        return {
          admit: admit ?? (() => ({ peer: { id: 'p1', principal: { kind: 'owner' } } })),
        };
      }
      return undefined;
    },
  };
  return wctx;
}

async function callRoute(route, { method = 'GET', url = '/', headers = { host: '127.0.0.1:3000' }, body } = {}) {
  const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []);
  req.method = method;
  req.url = url;
  req.headers = body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
    ? { ...headers, 'content-type': 'application/json' }
    : headers;
  let status = 200;
  let responseHeaders = {};
  const chunks = [];
  const res = {
    writeHead(code, hdrs = {}) {
      status = code;
      responseHeaders = hdrs;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
  };
  await route.handler(req, res);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {}
  return { status, headers: responseHeaders, raw, json };
}

function makeFixture({
  records = [],
  observed = [],
  cachedByKey = new Map(),
  dormantKeys = new Set(),
  denyTools = new Set(),
  workspaceByKey = new Map(),
  activeTools = [],
  agentId = 's1',
  workspaceId = 'ws-1',
  wakeImpl,
  activateImpl,
  deactivateImpl,
  sessionInjectionIssue = '',
} = {}) {
  const agent = { id: agentId, session: { id: agentId } };
  const calls = { wake: [], activate: [], deactivate: [], publish: [] };
  let revision = 1;
  const active = [...activeTools];

  const sessionInjection = {
    capabilities: () => (sessionInjectionIssue ? { unavailableReason: sessionInjectionIssue } : {}),
    status: () => ({
      revision,
      active: active.map((entry) => ({ ...entry })),
      activeCount: active.length,
      partial: false,
      restrictionPending: false,
      statusUnavailable: false,
      maskSynchronized: true,
    }),
    inspect: (publicName) => {
      const hit = active.find((entry) => entry.publicName === publicName);
      return hit ? { active: true, ...hit } : { active: false };
    },
    activate: (targetAgent, opts) => {
      calls.activate.push({ agent: targetAgent, opts });
      if (typeof activateImpl === 'function') return activateImpl(targetAgent, opts, active);
      for (const publicName of opts.publicNames) {
        if (!active.some((entry) => entry.publicName === publicName)) {
          active.push({ connectionKey: opts.connectionKey, publicName, expiresAt: Date.now() + opts.ttlMinutes * 60_000 });
        }
      }
      revision += 1;
      return {
        activated: opts.publicNames.length,
        mutationRevision: revision,
        partial: false,
        restrictionPending: false,
        statusUnavailable: false,
        maskSynchronized: true,
      };
    },
    deactivate: (targetAgent, opts) => {
      calls.deactivate.push({ agent: targetAgent, opts });
      if (typeof deactivateImpl === 'function') return deactivateImpl(targetAgent, opts, active);
      const before = active.length;
      const remove = new Set(opts.publicNames ?? []);
      const kept = active.filter((entry) => !(remove.size > 0 ? remove.has(entry.publicName) : entry.connectionKey === opts.connectionKey));
      active.length = 0;
      active.push(...kept);
      const changed = active.length !== before;
      if (changed) revision += 1;
      return {
        changed,
        activeCount: active.length,
        mutationRevision: revision,
        partial: false,
        restrictionPending: false,
        statusUnavailable: false,
        maskSynchronized: true,
      };
    },
  };

  let currentObserved = [...observed];
  const lazySpawn = {
    getStatusView: (record) => {
      const dormant = dormantKeys.has(record.key);
      return {
        processMode: record.processMode ?? 'on-demand',
        state: dormant ? 'deferred' : 'mounted',
        dormant,
      };
    },
    wake: async (record, opts) => {
      calls.wake.push({ key: record.key, agent: opts?.agent });
      if (typeof wakeImpl === 'function') {
        const res = await wakeImpl(record, opts, (names) => { currentObserved = [...names]; });
        return res;
      }
      dormantKeys.delete(record.key);
      const cached = cachedByKey.get(record.key) ?? [];
      for (const tool of cached) {
        const publicName = `mcp__${record.serverName}__${tool.name}`;
        if (!currentObserved.includes(publicName)) currentObserved.push(publicName);
      }
      return { ok: true };
    },
  };

  const control = createSlashControl({
    getRecords: () => records,
    getDescriptors: () => [],
    sessionRecordReady: () => true,
    isSessionAllowed,
    scopeBindingForKey: (key) => workspaceByKey.get(key) ?? { connectionKey: key, global: true, projects: [] },
    workspaceIdForAgent: () => workspaceId,
    workspaceNames: () => new Map([[workspaceId, 'WS1']]),
    isToolAllowed: (publicName) => !denyTools.has(publicName),
    cachedToolsForRecord: (record) => (cachedByKey.has(record.key) ? { entry: { tools: cachedByKey.get(record.key) } } : null),
    readObservedNames: () => currentObserved,
    resolveSessionAgent: (sid) => (sid === agentId ? agent : null),
    resolveSessionWorkspaceId: () => workspaceId,
    recordConnectionView: () => ({ connectionState: 'connected' }),
    sessionInjectionIssueOf: (ctrl) => ctrl?.capabilities?.()?.unavailableReason ?? '',
    sessionInjection,
    getLazySpawn: () => lazySpawn,
    publish: (event) => calls.publish.push(event),
  });

  return { control, calls, active, setObserved: (names) => { currentObserved = [...names]; } };
}

test('web routes: auth reject, missing sessionId, and disposer cleanup', async () => {
  const { control } = makeFixture();
  const denyWctx = createMockWctx({ admit: () => ({ rejection: 403 }) });
  const disposeDeny = mountWebRoutes(denyWctx, {}, { slashControl: control });
  try {
    const r1 = await callRoute(denyWctx.routes.get('/mcp-connector/slash-catalog'), { url: '/mcp-connector/slash-catalog?sessionId=s1' });
    assert.equal(r1.status, 403);
    const r2 = await callRoute(denyWctx.routes.get('/mcp-connector/session-tool-grant'), { method: 'POST', url: '/mcp-connector/session-tool-grant', body: { sessionId: 's1', connectionKey: 'k1', publicName: 'mcp__a__t' } });
    assert.equal(r2.status, 403);
    const r3 = await callRoute(denyWctx.routes.get('/mcp-connector/session-tool-revoke'), { method: 'POST', url: '/mcp-connector/session-tool-revoke', body: { sessionId: 's1', connectionKey: 'k1', publicName: 'mcp__a__t' } });
    assert.equal(r3.status, 403);
  } finally {
    disposeDeny();
  }
  assert.equal(denyWctx.routes.has('/mcp-connector/slash-catalog'), false);
  assert.equal(denyWctx.routes.has('/mcp-connector/session-tool-grant'), false);
  assert.equal(denyWctx.routes.has('/mcp-connector/session-tool-revoke'), false);

  const okWctx = createMockWctx();
  const disposeOk = mountWebRoutes(okWctx, {}, { slashControl: control });
  try {
    const missing = await callRoute(okWctx.routes.get('/mcp-connector/slash-catalog'), { url: '/mcp-connector/slash-catalog' });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.ok, false);
  } finally {
    disposeOk();
  }
});

test('slash-catalog: dormant on-demand cached tools are enableable and operable; allowlist never enableable', async () => {
  const dormantRec = {
    key: 'k-qmd',
    serverName: 'qmd',
    name: 'QMD',
    enabled: true,
    injectionMode: 'session',
    processMode: 'on-demand',
    command: 'SECRET_CMD',
    env: { API_KEY: 'SECRET_TOKEN' },
  };
  const allowAllowedRec = {
    key: 'k-allow-ok',
    serverName: 'allowok',
    name: 'AllowOK',
    enabled: true,
    injectionMode: 'session-allowlist',
    sessionAllowlist: { sessionIds: ['s1'] },
  };
  const allowHiddenRec = {
    key: 'k-allow-no',
    serverName: 'allowno',
    name: 'AllowNO',
    enabled: true,
    injectionMode: 'session-allowlist',
    sessionAllowlist: { sessionIds: ['other'] },
  };
  const corruptRec = {
    key: 'k-corrupt',
    serverName: 'corrupt',
    name: 'Corrupt',
    enabled: true,
    injectionMode: 'bogus-mode',
  };
  const { control } = makeFixture({
    records: [dormantRec, allowAllowedRec, allowHiddenRec, corruptRec],
    observed: ['mcp__allowok__ping'],
    cachedByKey: new Map([
      ['k-qmd', [
        { name: 'search', description: 'Search docs' },
        { name: 'secret_tool', description: 'Denied tool' },
      ]],
    ]),
    dormantKeys: new Set(['k-qmd']),
    denyTools: new Set(['mcp__qmd__secret_tool']),
  });

  const wctx = createMockWctx();
  const dispose = mountWebRoutes(wctx, {}, { slashControl: control });
  try {
    const res = await callRoute(wctx.routes.get('/mcp-connector/slash-catalog'), { url: '/mcp-connector/slash-catalog?sessionId=s1' });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.raw.includes('SECRET_CMD'), false);
    assert.equal(res.raw.includes('SECRET_TOKEN'), false);
    assert.equal(res.raw.includes('allowno'), false);

    const qmd = res.json.servers.find((s) => s.connectionKey === 'k-qmd');
    assert.ok(qmd);
    assert.equal(qmd.processMode, 'on-demand');
    assert.equal(qmd.lifecycleState, 'deferred');
    assert.equal(qmd.dormant, true);
    assert.deepEqual(qmd.tools.map((t) => ({ name: t.toolName, status: t.status })), [
      { name: 'search', status: 'enableable' },
    ]);
    const knowledgeGroup = res.json.groups.find((g) => g.alias === '@知识');
    assert.ok(knowledgeGroup);
    assert.ok(knowledgeGroup.servers.includes('qmd'));

    const allowOk = res.json.servers.find((s) => s.connectionKey === 'k-allow-ok');
    assert.ok(allowOk);
    assert.deepEqual(allowOk.tools.map((t) => ({ name: t.toolName, status: t.status })), [
      { name: 'ping', status: 'available' },
    ]);
    assert.equal(res.json.servers.some((s) => s.connectionKey === 'k-corrupt'), false);
  } finally {
    dispose();
  }
});

test('slash-catalog: sessionInjectionIssue keeps dormant cached tools unavailable', () => {
  const payload = buildSlashCatalogPayload({
    sessionId: 's1',
    workspaceId: 'ws-1',
    records: [{ key: 'k-qmd', serverName: 'qmd', name: 'QMD', enabled: true, injectionMode: 'session', processMode: 'on-demand' }],
    cachedToolsByKey: new Map([['k-qmd', [{ name: 'search', description: 'Search' }]]]),
    lifecycleStatusForKey: () => ({ processMode: 'on-demand', state: 'deferred', dormant: true }),
    sessionInjectionIssue: 'host-unavailable',
  });
  assert.equal(payload.servers[0].tools[0].status, 'unavailable');
});

test('session-tool-grant: rejects always, session-allowlist, deny, cross-workspace without waking', async () => {
  const records = [
    { key: 'k-always', serverName: 'alw', name: 'Always', enabled: true, injectionMode: 'always' },
    { key: 'k-allow', serverName: 'alwlist', name: 'Allowlist', enabled: true, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['s1'] } },
    { key: 'k-deny', serverName: 'deny', name: 'Deny', enabled: true, injectionMode: 'session', processMode: 'on-demand' },
    { key: 'k-other-ws', serverName: 'otherws', name: 'OtherWS', enabled: true, injectionMode: 'session', processMode: 'on-demand' },
  ];
  const { control, calls } = makeFixture({
    records,
    cachedByKey: new Map([
      ['k-always', [{ name: 't' }]],
      ['k-allow', [{ name: 't' }]],
      ['k-deny', [{ name: 't' }]],
      ['k-other-ws', [{ name: 't' }]],
    ]),
    dormantKeys: new Set(['k-always', 'k-allow', 'k-deny', 'k-other-ws']),
    denyTools: new Set(['mcp__deny__t']),
    workspaceByKey: new Map([['k-other-ws', { connectionKey: 'k-other-ws', global: false, projects: ['ws-2'] }]]),
  });

  const wctx = createMockWctx();
  const dispose = mountWebRoutes(wctx, {}, { slashControl: control });
  try {
    const grant = (connectionKey, publicName) => callRoute(wctx.routes.get('/mcp-connector/session-tool-grant'), {
      method: 'POST', url: '/mcp-connector/session-tool-grant',
      body: { sessionId: 's1', connectionKey, publicName },
    });
    assert.equal((await grant('k-always', 'mcp__alw__t')).status, 400);
    assert.equal((await grant('k-allow', 'mcp__alwlist__t')).status, 400);
    assert.equal((await grant('k-deny', 'mcp__deny__t')).status, 403);
    assert.equal((await grant('k-other-ws', 'mcp__otherws__t')).status, 403);
    assert.equal(calls.wake.length, 0);
    assert.equal(calls.activate.length, 0);
  } finally {
    dispose();
  }
});

test('session-tool-grant: wakes dormant connection before activating with ttlMinutes=30; handles wake & unobserved failures', async () => {
  const rec = { key: 'k-qmd', serverName: 'qmd', name: 'QMD', enabled: true, injectionMode: 'session', processMode: 'on-demand' };

  // Success path (even when stale active flag is true while dormant)
  {
    const { control, calls } = makeFixture({
      records: [rec],
      cachedByKey: new Map([['k-qmd', [{ name: 'search' }]]]),
      dormantKeys: new Set(['k-qmd']),
      activeTools: [{ connectionKey: 'k-qmd', publicName: 'mcp__qmd__search', expiresAt: Date.now() + 1000 }],
    });
    const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__search' });
    assert.equal(res.ok, true);
    assert.equal(calls.wake.length, 1);
    assert.equal(calls.activate.length, 1);
    assert.equal(calls.activate[0].opts.ttlMinutes, 30);
    assert.deepEqual(calls.activate[0].opts.publicNames, ['mcp__qmd__search']);
    assert.equal(calls.activate[0].opts.confirmed, true);
  }

  // Wake fails -> 409 and no activate
  {
    const { control, calls } = makeFixture({
      records: [rec],
      cachedByKey: new Map([['k-qmd', [{ name: 'search' }]]]),
      dormantKeys: new Set(['k-qmd']),
      wakeImpl: async () => ({ ok: false, reason: 'spawn-boom' }),
    });
    const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__search' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.match(res.error, /spawn-boom/);
    assert.equal(calls.activate.length, 0);
  }

  // Wake succeeds but tool still unobserved -> 409 and no activate
  {
    const { control, calls } = makeFixture({
      records: [rec],
      cachedByKey: new Map([['k-qmd', [{ name: 'search' }]]]),
      dormantKeys: new Set(['k-qmd']),
      wakeImpl: async () => ({ ok: true }),
    });
    const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__search' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(calls.activate.length, 0);
  }

  // Partial mask sync -> 409
  {
    const { control } = makeFixture({
      records: [rec],
      observed: ['mcp__qmd__search'],
      cachedByKey: new Map([['k-qmd', [{ name: 'search' }]]]),
      activateImpl: () => ({
        activated: 1,
        mutationRevision: 2,
        partial: true,
        restrictionPending: true,
        statusUnavailable: false,
        maskSynchronized: false,
      }),
    });
    const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__search' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(res.detail.partial, true);
  }
});

test('session-tool-revoke: rejects always/session-allowlist and revokes only target tool', async () => {
  const records = [
    { key: 'k-always', serverName: 'alw', name: 'Always', enabled: true, injectionMode: 'always' },
    { key: 'k-allow', serverName: 'alwlist', name: 'Allowlist', enabled: true, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['s1'] } },
    { key: 'k-qmd', serverName: 'qmd', name: 'QMD', enabled: true, injectionMode: 'session' },
  ];
  const { control, active } = makeFixture({
    records,
    observed: ['mcp__qmd__a', 'mcp__qmd__b'],
    activeTools: [
      { connectionKey: 'k-qmd', publicName: 'mcp__qmd__a', expiresAt: Date.now() + 60_000 },
      { connectionKey: 'k-qmd', publicName: 'mcp__qmd__b', expiresAt: Date.now() + 60_000 },
    ],
  });

  const wctx = createMockWctx();
  const dispose = mountWebRoutes(wctx, {}, { slashControl: control });
  try {
    const revoke = (connectionKey, publicName) => callRoute(wctx.routes.get('/mcp-connector/session-tool-revoke'), {
      method: 'POST', url: '/mcp-connector/session-tool-revoke',
      body: { sessionId: 's1', connectionKey, publicName },
    });
    assert.equal((await revoke('k-always', 'mcp__alw__t')).status, 400);
    assert.equal((await revoke('k-allow', 'mcp__alwlist__t')).status, 400);

    const okRes = await revoke('k-qmd', 'mcp__qmd__a');
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.changed, true);
    assert.deepEqual(active.map((e) => e.publicName), ['mcp__qmd__b']);

    // Non-JSON content-type must be rejected with 415
    const badCt = await callRoute(wctx.routes.get('/mcp-connector/session-tool-revoke'), {
      method: 'POST', url: '/mcp-connector/session-tool-revoke',
      headers: { host: '127.0.0.1:3000', 'content-type': 'text/plain' },
      body: { sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__b' },
    });
    assert.equal(badCt.status, 415);
  } finally {
    dispose();
  }
});

test('slash-catalog: hidden longer-prefix server does not leak into visible shorter-prefix server', () => {
  const visible = { key: 'k-a', serverName: 'a', name: 'A', enabled: true, injectionMode: 'session' };
  const hidden = { key: 'k-ab', serverName: 'a__b', name: 'AB', enabled: true, injectionMode: 'session' };
  const payload = buildSlashCatalogPayload({
    sessionId: 's1',
    workspaceId: 'ws-1',
    records: [visible, hidden],
    isRecordVisible: (r) => r.key === 'k-a',
    observedNames: ['mcp__a__ok', 'mcp__a__b__secret'],
  });
  const srvA = payload.servers.find((s) => s.connectionKey === 'k-a');
  assert.ok(srvA);
  assert.deepEqual(srvA.tools.map((t) => t.publicName), ['mcp__a__ok']);
});

test('slash-catalog: visibility check precedes disabled/mode errors', async () => {
  const hiddenDisabled = { key: 'k-hid', serverName: 'hid', name: 'HID', enabled: false, injectionMode: 'always' };
  const { control } = makeFixture({
    records: [hiddenDisabled],
    observed: [],
    workspaceByKey: new Map([['k-hid', { connectionKey: 'k-hid', global: false, projects: [{ workspaceId: 'ws-other' }] }]]),
  });
  const grantRes = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-hid', publicName: 'mcp__hid__t' });
  assert.equal(grantRes.status, 403);
  const revokeRes = await control.revokeSessionTool({ sessionId: 's1', connectionKey: 'k-hid', publicName: 'mcp__hid__t' });
  assert.equal(revokeRes.status, 403);
});
