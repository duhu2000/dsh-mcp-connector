import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mountWebRoutes } from '../lib/web.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createSlashControl } from '../lib/slash-catalog.js';

const read = 'mcp__a__read';
const write = 'mcp__a__write';
const nested = 'mcp__a__b__read';
const grant = 'session-tool-grant', revoke = 'session-tool-revoke';
const target = { sessionId: 'one', connectionKey: 'a', publicName: read };

function fixture(t) {
  const names = [read, write, nested, 'mcp__other__run', 'mcp__a__deny', 'mcp__private__run'];
  const records = ['a', 'other', 'a__b', 'disabled', 'private'].map(key => ({
    key, serverName: key, name: key, connectorId: key, enabled: key !== 'disabled',
    injectionMode: 'session', env: { SECRET: 'sensitive' }, command: 'sensitive', url: 'sensitive',
    tools: [{ name: 'cachedOnly' }],
  }));
  Object.assign(records.at(-1), { injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['two'] } });
  const flags = { failRestriction: false, failRead: false, failAfterRestriction: false };
  const agents = ['one', 'two'].map(id => ({ id, ctx: { tools: { restrict() {
    if (flags.failRestriction && id === 'one') throw new Error('sensitive');
    if (flags.failAfterRestriction && id === 'one') flags.failRead = true;
    return () => {};
  } } } }));
  let guard;
  const tools = {
    definitions() {
      if (flags.failRead) throw new Error('sensitive');
      return names.map(name => ({ name }));
    },
    restrict() {}, guard(fn) { guard = fn; return () => {}; },
  };
  const options = {
    getRecords: () => records,
    isRecordVisible: (r, agent) => r.key !== 'a__b' || agent.id === 'two',
    isToolAllowed: name => !name.endsWith('__deny'),
  };
  const session = createSessionToolInjectionController({ tools }, { ...options, now: () => 1000 });
  session.mountAgents({ agents: { list: () => agents } });
  const events = [];
  const slashControl = createSlashControl({ ...options, sessionInjection: session,
    getDescriptors: () => [{ id: 'a', category: 'Research' }],
    readNames: () => names, scopeFor: () => ({ global: true, projects: [], label: 'Global' }),
    publish: () => events.push('tools'),
  });
  const routes = new Map();
  const peer = { principal: { kind: 'owner' } };
  const connection = { browserPeer: peer, admit: () => ({ peer }) };
  const dispose = mountWebRoutes({ get: () => connection, webServer: {
    register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path); },
  } }, {}, { slashControl });
  t.after(() => { dispose(); session.dispose(); assert.equal(routes.size, 0); });
  async function request(route, body, headers = {}) {
    const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}))]);
    req.method = body === undefined ? 'GET' : 'POST';
    req.url = `/mcp-connector/${route}`;
    req.headers = { host: 'localhost:1234', origin: 'http://localhost:1234', 'content-type': 'application/json; charset=utf-8', ...headers };
    let status, data;
    await routes.get(req.url.split('?')[0])(req, {
      writeHead(code) { status = code; }, end(text) { data = text && JSON.parse(text); },
    });
    return { status, data };
  }
  return { request, connection, flags, agents, events, session,
    catalog: (id = 'one') => request(`slash-catalog?sessionId=${id}`),
    active: (i = 0) => session.status(agents[i]).active,
    blocked: () => Boolean(guard({ name: read, agent: agents[0] })),
  };
}

test('catalog uses only registered, allowed names and market categories; hidden longest prefix wins', async t => {
  const { catalog, request } = fixture(t);
  const { data, status } = await catalog();
  assert.equal(status, 200);
  assert.deepEqual(data.groups, [{ alias: '@Research', label: 'Research', servers: ['a'] }]);
  assert.deepEqual(data.servers.map(s => s.connectionKey), ['a', 'other']);
  assert.deepEqual(data.servers[0].tools.map(tool => tool.publicName), [read, write]);
  assert.ok(data.servers[0].tools.every(tool => tool.status === 'enableable'));
  assert.doesNotMatch(JSON.stringify(data), /sensitive|cachedOnly|private|disabled|a__b/);
  assert.equal((await catalog('two')).data.servers.at(-1).tools[0].status, 'available');
  for (const route of [grant, revoke]) {
    for (const publicName of [nested, 'mcp__a__deny', 'mcp__a__cachedOnly']) {
      assert.equal((await request(route, { ...target, publicName })).status, 404);
    }
    for (const connectionKey of ['private', 'a__b', 'disabled']) {
      assert.deepEqual(await request(route, { ...target, connectionKey }), await request(route, { ...target, connectionKey: 'unknown' }));
    }
  }
});

test('exact ownership before alreadyActive and revoke; no cross-tool or cross-session effects', async t => {
  const { request, active, events, catalog } = fixture(t);
  assert.equal((await request(grant, target)).status, 200);
  assert.equal(active()[0].expiresAt, 1000 + 30 * 60_000);
  assert.equal((await request(grant, { ...target, ttlMinutes: 1 })).data.alreadyActive, true);
  assert.equal(active()[0].expiresAt, 1000 + 30 * 60_000);
  for (const route of [grant, revoke]) {
    assert.equal((await request(route, { ...target, connectionKey: 'other' })).status, 404);
    assert.equal(active()[0].publicName, read);
  }
  await request(grant, { ...target, publicName: write, ttlMinutes: 1 });
  assert.equal(active()[1].expiresAt, 61_000);
  await request(grant, { ...target, sessionId: 'two' });
  assert.equal((await catalog()).data.servers[0].activeToolCount, 2);
  assert.equal((await request(revoke, target)).data.changed, true);
  assert.deepEqual(active().map(a => a.publicName), [write]);
  assert.deepEqual(active(1).map(a => a.publicName), [read]);
  assert.equal((await request(revoke, target)).data.changed, false);
  assert.equal(events.length, 4);
});

test('owner, origin, live session identity, JSON and TTL validation fail closed', async t => {
  const { request, connection, catalog, agents, active } = fixture(t);
  assert.equal((await request('slash-catalog')).status, 400);
  assert.equal((await catalog('unknown')).status, 409);
  assert.equal((await catalog('unknown')).data.servers, undefined);
  agents[0].session = { id: 'different' };
  assert.equal((await request(grant, target)).status, 409);
  delete agents[0].session;
  for (const route of [grant, revoke]) {
    assert.equal((await request(route, target, { origin: 'http://other.test' })).status, 403);
    assert.equal((await request(route, target, { 'content-type': 'text/plain' })).status, 415);
    for (const invalid of ['{sensitive', null, [], { ...target, publicName: [read] }, { ...target, ttlMinutes: 31 }]) {
      const result = await request(route, invalid);
      assert.equal(result.status, 400);
      assert.doesNotMatch(JSON.stringify(result), /sensitive/);
    }
  }
  delete connection.browserPeer;
  assert.equal((await catalog()).status, 403);
  assert.equal((await request(grant, target)).status, 403);
  assert.deepEqual(active(), []);
});

test('409 partial distinguishes committed guard changes from pending schema visibility', async t => {
  const { request, catalog, flags, blocked, session } = fixture(t);
  for (const route of [grant, revoke]) {
    flags.failRestriction = true;
    const { status, data } = await request(route, target);
    assert.equal(status, 409);
    assert.equal(data.partial, true);
    assert.equal(data.changed, true);
    assert.equal(data.nextRequestEffective, false);
    assert.equal(blocked(), route === revoke);
    assert.equal((await catalog()).data.servers[0].tools[0].status, 'unavailable');
    flags.failRestriction = false;
    session.refresh();
    assert.equal((await catalog()).data.servers[0].tools[0].status, route === grant ? 'session_ttl' : 'enableable');
  }
});

test('failure reading status after commit never claims rollback or leaks exceptions', async t => {
  const { flags, request, catalog, active } = fixture(t);
  flags.failAfterRestriction = true;
  for (const route of [grant, revoke]) {
    const { status, data } = await request(route, target);
    assert.equal(status, 409);
    assert.equal(data.partial, true);
    assert.equal(data.statusUnavailable, true);
    assert.equal(data.nextRequestEffective, false);
    assert.doesNotMatch(JSON.stringify([data, await catalog()]), /sensitive/);
    flags.failRead = false;
    assert.deepEqual(active().map(a => a.publicName), route === grant ? [read] : []);
  }
});
