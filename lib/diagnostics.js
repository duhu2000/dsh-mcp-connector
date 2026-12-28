/**
 * 连接健康摘要与可解释诊断。
 *
 * 诊断只描述插件实际观察到的状态。没有主动检查结果、或 Host 无法提供
 * stdio 注册状态时，一律返回 unknown，不把“已保存配置”冒充为“可用”。
 */

import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { REDIRECT_ERROR_CODES } from './credentialed-fetch.js';

/** 状态枚举 → 中文标签（msgid）。标签本身经 `t()` 输出，枚举值保持原样。 */
const CONNECTION_STATE_MSGIDS = Object.freeze({
  disconnected: '未连接',
  unknown: '状态未知',
  configured: '已配置', // 仅兼容旧结果；新摘要不再产生该状态。
  disabled: '已停用',
  healthy: '已连接',
  degraded: '部分异常',
  reauth: '需重新授权',
  recovering: '自动重试中',
  unavailable: '连接异常',
});

/** 阶段枚举 → 中文标签（msgid）。 */
const STAGE_MSGIDS = Object.freeze({
  configuration: '配置',
  authentication: '鉴权',
  transport: '网络与传输',
  'mcp-initialize': 'MCP 初始化',
  'host-startup': 'Host 启动',
  'host-observation': 'Host 状态观测',
  'tool-discovery': '工具发现',
  ready: '可用性确认',
});

/** 失败代码 → [阶段枚举, 建议动作（msgid）]。 */
const FAILURE_GUIDANCE = Object.freeze({
  auth: ['authentication', '重新授权或更新凭据，然后再次运行健康检查'],
  refresh: ['authentication', '等待自动重试；若持续失败，请检查网络和 OAuth 服务状态'],
  conflict: ['configuration', '点击连接异常查看冲突条目及恢复步骤'],
  'rate-limit': ['transport', '等待服务端限流窗口结束后重试'],
  dns: ['transport', '检查 DNS、代理和当前网络后重试'],
  tls: ['transport', '检查证书、VPN/专线和来源 IP 白名单后重试'],
  refused: ['transport', '检查 MCP URL 和目标服务状态后重试'],
  timeout: ['transport', '检查网络、服务状态和超时设置后重试'],
  http: ['transport', '检查 MCP URL、服务状态和访问策略后重试'],
  network: ['transport', '检查网络和 MCP URL 后重试'],
  redirect: ['configuration', '核对服务方公布的可信 MCP 端点后重试'],
  [REDIRECT_ERROR_CODES.CROSS_ORIGIN]: ['configuration', '核对服务方公布的可信 MCP 端点，确认协议、主机和端口后再更新连接'],
  [REDIRECT_ERROR_CODES.TOO_MANY]: ['configuration', '请服务方检查重定向链，并核对其公布的可信 MCP 端点'],
  [REDIRECT_ERROR_CODES.INVALID]: ['configuration', '请服务方修正 Location 响应头，并核对其公布的可信 MCP 端点'],
  protocol: ['mcp-initialize', '确认 URL 指向兼容的 MCP Streamable HTTP 端点'],
  startup: ['host-startup', '检查 Host 日志、启动命令、参数和运行环境后重试'],
  'process-not-found': ['host-startup', '安装所需运行时或修正 stdio command 后重试'],
  'process-exit': ['host-startup', '检查进程退出码、参数、环境变量和 Host 日志'],
  'host-version': ['host-observation', '升级 DSH Host 后重新检查'],
  'host-tools-pending': ['host-observation', '可继续等待，或查看 Host 日志后重新连接。'],
  'host-status-unavailable': ['host-observation', '升级或重启 DSH Host，待注册状态可见后重新检查'],
  'host-status-error': ['host-observation', '查看 Host 日志并重新检查工具注册状态'],
  'not-checked': ['host-observation', '运行健康检查以确认连接状态'],
  'stdio-unconfirmed': ['host-observation', '在已安装页确认启动命令后再连接'],
  'tool-list': ['tool-discovery', '检查 Server 工具权限和服务状态后重试'],
  'ERR_PROXY_CONNECT': ['transport', '检查代理服务状态与认证信息：HTTP 407 表示代理用户名或密码错误；确认代理地址可达后重试。也可在确认网络策略允许直连时，为相应域名设置 NO_PROXY 或关闭代理后重试'],
  'proxy-policy': ['transport', '检查代理配置：默认拒绝经代理的受限出站请求。如需经代理访问，本机用户或部署管理员必须显式设置 DSH_MCP_CONNECTOR_TRUST_ENV_PROXY=1，并确认代理会对最终目标执行同等的公网地址约束（连接器无法核实代理最终连接的地址）；SOCKS 等不支持的代理仍会被拒绝。也可在确认网络策略允许直连时，为相应域名设置 NO_PROXY 或关闭代理后重试'],
  'egress-policy': ['transport', '核对连接器端点，确认目标是公网地址且 DNS 解析结果全部为公网地址后重试'],
  'EGRESS_PROXY_UNVERIFIED': ['transport', '检查代理配置：默认拒绝经代理的受限出站请求。如需经代理访问，本机用户或部署管理员必须显式设置 DSH_MCP_CONNECTOR_TRUST_ENV_PROXY=1，并确认代理会对最终目标执行同等的公网地址约束（连接器无法核实代理最终连接的地址）；SOCKS 等不支持的代理仍会被拒绝。也可在确认网络策略允许直连时，为相应域名设置 NO_PROXY 或关闭代理后重试'],
  'EGRESS_TARGET_NOT_PUBLIC': ['transport', '核对连接器端点，确认目标是公网地址且 DNS 解析结果全部为公网地址后重试'],
  'EGRESS_ADDRESS_NOT_PUBLIC': ['transport', '核对连接器端点，确认目标是公网地址且 DNS 解析结果全部为公网地址后重试'],
});

/**
 * 连接状态标签。
 *
 * 保留旧的常量导出（中文），供尚未改造的导入方直接读取；需要按语言渲染时
 * 用 `connectionStateLabel(t, state)`。
 */
export const CONNECTION_STATE_LABELS = Object.freeze(
  Object.fromEntries(Object.entries(CONNECTION_STATE_MSGIDS)),
);

/** 阶段标签常量（中文）。按语言渲染用 `stageLabel(t, stage)`。 */
export const STAGE_LABELS = Object.freeze(Object.fromEntries(Object.entries(STAGE_MSGIDS)));

/**
 * 取连接状态标签。
 * @param {(msgid: string) => string} t translator
 * @param {string} state 连接状态枚举
 */
export function connectionStateLabel(t, state) {
  return t(CONNECTION_STATE_MSGIDS[state] ?? CONNECTION_STATE_MSGIDS.unknown);
}

/**
 * 取阶段标签。
 * @param {(msgid: string) => string} t translator
 * @param {string} stage 阶段枚举
 */
export function stageLabel(t, stage) {
  return STAGE_MSGIDS[stage] === undefined ? String(stage ?? '') : t(STAGE_MSGIDS[stage]);
}

/**
 * 取失败建议动作；未识别的代码回退 network 的建议。
 * @param {(msgid: string) => string} t translator
 * @param {string} code 稳定失败代码
 */
export function failureAction(t, code) {
  const [, action] = FAILURE_GUIDANCE[code] || FAILURE_GUIDANCE.network;
  return t(action);
}

function resultId(result) {
  return result?.serverKey || result?.serverName || '';
}

function previousResult(previous, result) {
  const id = resultId(result);
  if (!id) return undefined;
  return previous?.results?.find((item) => resultId(item) === id);
}

function failureState(kind) {
  if (kind === 'auth') return 'reauth';
  if (kind === 'refresh') return 'recovering';
  return 'unavailable';
}

function resultDiagnostic(t, result, checkedAt, previous) {
  const earlier = previousResult(previous, result)?.diagnostic;
  if (result.ok && result.kind !== 'managed') {
    const stage = result.stage || (result.kind === 'connected' ? 'ready' : 'tool-discovery');
    return {
      state: 'healthy',
      stage,
      stageLabel: stageLabel(t, stage),
      code: result.code || 'ok',
      message: result.message || t('最近一次可用性检查通过'),
      action: t('无需操作'),
      checkedAt,
      lastSuccessfulAt: checkedAt,
    };
  }

  if (result.ok && result.kind === 'managed') {
    const code = result.code || 'host-status-unavailable';
    const [stage, action] = FAILURE_GUIDANCE[code] || FAILURE_GUIDANCE['host-status-unavailable'];
    return {
      state: 'unknown',
      stage,
      stageLabel: stageLabel(t, stage),
      code,
      message: result.message || t('当前无法从 Host 确认 stdio Server 的工具注册状态'),
      action: code === 'host-tools-pending' && result.pending ? t('工具列表会自动更新。') : t(action),
      checkedAt,
      lastSuccessfulAt: earlier?.lastSuccessfulAt ?? null,
    };
  }

  const code = result.code || result.kind || 'network';
  const fallback = result.kind === 'redirect' ? FAILURE_GUIDANCE.redirect : FAILURE_GUIDANCE.network;
  const [defaultStage, defaultAction] = FAILURE_GUIDANCE[code] || fallback;
  const stage = result.stage || defaultStage;
  const action = stage === 'tool-discovery' && result.kind !== 'redirect' ? FAILURE_GUIDANCE['tool-list'][1] : defaultAction;
  return {
    state: failureState(result.kind),
    stage,
    stageLabel: stageLabel(t, stage),
    code,
    message: result.message || t('连接检查未通过'),
    ...(result.legacyConflict ? { legacyConflict: result.legacyConflict } : {}),
    action: t(action),
    checkedAt,
    lastSuccessfulAt: earlier?.lastSuccessfulAt ?? null,
  };
}

function emptyDiagnostic(t, connectionState, checkedAt, previous) {
  const values = {
    disconnected: ['configuration', 'not-configured', '尚未保存连接', '连接或配置该连接器后再检查'],
    disabled: ['configuration', 'disabled', '连接已停用，未执行可用性检查', '启用连接后再运行健康检查'],
    unknown: ['host-observation', 'not-checked', '已保存配置，但本进程尚未观察到可用性检查结果', '运行健康检查以确认连接状态'],
  };
  const [stage, code, message, action] = values[connectionState] || values.unknown;
  return {
    state: connectionState,
    stage,
    stageLabel: stageLabel(t, stage),
    code,
    message: t(message),
    action: t(action),
    checkedAt,
    lastSuccessfulAt: previous?.lastSuccessfulAt ?? null,
  };
}

/**
 * @param {{ connectorId: string, records: object[], results: object[], checkedAt?: number|null,
 *   previous?: object|null, t?: (msgid: string) => string }} input
 *   `t` 默认是中文 translator，既有调用点不传也保持中文文案。
 */
export function buildHealthSummary({
  connectorId,
  records,
  results,
  checkedAt = Date.now(),
  previous = null,
  t = createTranslator(DEFAULT_LOCALE),
}) {
  const enabledRecords = records.filter((record) => record.enabled !== false);
  const normalizedResults = results.map((result) => ({
    ...result,
    diagnostic: resultDiagnostic(t, result, checkedAt, previous),
  }));
  const availableServers = normalizedResults.filter((result) => result.ok && result.kind !== 'managed').length;
  const pendingServers = normalizedResults.filter((result) => result.ok && result.kind === 'managed').length;
  const failedServers = normalizedResults.filter((result) => !result.ok).length;
  const authFailures = normalizedResults.filter((result) => !result.ok && result.kind === 'auth').length;
  const refreshFailures = normalizedResults.filter((result) => !result.ok && result.kind === 'refresh').length;

  let connectionState = 'unknown';
  if (records.length === 0) connectionState = 'disconnected';
  else if (enabledRecords.length === 0 && !authFailures && !normalizedResults.some((result) => result.legacyConflict)) connectionState = 'disabled';
  else if (failedServers === 0 && pendingServers === 0 && availableServers > 0) connectionState = 'healthy';
  else if (availableServers > 0 && (failedServers > 0 || pendingServers > 0)) connectionState = 'degraded';
  else if (pendingServers > 0 && failedServers === 0) connectionState = 'unknown';
  else if (authFailures > 0) connectionState = 'reauth';
  else if (refreshFailures > 0) connectionState = 'recovering';
  else if (failedServers > 0) connectionState = 'unavailable';

  const lastSuccessfulAt = availableServers > 0 ? checkedAt : previous?.lastSuccessfulAt ?? null;
  let diagnostic;
  if (normalizedResults.length === 0) {
    diagnostic = emptyDiagnostic(t, connectionState, checkedAt, previous);
  } else if (connectionState === 'healthy') {
    diagnostic = { ...normalizedResults[0].diagnostic, state: 'healthy', lastSuccessfulAt };
  } else {
    const representative = normalizedResults.find((result) => result.legacyConflict)
      || normalizedResults.find((result) => !result.ok)
      || normalizedResults.find((result) => result.kind === 'managed')
      || normalizedResults[0];
    diagnostic = {
      ...representative.diagnostic,
      state: connectionState,
      lastSuccessfulAt,
    };
  }

  return {
    connectorId,
    connectionState,
    label: connectionStateLabel(t, connectionState),
    configuredServers: records.length,
    enabledServers: enabledRecords.length,
    availableServers,
    pendingServers,
    failedServers,
    checkedAt,
    lastSuccessfulAt,
    diagnostic,
    results: normalizedResults,
  };
}

/**
 * 取某条记录的诊断结果。
 *
 * 诊断文案在 `buildHealthSummary` 生成时已按语言落定，因此这里不需要再翻译；
 * 仍然接受 `{ t }` 是为了调用方能对两个函数统一传同一个选项对象。
 *
 * @param {object|null} summary `buildHealthSummary` 的返回值
 * @param {object|null} result 单条连接检查结果
 * @param {{ t?: (msgid: string) => string }} [options] 当前 translator（此处不改变输出）
 */
export function diagnosticForRecord(summary, result, { t } = {}) {
  void t;
  return result?.diagnostic ?? summary?.diagnostic ?? null;
}
