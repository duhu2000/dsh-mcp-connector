import { buildCategoryGroups } from './slash-mcp.js';
import { isSessionAllowed, validSessionId } from './session-allowlist.js';
import {
  DEFAULT_SESSION_TOOL_TTL_MINUTES, MIN_SESSION_TOOL_TTL_MINUTES, MAX_SESSION_TOOL_TTL_MINUTES,
} from './session-injection.js';

const reject = (status, error) => ({ ok: false, status, error });
const invalid = () => reject(400, 'invalid-request');
const missing = () => reject(404, 'connection-or-tool-unavailable');
const unavailable = () => reject(409, 'session-unavailable');

// Synchronous after body parsing: no provisioning, cached tool fallback or
// asynchronous gap between resolving the live Agent and applying the revision.
export function createSlashControl({
  getRecords, getDescriptors, sessionInjection: session, isRecordVisible,
  isToolAllowed, readNames, scopeFor, publish,
}) {
  function snapshot(sessionId) {
    const agent = session.resolveSessionAgent(sessionId);
    if (!agent) return null;
    const status = session.status(agent);
    const records = [...getRecords()];
    const visible = records.filter(record => isRecordVisible(record, agent)
      && record.enabled !== false && isSessionAllowed(record, agent));
    const keys = new Set(visible.map(record => record.key));
    const active = new Map(status.active.map(entry => [entry.publicName, entry]));
    const actionable = new Set(readNames());
    const tools = new Map();
    // Keep exact, otherwise valid existing grants addressable for revoke even
    // when a conflicting Host registration makes the name non-actionable.
    for (const name of new Set([...actionable, ...active.keys()])) {
      if (!name.startsWith('mcp__')) continue;
      // inspect resolves the longest prefix across ALL records, including
      // hidden ones and quarantined prefixes. Never retry a shorter prefix.
      const owner = session.inspect(name, agent)?.record;
      if (!owner || !keys.has(owner.key) || !isToolAllowed(name, owner)) continue;
      if (records.some(r => r.key !== owner.key && r.serverName === owner.serverName)) continue;
      const prefix = `mcp__${owner.serverName}__`;
      if (!name.startsWith(prefix) || name.length === prefix.length) continue;
      const entry = active.get(name);
      if (entry && entry.connectionKey !== owner.key) continue;
      if (!tools.has(owner.key)) tools.set(owner.key, []);
      tools.get(owner.key).push({
        publicName: name, toolName: name.slice(prefix.length), entry, actionable: actionable.has(name),
      });
    }
    return { agent, status, visible, tools };
  }

  function catalog(sessionId) {
    if (!validSessionId(sessionId)) return invalid();
    const view = snapshot(sessionId);
    if (!view) return unavailable();
    const { agent, status, visible } = view;
    const groups = buildCategoryGroups(visible, getDescriptors());
    const allowlistAvailable = !session.capabilities().unavailableReason;
    const candidates = visible.filter(record => record.injectionMode === 'session').flatMap(record =>
      (view.tools.get(record.key) ?? []).filter(tool => tool.actionable && !tool.entry).map(tool => ({
        connectionKey: record.key, publicNames: [tool.publicName],
      })));
    const enableable = new Set();
    if (candidates.length) {
      session.activationAvailabilityMany(agent, candidates).forEach(({ activatable }, i) => {
        if (activatable) enableable.add(candidates[i].publicNames[0]);
      });
    }
    const servers = visible.map(record => {
      const injectionMode = record.injectionMode ?? 'always';
      const tools = (view.tools.get(record.key) ?? []).filter(tool => tool.actionable).map(({ publicName, toolName, entry }) => {
        const restrictionPending = session.maskPending(agent, publicName);
        let state = 'unavailable';
        if (!restrictionPending) {
          if (injectionMode === 'always' || (injectionMode === 'session-allowlist' && allowlistAvailable)) {
            state = 'available';
          } else if (injectionMode === 'session' && !status.capabilities.unavailableReason) {
            if (entry) state = entry.expiresAt == null ? 'session_active' : 'session_ttl';
            else if (enableable.has(publicName)) state = 'enableable';
          }
        }
        return { publicName, toolName, status: state, restrictionPending, expiresAt: entry?.expiresAt ?? null };
      });
      return {
        connectionKey: record.key, serverName: record.serverName, name: record.name ?? record.serverName,
        enabled: true, injectionMode, scope: scopeFor(record),
        domainGroups: groups.filter(g => g.servers.includes(record.serverName)).map(g => g.alias),
        activeToolCount: tools.filter(tool => ['available', 'session_active', 'session_ttl'].includes(tool.status)).length,
        totalToolCount: tools.length, tools,
      };
    });
    const expiryPolicy = status.capabilities.expiryMode === 'turn-idle'
      ? { mode: 'turn-idle', idleMinutes: status.capabilities.idleMinutes }
      : {
        mode: 'fixed-ttl', minTtlMinutes: MIN_SESSION_TOOL_TTL_MINUTES,
        maxTtlMinutes: MAX_SESSION_TOOL_TTL_MINUTES, defaultTtlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
      };
    return { ok: true, sessionId, workspaceId: status.workspaceId, expiryPolicy, groups, servers };
  }

  function change(input, grant) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
    const { sessionId, connectionKey, publicName, ttlMinutes } = input;
    if (![sessionId, connectionKey, publicName].every(validSessionId)) return invalid();
    if (ttlMinutes !== undefined && (!grant || !Number.isFinite(ttlMinutes)
      || ttlMinutes < MIN_SESSION_TOOL_TTL_MINUTES || ttlMinutes > MAX_SESSION_TOOL_TTL_MINUTES)) return invalid();
    const view = snapshot(sessionId);
    if (!view) return unavailable();
    const { agent, status, visible, tools } = view;
    if (grant && ttlMinutes !== undefined && status.capabilities.expiryMode === 'turn-idle') return invalid();
    const record = visible.find(r => r.key === connectionKey);
    const tool = tools.get(connectionKey)?.find(item => item.publicName === publicName);
    if (!record || !tool || (!tool.actionable && (grant || !tool.entry))) return missing();
    if (record.injectionMode !== 'session') return reject(400, 'not-session-mode');
    if (grant && status.capabilities.unavailableReason) return unavailable();

    const request = { connectionKey, publicNames: [publicName], expectedRevision: status.revision };
    let mutationRevision = null;
    const committed = revision => { mutationRevision = revision; };
    let statusUnavailable = false;
    try {
      if (grant && !tool.entry) {
        session.activate(agent, { ...request, ttlMinutes, confirmed: true }, undefined, committed);
      } else if (!grant && tool.entry) {
        session.deactivate(agent, request, undefined, committed);
      }
    } catch {
      if (mutationRevision === null) return unavailable();
      statusUnavailable = true;
    }
    const changed = mutationRevision !== null;
    if (changed) {
      try { publish(); } catch { /* An SSE failure cannot undo a grant. */ }
    }
    const restrictionPending = statusUnavailable ? null : session.maskPending(agent, publicName);
    const partial = statusUnavailable || restrictionPending;
    return {
      ok: !partial, ...(partial ? { status: 409, error: 'session-sync-incomplete' } : {}),
      sessionId, connectionKey, publicName, changed, mutationRevision,
      ...(grant ? { alreadyActive: Boolean(tool.entry), activated: changed ? [publicName] : [] } : {}),
      partial, restrictionPending, statusUnavailable,
      maskSynchronized: statusUnavailable ? null : !restrictionPending, nextRequestEffective: !partial,
    };
  }

  return { catalog, grant: input => change(input, true), revoke: input => change(input, false) };
}
