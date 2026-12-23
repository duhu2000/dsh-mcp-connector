import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { protectSessionStorage } from '../lib/session-storage.js';

const row = { key: 'reports', serverName: 'reports', injectionMode: 'always', enabled: true, updatedAt: 1 };
const restricted = { ...row, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: [] } };

function memoryTable() {
  const rows = new Map();
  return {
    entries: () => rows.entries(),
    get: key => rows.get(key),
    async put(key, value) { rows.set(key, value); },
    async delete(key) { return rows.delete(key); },
  };
}

function sharedDomain() {
  return { tables: new Map(['connections', 'connection_scopes', 'tool_catalog', 'governance'].map(name => [name, memoryTable()])) };
}

// Intentionally keep timestamps identical. An observer may never see the intermediate state.
const granted = { ...restricted, sessionAllowlist: { sessionIds: ['A'] } };
for (const [scenario, initial, intermediate, final] of [
  ['switch from always to session', row, restricted, { ...row, injectionMode: 'session' }],
  ['return to identical always', row, restricted, row],
  ['delete then recreate the same key', row, null, row],
  ['revoke then restore the same allowlist', granted, restricted, granted],
  ['replace an endpoint under the same list', granted, { ...granted, url: 'https://new.example.test' }, undefined],
]) {
  test('missed policy changes: ' + scenario, async () => {
    const domain = sharedDomain();
    const open = () => protectSessionStorage(domain, message => message);
    const active = open();
    const table = active.tables.get('connections');
    await table.put(row.key, initial);
    const idle = open(); // Deliberately no observer.
    if (intermediate) await table.put(row.key, intermediate);
    else await table.delete(row.key);
    if (final) await table.put(row.key, final);
    assert.deepEqual(idle.blocked().map(item => item.key), [row.key]);
    await assert.rejects(idle.tables.get('connections').put(row.key, row), /重新加载/);
    await assert.rejects(idle.tables.get('tool_catalog').delete(row.key), /重新加载/);
    assert.deepEqual(active.blocked(), []);
    assert.deepEqual(open().blocked(), []);
  });
}

test('legacy rows remain readable and a removal blocks both old dispatch and cached domain writes', async () => {
  const domain = sharedDomain();
  const { injectionMode, ...legacy } = row;
  await domain.tables.get('connections').put(row.key, legacy);
  const idle = protectSessionStorage(domain, message => message);
  assert.deepEqual(idle.blocked(), []);
  const active = protectSessionStorage(domain, message => message);
  await active.tables.get('connections').delete(row.key);
  assert.equal(idle.blocked()[0]?.serverName, row.serverName);
  await assert.rejects(idle.tables.get('tool_catalog').delete(row.key), /重新加载/);
});

function workspaceScope(project, history = []) {
  return {
    key: 'active', version: 1, revision: 1, updatedAt: 1, history,
    bindings: [{ connectionKey: row.key, global: false, projects: [project] }],
  };
}

test('scope-only changes at the same revision block just the affected memory-only server', async () => {
  const domain = sharedDomain();
  const live = [{ ...row, serverName: 'runtime-reports' }, { ...row, key: 'other', serverName: 'other' }];
  const open = () => protectSessionStorage(domain, message => message, undefined, () => live);
  const active = open();
  const scopes = active.tables.get('connection_scopes');
  await scopes.put('active', workspaceScope('A'));
  const stale = open();
  await scopes.put('active', workspaceScope('B'));
  assert.deepEqual(stale.blocked().map(record => record.serverName), ['runtime-reports']);
  await assert.rejects(stale.tables.get('tool_catalog').delete('other'), /重新加载/);
  const next = open();
  await scopes.delete('active');
  assert.deepEqual(next.blocked().map(record => record.serverName), ['runtime-reports']);
  assert.deepEqual(active.blocked(), []);
  open().assertCurrent();
});

test('scope document history protects against stale writes without hiding unchanged bindings', async () => {
  const domain = sharedDomain();
  const open = () => protectSessionStorage(domain, message => message, undefined, () => [row]);
  const scopes = open().tables.get('connection_scopes');
  const history = project => [{ revision: 0, createdAt: 1, bindings: workspaceScope(project).bindings }];
  await scopes.put('active', workspaceScope('A', history('B')));
  const stale = open();
  await scopes.put('active', workspaceScope('A', history('C')));
  assert.deepEqual(stale.blocked(), []);
  await assert.rejects(stale.tables.get('connection_scopes').put('active', workspaceScope('C')), /重新加载/);
  open().assertCurrent();
});

test('an unreadable scope document cannot fall back to global access in a stale JSON reader', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-scope-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'mcp_connector.json');
  const domain = protectSessionStorage({ ...sharedDomain(), unit: { path } }, message => message, undefined, () => [row]);
  const write = tables => fs.writeFile(path, JSON.stringify({ unit: { name: 'mcp_connector', version: 1 }, tables }));
  await write({});
  domain.assertCurrent(); // Older files can lack the entire table.
  for (const value of [null, [], { active: null }, { active: { bindings: [] } }]) {
    await write({ connection_scopes: value });
    assert.equal(domain.blocked(true), null);
    assert.throws(() => domain.assertCurrent(), /重新加载/);
  }
});

function governance(effect, revision = 1) {
  return {
    key: 'active', version: 1, updatedAt: 1, revision, history: [],
    rules: [{ id: 'connection:reports', scope: 'connection', connectorId: 'reports', effect }],
  };
}

test('a governance-only change fences a stale writer even without any connections', async () => {
  const domain = sharedDomain();
  const open = () => protectSessionStorage(domain, message => message);
  const active = open();
  const idle = open();
  await active.tables.get('governance').put('active', governance('deny'));
  await assert.rejects(idle.tables.get('tool_catalog').delete('absent'), /重新加载/);
  await assert.rejects(idle.tables.get('governance').put('active', governance('allow')), /重新加载/);
  active.assertCurrent();
  open().assertCurrent();
});

test('different governance rules at the same revision fence stored and memory-only connections', async () => {
  const domain = sharedDomain();
  const memory = { ...row, key: 'temporary', serverName: 'temporary' };
  const open = () => protectSessionStorage(domain, message => message, undefined, () => [memory]);
  const active = open();
  await active.tables.get('connections').put(row.key, granted);
  await active.tables.get('governance').put('active', governance('allow'));
  const idle = open();
  await active.tables.get('governance').put('active', governance('deny'));
  assert.deepEqual(idle.blocked().map(record => record.key).sort(), [row.key, memory.key]);
  await assert.rejects(idle.tables.get('connections').put(row.key, granted), /重新加载/);
  assert.deepEqual(active.blocked(), []);
  assert.deepEqual(open().blocked(), []);
});

test('missed governance deny and rollback still require a reload without a watcher', async () => {
  const domain = sharedDomain();
  const open = () => protectSessionStorage(domain, message => message);
  const active = open();
  await active.tables.get('connections').put(row.key, granted);
  const policies = active.tables.get('governance');
  await policies.put('active', governance('allow'));
  const idle = open();
  await policies.put('active', governance('deny', 2));
  await policies.put('active', governance('allow', 3));
  assert.deepEqual(idle.blocked().map(record => record.key), [row.key]);
  await assert.rejects(idle.tables.get('tool_catalog').delete(row.key), /重新加载/);
  assert.deepEqual(active.blocked(), []);
  assert.deepEqual(open().blocked(), []);
});

test('lock cleanup cannot replace the storage failure even if logging also fails', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-lock-result-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'mcp_connector.json');
  const domain = sharedDomain();
  const original = new Error('table write failed');
  domain.tables.get('connections').put = async () => { throw original; };
  const instance = protectSessionStorage({ ...domain, unit: { path } }, message => message, {
    warn() { throw new Error('logger failed'); },
  });
  const unlink = fs.unlink;
  let attempted = false;
  t.mock.method(fs, 'unlink', async name => {
    await unlink(name);
    if (name === path + '.session-write.lock') {
      attempted = true;
      throw new Error('cleanup failed');
    }
  });
  await assert.rejects(instance.tables.get('connections').put(row.key, row), error => error === original);
  assert.equal(attempted, true);
});
