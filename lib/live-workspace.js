import { realpathSync } from 'node:fs';
import { normalize, resolve, sep } from 'node:path';

const WORKSPACE_ROOT_CHANGE = 'workspace-root/change';
const LEGACY_DIRECTORY_CHANGE = 'working-directory/change';

/** 目录身份缓存上限：解析在工具守卫上每次调用都会走一遍，只缓存成功取到的真实身份。 */
const IDENTITY_CACHE_LIMIT = 1024;
const identityCache = new Map();

/**
 * 词法比较键：绝对化并按平台大小写规则归一（Windows 只归一盘符，其余保持字面）。
 * 不裁剪空白：注册路径的字面身份不能因为首尾空格而被合并。
 */
function lexicalPath(path) {
  if (typeof path !== 'string' || !path.length) return '';
  const normalized = normalize(resolve(path));
  return process.platform === 'win32'
    ? normalized.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
    : normalized;
}

/** 去掉 Windows 扩展长度前缀，让 \\?\E:\a、\\?\UNC\srv\share 与普通写法落到同一键。 */
function stripExtendedPath(path) {
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`;
  if (path.startsWith('\\\\?\\')) return path.slice(4);
  return path;
}

/**
 * 目录身份键：优先取文件系统真实身份（`realpathSync.native`）。
 *
 * - 大小写不敏感卷（Windows / macOS 默认）：同一目录的两种写法收敛到同一个键，
 *   旧路径拼写不会因为大小写不同而不认自己的工作区。
 * - 大小写敏感卷：并存的 `repo` 与 `REPO` 是两份不同的真实身份，保持区分。
 * - 路径还不存在（或不可读）：退回词法键，既不裁剪空白也不合并大小写，
 *   尚未创建的路径仍按字面比较。
 */
function identityPath(path) {
  const lexical = lexicalPath(path);
  if (!lexical) return '';
  const cached = identityCache.get(lexical);
  if (cached !== undefined) return cached;
  let key = lexical;
  try {
    const real = stripExtendedPath(realpathSync.native(lexical));
    if (typeof real === 'string' && real.length) key = lexicalPath(real);
  } catch {
    // 不存在、不可读或不是合法路径：退回词法键。
  }
  if (key !== lexical) {
    if (identityCache.size >= IDENTITY_CACHE_LIMIT) identityCache.clear();
    identityCache.set(lexical, key);
  }
  return key;
}

/** 一个会话目录匹配注册工作区：keyOf 决定按字面键还是身份键比较。 */
function matchWorkspace(workspaces, key, keyOf, exactOnly) {
  if (!key) return undefined;
  let nearest;
  let nearestLength = 0;
  for (const workspace of workspaces) {
    const root = keyOf(workspace.path);
    if (!root) continue;
    if (root === key) return String(workspace.id);
    if (exactOnly) continue;
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (root.length > nearestLength && key.startsWith(prefix)) {
      nearest = workspace;
      nearestLength = root.length;
    }
  }
  return exactOnly || !nearest ? undefined : String(nearest.id);
}

function workspaceIdForPath(workspaces, target) {
  if (!target) return undefined;
  const lexical = lexicalPath(target);
  if (!lexical) return undefined;
  // 字面完全一致是最常见情形，直接命中，不必触碰文件系统。
  const exact = matchWorkspace(workspaces, lexical, lexicalPath, true);
  if (exact) return exact;
  // 同一目录的另一种写法：按文件系统身份比较，大小写不敏感卷上的旧拼写照样认得工作区，
  // 大小写敏感卷上并存的目录仍是两个身份。根目录取不到真实身份时这里不会误合并。
  const byIdentity = matchWorkspace(workspaces, identityPath(target), identityPath, false);
  if (byIdentity) return byIdentity;
  // 两侧都还没有真实身份（目录尚未创建）时，仍按字面前缀归属到最近的根。
  return matchWorkspace(workspaces, lexical, lexicalPath, false);
}

/** 两个目录是否是同一个目录：存在时按文件系统身份比较，不存在时退回词法比较。 */
function sameDirectory(left, right) {
  if (!left || !right) return !left && !right;
  if (left === right) return true;
  return identityPath(left) === identityPath(right);
}

/** ctx 读不出服务时的哨兵：与「宿主没有这个服务」区分开，前者必须 fail closed。 */
const SERVICE_UNREADABLE = Symbol('unreadable service');

export function createLiveWorkspaceTracker(ctx, { logger, onDirectoryChange } = {}) {
  /** 已经确认离开创建期目录的会话（目录事件，或读到过不同的实时目录）。 */
  const movedSessions = new Set();
  /** 至少成功读到过一次实时目录的会话：之后读不到，就不能当作什么都没发生。 */
  const liveSessions = new Set();
  const sessionKey = (session) => session?.id ?? session;

  function readService(name) {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name];
    } catch {
      // Cordis 的 get 可读取可选服务；服务存在但读取本身失败时返回哨兵。
      return SERVICE_UNREADABLE;
    }
  }

  /**
   * 实时目录：宿主 `workingDirectory` 服务提交的当前目录（无文件系统 I/O）。
   * 返回 path 以及宿主是否「有目录服务却答不上来」——后者不能退回创建期事实。
   */
  function liveDirectory(session) {
    if (!session) return { path: '', uncertain: false };
    const service = readService('workingDirectory');
    if (service === undefined || service === null) return { path: '', uncertain: false };
    if (service === SERVICE_UNREADABLE) return { path: '', uncertain: true };
    let path = '';
    try {
      path = lexicalPath(service.get?.(session));
    } catch {
      // 服务存在但这次读不到目录：同样不能相信创建期事实。
      path = '';
    }
    return { path, uncertain: !path };
  }

  /**
   * 宿主权威目录事实：`sessionProjections` 的 `workingDirectory` 投影由宿主按持久化
   * 事件日志折出（working-directory 服务自己也注册并驱动它），恢复的会话或插件重载后
   * 依然成立。它只用来判断会话是否已经离开创建期目录，不用来直接授予某个工作区。
   */
  function recordedDirectory(session) {
    if (!session) return '';
    const registry = readService('sessionProjections');
    if (registry === undefined || registry === null || registry === SERVICE_UNREADABLE) return '';
    let snapshot;
    try {
      snapshot = registry.snapshot?.(session, ['workingDirectory']);
    } catch {
      return '';
    }
    return lexicalPath(snapshot?.values?.workingDirectory);
  }

  /** 创建期事实：sessionIds 归属，其次 header.cwd 的路径归属。 */
  function creationMembership(agent, session, workspaces, original) {
    const sessionId = agent.id ?? session?.id;
    const registered = sessionId && workspaces.find((workspace) => workspace.sessionIds?.includes(sessionId));
    return registered ? String(registered.id) : workspaceIdForPath(workspaces, original);
  }

  function resolveWorkspaceId(agent, { workspaces = [] } = {}) {
    if (!agent || !Array.isArray(workspaces)) return undefined;
    const session = agent.session;
    const key = sessionKey(session);
    const original = lexicalPath(session?.header?.cwd);
    const { path: current, uncertain } = liveDirectory(session);

    if (current) {
      // 读到与创建期不一致的目录就记住：服务之后不可用也不能退回旧项目。
      if (!sameDirectory(current, original)) movedSessions.add(key);
      liveSessions.add(key);
      return workspaceIdForPath(workspaces, current);
    }

    // 没有实时目录：先用宿主权威投影判断会话是否已经离开创建期目录，
    // 再决定创建期事实还算不算数。
    const recorded = recordedDirectory(session);
    if (recorded) {
      if (!sameDirectory(recorded, original)) {
        movedSessions.add(key);
        return undefined;
      }
      // 投影确认仍在创建期目录：这次只是服务答不上来，创建期归属仍然成立。
      return creationMembership(agent, session, workspaces, original);
    }
    if (uncertain || movedSessions.has(key) || liveSessions.has(key)) {
      // 有目录服务却读不到、或曾经读到过目录/变更事件，而宿主给不出权威事实：
      // 保持关闭，绝不退回创建期 sessionIds 重新授予旧项目的工具。
      return undefined;
    }
    // 宿主没有目录服务也没有投影（未启用实时目录能力的构建）：按创建期事实归属，
    // 与引入实时目录之前的行为一致。
    return creationMembership(agent, session, workspaces, original);
  }

  let disposed = false;
  const stops = [];
  try {
    stops.push(ctx?.on?.('session/event', (session, event) => {
      if (disposed || (event?.type !== WORKSPACE_ROOT_CHANGE && event?.type !== LEGACY_DIRECTORY_CHANGE)) return;
      if (session) movedSessions.add(sessionKey(session));
      // 宿主服务负责解释新旧日志；事件仅记录变化并通知刷新。
      try {
        onDirectoryChange?.();
      } catch (error) {
        logger?.warn?.(`live workspace listener failed: ${error?.message ?? error}`);
      }
    }));
    stops.push(ctx?.on?.('session/disposed', (session) => {
      movedSessions.delete(sessionKey(session));
      liveSessions.delete(sessionKey(session));
    }));
  } catch (error) {
    logger?.warn?.(`live workspace listener unavailable: ${error?.message ?? error}`);
  }

  return {
    resolveWorkspaceId,
    dispose() {
      if (disposed) return;
      disposed = true;
      movedSessions.clear();
      liveSessions.clear();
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
