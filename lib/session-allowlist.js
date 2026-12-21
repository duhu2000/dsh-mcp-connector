/** Opaque Host identifiers. Never trim, coerce or fall back to a display label. */
export function validSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function validSessionIds(ids) {
  if (!Array.isArray(ids)) return false;
  for (const id of ids) if (!validSessionId(id)) return false;
  return true;
}

/** Other modes still have their own gates. An orphan list is not a legacy record. */
export function requiresSessionAllowlist(record) {
  try {
    return record.sessionAllowlist !== undefined
      || ![undefined, 'always', 'session'].includes(record.injectionMode);
  } catch {
    return true;
  }
}

/** The Host supplies the executing Agent. Neither tool arguments nor parent
 * sessions are evidence of the Agent's identity. */
export function isSessionAllowed(record, agent) {
  if (!requiresSessionAllowlist(record)) return true;
  try {
    if (record.injectionMode !== 'session-allowlist' || record.enabled === false) return false;
    const id = agent?.id;
    if (!validSessionId(id)) return false;
    const session = agent.session;
    if (session !== undefined && session?.id !== id) return false;
    if (session?.header?.id !== undefined && session.header.id !== id) return false;
    const list = record.sessionAllowlist;
    if (!list || Array.isArray(list) || Object.keys(list).some((key) => key !== 'sessionIds')) return false;
    const ids = list.sessionIds;
    return validSessionIds(ids) && ids.includes(id);
  } catch {
    return false;
  }
}
