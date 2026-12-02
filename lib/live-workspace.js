/**
 * 实时工作区解析（P1）。
 *
 * 宿主切换工作目录走的是 `agent.session.append('working-directory/change', { cwd })`，
 * 并在 ctx 上广播 `session/event (session, event)`；它**不会**重写 session.header.cwd，
 * 也**不会**迁移 `WorkspaceEntity.sessionIds`（后者只在建会话时写入一次）。
 *
 * 因此本模块把“实时事实”和“创建期事实”分开收集：
 *   实时：session/event 的 working-directory/change → agent.session 事件日志 →
 *         session projections.workingDirectory → ctx.workingDirectory 服务 →
 *         agent.workingDirectory / agent.cwd
 *   创建期：workspace.sessionIds、session.header.cwd
 *
 * 解析顺序（resolveWorkspaceId）：
 *   1) 有实时事实且已离开创建期 header.cwd → 只按实时路径解析；解析不到就返回
 *      undefined（绑定未知），绝不回退创建期 sessionIds，否则 cd 之后仍被锁在旧项目。
 *   2) 无实时事实（或未离开 header.cwd）→ workspace.sessionIds → header.cwd →
 *      父会话 sessionIds → 父 Agent 链。
 */

import { normalize, resolve, sep } from 'node:path';

/** `working-directory/change` 的 session 事件类型。 */
export const WORKING_DIRECTORY_EVENT = 'working-directory/change';

/** 事件日志回溯上限：cd 之后大多数会话的最新事件就在尾部。 */
const MAX_EVENT_SCAN = 64;

function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function member(target, key) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return undefined;
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

/** 平台的路径比较键：Windows 大小写不敏感 + 正反斜杠归一。 */
export function defaultNormalizePath(target) {
  if (typeof target !== 'string' || !target.trim()) return '';
  try {
    const normalized = normalize(resolve(target.trim()));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  } catch {
    return '';
  }
}

/** 非空 data.cwd of a working-directory/change session event. */
export function workingDirectoryEventCwd(event) {
  if (!event || typeof event !== 'object') return '';
  if (member(event, 'type') !== WORKING_DIRECTORY_EVENT) return '';
  return pickString(member(member(event, 'data'), 'cwd'));
}

/** 最新一条 working-directory/change 的 cwd（支持 events 数组与 eventAt/seq 两种事件日志）。 */
export function latestWorkingDirectoryEvent(container) {
  if (!container) return '';
  const events = member(container, 'events');
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const cwd = workingDirectoryEventCwd(events[i]);
      if (cwd) return cwd;
    }
  }
  const eventAt = member(container, 'eventAt');
  const seq = member(container, 'seq');
  if (typeof eventAt === 'function' && typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
    const lower = Math.max(0, seq - MAX_EVENT_SCAN);
    for (let i = seq - 1; i >= lower; i -= 1) {
      let event;
      try {
        event = eventAt.call(container, i);
      } catch {
        break;
      }
      const cwd = workingDirectoryEventCwd(event);
      if (cwd) return cwd;
    }
  }
  return '';
}

/** runtime 投影里的工作目录（projections.values.workingDirectory / projections.workingDirectory）。 */
function projectionWorkingDirectory(record) {
  const projections = member(record, 'projections');
  const values = member(projections, 'values');
  return pickString(member(values, 'workingDirectory'), member(projections, 'workingDirectory'));
}

/** 已注册工作区按路径匹配：精确命中优先，否则取最长前缀（子目录归到最近的根）。 */
export function workspaceIdForPath(workspaces, cwd, normalizePath = defaultNormalizePath) {
  const key = normalizePath(cwd);
  if (!key) return undefined;
  let best = null;
  let bestLen = -1;
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const wsKey = normalizePath(member(workspace, 'path'));
    if (!wsKey) continue;
    if (wsKey === key) return String(member(workspace, 'id'));
    const prefix = wsKey.endsWith(sep) ? wsKey : `${wsKey}${sep}`;
    if (key.startsWith(prefix) && wsKey.length > bestLen) {
      best = workspace;
      bestLen = wsKey.length;
    }
  }
  return best ? String(member(best, 'id')) : undefined;
}

/**
 * 实时工作区跟踪器。
 *
 * @param {object} ctx Host 上下文（只用到可选的 `on` / `workingDirectory`）
 * @param {object} [options]
 * @param {(message: string) => void} [options.logger] 仅用于 warn
 * @param {(event: { sessionId: string, cwd: string }) => void} [options.onDirectoryChange]
 *   目录变更回调：上层在此立刻重算工作区可见性与工具守卫。
 * @param {(target: string) => string} [options.normalizePath] 路径比较键（默认平台归一）
 */
export function createLiveWorkspaceTracker(ctx, {
  logger,
  onDirectoryChange,
  normalizePath = defaultNormalizePath,
} = {}) {
  const liveCwdBySession = new Map();
  let disposed = false;
  let offSessionEvent = null;
  let workingDirectoryProbed = false;
  let workingDirectoryService = null;

  function liveCwdForSession(sessionId) {
    const id = pickString(sessionId);
    return id ? (liveCwdBySession.get(id) ?? '') : '';
  }

  /** 记录一条实时 cwd；返回是否发生变化（重复事件不触发刷新）。 */
  function note(sessionId, cwd) {
    if (disposed) return false;
    const id = pickString(sessionId);
    const next = pickString(cwd);
    if (!id || !next) return false;
    if (liveCwdBySession.get(id) === next) return false;
    liveCwdBySession.set(id, next);
    return true;
  }

  function workingDirectoryFromService(agent, session) {
    if (!workingDirectoryProbed) {
      workingDirectoryProbed = true;
      try {
        workingDirectoryService = ctx?.workingDirectory ?? null;
      } catch {
        // Cordis 对未注入的服务访问会抛错（可选链拦不住）：当作服务不存在。
        workingDirectoryService = null;
      }
    }
    if (!workingDirectoryService) return '';
    const subject = session ?? agent ?? undefined;
    for (const name of ['get', 'pathOf', 'of']) {
      const fn = member(workingDirectoryService, name);
      if (typeof fn !== 'function') continue;
      let value;
      try {
        value = fn.call(workingDirectoryService, subject);
      } catch {
        continue;
      }
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
    }
    return '';
  }

  /** Agent 的实时工作目录；无实时事实时返回 ''。 */
  function liveCwdForAgent(agent) {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return '';
    const session = member(agent, 'session');
    for (const id of [member(session, 'id'), member(session, 'sessionId'), member(agent, 'sessionId'), member(agent, 'id')]) {
      const cached = liveCwdForSession(id);
      if (cached) return cached;
    }
    const fromEvents = latestWorkingDirectoryEvent(session);
    if (fromEvents) {
      // 已挂上 session/event 时把事件日志结论落进内存映射，后续调用不再重复扫描；
      // 未挂上监听（宿主不给 ctx.on）时绝不写映射，否则 cd 之后会读到过期值。
      if (offSessionEvent) note(pickString(member(session, 'id'), member(session, 'sessionId'), member(agent, 'id')), fromEvents);
      return fromEvents;
    }
    const projected = projectionWorkingDirectory(session) || projectionWorkingDirectory(agent);
    if (projected) return projected;
    const fromService = workingDirectoryFromService(agent, session);
    if (fromService) return fromService;
    return pickString(member(agent, 'workingDirectory'), member(agent, 'cwd'));
  }

  /** 实时目录是否已经离开创建期 header.cwd（无 header 时仍以实时事实为准）。 */
  function movedFromCreation(agent, cwd = liveCwdForAgent(agent)) {
    if (!cwd) return false;
    const headerCwd = pickString(member(member(member(agent, 'session'), 'header'), 'cwd'));
    if (!headerCwd) return true;
    return normalizePath(cwd) !== normalizePath(headerCwd);
  }

  function resolveWorkspaceId(agent, options = {}, depth = Number.isInteger(options.depth) ? options.depth : 0) {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function') || depth > 4) return undefined;
    const workspaces = Array.isArray(options.workspaces) ? options.workspaces : [];
    const liveCwd = options.liveCwd ?? liveCwdForAgent(agent);
    if (liveCwd && movedFromCreation(agent, liveCwd)) {
      const byLive = workspaceIdForPath(workspaces, liveCwd, normalizePath);
      if (byLive) return byLive;
      // 实时目录不属于任何已注册工作区：绑定未知。回退 sessionIds 会把人锁在旧项目，
      // 因此这里 fail closed 返回 undefined（项目作用域连接一律不可见）。
      return undefined;
    }
    const sessionId = pickString(member(agent, 'id'), member(member(agent, 'session'), 'id'));
    if (sessionId) {
      const bySession = workspaces.find((workspace) => member(workspace, 'sessionIds')?.includes?.(sessionId));
      if (bySession) return String(member(bySession, 'id'));
    }
    const cwd = pickString(member(member(member(agent, 'session'), 'header'), 'cwd'), member(agent, 'cwd'), member(agent, 'workingDirectory'));
    if (cwd) {
      const byPath = workspaceIdForPath(workspaces, cwd, normalizePath);
      if (byPath) return byPath;
    }
    if (typeof options.isSubagent === 'function' && options.isSubagent(agent)) {
      const parentSessionId = options.parentSessionIdFor?.(agent);
      if (parentSessionId) {
        const byParentSession = workspaces.find((workspace) => member(workspace, 'sessionIds')?.includes?.(parentSessionId));
        if (byParentSession) return String(member(byParentSession, 'id'));
      }
      const parent = options.parentAgentFor?.(agent);
      if (parent) return resolveWorkspaceId(parent, options, depth + 1);
    }
    return undefined;
  }

  function handleSessionEvent(session, event) {
    if (disposed) return;
    const cwd = workingDirectoryEventCwd(event);
    if (!cwd) return;
    const sessionId = pickString(member(session, 'id'), member(session, 'sessionId'), member(event, 'sessionId'), member(member(event, 'data'), 'sessionId'));
    if (!note(sessionId, cwd)) return;
    try {
      onDirectoryChange?.({ sessionId, cwd });
    } catch (error) {
      logger?.warn?.( `live workspace listener failed: ${error?.message ?? error}` );
    }
  }

  try {
    const stop = ctx?.on?.('session/event', handleSessionEvent);
    if (typeof stop === 'function') offSessionEvent = stop;
  } catch (error) {
    logger?.warn?.(`live workspace listener unavailable: ${error?.message ?? error}`);
  }

  return {
    note,
    liveCwdForSession,
    liveCwdForAgent,
    movedFromCreation,
    workspaceIdForPath: (workspaces, cwd) => workspaceIdForPath(workspaces, cwd, normalizePath),
    resolveWorkspaceId,
    snapshot: () => new Map(liveCwdBySession),
    dispose() {
      disposed = true;
      try {
        offSessionEvent?.();
      } catch {
        // 宿主已卸载：忽略。
      }
      offSessionEvent = null;
      liveCwdBySession.clear();
    },
  };
}
