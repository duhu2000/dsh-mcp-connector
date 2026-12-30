import { normalizeInjectionMode } from './session-injection.js';
import { aliasesForGroup } from './slash-targets.js';
import { conflictingServerNames } from './tool-ownership.js';

const CONTEXT_KINDS = new Set(['runtime-context', 'skill-catalog', 'time-context']);
const GENERIC_NAMES = new Set(['mcp', 'server', 'api', 'web', 'tool', 'tools', 'data']);
const NEGATION = /不要用|别用|不用|停止|停用|关闭|禁用|卸载|取消|撤销|移除|别调|不要调|别开|不要开|\b(?:don['’]t|do not|stop|disable|drop|revoke|remove|without)\b/i;
const SELECTOR = /(?<![A-Za-z0-9_-])(server|group):(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([@\p{L}\p{N}_.-]+))/giu;
const CHINESE_CUE = /(?:使用|调用|启用|打开|开启|唤醒|连接|拉起|激活|试试|用|走|跑)[^\S\n\r]*(?:(?:一下|下|这个|那个|我的|本地|工具|服务|mcp)[^\S\n\r]*)*/.source;
const ENGLISH_CUE = /\b(?:use|call|run|invoke|enable|activate|wake|connect|via|using)[^\S\n\r]+(?:the[^\S\n\r]+)?(?:mcp[^\S\n\r]+)?/.source;
const GENERIC_CUES = [
  /(?:使用|调用|开启|打开|启用|唤醒|激活|直接用|用)[^\S\n\r]*(?:(?:一下|下|这个|那个)[^\S\n\r]*)?(mcp)(?![A-Za-z0-9_-])/gdi,
  /\b(?:use|call|invoke|enable|activate)[^\S\n\r]+(?:the[^\S\n\r]+)?(mcp)\b(?![A-Za-z0-9_-]|\s+(?:connector|server\b))/gdi,
];
const SELECTOR_SEPARATOR = /^[\s,;，；]+$/u;
const MAX_AUTO_MCP_INPUT_LENGTH = 8000;

export function classifyUserInput(message, agent, options = {}) {
  if (!message || typeof message !== 'object') return { source: 'untrusted', reason: 'missing-message' };
  if (message.role !== undefined && message.role !== 'user') return { source: 'untrusted', reason: 'non-user-role' };
  const source = message.source;
  if (CONTEXT_KINDS.has(source?.kind)) return { source: 'context', reason: 'host-context-kind' };
  if (agent?.session?.header?.origin) return { source: 'background', reason: 'session-has-origin' };
  if (source?.kind !== 'user') return { source: 'untrusted', reason: 'non-user-source' };
  if (source.principal !== undefined) return { source: 'untrusted', reason: 'non-owner-principal' };
  if (options.requireRpcId !== false && (typeof source.rpcId !== 'string' || !source.rpcId.trim())) {
    return { source: 'untrusted', reason: 'missing-rpc-id' };
  }
  return { source: 'interactive', reason: 'verified-user-rpc' };
}

function stripQuotedAndCode(text) {
  let fence = null;
  return text.split(/\r?\n/).map(line => {
    if (fence) {
      const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (closing?.[0] === fence[0] && closing.length >= fence.length) fence = null;
      return '';
    }
    if (/^\s*>/.test(line)) return '';
    let plain = '';
    let rest = line;
    for (let opening; (opening = /`{3,}|~{3,}/.exec(rest));) {
      plain += rest.slice(0, opening.index);
      rest = rest.slice(opening.index + opening[0].length);
      const delimiter = opening[0];
      const closing = new RegExp(`${delimiter[0]}{${delimiter.length},}`).exec(rest);
      if (!closing) {
        fence = delimiter;
        return plain;
      }
      plain += ' ';
      rest = rest.slice(closing.index + closing[0].length);
    }
    return plain + rest;
  }).join('\n');
}

export function extractUserText(message, options = {}) {
  const content = message?.content;
  let text = typeof content === 'string' ? content : '';
  if (Array.isArray(content)) {
    text = content.filter(part => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n');
  }
  if (options.stripQuotedAndCode !== false) text = stripQuotedAndCode(text);
  const maxLength = Math.max(0, Math.floor(options.maxLength ?? MAX_AUTO_MCP_INPUT_LENGTH));
  if (text.length > maxLength) {
    if (options.rejectTruncated) return '';
    if (maxLength < 3) return text.slice(0, maxLength).trim();
    const head = Math.min(2000, Math.floor(maxLength / 2));
    text = `${text.slice(0, head)}\n${text.slice(-(maxLength - head - 1))}`;
  }
  return text.trim();
}

const clean = value => typeof value === 'string' ? value.trim() : '';
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const groupKey = value => clean(value).replace(/^@/, '').toLowerCase();

function isNegated(text, ...indices) {
  return indices.some(index => {
    const lead = text.slice(Math.max(0, index - 16), index).split(/[。！!？?；;\r\n]/).at(-1);
    return NEGATION.test(lead);
  });
}

function isEligible(record, conflicts, isRecordVisible) {
  if (record.enabled === false || conflicts.has(record.serverName.trim())) return false;
  try {
    if (normalizeInjectionMode(record.injectionMode) !== 'session') return false;
  } catch {
    return false;
  }
  return isRecordVisible(record) === true;
}

function hitsForName(text, name) {
  const token = escapeRegex(name);
  const left = /^[A-Za-z0-9_-]/.test(name) ? '(?<![A-Za-z0-9_-])' : '';
  const right = /[A-Za-z0-9_-]$/.test(name) ? '(?![A-Za-z0-9_-])' : '';
  const target = `(?:\u0060(${token})\u0060|${left}(${token})${right})`;
  const patterns = [
    `(?:${CHINESE_CUE}|${ENGLISH_CUE})${target}`,
    `${target}[^\\S\\n\\r]*(?:(?:\u8fd9\u4e2a|\u90a3\u4e2a)[^\\S\\n\\r]*)?mcp(?![A-Za-z0-9_-])`,
  ];
  return patterns.flatMap(pattern => [...text.matchAll(new RegExp(pattern, 'gdiu'))].map(match => {
    const capture = match[1] === undefined ? 2 : 1;
    return { index: match.index, tokenIndex: match.indices[capture][0], token: match[capture] };
  }));
}

export function parseAutoMcpIntent(text, {
  records = [], groups = [], scopeBindingForKey = null, isRecordVisible = () => true, maxTargets = 5,
  allowActivation = true,
} = {}) {
  const input = clean(text);
  const result = {
    matched: false, targets: [], genericMcpMention: false, ambiguousCandidates: [], truncated: false, reason: 'no-match',
  };
  if (!input) return { ...result, reason: 'empty' };
  if (/^\/mcp(?:\s|$)/i.test(input)) return { ...result, reason: 'slash-command' };

  // Keep hidden/disabled records in ownership checks and recognition, never in targets.
  const named = records.filter(record => clean(record?.serverName));
  const conflicts = conflictingServerNames(named);
  const eligible = new Set(named.filter(record => isEligible(record, conflicts, isRecordVisible)));
  const byServerName = new Map();
  for (const record of named) {
    const key = record.serverName.trim().toLowerCase();
    if (!byServerName.has(key)) byServerName.set(key, []);
    byServerName.get(key).push(record);
  }
  const byAlias = new Map();
  for (const group of groups) {
    if (!group) continue;
    const members = (group.servers ?? []).flatMap(name => byServerName.get(clean(name).toLowerCase()) ?? []);
    const excluded = (group.unavailableMembers ?? []).flatMap(item => (
      byServerName.get(clean(item?.serverName).toLowerCase()) ?? []
    ));
    for (const alias of new Set([...aliasesForGroup(group), group.alias].map(groupKey).filter(Boolean))) {
      if (!byAlias.has(alias)) byAlias.set(alias, { members: new Set(), excluded: new Set() });
      for (const record of members) byAlias.get(alias).members.add(record);
      for (const record of excluded) byAlias.get(alias).excluded.add(record);
    }
  }

  let negated = false;
  let unavailable = false;
  const targets = new Map();
  function add(record, source, matchedToken) {
    if (!targets.has(record.key)) {
      targets.set(record.key, { connectionKey: record.key, serverName: record.serverName, source, matchedToken });
    }
  }
  function consider(matches, source, token, index, tokenIndex = index, selected = false) {
    for (const record of matches ?? []) {
      if (!selected && isNegated(input, index, tokenIndex)) negated = true;
      else if (!eligible.has(record)) unavailable = true;
      else add(record, source, token);
    }
  }
  function finish() {
    const limit = Math.max(0, maxTargets);
    result.targets = [...targets.values()].slice(0, limit);
    result.matched = targets.size > 0;
    result.truncated = result.targets.length < targets.size;
    result.reason = 'matched';
    return result;
  }

  function considerGroup(group, token, index, selected) {
    if (!group) return;
    if (group.excluded.size) {
      if (!selected && isNegated(input, index)) negated = true;
      else unavailable = true;
    }
    consider(group.members, 'group', token, index, index, selected);
  }

  const selectors = [...input.matchAll(SELECTOR)].map(match => {
    const isServer = match[1].toLowerCase() === 'server';
    const value = clean(match[2] ?? match[3] ?? match[4]);
    const key = isServer ? value.toLowerCase() : groupKey(value);
    const names = isServer ? byServerName : byAlias;
    const found = names.get(key);
    const mention = found ?? (match[4] && key.endsWith('.') ? names.get(key.replace(/\.+$/, '')) : undefined);
    return { token: match[0], index: match.index, isServer, found, mention };
  });
  const mentions = [...byAlias].flatMap(([alias, group]) => {
    const pattern = new RegExp(`(?<![A-Za-z0-9._%+-])@${escapeRegex(alias)}(?![A-Za-z0-9_%+-]|\\.[A-Za-z0-9])`, 'giu');
    return [...input.matchAll(pattern)].map(match => ({ found: group, token: match[0], index: match.index }));
  });
  const selections = [];
  let selectionEnd = 0;
  for (const entry of [...selectors, ...mentions].sort((a, b) => a.index - b.index || b.token.length - a.token.length)) {
    if (entry.index < selectionEnd) continue; // for example, an @alias inside a quoted selector
    selections.push(entry);
    selectionEnd = entry.index + entry.token.length;
  }
  const explicit = allowActivation && input.length <= MAX_AUTO_MCP_INPUT_LENGTH && selections.length > 0
    && selections[0].index === 0 && selectionEnd === input.length
    && selections.every(({ found }) => found)
    && selections.slice(1).every(({ index }, i) => (
      SELECTOR_SEPARATOR.test(input.slice(selections[i].index + selections[i].token.length, index))
    ));
  for (const { isServer, found, mention, token, index } of selections) {
    if (isServer) consider(found ?? mention, 'explicit-selector', token, index, index, explicit);
    else considerGroup(found ?? mention, token, index, explicit);
  }
  if (explicit && targets.size) return finish();

  const cueHits = named.flatMap(record => {
    const displayName = clean(record.name);
    const names = new Set([record.serverName.trim()]);
    if (displayName.length >= 3 && !GENERIC_NAMES.has(displayName.toLowerCase())) names.add(displayName);
    return [...names].flatMap(name => hitsForName(input, name).map(hit => ({ record, ...hit })));
  }).sort((a, b) => a.index - b.index || a.tokenIndex - b.tokenIndex);
  for (const { record, token, index, tokenIndex } of cueHits) consider([record], 'server-cue', token, index, tokenIndex);
  if (targets.size) return { ...result, reason: 'mention-only',
    suggestedCandidates: [...targets.values()].slice(0, Math.max(0, maxTargets)).map(target => target.serverName) };
  if (negated || unavailable) return { ...result, reason: negated ? 'negated' : 'no-visible-session-target' };

  const generic = GENERIC_CUES.flatMap(pattern => [...input.matchAll(pattern)]).sort((a, b) => a.index - b.index);
  const positive = generic.find(match => !isNegated(input, match.index, match.indices[1][0]));
  if (!positive) return generic.length ? { ...result, reason: 'negated' } : result;

  result.genericMcpMention = true;
  const candidates = [...eligible].filter(record => scopeBindingForKey?.(record.key)?.global === false);
  result.ambiguousCandidates = candidates.map(record => record.serverName);
  result.reason = 'ambiguous-generic-mcp';
  return result;
}
