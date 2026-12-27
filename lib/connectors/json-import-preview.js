import { importedInjectionPolicy, unresolvedRedactions } from '../connection-backup.js';
import { assertConnectionUrl, assertSafeHeaderName, ServerNameError } from '../util.js';
import { normalizeJsonImport, normalizeTransport } from './json-connector.js';

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STRING_LIMITS = { command: 512, url: 2048 };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const childPath = (path, key) => /^[A-Za-z_$][\w$-]*$/.test(key)
  ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;

function importTransport(raw, format) {
  try { return normalizeTransport(raw.transport ?? (format === 'mcpServers' ? raw.type : undefined), Boolean(raw.command)); }
  catch { return null; }
}

function checkEntry(raw, path, format, t) {
  const issues = [];
  const issue = (path, message) => issues.push({ path, message });
  if (!isObject(raw)) {
    issue(path, t('连接条目必须是 JSON 对象'));
    return issues;
  }
  try { importedInjectionPolicy(raw, { t }); }
  catch { issue(childPath(path, 'injectionMode'), t('工具注入模式无效')); }
  const pending = [[raw, path]];
  while (pending.length > 0) {
    const [value, parent] = pending.pop();
    for (const [key, child] of Object.entries(value)) {
      const location = Array.isArray(value) ? `${parent}[${key}]` : childPath(parent, key);
      if (RESERVED_KEYS.has(key)) issue(location, t('此键为保留键，请删除该字段'));
      if (child && typeof child === 'object') pending.push([child, location]);
    }
  }
  if (issues.length) return issues;

  const length = (value, at, limit) => {
    if (typeof value !== 'string') issue(at, t('此字段必须是字符串'));
    else if (limit && value.length > limit) issue(at, t('长度不能超过 {limit} 个 UTF-16 码元', { limit }));
  };
  for (const key of ['name', 'serverName', 'transport', 'command', 'url', 'cwd']) {
    if (Object.hasOwn(raw, key)) length(raw[key], childPath(path, key), STRING_LIMITS[key]);
  }
  if (format === 'mcpServers' && Object.hasOwn(raw, 'type')) length(raw.type, childPath(path, 'type'));
  if (format === 'connections') {
    for (const key of ['authMode', 'bearerToken', 'apiKeyHeader', 'apiKeyValue']) {
      if (Object.hasOwn(raw, key)) length(raw[key], childPath(path, key));
    }
  }
  for (const key of ['enabled', 'allowInsecurePrivateNetwork']) {
    if (Object.hasOwn(raw, key) && typeof raw[key] !== 'boolean') issue(childPath(path, key), t('此字段必须是布尔值'));
  }
  if (Object.hasOwn(raw, 'args')) {
    const at = childPath(path, 'args');
    if (!Array.isArray(raw.args)) issue(at, t('args 必须是字符串数组'));
    else {
      if (raw.args.length > 64) issue(at, t('此字段最多允许 {limit} 项', { limit: 64 }));
      raw.args.forEach((value, index) => length(value, `${at}[${index}]`, 512));
    }
  }
  const maps = format === 'mcpServers' ? ['env', 'headers', 'httpHeaders'] : ['env', 'headers'];
  for (const key of maps) {
    if (!Object.hasOwn(raw, key)) continue;
    const at = childPath(path, key);
    if (!isObject(raw[key])) {
      issue(at, t('此字段必须是字符串值组成的 JSON 对象'));
      continue;
    }
    const entries = Object.entries(raw[key]);
    if (entries.length > 64) issue(at, t('此字段最多允许 {limit} 项', { limit: 64 }));
    for (const [name, value] of entries) {
      const location = childPath(at, name);
      if (!(key === 'env' ? /^[A-Za-z_][A-Za-z0-9_]*$/ : /^[A-Za-z0-9_-]+$/).test(name)) {
        issue(location, t('键名格式无效'));
      }
      length(value, location, 4096);
      if (typeof value === 'string' && value.includes('\0')) issue(location, t('此字段不能包含空字符'));
    }
  }
  if (issues.length) return issues;

  const transport = importTransport(raw, format);
  if (!transport) {
    issue(childPath(path, raw.transport === undefined && raw.type !== undefined ? 'type' : 'transport'), t('传输方式无效'));
  } else if (transport === 'stdio') {
    if (!raw.command?.trim()) issue(childPath(path, 'command'), t('请填写启动命令'));
    else if (raw.command.includes('\0')) issue(childPath(path, 'command'), t('此字段不能包含空字符'));
    (raw.args ?? []).forEach((value, index) => {
      if (value.includes('\0')) issue(`${path}.args[${index}]`, t('此字段不能包含空字符'));
    });
    if (raw.cwd?.includes('\0')) issue(childPath(path, 'cwd'), t('此字段不能包含空字符'));
  } else if (!raw.url?.trim()) {
    issue(childPath(path, 'url'), t('请填写 MCP URL'));
  } else {
    try { assertConnectionUrl(raw.url, { allowInsecurePrivateNetwork: raw.allowInsecurePrivateNetwork }); }
    catch (error) {
      issue(childPath(path, 'url'), error.code === 'INSECURE_PRIVATE_NETWORK_REQUIRES_CONFIRMATION'
        ? t('私有 IP 或 CGNAT 地址使用 HTTP 需显式填写 allowInsecurePrivateNetwork=true')
        : t('MCP URL 无效或协议不受支持'));
    }
  }
  if (format === 'connections') {
    if (!(raw.name ?? raw.serverName)?.trim()) issue(childPath(path, 'name'), t('请填写连接名称'));
    if (raw.authMode !== undefined && !['none', 'bearer', 'api-key'].includes(raw.authMode)) {
      issue(childPath(path, 'authMode'), t('认证方式无效'));
    }
    if (raw.authMode === 'api-key') {
      try { assertSafeHeaderName(raw.apiKeyHeader ?? ''); }
      catch { issue(childPath(path, 'apiKeyHeader'), t('键名格式无效')); }
    }
  }
  if (!issues.length) {
    for (const location of unresolvedRedactions(raw, path)) issue(location, t('请在本机填写此脱敏占位值'));
  }
  return issues;
}

// Retain the raw field paths until validation succeeds. Use the established
// normalizer for names, aliases, authentication and connection identities.
export function previewJsonEntries(json, { t }) {
  let root;
  try { if (typeof json === 'string') root = JSON.parse(json); }
  catch { throw new Error(t('JSON 格式错误，请检查输入')); }
  if (!isObject(root)) throw new Error(t('JSON 顶层必须是对象'));
  for (const item of Array.isArray(root.oauthConnections) ? root.oauthConnections : []) {
    importedInjectionPolicy(item ?? {}, { t });
  }
  const format = isObject(root.mcpServers) ? 'mcpServers' : Array.isArray(root.connections) ? 'connections' : null;
  if (!format) throw new Error(t('不支持的 JSON 格式：期望 { mcpServers: {...} } 或 { connections: [...] }'));
  return Object.entries(root[format]).map(([key, raw], id) => {
    const path = format === 'mcpServers' ? childPath(format, key) : `${format}[${key}]`;
    const name = typeof raw?.name === 'string' ? raw.name
      : format === 'mcpServers' ? key : typeof raw?.serverName === 'string' ? raw.serverName : path;
    const transport = isObject(raw) ? importTransport(raw, format) : undefined;
    const entry = {
      id, key, path, name, raw, issues: checkEntry(raw, path, format, t),
      ...(transport
        ? { transport, startsProgram: transport === 'stdio', target: jsonImportTarget({
          transport,
          command: typeof raw.command === 'string' && raw.command.length <= STRING_LIMITS.command ? raw.command : undefined,
          url: typeof raw.url === 'string' && raw.url.length <= STRING_LIMITS.url ? raw.url : undefined,
        }) }
        : {}),
    };
    if (!entry.issues.length) {
      try {
        const single = format === 'mcpServers' ? { mcpServers: { [key]: raw } } : { connections: [raw] };
        entry.record = normalizeJsonImport(single, { t }).records[0];
        if (entry.record.transport === 'stdio') entry.record.command = raw.command;
      } catch (error) {
        if (error instanceof ServerNameError) {
          const field = Object.hasOwn(raw, 'serverName') ? 'serverName' : format === 'connections' ? 'name' : null;
          entry.issues.push({ path: field ? childPath(path, field) : path, message: error.message });
        } else entry.issues.push({ path, message: t('无法解析此连接，请检查配置字段') });
      }
    }
    return entry;
  });
}

export function jsonImportTarget(record) {
  if (record.transport === 'stdio') return record.command ?? '';
  try {
    const url = new URL(record.url);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    return `${url.origin}${url.pathname}${url.search || url.hash ? ' …' : ''}`;
  } catch { return ''; }
}
