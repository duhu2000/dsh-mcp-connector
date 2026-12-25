/**
 * Process lifecycle policy helpers decoupled from tool injectionMode.
 *
 * - injectionMode controls tool visibility (token budget): 'always' | 'session' | 'session-allowlist'
 * - processMode controls background process lifetime (RAM/CPU): 'on-demand' | 'persistent'
 *
 * Default mapping:
 * - 'always' -> 'persistent'
 * - 'session' / 'session-allowlist' -> 'on-demand'
 */

export const PROCESS_MODES = Object.freeze(['on-demand', 'persistent']);

/** Default idle grace period before reclaiming an unused on-demand connection (5 minutes). */
export const DEFAULT_IDLE_RECLAIM_MS = 5 * 60_000;

export function defaultProcessModeForInjection(injectionMode) {
  return injectionMode === 'always' ? 'persistent' : 'on-demand';
}

export function normalizeProcessMode(value, { injectionMode } = {}) {
  if (value === undefined || value === null || value === '') {
    return defaultProcessModeForInjection(injectionMode);
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'on-demand' || normalized === 'persistent') {
    return normalized;
  }
  throw new Error(`Invalid processMode: ${value}`);
}

export function resolveEffectiveProcessMode(record) {
  const raw = record?.processMode;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'on-demand' || normalized === 'persistent') {
      return normalized;
    }
  }
  return defaultProcessModeForInjection(record?.injectionMode);
}
