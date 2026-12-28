import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  connectionRecordSchema,
  connectionSnapshotSchema,
  normalizeConnectorDescriptor,
  normalizeConnectionRecord,
  serverRefSchema,
} from '../lib/schema.js';
import { auditDescriptor, auditRawDescriptor } from '../lib/catalog.js';
import { normalizeJsonImport } from '../lib/connectors/json-connector.js';
import { buildManualRecord } from '../lib/connectors/manual-connector.js';
import { resourceMetadataUrlFallback } from '../lib/oauth.js';
import { normalizeConnectionDisplayName } from '../lib/util.js';
import { buildEntryConfig } from '../lib/mcp-provision.js';

test('Zod 4.1 兼容：非空 env、headers 与 credentialBindings 可在 domain open 前解析', () => {
  const server = serverRefSchema.parse({
    serverKey: 'stdio',
    command: 'vendor-mcp',
    serverName: 'vendor',
    env: { LOG_LEVEL: 'info' },
    credentialBindings: { VENDOR_TOKEN: 'apiToken' },
    headers: { 'X-Region': 'cn' },
  });
  assert.deepEqual(server.env, { LOG_LEVEL: 'info' });
  assert.deepEqual(server.credentialBindings, { VENDOR_TOKEN: 'apiToken' });
  assert.deepEqual(server.headers, { 'X-Region': 'cn' });

  const record = connectionRecordSchema.parse({
    key: 'vendor-main',
    connectorId: 'vendor',
    kind: 'json',
    name: 'Vendor',
    transport: 'stdio',
    command: 'vendor-mcp',
    serverName: 'vendor',
    env: { VENDOR_TOKEN: 'redacted-test-value' },
    headers: { 'X-Region': 'cn' },
    createdAt: 1,
    updatedAt: 1,
  });
  assert.deepEqual(record.env, { VENDOR_TOKEN: 'redacted-test-value' });
  assert.deepEqual(record.headers, { 'X-Region': 'cn' });
});

test('normalizeConnectorDescriptor 补齐默认值', () => {
  const d = normalizeConnectorDescriptor({
    id: 'acme',
    name: 'ACME',
    auth: { mode: 'oauth2-pkce', issuer: 'https://auth.example.com' },
    servers: [{ serverKey: 'a', url: 'https://mcp.example.com/stream', serverName: 'acme-a' }],
  });
  assert.equal(d.id, 'acme');
  assert.equal(d.category, '其他');
  assert.equal(d.published, true);
  assert.equal(d.featured, false);
  assert.equal(d.auth.mode, 'oauth2-pkce');
  assert.equal(d.auth.scope, 'mcp:tools');
  assert.equal(d.auth.clientName, 'DeepSeek Harness - MCP 连接器');
  assert.equal(d.servers[0].transport, 'streamable-http');
  assert.equal(d.probeStatus, 'unverified');
  assert.deepEqual(d.promptVariables, []);
  assert.deepEqual(d.toolsSnapshot, []);
});

test('normalizeConnectorDescriptor 接受参数化 Prompt 与工具快照', () => {
  const d = normalizeConnectorDescriptor({
    id: 'templated', name: 'Templated',
    auth: {
      mode: 'bearer',
      credentialName: 'Vendor Access Token',
      credentialPlaceholder: '请输入 Token',
      credentialDescription: '仅保存在本机',
      credentialHelpLabel: '如何获取 Token？',
      credentialHelpUrl: 'https://tushare.pro/document/1?doc_id=39',
    },
    promptVariables: [{ name: 'company', label: '企业名称', required: true }],
    prompts: [{ title: '查询', text: '查询 {{company}}' }],
    probeStatus: 'pass',
    toolsSnapshot: [{ serverKey: 'main', tools: [{ name: 'search', description: '查询' }] }],
    servers: [{ serverKey: 'main', url: 'https://mcp.example.com/stream', serverName: 'templated' }],
  });
  assert.equal(d.promptVariables[0].name, 'company');
  assert.equal(d.auth.credentialName, 'Vendor Access Token');
  assert.equal(d.auth.credentialPlaceholder, '请输入 Token');
  assert.equal(d.auth.credentialDescription, '仅保存在本机');
  assert.equal(d.auth.credentialHelpLabel, '如何获取 Token？');
  assert.equal(d.auth.credentialHelpUrl, 'https://tushare.pro/document/1?doc_id=39');
  assert.deepEqual(d.auth.credentialFields, [{
    key: 'credential',
    label: 'Vendor Access Token',
    placeholder: '请输入 Token',
    description: '仅保存在本机',
    helpLabel: '如何获取 Token？',
    required: true,
    secret: true,
  }]);
  assert.equal(d.probeStatus, 'pass');
  assert.equal(d.toolsSnapshot[0].tools[0].name, 'search');
});

test('credential help links reject non-HTTPS URLs and survive normalization', () => {
  const source = { id: 'help', name: 'Help', servers: [{ serverKey: 'main', serverName: 'help', url: 'https://example.com/mcp' }], auth: { mode: 'bearer', credentialHelpUrl: 'https://example.com/token' } };
  assert.equal(normalizeConnectorDescriptor(normalizeConnectorDescriptor(source)).auth.credentialHelpUrl, source.auth.credentialHelpUrl);
  for (const url of ['javascript:alert(1)', 'http://example.com/token']) {
    assert.throws(() => normalizeConnectorDescriptor({ ...source, auth: { ...source.auth, credentialHelpUrl: url } }));
  }
});

test('normalizeConnectorDescriptor 拒绝缺 servers 的描述', () => {
  assert.throws(() => normalizeConnectorDescriptor({ id: 'x', name: 'X' }), /servers/);
});

test('auditDescriptor 拒绝目录携带密钥类头', () => {
  assert.throws(
    () =>
      auditDescriptor(
        normalizeConnectorDescriptor({
          id: 'x',
          name: 'X',
          servers: [
            { serverKey: 'a', url: 'https://mcp.example.com/stream', serverName: 'x-a', headers: { Authorization: 'Bearer secret' } },
          ],
        }),
      ),
    /密钥类头/,
  );
});

test('normalizeJsonImport: mcpServers 格式 + Bearer 提升', () => {
  const { records, skipped } = normalizeJsonImport({
    mcpServers: {
      'my-vendor': {
        type: 'streamable-http',
        url: 'https://vendor.example.com/mcp/stream',
        headers: { Authorization: 'Bearer tok123', 'X-Extra': '1' },
      },
    },
  });
  assert.equal(records.length, 1);
  assert.equal(skipped.length, 0);
  const r = records[0];
  assert.equal(r.kind, 'json');
  assert.equal(r.serverName, 'my-vendor');
  assert.equal(r.auth.mode, 'bearer');
  assert.equal(r.auth.bearerToken, 'tok123');
  assert.equal(r.headers['X-Extra'], '1');
  assert.equal('Authorization' in r.headers, false);
});

test('normalizeJsonImport: 全小写 streamablehttp 保留 URL 和静态 Authorization', () => {
  const url = 'https://vendor.example.com:8643/mcp';
  const input = JSON.stringify({
    mcpServers: { vendor: { type: 'streamablehttp', url, headers: { Authorization: 'XXXXXXXX' } } },
  });
  const { records, skipped } = normalizeJsonImport(input);
  assert.equal(records.length, 1);
  assert.deepEqual(skipped, []);
  assert.equal(records[0].transport, 'streamable-http');
  assert.equal(records[0].url, url);
  assert.deepEqual(records[0].headers, { Authorization: 'XXXXXXXX' });
});

test('连接显示名去除首尾空格并拒绝空值、控制字符与超长值', () => {
  assert.equal(normalizeConnectionDisplayName('  生产数据  '), '生产数据');
  assert.throws(() => normalizeConnectionDisplayName('  '), /不能为空/);
  assert.throws(() => normalizeConnectionDisplayName('生产\n数据'), /控制字符/);
  assert.throws(() => normalizeConnectionDisplayName('x'.repeat(81)), /80/);
  assert.equal(normalizeConnectionDisplayName('📦'.repeat(80)), '📦'.repeat(80));
});

test('normalizeJsonImport: connections 格式 api-key', () => {
  const { records } = normalizeJsonImport({
    connections: [
      { name: '地图', url: 'https://mcp.example.com/stream', serverName: 'geo', authMode: 'api-key', apiKeyHeader: 'X-Key', apiKeyValue: 'v1' },
    ],
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].auth.mode, 'api-key');
  assert.equal(records[0].auth.apiKeyValue, 'v1');
});

test('连接记录和导入支持 always/session 注入模式', () => {
  const legacy = normalizeConnectionRecord({
    key: 'legacy', connectorId: 'legacy', kind: 'manual', name: 'Legacy',
    transport: 'streamable-http', url: 'https://example.com/mcp', serverName: 'legacy',
    createdAt: 1, updatedAt: 1,
  });
  assert.equal(legacy.injectionMode, undefined, '旧记录保持可读，运行时按 always 解释');
  assert.equal(connectionRecordSchema.parse({ ...legacy, injectionMode: 'session' }).injectionMode, 'session');
  assert.throws(() => connectionRecordSchema.parse({ ...legacy, injectionMode: 'keyword' }), /injectionMode/);

  const { records } = normalizeJsonImport({
    connections: [{ name: 'Session', url: 'https://example.com/mcp', injectionMode: 'session' }],
  });
  assert.equal(records[0].injectionMode, 'session');
  assert.equal(buildManualRecord({ name: 'Always', url: 'https://example.com/mcp' }).injectionMode, 'always');
});

test('normalizeJsonImport: 局域网 HTTP 必须按条目显式授权', () => {
  assert.throws(
    () => normalizeJsonImport({ mcpServers: { lan: { url: 'http://192.168.31.138:8188/mcp' } } }),
    /explicit confirmation/,
  );
  const { records } = normalizeJsonImport({
    mcpServers: {
      lan: {
        url: 'http://192.168.31.138:8188/mcp',
        allowInsecurePrivateNetwork: true,
      },
    },
  });
  assert.equal(records[0].url, 'http://192.168.31.138:8188/mcp');
  assert.equal(records[0].allowInsecurePrivateNetwork, true);
});

test('normalizeJsonImport: stdio 透传 + 缺 url 跳过', () => {
  const { records, skipped } = normalizeJsonImport({
    mcpServers: {
      local: { command: 'npx', args: ['-y', 'x'], env: { LOG_LEVEL: 'info' }, cwd: '/tmp' },
      broken: { type: 'streamable-http' },
      ok: { url: 'https://mcp.example.com/stream' },
    },
  });
  assert.equal(records.length, 2);
  assert.equal(skipped.length, 1);
  assert.equal(records[0].transport, 'stdio');
  assert.equal(records[0].command, 'npx');
  assert.deepEqual(records[0].args, ['-y', 'x']);
  assert.deepEqual(records[0].env, { LOG_LEVEL: 'info' });
  assert.equal(records[0].cwd, '/tmp');
  assert.ok(skipped.some((s) => s.includes('缺 url')));
});

test('normalizeJsonImport: 全部跳过时抛错', () => {
  assert.throws(
    () => normalizeJsonImport({ mcpServers: { local: { type: 'stdio' } } }),
    /没有可导入的连接/,
  );
});

test('stdio 描述校验、SSE 协议保留与目录 env 密钥审计', () => {
  const descriptor = normalizeConnectorDescriptor({
    id: 'local-tools', name: 'Local Tools', auth: { mode: 'none' },
    servers: [{ serverKey: 'main', transport: 'stdio', command: 'npx', args: ['-y', 'server'], serverName: 'local-tools' }],
  });
  assert.equal(descriptor.servers[0].transport, 'stdio');
  assert.equal(descriptor.servers[0].url, undefined);
  assert.throws(() => normalizeConnectorDescriptor({
    id: 'bad', name: 'Bad', servers: [{ serverKey: 'main', transport: 'stdio', serverName: 'bad' }],
  }), /command 必填/);
  assert.equal(normalizeConnectorDescriptor({
    id: 'legacy', name: 'Legacy', servers: [{ serverKey: 'main', transport: 'sse', url: 'https://mcp.example.com/sse', serverName: 'legacy' }],
  }).servers[0].transport, 'sse');
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor({
    id: 'secret-env', name: 'Secret env', auth: { mode: 'none' },
    servers: [{ serverKey: 'main', transport: 'stdio', command: 'npx', env: { GITHUB_TOKEN: 'x' }, serverName: 'secret-env' }],
  })), /env.*密钥类变量/);
});

test('stdio 市场凭据仅声明字段和 env 绑定，支持多字段且拒绝错误引用', () => {
  const raw = {
    id: 'stdio-credential', name: 'Stdio Credential',
    auth: {
      mode: 'api-key',
      credentialFields: [
        { key: 'apiToken', label: 'API Token', required: true, secret: true },
        { key: 'region', label: '区域', required: true, secret: false },
      ],
    },
    servers: [{
      serverKey: 'main', transport: 'stdio', command: 'uvx', args: ['vendor-mcp'],
      env: { LOG_LEVEL: 'info' },
      credentialBindings: { VENDOR_API_TOKEN: 'apiToken', VENDOR_REGION: 'region' },
      serverName: 'stdio-credential',
    }],
  };
  assert.doesNotThrow(() => auditRawDescriptor(raw));
  const descriptor = auditDescriptor(normalizeConnectorDescriptor(raw));
  assert.deepEqual(descriptor.servers[0].credentialBindings, {
    VENDOR_API_TOKEN: 'apiToken',
    VENDOR_REGION: 'region',
  });
  assert.equal(descriptor.auth.credentialFields[1].secret, false);

  const unknown = structuredClone(raw);
  unknown.servers[0].credentialBindings.VENDOR_API_TOKEN = 'missing';
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(unknown)), /未知凭据字段/);

  const staticSecret = structuredClone(raw);
  staticSecret.servers[0].env.VENDOR_API_TOKEN = 'must-not-be-in-catalog';
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(staticSecret)), /env.*密钥类变量/);
});

test('OAuth stdio 只允许把同连接器 HTTP resource 的 Token 注入声明的环境变量', () => {
  const raw = {
    id: 'oauth-stdio', name: 'OAuth stdio',
    auth: { mode: 'oauth2-pkce', issuer: 'https://agent.example.com' },
    servers: [
      { serverKey: 'remote', url: 'https://agent.example.com/mcp/document/stream', serverName: 'document', transport: 'streamable-http' },
      {
        serverKey: 'local', transport: 'stdio', command: 'npx', args: ['-y', 'document-mcp'],
        serverName: 'document-local', oauthResource: 'https://agent.example.com/mcp/document/stream',
        oauthTokenEnv: 'DOCUMENT_AUTHORIZATION',
      },
    ],
  };
  const descriptor = auditDescriptor(normalizeConnectorDescriptor(raw));
  assert.equal(descriptor.servers[1].oauthResource, raw.servers[1].oauthResource);
  assert.equal(descriptor.servers[1].oauthTokenEnv, 'DOCUMENT_AUTHORIZATION');

  const missingBinding = structuredClone(raw);
  delete missingBinding.servers[1].oauthTokenEnv;
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(missingBinding)), /oauthResource 和 oauthTokenEnv/);

  const foreignResource = structuredClone(raw);
  foreignResource.servers[1].oauthResource = 'https://other.example.com/mcp';
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(foreignResource)), /同一连接器的 HTTP resource/);

  const conflictingBinding = structuredClone(raw);
  conflictingBinding.servers[1].credentialBindings = { DOCUMENT_AUTHORIZATION: 'credential' };
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(conflictingBinding)), /不能同时声明 credentialBindings/);
});

test('HTTP Server 可声明 oauthResource：请求 URL 与 OAuth 资源标识解耦', () => {
  const raw = {
    id: 'exa-search', name: 'Exa 网络搜索',
    auth: { mode: 'oauth2-pkce', issuer: 'https://auth.exa.ai', scope: 'mcp:tools' },
    servers: [{
      serverKey: 'exa-search',
      url: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_run',
      oauthResource: 'https://mcp.exa.ai/mcp',
      serverName: 'exa-search',
      transport: 'streamable-http',
    }],
  };
  const descriptor = auditDescriptor(normalizeConnectorDescriptor(raw));
  assert.equal(descriptor.servers[0].url, raw.servers[0].url, '实际请求 URL 必须保留查询参数');
  assert.equal(descriptor.servers[0].oauthResource, 'https://mcp.exa.ai/mcp', 'HTTP oauthResource 不得被静默丢弃');

  const crossOrigin = structuredClone(raw);
  crossOrigin.servers[0].oauthResource = 'https://evil.example.com/mcp';
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(crossOrigin)), /同源/);

  const notOauth = structuredClone(raw);
  notOauth.auth = { mode: 'none' };
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(notOauth)), /只有 oauth2-pkce/);

  const tokenEnv = structuredClone(raw);
  tokenEnv.servers[0].oauthTokenEnv = 'EXA_AUTHORIZATION';
  assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(tokenEnv)), /oauthTokenEnv/);

  const plain = structuredClone(raw);
  delete plain.servers[0].oauthResource;
  assert.equal(auditDescriptor(normalizeConnectorDescriptor(plain)).servers[0].oauthResource, undefined,
    '未声明 oauthResource 时行为与旧版一致');
});

test('旧 connection record 的 SSE 协议保留，stdio 字段保留', () => {
  const base = { key: 'x', connectorId: 'x', kind: 'json', name: 'X', serverName: 'x', createdAt: 1, updatedAt: 1 };
  assert.equal(normalizeConnectionRecord({ ...base, transport: 'sse', url: 'https://mcp.example.com/sse' }).transport, 'sse');
  const stdio = normalizeConnectionRecord({ ...base, transport: 'stdio', command: 'uvx', args: ['server'], env: { MODE: 'test' } });
  assert.equal(stdio.command, 'uvx');
  assert.deepEqual(stdio.env, { MODE: 'test' });
  const staleAuth = normalizeConnectionRecord({
    ...base, transport: 'stdio', command: 'uvx', auth: { mode: 'bearer', bearerToken: 'must-not-pass' },
  });
  assert.equal(staleAuth.auth, undefined);
  const oauthStdio = normalizeConnectionRecord({
    ...base, transport: 'stdio', command: 'npx', oauthTokenEnv: 'DOCUMENT_AUTHORIZATION',
    auth: { mode: 'oauth', grantKey: 'grant:test' },
  });
  assert.deepEqual(oauthStdio.auth, { mode: 'oauth', grantKey: 'grant:test' });
  assert.equal(oauthStdio.oauthTokenEnv, 'DOCUMENT_AUTHORIZATION');
  const lan = normalizeConnectionRecord({
    ...base,
    transport: 'streamable-http',
    url: 'http://10.0.0.8/mcp',
    allowInsecurePrivateNetwork: true,
  });
  assert.equal(lan.allowInsecurePrivateNetwork, true);
  assert.throws(
    () => normalizeConnectionRecord({ ...base, transport: 'streamable-http', url: 'http://10.0.0.8/mcp' }),
    /explicit confirmation/,
  );
});

test('buildManualRecord: bearer / api-key / none', () => {
  const bearer = buildManualRecord({ name: 'A', url: 'https://mcp.example.com/stream', authMode: 'bearer', bearerToken: 't' });
  assert.equal(bearer.auth.mode, 'bearer');
  const apikey = buildManualRecord({ name: 'B', url: 'https://mcp.example.com/stream', authMode: 'api-key', apiKeyValue: 'v' });
  assert.equal(apikey.auth.mode, 'api-key');
  assert.equal(apikey.auth.apiKeyHeader, 'X-Api-Key');
  const none = buildManualRecord({ name: 'C', url: 'https://mcp.example.com/stream' });
  assert.equal(none.auth, undefined);
});

test('buildManualRecord: 局域网 HTTP 默认拒绝，仅显式授权的私有 IP 字面量放行', () => {
  assert.throws(() => buildManualRecord({ name: 'LAN', url: 'http://192.168.31.138:8188/mcp' }), /explicit confirmation/);
  const lan = buildManualRecord({
    name: 'LAN',
    url: 'http://192.168.31.138:8188/mcp',
    allowInsecurePrivateNetwork: true,
  });
  assert.equal(lan.allowInsecurePrivateNetwork, true);
  assert.equal(lan.url, 'http://192.168.31.138:8188/mcp');
  const ula = buildManualRecord({ name: 'ULA', url: 'http://[fd12::8]/mcp', allowInsecurePrivateNetwork: true });
  assert.equal(ula.allowInsecurePrivateNetwork, true);
  assert.throws(() => buildManualRecord({ name: 'A', url: 'http://evil.example.com/stream' }), /protocol/);
  assert.throws(() => buildManualRecord({ name: 'A', url: 'http://evil.example.com/stream', allowInsecurePrivateNetwork: true }), /protocol/);
  assert.throws(() => buildManualRecord({ name: 'Link local', url: 'http://169.254.169.254/latest', allowInsecurePrivateNetwork: true }), /protocol/);
  assert.throws(() => buildManualRecord({ name: 'A', url: 'ftp://x/stream' }), /protocol|invalid url/);
});

test('CGNAT HTTP 仅接受逐条布尔确认，重载时保留授权，回环和 HTTPS 不保留', () => {
  for (const host of ['100.64.0.0', '100.127.255.255', '100.96.1.2', '[::ffff:100.96.1.2]', '[fd7a:115c:a1e0::1234]']) {
    const input = { name: 'demo', url: `http://${host}:8080/mcp` };
    for (const allowInsecurePrivateNetwork of [undefined, false, 'true']) {
      assert.throws(() => buildManualRecord({ ...input, allowInsecurePrivateNetwork }),
        { code: 'INSECURE_PRIVATE_NETWORK_REQUIRES_CONFIRMATION' }, host);
    }
    const record = buildManualRecord({ ...input, allowInsecurePrivateNetwork: true });
    assert.equal(record.allowInsecurePrivateNetwork, true);
    assert.equal(normalizeConnectionRecord(record).allowInsecurePrivateNetwork, true);
    assert.throws(() => normalizeConnectionRecord({ ...record, allowInsecurePrivateNetwork: false }), /explicit confirmation/);
    assert.throws(() => normalizeConnectionRecord({ ...record, sourceTrust: 'remote' }), /explicit confirmation/);
    for (const url of ['http://localhost/mcp', `https://${host}/mcp`]) {
      assert.equal(normalizeConnectionRecord({ ...record, url }).allowInsecurePrivateNetwork, undefined);
    }
  }
});

test('HTTP 确认不放行共享网段外的公网地址、保留服务、元数据及其 IPv4 映射', () => {
  for (const ip of [
    '100.63.255.255', '100.128.0.0', '100.100.0.1', '100.100.100.100', '100.100.100.200',
    '100.101.102.103', '100.115.92.0', '100.115.93.255', '169.254.169.254',
  ]) {
    for (const host of [ip, `[::ffff:${ip}]`]) {
      assert.throws(() => buildManualRecord({ name: 'demo', url: `http://${host}/mcp`, allowInsecurePrivateNetwork: true }), /protocol/, host);
    }
  }
  for (const host of ['[fd7a:115c:a1e0::53]', '[fd00:ec2::254]', 'device.example.ts.net']) {
    assert.throws(() => buildManualRecord({ name: 'demo', url: `http://${host}/mcp`, allowInsecurePrivateNetwork: true }), /protocol/, host);
  }
});

test('serverName is checked after normalization without truncating identities or display names', () => {
  const url = 'https://example.test/mcp';
  const boundary = 'a'.repeat(32);
  const longer = boundary + '-another';
  const record = buildManualRecord({ name: longer, serverName: boundary.toUpperCase(), url });
  assert.equal(record.name, longer);
  assert.equal(record.serverName, boundary);
  assert.equal(record.key, 'custom-' + boundary);
  assert.equal(buildManualRecord({ name: 'My     DB', url }).serverName, 'my-db');
  assert.match(buildManualRecord({ name: '数据库', url }).serverName, /^srv-[a-f0-9]{16}$/);
  for (const input of [{ url }, { transport: 'sse', url }, { transport: 'stdio', command: 'fixture' }]) {
    for (const name of [boundary + 'b', 'a'.repeat(55), 'a'.repeat(80)]) {
      assert.throws(() => buildManualRecord({ name, ...input }), /serverName.*32/);
      assert.throws(() => buildManualRecord({ name: 'Display', serverName: name, ...input }), /serverName.*32/);
      assert.throws(() => normalizeJsonImport({ mcpServers: { [name]: input } }), /serverName.*32/);
      assert.throws(() => normalizeJsonImport({ connections: [{ name: 'Display', serverName: name, ...input }] }), /serverName.*32/);
    }
    const { records } = normalizeJsonImport({ mcpServers: { [longer]: { ...input, serverName: boundary } } });
    assert.equal(records[0].key, 'json-' + boundary);
    assert.equal(records[0].name, longer);
  }
});

test('本机快照保留 stdio 启动确认和会话名单，手工与 JSON 导入不沿用授权', () => {
  const record = {
    ...buildManualRecord({ name: 'Reports', transport: 'stdio', command: 'node' }),
    sourceTrust: 'remote', stdioLaunchConfirmed: true, stdioLaunchFingerprint: 'fixture',
    injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['session-a'] },
  };
  const snapshot = connectionSnapshotSchema.parse({
    key: 'previous', reason: 'update', createdAt: 1, updatedAt: 1,
    targetKeys: [record.key], records: [record], absentKeys: [],
  });
  const restored = normalizeConnectionRecord(snapshot.records[0]);
  assert.equal(restored.sourceTrust, 'remote');
  assert.equal(restored.stdioLaunchConfirmed, true);
  assert.equal(restored.stdioLaunchFingerprint, 'fixture');
  assert.equal(restored.injectionMode, 'session-allowlist');
  assert.deepEqual(restored.sessionAllowlist, record.sessionAllowlist);
  assert.throws(() => normalizeConnectionRecord({ ...restored, sessionAllowlist: undefined }), /sessionAllowlist/);

  const [fromMap] = normalizeJsonImport({ mcpServers: { reports: record } }).records;
  const [fromList] = normalizeJsonImport({ connections: [record] }).records;
  for (const imported of [buildManualRecord(record), fromMap, fromList]) {
    assert.equal(imported.sourceTrust, 'local');
    assert.equal(imported.stdioLaunchConfirmed, undefined);
    assert.equal(imported.stdioLaunchFingerprint, undefined);
    assert.equal(imported.injectionMode, 'session-allowlist');
    assert.deepEqual(imported.sessionAllowlist, { sessionIds: [] });
  }
});

test('catalog and stored identities must already satisfy the Host serverName contract', () => {
  const url = 'https://example.test/mcp';
  const base = buildManualRecord({ name: 'Valid', url });
  for (const serverName of ['x', 'A_-0'.repeat(8), '', 'a'.repeat(33), 'invalid.name', 'a b']) {
    const accepted = ['x', 'A_-0'.repeat(8)].includes(serverName);
    assert.equal(serverRefSchema.safeParse({ serverKey: 'main', serverName, url }).success, accepted);
    assert.equal(connectionRecordSchema.safeParse({ ...base, serverName }).success, accepted);
    if (!accepted) assert.throws(() => buildEntryConfig({ ...base, serverName }, new Map()), /serverName.*32/);
  }
});

test('buildManualRecord: serverName 归一化', () => {
  const r = buildManualRecord({ name: 'My DB', url: 'https://mcp.example.com/stream', serverName: 'My-DB 2' });
  assert.equal(r.serverName, 'my-db-2');
});

test('buildManualRecord: stdio 不要求 URL 并透传本机进程字段', () => {
  const record = buildManualRecord({
    name: 'Local MCP', transport: 'stdio', command: 'npx', args: ['-y', 'server'],
    envJson: { SERVICE_TOKEN: 'local-only' }, cwd: '/tmp',
  });
  assert.equal(record.transport, 'stdio');
  assert.equal(record.url, undefined);
  assert.equal(record.command, 'npx');
  assert.deepEqual(record.args, ['-y', 'server']);
  assert.deepEqual(record.env, { SERVICE_TOKEN: 'local-only' });
  assert.throws(() => buildManualRecord({ name: 'Bad', transport: 'stdio' }), /command 必填/);
});

test('buildEntryConfig: stdio 仅透传进程字段，不混入 HTTP headers', () => {
  const config = buildEntryConfig({
    transport: 'stdio', serverName: 'local', command: 'uvx', args: ['server'],
    env: { MODE: 'test' }, cwd: '/tmp', headers: { Authorization: 'should-not-pass' },
  }, new Map());
  assert.deepEqual(config, {
    transport: 'stdio', serverName: 'local', command: 'uvx', args: ['server'],
    env: { MODE: 'test' }, cwd: '/tmp', failOnStartupError: false,
  });
  const strict = buildEntryConfig({
    transport: 'stdio', serverName: 'local', command: 'uvx', args: [], env: {}, cwd: '/tmp',
  }, new Map(), { failOnStartupError: true });
  assert.equal(strict.failOnStartupError, true);
});

test('buildEntryConfig: OAuth stdio 仅在运行时注入 Bearer Token', () => {
  const record = {
    transport: 'stdio', serverName: 'document-local', command: 'npx', args: ['-y', 'document-mcp'],
    env: { LOG_LEVEL: 'info' }, oauthTokenEnv: 'DOCUMENT_AUTHORIZATION',
    auth: { mode: 'oauth', grantKey: 'grant:document' },
  };
  const config = buildEntryConfig(record, new Map([['grant:document', { accessToken: 'runtime-only-token' }]]));
  assert.deepEqual(config.env, {
    LOG_LEVEL: 'info',
    DOCUMENT_AUTHORIZATION: 'Bearer runtime-only-token',
  });
  assert.deepEqual(record.env, { LOG_LEVEL: 'info' }, '运行时注入不得污染持久化 record');
});

test('OAuth protected resource metadata fallback 保留 MCP 路径', () => {
  assert.equal(
    resourceMetadataUrlFallback('https://agent.example.com/mcp/company/stream'),
    'https://agent.example.com/mcp/.well-known/oauth-protected-resource/company/stream',
  );
});

test('HTTP header credentials validate references, collisions and transport boundaries', () => {
  const raw = {
    id: 'dual-header', name: 'Dual header',
    auth: { mode: 'api-key', credentialFields: [
      { key: 'clientId', label: 'Client ID', required: true },
      { key: 'clientSecret', label: 'Client Secret', required: true },
    ] },
    servers: [{ serverKey: 'main', serverName: 'dual', url: 'https://example.com/mcp',
      headerCredentialBindings: { 'X-Client-Id': 'clientId', 'X-Client-Secret': 'clientSecret' } }],
  };
  auditRawDescriptor(raw);
  assert.deepEqual(auditDescriptor(normalizeConnectorDescriptor(raw)).servers[0].headerCredentialBindings, raw.servers[0].headerCredentialBindings);
  for (const mutate of [
    d => { d.servers[0].headerCredentialBindings['X-Client-Secret'] = 'unknown'; },
    d => { d.servers[0].headerCredentialBindings['x-client-id'] = 'clientId'; },
    d => { d.servers[0].headers = { 'x-client-id': 'public-static' }; },
    d => { d.servers[0].headerCredentialBindings.Host = 'clientId'; },
    d => { d.auth.mode = 'none'; },
    d => { d.auth.mode = 'oauth2-pkce'; },
    d => { d.servers[0].transport = 'stdio'; d.servers[0].command = 'node'; },
    d => { delete d.servers[0].headerCredentialBindings['X-Client-Secret']; },
  ]) {
    const invalid = structuredClone(raw); mutate(invalid);
    assert.throws(() => auditDescriptor(normalizeConnectorDescriptor(invalid)));
  }
});
