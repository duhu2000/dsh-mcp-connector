import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

async function lockFixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-writer-'));
  const path = join(root, 'mcp_connector.json');
  const lock = path + '.session-write.lock';
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const open = (domain = sharedDomain()) => protectSessionStorage({ ...domain, unit: { path } }, message => message);
  async function writer(backend = 'fixture') {
    const child = fork(new URL('../scripts/fixtures/session-storage-worker.mjs', import.meta.url), [root, backend],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    children.push(child);
    const next = message => new Promise((resolve, reject) => {
      function exited() { reject(new Error('storage worker exited before replying')); }
      child.once('exit', exited);
      child.once('message', value => {
        child.off('exit', exited);
        resolve(value);
      });
      if (message !== undefined) child.send(message);
    });
    assert.equal(await next(), 'ready');
    return { next, pid: child.pid, async stop() {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    } };
  }
  return { path, lock, open, writer };
}

for (const backend of ['fixture', 'dsh']) {
  test('session write lock: concurrent Hosts recover after a writer exits (' + backend + ')', {
    skip: backend === 'dsh' && !process.env.DSH_HOST_INTEGRATION_ANCHOR, timeout: 30000,
  }, async t => {
    const { writer, path, lock, open } = await lockFixture(t);
    const [first, ...peers] = await Promise.all(Array.from({ length: 4 }, () => writer(backend)));
    assert.equal(await first.next(1), 'holding');
    await first.stop();
    await fs.stat(lock);
    const idle = open();
    const results = await Promise.all(peers.map(async (peer, index) => {
      const result = await peer.next(index + 2);
      return result === 'holding' ? peer.next('continue') : result;
    }));
    assert.equal(results.filter(value => value === 'saved').length, 1, JSON.stringify(results));
    for (const result of results) if (result !== 'saved') assert.match(result, /重新加载/);
    const saved = JSON.parse(await fs.readFile(path, 'utf8')).tables.governance.active;
    assert.equal(saved.revision, results.indexOf('saved') + 2);
    assert.equal(saved.rules[0].effect, 'deny');
    await assert.rejects(idle.tables.get('tool_catalog').delete('absent'), /重新加载/);
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
  });
}

test('session write lock: live and unknown owners outlast the wait budget', { timeout: 20000 }, async t => {
  const active = await lockFixture(t);
  const owner = await active.writer();
  assert.equal(await owner.next(1), 'holding');
  const legacy = await lockFixture(t);
  await fs.writeFile(legacy.lock, '');
  const unknown = await lockFixture(t);
  await fs.mkdir(unknown.lock);
  await fs.writeFile(join(unknown.lock, 'unknown'), 'old');
  const foreign = await lockFixture(t);
  const other = 'v1-' + '0'.repeat(24) + '-2147483647-947d0259-581e-4630-afea-104ad80bd405';
  await fs.mkdir(foreign.lock);
  await fs.writeFile(join(foreign.lock, other), '');
  const cases = [active, legacy, unknown, foreign];
  await Promise.all(cases.map(async item => {
    await fs.utimes(item.lock, new Date(0), new Date(0));
    await assert.rejects(item.open().tables.get('tool_catalog').delete('absent'), /存储被占用/);
  }));
  assert.equal(await owner.next('continue'), 'saved');
  assert.equal(await fs.readFile(legacy.lock, 'utf8'), '');
  assert.equal(await fs.readFile(join(unknown.lock, 'unknown'), 'utf8'), 'old');
  assert.deepEqual(await fs.readdir(foreign.lock), [other]);
});

test('session write lock: a crash before ownership publication cannot block the next writer', async t => {
  const { lock, open } = await lockFixture(t);
  await fs.mkdir(lock);
  await open().tables.get('tool_catalog').delete('absent');
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

for (const phase of ['create marker', 'reap old marker']) {
  test('session write lock: a delayed ' + phase + ' cannot displace a new writer', { timeout: 15000 }, async t => {
    const { lock, open, writer } = await lockFixture(t);
    if (phase === 'reap old marker') {
      const dead = await writer();
      assert.equal(await dead.next(1), 'holding');
      await dead.stop();
    }
    const peer = await writer();
    // Suspend after creating the directory or proving the old owner dead.
    // The peer then removes that directory, acquires a new one and holds it.
    let pause, resume, observed;
    const paused = new Promise(resolve => { pause = resolve; });
    const gate = new Promise(resolve => { resume = resolve; });
    const retried = new Promise(resolve => { observed = resolve; });
    const operation = phase === 'create marker' ? 'open' : 'unlink';
    const original = fs[operation];
    let delayed = false;
    t.mock.method(fs, operation, async (name, ...args) => {
      if (dirname(name) === lock && !delayed) {
        delayed = true;
        pause();
        await gate;
      }
      return original(name, ...args);
    });
    const pending = open().tables.get('tool_catalog').delete('absent');
    await paused;
    try {
      assert.equal(await peer.next(2), 'holding');
      const marker = await fs.readdir(lock);
      assert.equal(marker.length, 1);
      const list = fs.readdir;
      t.mock.method(fs, 'readdir', async (path, options) => {
        const entries = await list(path, options);
        if (path === lock && options?.withFileTypes) observed();
        return entries;
      });
      resume();
      assert.equal(await Promise.race([retried, pending.then(() => 'wrote')]), undefined);
      assert.deepEqual(await fs.readdir(lock), marker);
      assert.equal(await peer.next('continue'), 'saved');
      await assert.rejects(pending, /重新加载/);
    } finally {
      resume();
    }
  });
}

test('session write lock: only a confirmed process exit permits cleanup', { timeout: 10000 }, async t => {
  const { writer, lock, open } = await lockFixture(t);
  const dead = await writer();
  assert.equal(await dead.next(1), 'holding');
  await dead.stop();
  const [owner] = await fs.readdir(lock);
  const remove = fs.unlink;
  let probes = 0;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, dead.pid);
    assert.equal(signal, 0);
    probes++;
    if (probes === 1) return true; // A reused PID must still be protected.
    throw Object.assign(new Error('process check'), { code: probes === 2 ? 'EPERM' : 'ESRCH' });
  });
  let probesAtRemoval;
  t.mock.method(fs, 'unlink', async name => {
    if (name === join(lock, owner)) probesAtRemoval = probes;
    await remove(name);
  });
  await open().tables.get('tool_catalog').delete('absent');
  assert.equal(probesAtRemoval, 3);
});

test('session write lock: crash recovery leaves incomplete policy changes fenced', async t => {
  const { writer, path, lock, open } = await lockFixture(t);
  const owner = await writer();
  assert.equal(await owner.next(1), 'holding');
  const doc = { unit: { name: 'mcp_connector', version: 1 },
    tables: { session_changes: { batch: [{ key: row.key, serverName: row.serverName }] } } };
  await fs.writeFile(path, JSON.stringify(doc));
  await owner.stop();
  const host = open();
  await assert.rejects(host.tables.get('tool_catalog').delete('absent'), /变更尚未完成/);
  assert.equal(host.blocked()[0].incomplete, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path, 'utf8')), doc);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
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
    if (dirname(name) === path + '.session-write.lock') {
      attempted = true;
      throw new Error('cleanup failed');
    }
  });
  await assert.rejects(instance.tables.get('connections').put(row.key, row), error => error === original);
  assert.equal(attempted, true);
});
