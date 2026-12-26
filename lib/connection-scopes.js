/**
 * Connection visibility scopes.
 *
 * Credentials remain in the existing ConnectionRecord/Grant stores. This
 * document only binds a connection key to profile-global visibility and/or
 * stable DSH Workspace ids, so copying or promoting a scope never copies a
 * credential.
 */

import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);
import { readHostToolNames, supportsHostToolNames } from './host-tool-names.js';

export const CONNECTION_SCOPE_HISTORY_LIMIT = 20;
export const CONNECTION_SCOPE_TYPES = ['global', 'project'];

function cloneBinding(binding) {
  return {
    connectionKey: binding.connectionKey,
    global: binding.global,
    projects: [...binding.projects],
  };
}

function normalizeProjects(input) {
  return [...new Set((Array.isArray(input) ? input : [])
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim()))].sort();
}

export function normalizeScopeTarget(input, { t = tZh } = {}) {
  const scope = typeof input?.scope === 'string' ? input.scope.trim() : '';
  if (!CONNECTION_SCOPE_TYPES.includes(scope)) throw new Error(t('不支持的连接作用域: {scope}', { scope: scope || t('(空)') }));
  if (scope === 'global') return { scope: 'global' };
  if (input.workspaceIds !== undefined) {
    if (input.workspaceId !== undefined) throw new Error(t("workspaceId 与 workspaceIds 不能同时指定"));
    if (!Array.isArray(input.workspaceIds) || input.workspaceIds.length === 0
      || input.workspaceIds.length > 100
      || input.workspaceIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new Error(t("workspaceIds 必须包含 1–100 个有效 Workspace id"));
    }
    return { scope: 'project', workspaceIds: normalizeProjects(input.workspaceIds) };
  }
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : '';
  if (!workspaceId) throw new Error(t('project 作用域必须指定 workspaceId'));
  return { scope: 'project', workspaceId };
}

export function normalizeScopeBinding(input, { t = tZh } = {}) {
  const connectionKey = typeof input?.connectionKey === 'string' ? input.connectionKey.trim() : '';
  if (!connectionKey) throw new Error(t('connectionKey 必填'));
  const projects = normalizeProjects(input?.projects);
  const global = input?.global === true;
  if (!global && projects.length === 0) throw new Error(t('连接 "{connectionKey}" 至少需要一个作用域', { connectionKey }));
  return { connectionKey, global, projects };
}

function normalizeBindings(input, { t = tZh } = {}) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    // P1 (corrupt-bindings fallback): a present-but-corrupt binding list must
    // never be dropped into the legacy-global fallback, which could expose a
    // project-only connection globally. Absent/null stays legacy-global.
    throw new Error(t('作用域 bindings 格式无效，必须为数组'));
  }
  const byKey = new Map();
  for (const raw of input) {
    // An absent binding is intentionally legacy-global. A present but corrupt
    // binding must never be dropped into that fallback, which could expose a
    // project-only connection globally.
    const binding = normalizeScopeBinding(raw, { t });
    byKey.set(binding.connectionKey, binding);
  }
  return [...byKey.values()].sort((a, b) => a.connectionKey.localeCompare(b.connectionKey));
}

export function normalizeScopeDocument(input, { t = tZh } = {}) {
  if (input !== undefined && input !== null) {
    if (typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('Invalid connection scope document: expected an object');
    }
  }
  const revision = Number.isInteger(input?.revision) && input.revision >= 0 ? input.revision : 0;
  const history = [];
  for (const item of Array.isArray(input?.history) ? input.history : []) {
    if (!Number.isInteger(item?.revision) || item.revision < 0) continue;
    history.push({
      revision: item.revision,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      bindings: normalizeBindings(item.bindings, { t }),
    });
  }
  return {
    key: 'active',
    version: 1,
    revision,
    updatedAt: Number.isFinite(input?.updatedAt) ? input.updatedAt : 0,
    bindings: normalizeBindings(input?.bindings, { t }),
    history: history.slice(-CONNECTION_SCOPE_HISTORY_LIMIT),
  };
}

/** Missing binding is the backward-compatible profile/global assignment. */
export function bindingForConnection(bindings, connectionKey) {
  const match = (Array.isArray(bindings) ? bindings : []).find((binding) => binding.connectionKey === connectionKey);
  return match ? cloneBinding(match) : { connectionKey, global: true, projects: [] };
}

export function scopeTargets(binding, { t = tZh } = {}) {
  const normalized = normalizeScopeBinding(binding, { t });
  return [
    ...(normalized.global ? [{ scope: 'global' }] : []),
    ...normalized.projects.map((workspaceId) => ({ scope: 'project', workspaceId })),
  ];
}

/**
 * 人类可读的作用域标签。
 *
 * @param {object} binding 连接作用域绑定
 * @param {Map<string, string>} [workspaceNames] workspaceId → 展示名
 * @param {{ t?: (msgid: string, params?: object) => string }} [options] 当前 translator
 */
export function scopeLabel(binding, workspaceNames = new Map(), { t = createTranslator(DEFAULT_LOCALE) } = {}) {
  const targets = scopeTargets(binding, { t });
  return targets.map((target) => target.scope === 'global'
    ? t('全局')
    : t('项目：{workspace}', { workspace: workspaceNames.get(target.workspaceId) || target.workspaceId })).join(t('、'));
}

export function connectionVisibleInWorkspace(binding, workspaceId, { t = tZh } = {}) {
  const normalized = normalizeScopeBinding(binding, { t });
  return normalized.global || (typeof workspaceId === 'string' && normalized.projects.includes(workspaceId));
}

export function mutateScopeBinding(binding, { mode, target }, { t = tZh } = {}) {
  const normalized = normalizeScopeBinding(binding, { t });
  const nextTarget = normalizeScopeTarget(target, { t });
  if (!['copy', 'move'].includes(mode)) throw new Error(t('不支持的作用域变更模式: {mode}', { mode }));
  if (mode === 'move') {
    return normalizeScopeBinding({
      connectionKey: normalized.connectionKey,
      global: nextTarget.scope === 'global',
      projects: nextTarget.scope === 'project' ? (nextTarget.workspaceIds ?? [nextTarget.workspaceId]) : [],
    });
  }
  return normalizeScopeBinding({
    connectionKey: normalized.connectionKey,
    global: normalized.global || nextTarget.scope === 'global',
    projects: nextTarget.scope === 'project'
      ? [...normalized.projects, ...(nextTarget.workspaceIds ?? [nextTarget.workspaceId])]
      : normalized.projects,
  });
}

function replaceBinding(bindings, nextBinding, { t = tZh } = {}) {
  return normalizeBindings([
    ...bindings.filter((binding) => binding.connectionKey !== nextBinding.connectionKey),
    nextBinding,
  ], { t });
}

export class ConnectionScopeService {
  constructor(store, { now = () => Date.now(), historyLimit = CONNECTION_SCOPE_HISTORY_LIMIT, t = tZh } = {}) {
    this.store = store;
    this.now = now;
    this.historyLimit = historyLimit;
    this.t = t;
    this.document = normalizeScopeDocument(null, { t: this.t });
  }

  async load() {
    // Storage read/validation failures are not equivalent to a missing legacy
    // document. Propagate them so the plugin fails closed instead of treating
    // every connection as profile-global.
    this.document = normalizeScopeDocument(await this.store.get(), { t: this.t });
    return this.snapshot();
  }

  snapshot() {
    return {
      ...this.document,
      bindings: this.document.bindings.map(cloneBinding),
      history: this.document.history.map((item) => ({
        ...item,
        bindings: item.bindings.map(cloneBinding),
      })),
    };
  }

  binding(connectionKey) {
    return bindingForConnection(this.document.bindings, connectionKey);
  }

  preview({ connectionKey, mode, target }) {
    const current = this.binding(connectionKey);
    const next = mutateScopeBinding(current, { mode, target }, { t: this.t });
    return {
      baseRevision: this.document.revision,
      current,
      next,
      changed: JSON.stringify(current) !== JSON.stringify(next),
    };
  }

  async apply(input, { expectedRevision } = {}) {
    if (expectedRevision !== undefined && expectedRevision !== this.document.revision) {
      throw new Error(this.t('连接作用域已变化（当前 revision={revision}），请重新预览', { revision: this.document.revision }));
    }
    const preview = this.preview(input);
    if (!preview.changed) return { changed: false, previousRevision: this.document.revision, document: this.snapshot() };
    return this.commitBindings(replaceBinding(this.document.bindings, preview.next, { t: this.t }));
  }

  async assign(connectionKey, target, options) {
    return this.apply({ connectionKey, mode: 'move', target }, options);
  }

  async assignMany(connectionKeys, target, { expectedRevision } = {}) {
    if (expectedRevision !== undefined && expectedRevision !== this.document.revision) {
      throw new Error(this.t('连接作用域已变化（当前 revision={revision}），请重新预览', { revision: this.document.revision }));
    }
    const normalizedTarget = normalizeScopeTarget(target, { t: this.t });
    let bindings = this.document.bindings;
    let changed = false;
    for (const connectionKey of [...new Set(connectionKeys.map(String))].sort()) {
      const current = bindingForConnection(bindings, connectionKey);
      const next = mutateScopeBinding(current, { mode: 'move', target: normalizedTarget }, { t: this.t });
      if (JSON.stringify(current) === JSON.stringify(next)) continue;
      bindings = replaceBinding(bindings, next, { t: this.t });
      changed = true;
    }
    if (!changed) return { changed: false, previousRevision: this.document.revision, document: this.snapshot() };
    return this.commitBindings(bindings);
  }

  async rollback(targetRevision, { expectedRevision } = {}) {
    if (!Number.isInteger(targetRevision) || targetRevision < 0) throw new Error(this.t('rollbackRevision 必须是非负整数'));
    if (expectedRevision !== undefined && expectedRevision !== this.document.revision) {
      throw new Error(this.t('连接作用域已变化（当前 revision={revision}），请重新读取', { revision: this.document.revision }));
    }
    const target = targetRevision === this.document.revision
      ? { revision: targetRevision, bindings: this.document.bindings }
      : this.document.history.find((item) => item.revision === targetRevision);
    if (!target) throw new Error(this.t('找不到可回滚的连接作用域 revision={revision}', { revision: targetRevision }));
    if (targetRevision === this.document.revision) {
      return { changed: false, previousRevision: targetRevision, document: this.snapshot() };
    }
    const result = await this.commitBindings(target.bindings);
    return { ...result, restoredRevision: targetRevision };
  }

  async commitBindings(bindings) {
    if (this.writing) throw new Error(this.t("连接作用域正在保存，请重新预览后重试"));
    const now = this.now();
    const previousRevision = this.document.revision;
    const history = [...this.document.history, {
      revision: previousRevision,
      createdAt: now,
      bindings: this.document.bindings.map(cloneBinding),
    }].slice(-this.historyLimit);
    const next = normalizeScopeDocument({
      ...this.document,
      revision: previousRevision + 1,
      updatedAt: now,
      bindings,
      history,
    }, { t: this.t });
    this.writing = true;
    try {
      await this.store.put(next);
      this.document = next;
      return { changed: true, previousRevision, document: this.snapshot() };
    } finally {
      this.writing = false;
    }
  }
}

function sameNames(left, right) {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

/** Host-enforced workspace visibility for project-only MCP connections. */
export function createHostScopeController(ctx, {
  getBindings,
  getRecords,
  workspaceIdForAgent,
  onScopeApplied,
  logger,
  t = tZh,
} = {}) {
  let disposed = false;
  let agentsMounted = false;
  let mountedAgentCtx = null;
  let agentMountDispose = null;
  const restrictions = new Map();

  const records = () => [...(getRecords?.() ?? [])];
  const bindings = () => [...(getBindings?.() ?? [])];

  function recordForPublicName(name) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    return records()
      .filter((record) => name.startsWith(`mcp__${record.serverName}__`))
      .sort((a, b) => b.serverName.length - a.serverName.length)[0] ?? null;
  }

  function visible(record, agent) {
    const binding = bindingForConnection(bindings(), record.key);
    const workspaceId = agent ? workspaceIdForAgent?.(agent) : undefined;
    return connectionVisibleInWorkspace(binding, workspaceId);
  }

  const disposeGuard = typeof ctx.tools?.guard === 'function'
    ? ctx.tools.guard((execution) => {
        const record = recordForPublicName(execution.name);
        if (!record || visible(record, execution.agent)) return undefined;
        return t('MCP 工具 {name} 不属于当前工作区', { name: execution.name });
      })
    : null;

  function observedPublicNames() {
    try {
      return readHostToolNames(ctx.tools, { t })
        .filter((name) => typeof name === 'string' && recordForPublicName(name))
        .sort();
    } catch (error) {
      logger?.warn?.(`scope read Host tools failed: ${error.message}`);
      return null;
    }
  }

  function installRestriction(agent, observed, currentBindings) {
    // This synchronous pass shares one workspace lookup. The execution guard
    // continues to resolve the live workspace independently for every call.
    const workspaceId = observed.length ? workspaceIdForAgent?.(agent) : undefined;
    const denied = observed.filter((name) => {
      const record = recordForPublicName(name);
      return record && !connectionVisibleInWorkspace(bindingForConnection(currentBindings, record.key), workspaceId);
    });
    // Install before releasing. Keep failed disposers so the next pass
    // can finish the switch without installing the same restriction twice.
    const layers = restrictions.get(agent) ?? [];
    try {
      let keep = layers.find(layer => sameNames(layer.denied, denied));
      if (denied.length && !keep) {
        keep = { denied, dispose: agent.ctx.tools.restrict({ deny: denied }) };
        layers.push(keep);
        restrictions.set(agent, layers);
      }
      for (let i = layers.length - 1; i >= 0; i--) {
        if (layers[i] === keep) continue;
        layers[i].dispose?.();
        layers.splice(i, 1);
      }
      if (!layers.length) restrictions.delete(agent);
      onScopeApplied?.(agent, workspaceId);
    } catch (error) {
      logger?.warn?.(`scope restrict agent "${agent.id ?? 'unknown'}" failed: ${error.message}`);
      return false;
    }
  }

  let syncing = false;
  let pendingRetry;
  function refresh() {
    if (disposed || !agentsMounted) return;
    // Ignore synchronous restriction notifications while reconciling. Name-only
    // reads avoid schema side effects; delayed events still observe real changes.
    if (syncing) return;
    syncing = true;
    let failed = false;
    try {
      const live = new Set(mountedAgentCtx?.agents?.list?.() ?? []);
      // Global bindings cannot hide tools. When project isolation is needed,
      // enumerate once per refresh, not once per live Agent.
      const currentBindings = bindings();
      const needsRestriction = records().some((record) => (
        !bindingForConnection(currentBindings, record.key).global
      ));
      const observed = live.size && needsRestriction ? observedPublicNames() : [];
      if (observed === null) {
        failed = true;
      } else {
        for (const agent of live) {
          if (installRestriction(agent, observed, currentBindings) === false) failed = true;
        }
      }
      for (const agent of restrictions.keys()) if (!live.has(agent)) restrictions.delete(agent);
    } catch (error) {
      failed = true;
      logger?.warn?.(`scope refresh failed: ${error.message}`);
    } finally {
      syncing = false;
    }
    // All entry points share one automatic retry per failure. After that
    // wait for the next real change or turn, even if the host stays offline.
    if (!failed) {
      pendingRetry = undefined;
    } else if (!pendingRetry) {
      const token = Symbol();
      pendingRetry = token;
      queueMicrotask(() => { if (pendingRetry === token) refresh(); });
    }
  }

  function mountAgents(agentCtx) {
    agentMountDispose?.();
    agentsMounted = true;
    mountedAgentCtx = agentCtx;
    const stopCreated = agentCtx.on?.('agent/created', refresh);
    const stopDisposed = agentCtx.on?.('agent/disposed', ({ agent }) => restrictions.delete(agent));
    const stopToolsChange = agentCtx.on?.('tools/change', refresh);
    const stopTurn = agentCtx.on?.('session/event', (_session, event) => {
      if (pendingRetry && event?.type === 'turn/start') refresh();
    });
    refresh();
    agentMountDispose = () => {
      agentsMounted = false;
      mountedAgentCtx = null;
      stopCreated?.();
      stopDisposed?.();
      stopToolsChange?.();
      stopTurn?.();
      pendingRetry = undefined;
      for (const layers of restrictions.values()) {
        for (const layer of layers) {
          try { layer.dispose?.(); } catch (error) { logger?.warn?.(`scope release failed: ${error.message}`); }
        }
      }
      restrictions.clear();
      agentMountDispose = null;
    };
    return agentMountDispose;
  }

  return {
    refresh,
    mountAgents,
    inspect(name, agent) {
      const record = recordForPublicName(name);
      if (!record) return null;
      const binding = bindingForConnection(bindings(), record.key);
      return { record, binding, workspaceId: agent ? workspaceIdForAgent?.(agent) : undefined, visible: visible(record, agent) };
    },
    capabilities() {
      return {
        executionGuard: Boolean(disposeGuard),
        visibilityRestriction: agentsMounted && typeof ctx.tools?.restrict === 'function' && supportsHostToolNames(ctx.tools),
        workspaceRegistry: typeof workspaceIdForAgent === 'function',
        restrictedAgents: restrictions.size,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      agentMountDispose?.();
      disposeGuard?.();
    },
  };
}
