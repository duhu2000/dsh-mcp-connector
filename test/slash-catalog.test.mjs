import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mountWebRoutes } from '../lib/web.js';
import { buildSlashCatalogPayload, createSlashControl } from '../lib/slash-catalog.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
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
          active.push({ connectionKey: opts.connectionKey, publicName, expiresAt: Date.now() + (opts.ttlMinutes ?? 30) * 60_000 });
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
    assert.equal((await grant('k-other-ws', 'mcp__otherws__t')).status, 404);
    assert.equal(calls.wake.length, 0);
    assert.equal(calls.activate.length, 0);
  } finally {
    dispose();
  }
});

test('session-tool-grant: wakes dormant connection and delegates expiry policy without hardcoded ttlMinutes; handles wake & unobserved failures', async () => {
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
    assert.equal('ttlMinutes' in calls.activate[0].opts, false);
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

test('slash-catalog: missing and hidden connections return identical anonymous 404 without leaking name/key', async () => {
  const hiddenDisabled = { key: 'k-hid', serverName: 'hid', name: 'SECRET_HID_NAME', enabled: false, injectionMode: 'always' };
  const { control } = makeFixture({
    records: [hiddenDisabled],
    observed: [],
    workspaceByKey: new Map([['k-hid', { connectionKey: 'k-hid', global: false, projects: [{ workspaceId: 'ws-other' }] }]]),
  });
  const missingGrant = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-missing', publicName: 'mcp__hid__t' });
  const hiddenGrant = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-hid', publicName: 'mcp__hid__t' });
  assert.deepEqual(hiddenGrant, missingGrant);
  assert.equal(hiddenGrant.status, 404);
  assert.equal(hiddenGrant.error.includes('k-hid'), false);
  assert.equal(hiddenGrant.error.includes('SECRET_HID_NAME'), false);

  const missingRevoke = await control.revokeSessionTool({ sessionId: 's1', connectionKey: 'k-missing', publicName: 'mcp__hid__t' });
  const hiddenRevoke = await control.revokeSessionTool({ sessionId: 's1', connectionKey: 'k-hid', publicName: 'mcp__hid__t' });
  assert.deepEqual(hiddenRevoke, missingRevoke);
  assert.equal(hiddenRevoke.status, 404);
  assert.equal(hiddenRevoke.error.includes('k-hid'), false);
  assert.equal(hiddenRevoke.error.includes('SECRET_HID_NAME'), false);
});

function makeRealLazyFixture({
  record,
  observed = [],
  cachedByKey = new Map(),
  getLatestRecord = (key) => (key === record.key ? record : null),
  provisionRecord = async () => ({ status: 'loader-applied', reason: 'loader-pending' }),
  sessionInjectionStatusImpl,
  resolveAgentImpl,
  recordsOverride,
} = {}) {
  const agentA = { id: 's1', session: { id: 's1' } };
  let currentAgent = agentA;
  let currentObserved = [...observed];
  const calls = { activate: [], publish: [] };
  let revision = 0;

  const lazy = createLazySpawnController({
    sessionLazyStartup: true,
    enableProcessMode: true,
    getLatestRecord,
    getAllRecords: () => (recordsOverride ? recordsOverride() : [record]),
    getScopeBinding: (key) => ({ connectionKey: key, global: true, projects: [] }),
    workspaceIdForAgent: () => 'ws-1',
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isStdioConfirmed: () => true,
    provisionRecord,
  });

  const sessionInjection = {
    capabilities: () => ({}),
    status: (targetAgent) => {
      if (typeof sessionInjectionStatusImpl === 'function') return sessionInjectionStatusImpl(targetAgent, revision);
      return {
        revision,
        active: [],
        activeCount: 0,
        partial: false,
        restrictionPending: false,
        statusUnavailable: false,
        maskSynchronized: true,
      };
    },
    inspect: () => ({ active: false }),
    activate: (targetAgent, opts) => {
      calls.activate.push({ agent: targetAgent, opts });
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
  };

  const control = createSlashControl({
    getRecords: () => (recordsOverride ? recordsOverride() : [record]),
    getDescriptors: () => [],
    sessionRecordReady: () => true,
    isSessionAllowed,
    scopeBindingForKey: (key) => ({ connectionKey: key, global: true, projects: [] }),
    workspaceIdForAgent: () => 'ws-1',
    workspaceNames: () => new Map([['ws-1', 'WS1']]),
    isToolAllowed: () => true,
    cachedToolsForRecord: (r) => (cachedByKey.has(r.key) ? { entry: { tools: cachedByKey.get(r.key) } } : null),
    readObservedNames: () => currentObserved,
    resolveSessionAgent: (sid) => {
      if (typeof resolveAgentImpl === 'function') return resolveAgentImpl(sid, currentAgent);
      return sid === 's1' ? currentAgent : null;
    },
    resolveSessionWorkspaceId: () => 'ws-1',
    recordConnectionView: () => ({ connectionState: 'connected' }),
    sessionInjectionIssueOf: () => '',
    sessionInjection,
    getLazySpawn: () => lazy,
    publish: (event) => calls.publish.push(event),
  });

  return {
    lazy,
    control,
    calls,
    agentA,
    setAgent: (next) => { currentAgent = next; },
    setObserved: (names) => { currentObserved = [...names]; },
  };
}

test('session-tool-grant with real createLazySpawnController: loader-applied promotes to mounted and activates', async () => {
  const rec = { key: 'k-late', serverName: 'late', name: 'Late', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const { lazy, control, calls, agentA } = makeRealLazyFixture({
    record: rec,
    observed: ['mcp__late__search'],
    cachedByKey: new Map([['k-late', [{ name: 'search' }]]]),
  });

  const wakeRes = await lazy.wake(rec, { agent: agentA });
  assert.equal(wakeRes.ok, false);
  assert.equal(lazy.statusOf(rec.key).state, 'loader-applied');
  assert.equal(lazy.getStatusView(rec).state, 'loader-applied');

  const grantRes = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-late', publicName: 'mcp__late__search' });
  assert.equal(grantRes.ok, true);
  assert.equal(lazy.statusOf(rec.key).state, 'mounted');
  assert.equal(calls.activate.length, 1);
  assert.ok(calls.publish.includes('connections'));
  assert.ok(calls.publish.includes('tools'));
  lazy.dispose();
});

test('session-tool-grant with real createLazySpawnController: loader-applied unobserved tool returns 409', async () => {
  const rec = { key: 'k-late-miss', serverName: 'latemiss', name: 'LateMiss', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const { lazy, control, calls, agentA } = makeRealLazyFixture({
    record: rec,
    observed: [],
    cachedByKey: new Map([['k-late-miss', [{ name: 'search' }]]]),
  });

  await lazy.wake(rec, { agent: agentA });
  assert.equal(lazy.statusOf(rec.key).state, 'loader-applied');

  const grantRes = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-late-miss', publicName: 'mcp__latemiss__search' });
  assert.equal(grantRes.ok, false);
  assert.equal(grantRes.status, 409);
  assert.equal(lazy.statusOf(rec.key).state, 'loader-applied');
  assert.equal(calls.activate.length, 0);
  lazy.dispose();
});

test('session-tool-grant with real createLazySpawnController: loader-applied promote failure returns 409 without activating', async () => {
  const rec = { key: 'k-late-fail', serverName: 'latefail', name: 'LateFail', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  let liveRec = rec;
  const { lazy, control, calls, agentA } = makeRealLazyFixture({
    record: rec,
    observed: ['mcp__latefail__search'],
    cachedByKey: new Map([['k-late-fail', [{ name: 'search' }]]]),
    getLatestRecord: (key) => (key === rec.key ? liveRec : null),
  });

  await lazy.wake(rec, { agent: agentA });
  assert.equal(lazy.statusOf(rec.key).state, 'loader-applied');

  // Simulate state invalidation before promoteLateRegistration runs (real controller rejects it)
  liveRec = { ...rec, enabled: false };

  const grantRes = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-late-fail', publicName: 'mcp__latefail__search' });
  assert.equal(grantRes.ok, false);
  assert.equal(grantRes.status, 409);
  assert.equal(lazy.statusOf(rec.key).state, 'loader-applied');
  assert.equal(calls.activate.length, 0);
  lazy.dispose();
});

test('session-tool-grant: agent replaced during wake returns 409 even when revision matches', async () => {
  const rec = { key: 'k-qmd', serverName: 'qmd', name: 'QMD', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const agent1 = { id: 's1', session: { id: 's1' }, instance: 1 };
  const agent2 = { id: 's1', session: { id: 's1' }, instance: 2 };
  let activeAgent = agent1;
  let currentObserved = [];
  const calls = { activate: [] };

  const control = createSlashControl({
    getRecords: () => [rec],
    getDescriptors: () => [],
    sessionRecordReady: () => true,
    isSessionAllowed,
    scopeBindingForKey: (key) => ({ connectionKey: key, global: true, projects: [] }),
    workspaceIdForAgent: () => 'ws-1',
    workspaceNames: () => new Map([['ws-1', 'WS1']]),
    isToolAllowed: () => true,
    cachedToolsForRecord: () => ({ entry: { tools: [{ name: 'search' }] } }),
    readObservedNames: () => currentObserved,
    resolveSessionAgent: (sid) => (sid === 's1' ? activeAgent : null),
    resolveSessionWorkspaceId: () => 'ws-1',
    recordConnectionView: () => ({ connectionState: 'connected' }),
    sessionInjectionIssueOf: () => '',
    sessionInjection: {
      status: () => ({ revision: 0, active: [], partial: false, restrictionPending: false, statusUnavailable: false, maskSynchronized: true }),
      inspect: () => ({ active: false }),
      activate: (target, opts) => {
        calls.activate.push({ target, opts });
        return { activated: 1, mutationRevision: 1, partial: false, restrictionPending: false, statusUnavailable: false, maskSynchronized: true };
      },
    },
    getLazySpawn: () => ({
      getStatusView: () => ({ processMode: 'on-demand', state: 'deferred', dormant: true }),
      statusOf: () => ({ state: 'deferred', generation: 0 }),
      wake: async () => {
        activeAgent = agent2;
        currentObserved = ['mcp__qmd__search'];
        return { ok: true };
      },
    }),
  });

  const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__search' });
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(calls.activate.length, 0);
});

test('session-tool-grant: sessionInjection.status throwing before wake returns 409 without waking', async () => {
  const rec = { key: 'k-qmd', serverName: 'qmd', name: 'QMD', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const calls = { wake: [], activate: [] };
  const control = createSlashControl({
    getRecords: () => [rec],
    getDescriptors: () => [],
    sessionRecordReady: () => true,
    isSessionAllowed,
    scopeBindingForKey: (key) => ({ connectionKey: key, global: true, projects: [] }),
    workspaceIdForAgent: () => 'ws-1',
    workspaceNames: () => new Map([['ws-1', 'WS1']]),
    isToolAllowed: () => true,
    cachedToolsForRecord: () => ({ entry: { tools: [{ name: 'search' }] } }),
    readObservedNames: () => [],
    resolveSessionAgent: (sid) => (sid === 's1' ? { id: 's1' } : null),
    resolveSessionWorkspaceId: () => 'ws-1',
    recordConnectionView: () => ({ connectionState: 'connected' }),
    sessionInjectionIssueOf: () => '',
    sessionInjection: {
      status: () => { throw new Error('status-boom Basic dXNlcjpwYXNz {"apiKey":"secret123"} /Users/alice/secret'); },
      inspect: () => ({ active: false }),
      activate: () => { calls.activate.push(true); return {}; },
    },
    getLazySpawn: () => ({
      getStatusView: () => ({ processMode: 'on-demand', state: 'deferred', dormant: true }),
      statusOf: () => ({ state: 'deferred', generation: 0 }),
      wake: async () => { calls.wake.push(true); return { ok: true }; },
    }),
  });

  const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: 'k-qmd', publicName: 'mcp__qmd__search' });
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(calls.wake.length, 0);
  assert.equal(calls.activate.length, 0);
  assert.equal(res.error.includes('dXNlcjpwYXNz'), false);
  assert.equal(res.error.includes('secret123'), false);
  assert.equal(res.error.includes('/Users/alice/secret'), false);
});

test('session-tool-grant with real createLazySpawnController: first status() throw returns 409 without waking or activating', async () => {
  const rec = { key: 'k-qmd-once', serverName: 'qmdonce', name: 'QMDOnce', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  let statusCalls = 0;
  let provisionCalls = 0;
  let wakeCalls = 0;
  const activateCalls = [];
  let currentObserved = [];

  const lazy = createLazySpawnController({
    sessionLazyStartup: true,
    enableProcessMode: true,
    getLatestRecord: (key) => (key === rec.key ? rec : null),
    getAllRecords: () => [rec],
    getScopeBinding: (key) => ({ connectionKey: key, global: true, projects: [] }),
    workspaceIdForAgent: () => 'ws-1',
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isStdioConfirmed: () => true,
    provisionRecord: async () => {
      provisionCalls += 1;
      currentObserved = ['mcp__qmdonce__search'];
      return { status: 'mounted' };
    },
  });

  const lazySpy = Object.assign(Object.create(lazy), {
    wake: (...args) => {
      wakeCalls += 1;
      return lazy.wake(...args);
    },
  });

  const control = createSlashControl({
    getRecords: () => [rec],
    getDescriptors: () => [],
    sessionRecordReady: () => true,
    isSessionAllowed,
    scopeBindingForKey: (key) => ({ connectionKey: key, global: true, projects: [] }),
    workspaceIdForAgent: () => 'ws-1',
    workspaceNames: () => new Map([['ws-1', 'WS1']]),
    isToolAllowed: () => true,
    cachedToolsForRecord: () => ({ entry: { tools: [{ name: 'search' }] } }),
    readObservedNames: () => currentObserved,
    resolveSessionAgent: (sid) => (sid === 's1' ? { id: 's1', session: { id: 's1' } } : null),
    resolveSessionWorkspaceId: () => 'ws-1',
    recordConnectionView: () => ({ connectionState: 'connected' }),
    sessionInjectionIssueOf: () => '',
    sessionInjection: {
      status: () => {
        statusCalls += 1;
        if (statusCalls === 1) {
          throw new Error('first-status-boom Basic dXNlcjpwYXNz');
        }
        return { revision: 0, active: [], activeCount: 0, partial: false, restrictionPending: false, statusUnavailable: false, maskSynchronized: true };
      },
      inspect: () => ({ active: false }),
      activate: (target, opts) => {
        activateCalls.push({ target, opts });
        return { activated: 1, mutationRevision: 1, partial: false, restrictionPending: false, statusUnavailable: false, maskSynchronized: true };
      },
    },
    getLazySpawn: () => lazySpy,
  });

  try {
    lazy.markDeferred(rec);
    assert.equal(lazy.getStatusView(rec).dormant, true);
    const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: rec.key, publicName: 'mcp__qmdonce__search' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.equal(statusCalls, 1);
    assert.equal(wakeCalls, 0);
    assert.equal(provisionCalls, 0);
    assert.equal(activateCalls.length, 0);
    assert.equal(res.error.includes('dXNlcjpwYXNz'), false);
  } finally {
    lazy.dispose();
  }
});

test('session-tool-grant with real createLazySpawnController: missing revision returns 409 without waking or activating', async () => {
  const rec = { key: 'k-qmd-norev', serverName: 'qmdnorev', name: 'QMDNoRev', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  let wakeCalls = 0;
  const { lazy, control, calls } = makeRealLazyFixture({
    record: rec,
    observed: [],
    cachedByKey: new Map([[rec.key, [{ name: 'search' }]]]),
    sessionInjectionStatusImpl: () => ({ active: [], activeCount: 0, partial: false, restrictionPending: false, statusUnavailable: false, maskSynchronized: true }),
    provisionRecord: async () => {
      wakeCalls += 1;
      return { status: 'mounted' };
    },
  });
  try {
    lazy.markDeferred(rec);
    assert.equal(lazy.getStatusView(rec).dormant, true);
    const res = await control.grantSessionTool({ sessionId: 's1', connectionKey: rec.key, publicName: 'mcp__qmdnorev__search' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 409);
    assert.match(res.error, /revision-unavailable/);
    assert.equal(wakeCalls, 0);
    assert.equal(calls.activate.length, 0);
  } finally {
    lazy.dispose();
  }
});

test('slash-catalog: prefix-conflicting cached tools and duplicate trimmed serverNames are unavailable', () => {
  const shortRec = { key: 'k-a', serverName: 'a', name: 'A', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const longRec = { key: 'k-ab', serverName: 'a__b', name: 'AB', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const dup1 = { key: 'k-dup-1', serverName: ' dup ', name: 'Dup1', enabled: true, injectionMode: 'session', processMode: 'on-demand' };
  const dup2 = { key: 'k-dup-2', serverName: 'dup', name: 'Dup2', enabled: true, injectionMode: 'session', processMode: 'on-demand' };

  const payload = buildSlashCatalogPayload({
    sessionId: 's1',
    workspaceId: 'ws-1',
    records: [shortRec, longRec, dup1, dup2],
    cachedToolsByKey: new Map([
      ['k-a', [{ name: 'ok' }, { name: 'b__secret' }]],
      ['k-ab', [{ name: 'secret' }]],
      ['k-dup-1', [{ name: 't1' }]],
      ['k-dup-2', [{ name: 't2' }]],
    ]),
    lifecycleStatusForKey: () => ({ processMode: 'on-demand', state: 'deferred', dormant: true }),
  });

  const srvA = payload.servers.find((s) => s.connectionKey === 'k-a');
  assert.deepEqual(srvA.tools.map((t) => ({ name: t.toolName, status: t.status })), [
    { name: 'b__secret', status: 'unavailable' },
    { name: 'ok', status: 'enableable' },
  ]);

  const srvDup1 = payload.servers.find((s) => s.connectionKey === 'k-dup-1');
  const srvDup2 = payload.servers.find((s) => s.connectionKey === 'k-dup-2');
  assert.equal(srvDup1.serverName, 'dup');
  assert.equal(srvDup1.tools[0].status, 'unavailable');
  assert.equal(srvDup2.tools[0].status, 'unavailable');
});
