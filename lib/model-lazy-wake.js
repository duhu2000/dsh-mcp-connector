import { DEFAULT_SESSION_TOOL_TTL_MINUTES, MAX_SESSION_TOOL_TTL_MINUTES } from './session-injection.js';
import { requiresSessionAllowlist } from './session-allowlist.js';
import { conflictingServerNames, toolBelongsToConnection } from './tool-ownership.js';

const WAKEABLE_REASONS = new Set(['connection-deferred', 'waking']);

function parseExactNames(values, t) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') {
      throw new Error(t('必须指定至少一个精确 public tool name'));
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed !== value) {
      throw new Error(t('工具 "{tool}" 必须是无首尾空白的精确 public tool name', { tool: value }));
    }
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function assertHostSessionAvailable(status) {
  const unavailableReason = status?.capabilities?.unavailableReason;
  if (typeof unavailableReason === 'string' && unavailableReason) {
    throw new Error(unavailableReason);
  }
}

function normalizeTtl(raw) {
  if (raw === undefined || raw === null) return DEFAULT_SESSION_TOOL_TTL_MINUTES;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_SESSION_TOOL_TTL_MINUTES) {
    return null;
  }
  return raw;
}

function cachedPublicNamesFor(record, cachedToolsForRecord) {
  const view = typeof cachedToolsForRecord === 'function' ? cachedToolsForRecord(record) : null;
  const list = Array.isArray(view?.tools) ? view.tools : (Array.isArray(view?.entry?.tools) ? view.entry.tools : []);
  const names = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item) {
      names.add(item);
      continue;
    }
    if (typeof item?.publicName === 'string' && item.publicName) {
      names.add(item.publicName);
    } else if (typeof item?.name === 'string' && item.name && record?.serverName) {
      names.add(`mcp__${record.serverName}__${item.name}`);
    }
  }
  return names;
}

function isWakeableLazyState(record, publicNames, { getLifecycleStatus, checkLazyActivationBlock }) {
  const status = typeof getLifecycleStatus === 'function' ? getLifecycleStatus(record) : null;
  if (status?.dormant === true || status?.state === 'deferred' || status?.state === 'waking') {
    return true;
  }
  if (typeof checkLazyActivationBlock === 'function') {
    const blocked = checkLazyActivationBlock(record, publicNames);
    if (blocked && WAKEABLE_REASONS.has(blocked.reason)) return true;
  }
  return false;
}

function validateWakeTarget(agent, input, scope, deps) {
  const {
    t,
    getAllRecords,
    isRecordVisible,
    isToolAllowed,
    sessionRecordReady,
    cachedToolsForRecord,
  } = deps;
  const connectionKey = typeof input?.connectionKey === 'string' ? input.connectionKey.trim() : '';
  if (!connectionKey) throw new Error(t('connectionKey 必填'));
  if (scope && !scope.visibleKeys.has(connectionKey)) {
    throw new Error(t('连接不存在或不可见'));
  }
  const allRecords = [...(getAllRecords?.() ?? [])];
  const record = allRecords.find((candidate) => candidate?.key === connectionKey);
  if (!record || (typeof isRecordVisible === 'function' && !isRecordVisible(record, agent))) {
    throw new Error(t('连接不存在或不可见'));
  }
  if (typeof sessionRecordReady === 'function' && !sessionRecordReady(record)) {
    throw new Error(t('连接不存在或不可见'));
  }
  if (record.enabled === false) throw new Error(t('连接 "{name}" 已停用', { name: record.name }));
  if (requiresSessionAllowlist(record) || record.injectionMode !== 'session') {
    throw new Error(t('连接 "{name}" 未设为“按会话启用”', { name: record.name }));
  }
  if (conflictingServerNames(allRecords).has(record.serverName)) {
    throw new Error(t('连接存在同名冲突，暂不能唤醒'));
  }
  const requested = parseExactNames(input.publicNames, t);
  if (requested.length === 0) throw new Error(t('必须指定至少一个精确 public tool name'));
  for (const publicName of requested) {
    if (!toolBelongsToConnection(record, publicName)) {
      throw new Error(t('工具 "{tool}" 不属于连接 "{name}"', { tool: publicName, name: record.name }));
    }
  }
  const cachedNames = cachedPublicNamesFor(record, cachedToolsForRecord);
  for (const publicName of requested) {
    if (!cachedNames.has(publicName)) {
      throw new Error(t('缓存中未找到精确工具 "{name}"', { name: publicName }));
    }
    if (typeof isToolAllowed === 'function' && !isToolAllowed(publicName, record)) {
      throw new Error(t('工具 "{tool}" 已被治理策略拒绝', { tool: publicName }));
    }
  }
  return { record, requested };
}

/**
 * Default-off opt-in helper allowing mcp_connector_session_tools to preview and
 * wake dormant on-demand session connections when explicitly enabled by config
 * (`allowModelLazyWake: true`).
 *
 * Security note: a model-supplied `confirmed: true` boolean is NOT a Host-verified
 * human click. Keep disabled by default; when enabled, every workspace, mode,
 * stdio, ownership, governance, cache, and revision guard still applies.
 */
export async function runModelLazyWakeAction({
  action,
  agent,
  input = {},
  getScope,
  sessionInjection,
  ensureWoken,
  getAllRecords,
  isRecordVisible,
  isToolAllowed,
  sessionRecordReady,
  cachedToolsForRecord,
  getLifecycleStatus,
  checkLazyActivationBlock,
  idleMinutes,
  now = () => Date.now(),
  t = (s, params) => (params ? s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : s),
}) {
  const turnIdle = idleMinutes !== undefined;
  const scope = getScope();
  const deps = {
    t,
    getAllRecords,
    isRecordVisible,
    isToolAllowed,
    sessionRecordReady,
    cachedToolsForRecord,
  };

  if (action === 'preview-activate') {
    const connectionKey = typeof input?.connectionKey === 'string' ? input.connectionKey.trim() : '';
    const record = [...(getAllRecords?.() ?? [])].find((candidate) => candidate?.key === connectionKey);
    if (record && isWakeableLazyState(record, [], { getLifecycleStatus, checkLazyActivationBlock })) {
      const status = sessionInjection.status(agent, scope);
      assertHostSessionAvailable(status);
      const checked = validateWakeTarget(agent, input, scope, deps);
      if (turnIdle && input.ttlMinutes != null) {
        throw new Error(t('轮末空闲模式需要宿主轮次状态，且不能指定固定有效期'));
      }
      const ttlMinutes = turnIdle ? undefined : normalizeTtl(input.ttlMinutes);
      if (!turnIdle && ttlMinutes === null) {
        throw new Error(t('TTL 必须是 1 到 {max} 分钟之间的整数', { max: MAX_SESSION_TOOL_TTL_MINUTES }));
      }
      return {
        handled: true,
        detail: {
          baseRevision: status.revision ?? 0,
          connectionKey: checked.record.key,
          connectionName: checked.record.name,
          serverName: checked.record.serverName,
          publicNames: checked.requested,
          newPublicNames: checked.requested,
          ...(turnIdle
            ? { expiryMode: 'turn-idle', idleMinutes, expiresAt: null }
            : { ttlMinutes, expiresAt: now() + ttlMinutes * 60_000 }),
          risk: 'unclassified',
          willWake: true,
          requiresConfirmation: true,
          nextInferenceBoundary: true,
        },
      };
    }
    return { handled: false };
  }

  if (action === 'activate') {
    const connectionKey = typeof input?.connectionKey === 'string' ? input.connectionKey.trim() : '';
    const record = [...(getAllRecords?.() ?? [])].find((candidate) => candidate?.key === connectionKey);
    if (!record || !isWakeableLazyState(record, [], { getLifecycleStatus, checkLazyActivationBlock })) {
      return { handled: false };
    }
    // Fail closed before waking: never spawn a process without explicit confirmation,
    // available Host session capabilities, and an exact expectedRevision match.
    const status = sessionInjection.status(agent, scope);
    assertHostSessionAvailable(status);
    if (input.confirmed !== true) {
      throw new Error(t('激活必须来自用户明确确认'));
    }
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== status.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新预览', { revision: status.revision }));
    }
    if (turnIdle && input.ttlMinutes != null) {
      throw new Error(t('轮末空闲模式需要宿主轮次状态，且不能指定固定有效期'));
    }
    const checked = validateWakeTarget(agent, input, scope, deps);
    const wakeResult = await ensureWoken(checked.record, { agent, publicNames: checked.requested });
    if (!wakeResult?.ok && !wakeResult?.skipped) {
      return {
        handled: true,
        errorMessage: t('会话工具唤醒失败: {error}', { error: wakeResult?.reason || 'wake-failed' }),
      };
    }
    const refreshedScope = getScope();
    const detail = sessionInjection.activate(
      agent,
      { ...input, connectionKey: checked.record.key, publicNames: [...checked.requested] },
      refreshedScope,
    );
    return { handled: true, detail };
  }

  return { handled: false };
}
