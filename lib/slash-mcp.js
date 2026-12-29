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
 *   /mcp stop <selector>...             停止选中连接并释放其进程（休眠，可再唤醒）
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
import { sanitizeErrorMessage } from './lazy-spawn.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';

import { formatSelector, buildSlashCatalogPayload, aliasesForGroup } from './slash-targets.js';
import { conflictingServerNames, toolPrefixConflicts } from './tool-ownership.js';
import { createSessionGrantCore } from './session-grant-core.js';
export { formatSelector, buildCategoryGroups } from './slash-targets.js';

const tZh = createTranslator(DEFAULT_LOCALE);
// Fixed by assembly: /mcp add is always the legacy manual whole-connection flow.
const manualGrantCore = createSessionGrantCore({ policy: 'manual' });

const SERVER_SELECTOR = /^server:(.*)$/i;
const GROUP_SELECTOR = /^group:(.*)$/i;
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
      tokens.push({ value: trimmed, quoted });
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
    if (!group?.alias) continue;
    for (const name of aliasesForGroup(group)) {
      const alias = name.trim().toLowerCase();
      map.set(alias, [...new Set([...(map.get(alias) ?? []), ...(group.servers ?? [])])]);
    }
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
  const conflicts = conflictingServerNames(records);
  const targets = records.filter(r => !conflicts.has(r.serverName.trim()));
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
    if (!servers.length) {
      plan.push({ label: alias.startsWith('@') ? alias : '@' + alias, record: null, emptyGroup: true });
    }
    for (const item of servers) {
      const name = String(item ?? '').trim();
      if (!name) continue;
      push(name, targets.find(record => record.serverName === name) ?? null);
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
  if (/^(?:add|drop|stop)\s*[,，]/i.test(cleaned)) throw new Error('empty selector');
  const tokens = tokenizeSelectors(cleaned);
  if (tokens.some(({ value }) => /^(?:server:|group:|@)\s*$/i.test(value))) throw new Error('empty selector');
  if (tokens.length === 0) return { action: 'list', targets: [] };
  const [head, ...rest] = tokens;
  const keyword = head.quoted ? '' : head.value.toLowerCase();
  if (keyword === 'drop') {
    if (rest.length === 0 && !/^drop\s*$/i.test(cleaned)) throw new Error('empty selector');
    return { action: 'drop', targets: rest };
  }
  if (keyword === 'add') return { action: 'activate', targets: rest };
  if (keyword === 'stop') return { action: 'stop', targets: rest };
  return { action: 'activate', targets: tokens };
}

function toolsByConnection(records, visibleRecords, observedNames, isToolAllowed) {
  const map = new Map();
  const visibleKeys = new Set(visibleRecords.map((record) => record.key));
  for (const name of observedNames) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) continue;
    const record = visibleRecords.find(item => !toolPrefixConflicts(item, name, records));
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
  cachedToolsForRecord,
  sessionInjection,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  logger,
  t = tZh,
  ensureWoken = null,
  stopConnection = null,
  getLifecycleStatus = null,
  onConsumersChanged = null,
  resolveSessionAgent = null,
} = {}) {
  if (typeof ctx?.inject !== 'function' || !sessionInjection) return () => {};

  const safeObserved = () => {
    try {
      return readHostToolNames(ctx.tools, { t });
    } catch (error) {
      logger?.warn?.('slash-mcp read tools failed: ' + (sanitizeErrorMessage(error) || 'unknown'));
      return null;
    }
  };

  // Resolve the live Agent instance bound to a session ID, mirroring the Host
  // agents service lookup. `known: false` only means no agents service is
  // reachable (for example in an isolated test harness); when the service is
  // reachable, a missing or different Agent instance is a real mismatch.
  const lookupSessionAgent = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return { known: false, agent: null };
    if (typeof resolveSessionAgent === 'function') {
      try {
        return { known: true, agent: resolveSessionAgent(sessionId) ?? null };
      } catch {
        return { known: true, agent: null };
      }
    }
    let service = null;
    try { service = ctx.get?.('agents') ?? ctx.agents ?? null; } catch { service = null; }
    if (!service) return { known: false, agent: null };
    try {
      const direct = typeof service.get === 'function' ? service.get(sessionId) : null;
      if (direct) return { known: true, agent: direct };
    } catch {}
    try {
      const rows = typeof service.list === 'function' ? service.list() : [];
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row && (row.id === sessionId || row.session?.id === sessionId)) return { known: true, agent: row };
      }
    } catch {}
    return { known: true, agent: null };
  };

  const notifyConsumersChanged = (connectionKey) => {
    if (typeof onConsumersChanged !== 'function') return;
    try { onConsumersChanged(connectionKey); }
    catch (error) { logger?.warn?.('slash-mcp consumer notification failed: ' + (sanitizeErrorMessage(error) || 'unknown')); }
  };

  const lifecycleBadge = (life) => {
    if (!life || typeof life !== 'object') return '';
    if (life.state === 'unverified') return t('[已卸载·进程状态未知]');
    if (life.state === 'waking' || life.state === 'loader-applied') return t('[启动中]');
    if (life.state === 'stopping') return t('[停止中]');
    if (life.state === 'failed' || life.state === 'unknown' || life.state === 'unconfirmed' || life.state === 'blocked') {
      const reason = life.lastBlockReason || life.state || 'unknown';
      return t('[未知/拒绝回收: {reason}]', { reason });
    }
    if (life.dormant === true || life.state === 'deferred') return t('[休眠·0进程]');
    if (life.processMode === 'persistent') return t('[常驻]');
    if (life.state === 'running' || life.state === 'mounted' || life.state === 'ready') {
      const activeSessions = Number(life.activeSessions) || 0;
      return activeSessions > 0
        ? t('[运行中·{count}会话]', { count: activeSessions })
        : t('[运行中]');
    }
    const reason = life.lastBlockReason || life.state || 'unknown';
    return t('[未知/拒绝回收: {reason}]', { reason });
  };

  let disposeInjection = null;
  try {
    disposeInjection = ctx.inject(['commands'], (scope) => {
      if (typeof scope?.commands?.register !== 'function') return;
      const registerCommand = () => scope.commands.register({
        name: 'mcp',
        description: t('查看、激活或撤销当前会话 MCP 工具。用法：/mcp | /mcp add <server:<名称>|group:<别名>|@<别名>...> | /mcp drop [目标...] | /mcp stop <目标...>。裸名依次按 serverName、连接 key、分组别名解析，建议使用显式前缀；server:/group:/@ 由用户授权该连接或分组中已观测且策略允许的全部工具（不同于模型按精确 publicName 激活）'),
        input: { hint: '[<server:<name>|@group...>|add <target...>|drop [target...]|stop <target...>]' },
        handler: async ({ rawInput, agent } = {}) => {
          if (!agent) return { kind: 'error', text: t('缺少当前会话 Agent 上下文，无法执行 /mcp') };
          const records = [...(getRecords?.() ?? [])];
          // 唯一的目标集合：列表、激活、定向撤销都只认它。
          const conflicts = conflictingServerNames(records);
          const visible = records.filter(record => isRecordVisible(record, agent) === true);
          const enabledVisible = visible.filter(record => record.enabled !== false && !conflicts.has(record.serverName.trim()));
          let parsed;
          try {
            parsed = parseSlashInput(rawInput);
          } catch {
            return { kind: 'error', text: t('无效的目标选择器，请检查引号和目标名称') };
          }

          const lifecycleByKey = new Map(), cachedToolsByKey = new Map();
          for (const record of enabledVisible) {
            try {
              const life = getLifecycleStatus?.(record);
              lifecycleByKey.set(record.key, life?.then ? await life : life);
              cachedToolsByKey.set(record.key, cachedToolsForRecord?.(record)?.entry?.tools ?? []);
            } catch (error) {
              logger?.warn?.('slash-mcp lifecycle status failed: ' + (sanitizeErrorMessage(error) || 'unknown'));
            }
          }
          let st;
          try {
            st = sessionInjection.status(agent);
          } catch (error) {
            return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: sanitizeErrorMessage(error) || t('未知原因') }) };
          }
          const observed = safeObserved();
          const snapshot = buildSlashCatalogPayload({
            sessionId: agent.id, records, isRecordVisible: record => visible.includes(record),
            observedNames: observed ?? [], cachedToolsByKey, isToolAllowed, t,
            lifecycleStatusForKey: record => lifecycleByKey.get(record.key),
            activeByPublicName: new Map((st.active ?? []).map(entry => [entry.publicName, entry])),
            sessionStatusUncertain: Boolean(st.partial), sessionInjectionIssue: st.capabilities?.unavailableReason,
            descriptors: getDescriptors(), getDomainGroups,
          });
          const groups = snapshot.groups.filter(group => group.servers.length || group.id);
          const plan = resolveSelectors(parsed.targets, { records: enabledVisible, groups });
          const emptyMessage = label => `${label}（${t('本工作区暂无可操作成员，请检查连接作用域、启用状态或授权')}）`;
          if (plan.length && plan.every(entry => !entry.record)) {
            const items = plan.map(entry => entry.emptyGroup ? emptyMessage(entry.label)
              : parsed.action === 'stop' ? t('✗ {name} 未停止：{reason}', { name: entry.label, reason: t('未找到连接') })
                : t('{target}(未找到连接)', { target: entry.label }));
            if (plan.some(entry => entry.emptyGroup) || parsed.action === 'stop') {
              return { kind: 'error', text: t('未激活/失败：{items}', { items: items.join(', ') }) };
            }
          }
          const toolMap = toolsByConnection(records, enabledVisible, observed ?? [], isToolAllowed);
          if (parsed.action === 'list') {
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
              const badge = lifecycleBadge(lifecycleByKey.get(record.key));
              return '  ' + tag + (badge ? ' ' + badge : '') + ' ' + formatSelector('server:' + record.serverName) + aliasSuffix;
            });
            const sections = [];
            const available = groups.filter(group => group.servers.length);
            if (available.length > 0) {
              sections.push(t('可用分组（{count}）：', { count: available.length }));
              for (const group of available) {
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
              if (res.partial) return { kind: 'error', text: t('会话工具变更后无法确认状态或遮罩同步，请勿重复操作') };
              const left = Number(res.activeCount) || 0;
              if (!res.changed) {
                return { kind: 'success', text: t('当前会话在此工作区没有已激活的 MCP 工具') };
              }
              const afterKeys = new Set([...(res.active ?? [])].map((item) => item.connectionKey).filter(Boolean));
              for (const item of prevStatus?.active ?? []) {
                if (item?.connectionKey && !afterKeys.has(item.connectionKey)) notifyConsumersChanged(item.connectionKey);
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
              return { kind: 'error', text: t('撤销会话 MCP 工具失败：{error}', { error: sanitizeErrorMessage(error) || t('未知原因') }) };
            }
          }

          if (parsed.action === 'stop') {
            if (typeof stopConnection !== 'function') {
              return { kind: 'error', text: t('当前 Host 未配置进程停止接口，无法执行 /mcp stop') };
            }
            if (parsed.targets.length === 0) {
              return { kind: 'error', text: t('未指定要停止的目标：请在 /mcp stop 后给出 server:<名称> 或 @分组') };
            }
            const lines = [];
            let stoppedCount = 0;
            let failedCount = 0;
            for (const { label, record, emptyGroup } of plan) {
              if (!record) {
                failedCount += 1;
                lines.push(emptyGroup ? emptyMessage(label) : t('✗ {name} 未停止：{reason}', { name: label, reason: t('未找到连接') }));
                continue;
              }
              const name = record.name || record.serverName;
              try {
                const result = await stopConnection(record, { reason: 'manual' }, agent);
                if (result?.ok === true) {
                  stoppedCount += 1;
                  lines.push((result.processReleased === false || result.verified === false)
                    ? t('✓ {name} 已解除挂载（进程退出未验证）', { name })
                    : t('✓ {name} 已停止并休眠（已释放进程）', { name }));
                } else {
                  failedCount += 1;
                  const reason = sanitizeErrorMessage(result?.reason ?? result?.message) || t('未知原因');
                  lines.push(t('✗ {name} 未停止：{reason}', { name, reason }));
                }
              } catch (error) {
                failedCount += 1;
                lines.push(t('✗ {name} 未停止：{reason}', { name, reason: sanitizeErrorMessage(error) || t('未知原因') }));
              }
            }
            return {
              kind: stoppedCount === 0 && failedCount > 0 ? 'error' : 'success',
              text: lines.join('\n') || t('未匹配到可停止的连接'),
            };
          }

          if (parsed.targets.length === 0) {
            return { kind: 'error', text: t('未指定目标：请在 /mcp add 后给出 server:<名称> 或 @分组') };
          }
          if (parsed.action === 'drop') {
            const dropped = [];
            const notActive = [];
            const autoKept = [];
            const allowlistKept = [];
            const failed = [];
            for (const { label, record, emptyGroup } of plan) {
              if (!record) {
                failed.push(emptyGroup ? emptyMessage(label) : t('{target}(未找到连接)', { target: label }));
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
                if (res.partial) return { kind: 'error', text: t('会话工具变更后无法确认状态或遮罩同步，请勿重复操作') };
                if (res.changed) dropped.push(record.serverName);
                else if (mode === 'always') autoKept.push(record.serverName);
                else notActive.push(record.serverName);
                if (res.changed) notifyConsumersChanged(record.key);
              } catch (error) {
                failed.push(label + '(' + (sanitizeErrorMessage(error) || t('未知原因')) + ')');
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

          if (!observed) return { kind: 'error', text: t('Host 工具名称读取失败，暂不能激活工具') };
          const activated = [];
          const skippedAlways = [];
          const skippedAllowlist = [];
          const failed = [];
          // Synchronous pre-mutate consistency check: the Agent instance bound to the
          // session and the selected record must be the same as when captured.
          const verifyBoundTarget = (checked) => {
            const boundAgent = checked.agent ?? agent;
            const lookup = lookupSessionAgent(boundAgent.id);
            if (lookup.known) {
              if (!lookup.agent) {
                return { ok: false, code: 'agent-unavailable', failed: checked.label + ' ' + t('当前会话尚未初始化，请先发送一条消息') };
              }
              if (lookup.agent !== boundAgent) {
                return { ok: false, code: 'stale-binding', failed: checked.label + ' ' + t('会话状态已变更，请重试') };
              }
            }
            let liveRecords;
            try { liveRecords = [...(getRecords?.() ?? [])]; } catch { liveRecords = null; }
            const liveRecord = liveRecords?.find((candidate) => candidate?.key === checked.record.key) ?? null;
            if (!liveRecord || liveRecord !== checked.record || liveRecord.enabled === false
              || isRecordVisible(liveRecord, boundAgent) !== true
              || normalizeInjectionMode(liveRecord.injectionMode, { t }) !== 'session') {
              return { ok: false, code: 'stale-binding', failed: checked.label + ' ' + t('会话状态已变更，请重试') };
            }
            if (checked.publicNames.some((name) => isToolAllowed(name) === false)) {
              return { ok: false, code: 'policy-denied', failed: t('{target}(未观测到可用工具)', { target: checked.label }) };
            }
            return { ok: true };
          };

          for (const { label, record, emptyGroup } of plan) {
            if (!record) {
              failed.push(emptyGroup ? emptyMessage(label) : t('{target}(未找到连接)', { target: label }));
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
            const outcome = await manualGrantCore.runGrant(
              { kind: 'manual' },
              {
                capture: () => {
                  const useWake = typeof ensureWoken === 'function';
                  const baseline = {
                    useWake, label, agent, record, targets: [], publicNames: toolMap.get(record.key) ?? [],
                  };
                  if (!useWake) return baseline;
                  const life = lifecycleByKey.get(record.key);
                  if (life?.state === 'loader-applied' && !toolMap.get(record.key)?.length) {
                    return { ok: false, code: 'wake-failed', failed: label + ' ' + t('[启动中]') };
                  }
                  const server = snapshot.servers.find(s => s.connectionKey === record.key);
                  baseline.targets = server?.tools.filter(tool => tool.canGrant || tool.canRevoke).map(tool => tool.publicName) ?? [];
                  if ((life?.dormant || life?.state === 'unverified') && !server?.canGrant) {
                    return { ok: false, code: 'scope-invalid', failed: t('{target}(未观测到可用工具)', { target: label }) };
                  }
                  return baseline;
                },
                planWake: (baseline) => (baseline.useWake ? 'wake' : 'skip'),
                wake: async (baseline) => {
                  let wake;
                  try {
                    wake = await ensureWoken(baseline.record, {
                      agent, explicit: true,
                      ...(baseline.targets.length ? { publicNames: baseline.targets } : {}),
                    });
                  } catch (error) {
                    return {
                      ok: false, code: 'wake-failed',
                      failed: t('✗ {name} 启动失败：{reason}', {
                        name: baseline.record.name || baseline.record.serverName,
                        reason: sanitizeErrorMessage(error) || t('未知原因'),
                      }),
                    };
                  }
                  if (wake && wake.ok === false) {
                    return {
                      ok: false, code: 'wake-failed',
                      failed: t('✗ {name} 启动失败：{reason}', {
                        name: baseline.record.name || baseline.record.serverName,
                        reason: sanitizeErrorMessage(wake.reason ?? wake.message) || t('未知原因'),
                      }),
                    };
                  }
                  return { ok: true, evidence: { kind: 'wake' } };
                },
                recheck: (checked, wakeEvidence, phase) => {
                  const bound = verifyBoundTarget(checked);
                  if (!bound.ok) return bound;
                  if (wakeEvidence && phase === 'post-wake') {
                    let freshObserved;
                    try {
                      freshObserved = readHostToolNames(ctx.tools, { t });
                    } catch (error) {
                      logger?.warn?.('slash-mcp read tools after wake failed: ' + (sanitizeErrorMessage(error) || 'unknown'));
                      return { ok: false, code: 'sync-unverified', failed: checked.label + ' ' + t('Host 工具名称读取失败，暂不能激活工具') };
                    }
                    const freshRecords = [...(getRecords?.() ?? [])];
                    const freshVisible = freshRecords.filter((item) => item?.key
                      && item.enabled !== false && isRecordVisible(item, checked.agent) === true);
                    const publicNames = toolsByConnection(freshRecords, freshVisible, freshObserved, isToolAllowed).get(checked.record.key) ?? [];
                    if (publicNames.length === 0) {
                      return { ok: false, code: 'scope-invalid', failed: t('{target}(未观测到可用工具)', { target: checked.label }) };
                    }
                    return { ...checked, publicNames };
                  }
                  if (phase === 'pre-commit' && checked.publicNames.length === 0) {
                    return { ok: false, code: 'scope-invalid', failed: t('{target}(未观测到可用工具)', { target: checked.label }) };
                  }
                  return checked;
                },
                commit: (checked) => {
                  const bound = verifyBoundTarget(checked);
                  if (!bound.ok) return bound;
                  try {
                    const result = sessionInjection.activate(agent, {
                      connectionKey: checked.record.key,
                      publicNames: checked.publicNames,
                      ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
                      expectedRevision: sessionInjection.status(agent).revision,
                      confirmed: true,
                    });
                    if (result?.partial) {
                      return {
                        ok: false, code: 'sync-unverified', committed: true, partial: true,
                        terminal: { kind: 'error', text: t('会话工具变更后无法确认状态或遮罩同步，请勿重复操作') },
                      };
                    }
                    return {
                      ok: true, state: 'activated', mutationRevision: result?.mutationRevision ?? null,
                      nextInferenceBoundary: true,
                      activated: t('{server}({count}工具)', { server: checked.record.serverName, count: checked.publicNames.length }),
                    };
                  } catch (error) {
                    return {
                      ok: false, code: 'sync-unverified',
                      failed: checked.label + '(' + (sanitizeErrorMessage(error) || t('未知原因')) + ')',
                    };
                  }
                },
              },
            );
            if (outcome.ok) activated.push(outcome.activated);
            else if (outcome.terminal) return outcome.terminal;
            else if (typeof outcome.failed === 'string') failed.push(outcome.failed);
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
    logger?.warn?.('mcp-connector /mcp command not mounted: ' + (sanitizeErrorMessage(error) || 'unknown'));
  }

  return () => {
    if (typeof disposeInjection === 'function') disposeInjection();
  };
}
