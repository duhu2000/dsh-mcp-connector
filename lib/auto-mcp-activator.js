import { classifyUserInput, extractUserText, parseAutoMcpIntent } from './auto-mcp-intent.js';
import { readHostToolNames } from './host-tool-names.js';
import { sanitizeErrorMessage } from './lazy-spawn.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';
import { conflictingServerNames, toolBelongsToConnection, toolPrefixConflicts } from './tool-ownership.js';

const WAKE_STATES = new Set([
  'deferred', 'unverified', 'loader-applied', 'waking', 'stopping', 'failed', 'blocked', 'unconfirmed', 'unknown',
]);

function noopDispose() {
  return Object.assign(() => {}, { getLastOutcome: () => null });
}

function resultLists() {
  return { activated: [], skipped: [], failed: [] };
}

async function waitForPending(pending, timeoutMs, signal) {
  if (signal?.aborted) return 'aborted';
  let timer;
  let abort;
  try {
    const boundary = new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      abort = () => resolve('aborted');
      signal?.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([pending.then(() => 'settled', () => 'settled'), boundary]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

export function registerAutoMcpActivator(ctx, {
  enabled = true,
  getRecords,
  getDomainGroups,
  cachedToolsForRecord,
  sessionInjection,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  scopeBindingForKey = null,
  ensureWoken = null,
  getLifecycleStatus = null,
  onConsumersChanged = null,
  readObservedNames = null,
  logger,
  maxTargetsPerMessage = 5,
  wakeTimeoutMs = 20_000,
  requireRpcId = true,
  onOutcome = null,
} = {}) {
  if (!enabled || typeof ctx?.on !== 'function' || !sessionInjection) return noopDispose();

  let disposed = false;
  const disposedAgents = new WeakSet();
  let pendingByAgent = new WeakMap();
  let lastOutcomes = new WeakMap();
  const stops = [];

  const isDisposed = agent => disposed || disposedAgents.has(agent);
  const getRecordSnapshot = () => [...(getRecords?.() ?? [])];

  // Provider errors may echo arbitrary inputs or unstructured secrets that
  // cannot be recognized by the sanitizer. Expose only fixed error labels.
  function warn(message) {
    try {
      logger?.warn?.(`Auto MCP: ${sanitizeErrorMessage(message)}`);
    } catch { /* diagnostics must not block input */ }
  }

  function emit(agent, details) {
    if (isDisposed(agent)) return;
    const outcome = { ...details, timestamp: Date.now() };
    lastOutcomes.set(agent, outcome);
    try { onOutcome?.(outcome, agent); } catch { warn('outcome observer failed'); }
  }

  function complete(agent, outcome) {
    const { activated, failed } = outcome;
    const status = failed.length
      ? (activated.length || failed.some(entry => entry.reason === 'activation-partial') ? 'partial' : 'failed')
      : (activated.length ? 'activated' : 'skipped');
    emit(agent, { ...outcome, status });
  }

  function readNames() {
    try {
      return [...(readObservedNames ? readObservedNames() : readHostToolNames(ctx.tools))];
    } catch {
      warn('observed tool names unavailable');
      return [];
    }
  }

  function allowedObservedTools(record, allRecords, observedList) {
    return [...new Set(observedList.filter(name => toolBelongsToConnection(record, name)
      && !toolPrefixConflicts(record, name, allRecords) && isToolAllowed(name, record) !== false))];
  }

  function cachedCandidateTools(record, allRecords) {
    let tools;
    try { tools = cachedToolsForRecord?.(record)?.entry?.tools; }
    catch { warn('cached tool names unavailable'); }
    if (!Array.isArray(tools)) return [];
    const names = tools.filter(tool => typeof tool?.name === 'string' && tool.name.trim())
      .map(tool => `mcp__${record.serverName.trim()}__${tool.name}`);
    return allowedObservedTools(record, allRecords, names);
  }

  function eligibleRecord(agent, target, records, conflicts) {
    const record = records.find(row => row?.key === target.connectionKey);
    if (!record || record.enabled === false || typeof record.serverName !== 'string'
        || !record.serverName.trim() || record.serverName.trim() !== target.serverName.trim()
        || conflicts.has(record.serverName.trim())) return null;
    try {
      if (normalizeInjectionMode(record.injectionMode) !== 'session') return null;
    } catch { return null; }
    return isRecordVisible(record, agent) === true ? record : null;
  }

  function freshTarget(agent, target) {
    const records = getRecordSnapshot();
    return { records, record: eligibleRecord(agent, target, records, conflictingServerNames(records)) };
  }

  function alreadyActive(status, tools) {
    const active = new Set((status.active ?? []).map(entry => entry.publicName));
    return tools.length > 0 && tools.every(name => active.has(name));
  }

  function activate(agent, record, tools, status, outcome) {
    if (isDisposed(agent)) return;
    const result = sessionInjection.activate(agent, {
      connectionKey: record.key,
      publicNames: tools,
      ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
      expectedRevision: status.revision,
      confirmed: true,
    });
    if (result?.partial) {
      outcome.failed.push({ serverName: record.serverName, reason: 'activation-partial' });
    } else if (result?.ok === false) {
      outcome.failed.push({ serverName: record.serverName, reason: 'activation-failed' });
    } else {
      outcome.activated.push({ serverName: record.serverName, publicNames: tools });
      try { onConsumersChanged?.(record.key); } catch { warn('consumer notification failed'); }
    }
  }

  function recordSkip(outcome, target, reason) {
    outcome.skipped.push({ serverName: target.serverName, reason });
  }

  function recordFailure(outcome, target, reason) {
    outcome.failed.push({ serverName: target.serverName, reason });
  }

  async function wakeAndActivateAll(agent, targets, outcome) {
    for (const { target, lifecycle } of targets) {
      if (isDisposed(agent)) return;
      let stage = 'revalidation-failed';
      try {
        let { record, records } = freshTarget(agent, target);
        if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
        if (lifecycle) {
          stage = 'lifecycle-unavailable';
          if (!await lifecycle) { recordFailure(outcome, target, stage); continue; }
          if (isDisposed(agent)) return;
          stage = 'revalidation-failed';
          ({ record, records } = freshTarget(agent, target));
          if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
        }
        if (typeof ensureWoken === 'function') {
          stage = 'wake-failed';
          const publicNames = cachedCandidateTools(record, records);
          if (isDisposed(agent)) return;
          const wake = await ensureWoken(record, { agent, explicit: true, ...(publicNames.length ? { publicNames } : {}) });
          if (wake?.ok === false) { recordFailure(outcome, target, stage); continue; }
        }
        if (isDisposed(agent)) return;
        stage = 'revalidation-failed';
        ({ record, records } = freshTarget(agent, target));
        if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
        stage = 'observed-tools-unavailable';
        const tools = allowedObservedTools(record, records, readNames());
        if (!tools.length) { recordFailure(outcome, target, 'no-observed-tools'); continue; }
        stage = 'status-unavailable';
        const status = sessionInjection.status(agent);
        if (alreadyActive(status, tools)) { recordSkip(outcome, target, 'already-active'); continue; }
        stage = 'activation-failed';
        activate(agent, record, tools, status, outcome);
      } catch {
        recordFailure(outcome, target, stage);
        warn(stage);
      }
    }
  }

  function claimed({ agent, message } = {}) {
    if (!agent || !message || isDisposed(agent)) return;
    const outcome = resultLists();
    try {
      if (classifyUserInput(message, agent, { requireRpcId }).source !== 'interactive') return;
      const text = extractUserText(message);
      const records = getRecordSnapshot();
      const groups = getDomainGroups?.(records) ?? [];
      const intent = parseAutoMcpIntent(text, {
        records, groups, scopeBindingForKey, maxTargets: maxTargetsPerMessage,
        isRecordVisible: record => isRecordVisible(record, agent) === true,
      });
      if (!intent.matched) {
        if (intent.genericMcpMention) emit(agent, {
          ...outcome, status: 'ambiguous', reason: intent.reason, candidates: intent.ambiguousCandidates,
        });
        return;
      }

      const observedNames = readNames();
      const conflicts = conflictingServerNames(records);
      const asyncTargets = [];
      for (const target of intent.targets) {
        if (isDisposed(agent)) return;
        let stage = 'revalidation-failed';
        try {
          const record = eligibleRecord(agent, target, records, conflicts);
          if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
          stage = 'status-unavailable';
          const status = sessionInjection.status(agent);
          stage = 'lifecycle-unavailable';
          const life = getLifecycleStatus?.(record);
          // Attach a rejection handler now, even if this wake is queued behind
          // a different target, or a later revalidation discards this target.
          const lifecycle = typeof life?.then === 'function'
            ? Promise.resolve(life).then(() => true, () => false) : null;
          const needsWake = lifecycle || life?.dormant === true || WAKE_STATES.has(life?.state);
          stage = 'observed-tools-unavailable';
          const tools = allowedObservedTools(record, records, observedNames);
          if (!needsWake && alreadyActive(status, tools)) {
            recordSkip(outcome, target, 'already-active');
          } else if (!needsWake && tools.length) {
            // The Host may resolve tools immediately after the claim callback.
            stage = 'activation-failed';
            activate(agent, record, tools, status, outcome);
          } else {
            asyncTargets.push({ target, lifecycle });
          }
        } catch {
          recordFailure(outcome, target, stage);
          warn(stage);
        }
      }
      if (!asyncTargets.length) { complete(agent, outcome); return; }
      if (isDisposed(agent)) return;
      const previous = pendingByAgent.get(agent);
      const run = () => wakeAndActivateAll(agent, asyncTargets, outcome);
      const pending = (previous ? previous.then(run, run) : run()).finally(() => {
        if (pendingByAgent.get(agent) === pending) pendingByAgent.delete(agent);
        complete(agent, outcome);
      });
      pendingByAgent.set(agent, pending);
    } catch {
      warn('intent evaluation failed');
      emit(agent, { ...outcome, status: 'failed', reason: 'intent-unavailable' });
    }
  }

  async function preStep({ agent, signal } = {}, next) {
    const pending = agent && pendingByAgent.get(agent);
    if (!pending) return next();
    const wait = await waitForPending(pending, wakeTimeoutMs, signal);
    if (signal?.aborted || wait === 'aborted') return { kind: 'reject' };
    if (wait === 'timeout' && !isDisposed(agent)) {
      warn('wake wait timed out; continuing without waiting for activation');
      emit(agent, { ...resultLists(), status: 'timeout', reason: 'wake-timeout' });
    }
    return next();
  }

  function forget({ agent } = {}) {
    if (!agent) return;
    disposedAgents.add(agent);
    pendingByAgent.delete(agent);
    lastOutcomes.delete(agent);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    while (stops.length) {
      try { stops.pop()(); } catch { warn('event unsubscription failed'); }
    }
    pendingByAgent = new WeakMap();
    lastOutcomes = new WeakMap();
  }
  dispose.getLastOutcome = agent => lastOutcomes.get(agent) ?? null;

  try {
    for (const [name, listener] of [
      ['agent/inbox/claimed', claimed], ['agent/pre-step', preStep], ['agent/disposed', forget],
    ]) {
      const stop = ctx.on(name, listener);
      if (typeof stop !== 'function') throw new Error('event disposer required');
      stops.push(stop);
    }
  } catch {
    dispose();
    warn('event subscription failed');
    return noopDispose();
  }
  return dispose;
}
