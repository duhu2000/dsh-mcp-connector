import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  loadBundledCatalog,
  listCatalog,
  mergeCatalog,
  visibleDynamicDescriptors,
  fetchRemoteCatalog,
  fetchRemoteCatalogWithFallback,
  readLimitedJson,
} from '../lib/catalog.js';
import { normalizeConnectorDescriptor } from '../lib/schema.js';
import { createTranslator } from '../lib/i18n/index.js';
import { EN_DICTIONARY } from '../lib/i18n/locales/en.js';

function desc(id, { published = true, featured = false, category = '其他' } = {}) {
  return normalizeConnectorDescriptor({
    id,
    name: id,
    category,
    published,
    featured,
    servers: [{ serverKey: 'a', url: 'https://mcp.example.com/stream', serverName: `${id}-a` }],
  });
}

test('内置目录加载 + published 过滤', () => {
  const bundled = loadBundledCatalog();
  assert.ok(bundled.length >= 3, '内置目录应至少 3 条');
  const published = listCatalog(bundled, {});
  assert.ok(published.every((d) => d.published !== false));
  assert.ok(!published.some((d) => d.id === 'legacy-internal'), 'published:false 不应出现');
  assert.ok(published.some((d) => d.id === 'qcc-company'));
  const qccCards = published.filter((d) => d.id.startsWith('qcc-'));
  assert.equal(qccCards.length, 4, '内置目录应包含 4 张企查查卡片');
  assert.ok(qccCards.every((d) => d.auth.mode === 'oauth2-pkce'), '4 张企查查卡片应全部使用 OAuth 一键授权');
  assert.ok(qccCards.every((d) => d.auth.grantSharing === 'issuer'), '4 张企查查 OAuth 卡片应共享同 issuer OAuth Grant');
  assert.ok(qccCards.every((d) => d.icon === '/mcp-connector/ui/assets/qcc-logo.svg'), '4 张卡片统一使用内置企查查 Logo');
  assert.ok(qccCards.every((d) => d.prompts.length > 0), '4 张卡片均应提供可快速体验的 Prompt');
  assert.ok(qccCards.flatMap((d) => d.prompts).some((prompt) => prompt.text.includes('{{')), 'Prompt 应使用参数模板');
  assert.ok(!qccCards.flatMap((d) => d.prompts).some((prompt) => /小米科技|华为技术|雷军/.test(prompt.text)), '目录不应再硬编码示例主体');
  assert.ok(qccCards.every((d) => d.promptVariables.every((variable) => variable.required === false || variable.default)), '内置 Prompt 必填参数应提供可直接试用的默认示例');
  assert.equal(published.find((d) => d.id === 'qcc-legal')?.category, '法律合规');
  const qccDocument = published.find((d) => d.id === 'qcc-document');
  assert.equal(qccDocument?.category, '效率工具');
  assert.equal(qccDocument?.name, '企查查·智能文档解析');
  assert.equal(qccDocument?.homepage, 'https://agent.qcc.com/doc');
  assert.equal(qccDocument?.auth.mode, 'oauth2-pkce');
  assert.equal(qccDocument?.auth.issuer, 'https://agent.qcc.com');
  assert.equal(qccDocument?.auth.scope, 'mcp:tools');
  assert.equal(qccDocument?.servers.length, 2, '智能文档解析应同时配置远程 URL 与本机文件入口');
  assert.deepEqual(qccDocument?.servers.map((server) => server.transport), ['streamable-http', 'stdio']);
  assert.deepEqual(qccDocument?.servers[1]?.args, ['-y', 'qcc-document-mcp']);
  assert.equal(qccDocument?.servers[1]?.oauthResource, 'https://agent.qcc.com/mcp/document/stream');
  assert.equal(qccDocument?.servers[1]?.oauthTokenEnv, 'QCC_DOCUMENT_AUTHORIZATION');
  assert.deepEqual(qccDocument?.servers[1]?.credentialBindings, {});
  const pkulaw = published.find((d) => d.id === 'pkulaw-legal');
  assert.equal(pkulaw?.auth.mode, 'bearer', '北大法宝应以 Bearer Token 方式接入');
  assert.equal(pkulaw?.auth.credentialName, '北大法宝 Access Token');
  assert.equal(pkulaw?.servers.length, 9, '北大法宝卡片应一次配置官网公开的 9 个 Server');
  assert.equal(pkulaw?.icon, '/mcp-connector/ui/assets/pkulaw-logo.png', '北大法宝应使用内置官网 Logo');
  const wind = published.find((d) => d.id === 'wind-stock-data');
  assert.equal(wind?.auth.mode, 'bearer', 'Wind 股票数据应以 Bearer Wind Key 接入');
  assert.equal(wind?.auth.credentialName, 'Wind API Key（个人密钥）');
  assert.equal(wind?.servers.length, 1, 'Wind 股票数据卡片只接入官网当前公开的股票 MCP Server');
  assert.equal(wind?.servers[0]?.url, 'https://mcp.wind.com.cn/vserver_stock_data/mcp/');
  assert.equal(wind?.servers[0]?.headers.Accept, 'application/json, text/event-stream');
  assert.deepEqual(
    published.filter((d) => d.featured).map((d) => d.id).sort(),
    ['pkulaw-legal', 'qcc-company', 'qcc-document', 'qcc-legal', 'qcc-tender', 'wind-stock-data'],
    '推荐位应严格保留 4 张企查查卡片、北大法宝与 Wind',
  );
  assert.deepEqual(published.slice(0, 6).map((d) => d.id), ['qcc-company', 'qcc-legal', 'qcc-tender', 'qcc-document', 'pkulaw-legal', 'wind-stock-data'], 'featured 连接器应保留市场声明顺序');
});

test('mergeCatalog 优先级 + 本地覆盖', () => {
  const low = [desc('a'), desc('shared', { published: false })];
  const high = [desc('b'), desc('shared', { published: true })];
  const overrides = new Map([['b', { published: false }]]);
  const merged = mergeCatalog([low, high], overrides);
  const byId = Object.fromEntries(merged.map((d) => [d.id, d]));
  assert.equal(byId.shared.published, true, '高层覆盖低层');
  assert.equal(byId.b.published, false, '本地覆盖覆盖一切');
});

test('未发布的本机草案不会遮蔽同 id 的正式 Registry 卡片', () => {
  const remote = { ...desc('jinshuju-forms'), prompts: [{ title: '查看我的表单', text: '只读列出表单' }] };
  const localDraft = { ...desc('jinshuju-forms', { published: false }), prompts: [] };
  const privateOnly = desc('private-only', { published: false });
  const dynamic = visibleDynamicDescriptors([remote], [localDraft, privateOnly]);
  assert.deepEqual(dynamic, [privateOnly], '仅跳过与正式远程卡片冲突的未发布草案');
  const merged = mergeCatalog([[], [remote], [], dynamic]);
  assert.equal(listCatalog(merged).length, 1);
  assert.equal(merged[0], remote, '正式卡片及其 Prompt 应保留');

  const overrides = new Map([['jinshuju-forms', { published: false }]]);
  assert.equal(listCatalog(mergeCatalog([[], [remote], [], dynamic], overrides)).length, 0,
    '显式本机下架覆盖仍应生效');
  assert.deepEqual(visibleDynamicDescriptors([], [localDraft]), [localDraft],
    '远程卡片不存在时仍保留本机草案');
});

test('listCatalog 分类/关键词/精选排序', () => {
  const list = [desc('x', { category: '企业数据' }), desc('y', { category: '地图出行', featured: true }), desc('z', { category: '企业数据' })];
  const byCat = listCatalog(list, { category: '企业数据' });
  assert.deepEqual(byCat.map((d) => d.id).sort(), ['x', 'z']);
  const featured = listCatalog(list, {})[0];
  assert.equal(featured.id, 'y', 'featured 置顶');
  const kw = listCatalog(list, { keyword: '地图' });
  assert.equal(kw.length, 1);
});

test('listCatalog 同级连接器保留市场声明顺序', () => {
  const list = [desc('first'), desc('second'), desc('third')];
  assert.deepEqual(listCatalog(list, {}).map((item) => item.id), ['first', 'second', 'third']);
});

test('fetchRemoteCatalog 拉取并解析 { connectors } 结构', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v1"' });
    res.end(JSON.stringify({ connectors: [{ id: 'remote-a', name: 'Remote', servers: [{ serverKey: 'a', url: 'https://mcp.example.com/stream', serverName: 'remote-a' }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const result = await fetchRemoteCatalog(`http://127.0.0.1:${port}/catalog.json`, { requestTimeoutMs: 5000 });
    assert.equal(result.notModified, false);
    assert.equal(result.connectors.length, 1);
    assert.equal(result.connectors[0].id, 'remote-a');
  } finally {
    server.close();
  }
});

test('远程目录中 HTTP Server 的 oauthResource 经审计后保留（Exa 同构卡片）', async () => {
  const payload = {
    connectors: [{
      id: 'exa-like', name: 'Exa 同构卡片', published: true, category: '调研分析',
      auth: { mode: 'oauth2-pkce', issuer: 'https://auth.example.com' },
      servers: [{
        serverKey: 'search',
        url: 'https://mcp.example.com/mcp?tools=web_search_exa,agent_run',
        oauthResource: 'https://mcp.example.com/mcp',
        serverName: 'exa-like-search',
        transport: 'streamable-http',
      }],
    }],
  };
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const result = await fetchRemoteCatalog(`http://127.0.0.1:${port}/catalog.json`, { requestTimeoutMs: 5000 });
    assert.equal(result.connectors[0].servers[0].url, 'https://mcp.example.com/mcp?tools=web_search_exa,agent_run');
    assert.equal(result.connectors[0].servers[0].oauthResource, 'https://mcp.example.com/mcp',
      '远程卡片声明的 OAuth 资源标识必须存活到合并目录');
  } finally {
    server.close();
  }
});

test('远程 stdio 目录在校验前剥离启动确认字段，并按当前语言报告 Host 名称上限', async (ctx) => {
  const entry = {
    serverKey: 'main', transport: 'stdio', command: 'node', serverName: 'x'.repeat(32),
    stdioLaunchConfirmed: true, stdioLaunchFingerprint: 'remote',
  };
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{
      id: 'remote-stdio', name: 'Remote', auth: { mode: 'none' }, servers: [entry],
      // 即使类型不合法，来自目录的确认字段也应在解析前被丢弃。
      stdioConfirmedServers: 'main', stdioConfirmedFingerprints: { main: 'remote' },
    }]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  ctx.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/catalog.json`;
  const t = createTranslator('en', { en: EN_DICTIONARY });
  const { connectors: [card] } = await fetchRemoteCatalog(url, { t });
  assert.equal(card.servers[0].serverName, entry.serverName);
  assert.equal(card.stdioConfirmedServers, undefined);
  assert.equal(card.stdioConfirmedFingerprints, undefined);
  assert.equal(card.servers[0].stdioLaunchConfirmed, undefined);
  assert.equal(card.servers[0].stdioLaunchFingerprint, undefined);
  entry.serverName += 'x';
  await assert.rejects(fetchRemoteCatalog(url, { t }), /serverName must use 1 to 32 ASCII characters/);
});

test('fetchRemoteCatalogWithFallback 主源失败后改用备用源且不混用 ETag', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, etag: req.headers['if-none-match'] });
    if (req.url === '/primary.json') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"fallback-v1"' });
    res.end(JSON.stringify({ connectors: [{ id: 'fallback-a', name: 'Fallback', servers: [{ serverKey: 'a', url: 'https://mcp.example.com/stream', serverName: 'fallback-a' }] }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const failures = [];
  try {
    const result = await fetchRemoteCatalogWithFallback(
      `http://127.0.0.1:${port}/primary.json`,
      [`http://127.0.0.1:${port}/fallback.json`],
      {
        requestTimeoutMs: 5000,
        etag: '"primary-v1"',
        onSourceError: (failure) => failures.push(failure),
      },
    );
    assert.equal(result.notModified, false);
    assert.equal(result.connectors[0].id, 'fallback-a');
    assert.equal(result.etag, undefined, '备用源 ETag 不应写入主源缓存');
    assert.deepEqual(requests, [
      { url: '/primary.json', etag: '"primary-v1"' },
      { url: '/fallback.json', etag: undefined },
    ]);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].index, 0);
    assert.match(failures[0].error.message, /HTTP 503/);
  } finally {
    server.close();
  }
});

test('fetchRemoteCatalogWithFallback 主源 304 时不请求备用源', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/primary.json') {
      res.writeHead(304);
      res.end();
      return;
    }
    res.writeHead(500);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const result = await fetchRemoteCatalogWithFallback(
      `http://127.0.0.1:${port}/primary.json`,
      [`http://127.0.0.1:${port}/fallback.json`],
      { requestTimeoutMs: 5000, etag: '"primary-v1"' },
    );
    assert.deepEqual(result, { notModified: true });
    assert.deepEqual(requests, ['/primary.json']);
  } finally {
    server.close();
  }
});

test('readLimitedJson 拒绝超限目录响应', async () => {
  const response = new Response(JSON.stringify({ value: '0123456789' }), { headers: { 'content-type': 'application/json' } });
  await assert.rejects(() => readLimitedJson(response, 5), /超过 5 bytes/);
});
