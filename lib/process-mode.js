/**
 * Process lifecycle policy helpers decoupled from tool injectionMode.
 *
 * - injectionMode controls tool visibility (token budget): 'always' | 'session' | 'session-allowlist'
 * - processMode controls background process lifetime (RAM/CPU): 'on-demand' | 'persistent'
 *
 * Default mapping:
 * - 'always' / 'session-allowlist' / omitted -> 'persistent'
 * - 'session' -> 'on-demand'
 *
 * Only 'session' injectionMode has a wake path today, so 'on-demand' is only
 * allowed there until allowlist/always wake paths are wired.
 */

export const PROCESS_MODES = Object.freeze(['on-demand', 'persistent']);

/** Default idle grace period before reclaiming an unused on-demand connection (5 minutes). */
export const DEFAULT_IDLE_RECLAIM_MS = 5 * 60_000;

/** Normalize omitted/empty/unknown injectionMode to 'always' (legacy behavior). */
function normalizeInjectionMode(injectionMode) {
  if (injectionMode === 'session') return 'session';
  if (injectionMode === 'session-allowlist') return 'session-allowlist';
  return 'always';
}

/** Only 'session' injectionMode currently has a cold-wake path for on-demand. */
export function isOnDemandAllowed(injectionMode) {
  return normalizeInjectionMode(injectionMode) === 'session';
}

export function defaultProcessModeForInjection(injectionMode) {
  return normalizeInjectionMode(injectionMode) === 'session' ? 'on-demand' : 'persistent';
}

export function normalizeProcessMode(value, { injectionMode } = {}) {
  if (value === undefined || value === null || value === '') {
    return defaultProcessModeForInjection(injectionMode);
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'on-demand' || normalized === 'persistent') {
    if (normalized === 'on-demand' && injectionMode !== undefined && !isOnDemandAllowed(injectionMode)) {
      throw new Error('processMode "on-demand" is only supported when injectionMode is "session"');
    }
    return normalized;
  }
  throw new Error(`Invalid processMode: ${value}`);
}

export function resolveEffectiveProcessMode(record) {
  const injectionMode = normalizeInjectionMode(record?.injectionMode);
  if (injectionMode !== 'session') {
    // Fail safe: no wake path for always/session-allowlist/omitted mode, so
    // never let such records sleep with no way back.
    return 'persistent';
  }
  const raw = record?.processMode;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'on-demand' || normalized === 'persistent') {
      return normalized;
    }
  }
  return defaultProcessModeForInjection(injectionMode);
}
