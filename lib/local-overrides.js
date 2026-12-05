/** Local-only overlay for credential-free catalog stdio entries. */
import { z } from 'zod';
import { CUSTOM_CONNECTOR_ID, JSON_CONNECTOR_ID } from './constants.js';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);
// Do not import connection-editor: it depends on schema via the JSON parser.
const KEEP_EXISTING_VALUE = '<KEEP_EXISTING>';
const forbiddenEnv = new Set(['__proto__', 'constructor', 'prototype', 'ELECTRON_RUN_AS_NODE']);

export const localOverridesSchema = z.object({
  argsAppend: z.array(z.string().max(8192)).max(128).optional(),
  env: z.custom((value) => value && typeof value === 'object' && !Array.isArray(value)
    && !Object.keys(value).some((key) => forbiddenEnv.has(key)))
    .pipe(z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192))).optional(),
  cwd: z.string().max(8192).optional(),
}).strict();

export function supportsLocalOverrides(record) {
  return record?.transport === 'stdio' && ![CUSTOM_CONNECTOR_ID, JSON_CONNECTOR_ID, 'dingtalk'].includes(record.connectorId)
    && Boolean(record.connectorId) && !record.auth && !record.oauthTokenEnv;
}

export function editableLocalOverrides(record, { t = tZh } = {}) {
  if (!supportsLocalOverrides(record)) throw new Error(t('当前仅支持无凭据的市场 stdio 连接；OAuth/凭据型/CLI 桥接连接不可覆盖'));
  const values = record.localOverrides ?? {};
  return JSON.stringify({
    argsAppend: values.argsAppend?.length ? [KEEP_EXISTING_VALUE] : [],
    env: Object.fromEntries(Object.keys(values.env ?? {}).map((key) => [key, KEEP_EXISTING_VALUE])),
    cwd: values.cwd ? KEEP_EXISTING_VALUE : '',
  }, null, 2);
}

export function normalizeLocalOverrides(record, input, { t = tZh } = {}) {
  if (!supportsLocalOverrides(record)) throw new Error(t('当前连接不支持本地参数覆盖'));
  let raw;
  try { raw = typeof input === 'string' ? JSON.parse(input) : input; }
  catch { throw new Error(t('本地参数必须是合法 JSON')); }
  const parsed = localOverridesSchema.safeParse(raw);
  if (!parsed.success) throw new Error(t('本地参数仅允许 argsAppend 字符串数组、env 字符串对象及 cwd 字符串'));
  const value = parsed.data;
  const previous = record.localOverrides ?? {};
  if (value.argsAppend?.length === 1 && value.argsAppend[0] === KEEP_EXISTING_VALUE) value.argsAppend = [...(previous.argsAppend ?? [])];
  if (value.cwd === KEEP_EXISTING_VALUE) value.cwd = previous.cwd ?? '';
  for (const [key, entry] of Object.entries(value.env ?? {})) {
    if (['__proto__', 'constructor', 'prototype', 'ELECTRON_RUN_AS_NODE'].includes(key)) throw new Error(t('包含不允许覆盖的环境变量名'));
    if (entry === KEEP_EXISTING_VALUE) {
      if (!Object.hasOwn(previous.env ?? {}, key)) throw new Error(t('环境变量不存在可保留的原值'));
      value.env[key] = previous.env[key];
    }
  }
  if (value.argsAppend?.includes(KEEP_EXISTING_VALUE)) throw new Error(t('argsAppend 保留标记必须单独使用'));
  if ([...(value.argsAppend ?? []), ...Object.values(value.env ?? {}), value.cwd ?? ''].some((entry) => entry.includes('\0'))) throw new Error(t('本地参数不可包含空字符'));
  return value;
}

/**
 * 把本地覆盖合并进「server 描述符」，得到**最终会执行的启动配置**。
 *
 * 复审 P1-1 的核心修复点：此前预览用 `server.args`（不含覆盖）、指纹用
 * `stdioLaunchFingerprint(server, { localOverrides })`（含覆盖）、实际执行用
 * `effectiveLocalRecord`（含覆盖）——三处各自拼一遍，于是
 * 「用户看到的」与「确认指纹对应的」「Host 实际启动的」可能不是同一份配置：
 *   - 首次连接追加一个普通参数 → 确认框漏掉该参数 → 用户确认的是裸指纹 → 必然 stale；
 *   - API 显式确认含覆盖的指纹后重试连接 → 记录没有 localOverrides → Host 启动参数缺追加项。
 *
 * 现在统一由本函数产出最终配置：展示、确认、门禁、记录写入、挂载全部读它。
 *
 * @param server 卡片上的 server 描述符（command/args/env/cwd 为原始值）
 * @param localOverrides 该连接上的本地覆盖（argsAppend/env/cwd）
 * @returns 合并后的 server 视图；无覆盖时原样返回同一个对象
 */
export function resolveLaunchConfig(server, localOverrides) {
  if (!server) return server;
  if (!localOverrides || typeof localOverrides !== 'object') return server;
  const argsAppend = Array.isArray(localOverrides.argsAppend) ? localOverrides.argsAppend : [];
  const overlayEnv = localOverrides.env && typeof localOverrides.env === 'object' ? localOverrides.env : {};
  if (!argsAppend.length && !Object.keys(overlayEnv).length && !localOverrides.cwd) return server;
  return {
    ...server,
    // argsAppend 追加在卡片参数之后 —— 与 effectiveLocalRecord 的合并顺序保持一致。
    args: [...(Array.isArray(server.args) ? server.args : []), ...argsAppend],
    env: { ...(server.env ?? {}), ...overlayEnv },
    cwd: localOverrides.cwd || server.cwd,
  };
}

export function effectiveLocalRecord(record, { t = tZh } = {}) {
  if (!record.localOverrides) return record;
  const overlay = normalizeLocalOverrides(record, record.localOverrides, { t });
  return {
    ...record,
    args: [...(record.args ?? []), ...(overlay.argsAppend ?? [])],
    env: { ...(record.env ?? {}), ...(overlay.env ?? {}) },
    cwd: overlay.cwd || record.cwd,
  };
}
