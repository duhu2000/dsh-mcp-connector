/**
 * Read-only Host registry adapter. Visibility refreshes only read names.
 * Host 0.2.3-alpha.3 splits the old view into visible() and names(). The
 * registration view sees business tools under both Native and PTC roots.
 * These runtime methods are private in Host typings. Keep that dependency here.
 */
import { createTranslator, DEFAULT_LOCALE } from './i18n/index.js';
const tZh = createTranslator(DEFAULT_LOCALE);

export function supportsHostRegistrationView(tools) {
  return typeof tools?.visible === 'function' && typeof tools?.names === 'function';
}

export function supportsHostToolNames(tools) {
  return typeof tools?.definitions === 'function'
    || typeof tools?.view === 'function' || supportsHostRegistrationView(tools);
}

function hostRegistrationView(tools, t) {
  const visible = tools.visible();
  if (!(visible instanceof Map)) throw new Error(t('Host tools.visible() 返回格式不兼容'));
  return visible;
}

/**
 * Read the definitions behind the root's callable entries for stdio discovery.
 * Display callers only see callable definitions; `onConflict` reports visible
 * names whose Host candidate is ambiguous so baseline capture can keep them.
 */
export function readHostRegisteredTools(tools, matches, { t = tZh, onConflict } = {}) {
  const definitions = [];
  for (const [name, candidate] of hostRegistrationView(tools, t)) {
    if (typeof name !== 'string' || !matches(name)) continue;
    if (candidate?.name === name) {
      definitions.push(candidate);
    } else if (typeof onConflict === 'function') {
      // Ambiguous Host candidates have no callable name, but the visible
      // entry still exists and must not be treated as non-existent.
      onConflict(name);
    }
  }
  return definitions;
}

export function readHostToolNames(tools, { t = tZh } = {}) {
  let names;
  if (typeof tools?.definitions === 'function') {
    const definitions = tools.definitions();
    if (!Array.isArray(definitions)) throw new Error(t("Host tools.definitions() 返回格式不兼容"));
    names = definitions.map((definition) => definition?.name);
  } else if (typeof tools?.view === 'function') {
    const view = tools.view();
    if (!(view?.visible instanceof Map)
        || !(view.knownNames instanceof Set)
        || !(view.restrictableNames instanceof Set)) {
      throw new Error(t("Host tools.view() 返回格式不兼容"));
    }
    names = [...view.visible.keys()];
  } else if (supportsHostRegistrationView(tools)) {
    names = [...hostRegistrationView(tools, t).keys()];
  } else {
    // A schema fallback would reintroduce #178. Callers retain existing masks
    // on error and their independent execution guards remain active.
    throw new Error(t("当前 Host 不支持轻量工具名称读取，无法刷新工具可见性限制"));
  }
  if (names.some((name) => typeof name !== 'string' || !name)) {
    throw new Error(t("Host 工具名称格式不兼容"));
  }
  return [...new Set(names)].sort();
}

/** Global and inherited names before this Agent's restrictions are applied. */
export function readAgentRestrictableNames(tools, agent) {
  const names = typeof tools?.names === 'function'
    ? tools.names(agent)?.restrictable : tools?.view?.(agent)?.restrictableNames;
  if (!(names instanceof Set)) return null;
  return [...names].filter(name => name !== 'run_code');
}

/** Pinned smart-mode contract: pre-restriction names, never schema materialization. */
export function readHostRestrictionNames(tools, agent) {
  if (typeof tools?.view !== 'function') throw new Error('Host restrictable name view unavailable');
  const view = tools.view(agent);
  if (!(view?.visible instanceof Map) || !(view.knownNames instanceof Set)
      || !(view.restrictableNames instanceof Set)) throw new Error('Host restrictable name view incompatible');
  const result = {
    visible: [...view.visible.keys()].sort(),
    known: [...view.knownNames].sort(),
    restrictable: [...view.restrictableNames].sort(),
  };
  if (Object.values(result).some((names) => names.some((name) => typeof name !== 'string' || !name))) {
    throw new Error('Host restrictable name format incompatible');
  }
  return result;
}
