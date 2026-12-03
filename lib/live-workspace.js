import { normalize, resolve, sep } from 'node:path';

const WORKSPACE_ROOT_CHANGE = 'workspace-root/change';
const LEGACY_DIRECTORY_CHANGE = 'working-directory/change';

function normalizePath(path) {
  if (typeof path !== 'string' || !path.length) return '';
  const normalized = normalize(resolve(path));
  return process.platform === 'win32' ? normalized.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()) : normalized;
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

export function createLiveWorkspaceTracker(ctx, { logger, onDirectoryChange } = {}) {
  const changedSessions = new Set();
  const sessionKey = (session) => session?.id ?? session;

  function currentDirectory(session) {
    if (!session) return '';
    // Cordis 的 get 可读取可选服务，直接访问未注入的服务属性会抛错。
    const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory;
    return normalizePath(service?.get?.(session));
  }

  function resolveWorkspaceId(agent, { workspaces = [] } = {}) {
    if (!agent || !Array.isArray(workspaces)) return undefined;
    const original = normalizePath(agent.session?.header?.cwd);
    let current;
    try {
      current = currentDirectory(agent.session);
    } catch {
      // 宿主无法读取当前目录时，不能用创建时的项目重新授予工具访问。
      return undefined;
    }
    if (current) return workspaceIdForPath(workspaces, current);
    if (changedSessions.has(sessionKey(agent.session))) return undefined;

    const sessionId = agent.id ?? agent.session?.id;
    const registered = sessionId && workspaces.find((workspace) => workspace.sessionIds?.includes(sessionId));
    return registered ? String(registered.id) : workspaceIdForPath(workspaces, original);
  }

  let disposed = false;
  const stops = [];
  try {
    stops.push(ctx?.on?.('session/event', (session, event) => {
      if (disposed || (event?.type !== WORKSPACE_ROOT_CHANGE && event?.type !== LEGACY_DIRECTORY_CHANGE)) return;
      if (session) changedSessions.add(sessionKey(session));
      // 宿主服务负责解释新旧日志；事件仅记录变化并通知刷新。
      try {
        onDirectoryChange?.();
      } catch (error) {
        logger?.warn?.(`live workspace listener failed: ${error?.message ?? error}`);
      }
    }));
    stops.push(ctx?.on?.('session/disposed', (session) => {
      changedSessions.delete(sessionKey(session));
    }));
  } catch (error) {
    logger?.warn?.(`live workspace listener unavailable: ${error?.message ?? error}`);
  }

  return {
    resolveWorkspaceId,
    dispose() {
      if (disposed) return;
      disposed = true;
      changedSessions.clear();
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
