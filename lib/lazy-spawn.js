/**
 * B0 startup screening + B1 controlled cold-wake controller (hardened).
 *
 * Scope boundary:
 * - B0: optionally defer creating Host entries at startup according to
 *   explicit, independent switches (scopeFirstStartup, sessionLazyStartup,
 *   allowlistLazyStartup). Deferring NEVER calls disable() on existing or
 *   unknown Host entries. When all three switches are off the controller is
 *   a zero-behavior-change pass-through.
 * - B0 bypass guards: let OAuth refresh and background discovery skip deferred
 *   or otherwise cold connections instead of waking them or marking them failed.
 * - B1: provide an explicit, single-flight, generation- and epoch-tracked
 *   wake() path with timeout isolation, late-mount compensation, sticky
 *   collision locks, repeated caller-access revalidation, stdio confirmation
 *   respect, and strict target-tool verification with real owner proof.
 * - B2/B3 (stop / reclaim) are intentionally NOT implemented here and always
 *   fail closed as blocked. No timers for idle lifecycle, no idleTtl, no
 *   processExited fabrication, and no external Node binary swapping.
 */

import { createHash } from 'node:crypto';
import { DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS } from './constants.js';
import { connectionVisibleInWorkspace } from './connection-scopes.js';
import {
  DELEGATION_GRANT_MODES,
  createDelegatedReadinessProof,
  deriveGrantMode,
  validateOwnerProofEntry,
  validateOwnerProofMap,
  validateStrictDelegatedRecord,
} from './delegation-contract.js';
import { isSessionAllowed, requiresSessionAllowlist } from './session-allowlist.js';
import { normalizeInjectionMode } from './session-injection.js';
import { DEFAULT_IDLE_RECLAIM_MS, resolveEffectiveProcessMode } from './process-mode.js';
import { conflictingServerNames, toolBelongsToConnection, toolPrefixConflicts } from './tool-ownership.js';

export const LAZY_STATES = Object.freeze([
  'deferred',
  'waking',
  'mounted',
  'ready',
  'registered',
  'loader-applied',
  'unverified',
  'unconfirmed',
  'blocked',
  'failed',
  'unknown',
  'disabled',
  'disposed',
]);

/** States in which OAuth refresh / background discovery must stay away. */
const COLD_SKIP_STATES = new Set([
  'deferred',
  'unverified',
  'waking',
  'unconfirmed',
  'blocked',
  'unknown',
  'failed',
]);

const COLLISION_REASONS = new Set([
  'pre-existing-same-name',
  'overlapping-server-prefix',
  'registration-owner-mismatch',
  'ambiguous-registration',
]);

const MAX_SANITIZED_ERROR_LENGTH = 160;

function safeMode(record) {
  try {
    if (requiresSessionAllowlist(record)) {
      return record?.injectionMode === 'session-allowlist' ? 'session-allowlist' : 'unknown';
    }
    return normalizeInjectionMode(record?.injectionMode);
  } catch {
    return 'unknown';
  }
}

/**
 * P0-1: a record is lazy-enabled only when the switch for its own mode is on.
 * Unknown modes are lazy-enabled only when at least one switch is on (and then
 * they fail closed into 'defer' inside evaluateStartupProvision).
 */
export function isEnabledForRecord(record, flags = {}) {
  if (!record || typeof record !== 'object' || typeof record.key !== 'string' || !record.key) return false;
  if (flags?.enableProcessMode === true && resolveEffectiveProcessMode(record) === 'on-demand') return true;
  const mode = safeMode(record);
  const scopeOn = flags?.scopeFirstStartup === true;
  const sessionOn = flags?.sessionLazyStartup === true;
  const allowlistOn = flags?.allowlistLazyStartup === true;
  if (mode === 'always') return scopeOn;
  if (mode === 'session') return sessionOn;
  if (mode === 'session-allowlist') return allowlistOn;
  return scopeOn || sessionOn || allowlistOn;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const name of Object.keys(value).sort()) {
      sorted[name] = canonicalize(value[name]);
    }
    return sorted;
  }
  if (value === undefined) return null;
  return value;
}

function uniqueNames(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim()))].sort();
}

function hasOverlappingServerPrefix(record, publicName, allRecords) {
  if (!record?.serverName || typeof publicName !== 'string') return true;
  const ownPrefix = 'mcp__' + record.serverName + '__';
  if (!publicName.startsWith(ownPrefix)) return true;
  const rows = Array.isArray(allRecords) ? allRecords : [];
  for (const other of rows) {
    if (!other || other.key === record.key || typeof other.serverName !== 'string' || !other.serverName) continue;
    const otherPrefix = 'mcp__' + other.serverName + '__';
    if (publicName.startsWith(otherPrefix)) return true;
  }
  return false;
}

/**
 * Strip URLs, credentials, bearer tokens, and command lines from any message
 * before it is stored in lastError or exposed through statusOf()/snapshot().
 */
export function sanitizeErrorMessage(raw) {
  if (raw === null || raw === undefined) return null;
  let text = typeof raw === 'string'
    ? raw
    : String(raw && typeof raw === 'object' && raw.message !== undefined ? raw.message : raw);
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  if (!text) return null;
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[url]');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  text = text.replace(/\bBasic\s+[^\s,;]+/gi, 'Basic [redacted]');
  text = text.replace(/(["']?)(authorization|cookie|set-cookie|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|password|passwd|pwd|secret|credential|client[_-]?secret)\1\s*[:=]\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, '$1$2$1=[redacted]');
  text = text.replace(/\b(Command failed|command|cmd|exec|spawn(?:ed)?|execFile|execSync|spawnSync)\b[^\n]*/gi, (match) => {
    if (/^spawn\s+(ENOENT|EACCES|EPERM|ETIMEDOUT|EINVAL)$/i.test(match.trim())) {
      return match.trim();
    }
    const head = match.split(/\s+/)[0];
    return head + ' [redacted]';
  });
  text = text.replace(/\b[A-Za-z]:\\[^\s]+/g, '[path]');
  if (text.length > MAX_SANITIZED_ERROR_LENGTH) {
    text = text.slice(0, MAX_SANITIZED_ERROR_LENGTH - 3) + '...';
  }
  return text;
}

export function createLazySpawnController({
  scopeFirstStartup = false,
  sessionLazyStartup = false,
  allowlistLazyStartup = false,
  enableProcessMode = true,
  idleReclaimMs = DEFAULT_IDLE_RECLAIM_MS,
  defaultWakeTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  getLatestRecord = () => null,
  getAllRecords = () => [],
  getScopeBinding = () => { throw new Error('scope binding reader unavailable'); },
  getLiveAgents = null,
  workspaceIdForAgent = () => null,
  isRecordVisible = () => false,
  isToolAllowed = () => false,
  isStdioConfirmed = () => false,
  configFingerprint = null,
  provisionRecord = async () => ({ status: 'blocked', reason: 'provision-handler-missing' }),
  readRegisteredTools = () => ({ supported: false, tools: [] }),
  getRegistrationOwner = null,
  allowNameOnlyRegistration = false,
  onLateMount = null,
  getScopeRevision = () => null,
  getExtraConfigRevision = () => null,
  isAccessBlocked = () => null,
  checkConsumers = null,
  disableEntry = null,
  verifyStopped = null,
  now = () => Date.now(),
  logger = null,
} = {}) {
  const effectiveIdleReclaimMs = Number.isFinite(Number(idleReclaimMs)) && Number(idleReclaimMs) > 0
    ? Math.floor(Number(idleReclaimMs))
    : 0;
  const flags = Object.freeze({
    scopeFirstStartup: scopeFirstStartup === true,
    sessionLazyStartup: sessionLazyStartup === true,
    allowlistLazyStartup: allowlistLazyStartup === true,
    enableProcessMode: enableProcessMode !== false,
    idleReclaimMs: effectiveIdleReclaimMs,
    explicitStop: true,
    autoReclaim: effectiveIdleReclaimMs > 0,
    allowNameOnlyRegistration: allowNameOnlyRegistration === true,
  });

  const recordEnabled = (record) => isEnabledForRecord(record, flags);

  let disposed = false;
  let nextGeneration = 0;
  /** @type {Map<string, { state: string, generation: number, reason: string, updatedAt: number, lastError: string | null, fingerprint: string | null }>} */
  const entries = new Map();
  /** @type {Map<string, { token: symbol, generation: number, fingerprint: string, capturedEpoch: number, cancelled: boolean, cancelReason: string | null, lateReported: boolean, promise: Promise<any> }>} */
  const flights = new Map();
  /** Sticky set of keys that have EVER been deferred or woken as lazy. */
  const managedKeys = new Set();
  /** Persistent collision lock: key -> { fingerprint, names: Set<string>, reason }. */
  const blockedCollisions = new Map();
  /** Tombstone epochs per key; bumped on forget(), dispose(), and superseding cancel. */
  const epochs = new Map();
  /**
   * P1-2: per-connection exclusive transition gate with token ownership:
   * key -> { kind: 'waking' | 'stopping' | 'transition', token: symbol }. A
   * flight may only release the gate it holds; a superseded/cancelled flight
   * can never clear a newer flight's gate.
   */
  const activeGates = new Map();
  /** Local in-flight tool call counter per connection key. */
  const inFlightCalls = new Map();
  let stopCallTracking = null;
  /** Conservative idle reclaim timers: key -> { timer, fireAt }. */
  const idleTimers = new Map();
  /** Last block reason recorded by stop()/reclaim() for honest status rendering. */
  const lastBlockReasons = new Map();
  const RUNNING_STATES = new Set(['mounted', 'ready', 'registered', 'loader-applied']);

  /**
   * Acquire the per-connection transition gate.
   * - 'stopping' is exclusive against any existing gate.
   * - A newer 'waking' flight supersedes an older 'waking' gate (fresh token),
   *   so the old flight's release becomes a no-op.
   */
  function acquireGate(key, kind) {
    const current = activeGates.get(key);
    if (current) {
      if (kind !== 'waking' || current.kind !== 'waking') return null;
    }
    const token = Symbol(kind);
    activeGates.set(key, { kind, token });
    return token;
  }

  /** Release the gate only if the caller still owns it (token match). */
  function releaseGate(key, token) {
    const current = activeGates.get(key);
    if (current && current.token === token) {
      activeGates.delete(key);
      return true;
    }
    return false;
  }

  /**
   * Acquire an exclusive transition gate (e.g. for mode switches). Cancels any
   * in-flight waking flight first via bumpEpoch, then fails if a stopping or
   * transition gate is already active.
   */
  function beginTransition(key) {
    if (disposed) return { ok: false, reason: 'controller-disposed' };
    if (typeof key !== 'string' || !key) return { ok: false, reason: 'invalid-record' };
    const current = activeGates.get(key);
    if (current && (current.kind === 'stopping' || current.kind === 'transition')) {
      return { ok: false, reason: 'transition-in-progress' };
    }
    const epoch = bumpEpoch(key);
    const token = Symbol('transition');
    activeGates.set(key, { kind: 'transition', token });
    return { ok: true, token, epoch };
  }

  /** Release a transition gate only when the caller's token matches. */
  function endTransition(key, token) {
    if (typeof key !== 'string' || !key || !token) return false;
    if (activeGates.get(key)?.token !== token) return false;
    return releaseGate(key, token);
  }

  function clearIdleTimer(key) {
    const pending = idleTimers.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    idleTimers.delete(key);
  }

  function isPersistent(recordOrKey) {
    const record = typeof recordOrKey === 'string' ? getLatestRecord(recordOrKey) : recordOrKey;
    if (!record) return false;
    return resolveEffectiveProcessMode(record) === 'persistent';
  }

  function readConsumersSafe(key, overrideCheck) {
    const fn = typeof overrideCheck === 'function' ? overrideCheck : checkConsumers;
    if (typeof fn !== 'function') return { ok: false, reason: 'consumers-unknown', unknown: true };
    let res;
    try {
      res = fn(key);
    } catch {
      return { ok: false, reason: 'consumers-unknown', unknown: true };
    }
    if (!res || typeof res !== 'object' || res.unknown === true) {
      return { ok: false, reason: 'consumers-unknown', unknown: true };
    }
    const activeSessions = res.activeSessions;
    const inFlight = res.inFlight;
    if (!Number.isInteger(activeSessions) || activeSessions < 0) {
      return { ok: false, reason: 'consumers-unknown', unknown: true };
    }
    if (res.inFlightUnknown || !Number.isInteger(inFlight) || inFlight < 0) {
      return { ok: true, activeSessions, inFlight: null, inFlightUnknown: true };
    }
    return { ok: true, activeSessions, inFlight };
  }

  const resolveConfigFingerprint = typeof configFingerprint === 'function'
    ? configFingerprint
    : defaultConfigFingerprint;

  function currentEpoch(key) {
    return epochs.get(key) ?? 0;
  }

  function bumpEpoch(key) {
    const next = currentEpoch(key) + 1;
    epochs.set(key, next);
    const flight = flights.get(key);
    if (flight) {
      flight.cancelled = true;
      flight.cancelReason = 'epoch-bumped';
      if (flight.gateToken) {
        const currentGate = activeGates.get(key);
        if (currentGate && currentGate.kind === 'waking' && currentGate.token === flight.gateToken) {
          releaseGate(key, flight.gateToken);
        }
      }
      flights.delete(key);
    }
    clearIdleTimer(key);
    return next;
  }

  function captureState(key) {
    const exists = entries.has(key);
    const entry = exists ? entries.get(key) : null;
    return {
      exists,
      entry: entry ? { ...entry } : null,
      lastBlockReason: lastBlockReasons.get(key) ?? null,
      hadIdleTimer: idleTimers.has(key),
    };
  }

  function restoreState(key, snap, record) {
    if (typeof key !== 'string' || !key) return;
    if (!snap?.exists) {
      entries.delete(key);
    } else if (snap.entry && typeof snap.entry === 'object') {
      if (snap.entry.state === 'waking' && !flights.has(key)) {
        const nextState = (record && resolveEffectiveProcessMode(record) === 'on-demand')
          ? 'deferred'
          : 'unknown';
        entries.set(key, { ...snap.entry, state: nextState, reason: 'wake-cancelled' });
      } else {
        entries.set(key, { ...snap.entry });
      }
    } else {
      entries.delete(key);
    }
    if (snap?.lastBlockReason === null || snap?.lastBlockReason === undefined) {
      lastBlockReasons.delete(key);
    } else {
      lastBlockReasons.set(key, snap.lastBlockReason);
    }
    clearIdleTimer(key);
    if (snap?.hadIdleTimer && record && typeof record === 'object') {
      notifyConsumersChanged(key, { record });
    }
  }

  function readRevision(reader, args) {
    try {
      const value = typeof reader === 'function' ? reader(...args) : null;
      return value === undefined ? null : canonicalize(value);
    } catch {
      return 'unavailable';
    }
  }

  /**
   * P0-4: canonical redacted configuration fingerprint (SHA-256 hex digest).
   * Raw env/header/auth secret values never appear in the returned value.
   */
  function defaultConfigFingerprint(record) {
    const authSource = record && typeof record.auth === 'object' && record.auth ? record.auth : null;
    const auth = authSource ? {
      grantKey: authSource.grantKey ?? null,
      mode: authSource.mode ?? null,
      clientId: authSource.clientId ?? null,
      resource: authSource.resource ?? null,
    } : null;
    const allowlist = record && record.sessionAllowlist && typeof record.sessionAllowlist === 'object'
      ? record.sessionAllowlist
      : null;
    const sessionIds = allowlist && Array.isArray(allowlist.sessionIds)
      ? [...new Set(allowlist.sessionIds.filter((id) => typeof id === 'string'))].sort()
      : [];
    const payload = {
      key: record?.key ?? null,
      connectorId: record?.connectorId ?? null,
      serverKey: record?.serverKey ?? null,
      serverName: record?.serverName ?? null,
      transport: record?.transport ?? null,
      command: record?.command ?? null,
      args: Array.isArray(record?.args) ? record.args : null,
      cwd: record?.cwd ?? null,
      url: record?.url ?? null,
      injectionMode: record?.injectionMode ?? null,
      stdioLaunchConfirmed: record?.stdioLaunchConfirmed === true,
      stdioLaunchFingerprint: record?.stdioLaunchFingerprint ?? null,
      enabled: record?.enabled !== false,
      localOverrides: canonicalize(record?.localOverrides ?? null),
      env: canonicalize(record?.env ?? null),
      headers: canonicalize(record?.headers ?? null),
      auth,
      sessionAllowlist: { sessionIds },
      // P0-5: hash this record's own scope binding instead of the unrelated
      // global scope revision, so editing another project's scope never
      // invalidates this record's fingerprint. Fall back to the global
      // revision only when the binding reader is unavailable.
      scope: readOwnScopeForFingerprint(record?.key),
      extra: readRevision(getExtraConfigRevision, [record]),
    };
    return 'sha256:' + createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  function readOwnScopeForFingerprint(key) {
    let binding;
    try {
      binding = typeof key === 'string' && key ? getScopeBinding(key) : null;
    } catch {
      return { revision: readRevision(getScopeRevision, []) };
    }
    return { binding: canonicalize(binding ?? null) };
  }

  function fingerprintOf(record) {
    try {
      const value = resolveConfigFingerprint(record);
      if (typeof value === 'string') return value;
      return JSON.stringify(canonicalize(value));
    } catch {
      return 'unavailable';
    }
  }

  function setEntry(key, patch) {
    if (!key) return null;
    const prev = entries.get(key);
    const hasExplicitPre = Object.prototype.hasOwnProperty.call(patch, 'preExistingNames');
    const preExistingNames = hasExplicitPre
      ? (patch.preExistingNames instanceof Set ? new Set(patch.preExistingNames) : undefined)
      : (patch.generation === undefined || patch.generation === prev?.generation
        ? prev?.preExistingNames : undefined);
    const next = {
      state: patch.state ?? prev?.state ?? 'unknown',
      generation: patch.generation ?? prev?.generation ?? 0,
      reason: patch.reason ?? prev?.reason ?? '',
      updatedAt: now(),
      lastError: patch.lastError !== undefined ? patch.lastError : (prev?.lastError ?? null),
      fingerprint: patch.fingerprint !== undefined ? patch.fingerprint : (prev?.fingerprint ?? null),
      preExistingNames,
    };
    entries.set(key, next);
    return next;
  }

  function notifyLateMount(live, payload) {
    if (typeof onLateMount !== 'function') return;
    try {
      const result = onLateMount(live, payload);
      if (result && typeof result.then === 'function') {
        result.catch(() => {});
      }
    } catch {
      // Compensation is best-effort; never let a listener failure escape.
    }
  }

  /**
   * P0-3: a flight may only write entries while it is still the live flight for
   * the current epoch and no newer generation has claimed the key.
   */
  function canWriteForFlight(key, capturedEpoch, generation, flight) {
    if (disposed) return false;
    if (currentEpoch(key) !== capturedEpoch) return false;
    if ((entries.get(key)?.generation ?? 0) > generation) return false;
    if (flight && flights.get(key) !== flight) return false;
    return true;
  }

  function writeFlightEntry(flight, patch) {
    if (flight.cancelled) return false;
    if (!canWriteForFlight(flight.key, flight.capturedEpoch, flight.generation, flight)) return false;
    setEntry(flight.key, { ...patch, generation: flight.generation });
    return true;
  }

  function readLiveAgents() {
    if (typeof getLiveAgents !== 'function') return { ok: false, agents: [] };
    try {
      const list = getLiveAgents();
      if (!Array.isArray(list)) return { ok: false, agents: [] };
      return { ok: true, agents: list };
    } catch (error) {
      logger?.warn?.('lazy-spawn read live agents failed: ' + sanitizeErrorMessage(error));
      return { ok: false, agents: [] };
    }
  }

  function anyMatchingWorkspaceAgent(binding) {
    const live = readLiveAgents();
    if (!live.ok) return { known: false, matched: false };
    for (const agent of live.agents) {
      try {
        const workspaceId = workspaceIdForAgent(agent);
        if (connectionVisibleInWorkspace(binding, workspaceId)) {
          return { known: true, matched: true };
        }
      } catch {
        return { known: false, matched: false };
      }
    }
    return { known: true, matched: false };
  }

  function anyAllowlistedVisibleAgent(record) {
    const live = readLiveAgents();
    if (!live.ok) return { known: false, matched: false };
    for (const agent of live.agents) {
      try {
        if (isSessionAllowed(record, agent) && isRecordVisible(record, agent)) {
          return { known: true, matched: true };
        }
      } catch {
        return { known: false, matched: false };
      }
    }
    return { known: true, matched: false };
  }

  /**
   * B0 startup decision. Never calls provision() or disable(); only marks the
   * key as lazily managed when the decision is to defer.
   */
  function evaluateStartupProvision(record) {
    if (disposed) return { action: 'skip', reason: 'controller-disposed' };
    if (!record || typeof record.key !== 'string' || !record.key) {
      return { action: 'skip', reason: 'invalid-record' };
    }
    if (record.enabled === false) {
      return { action: 'skip', reason: 'disabled' };
    }
    let decision;
    if (flags.enableProcessMode && resolveEffectiveProcessMode(record) === 'on-demand') {
      decision = { action: 'defer', reason: 'on-demand' };
    } else if (!flags.scopeFirstStartup && !flags.sessionLazyStartup && !flags.allowlistLazyStartup) {
      decision = flags.enableProcessMode
        ? { action: 'provision', reason: 'persistent-mode' }
        : { action: 'provision', reason: 'all-lazy-flags-disabled' };
    } else {
      const mode = safeMode(record);
      if (mode === 'unknown') {
        decision = { action: 'defer', reason: 'unknown-mode-fail-closed' };
      } else if (mode === 'session-allowlist') {
        if (!flags.allowlistLazyStartup) {
          decision = { action: 'provision', reason: 'allowlist-lazy-disabled' };
        } else {
          const match = anyAllowlistedVisibleAgent(record);
          decision = !match.known
            ? { action: 'defer', reason: 'agents-unavailable-fail-closed' }
            : (match.matched
              ? { action: 'provision', reason: 'allowlisted-live-session' }
              : { action: 'defer', reason: 'no-allowlisted-live-session' });
        }
      } else if (mode === 'session') {
        decision = flags.sessionLazyStartup
          ? { action: 'defer', reason: 'session-lazy-startup' }
          : { action: 'provision', reason: 'session-lazy-disabled' };
      } else {
        // mode === 'always'
        if (!flags.scopeFirstStartup) {
          decision = { action: 'provision', reason: 'scope-first-disabled' };
        } else {
          let binding;
          try {
            binding = getScopeBinding(record.key);
          } catch (error) {
            logger?.warn?.('lazy-spawn read scope binding failed: ' + sanitizeErrorMessage(error));
            decision = { action: 'defer', reason: 'scope-unavailable-fail-closed' };
          }
          if (!decision) {
            if (!binding || typeof binding !== 'object') {
              decision = { action: 'defer', reason: 'scope-missing-fail-closed' };
            } else if (binding.global === true) {
              decision = { action: 'provision', reason: 'global-always' };
            } else if (!Array.isArray(binding.projects) || binding.projects.length === 0) {
              decision = { action: 'defer', reason: 'hidden-no-workspace' };
            } else {
              const match = anyMatchingWorkspaceAgent(binding);
              decision = !match.known
                ? { action: 'defer', reason: 'agents-unavailable-fail-closed' }
                : (match.matched
                  ? { action: 'provision', reason: 'active-workspace-match' }
                  : { action: 'defer', reason: 'no-matching-live-workspace' });
            }
          }
        }
      }
    }
    if (decision.action === 'defer') managedKeys.add(record.key);
    return decision;
  }

  function markDeferred(record, reason = 'deferred-at-startup') {
    if (!record?.key) return null;
    if (entries.get(record.key)?.state === 'unverified') return entries.get(record.key);
    managedKeys.add(record.key);
    return setEntry(record.key, {
      state: 'deferred',
      reason,
      lastError: null,
      fingerprint: fingerprintOf(record),
    });
  }

  function noteProvisionOutcome(record, outcome = {}) {
    if (!record?.key) return null;
    if (outcome?.expectedEpoch !== undefined) {
      if (currentEpoch(record.key) !== outcome.expectedEpoch) {
        return { ok: false, reason: 'superseded-by-transition' };
      }
    } else {
      bumpEpoch(record.key);
    }
    const status = outcome.status ?? 'unknown';
    const fingerprint = fingerprintOf(record);
    const rawError = outcome.error ?? outcome.message;
    if (status === 'unconfirmed') {
      return setEntry(record.key, {
        state: 'unconfirmed',
        reason: outcome.reason ?? 'stdio-confirmation-required',
        fingerprint,
      });
    }
    if (status === 'blocked' || status === 'legacy-blocked') {
      return setEntry(record.key, {
        state: 'blocked',
        reason: outcome.reason ?? status,
        lastError: rawError !== undefined ? sanitizeErrorMessage(rawError) : null,
        fingerprint,
      });
    }
    if (status === 'mounted' || status === 'ready') {
      const hasExplicitPre = Object.prototype.hasOwnProperty.call(outcome, 'preExistingNames');
      const isFreshMount = outcome.freshMount === true || hasExplicitPre;
      // A remount always starts a new generation, even if the Host read failed
      // or a caller carried over an old generation with the status update.
      const generation = isFreshMount ? ++nextGeneration
        : outcome.generation ?? (entries.get(record.key)?.generation || ++nextGeneration);
      if (Number.isSafeInteger(generation)) nextGeneration = Math.max(nextGeneration, generation);
      return setEntry(record.key, {
        state: status,
        generation,
        reason: outcome.reason ?? status,
        lastError: null,
        fingerprint,
        ...(isFreshMount ? { preExistingNames: outcome.preExistingNames } : {}),
      });
    }
    if (status === 'registered' || status === 'loader-applied') {
      return setEntry(record.key, {
        state: status,
        reason: outcome.reason ?? status,
        lastError: null,
        fingerprint,
      });
    }
    if (status === 'disabled') {
      return setEntry(record.key, {
        state: 'disabled',
        reason: outcome.reason ?? 'disabled',
        lastError: null,
        fingerprint,
      });
    }
    if (status === 'failed') {
      return setEntry(record.key, {
        state: 'failed',
        preExistingNames: undefined,
        reason: outcome.reason ?? 'provision-failed',
        lastError: rawError !== undefined ? sanitizeErrorMessage(rawError) : null,
        fingerprint,
      });
    }
    return setEntry(record.key, {
      state: 'unknown',
      reason: outcome.reason ?? 'unverified-outcome',
      lastError: rawError !== undefined ? sanitizeErrorMessage(rawError) : null,
      fingerprint,
    });
  }

  function isDeferred(key) {
    return entries.get(key)?.state === 'deferred';
  }

  function isWaking(key) {
    const flight = flights.get(key);
    return (Boolean(flight) && !flight.cancelled) || entries.get(key)?.state === 'waking';
  }

  function isManagedLazy(key) {
    return typeof key === 'string' && managedKeys.has(key);
  }

  /**
   * B0 bypass guard: OAuth refresh must not wake or fail a cold/managed
   * connection. Default-off (no switch for this record) never skips.
   */
  function shouldSkipOAuthReprovision(record) {
    if (!record?.key) return false;
    if (!recordEnabled(record)) return false;
    return COLD_SKIP_STATES.has(entries.get(record.key)?.state);
  }

  /** B0 bypass guard: background discovery must not probe cold/managed records. */
  function shouldSkipBackgroundDiscovery(record) {
    if (!record?.key) return false;
    if (!recordEnabled(record)) return false;
    return COLD_SKIP_STATES.has(entries.get(record.key)?.state);
  }

  function readRegisteredSnapshot(record) {
    try {
      const result = readRegisteredTools(record);
      if (!result || result.supported === false) return { supported: false, tools: [], error: result?.error ?? null };
      if (result.error) return { supported: true, tools: [], error: result.error };
      if (!Array.isArray(result.tools)) return { supported: false, tools: [], error: null };
      return { supported: true, tools: result.tools, error: null };
    } catch (error) {
      return { supported: true, tools: [], error };
    }
  }

  function snapshotNames(record, snapshot) {
    const names = new Set();
    for (const tool of snapshot.tools) {
      const publicName = typeof tool?.publicName === 'string' && tool.publicName
        ? tool.publicName
        : (typeof tool?.name === 'string' && tool.name
          ? 'mcp__' + record.serverName + '__' + tool.name
          : '');
      if (publicName) names.add(publicName);
    }
    return names;
  }

  /**
   * Read the current registered public names before an out-of-band provision()
   * (reconnect, mode switch, startup). Returns null when the Host cannot expose
   * registrations reliably so callers fail closed instead of forging an empty set.
   */
  function capturePreExistingNames(record) {
    if (!record || typeof record !== 'object') return null;
    const snap = readRegisteredSnapshot(record);
    if (!snap.supported || snap.error) return null;
    return snapshotNames(record, snap);
  }

  function verifyRegisteredTargets(record, requestedNames, { preExistingNames = new Set(), generation, allRecords } = {}) {
    const targets = uniqueNames(requestedNames);
    if (targets.length === 0) {
      return {
        verified: false,
        authorizedForActivation: false,
        bindingConfidence: 'none',
        reason: 'no-targets-requested',
        missing: [],
        rejected: [],
      };
    }
    const rows = Array.isArray(allRecords) ? allRecords : getAllRecords();
    const snapshot = readRegisteredSnapshot(record);
    if (!snapshot.supported || snapshot.error) {
      return {
        verified: false,
        authorizedForActivation: false,
        bindingConfidence: 'none',
        reason: snapshot.error ? 'host-registration-error' : 'host-registration-unsupported',
        missing: targets,
        rejected: [],
      };
    }
    const byPublicName = new Map();
    for (const tool of snapshot.tools) {
      const publicName = typeof tool?.publicName === 'string' && tool.publicName
        ? tool.publicName
        : (typeof tool?.name === 'string' ? 'mcp__' + record.serverName + '__' + tool.name : '');
      if (!publicName) continue;
      if (byPublicName.has(publicName)) {
        return { verified: false, authorizedForActivation: false, bindingConfidence: 'none',
          reason: 'ambiguous-registration', missing: [], rejected: [{ publicName, reason: 'ambiguous-registration' }] };
      }
      byPublicName.set(publicName, tool);
    }

    const missing = [];
    const rejected = [];
    let ownerVerifiedCount = 0;
    const hasOwnerReader = typeof getRegistrationOwner === 'function';

    for (const publicName of targets) {
      if (hasOverlappingServerPrefix(record, publicName, rows)) {
        rejected.push({ publicName, reason: 'overlapping-server-prefix' });
        continue;
      }
      const tool = byPublicName.get(publicName);
      if (!tool) {
        missing.push(publicName);
        continue;
      }
      if (tool.candidate && tool.candidate.name !== publicName) {
        rejected.push({ publicName, reason: 'ambiguous-registration' });
        continue;
      }
      let owner = null;
      if (hasOwnerReader) {
        try {
          owner = getRegistrationOwner(publicName) ?? null;
        } catch {
          owner = null;
        }
        const matchesOwner = owner
          && owner.connectionKey === record.key
          && owner.generation === generation;
        if (!matchesOwner) {
          rejected.push({ publicName, reason: preExistingNames.has(publicName) ? 'pre-existing-same-name' : 'registration-owner-mismatch' });
          continue;
        }
        ownerVerifiedCount += 1;
      } else if (preExistingNames.has(publicName)) {
        rejected.push({ publicName, reason: 'pre-existing-same-name' });
        continue;
      }
      if (!isToolAllowed(publicName, record)) {
        rejected.push({ publicName, reason: 'policy-denied' });
        continue;
      }
    }

    if (rejected.length > 0) {
      return {
        verified: false,
        authorizedForActivation: false,
        bindingConfidence: hasOwnerReader ? 'generation-bound' : 'name-only-unverified',
        reason: rejected[0].reason,
        missing,
        rejected,
      };
    }
    if (missing.length > 0) {
      return {
        verified: false,
        authorizedForActivation: false,
        bindingConfidence: hasOwnerReader ? 'generation-bound' : 'name-only-unverified',
        reason: 'target-not-registered',
        missing,
        rejected,
      };
    }
    const fullyBound = hasOwnerReader && ownerVerifiedCount === targets.length;
    return {
      verified: true,
      authorizedForActivation: fullyBound,
      bindingConfidence: fullyBound ? 'generation-bound' : 'name-only-unverified',
      reason: fullyBound ? 'verified-generation-bound' : 'verified-name-only-unverified-owner',
      missing: [],
      rejected: [],
    };
  }

  function classifyConflicts(verification) {
    if (!verification || !Array.isArray(verification.rejected)) return [];
    return verification.rejected.filter((row) => row && COLLISION_REASONS.has(row.reason));
  }

  function recordVerificationOutcome(key, fingerprint, verification, generation) {
    if (!verification) return;
    const conflicts = classifyConflicts(verification);
    if (conflicts.length > 0) {
      blockedCollisions.set(key, {
        fingerprint,
        names: new Set(conflicts.map((row) => row.publicName).filter((name) => typeof name === 'string' && name)),
        reason: conflicts[0].reason,
      });
      const entry = entries.get(key);
      if (entry && entry.generation === generation
        && (entry.state === 'mounted' || entry.state === 'ready'
          || entry.state === 'loader-applied' || entry.state === 'registered')) {
        setEntry(key, { state: 'blocked', generation, reason: conflicts[0].reason, fingerprint });
      }
      return;
    }
    if (verification.verified === true && verification.authorizedForActivation === true) {
      const existing = blockedCollisions.get(key);
      if (existing && existing.fingerprint === fingerprint) blockedCollisions.delete(key);
    }
  }

  function validateCallerAccess(live, agent, requestedNames, expectedConfigFingerprint) {
    if (expectedConfigFingerprint !== undefined && expectedConfigFingerprint !== fingerprintOf(live)) {
      return { ok: false, state: 'blocked', reason: 'stale-config-fingerprint' };
    }
    if (typeof isAccessBlocked === 'function') {
      let blocked = null;
      try {
        blocked = isAccessBlocked(live, agent);
      } catch (error) {
        logger?.warn?.('lazy-spawn access check failed: ' + sanitizeErrorMessage(error));
        return { ok: false, state: 'blocked', reason: 'access-check-failed' };
      }
      if (blocked === true) return { ok: false, state: 'blocked', reason: 'access-blocked' };
      if (blocked && typeof blocked === 'object') {
        const reason = typeof blocked.reason === 'string' && blocked.reason ? blocked.reason : 'access-blocked';
        const message = typeof blocked.message === 'string' && blocked.message
          ? sanitizeErrorMessage(blocked.message)
          : undefined;
        return { ok: false, state: 'blocked', reason, ...(message ? { message } : {}) };
      }
    }
    const mode = safeMode(live);
    if (mode === 'unknown') {
      return { ok: false, state: 'blocked', reason: 'unknown-mode-fail-closed' };
    }
    if (agent !== undefined && agent !== null) {
      if (mode === 'session-allowlist' && !isSessionAllowed(live, agent)) {
        return { ok: false, state: 'blocked', reason: 'session-allowlist-denied' };
      }
      let visible = false;
      try {
        visible = isRecordVisible(live, agent) === true;
      } catch {
        visible = false;
      }
      if (!visible) {
        return { ok: false, state: 'blocked', reason: 'workspace-not-visible' };
      }
    }
    if (requestedNames.length > 0) {
      let rows = [];
      try {
        rows = getAllRecords();
      } catch {
        return { ok: false, state: 'blocked', reason: 'records-unavailable' };
      }
      for (const publicName of requestedNames) {
        if (hasOverlappingServerPrefix(live, publicName, rows)) {
          return { ok: false, state: 'blocked', reason: 'overlapping-server-prefix' };
        }
        let allowed = false;
        try {
          allowed = isToolAllowed(publicName, live) === true;
        } catch {
          allowed = false;
        }
        if (!allowed) {
          return { ok: false, state: 'blocked', reason: 'policy-denied' };
        }
      }
    }
    return { ok: true };
  }

  function isVerifiedHotForTargets(key, live, requestedNames) {
    if (requestedNames.length === 0) return false;
    const entry = entries.get(key);
    if (!entry || (entry.state !== 'mounted' && entry.state !== 'ready')) return false;
    if (entry.fingerprint && entry.fingerprint !== fingerprintOf(live)) return false;
    const verification = verifyRegisteredTargets(live, requestedNames, {
      preExistingNames: new Set(),
      generation: entry.generation,
    });
    return verification.verified === true && verification.authorizedForActivation === true;
  }

  function collisionStillBlocks(key, live, fingerprint, preExistingNames) {
    const block = blockedCollisions.get(key);
    if (!block) return null;
    if (block.fingerprint !== fingerprint) {
      // Configuration changed since the collision was observed: allow one clean retry.
      blockedCollisions.delete(key);
      return null;
    }
    const recorded = [...block.names].filter((name) => typeof name === 'string' && name);
    if (recorded.length === 0) {
      return { reason: block.reason || 'pre-existing-same-name', names: [] };
    }
    const stillPresent = recorded.filter((name) => preExistingNames.has(name));
    if (stillPresent.length > 0) {
      return { reason: block.reason || 'pre-existing-same-name', names: stillPresent };
    }
    // Names look cleared; require real owner proof that no foreign connection
    // owns any of them before lifting the persistent lock.
    if (typeof getRegistrationOwner === 'function') {
      let cleared = true;
      for (const name of recorded) {
        let owner = null;
        try {
          owner = getRegistrationOwner(name) ?? null;
        } catch {
          owner = null;
        }
        if (owner && typeof owner.connectionKey === 'string' && owner.connectionKey && owner.connectionKey !== live.key) {
          cleared = false;
          break;
        }
      }
      if (cleared) {
        blockedCollisions.delete(key);
        return null;
      }
    }
    return { reason: block.reason || 'pre-existing-same-name', names: recorded };
  }

  function collisionFailure(key, generation, fingerprint, names, reason) {
    const cleanReason = reason || 'pre-existing-same-name';
    const nameSet = new Set(Array.isArray(names) ? names.filter((name) => typeof name === 'string' && name) : []);
    blockedCollisions.set(key, { fingerprint, names: nameSet, reason: cleanReason });
    setEntry(key, { state: 'blocked', generation, reason: cleanReason, lastError: null, fingerprint });
    return {
      ok: false,
      state: 'blocked',
      generation,
      reason: cleanReason,
      verification: {
        verified: false,
        authorizedForActivation: false,
        bindingConfidence: 'none',
        reason: cleanReason,
        missing: [],
        rejected: [...nameSet].map((publicName) => ({ publicName, reason: cleanReason })),
      },
    };
  }

  /**
   * B1 controlled cold wake.
   * Never trusts bare Promise resolution as mounted or ready, never authorizes
   * cold activation without owner/generation proof, and never lets a cancelled
   * generation write state after a newer generation or tombstone.
   */
  async function wake(recordOrKey, options = {}) {
    if (disposed) {
      return { ok: false, state: 'disposed', reason: 'controller-disposed' };
    }
    const opts = options && typeof options === 'object' ? options : {};
    const { agent, timeoutMs, expectedConfigFingerprint, requireTargetVerification = false } = opts;
    const key = typeof recordOrKey === 'string' ? recordOrKey : recordOrKey?.key;
    if (!key) return { ok: false, state: 'blocked', reason: 'invalid-record' };
    const gateKind = activeGates.get(key)?.kind;
    if (gateKind === 'transition' || gateKind === 'stopping') {
      return { ok: false, reason: 'transition-in-progress' };
    }
    const retryUnverified = entries.get(key)?.state === 'unverified';
    if (retryUnverified && opts.explicit !== true) {
      return { ok: false, state: 'unverified', reason: 'explicit-wake-required' };
    }
    clearIdleTimer(key);
    lastBlockReasons.delete(key);

    const live = getLatestRecord(key);
    if (!live || live.enabled === false) {
      return { ok: false, state: 'disabled', reason: 'record-disabled-or-missing' };
    }
    if (!recordEnabled(live)) {
      return { ok: false, state: 'disabled', reason: 'lazy-feature-disabled' };
    }
    const mode = safeMode(live);
    if ((mode === 'session' || mode === 'session-allowlist') && (!agent || typeof agent !== 'object')) {
      return { ok: false, state: 'blocked', reason: 'agent-required' };
    }
    if (opts.publicNames !== undefined) {
      const rawNames = opts.publicNames;
      if (!Array.isArray(rawNames)
        || rawNames.some((value) => typeof value !== 'string' || value.trim().length === 0)) {
        return { ok: false, state: 'blocked', reason: 'invalid-public-names' };
      }
      if (uniqueNames(rawNames).length === 0) {
        return { ok: false, state: 'blocked', reason: 'invalid-public-names' };
      }
    }
    const requestedNames = opts.publicNames !== undefined ? uniqueNames(opts.publicNames) : [];
    if (requireTargetVerification === true && requestedNames.length === 0) {
      return { ok: false, state: 'blocked', reason: 'invalid-public-names' };
    }

    const entryAccess = validateCallerAccess(live, agent, requestedNames, expectedConfigFingerprint);
    if (!entryAccess.ok) return entryAccess;

    const wasManaged = managedKeys.has(key);
    const wasDeferred = entries.get(key)?.state === 'deferred';
    managedKeys.add(key);

    if (live.transport === 'stdio' && !isStdioConfirmed(live)) {
      setEntry(key, {
        state: 'unconfirmed',
        reason: 'stdio-confirmation-required',
        fingerprint: fingerprintOf(live),
      });
      return { ok: false, state: 'unconfirmed', reason: 'stdio-confirmation-required' };
    }

    const fingerprint = fingerprintOf(live);
    const existingFlight = flights.get(key);
    if (existingFlight && existingFlight.fingerprint === fingerprint && !existingFlight.cancelled) {
      const shared = await existingFlight.promise;
      if (disposed) return { ok: false, state: 'disposed', reason: 'controller-disposed' };
      if (currentEpoch(key) !== existingFlight.capturedEpoch || (!shared?.timedOut && existingFlight.cancelled)) {
        return { ok: false, reason: 'superseded-by-transition' };
      }
      const liveNow = getLatestRecord(key);
      if (!liveNow || liveNow.enabled === false) {
        return { ok: false, state: 'disabled', reason: 'record-disabled-or-missing' };
      }
      if (!recordEnabled(liveNow)) {
        return { ok: false, state: 'disabled', reason: 'lazy-feature-disabled' };
      }
      // A caller sharing someone else's flight must not bypass revoked
      // allowlist/workspace/access/config state.
      const accessAfter = validateCallerAccess(liveNow, agent, requestedNames, expectedConfigFingerprint);
      if (!accessAfter.ok) return accessAfter;
      const liveFingerprint = fingerprintOf(liveNow);
      if (liveFingerprint !== fingerprint) {
        return { ok: false, state: 'blocked', generation: shared.generation, reason: 'wake-superseded' };
      }
      if (!shared.ok || requestedNames.length === 0) return shared;
      const verification = verifyRegisteredTargets(liveNow, requestedNames, {
        preExistingNames: shared.preExistingNames ?? new Set(),
        generation: shared.generation,
      });
      if (existingFlight.cancelled || currentEpoch(key) !== existingFlight.capturedEpoch) {
        return { ok: false, reason: 'superseded-by-transition' };
      }
      recordVerificationOutcome(key, liveFingerprint, verification, shared.generation);
      return {
        ...shared,
        ok: shared.ok && (!requireTargetVerification || verification.verified),
        verification,
      };
    }
    if (existingFlight) {
      existingFlight.cancelled = true;
      existingFlight.cancelReason = existingFlight.cancelReason || 'wake-superseded';
      flights.delete(key);
      bumpEpoch(key);
    }

    const effectiveTimeoutMs = Math.max(
      1,
      Math.min(30_000, Math.trunc(Number(timeoutMs) || defaultWakeTimeoutMs || 30_000)),
    );
    const generation = ++nextGeneration;
    const capturedEpoch = currentEpoch(key);
    const preSnapshot = readRegisteredSnapshot(live);
    if (retryUnverified && (!preSnapshot.supported || preSnapshot.error || preSnapshot.tools.length)) {
      return { ok: false, state: 'unverified', reason: 'registration-not-cleared' };
    }
    if (allowNameOnlyRegistration && !getRegistrationOwner && (!preSnapshot.supported || preSnapshot.error)) {
      return { ok: false, state: 'blocked', reason: 'host-registration-unavailable' };
    }
    const preExistingNames = snapshotNames(live, preSnapshot);
    const hotVerified = isVerifiedHotForTargets(key, live, requestedNames);

    // Persistent collision lock: unless config changed or the collision is
    // proven cleared with owner proof, a previously blocked key stays blocked.
    const collisionLock = collisionStillBlocks(key, live, fingerprint, preExistingNames);
    if (collisionLock) {
      return collisionFailure(key, generation, fingerprint, collisionLock.names, collisionLock.reason);
    }
    // Re-check pre-existing names whenever the key is lazily managed and not
    // already verified hot with matching generation + owner. This is NOT
    // limited to wasDeferred, so a second wake cannot silently skip the gate.
    if ((wasDeferred || wasManaged) && !hotVerified && requestedNames.length > 0) {
      const colliding = requestedNames.filter((name) => preExistingNames.has(name));
      if (colliding.length > 0) {
        return collisionFailure(key, generation, fingerprint, colliding, 'pre-existing-same-name');
      }
    }

    setEntry(key, {
      state: 'waking',
      generation,
      preExistingNames,
      reason: 'wake-requested',
      lastError: null,
      fingerprint,
    });

    const controller = new AbortController();
    const flight = {
      token: Symbol('lazy-flight'),
      gateToken: null,
      key,
      generation,
      fingerprint,
      capturedEpoch,
      cancelled: false,
      cancelReason: null,
      lateReported: false,
      promise: null,
    };

    const execute = async () => {
      let timer;
      let timedOut = false;
      let loaderApplied = false;
      const deadlineAt = now() + effectiveTimeoutMs;
      const remainingMs = Math.max(0, Math.min(30_000, Math.trunc(deadlineAt - now())));
      if (remainingMs <= 0) {
        if (currentEpoch(key) !== flight.capturedEpoch) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        if (canWriteForFlight(key, flight.capturedEpoch, generation, flight)) {
          setEntry(key, {
            state: 'unknown',
            generation,
            reason: 'wake-timeout',
            lastError: 'Wake timed out before provisioning started.',
            fingerprint,
          });
        }
        if (flights.get(key) === flight) flights.delete(key);
        releaseGate(key, gateToken);
        return { ok: false, state: 'unknown', generation, timedOut: true, reason: 'wake-timeout' };
      }
      const provisionPromise = Promise.resolve().then(() => provisionRecord(live, {
        startupRequestTimeoutMs: remainingMs,
        deadlineAt,
        generation,
        signal: controller.signal,
        onLoaderApplied: () => { loaderApplied = true; },
      }));
      const reportLate = (outcome, error) => {
        if (!flight.cancelled || flight.lateReported) return;
        flight.lateReported = true;
        notifyLateMount(live, {
          key,
          generation,
          fingerprint,
          outcome: outcome === undefined ? null : outcome,
          error: error === undefined ? null : sanitizeErrorMessage(error),
          reason: flight.cancelReason || 'cancelled-flight-late-settlement',
        });
      };
      provisionPromise.then(
        (lateOutcome) => reportLate(lateOutcome, null),
        (lateError) => reportLate(null, lateError),
      );
      const timerDelayMs = Math.max(0, deadlineAt - now());
      const deadlinePromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          flight.cancelled = true;
          flight.cancelReason = flight.cancelReason || 'wake-timeout';
          const err = new Error('Wake timed out after ' + effectiveTimeoutMs + 'ms');
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timerDelayMs);
        timer.unref?.();
      });

      try {
        const outcome = await Promise.race([provisionPromise, deadlinePromise]);
        if (disposed) {
          return { ok: false, state: 'disposed', generation, reason: 'controller-disposed' };
        }
        if (flight.cancelled || currentEpoch(key) !== flight.capturedEpoch) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        if (!canWriteForFlight(key, flight.capturedEpoch, generation, flight)) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        const currentRecord = getLatestRecord(key);
        if (flight.cancelled || currentEpoch(key) !== flight.capturedEpoch) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        if (!currentRecord || currentRecord.enabled === false) {
          if (!writeFlightEntry(flight, { state: 'disabled', reason: 'record-disabled-or-missing', lastError: null, fingerprint })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'disabled', generation, reason: 'record-disabled-or-missing' };
        }
        if (!recordEnabled(currentRecord)) {
          if (activeGates.get(key)?.kind === 'transition') {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          if (!writeFlightEntry(flight, {
            state: 'disabled',
            reason: 'lazy-feature-disabled',
            lastError: null,
            fingerprint: fingerprintOf(currentRecord),
          })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'disabled', generation, reason: 'lazy-feature-disabled' };
        }
        // Re-run caller access AFTER provisioning, before claiming mounted/ready.
        const accessAfterProvision = validateCallerAccess(currentRecord, agent, requestedNames, expectedConfigFingerprint);
        if (flight.cancelled || currentEpoch(key) !== flight.capturedEpoch) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        if (!accessAfterProvision.ok) {
          if (!writeFlightEntry(flight, {
            state: 'blocked',
            reason: accessAfterProvision.reason,
            lastError: null,
            fingerprint: fingerprintOf(currentRecord),
          })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ...accessAfterProvision, generation };
        }
        const currentFingerprint = fingerprintOf(currentRecord);
        if (currentFingerprint !== fingerprint) {
          flight.cancelled = true;
          flight.cancelReason = 'wake-superseded';
          if (!flight.lateReported) {
            flight.lateReported = true;
            notifyLateMount(live, {
              key,
              generation,
              fingerprint,
              outcome: outcome === undefined ? null : outcome,
              error: null,
              reason: 'wake-superseded',
            });
          }
          if (currentEpoch(key) === flight.capturedEpoch && flights.get(key) === flight && !disposed) {
            setEntry(key, {
              state: 'unknown',
              generation,
              reason: 'wake-superseded',
              lastError: null,
              fingerprint: currentFingerprint,
            });
          }
          return { ok: false, state: 'blocked', generation, reason: 'wake-superseded' };
        }
        if (currentRecord.transport === 'stdio' && !isStdioConfirmed(currentRecord)) {
          if (!writeFlightEntry(flight, { state: 'unconfirmed', reason: 'stdio-confirmation-required', lastError: null })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'unconfirmed', generation, reason: 'stdio-confirmation-required' };
        }
        const status = outcome?.status;
        if (status === 'unconfirmed') {
          const reason = outcome.reason ?? 'stdio-confirmation-required';
          if (!writeFlightEntry(flight, { state: 'unconfirmed', reason, lastError: null })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'unconfirmed', generation, reason };
        }
        if (status === 'blocked' || status === 'legacy-blocked') {
          const reason = outcome.reason ?? status;
          if (!writeFlightEntry(flight, { state: 'blocked', reason, lastError: null })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'blocked', generation, reason };
        }
        if (status === 'failed') {
          const reason = outcome.reason ?? 'provision-failed';
          const message = sanitizeErrorMessage(outcome.error ?? outcome.message ?? 'provision-failed');
          if (!writeFlightEntry(flight, { state: 'failed', reason, lastError: message })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'failed', generation, reason, error: message };
        }
        if (status === 'disabled') {
          const reason = outcome.reason ?? 'disabled';
          if (!writeFlightEntry(flight, { state: 'disabled', reason, lastError: null })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: 'disabled', generation, reason };
        }
        if (status === 'loader-applied' || status === 'registered') {
          // Loader acceptance is an honest intermediate state: NOT hot, NOT
          // activatable until registered/owner verification succeeds later.
          const reason = outcome.reason ?? status;
          if (!writeFlightEntry(flight, { state: status, reason, lastError: null })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return { ok: false, state: status, generation, reason };
        }
        if (status === 'mounted' || status === 'ready') {
          const reason = outcome.reason ?? status;
          if (!writeFlightEntry(flight, { state: status, reason, lastError: null })) {
            return { ok: false, reason: 'superseded-by-transition' };
          }
          return {
            ok: true,
            state: status,
            generation,
            reason,
            preExistingNames: (wasDeferred || wasManaged) ? preExistingNames : new Set(),
          };
        }
        if (!writeFlightEntry(flight, { state: 'unknown', reason: 'unverified-provision-outcome', lastError: null })) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        return { ok: false, state: 'unknown', generation, reason: 'unverified-provision-outcome' };
      } catch (error) {
        const message = sanitizeErrorMessage(error);
        if (currentEpoch(key) !== flight.capturedEpoch) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        if (timedOut) {
          const timeoutState = loaderApplied ? 'loader-applied' : 'unknown';
          if (canWriteForFlight(key, flight.capturedEpoch, generation, flight)) {
            setEntry(key, {
              state: timeoutState,
              generation,
              reason: 'wake-timeout',
              lastError: message,
              fingerprint,
            });
          }
          return { ok: false, state: timeoutState, generation, timedOut: true, reason: 'wake-timeout' };
        }
        if (flight.cancelled || !canWriteForFlight(key, flight.capturedEpoch, generation, flight)) {
          return { ok: false, reason: 'superseded-by-transition' };
        }
        setEntry(key, {
          state: 'failed',
          generation,
          reason: 'provision-failed',
          lastError: message,
          fingerprint,
        });
        return { ok: false, state: 'failed', generation, reason: 'provision-failed', error: message };
      } finally {
        clearTimeout(timer);
        if (flights.get(key) === flight) flights.delete(key);
        releaseGate(key, gateToken);
      }
    };

    const gateToken = acquireGate(key, 'waking');
    if (gateToken === null) {
      return { ok: false, state: 'blocked', reason: 'busy', message: 'Connection transition is already in progress.' };
    }
    flight.gateToken = gateToken;
    flights.set(key, flight);
    flight.promise = execute();
    const result = await flight.promise;
    if (currentEpoch(key) !== flight.capturedEpoch || (!result?.timedOut && flight.cancelled)) {
      return { ok: false, reason: 'superseded-by-transition' };
    }
    // P1-4: the waking gate is released by now; if the connection is not
    // immediately activated, let the idle reclaim timer take over.
    if (result.ok) notifyConsumersChanged(key);
    if (!result.ok || requestedNames.length === 0) return result;

    const entryAfter = entries.get(key);
    if (!entryAfter || entryAfter.generation !== result.generation) return result;
    const liveAfter = getLatestRecord(key) ?? live;
    const verification = verifyRegisteredTargets(liveAfter, requestedNames, {
      preExistingNames: result.preExistingNames ?? new Set(),
      generation: result.generation,
    });
    if (flight.cancelled || currentEpoch(key) !== flight.capturedEpoch) {
      return { ok: false, reason: 'superseded-by-transition' };
    }
    recordVerificationOutcome(key, fingerprintOf(liveAfter), verification, result.generation);
    return {
      ...result,
      ok: result.ok && (!requireTargetVerification || verification.verified),
      verification,
    };
  }

  /**
   * Wake deferred always (and optionally session-allowlist) records that become
   * eligible when a new live Agent arrives. Never wakes session records.
   */
  async function onAgentCreated(agent) {
    if (disposed || (!flags.scopeFirstStartup && !flags.allowlistLazyStartup)) return [];
    const results = [];
    for (const [key, entry] of [...entries.entries()]) {
      if (entry.state !== 'deferred') continue;
      const live = getLatestRecord(key);
      if (!live || live.enabled === false) continue;
      if (!recordEnabled(live)) continue;
      const mode = safeMode(live);
      if (mode === 'session' || mode === 'unknown') continue;
      const decision = evaluateStartupProvision(live);
      if (decision.action === 'provision') {
        results.push({ key, ...(await wake(live, { agent })) });
      }
    }
    return results;
  }

  /**
   * Reclassify a lazily managed record after a mode/allowlist/scope change.
   * Never auto-wakes session or unknown-mode records; for always/allowlist
   * eligible decisions it wakes with the matching live agent.
   */
  async function reevaluateRecord(recordOrKey) {
    if (disposed) return { ok: false, reason: 'controller-disposed' };
    const key = typeof recordOrKey === 'string' ? recordOrKey : recordOrKey?.key;
    if (!key) return { ok: false, reason: 'invalid-record' };
    const live = getLatestRecord(key) ?? (recordOrKey && typeof recordOrKey === 'object' ? recordOrKey : null);
    if (!live || live.enabled === false) return { ok: false, reason: 'record-disabled-or-missing' };
    if (!entries.has(key) && !managedKeys.has(key)) {
      return { ok: false, skipped: true, reason: 'not-managed-lazy' };
    }
    if (entries.get(key)?.state === 'unverified') {
      return { ok: false, skipped: true, state: 'unverified', reason: 'explicit-wake-required' };
    }
    const decision = evaluateStartupProvision(live);
    if (decision.action === 'skip') {
      managedKeys.delete(key);
      setEntry(key, { state: 'disabled', reason: decision.reason, lastError: null, fingerprint: fingerprintOf(live) });
      return { ok: true, action: 'skip', state: 'disabled', reason: decision.reason };
    }
    if (decision.action === 'defer') {
      managedKeys.add(key);
      setEntry(key, { state: 'deferred', reason: decision.reason, lastError: null, fingerprint: fingerprintOf(live) });
      return { ok: true, action: 'defer', state: 'deferred', reason: decision.reason };
    }
    if (!recordEnabled(live)) {
      // Lazy mode was disabled (or this mode's switch is off): stop managing
      // the record and drop lazy state; normal provisioning owns it again.
      managedKeys.delete(key);
      blockedCollisions.delete(key);
      entries.delete(key);
      return { ok: true, action: 'provision', clearedLazy: true, reason: decision.reason };
    }
    const mode = safeMode(live);
    if (mode === 'session' || mode === 'unknown') {
      if (mode === 'unknown') {
        managedKeys.add(key);
        setEntry(key, { state: 'deferred', reason: 'unknown-mode-fail-closed', lastError: null, fingerprint: fingerprintOf(live) });
      }
      return {
        ok: true,
        action: 'provision',
        skipped: true,
        reason: mode === 'session' ? 'session-never-auto-wake' : 'unknown-mode-fail-closed',
      };
    }
    let agent = null;
    const liveAgents = readLiveAgents();
    if (liveAgents.ok) {
      for (const candidate of liveAgents.agents) {
        try {
          if (mode === 'session-allowlist') {
            if (isSessionAllowed(live, candidate) && isRecordVisible(live, candidate)) {
              agent = candidate;
              break;
            }
          } else {
            let binding = null;
            try {
              binding = getScopeBinding(key);
            } catch {
              binding = null;
            }
            if (binding && connectionVisibleInWorkspace(binding, workspaceIdForAgent(candidate))) {
              agent = candidate;
              break;
            }
          }
        } catch {
          // ignore malformed agent rows and keep scanning
        }
      }
    }
    if (mode === 'session-allowlist' && !agent) {
      return { ok: true, action: 'provision', skipped: true, reason: 'no-allowlisted-live-session' };
    }
    const wakeResult = await wake(live, agent ? { agent } : {});
    return { ok: wakeResult.ok === true, action: 'provision', wake: wakeResult, reason: wakeResult.reason };
  }

  /**
   * Activation gate for Host integration: null means allowed; any return value
   * blocks cold activation of a managed lazy connection. Non-managed records
   * (including all-flags-off deployments) are never affected.
   */
  function checkActivationBlock(record, publicNames = []) {
    const key = record?.key;
    if (!key || !managedKeys.has(key)) return null;
    if (disposed) {
      return { reason: 'disposed', message: 'The lazy-spawn controller has been disposed.' };
    }
    if (activeGates.get(key)?.kind === 'transition') {
      return { reason: 'transition-in-progress', message: 'The connection is changing; registration has not been verified yet.' };
    }
    if (blockedCollisions.has(key)) {
      const block = blockedCollisions.get(key);
      const suffix = block?.reason && block.reason !== 'pre-existing-same-name' ? ' (' + block.reason + ')' : '';
      return {
        reason: 'pre-existing-same-name',
        message: 'Activation is blocked by a recorded tool-name collision' + suffix + '.',
      };
    }
    const entry = entries.get(key);
    if (!entry) {
      return { reason: 'lazy-not-ready', message: 'The connection has no lazy entry.' };
    }
    if (entry.state === 'deferred') {
      return { reason: 'connection-deferred', message: 'The connection is deferred and has not been woken.' };
    }
    if (entry.state !== 'mounted' && entry.state !== 'ready') {
      return {
        reason: entry.state || 'lazy-not-ready',
        message: 'The connection is not ready for activation (state=' + (entry.state || 'unknown') + ').',
      };
    }
    if (entry.fingerprint && entry.fingerprint !== fingerprintOf(record)) {
      return { reason: 'stale-config-fingerprint', message: 'The connection configuration changed after it was prepared.' };
    }
    const requestedNames = uniqueNames(publicNames);
    const nameOnly = typeof getRegistrationOwner !== 'function';
    if (nameOnly && (!allowNameOnlyRegistration || !requestedNames.length || !entry.preExistingNames)) {
      return { reason: 'owner-unverified', message: 'Registration owner proof is unavailable; cold activation is blocked.' };
    }
    if (requestedNames.length > 0) {
      // Loader-managed Hosts expose live definitions, not instance ownership.
      // Accept only freshly registered, unique, policy-allowed targets in this
      // explicitly selected compatibility mode. Never label this owner proof.
      const verification = verifyRegisteredTargets(record, requestedNames, {
        generation: entry.generation, preExistingNames: entry.preExistingNames,
      });
      const freshNames = nameOnly && verification.bindingConfidence === 'name-only-unverified';
      if (!verification.verified || (!verification.authorizedForActivation && !freshNames)) {
        return {
          reason: verification.reason || 'owner-unverified',
          message: 'Registered target ownership or generation could not be verified.',
        };
      }
    }
    return null;
  }

  function forget(key) {
    if (typeof key !== 'string' || !key) return;
    const flight = flights.get(key);
    if (flight) {
      flight.cancelled = true;
      flight.cancelReason = flight.cancelReason || 'forgotten';
      flights.delete(key);
    }
    bumpEpoch(key);
    entries.delete(key);
    managedKeys.delete(key);
    blockedCollisions.delete(key);
    clearIdleTimer(key);
    activeGates.delete(key);
    inFlightCalls.delete(key);
    lastBlockReasons.delete(key);
  }

  function beginCall(key) {
    if (typeof key !== 'string' || !key) return 0;
    clearIdleTimer(key);
    const next = (inFlightCalls.get(key) ?? 0) + 1;
    inFlightCalls.set(key, next);
    return next;
  }

  // Host tools/execute is an around-dispatch waterfall, not a preflight guard.
  // Its promise drains on failure and cancellation. Capture keys before await.
  function mountCallTracking(ctx) {
    if (disposed || stopCallTracking || typeof ctx?.on !== 'function' || typeof ctx.waterfall !== 'function') return false;
    try {
      const stop = ctx.on('tools/execute', async (exec, next) => {
        if (disposed || !exec?.name?.startsWith('mcp__')) return next();
        const keys = new Set(getAllRecords().filter(record => toolBelongsToConnection(record, exec.name)).map(record => record.key));
        for (const key of keys) {
          if (activeGates.get(key)?.kind === 'stopping') throw new Error('MCP connection is stopping');
        }
        for (const key of keys) beginCall(key);
        try { return await next(); }
        finally { for (const key of keys) endCall(key); }
      });
      if (typeof stop === 'function') stopCallTracking = stop;
    } catch { return false; }
    return Boolean(stopCallTracking);
  }

  function trackedConsumers(key, activeSessions) {
    const inFlight = stopCallTracking ? inFlightCalls.get(key) ?? 0 : null;
    return { activeSessions, inFlight, inFlightUnknown: inFlight === null };
  }

  function endCall(key, hooks = {}) {
    if (typeof key !== 'string' || !key) return 0;
    const prev = inFlightCalls.get(key) ?? 0;
    const next = prev > 0 ? prev - 1 : 0;
    if (next === 0) inFlightCalls.delete(key);
    else inFlightCalls.set(key, next);
    if (next === 0) notifyConsumersChanged(key, hooks);
    return next;
  }

  function blockedStop(key, reason, message) {
    lastBlockReasons.set(key, reason);
    return { ok: false, blocked: true, reason, message };
  }

  /**
   * B2 controlled stop protected by a per-connection exclusive gate.
   * Fails closed on persistent mode, unknown consumers, active sessions,
   * in-flight calls, missing handler, or unconfirmed stop.
   */
  async function stop(recordOrKey, options = {}) {
    if (disposed) {
      return { ok: false, blocked: true, reason: 'controller-disposed', message: 'The lazy-spawn controller has been disposed.' };
    }
    const opts = options && typeof options === 'object' ? options : {};
    const key = typeof recordOrKey === 'string' ? recordOrKey : recordOrKey?.key;
    if (!key) {
      return { ok: false, blocked: true, reason: 'invalid-record', message: 'Connection key is required.' };
    }
    if (activeGates.has(key)) {
      return blockedStop(key, 'busy', 'Connection transition is already in progress.');
    }
    const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : 'manual';
    const effectiveRecord = (opts.record && typeof opts.record === 'object')
      ? opts.record
      : (typeof recordOrKey === 'object' && recordOrKey ? recordOrKey : getLatestRecord(key));

    const gateToken = acquireGate(key, 'stopping');
    if (gateToken === null) {
      return blockedStop(key, 'busy', 'Connection transition is already in progress.');
    }
    clearIdleTimer(key);
    try {
      const overridePersistent = reason === 'mode-change' || reason === 'connection-removed';
      if (!overridePersistent && effectiveRecord && resolveEffectiveProcessMode(effectiveRecord) === 'persistent') {
        return blockedStop(key, 'persistent-mode', 'Persistent connections cannot be stopped automatically; switch processMode to on-demand first.');
      }
      const consumers = readConsumersSafe(key, opts.checkConsumers);
      if (!consumers.ok) {
        return blockedStop(key, 'consumers-unknown', 'Active consumer count is unavailable; refusing to stop.');
      }
      if (consumers.activeSessions > 0) {
        return blockedStop(key, 'active-sessions', 'Connection still has ' + consumers.activeSessions + ' active session(s).');
      }
      if (consumers.inFlightUnknown) {
        return { ...blockedStop(key, 'in-flight-unknown', 'In-flight call count is unavailable; refusing to stop.'),
          activeSessions: consumers.activeSessions, inFlight: null, inFlightUnknown: true };
      }
      const localInFlight = inFlightCalls.get(key) ?? 0;
      if (localInFlight > 0 || consumers.inFlight > 0) {
        return blockedStop(key, 'in-flight-calls', 'Connection still has ' + Math.max(localInFlight, consumers.inFlight) + ' in-flight call(s).');
      }
      const disableFn = typeof opts.disableEntry === 'function' ? opts.disableEntry : disableEntry;
      if (typeof disableFn !== 'function') {
        return blockedStop(key, 'stop-unavailable', 'No stop handler is configured for this Host.');
      }
      const expectedGeneration = entries.get(key)?.generation ?? 0;
      try {
        await disableFn(key, { reason, expectedGeneration, record: effectiveRecord });
      } catch (error) {
        const message = sanitizeErrorMessage(error) || 'disable-failed';
        lastBlockReasons.set(key, message);
        setEntry(key, {
          state: 'failed',
          generation: expectedGeneration,
          reason: 'stop-failed',
          lastError: message,
        });
        return { ok: false, blocked: false, reason: 'stop-failed', message };
      }
      const verifyFn = typeof opts.verifyStopped === 'function' ? opts.verifyStopped : verifyStopped;
      let verified = false;
      if (typeof verifyFn === 'function') {
        let confirmed = false;
        try {
          confirmed = await verifyFn(key, { reason, record: effectiveRecord });
        } catch {
          confirmed = false;
        }
        if (confirmed !== true) {
          lastBlockReasons.set(key, 'stop-unconfirmed');
          setEntry(key, {
            state: 'unverified',
            generation: expectedGeneration,
            reason: 'stop-unconfirmed',
            lastError: 'Stop completed without confirmation that the process exited.',
          });
          return {
            ok: false,
            blocked: false,
            unconfirmed: true,
            state: 'unverified', verified: false, processReleased: false,
            reason: 'stop-unconfirmed',
            message: 'Stop could not be confirmed.',
          };
        }
        verified = true;
      }
      bumpEpoch(key);
      const nextGen = ++nextGeneration;
      const state = verified ? 'deferred' : 'unverified';
      managedKeys.add(key);
      lastBlockReasons.delete(key);
      setEntry(key, {
        state,
        generation: nextGen,
        reason,
        lastError: null,
        fingerprint: effectiveRecord ? fingerprintOf(effectiveRecord) : null,
      });
      return {
        ok: true,
        state,
        generation: nextGen,
        reason,
        transport: effectiveRecord?.transport ?? null,
        verified,
        processReleased: verified && effectiveRecord?.transport === 'stdio',
      };
    } finally {
      releaseGate(key, gateToken);
    }
  }

  /** B2/B3 idle reclaim entry point using the same exclusive stop gate. */
  async function reclaim(recordOrKey, options = {}) {
    return stop(recordOrKey, { ...options, reason: 'idle-reclaim' });
  }

  function notifyConsumersChanged(key, hooks = {}) {
    if (disposed || typeof key !== 'string' || !key) return { scheduled: false, reason: 'invalid-or-disposed' };
    if (flags.idleReclaimMs <= 0) {
      clearIdleTimer(key);
      return { scheduled: false, reason: 'auto-reclaim-disabled' };
    }
    const record = (hooks.record && typeof hooks.record === 'object') ? hooks.record : getLatestRecord(key);
    if (!record || record.enabled === false) {
      clearIdleTimer(key);
      return { scheduled: false, reason: 'record-disabled-or-missing' };
    }
    if (resolveEffectiveProcessMode(record) !== 'on-demand') {
      clearIdleTimer(key);
      return { scheduled: false, reason: 'persistent-mode' };
    }
    const entry = entries.get(key);
    if (!entry || !RUNNING_STATES.has(entry.state)) {
      clearIdleTimer(key);
      return { scheduled: false, reason: 'not-running' };
    }
    if (activeGates.has(key) || (inFlightCalls.get(key) ?? 0) > 0) {
      clearIdleTimer(key);
      return { scheduled: false, reason: 'busy' };
    }
    const consumers = readConsumersSafe(key, hooks.checkConsumers);
    if (!consumers.ok || consumers.inFlightUnknown || consumers.activeSessions > 0 || consumers.inFlight > 0) {
      clearIdleTimer(key);
      return { scheduled: false, reason: consumers.inFlightUnknown ? 'in-flight-unknown' : consumers.ok ? 'has-consumers' : 'consumers-unknown' };
    }
    if (idleTimers.has(key)) {
      return { scheduled: true, fireAt: idleTimers.get(key).fireAt };
    }
    const fireAt = now() + flags.idleReclaimMs;
    const timer = setTimeout(() => {
      idleTimers.delete(key);
      void stop(key, {
        reason: 'idle-reclaim',
        checkConsumers: hooks.checkConsumers,
        disableEntry: hooks.disableEntry,
        verifyStopped: hooks.verifyStopped,
      }).catch(() => {});
    }, flags.idleReclaimMs);
    timer.unref?.();
    idleTimers.set(key, { timer, fireAt });
    return { scheduled: true, fireAt };
  }

  function getStatusView(recordOrKey) {
    const key = typeof recordOrKey === 'string' ? recordOrKey : recordOrKey?.key;
    const record = typeof recordOrKey === 'object' && recordOrKey ? recordOrKey : (key ? getLatestRecord(key) : null);
    const entry = key ? entries.get(key) : null;
    const isStopping = key ? activeGates.get(key)?.kind === 'stopping' : false;
    const state = isStopping ? 'stopping' : (entry?.state ?? 'unknown');
    const processMode = record ? resolveEffectiveProcessMode(record) : 'on-demand';
    const consumers = key ? readConsumersSafe(key) : { ok: false };
    const idlePending = key ? idleTimers.get(key) : null;
    return {
      key: key ?? '',
      state,
      generation: entry?.generation ?? 0,
      processMode,
      activeSessions: consumers.ok ? consumers.activeSessions : null,
      inFlightCalls: consumers.ok && !consumers.inFlightUnknown ? Math.max(inFlightCalls.get(key) ?? 0, consumers.inFlight) : null,
      inFlightUnknown: !consumers.ok || Boolean(consumers.inFlightUnknown),
      bindingConfidence: managedKeys.has(key) && !getRegistrationOwner ? 'name-only-unverified' : undefined,
      idleReclaimAt: idlePending?.fireAt ?? null,
      lastBlockReason: (key ? lastBlockReasons.get(key) : null) ?? null,
      coldSkip: isStopping ? false : COLD_SKIP_STATES.has(state),
      dormant: isStopping ? false : state === 'deferred',
    };
  }

  function publicEntry(entry) {
    return {
      state: entry.state,
      generation: entry.generation,
      reason: entry.reason,
      updatedAt: entry.updatedAt,
      lastError: sanitizeErrorMessage(entry.lastError),
    };
  }

  function promoteLateRegistration(record, { generation } = {}) {
    if (disposed || !record || typeof record.key !== 'string' || !record.key) {
      return { ok: false, reason: 'invalid-record' };
    }
    if (!Number.isInteger(generation) || generation <= 0) {
      return { ok: false, reason: 'generation-required' };
    }
    const key = record.key;
    const entry = entries.get(key);
    if (activeGates.has(key)) {
      return { ok: false, reason: 'transition-in-progress', state: entry?.state ?? 'unknown' };
    }
    if (!entry || entry.state !== 'loader-applied') {
      return { ok: false, reason: 'not-loader-applied', state: entry?.state ?? 'unknown' };
    }
    if (entry.generation !== generation) {
      return { ok: false, reason: 'stale-generation', state: entry.state };
    }
    const live = getLatestRecord(key);
    if (!live || live.enabled === false) {
      return { ok: false, reason: 'record-unavailable' };
    }
    const liveFingerprint = fingerprintOf(live);
    if (entry.fingerprint && liveFingerprint !== entry.fingerprint) {
      return { ok: false, reason: 'stale-config-fingerprint', state: entry.state };
    }
    lastBlockReasons.delete(key);
    const promoted = setEntry(key, {
      state: 'mounted',
      generation: entry.generation,
      reason: 'late-registration',
      lastError: null,
      fingerprint: entry.fingerprint ?? liveFingerprint,
    });
    // Schedule idle reclaim if no consumer holds an active grant yet.
    notifyConsumersChanged(key, { record: live });
    return { ok: true, state: promoted.state, generation: promoted.generation };
  }

  // ---------------------------------------------------------------------------
  // Phase 1 trusted delegation: strict delegated wake (Slice B).
  //
  // This path is intentionally separate from wake(). It never uses the
  // name-only-unverified compatibility branch, never joins or supersedes a
  // shared flight, never increments the plugin-local generation counter, and
  // never writes entries. Every success is backed by a Host owner proof whose
  // generation must equal the trusted attempt's expectedWakeGeneration; cold
  // registrations additionally have to carry provenance for this wake ticket.
  // ---------------------------------------------------------------------------

  /** @returns {{ ok: false, stage: string, code: string, ownerProof: null }} */
  function delegatedFailure(stage, code) {
    return { ok: false, stage, code, ownerProof: null };
  }

  /**
   * Map a strict delegated-record validation failure to the delegated wake
   * stage/code vocabulary. Record version binding is checked preflight (before
   * provisioning) and again post-wake; it never reuses the request version.
   */
  function delegatedRecordFailure(validation, stage) {
    const reason = typeof validation?.reason === 'string' ? validation.reason : '';
    const later = stage === 'post-wake';
    let code;
    let failureStage;
    switch (reason) {
      case 'record-disabled-or-unknown':
      case 'record-invalid':
        code = 'record-disabled-or-missing';
        failureStage = later ? 'post-wake' : 'admission';
        break;
      case 'session-mode-required':
      case 'session-allowlist-present':
        code = 'mode-incompatible';
        failureStage = later ? 'post-wake' : 'admission';
        break;
      case 'stdio-restrictions-deny':
        code = 'stdio-restrictions-deny';
        failureStage = later ? 'post-wake' : 'admission';
        break;
      case 'record-version-missing':
      case 'record-version-mismatch':
        code = reason;
        failureStage = later ? 'post-wake' : stage;
        break;
      case 'governance-denied-or-unknown':
        code = 'governance-denied';
        failureStage = later ? 'post-wake' : 'admission';
        break;
      case 'record-connection-mismatch':
        code = 'record-connection-mismatch';
        failureStage = later ? 'post-wake' : 'preflight';
        break;
      default:
        code = 'record-invalid';
        failureStage = later ? 'post-wake' : 'admission';
        break;
    }
    return delegatedFailure(failureStage, code);
  }

  /** Map a contract owner-proof failure reason to the delegated wake code. */
  function delegatedProofCode(reason) {
    switch (reason) {
      case 'connection-key-mismatch':
      case 'public-name-mismatch':
        return 'owner-proof-mismatch';
      case 'proof-mode-missing':
      case 'proof-mode-forbidden':
      case 'proof-mode-invalid':
        return 'owner-proof-not-verified';
      case 'generation-invalid':
        return 'generation-missing';
      case 'generation-mismatch':
        return 'generation-mismatch';
      case 'registration-identity-invalid':
      case 'registration-identity-mismatch':
        return 'owner-proof-invalid';
      case 'wake-ticket-mismatch':
      case 'expected-wake-generation-mismatch':
      case 'wake-ticket-id-invalid':
      case 'expected-wake-generation-invalid':
      case 'provenance-verified-invalid':
        return 'registration-provenance-mismatch';
      case 'wake-ticket-id-missing':
      case 'expected-wake-generation-missing':
      case 'provenance-not-verified':
      case 'expected-wake-ticket-id-invalid':
        return 'registration-provenance-missing';
      default:
        return 'owner-proof-invalid';
    }
  }

  /** Name/prefix collision check over the complete, unfiltered record set. */
  function delegatedConflictCode(record, names) {
    let rows;
    try {
      rows = getAllRecords();
    } catch {
      return 'records-unavailable';
    }
    if (!Array.isArray(rows) || !rows.some((row) => row && row.key === record.key)) {
      return 'records-unavailable';
    }
    const serverName = typeof record.serverName === 'string' ? record.serverName.trim() : '';
    if (!serverName) return 'prefix-collision';
    if (conflictingServerNames(rows).has(serverName)) return 'prefix-collision';
    for (const publicName of names) {
      if (!toolBelongsToConnection(record, publicName)) return 'prefix-collision';
      if (toolPrefixConflicts(record, publicName, rows)) return 'prefix-collision';
    }
    return null;
  }

  /**
   * Index a Host registration snapshot by exact publicName. Fail closed on an
   * unsupported reader, duplicates, or a registration whose canonical name
   * does not match its candidate metadata.
   */
  function delegatedSnapshotIndex(record, snapshot) {
    if (!snapshot || !snapshot.supported || snapshot.error) {
      return { ok: false, code: 'owner-proof-unavailable' };
    }
    const byName = new Map();
    for (const tool of snapshot.tools) {
      const publicName = typeof tool?.publicName === 'string' && tool.publicName
        ? tool.publicName
        : (typeof tool?.name === 'string' && tool.name
          ? 'mcp__' + record.serverName + '__' + tool.name
          : '');
      if (!publicName) return { ok: false, code: 'registration-missing' };
      if (tool?.candidate && typeof tool.candidate.name === 'string' && tool.candidate.name
        && tool.candidate.name !== publicName) {
        return { ok: false, code: 'name-collision' };
      }
      if (byName.has(publicName)) return { ok: false, code: 'name-collision' };
      byName.set(publicName, tool);
    }
    return { ok: true, byName };
  }

  /**
   * Verify one Host owner proof against the contract schema.
   * `warm` proofs (already-registered tools) are checked without provenance;
   * cold proofs must additionally carry this ticket's wake provenance.
   */
  function verifyDelegatedOwnerProof({ trustedAttempt, live, publicName, cold, wakeTicketId, expectedWakeGeneration }) {
    let raw;
    try {
      raw = trustedAttempt.verifyRegistrationOwner(publicName, {
        connectionKey: live.key,
        publicName,
        wakeTicketId,
        expectedWakeGeneration,
      });
    } catch {
      return { ok: false, code: 'owner-proof-unavailable' };
    }
    if (raw === null || raw === undefined) return { ok: false, code: 'owner-proof-missing' };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: 'owner-proof-invalid' };

    const baseCandidate = {
      connectionKey: raw.connectionKey,
      generation: raw.generation,
      publicName: raw.publicName,
      proofMode: raw.proofMode,
      registrationIdentity: raw.registrationIdentity,
    };
    const baseExpected = {
      connectionKey: live.key,
      publicName,
      generation: expectedWakeGeneration,
    };
    const baseCheck = validateOwnerProofEntry(baseCandidate, baseExpected);
    if (!baseCheck.ok) return { ok: false, code: delegatedProofCode(baseCheck.reason) };
    if (!cold) return { ok: true, proof: baseCheck.entry };

    // Cold registrations must prove this exact wake ticket, expected
    // generation, and that provenance verification actually happened.
    // Accept the Host's nested wakeProvenance proof shape or the contract's
    // flat provenance fields, then normalize to the contract entry schema.
    let provenance;
    if (raw.wakeProvenance !== undefined) {
      const nested = raw.wakeProvenance;
      if (!nested || typeof nested !== 'object' || Array.isArray(nested)
        || typeof nested.wakeTicketId !== 'string' || !nested.wakeTicketId
        || !Number.isSafeInteger(nested.generation) || nested.generation < 0) {
        return { ok: false, code: 'registration-provenance-missing' };
      }
      if (nested.wakeTicketId !== wakeTicketId || nested.generation !== expectedWakeGeneration) {
        return { ok: false, code: 'registration-provenance-mismatch' };
      }
      provenance = {
        wakeTicketId: nested.wakeTicketId,
        expectedWakeGeneration: nested.generation,
        provenanceVerified: true,
      };
    } else if ('wakeTicketId' in raw || 'expectedWakeGeneration' in raw || 'provenanceVerified' in raw) {
      provenance = {};
      if ('wakeTicketId' in raw) provenance.wakeTicketId = raw.wakeTicketId;
      if ('expectedWakeGeneration' in raw) provenance.expectedWakeGeneration = raw.expectedWakeGeneration;
      if ('provenanceVerified' in raw) provenance.provenanceVerified = raw.provenanceVerified;
    } else {
      return { ok: false, code: 'registration-provenance-missing' };
    }

    const coldCheck = validateOwnerProofEntry({ ...baseCandidate, ...provenance }, {
      ...baseExpected,
      cold: true,
      wakeTicketId,
      expectedWakeGeneration,
    });
    if (!coldCheck.ok) return { ok: false, code: delegatedProofCode(coldCheck.reason) };
    return { ok: true, proof: coldCheck.entry };
  }

  /**
   * Verify a Host snapshot for the requested exact public names. With
   * `requireAll` false only the currently present names are verified (used to
   * reject a registration that was already claimed by another wake before we
   * provision); with `requireAll` true every requested name must be present.
   */
  function verifyDelegatedSnapshot({
    live,
    snapshot,
    names,
    cold,
    trustedAttempt,
    wakeTicketId,
    expectedWakeGeneration,
    requireAll,
  }) {
    const indexed = delegatedSnapshotIndex(live, snapshot);
    if (!indexed.ok) return indexed;
    const proofs = {};
    const presentNames = [];
    for (const publicName of names) {
      const tool = indexed.byName.get(publicName);
      if (!tool) {
        if (requireAll) return { ok: false, code: 'registration-missing' };
        continue;
      }
      const verified = verifyDelegatedOwnerProof({
        trustedAttempt,
        live,
        publicName,
        cold,
        wakeTicketId,
        expectedWakeGeneration,
      });
      if (!verified.ok) return verified;
      proofs[publicName] = verified.proof;
      presentNames.push(publicName);
    }
    if (presentNames.length === 0) return { ok: true, proofs: {}, present: 0 };
    const mapExpected = {
      publicNames: presentNames,
      connectionKey: live.key,
      generation: expectedWakeGeneration,
    };
    if (cold) {
      mapExpected.cold = true;
      mapExpected.wakeTicketId = wakeTicketId;
      mapExpected.expectedWakeGeneration = expectedWakeGeneration;
    }
    const mapCheck = validateOwnerProofMap(proofs, mapExpected);
    if (!mapCheck.ok) return { ok: false, code: delegatedProofCode(mapCheck.reason) };
    return { ok: true, proofs: mapCheck.entries, present: presentNames.length };
  }

  /**
   * Strict delegated wake for a Host-verified trusted attempt (Phase 1).
   *
   * @param {string|object} recordOrKey
   * @param {object} options
   * @param {object} options.agent live Agent the grant is bound to
   * @param {string[]} options.publicNames exact canonical tool names covered by the grant
   * @param {object} options.trustedAttempt structural Host verification result:
   * @param {string} options.trustedAttempt.wakeTicketId non-empty trusted wake ticket id
   * @param {number} options.trustedAttempt.expectedWakeGeneration Host security generation (non-negative safe integer)
   * @param {number} options.trustedAttempt.deadlineAt epoch-ms deadline; now() >= deadlineAt is expired
   * @param {() => boolean} options.trustedAttempt.isCurrentTicket synchronous ticket-currency check
   * @param {(publicName: string, context: object) => object|null} options.trustedAttempt.verifyRegistrationOwner
   *   synchronous Host owner-proof reader; context = { connectionKey, publicName, wakeTicketId, expectedWakeGeneration }
   * @param {string|number} options.trustedAttempt.recordVersion opaque record version the trusted attempt was issued for
   * @param {'cold-pending'|'warm'} options.grantMode immutable grant mode; cold-pending requires
   *   per-name wake-ticket provenance even when registrations already exist, warm requires every
   *   name to be already registered. Never infer the mode from present registrations.
   * @param {object} [options.grant] trusted grant whose generation must derive the same grant mode
   * @param {AbortSignal} [options.signal] optional caller cancellation (used by deterministic tests)
   *
   * @returns {Promise<
   *   | { ok: true, stage: 'verified', cold: boolean, provisioned: boolean, generation: number,
   *       grantMode: string, wakeTicketId: string, recordVersion: (string|number),
   *       ownerProof: Record<string, object>, readinessProof: Readonly<object> }
   *   | { ok: false, stage: 'admission'|'preflight'|'wake'|'verification'|'post-wake', code: string,
   *       ownerProof: null, mountUnsettled?: true }
   * >}
   */
  async function wakeDelegated(recordOrKey, options) {
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : null;
    if (!opts) return delegatedFailure('admission', 'invalid-options');
    if (disposed) return delegatedFailure('admission', 'controller-disposed');

    const key = typeof recordOrKey === 'string' ? recordOrKey : recordOrKey?.key;
    if (typeof key !== 'string' || !key) return delegatedFailure('admission', 'invalid-record');

    const { agent, publicNames, trustedAttempt } = opts;
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) {
      return delegatedFailure('admission', 'agent-required');
    }
    if (!trustedAttempt || typeof trustedAttempt !== 'object' || Array.isArray(trustedAttempt)) {
      return delegatedFailure('admission', 'invalid-trusted-attempt');
    }
    const wakeTicketId = trustedAttempt.wakeTicketId;
    const expectedWakeGeneration = trustedAttempt.expectedWakeGeneration;
    const deadlineAt = trustedAttempt.deadlineAt;
    const recordVersion = trustedAttempt.recordVersion;
    if (typeof wakeTicketId !== 'string' || !wakeTicketId) {
      return delegatedFailure('admission', 'invalid-wake-ticket');
    }
    if (!Number.isSafeInteger(expectedWakeGeneration) || expectedWakeGeneration < 0) {
      return delegatedFailure('admission', 'invalid-wake-generation');
    }
    if (!Number.isSafeInteger(deadlineAt)) {
      return delegatedFailure('admission', 'invalid-deadline');
    }
    if (typeof trustedAttempt.isCurrentTicket !== 'function') {
      return delegatedFailure('admission', 'invalid-ticket-check');
    }
    if (typeof trustedAttempt.verifyRegistrationOwner !== 'function') {
      return delegatedFailure('admission', 'owner-proof-unavailable');
    }
    if (typeof recordVersion !== 'string' || !recordVersion) {
      return delegatedFailure('admission', 'invalid-record-version');
    }
    if (opts.signal !== undefined
      && (!opts.signal || typeof opts.signal !== 'object' || typeof opts.signal.addEventListener !== 'function')) {
      return delegatedFailure('admission', 'invalid-signal');
    }
    if (!Array.isArray(publicNames) || publicNames.length === 0) {
      return delegatedFailure('admission', 'invalid-public-names');
    }
    const names = [];
    for (const value of publicNames) {
      if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || names.includes(value)) {
        return delegatedFailure('admission', 'invalid-public-names');
      }
      names.push(value);
    }

    // The grant mode is immutable input, never inferred from the presence of
    // registrations: a cold-pending grant must never be downgraded to warm just
    // because every requested name is already registered.
    let grantMode;
    if (opts.grant !== undefined) {
      const derived = deriveGrantMode(opts.grant);
      if (derived === null) return delegatedFailure('admission', 'invalid-grant-mode');
      if (opts.grantMode !== undefined && opts.grantMode !== derived) {
        return delegatedFailure('admission', 'grant-mode-mismatch');
      }
      if (derived === DELEGATION_GRANT_MODES.WARM && opts.grant.generation !== expectedWakeGeneration) {
        return delegatedFailure('admission', 'grant-generation-mismatch');
      }
      grantMode = derived;
    } else if (opts.grantMode === DELEGATION_GRANT_MODES.COLD_PENDING
      || opts.grantMode === DELEGATION_GRANT_MODES.WARM) {
      grantMode = opts.grantMode;
    } else {
      return delegatedFailure('admission', 'invalid-grant-mode');
    }

    const checkTicket = () => {
      try {
        return trustedAttempt.isCurrentTicket() === true
          ? { ok: true }
          : { ok: false, code: 'wake-ticket-not-current' };
      } catch {
        return { ok: false, code: 'wake-ticket-check-failed' };
      }
    };
    const checkDeadline = () => {
      let current;
      try {
        current = now();
      } catch {
        return { ok: false, code: 'clock-unavailable' };
      }
      return Number.isFinite(current) && current < deadlineAt
        ? { ok: true }
        : { ok: false, code: 'wake-ticket-expired' };
    };
    let ticket = checkTicket();
    if (!ticket.ok) return delegatedFailure('preflight', ticket.code);
    let deadline = checkDeadline();
    if (!deadline.ok) return delegatedFailure('preflight', deadline.code);
    if (opts.signal?.aborted) return delegatedFailure('wake', 'wake-cancelled');

    // Strictly session-scoped records only: validate the shared delegated
    // record contract (enabled === true, injectionMode === 'session', no
    // sessionAllowlist own or inherited property, governance === 'allow', no
    // stdio restrictions, and an explicit recordVersion that matches the
    // trusted attempt). Never fall back to the request's version.
    const live = getLatestRecord(key);
    if (!live || live.enabled === false) return delegatedFailure('admission', 'record-disabled-or-missing');
    const liveRecordCheck = validateStrictDelegatedRecord(live, {
      recordVersion,
      connectionKey: key,
    });
    if (!liveRecordCheck.ok) return delegatedRecordFailure(liveRecordCheck, 'preflight');
    if (!recordEnabled(live)) return delegatedFailure('admission', 'lazy-feature-disabled');
    if (live.transport === 'stdio' && !isStdioConfirmed(live)) {
      return delegatedFailure('admission', 'stdio-confirmation-required');
    }
    const conflictCode = delegatedConflictCode(live, names);
    if (conflictCode) return delegatedFailure('preflight', conflictCode);
    const access = validateCallerAccess(live, agent, names, undefined);
    if (!access.ok) {
      return delegatedFailure(
        'admission',
        access.reason === 'overlapping-server-prefix' ? 'prefix-collision' : (access.reason || 'access-denied'),
      );
    }

    // Never join or supersede another wake / transition, and never promote a
    // late loader-applied registration.
    if (flights.has(key) || activeGates.has(key)) {
      return delegatedFailure('preflight', 'wake-in-progress');
    }
    if (entries.get(key)?.state === 'loader-applied') {
      return delegatedFailure('preflight', 'late-arrival');
    }

    const fingerprint = fingerprintOf(live);
    // validateStrictDelegatedRecord guarantees a strict recordVersion exists;
    // never reuse the request version when the live record omits it.
    const liveRecordVersion = live.recordVersion;
    const preSnapshot = readRegisteredSnapshot(live);
    const preIndexed = delegatedSnapshotIndex(live, preSnapshot);
    if (!preIndexed.ok) return delegatedFailure('verification', preIndexed.code);
    const allPresent = names.every((publicName) => preIndexed.byName.has(publicName));

    if (grantMode === DELEGATION_GRANT_MODES.WARM) {
      // Warm grant: every requested name must already be registered. No
      // provisioning and no provenance requirement; the owner proof must still
      // bind this exact name, connection, and trusted wake generation.
      const warm = verifyDelegatedSnapshot({
        live,
        snapshot: preSnapshot,
        names,
        cold: false,
        trustedAttempt,
        wakeTicketId,
        expectedWakeGeneration,
        requireAll: true,
      });
      if (!warm.ok) return delegatedFailure('verification', warm.code);
      ticket = checkTicket();
      if (!ticket.ok) return delegatedFailure('preflight', ticket.code);
      deadline = checkDeadline();
      if (!deadline.ok) return delegatedFailure('preflight', deadline.code);
      const readiness = createDelegatedReadinessProof({
        wakeTicketId,
        expectedWakeGeneration,
        connectionKey: live.key,
        publicNames: names,
        proofByName: warm.proofs,
        verifiedGeneration: expectedWakeGeneration,
        grantMode,
        deadlineAt,
      });
      if (!readiness.ok) return delegatedFailure('verification', readiness.code);
      return {
        ok: true,
        stage: 'verified',
        cold: false,
        provisioned: false,
        grantMode,
        generation: expectedWakeGeneration,
        wakeTicketId,
        recordVersion: liveRecordVersion,
        ownerProof: warm.proofs,
        readinessProof: readiness,
      };
    }

    // Cold-pending grant: any requested name already present must prove this
    // exact ticket and expected generation registered it (registration
    // provenance), otherwise fail closed instead of downgrading to warm or
    // overwriting/claiming another actor's registration.
    const preVerified = verifyDelegatedSnapshot({
      live,
      snapshot: preSnapshot,
      names,
      cold: true,
      trustedAttempt,
      wakeTicketId,
      expectedWakeGeneration,
      requireAll: false,
    });
    if (!preVerified.ok) return delegatedFailure('verification', preVerified.code);

    if (allPresent) {
      // Every requested name is present and carries this ticket's cold
      // provenance. The grant stays cold-pending (never reclassified as warm)
      // and nothing is provisioned.
      ticket = checkTicket();
      if (!ticket.ok) return delegatedFailure('preflight', ticket.code);
      deadline = checkDeadline();
      if (!deadline.ok) return delegatedFailure('preflight', deadline.code);
      const readiness = createDelegatedReadinessProof({
        wakeTicketId,
        expectedWakeGeneration,
        connectionKey: live.key,
        publicNames: names,
        proofByName: preVerified.proofs,
        verifiedGeneration: expectedWakeGeneration,
        grantMode,
        deadlineAt,
      });
      if (!readiness.ok) return delegatedFailure('verification', readiness.code);
      return {
        ok: true,
        stage: 'verified',
        cold: true,
        provisioned: false,
        grantMode,
        generation: expectedWakeGeneration,
        wakeTicketId,
        recordVersion: liveRecordVersion,
        ownerProof: preVerified.proofs,
        readinessProof: readiness,
      };
    }

    // Acquire an exclusive transition gate before provisioning so a concurrent
    // wake()/beginTransition() cannot race this delegated attempt. Never touch
    // flights, epochs, nextGeneration, or entries.
    const gateToken = acquireGate(key, 'transition');
    if (gateToken === null) return delegatedFailure('preflight', 'wake-in-progress');
    let timer = null;
    let externalSignal = null;
    let externalListener = null;
    let provisionStarted = false;
    let provisionSettled = true;
    let provisionSettlement = null;
    try {
      ticket = checkTicket();
      if (!ticket.ok) return delegatedFailure('preflight', ticket.code);
      deadline = checkDeadline();
      if (!deadline.ok) return delegatedFailure('preflight', deadline.code);
      if (disposed) return delegatedFailure('preflight', 'controller-disposed');
      // Never schedule a mount after cancellation, with a stale ticket, or past
      // the deadline: these checks keep provisionCalls === 0.
      if (opts.signal?.aborted) return delegatedFailure('wake', 'wake-cancelled');

      const attemptController = new AbortController();
      let abortCode = null;
      const abortAttempt = (code) => {
        if (abortCode) return;
        abortCode = code;
        attemptController.abort();
      };
      externalSignal = opts.signal ?? null;
      if (externalSignal) {
        if (externalSignal.aborted) {
          abortAttempt('wake-cancelled');
        } else {
          externalListener = () => abortAttempt(now() >= deadlineAt ? 'wake-timeout' : 'wake-cancelled');
          externalSignal.addEventListener('abort', externalListener, { once: true });
        }
      }
      if (abortCode) {
        return delegatedFailure('wake', abortCode === 'wake-timeout' ? 'wake-timeout' : 'wake-cancelled');
      }
      const remainingMs = deadlineAt - now();
      timer = setTimeout(
        () => abortAttempt('wake-timeout'),
        Math.min(2_147_483_647, Math.max(0, Math.ceil(remainingMs))),
      );
      if (typeof timer?.unref === 'function') timer.unref();

      provisionSettled = false;
      const provisionPromise = Promise.resolve().then(() => {
        if (attemptController.signal.aborted) return { status: 'cancelled-before-provision' };
        provisionStarted = true;
        return provisionRecord(live, {
          startupRequestTimeoutMs: Math.max(1, Math.min(30_000, Math.trunc(deadlineAt - now()))),
          deadlineAt,
          generation: expectedWakeGeneration,
          expectedWakeGeneration,
          wakeTicketId,
          signal: attemptController.signal,
        });
      });
      const settled = provisionPromise.then(
        (outcome) => {
          provisionSettled = true;
          return { kind: 'outcome', outcome };
        },
        (error) => {
          provisionSettled = true;
          return { kind: 'error', error };
        },
      );
      provisionSettlement = settled;
      const aborted = new Promise((resolve) => {
        if (attemptController.signal.aborted) {
          resolve({ kind: 'aborted' });
          return;
        }
        attemptController.signal.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true });
      });
      const raced = await Promise.race([settled, aborted]);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      // A race/timeout/cancel may finish while the underlying mount keeps
      // running. Mark that explicitly and keep the gate held until it settles
      // (see the finally block), so a concurrent wake cannot double-provision.
      const failPostRace = (stage, code) => {
        const failure = delegatedFailure(stage, code);
        if (provisionStarted && !provisionSettled) failure.mountUnsettled = true;
        return failure;
      };

      if (disposed) return failPostRace('post-wake', 'controller-disposed');
      deadline = checkDeadline();
      if (!deadline.ok) return failPostRace('wake', deadline.code === 'wake-ticket-expired' ? 'wake-timeout' : deadline.code);
      if (abortCode === 'wake-timeout') return failPostRace('wake', 'wake-timeout');
      if (abortCode === 'wake-cancelled') return failPostRace('wake', 'wake-cancelled');
      if (raced.kind !== 'outcome') return failPostRace('wake', 'wake-failed');

      const outcome = raced.outcome && typeof raced.outcome === 'object' ? raced.outcome : null;
      if (!outcome) return failPostRace('wake', 'wake-unknown-outcome');
      if (outcome.status === 'loader-applied') return failPostRace('wake', 'late-arrival');
      if (outcome.status !== 'mounted' && outcome.status !== 'ready') {
        if (outcome.status === 'unconfirmed') return failPostRace('wake', 'stdio-confirmation-required');
        if (outcome.status === 'blocked' || outcome.status === 'legacy-blocked') {
          return failPostRace('wake', 'wake-blocked');
        }
        if (outcome.status === 'failed') return failPostRace('wake', 'wake-failed');
        if (outcome.status === 'disabled') return failPostRace('wake', 'record-disabled-or-missing');
        if (outcome.status === 'registered') return failPostRace('wake', 'wake-not-ready');
        return failPostRace('wake', 'wake-unknown-outcome');
      }
      if (entries.get(key)?.state === 'loader-applied') return failPostRace('wake', 'late-arrival');

      ticket = checkTicket();
      if (!ticket.ok) return failPostRace('post-wake', ticket.code);
      deadline = checkDeadline();
      if (!deadline.ok) return failPostRace('post-wake', deadline.code);
      const liveNow = getLatestRecord(key);
      if (!liveNow || liveNow.enabled === false) {
        return failPostRace('post-wake', 'record-disabled-or-missing');
      }
      // Re-validate the live record strictly after the mount. A live record
      // that lost its recordVersion must not borrow the request's version.
      const liveNowCheck = validateStrictDelegatedRecord(liveNow, {
        recordVersion,
        connectionKey: key,
      });
      if (!liveNowCheck.ok) {
        const failure = delegatedRecordFailure(liveNowCheck, 'post-wake');
        if (provisionStarted && !provisionSettled) failure.mountUnsettled = true;
        return failure;
      }
      if (!recordEnabled(liveNow)) return failPostRace('post-wake', 'lazy-feature-disabled');
      if (liveNow.transport === 'stdio' && !isStdioConfirmed(liveNow)) {
        return failPostRace('post-wake', 'stdio-confirmation-required');
      }
      if (fingerprintOf(liveNow) !== fingerprint) return failPostRace('post-wake', 'record-changed');
      const conflictAfter = delegatedConflictCode(liveNow, names);
      if (conflictAfter) return failPostRace('post-wake', conflictAfter);
      const accessAfter = validateCallerAccess(liveNow, agent, names, undefined);
      if (!accessAfter.ok) {
        return failPostRace(
          'post-wake',
          accessAfter.reason === 'overlapping-server-prefix' ? 'prefix-collision' : (accessAfter.reason || 'access-denied'),
        );
      }
      const postSnapshot = readRegisteredSnapshot(liveNow);
      const postVerified = verifyDelegatedSnapshot({
        live: liveNow,
        snapshot: postSnapshot,
        names,
        cold: true,
        trustedAttempt,
        wakeTicketId,
        expectedWakeGeneration,
        requireAll: true,
      });
      if (!postVerified.ok) return failPostRace('verification', postVerified.code);
      ticket = checkTicket();
      if (!ticket.ok) return failPostRace('post-wake', ticket.code);
      deadline = checkDeadline();
      if (!deadline.ok) return failPostRace('post-wake', deadline.code);
      const readiness = createDelegatedReadinessProof({
        wakeTicketId,
        expectedWakeGeneration,
        connectionKey: liveNow.key,
        publicNames: names,
        proofByName: postVerified.proofs,
        verifiedGeneration: expectedWakeGeneration,
        grantMode,
        deadlineAt,
      });
      if (!readiness.ok) return failPostRace('verification', readiness.code);
      return {
        ok: true,
        stage: 'verified',
        cold: true,
        provisioned: true,
        grantMode,
        generation: expectedWakeGeneration,
        wakeTicketId,
        recordVersion: liveNow.recordVersion,
        ownerProof: postVerified.proofs,
        readinessProof: readiness,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && externalListener) externalSignal.removeEventListener('abort', externalListener);
      if (provisionStarted && !provisionSettled && provisionSettlement) {
        // Keep the exclusive transition gate held until the still-running
        // mount actually settles; a cancelled/timed-out call must not free the
        // connection for a concurrent second mount.
        const release = () => releaseGate(key, gateToken);
        provisionSettlement.then(release, release);
      } else {
        releaseGate(key, gateToken);
      }
    }
  }

  function statusOf(key) {
    const entry = entries.get(key);
    if (!entry) return { state: 'unknown', generation: 0, reason: '', updatedAt: 0, lastError: null };
    return publicEntry(entry);
  }

  function snapshot() {
    const items = {};
    for (const [key, entry] of entries) {
      items[key] = publicEntry(entry);
    }
    return { flags: { ...flags }, disposed, entries: items };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { stopCallTracking?.(); } catch { /* The Host may have already disposed the listener. */ }
    stopCallTracking = null;
    const keys = new Set([...flights.keys(), ...entries.keys(), ...managedKeys, ...activeGates.keys()]);
    for (const flight of flights.values()) {
      flight.cancelled = true;
      flight.cancelReason = flight.cancelReason || 'disposed';
    }
    for (const key of keys) bumpEpoch(key);
    flights.clear();
    for (const key of [...idleTimers.keys()]) clearIdleTimer(key);
    activeGates.clear();
  }

  return {
    flags,
    isEnabledForRecord: recordEnabled,
    isPersistent,
    evaluateStartupProvision,
    markDeferred,
    noteProvisionOutcome,
    reevaluateRecord,
    isDeferred,
    isWaking,
    isManagedLazy,
    checkActivationBlock,
    shouldSkipOAuthReprovision,
    shouldSkipBackgroundDiscovery,
    capturePreExistingNames,
    verifyRegisteredTargets,
    wake,
    wakeDelegated,
    onAgentCreated,
    forget,
    bumpEpoch,
    beginTransition,
    endTransition,
    captureState,
    restoreState,
    beginCall,
    endCall,
    mountCallTracking,
    trackedConsumers,
    stop,
    reclaim,
    notifyConsumersChanged,
    promoteLateRegistration,
    getStatusView,
    statusOf,
    snapshot,
    dispose,
  };
}
