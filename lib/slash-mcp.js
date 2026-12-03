/**
 * Host `/mcp` slash command (#295 part 1).
 * Delegates all activation, deactivation, workspace scope, and governance checks
 * to `sessionInjection` and existing Host tool-name / scope helpers.
 */
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { readHostToolNames } from './host-tool-names.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';

const tZh = createTranslator(DEFAULT_LOCALE);

export function expandTargets(input, groups = []) {
  const tokens = Array.isArray(input) ? input : String(input ?? '').trim().split(/[\s,，]+/).filter(Boolean);
  const groupMap = new Map(
    (Array.isArray(groups) ? groups : [])
      .map((group) => [String(group?.alias ?? '').trim().toLowerCase(), Array.isArray(group?.servers) ? group.servers : []])
      .filter(([alias]) => Boolean(alias)),
  );
  const out = [];
  const seen = new Set();
  for (const raw of tokens) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    const expanded = groupMap.get(token.toLowerCase()) ?? [token];
    for (const item of expanded) {
      const normalized = String(item ?? '').trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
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
    const alias = category.startsWith('@') ? category : `@${category}`;
    if (!byAlias.has(alias)) byAlias.set(alias, { alias, label: category, servers: [] });
    const entry = byAlias.get(alias);
    if (!entry.servers.includes(record.serverName)) entry.servers.push(record.serverName);
  }
  return [...byAlias.values()];
}

function toolsByConnection(records, observedNames, isToolAllowed) {
  const map = new Map();
  for (const name of observedNames) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) continue;
    const record = records
      .filter((item) => name.startsWith(`mcp__${item.serverName}__`))
      .sort((a, b) => b.serverName.length - a.serverName.length)[0];
    if (!record || !isToolAllowed(name, record)) continue;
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

function findRecordByTarget(records, target) {
  return records.find((record) => record.serverName === target)
    ?? records.find((record) => record.key === target)
    ?? null;
}

/** Register Host `/mcp` command reusing `sessionInjection` visibility & governance. */
export function registerSlashMcp(ctx, {
  getRecords,
  getDescriptors = () => [],
  getDomainGroups,
  sessionInjection,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  logger,
  t = tZh,
} = {}) {
  if (typeof ctx?.inject !== 'function' || !sessionInjection) return () => {};

  const resolveGroups = (visibleRecords) => {
    const custom = typeof getDomainGroups === 'function' ? getDomainGroups(visibleRecords) : null;
    if (Array.isArray(custom) && custom.length > 0) return custom;
    return buildCategoryGroups(visibleRecords, getDescriptors());
  };

  const safeObserved = () => {
    try {
      return readHostToolNames(ctx.tools, { t });
    } catch (error) {
      logger?.warn?.(`slash-mcp read tools failed: ${error.message}`);
      return null;
    }
  };

  let disposeInjection = null;
  try {
    disposeInjection = ctx.inject(['commands'], (scope) => {
      if (typeof scope?.commands?.register !== 'function') return;
      const registerCommand = () => scope.commands.register({
        name: 'mcp',
        description: t('查看、激活或撤销当前会话 MCP 工具。用法：/mcp | /mcp <server|@分组...> | /mcp drop [server...]'),
        input: { hint: '[<server|@group...>|drop [server...]]' },
        handler: async ({ rawInput, agent } = {}) => {
          if (!agent) return { kind: 'error', text: t('缺少当前会话 Agent 上下文，无法执行 /mcp') };
          const cleanedInput = String(rawInput ?? '').trim().replace(/^\/mcp(?=\s|$)/i, '').trim();
          const tokens = cleanedInput.split(/[\s,，]+/).filter(Boolean);
          const records = [...(getRecords?.() ?? [])];
          const enabledVisible = records.filter((record) => record.enabled !== false && isRecordVisible(record, agent));
          const groups = resolveGroups(enabledVisible);

          if (tokens.length === 0) {
            let st;
            try {
              st = sessionInjection.status(agent);
            } catch (error) {
              return { kind: 'error', text: t('读取会话 MCP 状态失败：{error}', { error: error.message }) };
            }
            const toolMap = toolsByConnection(records, safeObserved() ?? [], isToolAllowed);
            const activeByKey = countActiveByKey(st);
            const lines = enabledVisible.map((record) => {
              const mode = normalizeInjectionMode(record.injectionMode, { t });
              const total = (toolMap.get(record.key) ?? []).length;
              const active = activeByKey.get(record.key) ?? 0;
              const tag = mode !== 'session'
                ? t('[自动注入]')
                : active > 0
                  ? t('[会话·已开 {active}/{total}]', { active, total })
                  : t('[会话·未开]');
              const aliasSuffix = record.name && record.name !== record.serverName ? ` (${record.name})` : '';
              return `  ${tag} ${record.serverName}${aliasSuffix}`;
            });
            const sections = [];
            if (groups.length > 0) {
              sections.push(t('可用分组（{count}）：', { count: groups.length }));
              for (const group of groups) {
                sections.push(`  ${group.alias}：${group.servers.join(', ')}`);
              }
            }
            sections.push(t('已启用连接（{count}）：', { count: enabledVisible.length }));
            sections.push(...(lines.length ? lines : [`  ${t('（暂无已启用连接）')}`]));
            return { kind: 'success', text: sections.join('\n') };
          }

          if (tokens[0].toLowerCase() === 'drop') {
            const dropTokens = tokens.slice(1);
            if (dropTokens.length === 0) {
              try {
                const prevStatus = sessionInjection.status(agent);
                const res = sessionInjection.deactivate(agent, { expectedRevision: prevStatus.revision });
                const left = Number(res.activeCount) || 0;
                if (!res.changed) {
                  return { kind: 'success', text: t('当前会话没有已激活的按会话 MCP 工具') };
                }
                const deactivated = Math.max(0, (Number(prevStatus?.activeCount) || 0) - left);
                const retainedAlways = enabledVisible.filter((record) => normalizeInjectionMode(record.injectionMode, { t }) === 'always');
                const parts = [
                  t('已撤销当前会话的 MCP 工具激活（本次撤销 {deactivated} 个，剩余 {left} 个）', { deactivated, left }),
                ];
                if (retainedAlways.length > 0) {
                  parts.push(t('未受影响：{count} 个自动注入（always）连接', { count: retainedAlways.length }));
                }
                return { kind: 'success', text: parts.join(' | ') };
              } catch (error) {
                return { kind: 'error', text: t('撤销会话 MCP 工具失败：{error}', { error: error.message }) };
              }
            }

            const dropped = [];
            const notActive = [];
            const autoKept = [];
            const failed = [];
            for (const target of expandTargets(dropTokens, groups)) {
              try {
                const record = findRecordByTarget(records, target);
                if (!record) {
                  failed.push(t('{target}(未找到连接)', { target }));
                  continue;
                }
                const mode = normalizeInjectionMode(record.injectionMode, { t });
                const res = sessionInjection.deactivate(agent, {
                  expectedRevision: sessionInjection.status(agent).revision,
                  connectionKey: record.key,
                });
                if (res.changed) dropped.push(record.serverName);
                else if (mode === 'always') autoKept.push(record.serverName);
                else notActive.push(record.serverName);
              } catch (error) {
                failed.push(`${target}(${error?.message ?? String(error)})`);
              }
            }
            let left = 0;
            try { left = sessionInjection.status(agent).activeCount; } catch {}
            const parts = [
              dropped.length && t('已撤销当前会话 MCP 激活：{servers}（剩余 {left} 个工具）', { servers: dropped.join(', '), left }),
              autoKept.length && t('自动注入（always）不受 /mcp drop 影响：{servers}', { servers: autoKept.join(', ') }),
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
          const toolMap = toolsByConnection(records, observed, isToolAllowed);
          const targets = expandTargets(tokens, groups);
          const activated = [];
          const skippedAlways = [];
          const failed = [];

          for (const target of targets) {
            try {
              const record = findRecordByTarget(records, target);
              if (!record) {
                failed.push(t('{target}(未找到连接)', { target }));
                continue;
              }
              if (record.enabled === false) {
                failed.push(t('{target}(已停用)', { target }));
                continue;
              }
              if (!isRecordVisible(record, agent)) {
                failed.push(t('{target}(当前工作区不可见)', { target }));
                continue;
              }
              if (normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
                skippedAlways.push(record.serverName);
                continue;
              }
              const publicNames = toolMap.get(record.key) ?? [];
              if (publicNames.length === 0) {
                failed.push(t('{target}(未观测到可用工具)', { target }));
                continue;
              }
              sessionInjection.activate(agent, {
                connectionKey: record.key,
                publicNames,
                ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
                expectedRevision: sessionInjection.status(agent).revision,
                confirmed: true,
              });
              activated.push(t('{server}({count}工具)', { server: record.serverName, count: publicNames.length }));
            } catch (error) {
              failed.push(`${target}(${error?.message ?? String(error)})`);
            }
          }

          const parts = [
            activated.length && t('已为当前会话激活：{servers}', { servers: activated.join(', ') }),
            skippedAlways.length && t('自动注入跳过：{servers}', { servers: skippedAlways.join(', ') }),
            failed.length && t('未激活/失败：{items}', { items: failed.join(', ') }),
          ].filter(Boolean);
          return {
            kind: activated.length === 0 && skippedAlways.length === 0 && failed.length > 0 ? 'error' : 'success',
            text: parts.join(' | ') || t('无匹配连接'),
          };
        },
      });
      if (typeof scope.effect === 'function') scope.effect(registerCommand, 'mcp-connector: /mcp');
      else return registerCommand();
    });
  } catch (error) {
    logger?.warn?.(`mcp-connector /mcp command not mounted: ${error.message}`);
  }

  return () => {
    if (typeof disposeInjection === 'function') disposeInjection();
  };
}
