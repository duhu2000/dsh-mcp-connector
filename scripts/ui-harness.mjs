#!/usr/bin/env node
/** 本地 UI 契约测试壳：不读凭据、不连接真实 MCP，只提供可交互的 mock API。 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConnectorDescriptor } from '../lib/schema.js';
import { loadBundledCatalog, installedScenarioFields, auditDescriptor, auditRawDescriptor, mergeCatalog, bundledTemplateReferences } from '../lib/catalog.js';
import { normalizeGovernanceMutation, publicToolName, resolveGovernancePolicy } from '../lib/governance.js';
import { ConnectionScopeService, bindingForConnection, connectionVisibleInWorkspace, scopeLabel } from '../lib/connection-scopes.js';
import { browseToolCatalog, createToolCatalogRecord } from '../lib/tool-catalog-cache.js';
import { jsonImportTarget, previewJsonEntries } from '../lib/connectors/json-import-preview.js';
import { createTranslator } from '../lib/i18n/index.js';
import { EN_DICTIONARY } from '../lib/i18n/locales/en.js';

// Translate fixture-owned labels; catalog and provider content retain their original language.
const t = createTranslator(process.env.MCP_CONNECTOR_UI_CAPTURE_LOCALE, { en: {
  ...EN_DICTIONARY,
  '无凭据验收项目': 'Demo workspace',
  '第二验收项目': 'Second demo workspace',
  '模拟连接超时（非真实服务故障）': 'Simulated connection timeout',
  '检查网络后重新发现工具': 'Check the network connection, then rediscover tools.',
  '本机无凭据模拟连接': 'Local demo connections',
  'Mock 工具 {number}': 'Mock tool {number}',
  '本机无凭据测试数据，不执行真实工具。': 'Local demo data. No tools are executed.',
  '本地无凭据 UI 验收数据：用于验证分批渲染与搜索的第 {number} 个工具。': 'Demo tool {number} for testing paginated rendering and search.',
  '本地无凭据 UI 验收数据：第 {number} 个工具。': 'Demo tool {number} for UI testing.',
  '本地无凭据 UI 验收数据；不会执行真实 MCP 工具。': 'Local demo data. No MCP tools are executed.',
  '公开检索词': 'Public search term',
  '返回详细程度': 'Response detail level',
} });

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

async function loadCatalogFile(path) {
  const document = JSON.parse(await readFile(path, 'utf8'));
  const items = Array.isArray(document) ? document : document.connectors ?? [];
  return items.map((item) => auditDescriptor(normalizeConnectorDescriptor(auditRawDescriptor(item))));
}

const catalogSources = [loadBundledCatalog().map(item => auditDescriptor(auditRawDescriptor(item)))];
if (process.env.MCP_CONNECTOR_UI_CATALOG_PATH) {
  catalogSources.push(await loadCatalogFile(process.env.MCP_CONNECTOR_UI_CATALOG_PATH));
}
const catalog = mergeCatalog(catalogSources).filter((item) => item.published !== false);

// A fresh harness never claims a real authorization. Tests may connect to the mock API explicitly.
const connected = new Set();
const importedConnections = new Map();
const healthStates = new Map();
let governanceRevision = 0;
let governanceRules = [];
let governanceHistory = [];
let persistedScopes;
const scopeService = new ConnectionScopeService({
  async get() { return persistedScopes; },
  async put(value) { persistedScopes = structuredClone(value); },
});
await scopeService.load();
const mockWorkspace = { workspaceId: 'workspace-mock', title: t('无凭据验收项目') };
const mockWorkspaces = [mockWorkspace, { workspaceId: 'workspace-second', title: t('第二验收项目') }];
const bundledAssets = new Map([
  ['qcc-logo.svg', 'image/svg+xml'],
  ['pkulaw-logo.png', 'image/png'],
  ['wind-logo.png', 'image/png'],
]);
const eventClients = new Set();
const mockExplorerRecovered = new Set();
const mockObservedAt = Date.now();
let eventSequence = 0;

function publishStatus(type) {
  const frame = `event: status\ndata: ${JSON.stringify({ type, sequence: ++eventSequence, at: Date.now() })}\n\n`;
  for (const client of [...eventClients]) {
    try { client.write(frame); } catch { eventClients.delete(client); }
  }
}

function json(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const governanceCapabilities = {
  executionGuard: true,
  visibilityRestriction: true,
};

function governanceRuleId(rule) {
  const parts = rule.scope === 'connection'
    ? [rule.scope, rule.connectorId]
    : rule.scope === 'server'
      ? [rule.scope, rule.connectorId, rule.serverName]
      : [rule.scope, rule.connectorId, rule.serverName, rule.toolName];
  return parts.map((part) => encodeURIComponent(part)).join(':');
}

function directEffect(scope, connectorId, serverName, toolName) {
  return governanceRules.find((rule) => (
    rule.scope === scope
    && rule.connectorId === connectorId
    && (scope === 'connection' || rule.serverName === serverName)
    && (scope !== 'tool' || rule.toolName === toolName)
  ))?.effect ?? 'inherit';
}

function nextRules(input) {
  const mutation = normalizeGovernanceMutation(input);
  const id = governanceRuleId(mutation);
  const rules = governanceRules.filter((rule) => rule.id !== id);
  if (mutation.effect !== 'inherit') rules.push({ ...mutation, id });
  return { mutation, rules: rules.sort((left, right) => left.id.localeCompare(right.id)) };
}

function governanceDetail() {
  return {
    version: 1,
    revision: governanceRevision,
    updatedAt: null,
    precedence: ['tool', 'server', 'connection', 'default'],
    precedenceLabel: 'Tool > Server > Connection > 默认允许；连接停用不可被 allow 覆盖',
    rules: governanceRules.map((rule) => ({ ...rule, status: 'active', statusLabel: '已生效' })),
    history: governanceHistory.map((item) => ({ revision: item.revision, createdAt: item.createdAt, ruleCount: item.rules.length })),
    capabilities: governanceCapabilities,
  };
}

function policyImpact(connectorId, serverName, beforeRules, afterRules) {
  const tools = Array.from({ length: 125 }, (_, index) => `mock_tool_${String(index + 1).padStart(3, '0')}`);
  const changes = tools.flatMap((toolName) => {
    const target = { connectorId, serverName, toolName, publicName: publicToolName(serverName, toolName), connectionEnabled: true };
    const before = resolveGovernancePolicy(target, beforeRules);
    const after = resolveGovernancePolicy(target, afterRules);
    return before.effect === after.effect && before.source === after.source ? [] : [{
      connectorId,
      serverName,
      publicName: target.publicName,
      before: before.effect,
      after: after.effect,
      source: after.source,
      sourceLabel: after.sourceLabel,
    }];
  });
  return {
    observedToolCount: tools.length,
    changedToolCount: changes.length,
    newlyDenied: changes.filter((change) => change.before !== 'deny' && change.after === 'deny').length,
    newlyAllowed: changes.filter((change) => change.before === 'deny' && change.after !== 'deny').length,
    changes: changes.slice(0, 50),
  };
}

function captureShell() {
  const english = process.env.MCP_CONNECTOR_UI_CAPTURE_LOCALE === 'en';
  const shell = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>MCP连接器 · 无凭据验收环境</title>
<style>
  * { box-sizing: border-box; }
  html, body { width: 100%; height: 100%; margin: 0; }
  body { display: flex; align-items: center; justify-content: center; background: #e5e7eb; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  .capture-panel { width: min(800px, 90vw); height: min(800px, 85vh); display: flex; flex-direction: column; overflow: hidden; border-radius: 16px; background: #fff; box-shadow: 0 20px 60px rgba(0,0,0,.18); }
  .capture-header { min-height: 64px; display: flex; align-items: center; gap: 10px; padding: 16px 24px; border-bottom: 1px solid #e5e7eb; color: #111827; }
  .capture-title { font-size: 18px; font-weight: 650; }
  .capture-version, .capture-state { padding: 2px 8px; border-radius: 999px; background: #f3f4f6; color: #6b7280; font-size: 12px; font-weight: 600; }
  .capture-state { margin-left: auto; color: #047857; background: #ecfdf5; }
  iframe { flex: 1; width: 100%; min-height: 0; border: 0; background: transparent; }
  [hidden] { display: none !important; }
  .mock-session { flex: 1; padding: 24px; overflow: auto; }
  .mock-session textarea { width: 100%; min-height: 180px; padding: 12px; font: inherit; }
</style>
</head>
<body>
  <section class="capture-panel" aria-label="MCP连接器产品面板">
    <header class="capture-header"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="none"><path d="M6 2V4.5" stroke="currentColor" stroke-linecap="round"/><path d="M10 2V4.5" stroke="currentColor" stroke-linecap="round"/><path d="M3.5 4.5H12.5V8.25C12.5 10.7353 10.4853 12.75 8 12.75C5.51472 12.75 3.5 10.7353 3.5 8.25V4.5Z" stroke="currentColor" stroke-linejoin="round"/><path d="M8 12.75V14.5" stroke="currentColor" stroke-linecap="round"/></svg><span class="capture-title">MCP连接器</span><span class="capture-version">v${packageJson.version}</span><span class="capture-state">无凭据 Mock</span></header>
    <iframe src="/mcp-connector/ui/" title="MCP连接器"></iframe>
    <section id="mock-session" class="mock-session" aria-label="${english ? 'Mock conversation draft' : '模拟会话草稿'}" hidden>
      <h2>${english ? 'Draft prepared' : '已带入会话草稿'}</h2>
      <p>${english ? 'Credential-free UI simulation. No message was submitted or tool called.' : '无凭据 UI 模拟：尚未提交消息或调用工具。'}</p>
      <p id="mock-session-target"></p>
      <label for="mock-draft">${english ? 'Review draft' : '核对草稿'}</label>
      <textarea id="mock-draft" readonly></textarea>
      <button id="mock-return" type="button">${english ? 'Back to MCP Connector' : '返回 MCP连接器'}</button>
    </section>
  </section>
  <script>
    let mockSessionSequence = 0;
    document.querySelector('#mock-return').addEventListener('click', () => {
      document.querySelector('#mock-session').hidden = true;
      document.querySelector('iframe').hidden = false;
    });
    window.addEventListener('message', (event) => {
      const frame = document.querySelector('iframe');
      if (event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
      if (event.data?.type === 'mcp-connector:workspace-context-request') {
        frame.contentWindow.postMessage({
          type: 'mcp-connector:workspace-context',
          workspace: ${JSON.stringify(mockWorkspace)},
          workspaces: ${JSON.stringify(mockWorkspaces)}
        }, window.location.origin);
      }
      if (event.data?.type === 'mcp-connector:start-session') {
        const { requestId, prompt } = event.data;
        const ok = typeof requestId === 'string' && requestId !== '' && typeof prompt === 'string' && prompt.trim() !== '';
        if (ok) {
          document.querySelector('#mock-draft').value = prompt;
          document.querySelector('#mock-session-target').textContent = ${JSON.stringify(mockWorkspace.title)} + ' · mock-session-' + (++mockSessionSequence);
        }
        frame.contentWindow.postMessage({
          type: 'mcp-connector:start-session-result', requestId, ok,
          message: ok ? ${JSON.stringify(english ? 'Added to a new session' : '已带入新会话')} : ${JSON.stringify(english ? 'Invalid prompt request' : '无效的 Prompt 请求')}
        }, window.location.origin);
        if (ok) requestAnimationFrame(() => {
          frame.hidden = true;
          document.querySelector('#mock-session').hidden = false;
        });
      }
    });
  </script>
</body>
</html>`;
  return english ? shell.replaceAll('MCP连接器', 'MCP Connector').replaceAll('无凭据验收环境', 'Credential-free test harness').replaceAll('无凭据 Mock', 'Credential-free Mock').replace('lang="zh-CN"', 'lang="en"').replace('src="/mcp-connector/ui/"', 'src="/mcp-connector/ui/?uiLocale=en"') : shell;
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    const body = Buffer.from(captureShell());
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.byteLength }); res.end(body); return;
  }
  if (req.method === 'GET' && req.url?.split('?')[0] === '/mcp-connector/ui/') {
    const body = await readFile(join(root, 'ui/index.html'));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); return;
  }
  if (req.method === 'GET' && req.url === '/mcp-connector/ui/locale.js') {
    const body = await readFile(join(root, 'ui/locale.js'));
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(body); return;
  }
  if (req.method === 'GET' && req.url === '/mcp-connector/ui/sharing-experience.js') {
    const body = await readFile(join(root, 'ui/sharing-experience.js'));
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(body); return;
  }
  if (req.method === 'GET' && req.url === '/mcp-connector/ui/connection-template-sharing.js') {
    const body = await readFile(join(root, 'ui/connection-template-sharing.js'));
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(body); return;
  }
  const assetName = req.url?.match(/^\/mcp-connector\/ui\/assets\/([^/?#]+)$/)?.[1];
  if (req.method === 'GET' && assetName && bundledAssets.has(assetName)) {
    const body = await readFile(join(root, 'ui/assets', assetName));
    res.writeHead(200, { 'content-type': bundledAssets.get(assetName) }); res.end(body); return;
  }
  if (req.method === 'GET' && req.url === '/mcp-connector/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ sequence: eventSequence, at: Date.now() })}\n\n`);
    eventClients.add(res);
    req.on('close', () => eventClients.delete(res));
    return;
  }
  if (req.method !== 'POST' || req.url !== '/mcp-connector/api') { res.writeHead(404); res.end(); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { method, params = {} } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (method === 'templateCatalogReferences') {
    json(res, { ok: true, detail: { items: bundledTemplateReferences() } }); return;
  }
  if (method === 'catalog') {
    json(res, { ok: true, detail: { items: catalog.map((item) => ({
      ...item,
      authMode: item.auth.mode,
      apiKeyHeader: item.auth.apiKeyHeader,
      credentialName: item.auth.credentialName,
      credentialPlaceholder: item.auth.credentialPlaceholder,
      credentialDescription: item.auth.credentialDescription,
      credentialHelpLabel: item.auth.credentialHelpLabel,
      connected: connected.has(item.id) ? [`${item.id}-main`] : [],
      connectionState: connected.has(item.id) ? (healthStates.get(item.id) ?? 'configured') : 'disconnected',
      connectionLabel: t(healthStates.get(item.id) === 'healthy' ? '已连接' : connected.has(item.id) ? '已配置' : '未连接'),
    })) } }); return;
  }
  if (method === 'status') {
    const names = new Map(mockWorkspaces.map(w => [w.workspaceId, w.title]));
    const items = catalog.filter(item => connected.has(item.id)).flatMap(item => item.servers.map(server => {
      const key = `${item.id}:${server.serverKey}`;
      const binding = scopeService.binding(key);
      const visibleInWorkspace = connectionVisibleInWorkspace(binding, params.workspaceId);
      const authMode = item.auth.mode === 'oauth2-pkce' ? 'oauth' : item.auth.mode;
      const kind = authMode === 'oauth' ? 'oauth' : 'manual';
      return {
        key, kind, connectorId: item.id, name: item.name,
        serverName: server.serverName, transport: server.transport,
        endpoint: server.url || server.command || '本地 Mock',
        authMode, enabled: true,
        connectionState: healthStates.get(item.id) ?? 'configured',
        scope: { binding, label: scopeLabel(binding, names), visibleInWorkspace },
        ...installedScenarioFields(item, { ...server, connectorId: item.id, kind, auth: { mode: authMode } }, {
          includeScenarios: params.includeScenarios, visibleInWorkspace, issuer: item.auth.issuer,
          authorizedResources: [server.oauthResource ?? server.url],
        }),
      };
    }));
    const scopeDocument = scopeService.snapshot();
    json(res, { ok: true, detail: { items, scope: {
      revision: scopeDocument.revision,
      workspaces: mockWorkspaces,
      history: scopeDocument.history.map((item) => ({ revision: item.revision, createdAt: item.createdAt, bindingCount: item.bindings.length })),
    } } }); return;
  }
  if (method === 'migrationPreview') { json(res, { ok: true, detail: { pendingCount: 0, items: [] } }); return; }
  if (method === 'governance') {
    const detail = governanceDetail();
    json(res, { ok: true, message: `Mock 治理策略 revision=${detail.revision}`, detail }); return;
  }
  if (method === 'previewPolicy') {
    try {
      const connector = catalog.find((item) => item.id === params.connectorId);
      const fallbackServer = connector?.servers?.[0]?.serverName ?? 'mock-server';
      const { mutation, rules } = nextRules(params);
      const changed = JSON.stringify(rules) !== JSON.stringify(governanceRules);
      const impact = policyImpact(params.connectorId, params.serverName || fallbackServer, governanceRules, rules);
      json(res, {
        ok: true,
        message: changed
          ? `Mock 策略预览：将影响 ${impact.changedToolCount}/${impact.observedToolCount} 个 Host 已观察工具`
          : 'Mock 策略预览：目标规则没有变化',
        detail: { baseRevision: governanceRevision, mutation, changed, impact, capabilities: governanceCapabilities },
      }); return;
    } catch (error) {
      json(res, { ok: false, message: `Mock 策略预览失败: ${error.message}` }); return;
    }
  }
  if (method === 'applyPolicy') {
    if (params.expectedRevision !== governanceRevision) {
      json(res, { ok: false, message: `Mock 策略已变化（当前 revision=${governanceRevision}），请重新预览` }); return;
    }
    try {
      const connector = catalog.find((item) => item.id === params.connectorId);
      const fallbackServer = connector?.servers?.[0]?.serverName ?? 'mock-server';
      const { rules } = nextRules(params);
      const changed = JSON.stringify(rules) !== JSON.stringify(governanceRules);
      const impact = policyImpact(params.connectorId, params.serverName || fallbackServer, governanceRules, rules);
      const previousRevision = governanceRevision;
      if (changed) {
        governanceHistory.push({ revision: previousRevision, createdAt: Date.now(), rules: governanceRules.map((rule) => ({ ...rule })) });
        governanceHistory = governanceHistory.slice(-20);
        governanceRules = rules;
        governanceRevision += 1;
      }
      json(res, {
        ok: true,
        message: changed ? `Mock 策略已应用（revision=${governanceRevision}）` : 'Mock 策略没有变化',
        detail: { ...governanceDetail(), impact, changed, rollbackRevision: previousRevision },
      }); return;
    } catch (error) {
      json(res, { ok: false, message: `Mock 策略应用失败: ${error.message}` }); return;
    }
  }
  if (method === 'rollbackPolicy') {
    if (params.expectedRevision !== governanceRevision) {
      json(res, { ok: false, message: `Mock 策略已变化（当前 revision=${governanceRevision}），请重新读取` }); return;
    }
    const target = governanceHistory.find((item) => item.revision === params.rollbackRevision);
    if (!target) { json(res, { ok: false, message: `Mock 找不到 revision=${params.rollbackRevision}` }); return; }
    const previousRevision = governanceRevision;
    governanceHistory.push({ revision: previousRevision, createdAt: Date.now(), rules: governanceRules.map((rule) => ({ ...rule })) });
    governanceHistory = governanceHistory.slice(-20);
    governanceRules = target.rules.map((rule) => ({ ...rule }));
    governanceRevision += 1;
    json(res, { ok: true, message: `Mock 已恢复 revision=${params.rollbackRevision} 的策略内容`, detail: { ...governanceDetail(), changed: true, rollbackRevision: previousRevision } }); return;
  }
  if (method === 'scopeContext') {
    const document = scopeService.snapshot();
    json(res, { ok: true, message: `Mock 连接作用域 revision=${document.revision}`, detail: {
      revision: document.revision,
      workspaces: mockWorkspaces,
      history: document.history.map((item) => ({ revision: item.revision, createdAt: item.createdAt, bindingCount: item.bindings.length })),
      credentialsStoredInScopeDocument: false,
    } }); return;
  }
  if (method === 'connectionStatistics') {
    json(res, { ok: true, detail: { available: true, persistent: false,
      cumulativeSuccessfulConnections: connected.size, newSuccessfulConnections30d: connected.size,
      historicalBaseline: 0, items: [] } }); return;
  }
  if (method === 'previewConnectionScope') {
    try {
      const target = params.targetScope === 'project'
        ? { scope: 'project', workspaceId: params.targetWorkspaceId, workspaceIds: params.targetWorkspaceIds }
        : { scope: 'global' };
      const preview = scopeService.preview({ connectionKey: params.key, mode: params.mode, target });
      const serverName = catalog.flatMap((item) => item.servers).find((server) => params.key.endsWith(`:${server.serverKey}`))?.serverName ?? params.key;
      json(res, { ok: true, message: 'Mock 作用域预览：将影响 1 个 Server、125 个已知工具；凭据不会复制', detail: {
        ...preview,
        key: params.key,
        mode: params.mode,
        canApply: true,
        credentialsCopied: false,
        impact: { serverCount: 1, toolCount: 125, servers: [{ serverName, tools: ['mock_tool_001', 'mock_tool_002'] }] },
      } }); return;
    } catch (error) {
      json(res, { ok: false, message: `Mock 作用域预览失败: ${error.message}` }); return;
    }
  }
  if (method === 'applyConnectionScope') {
    try {
      const target = params.targetScope === 'project'
        ? { scope: 'project', workspaceId: params.targetWorkspaceId, workspaceIds: params.targetWorkspaceIds }
        : { scope: 'global' };
      const result = await scopeService.apply({ connectionKey: params.key, mode: params.mode, target }, { expectedRevision: params.expectedRevision });
      json(res, { ok: true, message: `Mock 连接作用域已更新（revision=${result.document.revision}）`, detail: {
        revision: result.document.revision,
        rollbackRevision: result.previousRevision,
        changed: result.changed,
        credentialsCopied: false,
      } }); return;
    } catch (error) {
      json(res, { ok: false, message: `Mock 作用域应用失败: ${error.message}` }); return;
    }
  }
  if (method === 'previewConnectionScopeRollback') {
    const document = scopeService.snapshot();
    json(res, { ok: true, message: 'Mock 作用域回滚预览', detail: {
      baseRevision: document.revision,
      rollbackRevision: params.rollbackRevision,
      impact: { serverCount: 1, toolCount: 125, servers: [{ serverName: 'mock-server', tools: ['mock_tool_001', 'mock_tool_002'] }] },
      credentialsCopied: false,
    } }); return;
  }
  if (method === 'rollbackConnectionScope') {
    try {
      const result = await scopeService.rollback(params.rollbackRevision, { expectedRevision: params.expectedRevision });
      json(res, { ok: true, message: `Mock 已恢复 revision=${params.rollbackRevision} 的作用域绑定`, detail: {
        revision: result.document.revision,
        rollbackRevision: result.previousRevision,
        changed: result.changed,
        credentialsCopied: false,
      } }); return;
    } catch (error) {
      json(res, { ok: false, message: `Mock 作用域回滚失败: ${error.message}` }); return;
    }
  }
  if (method === 'toolExplorer') {
    const connections = catalog.filter((item) => connected.has(item.id)).flatMap((item) => item.servers.map((server, index) => {
      const key = `${item.id}:${server.serverKey}`;
      const failed = index === 1 && !mockExplorerRecovered.has(key);
      return { connectionKey: key, connectorId: item.id, connectorName: item.name, connectionName: `${item.name} · ${server.serverKey}`,
        serverName: server.serverName, status: failed ? 'failed' : 'success', checkedAt: mockObservedAt, observedAt: mockObservedAt,
        toolCount: 125, diagnostic: failed ? {
          stageLabel: t('网络与传输'),
          message: t('模拟连接超时（非真实服务故障）'),
          action: t('检查网络后重新发现工具'),
        } : null };
    }));
    const selectedConnections = connections.filter((c) => (!params.connectionKey || c.connectionKey === params.connectionKey)
      && (!params.serverName || c.serverName === params.serverName) && (!params.status || c.status === params.status));
    const entries = selectedConnections.map((c) => createToolCatalogRecord({ key: c.connectionKey, connectorId: c.connectorId, serverName: c.serverName, transport: 'stdio' },
      Array.from({ length: 125 }, (_, i) => ({ name: `mock_tool_${String(i + 1).padStart(3, '0')}`, title: t('Mock 工具 {number}', { number: i + 1 }), description: t('本机无凭据测试数据，不执行真实工具。') })), mockObservedAt));
    const result = browseToolCatalog(entries, params);
    json(res, { ok: true, message: 'Mock 工具浏览', detail: { ...result,
      items: result.items.map((item) => ({ ...item, connection: connections.find((c) => c.connectionKey === item.connectionKey) })),
      connections, selectedConnections, scopeLabel: t('本机无凭据模拟连接') } }); return;
  }
  if (method === 'toolExplorerAction') {
    mockExplorerRecovered.add(params.connectionKey);
    publishStatus('tools');
    json(res, { ok: true, message: '模拟操作完成：未访问真实服务' }); return;
  }
  if (method === 'toolsList') {
    const connector = catalog.find((item) => item.id === params.connectorId);
    const selected = connector?.servers.find(entry =>
      (!params.connectionKey || params.connectionKey === `${connector.id}:${entry.serverKey}`)
      && (!params.serverName || params.serverName === entry.serverName));
    if ((params.connectionKey && (!connected.has(params.connectorId)
      || !connectionVisibleInWorkspace(scopeService.binding(params.connectionKey), params.workspaceId)))
      || (!selected && (params.connectionKey || params.serverName))) {
      json(res, { ok: false, message: 'Mock connection unavailable in this workspace' }); return;
    }
    const server = selected ?? { serverKey: 'mock', serverName: 'mock-server' };
    const tools = Array.from({ length: 125 }, (_, index) => {
      const name = `mock_tool_${String(index + 1).padStart(3, '0')}`;
      const publicName = publicToolName(server.serverName, name);
      const resolved = resolveGovernancePolicy({
        connectorId: params.connectorId,
        serverName: server.serverName,
        toolName: name,
        publicName,
        connectionEnabled: true,
      }, governanceRules, { t });
      return {
        name,
        publicName,
        title: t('Mock 工具 {number}', { number: index + 1 }),
        description: t('本地无凭据 UI 验收数据：用于验证分批渲染与搜索的第 {number} 个工具。', { number: index + 1 }),
        policy: {
          configuredEffect: directEffect('tool', params.connectorId, server.serverName, name),
          desiredEffect: resolved.effect,
          source: resolved.source,
          sourceLabel: resolved.sourceLabel,
          observed: true,
          finalState: resolved.effect === 'deny' ? 'denied' : 'allowed',
          enforced: true,
        },
      };
    });
    const serverResolved = resolveGovernancePolicy({ connectorId: params.connectorId, serverName: server.serverName, connectionEnabled: true }, governanceRules, { t });
    healthStates.set(params.connectorId, 'healthy');
    json(res, { ok: true, detail: {
      totalTools: tools.length,
      connectionState: 'healthy',
      governance: {
        revision: governanceRevision,
        connectionPolicy: directEffect('connection', params.connectorId),
        precedenceLabel: t('Tool > Server > Connection > 默认允许'),
        capabilities: governanceCapabilities,
      },
      servers: [{
        serverKey: server.serverKey,
        serverName: server.serverName,
        ok: true,
        policy: {
          configuredEffect: directEffect('server', params.connectorId, server.serverName),
          desiredEffect: serverResolved.effect,
          source: serverResolved.source,
          sourceLabel: serverResolved.sourceLabel,
          lifecycleEnabled: true,
        },
        tools,
      }],
    } }); return;
  }
  if (method === 'toolSearch') {
    const query = String(params.query ?? '').toLowerCase();
    const items = Array.from({ length: 125 }, (_, index) => {
      const name = `mock_tool_${String(index + 1).padStart(3, '0')}`;
      return {
        connectorId: params.connectorId || 'mock-connector',
        serverName: catalog.find((item) => item.id === params.connectorId)?.servers?.[0]?.serverName ?? 'mock-server',
        name,
        title: t('Mock 工具 {number}', { number: index + 1 }),
        description: t('本地无凭据 UI 验收数据：第 {number} 个工具。', { number: index + 1 }),
        observedAt: Date.now(),
        stale: false,
      };
    }).filter((tool) => `${tool.name} ${tool.title} ${tool.description}`.toLowerCase().includes(query)).slice(0, params.limit || 20);
    json(res, { ok: true, message: `Mock 找到 ${items.length} 个工具`, detail: { items, source: 'last-success-cache', discoveryOnly: true } }); return;
  }
  if (method === 'toolDetail' || method === 'toolExplorerDetail') {
    json(res, { ok: true, message: `Mock 工具详情：${params.toolName}`, detail: { tool: {
      connectorId: params.connectorId,
      connectionKey: params.connectionKey,
      serverName: params.serverName,
      name: params.toolName,
      title: params.toolName,
      description: t('本地无凭据 UI 验收数据；不会执行真实 MCP 工具。'),
      inputSchema: { type: 'object', properties: { query: { type: 'string', description: t('公开检索词'), minLength: 1 },
        mode: { type: 'string', enum: ['basic', 'full'], description: t('返回详细程度') },
        filters: { type: 'object', properties: { regions: { type: 'array', items: { type: 'string' } } } },
        target: { oneOf: [{ type: 'string' }, { type: 'number' }] } }, required: ['query'] },
      observedAt: Date.now(),
      stale: false,
      schemaTruncated: false,
    }, source: 'last-success-cache', discoveryOnly: true } }); return;
  }
  if (method === 'healthCheck') {
    const ids = params.connectorId ? [params.connectorId] : [...connected];
    ids.forEach((id) => healthStates.set(id, 'healthy'));
    publishStatus('status');
    json(res, { ok: true, message: `已检查 ${ids.length} 个连接器：${ids.length} 个正常`, detail: { items: ids.map((connectorId) => ({ connectorId, connectionState: 'healthy' })) } }); return;
  }
  if (method === 'connect') {
    const connector = catalog.find((item) => item.id === params.connectorId);
    connected.add(params.connectorId);
    await scopeService.assignMany((connector?.servers ?? []).map((server) => `${params.connectorId}:${server.serverKey}`), params.scope === 'project'
      ? { scope: 'project', workspaceId: params.workspaceId }
      : { scope: 'global' });
    json(res, { ok: true, message: 'Mock 连接成功' }); return;
  }
  if (method === 'configure') {
    if (params.connectorId === 'wind-stock-data' && params.bearerToken !== 'valid-wind-key') {
      json(res, { ok: false, message: '连接验证失败：wind_stock_data：Key/Token 无效、已过期或当前账号没有该 Server 权限（HTTP 401）。未保存连接，请修正后重试。' }); return;
    }
    if (params.connectorId) connected.add(params.connectorId);
    json(res, { ok: true, message: `Mock 已配置 ${params.connectorId || params.name}` }); return;
  }
  if (['previewJsonImport', 'testJsonImport', 'enableJsonImport'].includes(method)) {
    let entries;
    try { entries = previewJsonEntries(params.json, { t: createTranslator('zh-CN') }); }
    catch (error) { json(res, { ok: false, message: error.message }); return; }
    const scope = params.scope === 'project'
      ? mockWorkspaces.find(item => item.workspaceId === params.workspaceId)?.title || params.workspaceId
      : '全局';
    const skipped = new Set(params.skipped);
    const preview = entries.map(({ record, raw, ...row }) => {
      const base = { ...row, scope, explicitEnabled: raw?.enabled === true };
      if (skipped.has(row.id)) return { ...base, status: 'skipped' };
      if (!record) return { ...base, status: 'invalid' };
      const peers = entries.filter(item => item.id !== row.id && !skipped.has(item.id) && item.record?.serverName === record.serverName)
        .map(({ path, name }) => ({ path, name }));
      const token = createHash('sha256').update(JSON.stringify([row.id, scope, raw])).digest('hex');
      const ready = { ...base, serverName: record.serverName, token };
      if (peers.length) return { ...ready, status: 'batch-conflict', peers, token: undefined };
      const existing = importedConnections.get(record.serverName);
      if (existing) return { ...ready, status: 'existing-conflict', existing: [existing], overwriteToken: `overwrite-${ready.token}` };
      return { ...ready, status: 'ready' };
    });
    if (method === 'previewJsonImport') { json(res, { ok: true, detail: { entries: preview } }); return; }
    const requested = method === 'testJsonImport' ? [params.selection] : params.selection;
    if (!requested?.length || requested.some(choice => {
      const row = preview[choice?.id];
      return !row?.token || choice.token !== row.token
        || (row.status === 'existing-conflict' && row.overwriteToken !== choice.overwriteToken);
    })) {
      json(res, { ok: false, message: '导入选择或重名状态已变化，请重新预览并确认' }); return;
    }
    if (method === 'testJsonImport') { json(res, { ok: true, message: '测试通过，等待启用' }); return; }
    const connections = requested.map(({ id }) => {
      const record = entries[id].record;
      const item = { name: record.name, scope, target: jsonImportTarget(record) };
      importedConnections.set(record.serverName, item);
      return { name: item.name, pendingAuthorization: false };
    });
    json(res, { ok: true, message: 'Mock JSON 导入成功', detail: { connections } }); return;
  }
  if (method === 'installFromUrl') { json(res, { ok: true, message: 'Mock 描述 URL 安装成功' }); return; }
  if (method === 'refreshCatalog') { json(res, { ok: true, message: `市场已刷新，共 ${catalog.length} 个连接器` }); return; }
  if (method === 'migrateLegacy') { json(res, { ok: true, message: 'Mock 迁移成功' }); return; }
  json(res, { ok: false, message: `Mock 未实现 ${method}` }, 400);
});

server.listen(Number(process.env.MCP_CONNECTOR_UI_PORT ?? 4173), '127.0.0.1', () => {
  const address = server.address();
  console.log(`MCP connector UI harness: http://127.0.0.1:${address.port}/mcp-connector/ui/`);
});
