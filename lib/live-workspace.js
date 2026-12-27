import { realpathSync } from 'node:fs';
import { isAbsolute, normalize, resolve, sep } from 'node:path';

const WORKSPACE_ROOT_CHANGE = 'workspace-root/change';
const LEGACY_DIRECTORY_CHANGE = 'working-directory/change';
const MAX_MEMBERSHIP_RECHECKS = 8;

function isDirectoryChange(event) {
  return event?.type === WORKSPACE_ROOT_CHANGE || event?.type === LEGACY_DIRECTORY_CHANGE;
}

function normalizePath(path) {
  if (typeof path !== 'string' || !path.trim()) return '';
  const normalized = normalize(resolve(path.trim()));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function workspaceIdForPath(workspaces, target) {
  if (!target) return undefined;
  let nearest;
  let nearestLength = 0;
  for (const workspace of workspaces) {
    const root = normalizePath(workspace.path);
    if (!root) continue;
    if (root === target) return String(workspace.id);
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (root.length > nearestLength && target.startsWith(prefix)) {
      nearest = workspace;
      nearestLength = root.length;
    }
  }
  return nearest ? String(nearest.id) : undefined;
}

function containsDirectory(root, current) {
  return current === root || current.startsWith(root.endsWith(sep) ? root : root + sep);
}

// DSH 0.4 stores canonical directories in the environment. Multiple workspaces
// can share any of them, so only test the owning workspace's resources.
function environmentWorkspaceId(registry, sessionId, cwd, committed) {
  if (!sessionId || typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
  const owner = registry.resolveBySession?.(sessionId);
  if (!owner?.id || !owner.defaultEnvironmentId) return undefined;
  const members = committed.get(owner.id);
  if (members && !members.has(sessionId)) return undefined;
  const environment = registry.environments?.get?.(owner.defaultEnvironmentId);
  const current = resolve(cwd);
  let physical;
  for (const resource of environment?.resources ?? []) {
    if (resource.kind !== 'dir' || !isAbsolute(resource.path)) continue;
    const root = resolve(resource.path);
    if (containsDirectory(root, current)) return String(owner.id);
    // Session headers can retain the caller's spelling. Only consult the file
    // system for a case-only candidate, and never grant on case folding alone.
    if (process.platform === 'win32' && containsDirectory(root.toLowerCase(), current.toLowerCase())) {
      physical ??= realpathSync.native(current);
      if (containsDirectory(root, physical)) return String(owner.id);
    }
  }
  return undefined;
}

export function createLiveWorkspaceTracker(ctx, { logger, onDirectoryChange } = {}) {
  const registry = ctx?.workspaceRegistry;
  const usesEnvironments = Boolean(registry?.environments || registry?.resolveBySession);
  const committed = new Map();
  const observedProjects = new WeakMap();
  const history = new WeakMap();
  let hadLiveDirectory = false;
  let historyRefreshPending = false;

  // A reloaded connector may have missed the service unload. A retained
  // projection is evidence of directory support, never a live directory.
  // Only a complete, unmoved history can confirm a cold session's origin.
  function canUseOriginal(session) {
    if (hadLiveDirectory || session?.readonlyView?.().getState?.('workingDirectory') !== undefined) return false;
    if (history.has(session)) return history.get(session) === 'unmoved';
    const length = session?.seq;
    if (length === 0) {
      history.set(session, 'unmoved');
      return true;
    }
    if (typeof session?.readEvents !== 'function' && typeof session?.snapshotEvents !== 'function') {
      return !length || !ctx?.get?.('sessionProjections')?.register;
    }
    history.set(session, 'pending');
    function verify(events) {
      // A move or service change while reading takes precedence over the result.
      if (disposed || hadLiveDirectory || history.get(session) !== 'pending') return false;
      const complete = Array.isArray(events) && (length == null || events.length === length);
      const result = !complete ? 'unavailable' : events.some(isDirectoryChange) ? 'moved' : 'unmoved';
      history.set(session, result);
      return result === 'unmoved';
    }
    try {
      // 0.2.2 exposes the complete log synchronously, including inherited events.
      if (typeof session.readEvents !== 'function') return verify(session.snapshotEvents());
      session.readEvents().then(events => {
        if (!verify(events) || historyRefreshPending) return;
        historyRefreshPending = true;
        queueMicrotask(() => { if (historyRefreshPending) refresh(); });
      }).catch(() => verify());
    } catch {
      verify();
    }
    return false;
  }

  function resolveWorkspaceId(agent, { workspaces } = {}) {
    if (!agent) return undefined;
    try {
      const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory;
      const cwd = agent.session && service?.get?.(agent.session);
      if (usesEnvironments) {
        return environmentWorkspaceId(registry, agent.session?.id ?? agent.id, cwd, committed);
      }
      // Only hosts that never supplied a live directory may use the original
      // session as a fallback. An unload must not restore a previous project.
      const current = normalizePath(cwd);
      if (current) hadLiveDirectory = true;
      else if (!canUseOriginal(agent.session)) return undefined;

      workspaces ??= registry?.list?.() ?? [];
      if (!Array.isArray(workspaces)) return undefined;
      const original = normalizePath(agent.session?.header?.cwd);
      if (current && current !== original) return workspaceIdForPath(workspaces, current);

      const sessionId = agent.id ?? agent.session?.id;
      const registered = sessionId && workspaces.find((workspace) => workspace.sessionIds?.includes(sessionId));
      return registered ? String(registered.id) : workspaceIdForPath(workspaces, original);
    } catch {
      // An unavailable registry or live directory cannot establish project access.
      return undefined;
    }
  }

  let disposed = false;
  let pending;
  const stops = [];
  function registryMembers(key) {
    try { return registry.get(key)?.sessionIds ?? []; } catch { return undefined; }
  }

  function sameMembers(ids, members) {
    return ids?.length === members.size && ids.every(id => members.has(id));
  }

  function liveAgents() {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents;
      return agents?.list?.();
    } catch { return undefined; }
  }

  function liveSessionIds() {
    return liveAgents()?.map(agent => agent.session?.id ?? agent.id);
  }

  function refresh() {
    if (disposed) return;
    historyRefreshPending = false;
    try {
      // A late registry update can also settle on a directory or turn event.
      for (const [key, members] of committed) {
        if (sameMembers(registryMembers(key), members)) committed.delete(key);
      }
      if (pending && !committed.size) {
        clearImmediate(pending);
        pending = undefined;
      }
      onDirectoryChange?.();
    } catch (error) {
      logger?.warn?.(`live workspace listener failed: ${error?.message ?? error}`);
    }
  }

  function deferRefresh() {
    pending ??= setImmediate(() => {
      pending = undefined;
      refresh();
    });
  }

  // The durable row is published before WorkspaceEntity swaps its record.
  // Revoke immediately, but only the registry can confirm an addition. Check
  // for convergence across the write's promise continuations, with a bounded
  // fallback so a missing registry cannot starve the event loop.
  function reconcile(key, members, needsGrant, attempt = 0) {
    if (disposed || committed.get(key) !== members) return;
    const ids = registryMembers(key);
    if (sameMembers(ids, members)) {
      committed.delete(key);
      if (needsGrant) refresh();
      return;
    }
    if (attempt < MAX_MEMBERSHIP_RECHECKS) queueMicrotask(() => reconcile(key, members, needsGrant, attempt + 1));
    else deferRefresh();
  }

  // Legacy registries prepend a new root to the global order after writing
  // its row. list() still uses the previous order during that notification.
  function legacyRegistration(order, attempt = 0) {
    if (disposed || !order?.length) return;
    try {
      const listed = registry.list();
      if (listed.length >= order.length) {
        if (attempt) refresh();
        return;
      }
      if (!attempt) {
        const root = registry.get(order[0]);
        if (root && liveAgents()?.every(agent => !resolveWorkspaceId(agent, { workspaces: [root] }))) return;
      }
    } catch { return deferRefresh(); }
    if (attempt < MAX_MEMBERSHIP_RECHECKS) queueMicrotask(() => legacyRegistration(order, attempt + 1));
    else deferRefresh();
  }

  function workspaceChanged(change) {
    if (disposed || change?.domain !== 'workspace') return;
    const { key, table } = change;
    if (!usesEnvironments && table === '' && !change.value?.pendingMutation) {
      return legacyRegistration(change.value?.workspaceIds);
    }
    if (table !== 'workspaces' && table !== 'environments') return;
    if (!key) return deferRefresh();
    const deleted = change.operation === 'deleted';
    const removedProject = deleted && table === 'workspaces'
      && (liveAgents()?.some(agent => observedProjects.get(agent) === key) ?? true);
    if (!usesEnvironments) {
      if (removedProject) refresh();
      return;
    }
    if (table === 'environments') {
      // Environment reads go directly to the already committed table.
      try {
        const live = liveSessionIds();
        if (live && !live.some(id => registry.resolveBySession(id)?.defaultEnvironmentId === key)) return;
      } catch { /* uncertain ownership requires a refresh */ }
      return refresh();
    }
    const ids = deleted ? [] : change.value?.sessionIds;
    if (!Array.isArray(ids)) return deferRefresh();
    const members = new Set(ids);
    const previous = registryMembers(key);
    const uncertain = !previous || committed.has(key);
    if (!removedProject && !uncertain && sameMembers(previous, members)) return;
    const before = new Set(previous);
    if (!removedProject && !uncertain) {
      const live = liveSessionIds();
      if (live && !live.some(id => before.has(id) !== members.has(id))) return;
    }
    const revoke = removedProject || !previous || previous.some(id => !members.has(id));
    const grant = uncertain || ids.some(id => !before.has(id));
    committed.set(key, members);
    if (revoke) refresh();
    reconcile(key, members, grant);
  }

  try {
    stops.push(ctx?.on?.('session/event', (session, event) => {
      const directoryChanged = isDirectoryChange(event);
      if (directoryChanged && session && !usesEnvironments) history.set(session, 'moved');
      if (directoryChanged) return refresh();
      if (event?.type !== 'turn/start') return;
      // Retry an incomplete read only on a new turn of the affected session.
      const retryHistory = history.get(session) === 'unavailable';
      if (retryHistory) history.delete(session);
      // A turn can start immediately after attachSession, before the deferred
      // refresh. ToolStep.capture runs before pre-step and environment/change.
      if (pending || committed.size || historyRefreshPending || retryHistory) refresh();
    }));
    stops.push(ctx?.on?.('internal/service', name => {
      if (name !== 'workingDirectory') return;
      hadLiveDirectory = true;
      refresh();
    }));
    stops.push(ctx?.on?.('domain/changed', workspaceChanged));
  } catch (error) {
    logger?.warn?.(`live workspace listener unavailable: ${error?.message ?? error}`);
  }

  return {
    resolveWorkspaceId,
    // Only a successfully reconciled restriction describes the tools in use.
    recordScope(agent, workspaceId) { observedProjects.set(agent, workspaceId); },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearImmediate(pending);
      committed.clear();
      for (const stop of stops) {
        try {
          if (typeof stop === 'function') stop();
        } catch {
          // 宿主可能已先卸载监听。
        }
      }
    },
  };
}
