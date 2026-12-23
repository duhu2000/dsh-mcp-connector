/**
 * DSH's single-file JSON backend republishes all tables on every write.
 * Serialize publication across instances and compare the durable policies
 * under the same lock. A stale Host must reload before writing any table.
 * Never mutate the Host's file or cache, or copy credentials into the lock.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readlinkSync, statSync, watchFile, unwatchFile } from 'node:fs';
import fs from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectionScopeDocumentSchema, governancePolicySchema } from './schema.js';

// Independent plugin contexts can share a file or the same in-memory table.
// Notify them synchronously. File observation covers separate Host processes.
const observers = new Map();
const tableWrites = new WeakMap();
const lockDiagnostics = new AsyncLocalStorage();

function policies(entries, scopes, changes, governance) {
  const records = new Map();
  for (const [key, row] of entries) {
    // Always and session matter too: an idle Host may have missed every
    // intermediate permission change, including removal and re-creation.
    records.set(key, {
      serverName: row?.serverName,
      // Keep checking legacy rows with no generation and detect malformed
      // changes even when the stored generation itself has not changed.
      value: JSON.stringify([row?.sessionPolicyVersion, row?.key, row?.serverName,
        row?.injectionMode, row?.sessionAllowlist, row?.enabled, row?.updatedAt]),
    });
  }
  // The DomainFacility parses rows on open, but a live write may retain
  // insertion order. Compare the full document in schema order, including
  // rule contents and rollback history, not just timestamps or revisions.
  const policy = governance === undefined ? undefined : JSON.stringify(governancePolicySchema.parse(governance));
  // Scopes persist even when persistSecrets=false and no connection row
  // exists. Any stale document (including rollback history) bars a write;
  // only changed bindings should interrupt dispatch on this Host.
  const scope = scopes === undefined ? undefined : connectionScopeDocumentSchema.parse(scopes);
  const bindings = new Map(scope?.bindings.map(binding => [binding.connectionKey.trim(), JSON.stringify(binding)]));
  return { records, changes: new Map(changes), governance: policy, scope: JSON.stringify(scope), bindings };
}

function differences(expected, current, owned, governanceChanged, scopeChanged, liveRecords) {
  const blocked = [];
  // Keep a reader that opened mid-batch fenced even after the marker goes
  // away. Its in-memory connection and scope may come from different stages.
  for (const [id, targets] of new Map([...expected.changes, ...current.changes])) {
    if (owned.has(id)) continue;
    if (!Array.isArray(targets) || !targets.length) return null;
    for (const { key, serverName } of targets) {
      if (!key || !serverName) return null;
      blocked.push({ key, serverName, injectionMode: 'session-allowlist', incomplete: current.changes.has(id) });
    }
  }
  // A governance rule can affect any connector-managed tool. Include
  // memory-only connections without masking unrelated native MCP tools.
  const live = new Map();
  if (governanceChanged || scopeChanged) {
    for (const record of liveRecords?.() ?? []) live.set(record.key, record);
  }
  for (const key of new Set([...expected.records.keys(), ...current.records.keys(), ...live.keys()])) {
    const before = expected.records.get(key), after = current.records.get(key);
    if (!governanceChanged && before?.value === after?.value
        && (!scopeChanged || expected.bindings.get(key) === current.bindings.get(key))) continue;
    const local = live.get(key);
    for (const serverName of new Set([before?.serverName, after?.serverName, local?.serverName])) {
      if (serverName) blocked.push({ key, serverName, injectionMode: 'session-allowlist' });
    }
    if (!before?.serverName && !after?.serverName && !local?.serverName) return null;
  }
  return blocked;
}

// A previous version used an empty file. It has no owner information, so it
// must still exclude writers. New writers use a directory containing a unique
// marker. No recovery operation ever unlinks the shared path itself.
function writerNamespace() {
  // Containers can share a hostname and storage but see different PIDs.
  // If the process namespace is unknown, keep other writers' locks intact.
  let identity;
  try {
    const namespace = process.platform === 'linux' ? readlinkSync('/proc/self/ns/pid') : '';
    identity = JSON.stringify([process.platform, hostname(), namespace]);
  } catch {
    identity = randomUUID();
  }
  return createHash('sha256').update(identity).digest('hex').slice(0, 24);
}
const localHost = writerNamespace();
const ownerPattern = /^v1-([a-f0-9]{24})-([1-9]\d{0,9})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function writerExited(entry) {
  const match = entry.isFile() && ownerPattern.exec(entry.name);
  if (!match || match[1] !== localHost) return false;
  const pid = Number(match[2]);
  if (pid === process.pid || pid > 0x7fffffff) return false;
  // Signal 0 only checks existence. PID reuse, permission errors and all
  // other ambiguous results must preserve the lock, regardless of its age.
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  return false;
}

// Concurrent Windows deletes can report sharing errors until the last
// directory handle closes. Retry acquisition, never infer ownership.
function pendingDelete(error) {
  return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);
}

async function removeEmptyLock(lock) {
  try { await fs.rmdir(lock); } catch (error) {
    // A peer may already have removed it or installed its own marker.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) throw error;
  }
}

async function recoverWriteLock(lock) {
  try {
    if (!(await fs.lstat(lock)).isDirectory()) return;
    const owners = await fs.readdir(lock, { withFileTypes: true });
    if (!owners.every(writerExited)) return;
    // Multiple Hosts can observe the same dead writer. A late cleaner can
    // only remove that exact UUID. rmdir cannot remove a new nonempty lock.
    for (const owner of owners) await fs.unlink(join(lock, owner.name));
    await removeEmptyLock(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !pendingDelete(error)) throw error;
  }
}

async function withWriteLock(path, task, t, warn) {
  if (!path) return task();
  const lock = path + '.session-write.lock';
  const start = performance.now();
  for (;;) {
    if (performance.now() - start > 5000) throw new Error(t('连接存储被占用，请检查其他 Host 后重试'));
    try {
      await fs.mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') await recoverWriteLock(lock);
      else if (!pendingDelete(error)) throw error;
      await delay(25);
      continue;
    }
    const owner = 'v1-' + localHost + '-' + process.pid + '-' + randomUUID();
    const marker = join(lock, owner);
    let handle;
    try {
      handle = await fs.open(marker, 'wx', 0o600);
    } catch (error) {
      // A peer can reap the empty directory between mkdir and open.
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !pendingDelete(error)) throw error;
      await delay(25);
      continue;
    }
    try {
      // If the empty directory was removed AND recreated, two contenders
      // may have published markers. Neither may enter alongside the other.
      const entries = await fs.readdir(lock);
      if (entries.length === 1 && entries[0] === owner) return await task();
    } finally {
      // Cleanup cannot undo publication or replace the original failure.
      try { await handle.close(); } catch { warn('close'); }
      try { await fs.unlink(marker); } catch { warn('unlink'); }
      try { await removeEmptyLock(lock); } catch { warn('rmdir'); }
    }
    await delay(25);
  }
}

export function protectSessionStorage(domain, t, logger, liveRecords) {
  // SingleJsonUnit exposes the actual configured location. Do not infer it
  // from HOME, the profile name, or the grants journal (all can differ).
  const connections = domain.tables.get('connections');
  const file = domain.unit?.path ?? connections.host?.unit?.path;
  const path = typeof file === 'string' && basename(file) === 'mcp_connector.json' ? resolve(file) : null;
  const identity = path ?? connections;
  const scopes = domain.tables.get('connection_scopes');
  const changes = domain.tables.get('session_changes');
  const governance = domain.tables.get('governance');
  const owned = new Set();
  const local = () => policies(connections.entries(), new Map(scopes?.entries()).get('active'),
    changes?.entries(), new Map(governance?.entries()).get('active'));
  let expected;
  try { expected = local(); } catch { /* unreadable at open */ }
  let cachedStamp, cachedPolicies;
  function durable(force) {
    if (!path) return local();
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return policies([]);
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    if (!force && cachedStamp === stamp) return cachedPolicies;
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (doc?.unit?.name !== 'mcp_connector' || doc.unit.version !== 1 || !doc.tables
      || Array.isArray(doc.tables) || typeof doc.tables !== 'object') throw new Error('Invalid storage domain');
    const rows = doc.tables.connections;
    if (rows !== undefined && (!rows || Array.isArray(rows) || typeof rows !== 'object')) throw new Error('Invalid connection table');
    const markers = doc.tables.session_changes;
    if (markers !== undefined && (!markers || Array.isArray(markers) || typeof markers !== 'object')) throw new Error('Invalid session changes');
    const rules = doc.tables.governance;
    if (rules !== undefined && (!rules || Array.isArray(rules) || typeof rules !== 'object')) throw new Error('Invalid governance table');
    const scopeTable = doc.tables.connection_scopes;
    if (scopeTable !== undefined && (!scopeTable || Array.isArray(scopeTable) || typeof scopeTable !== 'object')) throw new Error('Invalid connection scopes');
    cachedPolicies = policies(Object.entries(rows ?? {}), scopeTable?.active, Object.entries(markers ?? {}), rules?.active);
    cachedStamp = stamp;
    return cachedPolicies;
  }

  function inspect(force) {
    if (!expected) return null;
    try {
      const current = durable(force);
      const governanceChanged = expected.governance !== current.governance;
      const scopeChanged = expected.scope !== current.scope;
      return {
        changes: differences(expected, current, owned, governanceChanged, scopeChanged, liveRecords),
        governanceChanged, scopeChanged,
      };
    } catch { return null; }
  }

  function blocked(force = false) {
    return inspect(force)?.changes ?? null;
  }

  const incompleteMessage = t('会话权限变更尚未完成，请等待后重载。若所有 Host 均已停止且问题持续，请恢复可信的完整存储备份');
  function issue(changes) {
    return changes?.some(item => item.incomplete) ? incompleteMessage
      : t('会话权限已在其他实例变化或无法读取，请重新加载连接器');
  }
  function assertCurrent() {
    // Even a Host with no managed connections can overwrite a newer policy
    // by republishing a stale domain when it writes some other table.
    const status = inspect(true);
    if (status?.changes?.length !== 0 || status.governanceChanged || status.scopeChanged) throw new Error(issue(status?.changes));
  }

  function warn(operation) {
    const diagnostics = lockDiagnostics.getStore();
    if (diagnostics?.domain === domain) diagnostics.failed = true;
    try { logger?.warn?.(`session write lock ${operation} failed`); } catch {}
  }

  let tail = Promise.resolve();
  const tables = new Map();
  for (const [name, table] of domain.tables) {
    function write(method, args) {
      // A memory backend may give multiple contexts the same table.
      const previous = tableWrites.get(connections) ?? tail;
      const pending = previous.then(() => withWriteLock(path, async () => {
        assertCurrent();
        if (name === 'connections' && method === 'put') {
          // Store the generation with the row in ONE publication. Never trust
          // a generation from an import or snapshot, or rely on clock precision.
          // Even unchanged lists may protect a replaced endpoint or grant.
          args[1] = { ...args[1], sessionPolicyVersion: randomUUID() };
        }
        return table[method](...args);
      }, t, warn)).then(result => {
        // Keep the previous baseline until lock cleanup has finished. While
        // the durable deny is newer than our runtime, dispatch must stay
        // fenced even on the writing Host.
        if (name === 'connections' || name === 'connection_scopes' || name === 'session_changes' || name === 'governance') {
          try { expected = local(); } catch { expected = undefined; }
          for (const check of observers.get(identity) ?? []) check();
        }
        return result;
      });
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
    tables, blocked, assertCurrent, incompleteMessage,
    issue: () => issue(blocked()),
    // Several operations can interleave writes on the same queue. Attribute
    // close/unlink failures to the caller that scheduled each write.
    async trackLockCleanup(task) {
      const diagnostics = { domain, failed: false };
      const result = await lockDiagnostics.run(diagnostics, task);
      return { result, lockCleanupFailed: diagnostics.failed };
    },
    async beginChange(targets) {
      const id = randomUUID();
      const markers = tables.get('session_changes');
      owned.add(id);
      try {
        await markers.put(id, targets);
      } catch (error) {
        owned.delete(id);
        throw error;
      }
      return async recovered => {
        try {
          if (recovered) await markers.delete(id);
        } catch (error) {
          throw new Error(incompleteMessage, { cause: error });
        } finally {
          owned.delete(id);
        }
      };
    },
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
