/** Include hidden and disabled records: a visibility filter cannot prove ownership. */
export function conflictingServerNames(records) {
  const seen = new Set();
  const conflicts = new Set();
  for (const record of records) {
    const name = record?.serverName?.trim();
    if (seen.has(name)) conflicts.add(name);
    seen.add(name);
  }
  return conflicts;
}

/** Whether a public tool name (`mcp__<server>__<tool>`) belongs to the record. */
export function toolBelongsToConnection(record, publicName) {
  if (!record || typeof publicName !== 'string') return false;
  const serverName = String(record.serverName ?? '').trim();
  if (!serverName) return false;
  const prefix = `mcp__${serverName}__`;
  return publicName.startsWith(prefix) && publicName.length > prefix.length;
}

/** 最长前缀或同名 serverName 冲突：其他连接拥有相同或更长匹配前缀时，该 publicName 不归当前记录。 */
export function toolPrefixConflicts(record, publicName, records = []) {
  if (!toolBelongsToConnection(record, publicName)) return true;
  const ownServerName = String(record.serverName ?? '').trim();
  const ownLength = ownServerName.length;
  for (const other of Array.isArray(records) ? records : []) {
    if (!other || other.key === record.key) continue;
    const serverName = String(other.serverName ?? '').trim();
    if (!serverName || serverName.length < ownLength) continue;
    if (serverName === ownServerName) return true;
    if (serverName.length > ownLength && toolBelongsToConnection(other, publicName)) return true;
  }
  return false;
}
