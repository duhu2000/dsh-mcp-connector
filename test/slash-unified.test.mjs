import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator } from '../lib/i18n/index.js';
import { EN_DICTIONARY } from '../lib/i18n/locales/en.js';
import { createSlashControl, buildSlashCatalogPayload } from '../lib/slash-catalog.js';
import { registerSlashMcp, tokenizeSelectors, resolveSelectors } from '../lib/slash-mcp.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import * as lifecycle from '../lib/lazy-spawn.js';

const record = (serverName, extra) => ({ key: serverName, serverName, name: serverName, injectionMode: 'session', enabled: true, ...extra });
const tool = name => `mcp__${name}__read`;
const agent = { id: 's', ctx: { tools: { restrict: () => () => {} } } };
const input = { sessionId: 's', connectionKey: 'tmdb', publicName: tool('tmdb') };
const empty = '本工作区暂无可操作成员，请检查连接作用域、启用状态或授权';
function fixture(t, records, opts = {}) {
  const names = opts.names ?? records.map(r => tool(r.serverName));
  let command, guard, broken = false;
  const ctx = {
    tools: {
      definitions: () => { if (broken) throw Error('offline'); return names.map(name => ({ name })); },
      guard: callback => { guard = callback; return () => {}; }, restrict: () => () => {},
    },
    inject: (_, cb) => cb({ commands: { register(def) { command = def; return () => {}; } } }),
  };
  const common = { getRecords: () => records, isRecordVisible: r => !r.hidden,
    getDescriptors: () => opts.descriptors ?? [], t: opts.translator };
  const sessionInjection = createSessionToolInjectionController(ctx, common);
  sessionInjection.mountAgents({ agents: { list: () => [agent] } });
  const control = createSlashControl({ ...common, sessionInjection, resolveSessionAgent: () => agent,
    workspaceIdForAgent: () => 'live', sessionRecordReady: common.isRecordVisible,
    readObservedNames: () => names, ...opts.control });
  const dispose = registerSlashMcp(ctx, { ...common, sessionInjection, ...opts.hooks });
  t.after(() => { dispose(); sessionInjection.dispose(); });
  return { session: sessionInjection, run: rawInput => command.handler({ agent, rawInput }), control,
    catalog: () => control.slashCatalog('s'), guard, breakRegistry: () => { broken = true; } };
}

test('all four actions distinguish empty public groups from unknown selectors without disclosing hidden names', async t => {
  const f = fixture(t, [record('dramaclaw', { hidden: true }), record('private-market', { hidden: true, connectorId: 'm' })],
    { descriptors: [{ id: 'm', category: '影视' }] });
  for (const verb of ['', 'add ', 'drop ', 'stop ']) {
    const result = await f.run(verb + '@影视');
    assert.equal(result.kind, 'error');
    assert.equal(result.text, `未激活/失败：@影视（${empty}）`);
    assert.match((await f.run(verb + '@不存在')).text, /未找到连接/);
  }
  const catalog = await f.catalog();
  assert.doesNotMatch(JSON.stringify(catalog), /dramaclaw|private-market/);
  assert.equal(catalog.groups[0].emptyReason, empty);
  assert.equal(catalog.groups[0].operableCount, 0);
  assert.equal(catalog.groups[0].canActivate, false);
});

test('stable domain groups round trip across locales, merge market and eligible legacy members, and hide inaccessible ones', async t => {
  const ids = ['film', 'research', 'coding', 'crawler', 'media', 'knowledge', 'social'];
  const zh = ['@影视', '@科研', '@编程', '@爬虫', '@媒体', '@知识', '@社媒'];
  const english = ['@film', '@research', '@dev', '@crawl', '@media', '@knowledge', '@social'];
  const records = ['tmdb', 'pubmed', 'repomix', 'scrapling', 'yt-dlp', 'qmd', 'trendradar', 'bilibili-mcp', 'youtube-intelligence', 'everything-down', 'film-studio', 'crawl4ai', 'rsshub'].map(n => record(n));
  records.push(record('market', { connectorId: 'm' }), record('dramaclaw', { hidden: true }), record('private', { connectorId: 'm', hidden: true }));
  for (const locale of ['zh-CN', 'en']) {
    const f = fixture(t, records, { translator: createTranslator(locale, { en: EN_DICTIONARY }), descriptors: [{ id: 'm', category: '影视' }] });
    const catalog = await f.catalog();
    assert.deepEqual(catalog.groups.map(g => g.id), ids);
    assert.deepEqual(catalog.groups[0].servers, ['tmdb', 'film-studio', 'market']);
    assert.equal(catalog.groups[0].operableCount, 3);
    assert.equal(catalog.groups[0].emptyReason, null);
    assert.doesNotMatch(JSON.stringify(catalog) + (await f.run('')).text, /dramaclaw|private/);
    for (const [i, group] of catalog.groups.entries()) {
      for (const alias of [group.selector, zh[i], english[i], '@' + ids[i], 'group:' + ids[i]]) {
        assert.equal((await f.run('add ' + alias)).kind, 'success', alias);
        assert.deepEqual(f.session.status(agent).active.map(a => a.connectionKey).sort(), [...group.servers].sort());
        assert.equal((await f.catalog()).groups[i].canDrop, true);
        assert.equal((await f.run('drop ' + alias)).kind, 'success');
      }
    }
  }
});

test('catalog explicit selectors and capabilities for reserved names, quoted categories, TTL and process state', () => {
  const records = ['drop', 'stop', 'add', 'with space'].map(n => record(n, { connectorId: 'm' }));
  const catalog = buildSlashCatalogPayload({ records, descriptors: [{ id: 'm', category: 'Space, Group' }],
    observedNames: records.map(r => tool(r.serverName)), activeByPublicName: new Map([[tool('drop'), { connectionKey: 'drop', expiresAt: 1 }]]),
    lifecycleStatusForKey: () => ({ processMode: 'on-demand', state: 'mounted', activeSessions: 0, inFlightCalls: 0 }) });
  const group = catalog.groups.at(-1);
  assert.equal(group.selector, '"@Space, Group"');
  assert.equal(group.canActivate && group.canDrop && group.canStop, true);
  assert.equal(resolveSelectors(tokenizeSelectors(group.selector), { records, groups: [group] }).length, 4);
  for (const server of catalog.servers) {
    assert.equal(tokenizeSelectors(server.selector)[0].value, 'server:' + server.serverName);
    assert.equal(server.canToggleMode, true);
    assert.equal(server.canRevoke, server.serverName === 'drop');
    assert.equal(server.canGrant, server.tools[0].canGrant);
    assert.equal(server.canRevoke, server.tools[0].canRevoke);
  }
});

test('duplicate server names including hidden records never resolve, grant, wake, stop or pass dispatch', async t => {
  let calls = 0;
  const records = [record('tmdb'), record('tmdb', { key: 'hidden', hidden: true })];
  const f = fixture(t, records, { hooks: { ensureWoken: () => calls++, stopConnection: () => calls++ } });
  assert.equal(resolveSelectors(['server:tmdb'], { records })[0].record, null);
  for (const action of ['add server:tmdb', 'drop server:tmdb', 'stop server:tmdb', '@影视']) assert.equal((await f.run(action)).kind, 'error');
  assert.equal(calls, 0);
  assert.equal((await f.control.grantSessionTool(input)).ok, false);
  assert.throws(() => f.session.activate(agent, { connectionKey: 'tmdb', publicNames: [tool('tmdb')], confirmed: true, expectedRevision: 0 }));
  assert.ok(f.guard({ name: tool('tmdb'), agent }));
  assert.equal((await f.catalog()).servers[0].canToggleMode, false);
});

test('no stale project fallback if live directory is unavailable', async t => {
  const f = fixture(t, [record('private')], { control: { workspaceIdForAgent: () => undefined,
    resolveSessionWorkspaceId: () => 'obsolete', scopeBindingForKey: connectionKey => ({ connectionKey, global: false, projects: ['obsolete'] }) } });
  const catalog = await f.catalog();
  assert.equal(catalog.workspaceId, null);
  assert.doesNotMatch(JSON.stringify(catalog), /private|obsolete/);
});

test('committed mask failures and status read failures are never reported as successful', async t => {
  const f = fixture(t, [record('tmdb')]);
  const original = agent.ctx.tools.restrict;
  t.after(() => { agent.ctx.tools.restrict = original; });
  const granted = await f.control.grantSessionTool(input);
  assert.equal(granted.committed, true);
  agent.ctx.tools.restrict = () => { throw Error('mask failed'); };
  const revoked = await f.control.revokeSessionTool(input);
  assert.equal(revoked.ok, false);
  assert.equal(revoked.status, 409);
  assert.equal(revoked.committed && revoked.partial && revoked.maskPending, true);
  assert.equal(f.session.maskPending(agent, input.publicName), true);
  assert.equal(f.session.status(agent).activeCount, 0);
  agent.ctx.tools.restrict = original;
  f.session.refresh();
  const realActivate = f.session.activate;
  f.session.activate = (a, req, scope, committed) => realActivate(a, req, scope, rev => { committed(rev); f.breakRegistry(); });
  const partial = await f.control.grantSessionTool(input);
  assert.equal(partial.ok, false);
  assert.equal(partial.committed && partial.partial && partial.statusUnavailable, true);
  assert.equal(partial.maskPending, null);
  assert.equal(partial.mutationRevision, 3);
});

test('commit callback distinguishes exceptions before and after commit', async t => {
  const f = fixture(t, [record('tmdb')]);
  f.session.activate = () => { throw Error('before'); };
  assert.equal((await f.control.grantSessionTool(input)).committed, false);
  f.session.activate = (a, req, scope, committed) => { committed(42); throw Error('after'); };
  const res = await f.control.grantSessionTool(input);
  assert.equal(res.status, 409);
  assert.equal(res.committed && res.partial && res.statusUnavailable, true);
  assert.equal(res.mutationRevision, 42);
});

test('both wake paths pass exact public names; loader-applied waits without second wake', async t => {
  const names = [], calls = [];
  let state = 'loader-applied';
  const life = () => ({ processMode: 'on-demand', state, dormant: state === 'deferred' });
  const cachedToolsForRecord = () => ({ entry: { tools: [{ name: 'read' }] } });
  const wake = (_, opts) => { calls.push(opts.publicNames); names.push(input.publicName); return { ok: true }; };
  const f = fixture(t, [record('tmdb')], { names, hooks: { ensureWoken: wake, getLifecycleStatus: life, cachedToolsForRecord },
    control: { getLazySpawn: () => ({ getStatusView: life, wake }), cachedToolsForRecord } });
  assert.match((await f.run('add tmdb')).text, /启动中|注册/);
  assert.equal((await f.control.grantSessionTool(input)).ok, false);
  assert.equal(calls.length, 0);
  state = 'deferred';
  assert.equal((await f.run('add @影视')).kind, 'success');
  await f.run('drop'); names.length = 0;
  assert.equal((await f.control.grantSessionTool(input)).ok, true);
  assert.deepEqual(calls, [[input.publicName], [input.publicName]]);
});

test('unknown in-flight count prevents idle and manual stop; unverified unload never claims dormancy', async t => {
  const r = record('tmdb'); let disables = 0;
  const lazy = lifecycle.createLazySpawnController({ getLatestRecord: () => r,
    checkConsumers: () => ({ activeSessions: 0, inFlight: null, inFlightUnknown: true }), disableEntry: () => { disables++; } });
  t.after(lazy.dispose);
  lazy.noteProvisionOutcome(r, { status: 'mounted' });
  assert.equal(lazy.getStatusView(r).inFlightCalls, null);
  assert.equal(lazy.getStatusView(r).inFlightUnknown, true);
  assert.equal(lazy.notifyConsumersChanged(r.key).scheduled, false);
  assert.equal((await lazy.stop(r)).reason, 'in-flight-unknown');
  assert.equal(disables, 0);
  const result = await lazy.stop(r, { checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }) });
  assert.equal(result.state, 'unverified');
  assert.equal(lazy.getStatusView(r).dormant, false);
  const f = fixture(t, [r], { hooks: { getLifecycleStatus: lazy.getStatusView }, control: { getLazySpawn: () => lazy } });
  assert.match((await f.run('')).text, /已卸载·进程状态未知/);
  assert.equal((await f.catalog()).servers[0].lifecycleState, 'unverified');
});

test('around-dispatch accounts concurrent calls, failure and cleanup, refusing stop until quiescent', async t => {
  const r = record('tmdb'); let dispatch, detached = false, releases = [];
  const lazy = lifecycle.createLazySpawnController({ getLatestRecord: () => r, getAllRecords: () => [r],
    checkConsumers: key => lazy.trackedConsumers(key, 0), disableEntry: () => {} });
  t.after(lazy.dispose);
  lazy.noteProvisionOutcome(r, { status: 'mounted' });
  assert.equal(lazy.mountCallTracking({}), false);
  assert.deepEqual(lazy.trackedConsumers(r.key, 0), { activeSessions: 0, inFlight: null, inFlightUnknown: true });
  assert.equal(lazy.mountCallTracking({ waterfall() {}, on(event, fn) {
    assert.equal(event, 'tools/execute'); dispatch = fn; return () => { detached = true; };
  } }), true);
  const call = () => dispatch({ name: input.publicName }, () => new Promise(resolve => releases.push(resolve)));
  const running = [call(), call()];
  assert.equal(lazy.getStatusView(r).inFlightCalls, 2);
  assert.equal((await lazy.stop(r)).reason, 'in-flight-calls');
  releases[0]('ok'); assert.equal(await running[0], 'ok');
  assert.equal(lazy.getStatusView(r).inFlightCalls, 1);
  await assert.rejects(dispatch({ name: input.publicName }, () => { throw Error('failed'); }), /failed/);
  assert.equal(lazy.getStatusView(r).inFlightCalls, 1);
  releases[1](); await running[1];
  assert.equal(lazy.getStatusView(r).inFlightCalls, 0);
  assert.equal(lazy.notifyConsumersChanged(r.key).scheduled, true);
  lazy.dispose(); assert.equal(detached, true);
});

test('name-only compatibility is opt-in and refuses missing, preexisting, duplicate and stale registrations', async t => {
  const r = record('tmdb'); const names = [input.publicName]; let tools = [];
  function controller(opts) {
    const lazy = lifecycle.createLazySpawnController({ getLatestRecord: () => r, getAllRecords: () => [r],
      getScopeBinding: () => ({ global: true, projects: [] }), isRecordVisible: () => true, isToolAllowed: () => true,
      readRegisteredTools: () => ({ supported: true, tools }),
      provisionRecord: async () => { tools = [{ name: 'read' }]; return { status: 'mounted' }; }, ...opts });
    t.after(lazy.dispose); lazy.markDeferred(r); return lazy;
  }
  const strict = controller({});
  await strict.wake(r, { agent, publicNames: names });
  assert.equal(strict.checkActivationBlock(r, names).reason, 'owner-unverified');
  const collision = controller({ allowNameOnlyRegistration: true });
  assert.equal((await collision.wake(r, { agent, publicNames: names })).ok, false);
  tools = [];
  const compat = controller({ allowNameOnlyRegistration: true });
  const result = await compat.wake(r, { agent, publicNames: names, requireTargetVerification: true });
  assert.equal(result.ok, true);
  assert.equal(result.verification.authorizedForActivation, false);
  assert.equal(result.verification.bindingConfidence, 'name-only-unverified');
  assert.equal(compat.checkActivationBlock(r, names), null);
  assert.equal(compat.checkActivationBlock(r, []).reason, 'owner-unverified');
  tools.push({ name: 'read' });
  assert.equal(compat.checkActivationBlock(r, names).reason, 'ambiguous-registration');
  tools = [];
  assert.equal(compat.checkActivationBlock(r, names).reason, 'target-not-registered');
  tools = [{ name: 'read' }];
  const whole = controller({ allowNameOnlyRegistration: true });
  await whole.wake(r, { agent });
  assert.equal(whole.checkActivationBlock(r, names).reason, 'pre-existing-same-name');
});

test('a hidden allowlist membership is not disclosed by either mutation route', async t => {
  const f = fixture(t, [record('tmdb', { name: 'secret-title', injectionMode: 'session-allowlist' })],
    { control: { isSessionAllowed: () => false } });
  for (const mutate of [f.control.grantSessionTool, f.control.revokeSessionTool]) {
    const response = await mutate(input);
    assert.equal(response.status, 404);
    assert.doesNotMatch(JSON.stringify(response), /secret-title/);
  }
});

test('trimmed duplicate serverName blocks session injection even when the raw prefix is invalid', t => {
  const f = fixture(t, [record('tmdb'), record(' tmdb ', { key: 'other', hidden: true })]);
  assert.throws(() => f.session.activate(agent, { ...input, publicNames: [input.publicName], confirmed: true, expectedRevision: 0 }));
});

test('multi-project scope returns only the current project name and id', async t => {
  const f = fixture(t, [record('tmdb')], { control: {
    scopeBindingForKey: connectionKey => ({ connectionKey, global: false, projects: ['live', 'private-workspace'] }),
    workspaceNames: () => new Map([['private-workspace', 'Private title'], ['live', 'Current']]),
  } });
  const catalog = await f.catalog();
  assert.equal(catalog.servers[0].scope.label, '项目：Current');
  assert.doesNotMatch(JSON.stringify(catalog), /private-workspace|Private title/);
});

test('masked grant failure cannot claim success via the slash command', async t => {
  const original = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = () => () => { throw Error('failed removal'); };
  t.after(() => { agent.ctx.tools.restrict = original; });
  const f = fixture(t, [record('tmdb')]);
  const res = await f.run('add @影视');
  assert.equal(res.kind, 'error');
  assert.match(res.text, /遮罩/);
  assert.equal(f.session.status(agent).activeCount, 1);
  assert.equal(f.session.maskPending(agent, input.publicName), true);
});

test('canToggleMode covers both directions of the always/session switch, never the allowlist', () => {
  const records = ['always', 'session', 'session-allowlist'].map(injectionMode => record(injectionMode, { injectionMode }));
  const payload = buildSlashCatalogPayload({ records, observedNames: records.map(r => tool(r.serverName)) });
  assert.deepEqual(payload.servers.map(s => s.canToggleMode), [true, true, false]);
});

test('commit acknowledgment cannot hide an unavailable status reader, including revoke', async t => {
  for (const operation of ['activate', 'deactivate']) {
    const f = fixture(t, [record('tmdb')]);
    f.session[operation] = (a, req, scope, onCommitted) => {
      onCommitted(7);
      f.session.status = () => { throw Error('unavailable'); };
      return { changed: true };
    };
    const result = await (operation === 'activate' ? f.control.grantSessionTool(input) : f.control.revokeSessionTool(input));
    assert.equal(result.ok, false);
    assert.equal(result.committed && result.partial && result.statusUnavailable, true);
    assert.equal(result.mutationRevision, 7);
    assert.equal(result.nextRequestEffective, false);
  }
});

test('activation lost during mask refresh cannot claim a successful grant', async t => {
  const names = [input.publicName];
  const f = fixture(t, [record('tmdb')], { names });
  const result = f.session.activate(agent, { ...input, publicNames: names, confirmed: true, expectedRevision: 0 },
    undefined, () => { names.length = 0; });
  assert.equal(result.committed, true);
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.nextInferenceBoundary, false);
});

test('denied cached targets are not silently retried as a targetless cold launch', async t => {
  let wakes = 0;
  const f = fixture(t, [record('tmdb')], { names: [], hooks: {
    getLifecycleStatus: () => ({ state: 'deferred', dormant: true, processMode: 'on-demand' }),
    cachedToolsForRecord: () => ({ entry: { tools: [{ name: 'read' }] } }),
    isToolAllowed: () => false, ensureWoken: () => { wakes++; },
  } });
  assert.equal((await f.run('add server:tmdb')).kind, 'error');
  assert.equal(wakes, 0);
});

test('unverified state does not authorize a second launch while registrations remain', async t => {
  const r = record('tmdb'); let provisions = 0;
  const lazy = lifecycle.createLazySpawnController({ getLatestRecord: () => r, getAllRecords: () => [r],
    getScopeBinding: () => ({ global: true, projects: [] }), isRecordVisible: () => true, isToolAllowed: () => true,
    allowNameOnlyRegistration: true, readRegisteredTools: () => ({ supported: true, tools: [{ name: 'old' }] }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }), disableEntry: () => {},
    provisionRecord: () => { provisions++; return { status: 'mounted' }; } });
  t.after(lazy.dispose);
  lazy.noteProvisionOutcome(r, { status: 'mounted' });
  await lazy.stop(r);
  const result = await lazy.wake(r, { agent, explicit: true, publicNames: [input.publicName] });
  assert.equal(result.ok, false);
  assert.equal(provisions, 0);
  assert.equal(lazy.getStatusView(r).state, 'unverified');
});

test('only explicit grant can retry an unverified unload after the Host registry clears', async t => {
  const r = record('tmdb'), names = [];
  const lazy = lifecycle.createLazySpawnController({ getLatestRecord: () => r, getAllRecords: () => [r],
    getScopeBinding: () => ({ global: true, projects: [] }), isRecordVisible: () => true, isToolAllowed: () => true,
    allowNameOnlyRegistration: true, readRegisteredTools: () => ({ supported: true, tools: names.map(publicName => ({ publicName })) }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }), disableEntry: () => {},
    provisionRecord: () => { names.push(input.publicName); return { status: 'mounted' }; } });
  t.after(lazy.dispose);
  lazy.noteProvisionOutcome(r, { status: 'mounted' });
  await lazy.stop(r);
  assert.equal((await lazy.wake(r, { agent })).ok, false);
  assert.equal(lazy.shouldSkipBackgroundDiscovery(r), true);
  const cachedToolsForRecord = () => ({ entry: { tools: [{ name: 'read' }] } });
  const f = fixture(t, [r], { names, hooks: { getLifecycleStatus: lazy.getStatusView, cachedToolsForRecord, ensureWoken: lazy.wake },
    control: { getLazySpawn: () => lazy, cachedToolsForRecord } });
  const catalog = await f.catalog();
  assert.equal(catalog.servers[0].dormant, false);
  assert.equal(catalog.groups[0].canActivate, true);
  assert.equal((await f.control.grantSessionTool(input)).ok, true);
  assert.equal(lazy.getStatusView(r).state, 'mounted');
  await f.run('drop'); names.length = 0;
  await lazy.stop(r);
  assert.equal((await f.run('add @影视')).kind, 'success');
  assert.equal(lazy.getStatusView(r).state, 'mounted');
});

test('noteProvisionOutcome preserves name-only collision baseline for reconnect/mode-switch while staying fail-closed without it', async t => {
  const r = record('tmdb');
  const names = [input.publicName];
  let tools = [];
  let supported = true;
  const lazy = lifecycle.createLazySpawnController({
    getLatestRecord: () => r,
    getAllRecords: () => [r],
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    allowNameOnlyRegistration: true,
    readRegisteredTools: () => ({ supported, tools }),
    checkConsumers: () => ({ activeSessions: 0, inFlight: 0 }),
    disableEntry: () => {},
  });
  t.after(lazy.dispose);

  // 1) Deferred -> noteProvisionOutcome without snapshot remains fail-closed.
  lazy.markDeferred(r, 'on-demand');
  tools = [{ name: 'read' }];
  lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect' });
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'owner-unverified');

  // 2) Clean pre-provision snapshot allows name-only activation after reconnect.
  tools = [];
  const cleanPre = lazy.capturePreExistingNames(r);
  assert.deepEqual([...cleanPre], []);
  tools = [{ name: 'read' }];
  const genBefore = lazy.statusOf(r.key).generation;
  const tx1 = lazy.beginTransition(r.key);
  assert.equal(tx1.ok, true);
  // Stale epoch must be rejected without mutating generation/state.
  assert.deepEqual(
    lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', expectedEpoch: tx1.epoch - 1, freshMount: true, preExistingNames: new Set() }),
    { ok: false, reason: 'superseded-by-transition' },
  );
  assert.equal(lazy.statusOf(r.key).generation, genBefore);
  const committed = lazy.noteProvisionOutcome(r, {
    status: 'mounted',
    reason: 'reconnect',
    expectedEpoch: tx1.epoch,
    freshMount: true,
    preExistingNames: cleanPre,
  });
  // Mutating the caller's Set after commit must not poison the stored baseline.
  cleanPre.add(input.publicName);
  assert.equal(committed.state, 'mounted');
  assert.ok(lazy.statusOf(r.key).generation > genBefore, 'fresh snapshot must bump generation');
  assert.equal(lazy.endTransition(r.key, tx1.token), true);
  assert.equal(lazy.checkActivationBlock(r, names), null);
  const replacing = lazy.beginTransition(r.key);
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'transition-in-progress');
  assert.equal(lazy.endTransition(r.key, replacing.token), true);

  // 3) Pre-existing same-name tool in snapshot still blocks activation.
  const collidingPre = lazy.capturePreExistingNames(r);
  assert.deepEqual([...collidingPre], names);
  const genBeforeCollide = lazy.statusOf(r.key).generation;
  lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', freshMount: true, preExistingNames: collidingPre });
  assert.ok(lazy.statusOf(r.key).generation > genBeforeCollide, 'fresh mount must unconditionally bump generation');
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'pre-existing-same-name');

  // 4) Stale baseline pollution regression: clean baseline -> capture fails (null) on remount
  //    -> Host reads recover later => MUST bump generation and clear baseline (owner-unverified).
  tools = [];
  const cleanAgain = lazy.capturePreExistingNames(r);
  tools = [{ name: 'read' }];
  lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', freshMount: true, preExistingNames: cleanAgain });
  assert.equal(lazy.checkActivationBlock(r, names), null);
  supported = false;
  const failedPre = lazy.capturePreExistingNames(r);
  assert.equal(failedPre, null);
  const genBeforeFailed = lazy.statusOf(r.key).generation;
  lazy.noteProvisionOutcome(r, { status: 'mounted', reason: 'reconnect', freshMount: true, preExistingNames: failedPre });
  assert.ok(lazy.statusOf(r.key).generation > genBeforeFailed, 'failed capture on remount must still bump generation');
  supported = true;
  assert.equal(lazy.checkActivationBlock(r, names).reason, 'owner-unverified');
});

test('only same-generation status updates can inherit a clean mount baseline', t => {
  const r = record('tmdb');
  const lazy = lifecycle.createLazySpawnController({ getLatestRecord: () => r });
  t.after(lazy.dispose);
  lazy.noteProvisionOutcome(r, { status: 'mounted', generation: 42 });
  const mounted = lazy.noteProvisionOutcome(r, { status: 'mounted', freshMount: true, generation: 42, preExistingNames: new Set() });
  assert.ok(mounted.generation > 42);
  const ready = lazy.noteProvisionOutcome(r, { status: 'ready' });
  assert.equal(ready.generation, mounted.generation);
  assert.deepEqual(ready.preExistingNames, new Set());
  lazy.noteProvisionOutcome(r, { status: 'failed', reason: 'reconnect-failed', freshMount: true });
  assert.equal(lazy.noteProvisionOutcome(r, { status: 'mounted' }).preExistingNames, undefined);
});

test('a malformed Host registration snapshot cannot certify an empty baseline', t => {
  const lazy = lifecycle.createLazySpawnController({ readRegisteredTools: () => ({ supported: true }) });
  t.after(lazy.dispose);
  assert.equal(lazy.capturePreExistingNames(record('tmdb')), null);
});
