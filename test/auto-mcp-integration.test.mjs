import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerAutoMcpActivator } from '../lib/auto-mcp-activator.js';
import { connectionVisibleInWorkspace } from '../lib/connection-scopes.js';
import { readHostToolNames } from '../lib/host-tool-names.js';
import { Config } from '../lib/index.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

const WORKSPACE = 'workspace-a';
const SCRAPER = 'mcp__scrapling__fetch';
const record = (serverName) => ({
  key: `key-${serverName}`, serverName, name: serverName, enabled: true, injectionMode: 'session',
});
const scraper = record('scrapling');
const docs = record('docs');
const message = (text, source = { kind: 'user', rpcId: 'rpc-owner-1' }) => ({
  role: 'user', source, content: [{ type: 'text', text }],
});

function fixture(t, {
  records = [scraper], dormant = [], enabled = true, origin, waitForWake,
} = {}) {
  const listeners = new Map();
  const guards = new Set();
  const masks = new Set();
  const sleeping = new Set(dormant.map(({ key }) => key));
  const names = new Set(records.filter(({ key }) => !sleeping.has(key))
    .map(({ serverName }) => `mcp__${serverName}__fetch`));
  const wakeCalls = [];
  const agent = {
    id: 'session-auto-mcp', workspaceId: WORKSPACE,
    session: { id: 'session-auto-mcp', header: { id: 'session-auto-mcp', origin } },
    ctx: { tools: {
      restrict({ deny }) {
        const mask = new Set(deny);
        masks.add(mask);
        return () => masks.delete(mask);
      },
    } },
  };
  const ctx = {
    agents: { list: () => [agent] },
    on(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
      return () => listeners.get(type).delete(handler);
    },
    tools: {
      definitions: () => [...names].map((name) => ({ name })),
      guard(handler) { guards.add(handler); return () => guards.delete(handler); },
      restrict() {},
    },
  };
  const workspaceIdForAgent = (target) => target.workspaceId;
  const scopeBindingForKey = (key) => ({ connectionKey: key, global: false, projects: [WORKSPACE] });
  const isRecordVisible = ({ key }, target) => connectionVisibleInWorkspace(
    scopeBindingForKey(key), workspaceIdForAgent(target),
  );
  const getRecords = () => records.values();
  const emit = (type, payload) => {
    for (const handler of listeners.get(type) ?? []) handler(payload);
  };
  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords, isRecordVisible, workspaceIdForAgent,
    checkLazyActivationBlock: ({ key }) => sleeping.has(key) ? { reason: 'connection-deferred' } : null,
  });
  sessionInjection.mountAgents(ctx);
  const listenerSnapshot = () => [...listeners].flatMap(([type, handlers]) => (
    [...handlers].map((handler) => [type, handler])
  ));
  const baselineListeners = listenerSnapshot();
  const dispose = registerAutoMcpActivator(ctx, {
    enabled, getRecords, isRecordVisible, scopeBindingForKey, sessionInjection,
    isToolAllowed: () => true,
    getDomainGroups: () => [{ id: 'scrapers', alias: '@爬虫', servers: ['scrapling'] }],
    cachedToolsForRecord: ({ serverName }) => ({
      entry: { tools: [{ name: 'fetch', publicName: `mcp__${serverName}__fetch` }] }, stale: false,
    }),
    getLifecycleStatus: ({ key }) => sleeping.has(key)
      ? { dormant: true, state: 'deferred' }
      : { dormant: false, state: 'ready' },
    readObservedNames: () => readHostToolNames(ctx.tools),
    async ensureWoken(target, options) {
      wakeCalls.push({ target, options });
      if (waitForWake) await waitForWake;
      sleeping.delete(target.key);
      names.add(`mcp__${target.serverName}__fetch`);
      emit('tools/change');
      return { ok: true };
    },
  });
  t.after(() => { dispose(); sessionInjection.dispose(); });
  const claim = (claimed) => emit('agent/inbox/claimed', { agent, message: claimed, turn: 1 });
  const step = (next = async () => ({ kind: 'enter', messages: [] })) => {
    const payload = { agent, signal: new AbortController().signal };
    const chain = [...(listeners.get('agent/pre-step') ?? [])]
      .reduceRight((tail, handler) => () => handler(payload, tail), next);
    return chain();
  };
  return {
    agent, wakeCalls, claim, step, dispose, listenerSnapshot, baselineListeners,
    active: () => sessionInjection.status(agent).active.map(({ publicName }) => publicName),
    masked: (name) => [...masks].some((mask) => mask.has(name)),
    guardDenial: (name) => [...guards].map((guard) => guard({ name, agent })).find(Boolean),
  };
}

test('Config defaults autoActivateOnUserMessage to true and accepts false', () => {
  assert.equal(Config({}).autoActivateOnUserMessage, true);
  assert.equal(Config({ autoActivateOnUserMessage: false }).autoActivateOnUserMessage, false);
});

test('a trusted claim unmasks and activates the observed connection synchronously', (t) => {
  const f = fixture(t);
  assert.equal(f.masked(SCRAPER), true);
  assert.ok(f.guardDenial(SCRAPER));
  f.claim(message('用 scrapling 抓一下页面'));
  assert.deepEqual(f.active(), [SCRAPER]);
  assert.equal(f.masked(SCRAPER), false);
  assert.equal(f.guardDenial(SCRAPER), undefined);
  assert.deepEqual(f.wakeCalls, []);
});

test('a dormant group wakes on claim and activates before pre-step continues', async (t) => {
  let finishWake;
  const waitForWake = new Promise((resolve) => { finishWake = resolve; });
  const f = fixture(t, { dormant: [scraper], waitForWake });
  f.claim(message('用 @爬虫 抓一下'));
  assert.equal(f.wakeCalls.length, 1);
  assert.equal(f.wakeCalls[0].target, scraper);
  assert.equal(f.wakeCalls[0].options.agent, f.agent);
  assert.deepEqual(f.active(), []);
  let atEntry;
  const downstream = { kind: 'enter', messages: [] };
  const result = f.step(async () => {
    atEntry = { active: f.active(), masked: f.masked(SCRAPER) };
    return downstream;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const enteredBeforeWake = atEntry !== undefined;
  finishWake();
  assert.equal(await result, downstream);
  assert.equal(enteredBeforeWake, false);
  assert.deepEqual(atEntry, { active: [SCRAPER], masked: false });
});

for (const [label, options, source] of [
  ['missing rpcId', {}, { kind: 'user' }],
  ['non-user source', {}, { kind: 'agent', rpcId: 'rpc-agent' }],
  ['non-owner principal', {}, { kind: 'user', rpcId: 'rpc-member', principal: { kind: 'member' } }],
  ['derived session', { origin: 'fork' }, { kind: 'user', rpcId: 'rpc-fork' }],
]) {
  test(`does not wake a connection for an untrusted claim (${label})`, async (t) => {
    const f = fixture(t, { ...options, dormant: [scraper] });
    f.claim(message('用 scrapling 抓一下页面', source));
    await f.step();
    assert.deepEqual(f.wakeCalls, []);
    assert.deepEqual(f.active(), []);
  });
}

for (const [label, text] of [
  ['markdown quotation', '> 用 scrapling 抓一下页面'],
  ['fenced code', '```text\n用 @爬虫 抓一下\n```'],
]) {
  test(`does not activate a mention inside a ${label}`, async (t) => {
    const f = fixture(t);
    f.claim(message(text));
    await f.step();
    assert.deepEqual(f.wakeCalls, []);
    assert.deepEqual(f.active(), []);
  });
}

test('generic MCP intent does not wake several workspace-bound connections', async (t) => {
  const f = fixture(t, { records: [scraper, docs], dormant: [scraper, docs] });
  f.claim(message('用 mcp 查一下'));
  await f.step();
  assert.deepEqual(f.wakeCalls, []);
  assert.deepEqual(f.active(), []);
});

test('generic MCP intent activates the sole workspace-bound session connection', async (t) => {
  const f = fixture(t);
  f.claim(message('用 mcp 查一下'));
  await f.step();
  assert.deepEqual(f.active(), [SCRAPER]);
});

test('disabled auto-activation does not subscribe or start wake', async (t) => {
  const f = fixture(t, { enabled: false, dormant: [scraper] });
  assert.deepEqual(f.listenerSnapshot(), f.baselineListeners);
  f.claim(message('用 scrapling 抓一下页面'));
  await f.step();
  assert.deepEqual(f.wakeCalls, []);
  assert.deepEqual(f.active(), []);
});

test('disposing the activator removes its listeners without removing Host injection listeners', async (t) => {
  const f = fixture(t);
  assert.ok(f.listenerSnapshot().length > f.baselineListeners.length);
  f.dispose();
  assert.deepEqual(f.listenerSnapshot(), f.baselineListeners);
  f.claim(message('用 scrapling 抓一下页面'));
  await f.step();
  assert.deepEqual(f.active(), []);
  assert.equal(f.masked(SCRAPER), true);
});
