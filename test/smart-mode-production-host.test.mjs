import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { Agent, get } from 'node:http';
import { SmartModeStore } from '../lib/smart-mode-store.js';
import { host } from '../scripts/fixtures/smart-mode-profile.mjs';
import { productionHarness } from '../scripts/fixtures/smart-mode-production.mjs';
import { signedEvidenceFixture } from '../scripts/fixtures/read-only-evidence.mjs';

const contract = (name, fn) => test(`normal plugin startup: ${name}`, { skip: !host, timeout: 60000 }, fn);
const ok = (value) => { assert.equal(value.ok, true, JSON.stringify(value)); return value.result; };
async function search(f, sessionId, count) {
  return f.waitFor(async () => {
    const response = await f.rpc('search', { sessionId, query: 'fixture' });
    return response.ok && response.result.total === count ? response.result : undefined;
  });
}

contract('actual Host services expose authenticated controls without enabling a default; one confirmation activates new sessions', async (t) => {
  const f = await productionHarness(t);
  let state = ok(await f.rpc('state'));
  assert.equal(state.defaultMode, 'compat'); assert.equal(state.mounted, false);
  assert.deepEqual(state.workspaces, [{ id: 'workspace-a', title: 'Synthetic project' }]);
  const old = ok(await f.rpc('create')); await f.prompt(old.sessionId);
  const nativeNames = () => f.h.ctx.tools.schemas(f.h.ctx.agents.get(old.sessionId)).map((tool) => tool.name);
  assert.equal(nativeNames().filter((name) => name.startsWith('mcp_connector_')).length, 25);
  assert.ok(f.h.sources.every((source) => nativeNames().includes(source.publicName)));
  await f.enable();
  const fresh = ok(await f.rpc('create')); await f.prompt(fresh.sessionId);
  state = ok(await f.rpc('state'));
  assert.equal(state.sessions.find((row) => row.sessionId === old.sessionId).mode, 'compat');
  assert.equal(state.sessions.find((row) => row.sessionId === fresh.sessionId).mode, 'smart');
  const agent = f.h.ctx.agents.get(fresh.sessionId), names = f.h.ctx.tools.schemas(agent).map((tool) => tool.name);
  assert.deepEqual(names.filter((name) => name.startsWith('mcp_connector_')).sort(), ['mcp_connector_discover', 'mcp_connector_session_tools']);
  assert.ok(f.h.sources.every((source) => !names.includes(source.publicName)));
  const search = await f.waitFor(async () => {
    const value = await f.rpc('search', { sessionId: fresh.sessionId, query: 'fixture' });
    return value.ok && value.result.total === 4 ? value.result : undefined;
  });
  const item = search.items[0];
  const inspected = ok(await f.rpc('inspect', { sessionId: fresh.sessionId, sourceId: item.sourceId }));
  assert.equal(inspected.definition.inputSchema.properties.query.default, 'fixture');
  assert.deepEqual(inspected.definition.inputSchema.properties.query.examples, ['synthetic']);
  const result = await f.h.ctx.tools.get('mcp_connector_discover', agent).execute({ action: 'prepare', capabilityIds: [item.capabilityId] },
    { agent, signal: new AbortController().signal });
  assert.equal(result.message, 'READ_ONLY_REVIEW_REQUIRED');
  const review = ok(await f.rpc('previewReview', { sessionId: fresh.sessionId, sourceId: item.sourceId,
    evidenceHash: 'e'.repeat(64), enabled: true, validForMs: 60000, expectedRevision: 0 }));
  assert.equal((await f.rpc('commit', { previewId: review.previewId })).code, 'READ_ONLY_APPROVAL_REQUIRED');
  assert.ok(f.metadataCalls > 0); assert.deepEqual(f.h.errors, []);
});

contract('real signed browser cookie is required and normal workspace placement is retained', async (t) => {
  const f = await productionHarness(t, { multipleWorkspaces: true });
  assert.equal((await f.rpc('state', {}, { cookie: '' })).status, 403);
  assert.equal((await f.rpc('state', {}, { cookie: 'fake=owner', 'x-principal': 'owner' })).status, 403);
  assert.equal((await f.rpc('state', {}, { origin: 'https://foreign.invalid' })).status, 403);
  // API operator admission is a real signed Host cookie, but is not the
  // browser-owner surface authorized to manage this control page.
  assert.equal((await f.rpc('state', {}, { cookie: await f.operatorCookie() })).status, 403);
  assert.equal((await f.rpc('create')).code, 'CONTROL_WORKSPACE_REQUIRED');
  const created = ok(await f.rpc('create', { workspaceId: 'workspace-b' }));
  assert.equal(f.h.ctx.agents.get(created.sessionId).session.header.cwd, f.workspaceRows[1].path);
  assert.ok(f.workspaceRows[1].sessionIds.includes(created.sessionId));
  await f.prompt(created.sessionId);
  await f.enable();
  const forged = ok(await f.rpc('create', { workspaceId: 'workspace-a' }));
  await f.h.drive(f.h.ctx.agents.get(forged.sessionId), host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Synthetic background.' }] }));
  const store = await SmartModeStore.open({ profileDir: f.path });
  try { assert.equal((await store.readSnapshot(forged.sessionId)).mode, 'compat'); } finally { await store.close(); }
  assert.deepEqual(f.h.errors, []);
});

contract('authenticated Smart Control follows a non-loopback listener across OS-assigned ports', async (t) => {
  const bindHost = Object.values(networkInterfaces()).flat()
    .find((address) => address?.family === 'IPv4' && !address.internal)?.address;
  assert.ok(bindHost, 'a non-loopback IPv4 interface is required for this Host contract');
  const first = await productionHarness(t, { bindHost });
  const firstPort = new URL(first.origin).port;
  assert.ok(Number(firstPort) > 0);
  const agent = new Agent();
  t.after(() => agent.destroy());

  async function checkReads(fixture, headers, status, scenario = 'valid browser session') {
    for (const path of ['', 'capabilities']) {
      // Use a direct node:http agent to preserve the exact Host header on the wire.
      const response = await new Promise((resolve, reject) => {
        get(new URL(path, fixture.url), { agent, headers, signal: AbortSignal.timeout(5000) }, resolve).on('error', reject);
      });
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      assert.equal(response.statusCode, status, `${scenario} at ${path || 'control page'}`);
      if (status === 403) assert.equal(JSON.parse(Buffer.concat(chunks)).code, 'CONTROL_FORBIDDEN');
    }
  }

  const browser = { cookie: first.cookie };
  await checkReads(first, browser, 200);
  const operator = await first.operatorCookie();
  assert.ok(operator);
  for (const [scenario, headers] of [
    ['untrusted Host', { ...browser, host: 'untrusted.example.invalid' }],
    ['mismatched Origin', { ...browser, origin: 'http://foreign.example.invalid' }],
    ['cross-site request', { ...browser, origin: first.origin, 'sec-fetch-site': 'cross-site' }],
    ['missing session', {}],
    ['invalid session', { cookie: `${first.cookie}invalid` }],
    ['API operator session', { cookie: operator }],
  ]) await checkReads(first, headers, 403, scenario);
  assert.equal((await first.rpc('state')).status, 200);

  for (const headers of [
    { ...browser, 'x-mcp-control-nonce': first.nonce },
    { ...browser, origin: first.origin },
  ]) {
    const response = await fetch(`${first.url}api`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"method":"state"}',
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'CONTROL_CSRF_REJECTED');
  }

  // Keep the first listener bound so the second port assignment is distinct.
  await t.test('a second listener admits its own browser session', async (secondTest) => {
    const second = await productionHarness(secondTest, { bindHost });
    const secondPort = new URL(second.origin).port;
    assert.ok(Number(secondPort) > 0);
    assert.notEqual(secondPort, firstPort);
    await checkReads(second, { cookie: second.cookie }, 200);
    await checkReads(second, browser, 403, 'session from the first listener');
    assert.equal((await second.rpc('state')).status, 200);
  });
});

contract('a real disk write failure rolls back newly mounted restrictions before retry', async (t) => {
  const f = await productionHarness(t), created = ok(await f.rpc('create'));
  await f.prompt(created.sessionId);
  const state = ok(await f.rpc('state'));
  const preview = ok(await f.rpc('previewMode', { mode: 'smart', expectedRevision: state.policyRevision }));
  const defaults = join(f.path, 'storages', 'mcp_connector_smart_v1', 'defaults');
  await fs.writeFile(defaults, 'synthetic write-failure fixture', { flag: 'wx' });
  try {
    assert.equal((await f.rpc('commit', { previewId: preview.previewId })).ok, false);
    // Verify the actual Host rollback while the disk fault still exists. A
    // state read also needs this directory: Linux correctly returns ENOTDIR
    // rather than treating an obstructed policy store as an empty default.
    const names = f.h.ctx.tools.schemas(f.h.ctx.agents.get(created.sessionId)).map((row) => row.name);
    assert.equal(names.filter((name) => name.startsWith('mcp_connector_')).length, 25);
    assert.ok(f.h.sources.every((source) => names.includes(source.publicName)));
  } finally { await fs.unlink(defaults); }
  const after = ok(await f.rpc('state'));
  assert.equal(after.mounted, false); assert.equal(after.defaultMode, 'compat'); assert.equal(after.policyRevision, 0);
  await f.enable(); assert.equal(ok(await f.rpc('state')).mounted, true);
  assert.deepEqual(f.h.errors, []);
});

contract('normal governance and workspace scopes remain authoritative; disabled members cannot stall permitted sources', async (t) => {
  const f = await productionHarness(t, { multipleWorkspaces: true });
  await f.enable();
  const a = ok(await f.rpc('create', { workspaceId: 'workspace-a' })); await f.prompt(a.sessionId);
  const b = ok(await f.rpc('create', { workspaceId: 'workspace-b' })); await f.prompt(b.sessionId);
  const initial = await search(f, a.sessionId, 4), company = initial.items.find((row) => row.serverName === 'qcc-company');
  assert.ok(company);
  const manualKey = f.h.scope.connections[2].connectionKey;
  assert.equal((await f.legacy('setInjectionMode', { key: manualKey, mode: 'session' })).ok, true);
  const manual = (await search(f, a.sessionId, 4)).items.find((row) => row.serverName === 'qcc-ipr');
  assert.equal(manual.manual, true); assert.equal(manual.available, false);
  assert.equal((await search(f, b.sessionId, 4)).items.find((row) => row.sourceId === manual.sourceId).available, false);
  const manualAgent = f.h.ctx.agents.get(a.sessionId);
  const manualPrepare = await f.h.ctx.tools.get('mcp_connector_discover', manualAgent).execute({ action: 'prepare', capabilityIds: [manual.capabilityId] },
    { agent: manualAgent, signal: new AbortController().signal });
  assert.equal(manualPrepare.message, 'MANUAL_ACTIVATION_REQUIRED');
  assert.equal((await f.legacy('setInjectionMode', { key: manualKey, mode: 'always' })).ok, true);
  await search(f, a.sessionId, 4);
  const scopeInput = { key: f.h.scope.connections[0].connectionKey, targetScope: 'project', targetWorkspaceId: 'workspace-a' };
  const preview = await f.legacy('previewConnectionScope', scopeInput); assert.equal(preview.ok, true, JSON.stringify(preview));
  const scoped = await f.legacy('applyConnectionScope', { ...scopeInput, expectedRevision: preview.detail.baseRevision });
  assert.equal(scoped.ok, true, JSON.stringify(scoped));
  assert.equal((await search(f, a.sessionId, 4)).total, 4);
  assert.equal((await search(f, b.sessionId, 3)).total, 3);
  const denied = await f.legacy('applyPolicy', { scope: 'server', connectorId: 'qcc-company', serverName: 'qcc-risk', effect: 'deny', expectedRevision: 0 });
  assert.equal(denied.ok, true, JSON.stringify(denied));
  assert.equal((await search(f, a.sessionId, 2)).total, 2);
  const disabled = await f.legacy('setEnabled', { key: f.h.scope.connections[0].connectionKey, enabled: false });
  assert.equal(disabled.ok, true, JSON.stringify(disabled));
  assert.equal((await search(f, a.sessionId, 1)).total, 1);
  ok(await f.rpc('layer', { enabled: false }));
  const legacyNames = f.h.ctx.tools.schemas(f.h.ctx.agents.get(a.sessionId)).map((row) => row.name);
  assert.equal(legacyNames.filter((name) => name.startsWith('mcp_connector_')).length, 25);
  assert.ok(!legacyNames.includes(company.publicName));
  assert.ok(!legacyNames.some((name) => name.startsWith('mcp__qcc-risk__')));
  assert.deepEqual(f.h.errors, []);
});

async function checkRegistrationChange(t, alreadyRefreshing) {
  const f = await productionHarness(t);
  await f.enable();
  const { sessionId } = ok(await f.rpc('create'));
  await f.prompt(sessionId);
  const item = (await search(f, sessionId, 4)).items[0];
  const inspect = async () => ok(await f.rpc('inspect', { sessionId, sourceId: item.sourceId })).source;
  const before = await inspect();
  const row = f.h.rows.find(entry => entry.connectionKey === before.connectionKey && entry.definition.name === before.rawName);
  const source = f.h.sources.find(source => source.publicName === item.publicName);
  const start = f.metadataCalls;
  const syntheticFetch = globalThis.fetch;
  const endpoints = new Set();
  let replaced = false;
  try {
    globalThis.fetch = async (url, init) => {
      const response = await syntheticFetch(url, init);
      endpoints.add(String(url.url ?? url));
      if (!replaced && JSON.parse(init.body ?? '{}').method === 'tools/list') {
        // The response already contains the old definition. Replace the Host
        // registration before the connector receives that response.
        replaced = true;
        row.definition.outputSchema.description = 'Replacement during discovery';
        f.h.replaceRegistration(source);
      }
      return response;
    };
    if (alreadyRefreshing) {
      f.h.replaceRegistration(source);
      await f.waitFor(() => replaced);
    } else {
      const result = await f.legacy('toolsList', { connectorId: 'qcc-company', connectionKey: before.connectionKey });
      assert.equal(replaced, true);
      assert.equal(result.ok, false, 'the stale response must not populate the tools cache');
    }
    await search(f, sessionId, 4);
    assert.notEqual((await inspect()).definitionFingerprint, before.definitionFingerprint);
    f.h.ctx.emit('tools/change');
    await search(f, sessionId, 4);
    assert.equal(endpoints.size, 1, 'both sequences must probe the same member');
    assert.equal(f.metadataCalls - start, 6, 'one stale sequence, one fresh sequence, no replay on unchanged events');
  } finally {
    globalThis.fetch = syntheticFetch;
  }
}

contract('a registration change during discovery discards the old result and refreshes only that member',
  t => checkRegistrationChange(t, false));
contract('consecutive registration changes during a refresh discard the intermediate definition',
  t => checkRegistrationChange(t, true));

for (const phase of ['background cache write', 'manual cache write', 'sibling response']) {
  contract('a registration change during a ' + phase + ' keeps targeted discovery due', async t => {
    const f = await productionHarness(t);
    await f.enable();
    const { sessionId } = ok(await f.rpc('create'));
    await f.prompt(sessionId);
    await search(f, sessionId, 4);
    const [first, second] = f.h.records;
    const source = f.h.sources.find(item => item.connectionKey === first.key);
    const { definition } = f.h.rows.find(row => row.connectionKey === first.key);
    const explorer = async () => (await f.legacy('toolExplorer', { connectionKey: first.key })).detail;
    await f.waitFor(async () => (await explorer()).connections.every(row => row.retryReason === 'success'));

    const batch = phase === 'sibling response';
    const catalog = f.tables.get('tool_catalog');
    const put = catalog.put.bind(catalog);
    const fetch = globalThis.fetch;
    const lists = [];
    let replaced = false;
    const replace = () => {
      replaced = true;
      definition.description = 'Replacement fixture';
      f.h.replaceRegistration(source);
    };
    definition.description = 'Superseded fixture';
    t.mock.method(catalog, 'put', async (key, value) => {
      // The old response has already reached the connector. Interrupt
      // persistence before the table exposes it to the next reader.
      if (key === first.key && !batch && !replaced) replace();
      await put(key, value);
    });
    try {
      globalThis.fetch = async (url, init) => {
        const response = await fetch(url, init);
        if (JSON.parse(init.body ?? '{}').method === 'tools/list') {
          const record = f.h.records.find(row => row.url === String(url.url ?? url));
          lists.push(record.key);
          if (batch && record === second && !replaced) {
            assert.equal((await catalog.get(first.key)).tools[0].description, 'Superseded fixture');
            replace();
          }
        }
        return response;
      };
      if (phase === 'background cache write') f.h.replaceRegistration(source);
      else await f.legacy('toolsList', { connectorId: first.connectorId, connectionKey: batch ? undefined : first.key });

      const view = await f.waitFor(async () => {
        if (!replaced) return;
        const latest = await explorer();
        if (latest.selectedConnections[0].retryReason === 'success') return latest;
      });
      const expected = batch ? f.h.records.map(row => row.key) : [first.key];
      assert.deepEqual(lists.sort(), [...expected, first.key].sort(), 'only the changed member should be rediscovered');
      assert.equal(view.items[0].description, 'Replacement fixture');
      assert.equal((await catalog.get(first.key)).tools[0].description, 'Replacement fixture');
      const item = (await search(f, sessionId, 4)).items.find(row => row.publicName === source.publicName);
      const inspected = ok(await f.rpc('inspect', { sessionId, sourceId: item.sourceId }));
      assert.equal(inspected.definition.description, 'Replacement fixture');
    } finally { globalThis.fetch = fetch; }
  });
}

for (const [status, reason] of [[401, 'auth'], [429, 'rate-limit'], [503, 'retry']]) {
  contract('a superseded batch cannot overwrite a replacement registration HTTP ' + status, async t => {
    const f = await productionHarness(t);
    await f.enable();
    const [first, second] = f.h.records;
    const source = f.h.sources.find(row => row.connectionKey === first.key);
    const inspect = async () => (await f.legacy('toolExplorer', { connectionKey: first.key })).detail.selectedConnections[0];
    await f.waitFor(async () => (await inspect()).retryReason === 'success');
    const fetch = globalThis.fetch;
    let release, waiting = false, replaced = false;
    const gate = new Promise(resolve => { release = resolve; });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (JSON.parse(init.body ?? '{}').method === 'tools/list') {
        const endpoint = String(url.url ?? url);
        if (endpoint === second.url) { waiting = true; await gate; }
        if (replaced && endpoint === first.url) {
          return new Response(null, { status, headers: status === 429 ? { 'retry-after': '600' } : {} });
        }
      }
      return fetch(url, init);
    });
    const batch = f.legacy('toolsList', { connectorId: first.connectorId });
    let expected;
    try {
      await f.waitFor(() => waiting);
      replaced = true;
      f.h.replaceRegistration(source);
      expected = await f.waitFor(async () => {
        const row = await inspect();
        if (row.retryReason === reason) return row;
      });
    } finally { release(); }
    const { servers } = (await batch).detail;
    const after = await inspect();
    assert.equal(after.retryReason, reason);
    assert.equal(after.nextDiscoveryAt, expected.nextDiscoveryAt);
    assert.equal(after.checkedAt, expected.checkedAt);
    assert.equal(after.toolCount, 0, 'old registration must not be offered as the new tool cache');
    assert.equal(await f.tables.get('tool_catalog').get(first.key), undefined);
    assert.ok(servers.find(row => row.serverName === second.serverName).ok);
    assert.equal(servers.find(row => row.serverName === first.serverName).ok, false);
  });
}

contract('a late 429 after registration replacement still limits the same endpoint', async t => {
  const f = await productionHarness(t);
  await f.enable();
  const source = f.h.sources[0];
  const { connectionKey } = source;
  const endpoint = f.h.records.find(row => row.key === connectionKey).url;
  const plan = async () => (await f.legacy('toolExplorer', { connectionKey })).detail.selectedConnections[0];
  await f.waitFor(async () => (await plan()).retryReason === 'success');
  const fetch = globalThis.fetch;
  let lists = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url.url ?? url) === endpoint && JSON.parse(init.body ?? '{}').method === 'tools/list' && ++lists === 1) {
      f.h.replaceRegistration(source);
      return new Response(null, { status: 429, headers: { 'retry-after': '600' } });
    }
    return fetch(url, init);
  });
  const result = await f.legacy('toolsList', { connectorId: 'qcc-company', connectionKey });
  const held = await plan();
  assert.equal(held.retryReason, 'rate-limit');
  assert.ok(held.nextDiscoveryAt > Date.now() + 590_000);
  assert.equal(result.detail.servers[0].errorKind, 'rate-limit');
  assert.equal(held.toolCount, 0);
  await f.legacy('toolsList', { connectorId: 'qcc-company', connectionKey });
  assert.equal(lists, 1);
});

contract('replacing a registration during reconnect preserves the discovery rate limit', async t => {
  const f = await productionHarness(t);
  await f.enable();
  const { sessionId } = ok(await f.rpc('create'));
  await f.prompt(sessionId);
  await search(f, sessionId, 4);
  const source = f.h.sources[0];
  const { connectionKey } = source;
  const plan = async () => (await f.legacy('toolExplorer', { connectionKey })).detail.selectedConnections[0];
  const syntheticFetch = globalThis.fetch;
  let limited = true;
  try {
    globalThis.fetch = async (url, init) => {
      if (limited && JSON.parse(init.body ?? '{}').method === 'tools/list') {
        return new Response(null, { status: 429, headers: { 'retry-after': '600' } });
      }
      return syntheticFetch(url, init);
    };
    assert.equal((await f.legacy('toolsList', { connectorId: 'qcc-company', connectionKey })).ok, false);
    const before = await plan();
    assert.equal(before.retryReason, 'rate-limit');
    limited = false;
    const update = f.services.loader.update.bind(f.services.loader);
    let replaced = false;
    t.mock.method(f.services.loader, 'update', async (id, patch) => {
      await update(id, patch);
      if (patch.config) {
        f.h.replaceRegistration(source);
        replaced = true;
      }
    });
    const start = f.metadataCalls;
    ok(await f.legacy('reconnect', { key: connectionKey }));
    assert.equal(replaced, true);
    await new Promise(resolve => setTimeout(resolve, 250));
    const after = await plan();
    assert.equal(after.retryReason, 'rate-limit');
    assert.equal(after.nextDiscoveryAt, before.nextDiscoveryAt);
    assert.equal(f.metadataCalls - start, 1, 'only the explicit handshake should run');
  } finally { globalThis.fetch = syntheticFetch; }
});

contract('a registration returning after a completed removal refresh uses fresh metadata', async t => {
  const f = await productionHarness(t);
  await f.enable();
  const { sessionId } = ok(await f.rpc('create'));
  await f.prompt(sessionId);
  await search(f, sessionId, 4);
  // Keep a disposer for a fifth tool so a whole probe can run while it is absent.
  const extra = structuredClone(f.h.rows[0]);
  extra.definition.name = 'fixture_returning_tool';
  f.h.rows.push(extra);
  const name = 'mcp__' + extra.serverName + '__' + extra.definition.name;
  const register = () => f.h.ctx.tools.register({ ...f.h.ctx.tools.get(f.h.sources[0].publicName), name });
  const unregister = register();
  ok(await f.legacy('toolsList', { connectorId: 'qcc-company', connectionKey: extra.connectionKey }));
  const { sourceId } = (await search(f, sessionId, 5)).items.find(item => item.publicName === name);
  const fingerprint = async () => ok(await f.rpc('inspect', { sessionId, sourceId })).source.definitionFingerprint;
  const before = await fingerprint();
  const start = f.metadataCalls;
  unregister();
  await search(f, sessionId, 4);
  assert.equal(f.metadataCalls - start, 3);
  extra.definition.outputSchema.description = 'Updated after removal';
  register();
  await search(f, sessionId, 5);
  assert.notEqual(await fingerprint(), before);
  assert.equal(f.metadataCalls - start, 6, 'each transition refreshes just the changed member once');
});

contract('synthetic fingerprint approval enables prepare only in its session; rollback and cold restart discard loading', async (t) => {
  const f = await productionHarness(t); await f.enable();
  const a = ok(await f.rpc('create')); await f.prompt(a.sessionId);
  const b = ok(await f.rpc('create')); await f.prompt(b.sessionId);
  const item = (await search(f, a.sessionId, 4)).items[0];
  const inspected = ok(await f.rpc('inspect', { sessionId: a.sessionId, sourceId: item.sourceId }));
  const store = await SmartModeStore.open({ profileDir: f.path, approveReadOnlyReview: async (review) => review.accountRef === 'synthetic-grant-a' });
  try {
    await store.setReadOnlyReview({ version: 1, accountRef: f.h.scope.accountRef, groupId: f.h.scope.groupId,
      sourceId: item.sourceId, definitionFingerprint: inspected.source.definitionFingerprint, enabled: true,
      validFrom: Date.now() - 1000, expiresAt: Date.now() + 3600000,
      review: { effect: 'read-only', evidenceHash: 'a'.repeat(64), reviewedAt: Date.now(), reviewerHash: 'b'.repeat(64) } }, { expectedRevision: 0 });
  } finally { await store.close(); }
  // A historical local approval alone must not bypass the new production gate.
  ok(await f.rpc('layer', { enabled: false })); ok(await f.rpc('layer', { enabled: true }));
  const beforeEvidence = await f.h.ctx.tools.get('mcp_connector_discover', f.h.ctx.agents.get(a.sessionId)).execute(
    { action: 'prepare', capabilityIds: [item.capabilityId] }, { agent: f.h.ctx.agents.get(a.sessionId), signal: new AbortController().signal });
  assert.equal(beforeEvidence.message, 'READ_ONLY_REVIEW_REQUIRED');
  const signed = await signedEvidenceFixture(f.path, f.h.scope, [inspected.source]); await signed.deliver();
  ok(await f.rpc('layer', { enabled: false })); ok(await f.rpc('layer', { enabled: true }));
  await search(f, a.sessionId, 4);
  const agent = f.h.ctx.agents.get(a.sessionId), other = f.h.ctx.agents.get(b.sessionId);
  const prepared = await f.h.ctx.tools.get('mcp_connector_discover', agent).execute({ action: 'prepare', capabilityIds: [item.capabilityId] },
    { agent, signal: new AbortController().signal });
  assert.notEqual(prepared.message, 'READ_ONLY_REVIEW_REQUIRED');
  assert.ok(f.h.ctx.tools.get(item.publicName, agent), JSON.stringify(prepared));
  assert.equal(f.h.ctx.tools.get(item.publicName, other), undefined);
  const changedRow = f.h.rows.find((row) => row.connectionKey === inspected.source.connectionKey && row.definition.name === inspected.source.rawName);
  changedRow.definition.outputSchema.description = 'Synthetic changed output contract';
  const beforeReplacement = f.metadataCalls;
  f.h.replaceRegistration(f.h.sources.find((source) => source.publicName === item.publicName));
  await search(f, a.sessionId, 4);
  assert.equal(f.metadataCalls - beforeReplacement, 3,
    'replacing a single registration refreshes one server only (initialize, initialized, tools/list)');
  const changed = ok(await f.rpc('inspect', { sessionId: a.sessionId, sourceId: item.sourceId }));
  assert.notEqual(changed.source.definitionFingerprint, inspected.source.definitionFingerprint);
  assert.equal(f.h.ctx.tools.get(item.publicName, agent), undefined);
  const rejected = await f.h.ctx.tools.get('mcp_connector_discover', agent).execute({ action: 'prepare', capabilityIds: [item.capabilityId] },
    { agent, signal: new AbortController().signal });
  assert.equal(rejected.message, 'READ_ONLY_REVIEW_REQUIRED');
  ok(await f.rpc('layer', { enabled: false }));
  assert.equal(ok(await f.rpc('state')).defaultMode, 'smart');
  assert.equal(f.h.ctx.tools.schemas(agent).filter((row) => row.name.startsWith('mcp_connector_')).length, 25);
  ok(await f.rpc('layer', { enabled: true }));
  assert.equal(f.h.ctx.tools.get(item.publicName, agent), undefined);
  await f.h.close();
  const restored = await productionHarness(t, { profileDir: f.path });
  assert.equal(ok(await restored.rpc('state')).mounted, true);
  const resolved = await restored.services.sessionController.resolveAgent(a.sessionId);
  assert.ok(resolved.agent, String(resolved.error));
  ok(await restored.rpc('resume', { sessionId: a.sessionId })); await restored.prompt(a.sessionId);
  assert.equal(ok(await restored.rpc('state')).sessions.find((row) => row.sessionId === a.sessionId).mode, 'smart');
  assert.equal(restored.h.ctx.tools.get(item.publicName, restored.h.ctx.agents.get(a.sessionId)), undefined);
  assert.deepEqual(restored.h.errors, []);
});

contract('a busy legacy Agent blocks initial activation without persisting the smart default', async (t) => {
  let enter, release, hold = false;
  const started = new Promise((resolve) => { enter = resolve; }), gate = new Promise((resolve) => { release = resolve; });
  const f = await productionHarness(t, { beforeReply: async () => { if (hold) { enter(); await gate; } } });
  const created = ok(await f.rpc('create')); await f.prompt(created.sessionId);
  const preview = ok(await f.rpc('previewMode', { mode: 'smart', expectedRevision: 0 }));
  hold = true; const pending = f.prompt(created.sessionId); await started;
  try {
    assert.equal((await f.rpc('commit', { previewId: preview.previewId })).code, 'INTEGRATION_REQUIRES_IDLE_AGENTS');
    const state = ok(await f.rpc('state'));
    assert.equal(state.mounted, false); assert.equal(state.defaultMode, 'compat'); assert.equal(state.policyRevision, 0);
  } finally { hold = false; release(); await pending; }
  await f.enable(); assert.equal(ok(await f.rpc('state')).mounted, true);
  assert.deepEqual(f.h.errors, []);
});
