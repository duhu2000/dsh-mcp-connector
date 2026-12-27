/**
 * Host /mcp slash command (#295 part 1).
 * Delegates all activation, deactivation, workspace scope, and governance checks
 * to sessionInjection and existing Host tool-name / scope helpers.
 *
 * 语法（/mcp 输出的选择器可以原样回填）：
 *   /mcp                                列出可见连接与可用分组
 *   /mcp <selector>...                  激活（兼容旧写法）
 *   /mcp add <selector>...              激活（显式子命令）
 *   /mcp drop                           撤销当前会话在此工作区可见的全部临时激活
 *   /mcp drop <selector>...             定向撤销
 *
 * selector 的解析顺序（resolveSelectors）：
 *   server:<serverName>                 只按可见连接的 serverName 精确匹配；与 add/drop 子命令
 *                                       同名的连接必须用它（不展开分组，也不匹配连接 key）
 *   group:<alias> / @<alias>            分组别名（不区分大小写；别名含空格时用引号）
 *   <name>                              裸名有歧义：依次按可见连接的 serverName、连接 key、
 *                                       分组别名兜底；同名时先命中的一项生效（例如与连接同名的
 *                                       分组只激活该连接）。需要明确语义时请使用显式前缀。
 * 含空白、逗号或引号的选择器用 "…" / '…' 括起来即可作为单个目标。
 *
 * 授权语义：用户在当前会话显式执行 /mcp add（或旧写法 /mcp <selector>）时，
 * server: / group: / @ 目标会激活该连接或该分组中 Host 已观测且治理策略允许的全部工具，
 * 由用户对整条连接或整组负责；它与模型经 mcp_connector_session_tools 按精确 publicName
 * 搜索、预览、确认并激活不同，同样受 TTL、Workspace、停用、治理 deny 与 Host 审批约束。
 *
 * 目标集合只有一个来源：enabledVisible（已启用且在当前 Workspace 可见）。
 * 列表、激活与定向撤销共用它；未找到 / 已停用 / 不可见返回同一句
 * {target}(未找到连接)，不区分三者，避免用错误文案泄露隐藏连接的 serverName 或注入模式。
 *
 * 注入模式边界：/mcp 只管理 injectionMode === 'session' 的临时会话激活。
 * 'always' 由 Host 始终注入；'session-allowlist'（指定会话可用）按精确会话 ID
 * 长期授权，名单只能由已安装面板的 Host 所有者维护，/mcp 不能激活、撤销或修改名单。
 */
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { readHostToolNames } from './host-tool-names.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';
import { requiresSessionAllowlist, validSessionId } from './session-allowlist.js';
import { HOST_SERVER_NAME_PATTERN } from './util.js';
import { blockedServerPrefix } from './governance.js';

const tZh = createTranslator(DEFAULT_LOCALE);

const SERVER_SELECTOR = /^server:(.*)$/i;
const GROUP_SELECTOR = /^group:(.*)$/i;
/** 需要引号才能作为一个 token 回填的字符：空白、逗号、引号、反斜杠。 */
const NEEDS_QUOTING = /[\s,，："'\\]/;

/**
 * 严格会话 ID：非空、不含任何空白（含首尾/Unicode 空白）、不含控制符。
 * 用于 `--sub` 目标与来源身份校验，避免 trim 后命中其它会话。
 */
function validStrictSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && validSessionId(value)
    && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200d\ufeff]/u.test(value);
}

/**
 * 把选择器渲染成可以原样回填进 /mcp 的形式。
 * 只在该值含有分隔符或引号时才加双引号，输出保持可读。
 */
export function formatSelector(value) {
  const text = String(value ?? '').trim();
  if (!text) return '""';
  if (!NEEDS_QUOTING.test(text)) return text;
  return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * 把一行输入切成选择器 token。
 *
 * - "…" / '…' 内的空白、逗号不切分（分组别名可以含空格）；
 * - 逗号（半角/全角）与空白都是分隔符；
 * - 返回 { value, quoted }：带引号的 token 不会被当成 add/drop 子命令，
 *   因此 /mcp "drop" 选中的是名为 drop 的连接。
 */
export function tokenizeSelectors(input) {
  const text = String(input ?? '');
  const tokens = [];
  let value = '';
  let quoted = false;
  let quote = null;
  let pendingComma = false;
  const flush = () => {
    const trimmed = value.trim();
    if (quoted && !trimmed) throw new Error('empty selector');
    if (trimmed) {
      const token = { value: trimmed, quoted };
      // 保留未 trim 的解码原文供严格 ID 校验；不可枚举，保持旧返回值形状兼容。
      Object.defineProperty(token, 'raw', { value, enumerable: false });
      tokens.push(token);
      pendingComma = false;
    }
    value = '';
    quoted = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (char === '\\' && index + 1 < text.length) {
        value += text[index + 1];
        index += 1;
        continue;
      }
      value += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      quoted = true;
      continue;
    }
    if (char === ',' || char === '，') {
      flush();
      if (tokens.length === 0 || pendingComma) throw new Error('empty selector');
      pendingComma = true;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    value += char;
  }
  if (quote) throw new Error('unterminated quote');
  flush();
  if (pendingComma) throw new Error('empty selector');
  return tokens;
}

/** 分组表：大小写不敏感，同名分组合并。 */
function groupMapOf(groups) {
  const map = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    const alias = String(group?.alias ?? '').trim().toLowerCase();
    if (!alias) continue;
    map.set(alias, [...new Set([...(map.get(alias) ?? []), ...(Array.isArray(group?.servers) ? group.servers : [])])]);
  }
  return map;
}

/** 别名查找：@科研、科研、group:科研 都能命中同一条分组。 */
function lookupGroup(groupMap, candidate) {
  const text = String(candidate ?? '').trim();
  if (!text) return null;
  const bare = text.replace(/^group:/i, '').trim();
  const withAt = bare.startsWith('@') ? bare : '@' + bare;
  for (const key of [text, bare, withAt]) {
    const servers = groupMap.get(key.toLowerCase());
    if (servers) return servers;
  }
  return null;
}

/**
 * 把 token 解析成 { label, record } 计划。
 *
 * records 必须是调用方的可见目标集合（enabledVisible）：解析只在其中查找，
 * 找不到就返回 record=null，由调用方统一报「未找到连接」。
 */
export function resolveSelectors(tokens, { records = [], groups = [] } = {}) {
  const targets = Array.isArray(records) ? records : [];
  const groupMap = groupMapOf(groups);
  const findRecord = (name) => targets.find((record) => record.serverName === name)
    ?? targets.find((record) => record.key === name)
    ?? null;
  const plan = [];
  const seen = new Set();
  const push = (label, record) => {
    const dedupe = record ? 'key:' + record.key : 'label:' + label;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    plan.push({ label, record });
  };
  const pushGroup = (alias) => {
    const servers = lookupGroup(groupMap, alias);
    if (!servers) return false;
    for (const item of servers) {
      const name = String(item ?? '').trim();
      if (!name) continue;
      push(name, findRecord(name));
    }
    return true;
  };

  for (const token of tokens) {
    const value = String(token?.value ?? token ?? '').trim();
    if (!value) continue;
    const serverMatch = SERVER_SELECTOR.exec(value);
    if (serverMatch) {
      const name = serverMatch[1].trim();
      if (name) push(name, targets.find((record) => record.serverName === name) ?? null);
      continue;
    }
    const groupMatch = GROUP_SELECTOR.exec(value);
    if (groupMatch) {
      const alias = groupMatch[1].trim();
      if (!pushGroup(alias)) push(value, null);
      continue;
    }
    if (value.startsWith('@')) {
      if (!pushGroup(value)) push(value, null);
      continue;
    }
    const record = findRecord(value);
    if (record) {
      push(value, record);
      continue;
    }
    if (pushGroup(value)) continue;
    push(value, null);
  }
  return plan;
}

/**
 * 兼容旧调用的纯展开函数：只做分组展开与按序去重，不做可见性判断。
 * 解析规则与 resolveSelectors 完全一致（同一实现）。
 */
export function expandTargets(input, groups = []) {
  const tokens = Array.isArray(input)
    ? input.map((item) => ({ value: String(item ?? '') }))
    : tokenizeSelectors(input);
  return resolveSelectors(tokens, { records: [], groups }).map((entry) => entry.label);
}

/** 只把可见连接的 serverName 保留在分组里，避免分组行泄露隐藏连接。 */
export function restrictGroupsToRecords(groups, records) {
  const visibleNames = new Set((Array.isArray(records) ? records : []).map((record) => record.serverName));
  const out = [];
  const byAlias = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    const alias = String(group?.alias ?? '').trim();
    if (!alias) continue;
    const servers = [...new Set((Array.isArray(group?.servers) ? group.servers : [])
      .map((item) => String(item ?? '').trim())
      .filter((item) => item && visibleNames.has(item)))];
    if (servers.length === 0) continue;
    const key = alias.toLowerCase();
    const existing = byAlias.get(key);
    if (existing) existing.servers = [...new Set([...existing.servers, ...servers])];
    else {
      const entry = { ...group, alias, servers };
      byAlias.set(key, entry);
      out.push(entry);
    }
  }
  return out;
}

export function buildCategoryGroups(records, descriptors = []) {
  const byConnectorId = new Map(
    (Array.isArray(descriptors) ? descriptors : [])
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => [item.id, item]),
  );
  const byAlias = new Map();
  for (const record of records) {
    if (!record || record.enabled === false) continue;
    const descriptor = byConnectorId.get(record.connectorId);
    const category = String(descriptor?.category ?? '').trim();
    if (!category) continue;
    const alias = category.startsWith('@') ? category : '@' + category;
    const key = alias.toLowerCase();
    if (!byAlias.has(key)) byAlias.set(key, { alias, label: category, servers: [] });
    const entry = byAlias.get(key);
    if (!entry.servers.includes(record.serverName)) entry.servers.push(record.serverName);
  }
  return [...byAlias.values()];
}

/**
 * 解析一条 /mcp 输入。
 *
 * 只有首个 token 未被引号包裹时才当作子命令：/mcp drop 撤销全部可见激活，
 * /mcp "drop" 激活名为 drop 的连接。
 */
export function parseSlashInput(rawInput) {
  // The Host strips the command name; rawInput is only its argument tail.
  const cleaned = String(rawInput ?? '').trim();
  if (/^\/mcp(?=\s|$)/i.test(cleaned)) throw new Error('unexpected command prefix');
  if (/^(?:add|drop)\s*[,，]/i.test(cleaned)) throw new Error('empty selector');
  const tokens = tokenizeSelectors(cleaned);
  if (tokens.some(({ value }) => /^(?:server:|group:|@)\s*$/i.test(value))) throw new Error('empty selector');
  if (tokens.length === 0) return { action: 'list', targets: [] };
  const dropHead = !tokens[0].quoted && tokens[0].value.toLowerCase() === 'drop';
  // 未加引号的 `--` 前缀 token 只允许是标志本身：token 0，或紧跟 `drop` 的 token 1。
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.quoted || !token.value.startsWith('--')) continue;
    const isSubFlag = token.value.toLowerCase() === '--sub';
    const flagPosition = (index === 0) || (index === 1 && dropHead);
    if (!isSubFlag || !flagPosition) throw new Error('invalid option token');
  }
  const isSubFlag = (token) => Boolean(token) && !token.quoted && token.value.toLowerCase() === '--sub';
  const readSubSessionId = (index) => {
    const token = tokens[index];
    // 缺失、未加引号且以 `--` 开头（含重复 `--sub`）都按缺参处理。
    if (!token || (!token.quoted && token.value.startsWith('--'))) throw new Error('missing --sub sessionId');
    const decoded = typeof token.raw === 'string' ? token.raw : token.value;
    if (!validStrictSessionId(decoded)) throw new Error('invalid --sub sessionId');
    return decoded;
  };
  if (isSubFlag(tokens[0])) {
    const subSessionId = readSubSessionId(1);
    const targets = tokens.slice(2);
    if (targets.length === 0) {
      const error = new Error('missing target');
      error.code = 'MISSING_SUB_TARGET';
      throw error;
    }
    return { action: 'activate', targets, subSessionId };
  }
  const [head, ...rest] = tokens;
  const keyword = head.quoted ? '' : head.value.toLowerCase();
  if (keyword === 'drop') {
    if (isSubFlag(rest[0])) {
      const subSessionId = readSubSessionId(2);
      return { action: 'drop', targets: rest.slice(2), subSessionId };
    }
    if (rest.length === 0 && !/^drop\s*$/i.test(cleaned)) throw new Error('empty selector');
    return { action: 'drop', targets: rest };
  }
  if (keyword === 'add') return { action: 'activate', targets: rest };
  return { action: 'activate', targets: tokens };
}

const INACCESSIBLE_RECORD = Object.freeze({});

/**
 * 与 session-injection 的 recordForPublicName 保持同一归属规则：
 * 最长 serverName 前缀、歧义（含 allowlist 记录）或非法/遗留记录不可归属。
 */
function recordOwnerResolver(rows) {
  const list = Array.isArray(rows) ? rows : null;
  return (name) => {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    if (!list || !list.every((row) => typeof row?.serverName === 'string' && row.serverName)) {
      return INACCESSIBLE_RECORD;
    }
    const matches = [];
    for (const record of list) {
      const exact = name.startsWith(`mcp__${record.serverName}__`);
      if (!HOST_SERVER_NAME_PATTERN.test(record.serverName)) {
        let blocked = exact;
        if (!blocked) {
          try {
            blocked = name.startsWith(blockedServerPrefix(record.serverName));
          } catch {
            blocked = true;
          }
        }
        if (blocked) return INACCESSIBLE_RECORD;
      } else if (exact) {
        matches.push(record);
      }
    }
    if (matches.length > 1 && matches.some(requiresSessionAllowlist)) return INACCESSIBLE_RECORD;
    return matches.sort((a, b) => b.serverName.length - a.serverName.length)[0] ?? null;
  };
}

function activeByName(status) {
  const map = new Map();
  for (const item of Array.isArray(status?.active) ? status.active : []) {
    if (typeof item?.publicName === 'string' && typeof item?.connectionKey === 'string') {
      map.set(item.publicName, item);
    }
  }
  return map;
}

function toolsByConnection(records, visibleRecords, observedNames, isToolAllowed) {
  const map = new Map();
  const visibleKeys = new Set(visibleRecords.map((record) => record.key));
  for (const name of observedNames) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) continue;
    const record = records
      .filter((item) => name.startsWith('mcp__' + item.serverName + '__'))
      .sort((a, b) => b.serverName.length - a.serverName.length)[0];
    if (!record || !visibleKeys.has(record.key) || !isToolAllowed(name, record)) continue;
    if (!map.has(record.key)) map.set(record.key, []);
    map.get(record.key).push(name);
  }
  return map;
}

function countActiveByKey(status) {
  const counts = new Map();
  for (const item of status?.active ?? []) {
    counts.set(item.connectionKey, (counts.get(item.connectionKey) ?? 0) + 1);
  }
  return counts;
}

/** Register Host /mcp command reusing sessionInjection visibility & governance. */
export function registerSlashMcp(ctx, {
  getRecords,
  getDescriptors = () => [],
  getDomainGroups,
  sessionInjection,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  getLiveAgents = () => null,
  workspaceIdForAgent = () => undefined,
  logger,
  t = tZh,
} = {}) {
  if (typeof ctx?.inject !== 'function' || !sessionInjection) return () => {};

  const resolveGroups = (visibleRecords) => {
    const custom = typeof getDomainGroups === 'function' ? getDomainGroups(visibleRecords) : null;
    const groups = Array.isArray(custom) && custom.length > 0
      ? custom
      : buildCategoryGroups(visibleRecords, getDescriptors());
    return restrictGroupsToRecords(groups, visibleRecords);
  };

  const safeObserved = () => {
    try {
      return readHostToolNames(ctx.tools, { t });
    } catch (error) {
      logger?.warn?.('slash-mcp read tools failed: ' + error.message);
      return null;
    }
  };

  const targetErrorMessage = (sessionId) => t(
    '目标子会话不存在、不可访问或不是当前会话的直属 subagent（仅接受精确 sessionId）：{sessionId}',
    { sessionId },
  );
  const environmentErrorMessage = () => t('当前 Host 的 Agent 会话服务不可用，无法定位子会话');
  const rebuiltErrorMessage = () => t('目标子会话实例已重建，已停止后续写入；请先查看子会话状态，已写入部分禁止整条重放');
  const subReminder = (sessionId) => t(
    '从子会话 {sessionId} 的下一次模型推理边界生效；已有激活不续期；最终可调用性仍受子会话自身 Host 工具限制（含 toolFilter）约束。',
    { sessionId },
  );

  const liveAgentsService = () => {
    try {
      const agents = getLiveAgents?.();
      if (!agents || typeof agents.list !== 'function') return null;
      return agents;
    } catch {
      return null;
    }
  };

  const INVALID_VALUE = Symbol('invalid-value');
  const safeRead = (object, key) => {
    if (object === null || object === undefined) return undefined;
    try {
      return object[key];
    } catch {
      return INVALID_VALUE;
    }
  };

  /** 读取并校验 Agent 的 id/session/header 身份；任何 getter 异常都 fail-closed 返回 null。 */
  const readAgentShape = (agent) => {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return null;
    const id = safeRead(agent, 'id');
    if (id === INVALID_VALUE || !validStrictSessionId(id)) return null;
    const session = safeRead(agent, 'session');
    if (session === INVALID_VALUE) return null;
    if (session !== undefined && session !== null && typeof session !== 'object') return null;
    if (session !== undefined && session !== null) {
      const sessionId = safeRead(session, 'id');
      if (sessionId === INVALID_VALUE) return null;
      if (sessionId !== undefined && sessionId !== id) return null;
    }
    const header = session === undefined || session === null ? undefined : safeRead(session, 'header');
    if (header === INVALID_VALUE || !header || typeof header !== 'object') return null;
    const headerId = safeRead(header, 'id');
    if (headerId === INVALID_VALUE || headerId !== id) return null;
    const origin = safeRead(header, 'origin');
    if (origin === INVALID_VALUE) return null;
    const parentSession = safeRead(header, 'parentSession');
    if (parentSession === INVALID_VALUE) return null;
    return { id, header, origin, parentSession };
  };

  /** 工作区 ID：缺失/异常/纯空白/首尾空白一律 fail-closed。 */
  const workspaceOf = (agent) => {
    if (typeof workspaceIdForAgent !== 'function') return { ok: false, environment: true };
    let value;
    try {
      value = workspaceIdForAgent(agent);
    } catch {
      return { ok: false, environment: false };
    }
    if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0 || value !== value.trim()) {
      return { ok: false, environment: false };
    }
    return { ok: true, value };
  };

  /**
   * 来源资格：必须是非空合法 id、header 有效、主会话（禁止 subagent 或带 parentSession 的子会话转授）、
   * 工作区有效。异常 getter 统一 fail-closed。
   */
  const readSourceIdentity = (source) => {
    const shape = readAgentShape(source);
    if (!shape) return { ok: false, code: 'target' };
    if (shape.origin === 'subagent') return { ok: false, code: 'target' };
    const parent = shape.parentSession;
    if (parent !== undefined && parent !== null && parent !== '') return { ok: false, code: 'target' };
    const workspace = workspaceOf(source);
    if (!workspace.ok) return { ok: false, code: workspace.environment ? 'environment' : 'target' };
    return { ok: true, id: shape.id, workspace: workspace.value };
  };

  const liveSnapshot = () => {
    const agents = liveAgentsService();
    if (!agents) return { ok: false };
    let list;
    try {
      list = agents.list();
    } catch {
      return { ok: false };
    }
    if (!Array.isArray(list)) return { ok: false };
    return { ok: true, agents, list };
  };

  const listIncludes = (list, agent) => {
    try {
      for (const item of list) if (item === agent) return true;
      return false;
    } catch {
      return false;
    }
  };

  const getLive = (agents, id) => {
    if (typeof agents.get !== 'function') return { ok: true, skipped: true };
    try {
      return { ok: true, value: agents.get(id) };
    } catch {
      return { ok: false };
    }
  };

  const findLiveTarget = (list, sessionId) => {
    try {
      for (const item of list) {
        let id;
        try {
          id = item?.id;
        } catch {
          return { error: true };
        }
        if (id === sessionId) return { target: item };
      }
      return {};
    } catch {
      return { error: true };
    }
  };

  /** G0–G5：预检来源与目标。失败只返回统一文案，不读 observed、不写状态。 */
  const resolveSubTarget = (source, sessionId) => {
    if (!validStrictSessionId(sessionId)) {
      return { ok: false, text: targetErrorMessage(sessionId) };
    }
    const sourceInfo = readSourceIdentity(source);
    if (!sourceInfo.ok) {
      return {
        ok: false,
        text: sourceInfo.code === 'environment' ? environmentErrorMessage() : targetErrorMessage(sessionId),
      };
    }
    const live = liveSnapshot();
    if (!live.ok) return { ok: false, text: environmentErrorMessage() };
    if (!listIncludes(live.list, source)) return { ok: false, text: targetErrorMessage(sessionId) };
    const sourceLive = getLive(live.agents, sourceInfo.id);
    if (!sourceLive.ok || (!sourceLive.skipped && sourceLive.value !== source)) {
      return { ok: false, text: targetErrorMessage(sessionId) };
    }
    const found = findLiveTarget(live.list, sessionId);
    if (found.error || !found.target) return { ok: false, text: targetErrorMessage(sessionId) };
    const target = found.target;
    if (target === source) return { ok: false, text: targetErrorMessage(sessionId) };
    const targetShape = readAgentShape(target);
    if (!targetShape || targetShape.id !== sessionId || targetShape.id === sourceInfo.id) {
      return { ok: false, text: targetErrorMessage(sessionId) };
    }
    if (targetShape.origin !== 'subagent' || targetShape.parentSession !== sourceInfo.id) {
      return { ok: false, text: targetErrorMessage(sessionId) };
    }
    const targetWorkspace = workspaceOf(target);
    if (!targetWorkspace.ok) {
      return {
        ok: false,
        text: targetWorkspace.environment ? environmentErrorMessage() : targetErrorMessage(sessionId),
      };
    }
    if (targetWorkspace.value !== sourceInfo.workspace) {
      return { ok: false, text: targetErrorMessage(sessionId) };
    }
    const targetLive = getLive(live.agents, sessionId);
    if (!targetLive.ok || (!targetLive.skipped && targetLive.value !== target)) {
      return { ok: false, text: targetErrorMessage(sessionId) };
    }
    return { ok: true, target };
  };

  /**
   * G6：写前/写后复核同一实例对象、双方仍 live、主会话资格、header/工作区不变。
   * 任何身份异常都返回 fail-closed 原因与固定文案（不提示重新执行整条命令）。
   */
  const recheckSubTarget = (source, sessionId, target) => {
    const fail = (reason) => ({ ok: false, reason, text: rebuiltErrorMessage() });
    const live = liveSnapshot();
    if (!live.ok) return { ok: false, reason: '环境不可用', text: environmentErrorMessage() };
    const sourceInfo = readSourceIdentity(source);
    if (!sourceInfo.ok) return fail('来源会话身份已变化');
    if (!listIncludes(live.list, source)) return fail('来源会话已不在运行');
    const sourceLive = getLive(live.agents, sourceInfo.id);
    if (!sourceLive.ok || (!sourceLive.skipped && sourceLive.value !== source)) {
      return fail('来源会话实例已变化');
    }
    const found = findLiveTarget(live.list, sessionId);
    if (found.error || !found.target || found.target !== target) return fail('目标子会话实例已重建');
    const targetLive = getLive(live.agents, sessionId);
    if (!targetLive.ok || (!targetLive.skipped && targetLive.value !== target)) {
      return fail('目标子会话实例已重建');
    }
    if (target === source) return fail('目标子会话实例已重建');
    const targetShape = readAgentShape(target);
    if (!targetShape || targetShape.id !== sessionId || targetShape.id === sourceInfo.id) {
      return fail('目标子会话身份已变化');
    }
    if (targetShape.origin !== 'subagent' || targetShape.parentSession !== sourceInfo.id) {
      return fail('目标子会话归属已变化');
    }
    const targetWorkspace = workspaceOf(target);
    if (!targetWorkspace.ok || targetWorkspace.value !== sourceInfo.workspace) {
      return fail('目标子会话工作区已变化');
    }
    return { ok: true };
  };

  const serverCountItem = (server, count) => t('{server}({count}工具)', { server, count });

  /** 报告用错误原因：单行、截断、去掉可能的凭据与绝对路径，避免原样泄漏。 */
  const safeReason = (error) => {
    let text = '';
    try {
      text = typeof error === 'string' ? error : String(error?.message ?? error ?? '');
    } catch {
      text = '';
    }
    text = text
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\b\s*[=:]\s*[^\s,;]+/gi, '$1=[已脱敏]')
      .replace(/(?:[A-Za-z]:\\|\/)[^\s'"`]+/g, '[路径已脱敏]')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return t('未知原因');
    return text.length > 120 ? text.slice(0, 117) + '...' : text;
  };

  const isRevisionConflict = (error) => {
    let message = '';
    try {
      message = String(error?.message ?? '');
    } catch {
      message = '';
    }
    return /会话工具状态已变化|expectedRevision|revision/i.test(message);
  };

  const toolNamesText = (names) => (Array.isArray(names) && names.length > 0 ? names.join('，') : '-');

  /**
   * 写前来源资格重检：来源当前有效对、未过期、实时可见性与治理允许。
   * 返回 null 表示仍可写；否则返回脱敏原因。
   */
  const sourceWriteProblem = (source, target, sourceStatus, item, owner) => {
    if (!sourceStatus || !Array.isArray(sourceStatus.active)) return t('来源会话状态不可读');
    const active = activeByName(sourceStatus);
    const now = Date.now();
    for (const name of item.newNames) {
      const entry = active.get(name);
      if (!entry || entry.connectionKey !== item.connectionKey) return t('来源会话已不再持有该工具授权');
      if (typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
        return t('来源会话授权已过期');
      }
      const record = item.record;
      if (!record || record.enabled === false) return t('来源连接已停用');
      if (requiresSessionAllowlist(record) || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
        return t('来源连接注入模式已变化');
      }
      let visibleSource;
      let visibleTarget;
      let allowed;
      try {
        visibleSource = isRecordVisible(record, source);
        visibleTarget = isRecordVisible(record, target);
        allowed = isToolAllowed(name, record);
      } catch {
        return t('来源资格检查异常');
      }
      if (!visibleSource) return t('来源会话不可见该连接');
      if (!visibleTarget) return t('目标子会话不可见该连接');
      if (!allowed) return t('治理策略已拒绝该工具');
      const found = owner(name);
      if (!found || found === INACCESSIBLE_RECORD || found.key !== record.key) return t('工具归属已变化');
    }
    return null;
  };

  /** 撤销写前资格重检：目标激活与来源持有成对、归属/治理/可见性仍有效且未过期。 */
  const dropWriteProblem = (source, target, sourceStatus, targetStatus, pairs, owner, recordsByKey) => {
    if (!sourceStatus || !Array.isArray(sourceStatus.active)) return t('来源会话状态不可读');
    if (!targetStatus || !Array.isArray(targetStatus.active)) return t('目标会话状态不可读');
    const sourceActive = activeByName(sourceStatus);
    const targetActive = activeByName(targetStatus);
    const now = Date.now();
    for (const pair of pairs) {
      const targetEntry = targetActive.get(pair.publicName);
      if (!targetEntry || targetEntry.connectionKey !== pair.connectionKey) return t('目标子会话激活已变化');
      const sourceEntry = sourceActive.get(pair.publicName);
      if (!sourceEntry || sourceEntry.connectionKey !== pair.connectionKey) return t('来源会话已不再持有该工具授权');
      if (typeof sourceEntry.expiresAt !== 'number' || !Number.isFinite(sourceEntry.expiresAt) || sourceEntry.expiresAt <= now) {
        return t('来源会话授权已过期');
      }
      const record = recordsByKey.get(pair.connectionKey);
      if (!record || record.enabled === false) return t('来源连接已停用');
      if (requiresSessionAllowlist(record) || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
        return t('连接注入模式已变化');
      }
      let visibleSource;
      let visibleTarget;
      let allowed;
      try {
        visibleSource = isRecordVisible(record, source);
        visibleTarget = isRecordVisible(record, target);
        allowed = isToolAllowed(pair.publicName, record);
      } catch {
        return t('撤销资格检查异常');
      }
      if (!visibleSource) return t('来源会话不可见该连接');
      if (!visibleTarget) return t('目标子会话不可见该连接');
      if (!allowed) return t('治理策略已拒绝该工具');
      const found = owner(pair.publicName);
      if (!found || found === INACCESSIBLE_RECORD || found.key !== record.key) return t('工具归属已变化');
    }
    return null;
  };

  /** 授予：/mcp --sub <sessionId> <selector...> */
  const grantToSub = (source, parsed, records) => {
    const sessionId = parsed.subSessionId;
    const resolved = resolveSubTarget(source, sessionId);
    if (!resolved.ok) return { kind: 'error', text: resolved.text };
    const target = resolved.target;

    const sourceVisible = records.filter((record) => record.enabled !== false && isRecordVisible(record, source));
    const sourceGroups = resolveGroups(sourceVisible);
    const plan = resolveSelectors(parsed.targets, { records: sourceVisible, groups: sourceGroups });
    const missing = [];
    const skippedAllowlist = [];
    const skippedAlways = [];
    const skippedInvisible = [];
    const skippedNoTools = [];
    const skippedGovernance = [];
    const skippedNotHeld = [];
    const candidates = [];
    for (const { label, record } of plan) {
      if (!record) {
        missing.push(label);
        continue;
      }
      if (requiresSessionAllowlist(record)) {
        skippedAllowlist.push(record.serverName);
        continue;
      }
      const mode = normalizeInjectionMode(record.injectionMode, { t });
      if (mode !== 'session') {
        skippedAlways.push(record.serverName);
        continue;
      }
      if (record.enabled === false || !isRecordVisible(record, target)) {
        skippedInvisible.push(record.serverName);
        continue;
      }
      candidates.push(record);
    }

    const buildSkipParts = (includeObserved) => {
      const parts = [];
      if (skippedAllowlist.length > 0) {
        parts.push(t('仅限指定会话使用，/mcp 无法激活：{servers}', { servers: skippedAllowlist.join(', ') }));
      }
      if (skippedAlways.length > 0) {
        parts.push(t('自动注入跳过：{servers}', { servers: skippedAlways.join(', ') }));
      }
      if (skippedInvisible.length > 0) {
        parts.push(skippedInvisible.map((server) => t('{server}(目标子会话不可见)', { server })).join(', '));
      }
      if (includeObserved && skippedNoTools.length > 0) {
        parts.push(skippedNoTools.map((server) => t('{server}(未观测到可用工具)', { server })).join(', '));
      }
      if (includeObserved && skippedGovernance.length > 0) {
        parts.push(skippedGovernance.map((server) => t('{server}(治理策略未允许)', { server })).join(', '));
      }
      if (includeObserved && skippedNotHeld.length > 0) {
        parts.push(skippedNotHeld.map((server) => t('{server}(当前会话未激活该连接的工具)', { server })).join(', '));
      }
      if (missing.length > 0) {
        parts.push(missing.map((label) => t('{target}(未找到连接)', { target: label })).join(', '));
      }
      return parts;
    };

    // P2 #9：没有可授予候选时直接返回未命中/跳过提示，不得再读 observed/status。
    if (candidates.length === 0) {
      const parts = buildSkipParts(false);
      return { kind: 'error', text: parts.join(' | ') || t('无匹配连接') };
    }

    let observed;
    try {
      observed = readHostToolNames(ctx.tools, { t });
    } catch (error) {
      return { kind: 'error', text: t('读取宿主工具失败：{error}', { error: safeReason(error) }) };
    }
    const observedSet = new Set(observed);
    const owner = recordOwnerResolver(records);
    let sourceStatus;
    try {
      sourceStatus = sessionInjection.status(source);
    } catch (error) {
      return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: safeReason(error) }) };
    }
    if (!sourceStatus || !Array.isArray(sourceStatus.active)) {
      return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: t('会话状态缺少 active 列表') }) };
    }
    const sourceActive = activeByName(sourceStatus);

    const grants = [];
    for (const record of candidates) {
      const owned = observed.filter((name) => {
        const found = owner(name);
        return found && found !== INACCESSIBLE_RECORD && found.key === record.key;
      });
      const allowed = owned.filter((name) => isToolAllowed(name, record));
      if (owned.length === 0) {
        skippedNoTools.push(record.serverName);
        continue;
      }
      if (allowed.length === 0) {
        skippedGovernance.push(record.serverName);
        continue;
      }
      const held = allowed.filter((name) => {
        const active = sourceActive.get(name);
        return Boolean(active) && active.connectionKey === record.key && observedSet.has(name);
      });
      if (held.length === 0) {
        skippedNotHeld.push(record.serverName);
        continue;
      }
      grants.push({ record, names: [...new Set(held)].sort() });
    }

    const pendingItems = [];
    const alreadyItems = [];
    let targetStatus = null;
    if (grants.length > 0) {
      try {
        targetStatus = sessionInjection.status(target);
      } catch (error) {
        return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: safeReason(error) }) };
      }
      if (!targetStatus || !Array.isArray(targetStatus.active)) {
        return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: t('会话状态缺少 active 列表') }) };
      }
      for (const { record, names } of grants) {
        const targetActive = activeByName(targetStatus);
        const already = names.filter((name) => {
          const active = targetActive.get(name);
          return Boolean(active) && active.connectionKey === record.key;
        });
        const fresh = names.filter((name) => {
          const active = targetActive.get(name);
          return !active || active.connectionKey !== record.key;
        });
        if (fresh.length > 0) {
          pendingItems.push({ record, connectionKey: record.key, newNames: fresh, alreadyNames: already });
        }
        if (already.length > 0) alreadyItems.push({ server: record.serverName, count: already.length });
      }
    }

    const baseRevision = targetStatus?.revision ?? 0;
    const activated = [];
    const pendingSync = [];
    const syncUnknown = [];
    const conflicts = [];
    const prewriteFailed = [];
    const sourceChanged = [];
    const postCheckFailed = [];
    const notExecuted = [];
    let stopNote = null;
    let stopReason = '';
    let identityFailed = false;
    let writtenCount = 0;

    for (let index = 0; index < pendingItems.length; index += 1) {
      const item = pendingItems[index];
      const server = item.record.serverName;
      const markRestNotExecuted = () => {
        for (let rest = index + 1; rest < pendingItems.length; rest += 1) {
          notExecuted.push(pendingItems[rest].record.serverName);
        }
      };

      let st;
      try {
        st = sessionInjection.status(target);
      } catch (error) {
        const reason = t('读取会话 MCP 状态失败：{error}', { error: safeReason(error) });
        prewriteFailed.push({ server, reason });
        stopReason = reason;
        markRestNotExecuted();
        break;
      }
      if (st.revision !== baseRevision + writtenCount) {
        conflicts.push(server);
        stopReason = t('后续连接状态冲突');
        markRestNotExecuted();
        break;
      }

      let freshSourceStatus;
      try {
        freshSourceStatus = sessionInjection.status(source);
      } catch (error) {
        const reason = t('读取来源会话状态失败：{error}', { error: safeReason(error) });
        prewriteFailed.push({ server, reason });
        stopReason = reason;
        markRestNotExecuted();
        break;
      }
      const sourceProblem = sourceWriteProblem(source, target, freshSourceStatus, item, owner);
      if (sourceProblem) {
        sourceChanged.push({ server, reason: sourceProblem });
        stopReason = t('来源资格已变化：{reason}', { reason: sourceProblem });
        markRestNotExecuted();
        break;
      }

      // 紧贴写前：所有 status 读取之后重新核对同一实例身份、来源主会话资格与工作区。
      const recheck = recheckSubTarget(source, sessionId, target);
      if (!recheck.ok) {
        stopNote = recheck.text;
        stopReason = recheck.reason ?? t('目标实例已变化');
        notExecuted.push(server);
        markRestNotExecuted();
        break;
      }

      let res;
      try {
        res = sessionInjection.activate(target, {
          connectionKey: item.connectionKey,
          publicNames: item.newNames,
          ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
          expectedRevision: st.revision,
          confirmed: true,
        });
      } catch (error) {
        if (error?.mutationCommitted === true) {
          const revision = Number.isInteger(error.revision) ? error.revision : null;
          const reason = t('提交后异常，目标同步未确认');
          syncUnknown.push({ server, count: item.newNames.length, revision, names: item.newNames, reason });
          stopReason = reason;
          markRestNotExecuted();
          break;
        }
        if (isRevisionConflict(error)) {
          conflicts.push(server);
          stopReason = t('后续连接状态冲突');
        } else {
          const reason = safeReason(error);
          prewriteFailed.push({ server, reason });
          stopReason = t('写前失败：{reason}', { reason });
        }
        markRestNotExecuted();
        break;
      }

      writtenCount += 1;
      const sortedNew = [...item.newNames].sort();
      const activatedNames = Array.isArray(res?.activated) ? [...res.activated].sort() : null;
      const activatedOk = Array.isArray(activatedNames)
        && activatedNames.length === sortedNew.length
        && activatedNames.every((name, position) => name === sortedNew[position]);
      const revisionOk = res?.revision === st.revision + 1;
      const activeList = Array.isArray(res?.active) ? res.active : [];
      const activeOk = sortedNew.every((name) => {
        const entry = activeList.find((candidate) => candidate?.publicName === name);
        return Boolean(entry)
          && entry.connectionKey === item.connectionKey
          && typeof entry.expiresAt === 'number'
          && entry.expiresAt > Date.now();
      });
      const revision = Number.isInteger(res?.revision) ? res.revision : null;

      // 写后也必须复核 source/target 仍是同一实例。
      const postIdentity = recheckSubTarget(source, sessionId, target);
      if (!postIdentity.ok) {
        const reason = t('写后实例身份变化：{reason}', { reason: postIdentity.reason ?? t('实例已变化') });
        postCheckFailed.push({ server, count: item.newNames.length, revision, names: item.newNames, reason });
        stopReason = reason;
        markRestNotExecuted();
        break;
      }
      if (!activatedOk || !revisionOk || !activeOk) {
        const reason = t('返回状态复核异常');
        postCheckFailed.push({ server, count: item.newNames.length, revision, names: item.newNames, reason });
        stopReason = reason;
        markRestNotExecuted();
        break;
      }
      const entry = { server, count: item.newNames.length, revision: res.revision, names: item.newNames, reason: '' };
      if (res?.maskSync === 'synced') {
        activated.push(entry);
      } else if (res?.maskSync === 'pending') {
        pendingSync.push(entry);
      } else {
        const reason = res?.maskSync === 'failed' ? t('可见性掩码同步失败') : t('可见性掩码同步未确认');
        syncUnknown.push({ ...entry, reason });
        stopReason = reason;
        markRestNotExecuted();
        break;
      }
    }

    // 无需写入（仅已有项）时也必须复核实例身份。
    if (stopNote === null && pendingItems.length === 0 && grants.length > 0) {
      const recheck = recheckSubTarget(source, sessionId, target);
      if (!recheck.ok) {
        identityFailed = true;
        stopNote = recheck.text;
        stopReason = recheck.reason ?? t('目标实例已变化');
      }
    }

    const parts = [];
    if (activated.length > 0) {
      parts.push(t('已为子会话 {sessionId} 激活：{servers}', {
        sessionId,
        servers: activated.map((item) => serverCountItem(item.server, item.count)).join(', '),
      }));
    }
    if (pendingSync.length > 0) {
      parts.push(t('已写入子会话 {sessionId}（子会话可见性掩码同步待刷新，请勿重放）：{servers}', {
        sessionId,
        servers: pendingSync.map((item) => t('{server}({count}工具，revision={revision}，工具：{names})', {
          server: item.server,
          count: item.count,
          revision: String(item.revision ?? '?'),
          names: toolNamesText(item.names),
        })).join(', '),
      }));
    }
    if (alreadyItems.length > 0) {
      parts.push(t('子会话 {sessionId} 已激活（未续期）：{servers}', {
        sessionId,
        servers: alreadyItems.map((item) => serverCountItem(item.server, item.count)).join(', '),
      }));
    }
    parts.push(...buildSkipParts(true));
    if (conflicts.length > 0) {
      parts.push(conflicts.map((server) => t('{server}(状态冲突，未写入)', { server })).join(', '));
    }
    if (prewriteFailed.length > 0) {
      parts.push(prewriteFailed.map((item) => t('{server}(写前失败，未写入：{reason})', {
        server: item.server,
        reason: item.reason,
      })).join(', '));
    }
    if (sourceChanged.length > 0) {
      parts.push(sourceChanged.map((item) => t('{server}(来源资格已变化，未执行：{reason})', {
        server: item.server,
        reason: item.reason,
      })).join(', '));
    }
    if (syncUnknown.length > 0) {
      parts.push(syncUnknown.map((item) => t('{server}(已写入但目标同步未知，revision={revision}，请勿重放)', {
        server: item.server,
        revision: String(item.revision ?? '?'),
      })).join(', '));
    }
    if (postCheckFailed.length > 0) {
      parts.push(postCheckFailed.map((item) => t('{server}(已写入但状态复核异常，revision={revision}，请先查看子会话状态，禁止重放)', {
        server: item.server,
        revision: String(item.revision ?? '?'),
      })).join(', '));
    }
    if (notExecuted.length > 0) {
      parts.push(notExecuted.map((server) => t('{server}(未执行：状态已变化或前项异常)', { server })).join(', '));
    }

    const writtenItems = [...activated, ...pendingSync, ...syncUnknown, ...postCheckFailed];
    const hardFailure = conflicts.length + prewriteFailed.length + sourceChanged.length
      + syncUnknown.length + postCheckFailed.length + notExecuted.length > 0 || identityFailed;
    if (hardFailure && writtenItems.length > 0) {
      parts.push(t('已写入逐连接明细：{items}；已写入部分禁止整条重放', {
        items: writtenItems.map((item) => t('{server}({count}工具，revision={revision}，工具：{names}，原因：{reason})', {
          server: item.server,
          count: item.count,
          revision: String(item.revision ?? '?'),
          names: toolNamesText(item.names),
          reason: item.reason || stopReason || t('后续步骤中止'),
        })).join(', '),
      }));
    }
    if (stopNote) parts.push(stopNote);

    const effective = activated.length + pendingSync.length + alreadyItems.length + syncUnknown.length + postCheckFailed.length;
    if (effective > 0) parts.push(subReminder(sessionId));
    const text = parts.join(' | ') || t('无匹配连接');
    return { kind: hardFailure || effective === 0 ? 'error' : 'success', text };
  };

  /** 撤销：/mcp drop --sub <sessionId> [selector...]；空集绝不调用 deactivate。 */
  const dropFromSub = (source, parsed, records) => {
    const sessionId = parsed.subSessionId;
    const resolved = resolveSubTarget(source, sessionId);
    if (!resolved.ok) return { kind: 'error', text: resolved.text };
    const target = resolved.target;

    const missing = [];
    const skippedAllowlist = [];
    const skippedAlways = [];
    const skippedInvisible = [];
    let scopeKeys = null;
    if (parsed.targets.length > 0) {
      const sourceVisible = records.filter((record) => record.enabled !== false && isRecordVisible(record, source));
      const sourceGroups = resolveGroups(sourceVisible);
      const plan = resolveSelectors(parsed.targets, { records: sourceVisible, groups: sourceGroups });
      scopeKeys = new Set();
      for (const { label, record } of plan) {
        if (!record) {
          missing.push(label);
          continue;
        }
        if (requiresSessionAllowlist(record)) {
          skippedAllowlist.push(record.serverName);
          continue;
        }
        const mode = normalizeInjectionMode(record.injectionMode, { t });
        if (mode !== 'session') {
          skippedAlways.push(record.serverName);
          continue;
        }
        if (record.enabled === false || !isRecordVisible(record, target)) {
          skippedInvisible.push(record.serverName);
          continue;
        }
        scopeKeys.add(record.key);
      }
      // P2 #9：没有候选连接时直接返回未命中/跳过提示，不读 status/observed。
      if (scopeKeys.size === 0) {
        const parts = [t('没有可撤销的授权：目标子会话当前没有由当前会话持有、且双方可见可用的匹配激活')];
        if (skippedAllowlist.length > 0) {
          parts.push(t('仅限指定会话使用，/mcp 无法修改其名单：{servers}', { servers: skippedAllowlist.join(', ') }));
        }
        if (skippedAlways.length > 0) {
          parts.push(t('自动注入跳过：{servers}', { servers: skippedAlways.join(', ') }));
        }
        if (skippedInvisible.length > 0) {
          parts.push(skippedInvisible.map((server) => t('{server}(目标子会话不可见)', { server })).join(', '));
        }
        if (missing.length > 0) {
          parts.push(missing.map((label) => t('{target}(未找到连接)', { target: label })).join(', '));
        }
        return { kind: 'error', text: parts.join(' | ') };
      }
    }

    let targetBefore;
    let sourceBefore;
    try {
      targetBefore = sessionInjection.status(target);
    } catch (error) {
      return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: safeReason(error) }) };
    }
    try {
      sourceBefore = sessionInjection.status(source);
    } catch (error) {
      return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: safeReason(error) }) };
    }
    if (!targetBefore || !Array.isArray(targetBefore.active) || !sourceBefore || !Array.isArray(sourceBefore.active)) {
      return {
        kind: 'error',
        text: t('读取会话 MCP 状态失败：{error}', { error: t('会话状态缺少 active 列表，未执行') }),
      };
    }

    try {
      // observed 只作一致性校验/掩码证据；读取失败时整条命令不写。
      readHostToolNames(ctx.tools, { t });
    } catch (error) {
      return { kind: 'error', text: t('读取宿主工具失败：{error}', { error: safeReason(error) }) };
    }

    const recordsByKey = new Map(records.map((record) => [record.key, record]));
    const owner = recordOwnerResolver(records);
    const sourceActive = activeByName(sourceBefore);
    const targetActive = activeByName(targetBefore);
    const pairs = [];
    for (const entry of targetActive.values()) {
      const publicName = entry.publicName;
      const connectionKey = entry.connectionKey;
      if (scopeKeys && !scopeKeys.has(connectionKey)) continue;
      const record = recordsByKey.get(connectionKey);
      if (!record) continue;
      const owned = owner(publicName);
      if (!owned || owned === INACCESSIBLE_RECORD || owned.key !== connectionKey) continue;
      if (requiresSessionAllowlist(record)) continue;
      if (normalizeInjectionMode(record.injectionMode, { t }) !== 'session') continue;
      if (!isToolAllowed(publicName, record)) continue;
      if (record.enabled === false || !isRecordVisible(record, target)) continue;
      const held = sourceActive.get(publicName);
      if (!held || held.connectionKey !== connectionKey) continue;
      if (record.enabled === false || !isRecordVisible(record, source)) continue;
      pairs.push({ publicName, connectionKey, serverName: record.serverName });
    }
    const dropNames = [...new Set(pairs.map((pair) => pair.publicName))].sort();

    const skipParts = [];
    if (skippedAllowlist.length > 0) {
      skipParts.push(t('仅限指定会话使用，/mcp 无法修改其名单：{servers}', { servers: skippedAllowlist.join(', ') }));
    }
    if (skippedAlways.length > 0) {
      skipParts.push(t('自动注入跳过：{servers}', { servers: skippedAlways.join(', ') }));
    }
    if (skippedInvisible.length > 0) {
      skipParts.push(skippedInvisible.map((server) => t('{server}(目标子会话不可见)', { server })).join(', '));
    }
    if (missing.length > 0) {
      skipParts.push(missing.map((label) => t('{target}(未找到连接)', { target: label })).join(', '));
    }

    if (dropNames.length === 0) {
      const base = t('没有可撤销的授权：目标子会话当前没有由当前会话持有、且双方可见可用的匹配激活');
      return { kind: 'error', text: [base, ...skipParts].join(' | ') };
    }

    // 每次写前重读目标与来源状态，核对来源持有/未过期、目标成交集与版本未漂移。
    let targetNow;
    let sourceNow;
    try {
      targetNow = sessionInjection.status(target);
    } catch (error) {
      return {
        kind: 'error',
        text: [t('撤销前复核失败，未写入：{reason}', { reason: safeReason(error) }), ...skipParts].join(' | '),
      };
    }
    try {
      sourceNow = sessionInjection.status(source);
    } catch (error) {
      return {
        kind: 'error',
        text: [t('撤销前复核失败，未写入：{reason}', { reason: safeReason(error) }), ...skipParts].join(' | '),
      };
    }
    if (!targetNow || !Array.isArray(targetNow.active) || !sourceNow || !Array.isArray(sourceNow.active)) {
      return {
        kind: 'error',
        text: [t('撤销前复核失败，未写入：{reason}', { reason: t('会话状态缺少 active 列表') }), ...skipParts].join(' | '),
      };
    }
    if (targetNow.revision !== targetBefore.revision) {
      return {
        kind: 'error',
        text: [t('撤销状态冲突，未写入：{reason}', { reason: t('目标会话 revision 已变化') }), ...skipParts].join(' | '),
      };
    }
    const dropProblem = dropWriteProblem(source, target, sourceNow, targetNow, pairs, owner, recordsByKey);
    if (dropProblem) {
      return {
        kind: 'error',
        text: [t('撤销条件已变化，未写入：{reason}', { reason: dropProblem }), ...skipParts].join(' | '),
      };
    }
    // 紧贴 deactivate 之前（两份 status 之后）复核实例身份与来源主会话资格。
    const recheck = recheckSubTarget(source, sessionId, target);
    if (!recheck.ok) return { kind: 'error', text: [recheck.text, ...skipParts].join(' | ') };

    const counts = new Map();
    for (const pair of pairs) {
      const entry = counts.get(pair.connectionKey) ?? { server: pair.serverName, count: 0 };
      entry.count += 1;
      counts.set(pair.connectionKey, entry);
    }
    const serverList = [...counts.values()].map((item) => serverCountItem(item.server, item.count)).join(', ');

    let res;
    try {
      res = sessionInjection.deactivate(target, {
        expectedRevision: targetBefore.revision,
        publicNames: dropNames,
      });
    } catch (error) {
      if (error?.mutationCommitted === true) {
        const revision = Number.isInteger(error.revision) ? error.revision : null;
        return {
          kind: 'error',
          text: [
            t('子会话 {sessionId} 撤销已写入但目标同步未确认（revision={revision}，请勿重放）：{servers}；涉及工具：{names}', {
              sessionId,
              revision: String(revision ?? '?'),
              servers: serverList,
              names: toolNamesText(dropNames),
            }),
            ...skipParts,
          ].join(' | '),
        };
      }
      return {
        kind: 'error',
        text: [t('撤销子会话 {sessionId} 的激活失败（未写入）：{error}', { sessionId, error: safeReason(error) }), ...skipParts].join(' | '),
      };
    }

    // 写后实例身份复核
    const postIdentity = recheckSubTarget(source, sessionId, target);
    if (!postIdentity.ok) {
      const revision = Number.isInteger(res?.revision) ? res.revision : null;
      return {
        kind: 'error',
        text: [
          t('子会话 {sessionId} 撤销已写入但状态复核异常（revision={revision}，原因：{reason}），请先查看子会话状态，禁止重放', {
            sessionId,
            revision: String(revision ?? '?'),
            reason: postIdentity.reason ?? t('实例已变化'),
          }),
          ...skipParts,
        ].join(' | '),
      };
    }

    const revision = Number.isInteger(res?.revision) ? res.revision : null;
    let recheckError = null;
    if (!res || !Array.isArray(res.active)) {
      recheckError = t('子会话 {sessionId} 撤销已写入但状态复核异常（revision={revision}，原因：{reason}），请先查看子会话状态，禁止重放', {
        sessionId,
        revision: String(revision ?? '?'),
        reason: t('返回状态缺少 active 列表'),
      });
    } else {
      const stillActive = new Set(res.active.map((item) => item?.publicName));
      const removedFromActive = dropNames.every((name) => !stillActive.has(name));
      if (res.changed !== true || res.revision !== targetBefore.revision + 1 || !removedFromActive) {
        recheckError = t('子会话 {sessionId} 撤销已写入但状态复核异常（revision={revision}），请先查看子会话状态，禁止重放', {
          sessionId,
          revision: String(revision ?? '?'),
        });
      }
    }
    let after = null;
    if (!recheckError) {
      try {
        after = sessionInjection.status(target);
        if (!after || !Array.isArray(after.active)) {
          recheckError = t('子会话 {sessionId} 撤销已写入但状态复核异常（revision={revision}，原因：{reason}），请先查看子会话状态，禁止重放', {
            sessionId,
            revision: String(revision ?? '?'),
            reason: t('复读状态缺少 active 列表'),
          });
        } else {
          const afterNames = new Set(after.active.map((item) => item?.publicName));
          if (after.revision !== targetBefore.revision + 1 || dropNames.some((name) => afterNames.has(name))) {
            recheckError = t('子会话 {sessionId} 撤销已写入但状态复核异常（revision={revision}），请先查看子会话状态，禁止重放', {
              sessionId,
              revision: String(Number.isInteger(after.revision) ? after.revision : revision ?? '?'),
            });
          }
        }
      } catch (error) {
        recheckError = t('子会话 {sessionId} 撤销已写入但状态复核异常（revision={revision}），请先查看子会话状态，禁止重放', {
          sessionId,
          revision: String(revision ?? '?'),
        });
      }
    }
    if (recheckError) {
      return { kind: 'error', text: [recheckError, ...skipParts].join(' | ') };
    }

    const isKnownSync = (value) => value === 'synced' || value === 'pending';
    const reportedSync = res.maskSync;
    const latestSync = after.maskSync;
    if (!isKnownSync(reportedSync) || !isKnownSync(latestSync)) {
      const reason = reportedSync === 'failed' || latestSync === 'failed'
        ? t('可见性掩码同步失败')
        : t('可见性掩码同步未确认');
      return {
        kind: 'error',
        text: [
          t('子会话 {sessionId} 撤销已写入但目标同步未确认（revision={revision}，请勿重放）：{servers}；涉及工具：{names}；原因：{reason}', {
            sessionId,
            revision: String(revision ?? '?'),
            servers: serverList,
            names: toolNamesText(dropNames),
            reason,
          }),
          ...skipParts,
        ].join(' | '),
      };
    }

    const pending = reportedSync === 'pending' || latestSync === 'pending';
    const parts = [t('已撤销子会话 {sessionId} 的激活：{servers}', { sessionId, servers: serverList })];
    if (pending) {
      parts.push(t('子会话 {sessionId} 撤销已写入（revision={revision}，工具：{names}），可见性掩码同步待刷新，请勿重放', {
        sessionId,
        revision: String(revision ?? '?'),
        names: toolNamesText(dropNames),
      }));
    }
    parts.push(...skipParts);
    parts.push(subReminder(sessionId));
    return { kind: 'success', text: parts.join(' | ') };
  };

  let disposeInjection = null;
  try {
    disposeInjection = ctx.inject(['commands'], (scope) => {
      if (typeof scope?.commands?.register !== 'function') return;
      const registerCommand = () => scope.commands.register({
        name: 'mcp',
        description: t('查看、激活或撤销当前会话 MCP 工具。用法：/mcp | /mcp add <server:<名称>|group:<别名>|@<别名>...> | /mcp drop [目标...] | /mcp --sub <sessionId> <目标...> | /mcp drop --sub <sessionId> [目标...]。裸名依次按 serverName、连接 key、分组别名解析，建议使用显式前缀；server:/group:/@ 由用户授权该连接或分组中已观测且策略允许的全部工具（不同于模型按精确 publicName 激活）。--sub 只能写精确 sessionId，只向当前会话的直属子会话授予自己当前有效持有的工具子集，不继承 session-allowlist/always，从子会话下一次模型推理边界生效'),
        input: { hint: '[<server:<name>|@group...>|add <target...>|drop [target...]|<--sub <sessionId> <target...>>|drop --sub <sessionId> [target...]]' },
        handler: async ({ rawInput, agent } = {}) => {
          if (!agent) return { kind: 'error', text: t('缺少当前会话 Agent 上下文，无法执行 /mcp') };
          let parsed;
          try {
            parsed = parseSlashInput(rawInput);
          } catch (error) {
            if (error?.code === 'MISSING_SUB_TARGET') {
              return { kind: 'error', text: t('未指定目标：请在 --sub <sessionId> 后给出 server:<名称> 或 @分组') };
            }
            return { kind: 'error', text: t('无效的目标选择器，请检查引号和目标名称') };
          }
          const records = [...(getRecords?.() ?? [])];
          // 唯一的目标集合：列表、激活、定向撤销都只认它。
          const enabledVisible = records.filter((record) => record.enabled !== false && isRecordVisible(record, agent));
          const groups = resolveGroups(enabledVisible);

          if (parsed.subSessionId !== undefined) {
            return parsed.action === 'drop'
              ? dropFromSub(agent, parsed, records)
              : grantToSub(agent, parsed, records);
          }

          if (parsed.action === 'list') {
            let st;
            try {
              st = sessionInjection.status(agent);
            } catch (error) {
              return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: error.message }) };
            }
            const toolMap = toolsByConnection(records, enabledVisible, safeObserved() ?? [], isToolAllowed);
            const activeByKey = countActiveByKey(st);
            const lines = enabledVisible.map((record) => {
              const mode = normalizeInjectionMode(record.injectionMode, { t });
              const total = (toolMap.get(record.key) ?? []).length;
              const active = activeByKey.get(record.key) ?? 0;
              const tag = mode === 'session-allowlist'
                ? t('[指定会话可用]')
                : mode !== 'session'
                ? t('[自动注入]')
                : active > 0
                  ? t('[会话·已开 {active}/{total}]', { active, total })
                  : t('[会话·未开]');
              const aliasSuffix = record.name && record.name !== record.serverName ? ' (' + record.name + ')' : '';
              return '  ' + tag + ' ' + formatSelector('server:' + record.serverName) + aliasSuffix;
            });
            const sections = [];
            if (groups.length > 0) {
              sections.push(t('可用分组（{count}）：', { count: groups.length }));
              for (const group of groups) {
                const servers = group.servers.map((server) => formatSelector('server:' + server));
                sections.push('  ' + formatSelector(group.alias) + '：' + servers.join(', '));
              }
            }
            sections.push(t('已启用连接（{count}）：', { count: enabledVisible.length }));
            sections.push(...(lines.length ? lines : ['  ' + t('（暂无已启用连接）')]));
            sections.push(t('提示：选择器可原样输入；server: 前缀用于和 add/drop 子命令同名的连接；裸名依次按 serverName、连接 key、分组别名解析（同名时先命中的一项生效），含空格的选择器带引号即可'));
            if (enabledVisible.some((record) => record.injectionMode === 'session-allowlist')) {
              sections.push(t('指定会话可用连接由“已安装”面板管理会话名单，/mcp 不能激活或修改名单'));
            }
            return { kind: 'success', text: sections.join('\n') };
          }

          if (parsed.action === 'drop' && parsed.targets.length === 0) {
            try {
              const prevStatus = sessionInjection.status(agent);
              const res = sessionInjection.deactivate(agent, { expectedRevision: prevStatus.revision });
              const left = Number(res.activeCount) || 0;
              if (!res.changed) {
                return { kind: 'success', text: t('当前会话在此工作区没有已激活的 MCP 工具') };
              }
              const deactivated = Math.max(0, (Number(prevStatus?.activeCount) || 0) - left);
              const retainedAlways = enabledVisible.filter((record) => normalizeInjectionMode(record.injectionMode, { t }) === 'always');
              const retainedAllowlist = enabledVisible.filter((record) => record.injectionMode === 'session-allowlist');
              const parts = [
                t('已撤销当前会话在此工作区可见的 MCP 工具激活（本次撤销 {deactivated} 个，剩余 {left} 个）', { deactivated, left }),
              ];
              if (retainedAlways.length > 0) {
                parts.push(t('未受影响：{count} 个自动注入（always）连接', { count: retainedAlways.length }));
              }
              if (retainedAllowlist.length > 0) {
                parts.push(t('未受影响：{count} 个指定会话可用连接（名单由“已安装”面板管理）', { count: retainedAllowlist.length }));
              }
              return { kind: 'success', text: parts.join(' | ') };
            } catch (error) {
              return { kind: 'error', text: t('撤销会话 MCP 工具失败：{error}', { error: error.message }) };
            }
          }

          if (parsed.targets.length === 0) {
            return { kind: 'error', text: t('未指定目标：请在 /mcp add 后给出 server:<名称> 或 @分组') };
          }
          const plan = resolveSelectors(parsed.targets, { records: enabledVisible, groups });

          if (parsed.action === 'drop') {
            const dropped = [];
            const notActive = [];
            const autoKept = [];
            const allowlistKept = [];
            const failed = [];
            for (const { label, record } of plan) {
              if (!record) {
                failed.push(t('{target}(未找到连接)', { target: label }));
                continue;
              }
              const mode = normalizeInjectionMode(record.injectionMode, { t });
              if (mode === 'session-allowlist') {
                allowlistKept.push(record.serverName);
                continue;
              }
              try {
                const res = sessionInjection.deactivate(agent, {
                  expectedRevision: sessionInjection.status(agent).revision,
                  connectionKey: record.key,
                });
                if (res.changed) dropped.push(record.serverName);
                else if (mode === 'always') autoKept.push(record.serverName);
                else notActive.push(record.serverName);
              } catch (error) {
                failed.push(label + '(' + (error?.message ?? String(error)) + ')');
              }
            }
            let left = 0;
            try { left = sessionInjection.status(agent).activeCount; } catch {}
            const parts = [
              dropped.length && t('已撤销当前会话 MCP 激活：{servers}（剩余 {left} 个工具）', { servers: dropped.join(', '), left }),
              autoKept.length && t('自动注入（always）不受 /mcp drop 影响：{servers}', { servers: autoKept.join(', ') }),
              allowlistKept.length && t('指定会话可用连接不受 /mcp drop 影响：{servers}', { servers: allowlistKept.join(', ') }),
              notActive.length && t('未激活跳过：{servers}', { servers: notActive.join(', ') }),
              failed.length && t('失败：{items}', { items: failed.join(', ') }),
            ].filter(Boolean);
            return {
              kind: dropped.length === 0 && failed.length > 0 ? 'error' : 'success',
              text: parts.join(' | ') || t('无匹配操作'),
            };
          }

          let observed;
          try {
            observed = readHostToolNames(ctx.tools, { t });
          } catch (error) {
            return { kind: 'error', text: t('读取宿主工具失败：{error}', { error: error.message }) };
          }
          const toolMap = toolsByConnection(records, enabledVisible, observed, isToolAllowed);
          const activated = [];
          const skippedAlways = [];
          const skippedAllowlist = [];
          const failed = [];

          for (const { label, record } of plan) {
            if (!record) {
              failed.push(t('{target}(未找到连接)', { target: label }));
              continue;
            }
            const mode = normalizeInjectionMode(record.injectionMode, { t });
            if (mode === 'session-allowlist') {
              skippedAllowlist.push(record.serverName);
              continue;
            }
            if (mode !== 'session') {
              skippedAlways.push(record.serverName);
              continue;
            }
            const publicNames = toolMap.get(record.key) ?? [];
            if (publicNames.length === 0) {
              failed.push(t('{target}(未观测到可用工具)', { target: label }));
              continue;
            }
            try {
              sessionInjection.activate(agent, {
                connectionKey: record.key,
                publicNames,
                ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
                expectedRevision: sessionInjection.status(agent).revision,
                confirmed: true,
              });
              activated.push(t('{server}({count}工具)', { server: record.serverName, count: publicNames.length }));
            } catch (error) {
              failed.push(label + '(' + (error?.message ?? String(error)) + ')');
            }
          }

          const parts = [
            activated.length && t('已为当前会话激活：{servers}', { servers: activated.join(', ') }),
            skippedAlways.length && t('自动注入跳过：{servers}', { servers: skippedAlways.join(', ') }),
            skippedAllowlist.length && t('仅限指定会话使用，/mcp 无法激活：{servers}', { servers: skippedAllowlist.join(', ') }),
            failed.length && t('未激活/失败：{items}', { items: failed.join(', ') }),
          ].filter(Boolean);
          return {
            kind: activated.length === 0 && skippedAlways.length === 0
              && (failed.length > 0 || skippedAllowlist.length > 0) ? 'error' : 'success',
            text: parts.join(' | ') || t('无匹配连接'),
          };
        },
      });
      if (typeof scope.effect === 'function') scope.effect(registerCommand, 'mcp-connector: /mcp');
      else return registerCommand();
    });
  } catch (error) {
    logger?.warn?.('mcp-connector /mcp command not mounted: ' + error.message);
  }

  return () => {
    if (typeof disposeInjection === 'function') disposeInjection();
  };
}
