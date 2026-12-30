import { classifyUserInput, extractUserText, parseAutoMcpIntent } from './auto-mcp-intent.js';
import { readHostToolNames } from './host-tool-names.js';
import { sanitizeErrorMessage } from './lazy-spawn.js';
import { normalizeInjectionMode } from './session-injection.js';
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

async function waitForPending(pending, timeoutMs, signal, cancel) {
  if (signal?.aborted) { cancel(); return 'aborted'; }
  let timer;
  let abort;
  try {
    const boundary = new Promise(resolve => {
      // Invalidate the request before resolving the race. The provider may
      // settle in the same tick as the timer or abort notification.
      timer = setTimeout(() => { cancel(); resolve('timeout'); }, timeoutMs);
      abort = () => { cancel(); resolve('aborted'); };
      signal?.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([pending.then(() => 'settled', () => 'settled'), boundary]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

export function registerAutoMcpActivator(ctx, {
  enabled = false,
  getRecords,
  getDomainGroups,
  cachedToolsForRecord,
  sessionInjection,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  isCurrentAgent = agent => typeof ctx.agents?.get !== 'function' || ctx.agents.get(agent.id) === agent,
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
  if (enabled !== true || typeof ctx?.on !== 'function' || !sessionInjection) return noopDispose();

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

  function activate(agent, record, tools, expectedRevision, outcome) {
    if (isDisposed(agent)) return;
    const result = sessionInjection.activate(agent, {
      connectionKey: record.key,
      publicNames: tools,
      expectedRevision,
      confirmed: true,
    });
    if (result?.partial) {
      outcome.failed.push({ serverName: record.serverName, reason: 'activation-partial' });
    } else if (result?.ok === false) {
      outcome.failed.push({ serverName: record.serverName, reason: 'activation-failed' });
    } else {
      outcome.activated.push({ serverName: record.serverName, publicNames: tools });
      try { onConsumersChanged?.(record.key); } catch { warn('consumer notification failed'); }
      return result?.mutationRevision;
    }
  }

  function recordSkip(outcome, target, reason) {
    outcome.skipped.push({ serverName: target.serverName, reason });
  }

  function recordFailure(outcome, target, reason) {
    outcome.failed.push({ serverName: target.serverName, reason });
  }

  function stopped(request) {
    return isDisposed(request.agent) || request.controller.signal.aborted || performance.now() >= request.deadline;
  }

  function currentStatus(request, expectedRevision) {
    const { agent, workspaceId } = request;
    if (stopped(request) || !isCurrentAgent(agent)) return null;
    const status = sessionInjection.status(agent);
    return !stopped(request) && status.workspaceId === workspaceId && status.revision === expectedRevision ? status : null;
  }

  async function wakeAndActivateAll(request, targets, outcome, startingRevision) {
    const { agent, controller } = request;
    let expectedRevision = startingRevision;
    for (const { target, lifecycle } of targets) {
      let stage = 'revalidation-failed';
      try {
        if (!currentStatus(request, expectedRevision)) { recordSkip(outcome, target, 'stale-request'); return; }
        let { record, records } = freshTarget(agent, target);
        if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
        if (lifecycle) {
          stage = 'lifecycle-unavailable';
          const ready = await lifecycle;
          if (!currentStatus(request, expectedRevision)) { recordSkip(outcome, target, 'stale-request'); return; }
          if (!ready) { recordFailure(outcome, target, stage); continue; }
          stage = 'revalidation-failed';
          ({ record, records } = freshTarget(agent, target));
          if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
        }
        if (typeof ensureWoken === 'function') {
          stage = 'wake-failed';
          const publicNames = cachedCandidateTools(record, records);
          if (stopped(request)) return;
          const wake = await ensureWoken(record, { agent, signal: controller.signal, explicit: true,
            ...(publicNames.length ? { publicNames } : {}) });
          if (stopped(request)) return;
          if (wake?.ok === false) { recordFailure(outcome, target, stage); continue; }
        }
        if (stopped(request)) return;
        stage = 'revalidation-failed';
        ({ record, records } = freshTarget(agent, target));
        if (!record) { recordSkip(outcome, target, 'ineligible'); continue; }
        stage = 'observed-tools-unavailable';
        const tools = allowedObservedTools(record, records, readNames());
        if (!tools.length) { recordFailure(outcome, target, 'no-observed-tools'); continue; }
        stage = 'status-unavailable';
        const status = currentStatus(request, expectedRevision);
        if (!status) { recordSkip(outcome, target, 'stale-request'); return; }
        if (alreadyActive(status, tools)) { recordSkip(outcome, target, 'already-active'); continue; }
        stage = 'activation-failed';
        // The controller rechecks registration/ownership, visibility, stdio and
        // governance before mutation. Only a commit made by this request may
        // advance its expected revision for a subsequent target.
        const mutationRevision = activate(agent, record, tools, expectedRevision, outcome);
        if (mutationRevision === expectedRevision + 1) expectedRevision = mutationRevision;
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
      // Stripping quotes/code or truncating can turn prose into a standalone
      // selector. Use it only for suggestions unless the raw text agrees.
      const allowActivation = text === extractUserText(message, {
        stripQuotedAndCode: false, rejectTruncated: true,
      });
      const records = getRecordSnapshot();
      const groups = getDomainGroups?.(records) ?? [];
      const intent = parseAutoMcpIntent(text, {
        records, groups, scopeBindingForKey, maxTargets: maxTargetsPerMessage, allowActivation,
        isRecordVisible: record => isRecordVisible(record, agent) === true,
      });
      if (!intent.matched) {
        if (intent.genericMcpMention) emit(agent, {
          ...outcome, status: 'ambiguous', reason: intent.reason, candidates: intent.ambiguousCandidates,
        });
        else if (intent.suggestedCandidates?.length) emit(agent, {
          ...outcome, status: 'suggested', reason: intent.reason, candidates: intent.suggestedCandidates,
        });
        return;
      }

      if (!isCurrentAgent(agent)) return;
      const snapshot = sessionInjection.status(agent);
      const request = { agent, workspaceId: snapshot.workspaceId, controller: new AbortController(), deadline: Infinity };
      let expectedRevision = snapshot.revision;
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
          const status = currentStatus(request, expectedRevision);
          if (!status) { recordSkip(outcome, target, 'stale-request'); break; }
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
            const mutationRevision = activate(agent, record, tools, expectedRevision, outcome);
            if (mutationRevision === expectedRevision + 1) expectedRevision = mutationRevision;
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
      const queue = pendingByAgent.get(agent) ?? new Set();
      pendingByAgent.set(agent, queue);
      const previous = [...queue].at(-1)?.pending;
      const run = () => wakeAndActivateAll(request, asyncTargets, outcome, expectedRevision);
      request.pending = (previous ? previous.then(run, run) : run()).finally(() => {
        queue.delete(request);
        if (!stopped(request)) complete(agent, outcome);
      });
      queue.add(request);
    } catch {
      warn('intent evaluation failed');
      emit(agent, { ...outcome, status: 'failed', reason: 'intent-unavailable' });
    }
  }

  async function preStep({ agent, signal } = {}, next) {
    const queue = agent && pendingByAgent.get(agent);
    if (!queue?.size) return next();
    const requests = [...queue];
    const deadline = performance.now() + wakeTimeoutMs;
    for (const request of requests) request.deadline = Math.min(request.deadline, deadline);
    const cancel = () => {
      for (const request of requests) {
        queue.delete(request);
        request.controller.abort();
      }
    };
    const wait = await waitForPending(requests.at(-1).pending, wakeTimeoutMs, signal, cancel);
    if (signal?.aborted || wait === 'aborted') return { kind: 'reject' };
    if ((wait === 'timeout' || performance.now() >= deadline) && !isDisposed(agent)) {
      cancel();
      warn('wake wait timed out; continuing without waiting for activation');
      emit(agent, { ...resultLists(), status: 'timeout', reason: 'wake-timeout' });
    }
    return next();
  }

  function forget({ agent } = {}) {
    if (!agent) return;
    disposedAgents.add(agent);
    for (const request of pendingByAgent.get(agent) ?? []) request.controller.abort();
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
