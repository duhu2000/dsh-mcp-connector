/**
 * DSH's single-file JSON backend republishes all tables on every write.
 * Serialize publication across instances and compare the durable policies
 * under the same lock. A stale Host must reload before writing any table.
 * Never mutate the Host's file or cache, or copy credentials into the lock.
 */
import { readFileSync, statSync, watchFile, unwatchFile } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requiresSessionAllowlist } from './session-allowlist.js';

// Independent plugin contexts can share a file or the same in-memory table.
// Notify them synchronously. File observation covers separate Host processes.
const observers = new Map();
const tableWrites = new WeakMap();

function policies(entries) {
  const result = new Map();
  for (const [key, row] of entries) {
    if (requiresSessionAllowlist(row)) {
      result.set(key, {
        serverName: row?.serverName,
        value: JSON.stringify([row?.key, row?.serverName, row?.injectionMode,
          row?.sessionAllowlist, row?.enabled, row?.updatedAt]),
      });
    }
  }
  return result;
}

function differences(expected, current) {
  const blocked = [];
  for (const key of new Set([...expected.keys(), ...current.keys()])) {
    const before = expected.get(key), after = current.get(key);
    if (before?.value === after?.value) continue;
    for (const serverName of new Set([before?.serverName, after?.serverName])) {
      if (serverName) blocked.push({ key, serverName, injectionMode: 'session-allowlist' });
    }
    if (!before?.serverName && !after?.serverName) return null;
  }
  return blocked;
}

async function withWriteLock(path, task, t) {
  if (!path) return task();
  const lock = path + '.session-write.lock';
  const start = Date.now();
  let handle;
  for (;;) {
    try {
      handle = await open(lock, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Never break a live writer's lock on the basis of elapsed time.
      if (Date.now() - start > 5000) throw new Error(t('连接存储被占用，请检查其他 Host 后重试'));
      await delay(25);
    }
  }
  try {
    return await task();
  } finally {
    await handle.close();
    await unlink(lock);
  }
}

export function protectSessionStorage(domain, t) {
  // SingleJsonUnit exposes the actual configured location. Do not infer it
  // from HOME, the profile name, or the grants journal (all can differ).
  const connections = domain.tables.get('connections');
  const file = domain.unit?.path ?? connections.host?.unit?.path;
  const path = typeof file === 'string' && basename(file) === 'mcp_connector.json' ? resolve(file) : null;
  const identity = path ?? connections;
  const local = () => policies(connections.entries());
  let expected;
  try { expected = local(); } catch { /* unreadable at open */ }
  let cachedStamp, cachedPolicies;
  function durable(force) {
    if (!path) return local();
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return new Map();
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    if (!force && cachedStamp === stamp) return cachedPolicies;
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (doc?.unit?.name !== 'mcp_connector' || doc.unit.version !== 1 || !doc.tables
      || Array.isArray(doc.tables) || typeof doc.tables !== 'object') throw new Error('Invalid storage domain');
    const rows = doc.tables.connections;
    if (rows !== undefined && (!rows || Array.isArray(rows) || typeof rows !== 'object')) throw new Error('Invalid connection table');
    cachedPolicies = policies(Object.entries(rows ?? {}));
    cachedStamp = stamp;
    return cachedPolicies;
  }

  function blocked(force = false) {
    if (!expected) return null;
    try { return differences(expected, durable(force)); } catch { return null; }
  }

  function assertCurrent() {
    if (blocked(true)?.length !== 0) throw new Error(t('会话权限已在其他实例变化或无法读取，请重新加载连接器'));
  }

  let tail = Promise.resolve();
  const tables = new Map();
  for (const [name, table] of domain.tables) {
    function write(method, args) {
      // A memory backend may give multiple contexts the same table.
      const previous = tableWrites.get(connections) ?? tail;
      const pending = previous.then(() => withWriteLock(path, async () => {
        assertCurrent();
        const result = await table[method](...args);
        if (name === 'connections') {
          expected = local();
          for (const check of observers.get(identity) ?? []) check();
        }
        return result;
      }, t));
      tail = pending.catch(() => {});
      tableWrites.set(connections, tail);
      return pending;
    }
    tables.set(name, {
      get: key => table.get(key),
      entries: () => table.entries(),
      put: (...args) => write('put', args),
      delete: (...args) => write('delete', args),
    });
  }
  return {
    tables, blocked, assertCurrent,
    observe(refresh) {
      let stale = false;
      const check = () => {
        const changes = blocked();
        const next = changes?.length !== 0;
        if (next || stale) {
          // A UI refresh failure cannot turn a successful commit into a rollback.
          try { refresh(); } catch { /* dispatch independently checks blocked() */ }
        }
        stale = next;
      };
      if (!observers.has(identity)) observers.set(identity, new Set());
      const listeners = observers.get(identity);
      listeners.add(check);
      if (path) watchFile(path, { persistent: false, interval: 250 }, check);
      return () => {
        listeners.delete(check);
        if (!listeners.size) observers.delete(identity);
        if (path) unwatchFile(path, check);
      };
    },
    async close() {
      await tail;
      await domain.close();
    },
  };
}
