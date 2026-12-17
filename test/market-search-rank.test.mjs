import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_QUERIES,
  assessQuery,
  checkMarketSearchRank,
  fieldRelevance,
  rankedPlugins,
  reportMarkdown,
  runMarketSearchRankCheck,
  searchText,
} from '../scripts/check-market-search-rank.mjs';

const connector = {
  name: 'dsh-mcp-connector',
  npm: 'dsh-mcp-connector',
  owner: 'duhu2000',
  url: 'https://github.com/duhu2000/dsh-mcp-connector',
  category: 'tools',
  description: {
    zh: 'MCP连接器：DeepSeek Harness 的 MCP 管理面板，支持连接管理、授权配置、跨连接搜索工具与排障。',
    en: 'MCP Connector for DeepSeek Harness: an MCP manager panel to connect servers, search tools and troubleshoot connections.',
  },
  downloads: 29_826,
  stars: 104,
};

const windows = {
  name: 'dsh-windows-mcp',
  npm: 'dsh-windows-mcp',
  owner: 'helloHub1212',
  url: 'https://github.com/helloHub1212/dsh-windows-mcp',
  category: 'tools',
  description: {
    zh: '把 Windows MCP 桌面自动化服务器接入 DSH。',
    en: 'Bridge a Windows MCP desktop automation server into DSH.',
  },
  downloads: 32_539,
  stars: 15,
};

const searchOptimizedConnector = {
  ...connector,
  description: {
    zh: 'MCP连接器：DeepSeek Harness 的专业 MCP 市场、数据市场与 MCP 管理面板，汇聚企业、金融、法律、专利、科研和地理等 Model Context Protocol（MCP）数据源。',
    en: 'MCP Connector for DeepSeek Harness: a specialist MCP marketplace and MCP manager panel for Model Context Protocol data sources.',
  },
};

function catalog(plugins = [connector, windows]) {
  return {
    updated: '2026-11-05',
    categories: { tools: { zh: '工具与能力', en: 'Tools' } },
    plugins,
  };
}

function rankReport(ok) {
  const plugins = ok ? [{ ...searchOptimizedConnector, downloads: 40_000 }, windows] : [];
  const report = checkMarketSearchRank({ catalog: catalog(plugins), marketVersion: '1.73.11' });
  assert.equal(report.ok, ok);
  return report;
}

function reconciliationScript() {
  const workflow = readFileSync(new URL('../.github/workflows/market-search-rank.yml', import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n');
  const match = workflow.match(/uses: actions\/github-script@[0-9a-f]{40}(?=\s|$)[\s\S]*?script: \|\n([\s\S]*?)\n      - name: Preserve failing status/);
  assert.ok(match, 'github-script reconciliation body should be extractable');
  return match[1].split('\n').map((line) => line.replace(/^ {12}/, '')).join('\n');
}

async function runReconciliation({ report, reportText = JSON.stringify(report), issues = [] }) {
  const calls = { paginate: [], update: [], create: [], createComment: [], warnings: [] };
  const listForRepo = async () => {
    throw new Error('listForRepo must be called through github.paginate');
  };
  const github = {
    paginate: async (method, params) => {
      assert.equal(method, listForRepo);
      calls.paginate.push({ method, params });
      return issues;
    },
    rest: {
      issues: {
        listForRepo,
        update: async (params) => { calls.update.push(params); },
        create: async (params) => { calls.create.push(params); },
        createComment: async (params) => { calls.createComment.push(params); },
      },
    },
  };
  const require = createRequire(import.meta.url);
  const fakeRequire = (specifier) => {
    if (specifier === 'node:path') return { resolve: (path) => fileURLToPath(new URL(`../${path}`, import.meta.url)) };
    if (specifier === 'node:fs') {
      return { readFileSync: (path, encoding) => {
        assert.equal(path, 'market-search-rank-report.json');
        assert.equal(encoding, 'utf8');
        if (reportText === undefined) throw new Error('synthetic read failure');
        return reportText;
      } };
    }
    return require(specifier);
  };
  const AsyncFunction = Object.getPrototypeOf(async function noop() {}).constructor;
  const execute = new AsyncFunction('require', 'github', 'context', 'core', reconciliationScript());
  await execute(fakeRequire, github, { repo: { owner: 'duhu2000', repo: 'dsh-mcp-connector' } }, {
    warning: (message) => calls.warnings.push(message),
  });
  return calls;
}

test('normalizes mixed Han and Latin search terms like dsh-market', () => {
  assert.equal(searchText('  MCP连接器 / OAuth2授权  '), 'mcp 连接器 oauth2 授权');
});

test('keeps exact, phrase and scattered field relevance tiers', () => {
  const query = searchText('mcp connector');
  const tokens = query.split(' ');
  assert.equal(fieldRelevance('mcp connector', query, tokens, 700), 1000);
  assert.equal(fieldRelevance('dsh mcp connector panel', query, tokens, 700), 900);
  assert.equal(fieldRelevance('connector for mcp', query, tokens, 700), 850);
  assert.equal(fieldRelevance('mcp only', query, tokens, 700), 0);
});

test('raw downloads decide the broad mcp tie and stars do not override them', () => {
  const rows = rankedPlugins(catalog(), 'mcp');
  assert.equal(rows[0].plugin.name, 'dsh-windows-mcp');
  assert.equal(rows[0].relevance, 900);
  assert.equal(rows[1].plugin.name, 'dsh-mcp-connector');
  assert.equal(rows[1].relevance, 900);
  assert.ok(rows[1].plugin.stars > rows[0].plugin.stars);
});

for (const rank of [1, 2, 3, 4]) {
  test(`default broad mcp alert ${rank <= 3 ? 'accepts' : 'rejects'} rank ${rank}`, () => {
    const competitors = Array.from({ length: rank - 1 }, (_, index) => ({
      ...windows,
      name: `dsh-mcp-competitor-${index}`,
      npm: `dsh-mcp-competitor-${index}`,
      url: `https://github.com/other-owner/dsh-mcp-competitor-${index}`,
      downloads: connector.downloads + 1_000 * (index + 1),
    }));
    const report = checkMarketSearchRank({ catalog: catalog([connector, ...competitors]) });
    const broad = report.queries.find((query) => query.id === 'mcp');
    assert.equal(broad.rank, rank);
    assert.equal(broad.required, true);
    assert.equal(broad.passed, rank <= 3);
    assert.equal(report.ok, rank <= 3);
  });
}

test('default broad mcp alert still rejects a missing connector', () => {
  const report = checkMarketSearchRank({ catalog: catalog([windows]) });
  const broad = report.queries.find((query) => query.id === 'mcp');
  assert.equal(broad.rank, null);
  assert.equal(broad.required, true);
  assert.equal(broad.passed, false);
  assert.equal(report.ok, false);
});

test('default connector intent alerts still reject second place while broad mcp passes', () => {
  const competitor = {
    ...connector,
    name: 'another-mcp-connector',
    npm: 'another-mcp-connector',
    url: 'https://github.com/other-owner/another-mcp-connector',
    downloads: connector.downloads + 1_000,
  };
  const report = checkMarketSearchRank({ catalog: catalog([connector, competitor]) });
  const broad = report.queries.find((query) => query.id === 'mcp');
  assert.equal(broad.rank, 2);
  assert.equal(broad.passed, true);
  for (const query of ['mcp connector', 'MCP连接器', 'MCP 管理', '连接器']) {
    const result = report.queries.find((result) => result.query === query);
    assert.equal(result.required, true, query);
    assert.equal(result.rank, 2, query);
    assert.equal(result.passed, false, query);
  }
  assert.equal(report.ok, false);
});

test('default report shows the broad Top 3 target and connector intent Top 1 targets', () => {
  const report = checkMarketSearchRank({ catalog: catalog() });
  const markdown = reportMarkdown(report);
  assert.match(markdown, /\| `mcp` \| ✅ required \| 2 \| ≤ 3 \|/);
  for (const query of ['mcp connector', 'MCP连接器', 'MCP 管理', '连接器']) {
    assert.ok(markdown.includes(`| \`${query}\` | ✅ required | 1 | ≤ 1 |`), query);
  }
});

test('connector intent queries outrank a Windows MCP bridge', () => {
  for (const query of ['mcp connector', 'MCP连接器', 'MCP 管理', '连接器']) {
    const result = assessQuery(catalog(), { id: query, query, maxRank: 1, required: true });
    assert.equal(result.rank, 1, query);
    assert.equal(result.passed, true, query);
  }
});

test('same bare name from another npm owner is not treated as the connector', () => {
  const impostor = {
    ...connector,
    npm: '@other-owner/dsh-mcp-connector',
    url: 'https://github.com/other-owner/dsh-mcp-connector',
    downloads: 50_000,
  };
  const result = assessQuery(catalog([impostor, connector]), {
    id: 'mcp', query: 'mcp', maxRank: 1, required: true,
  });
  assert.equal(result.rank, 2);
  assert.equal(result.connector.npm, 'dsh-mcp-connector');
});

test('a bare display name without npm or repository identity is not the connector', () => {
  const ambiguous = { ...connector, npm: undefined, url: undefined, downloads: 50_000 };
  const result = assessQuery(catalog([ambiguous]), {
    id: 'mcp', query: 'mcp', maxRank: 1, required: true,
  });
  assert.equal(result.rank, null);
});

test('optimized catalog copy covers adjacent marketplace discovery intents', () => {
  const optimizedCatalog = catalog([searchOptimizedConnector, windows]);
  const expectations = [
    { query: 'model context protocol', maxRank: 1 },
    { query: 'mcp marketplace', maxRank: 3 },
    { query: 'MCP 市场', maxRank: 1 },
    { query: '数据市场', maxRank: 1 },
  ];
  for (const expectation of expectations) {
    const result = assessQuery(optimizedCatalog, {
      id: expectation.query,
      query: expectation.query,
      maxRank: expectation.maxRank,
      required: false,
    });
    assert.equal(result.passed, true, expectation.query);
  }
});

test('required query drift fails while optional discovery gaps stay observational', () => {
  const queries = [
    { id: 'mcp', query: 'mcp', maxRank: 1, required: true },
    { id: 'marketplace', query: 'mcp marketplace', maxRank: 1, required: false },
  ];
  const report = checkMarketSearchRank({ catalog: catalog(), marketVersion: '1.73.11', queries, lang: 'zh' });
  assert.equal(report.ok, false);
  assert.equal(report.queries[0].rank, 2);
  assert.equal(report.queries[1].rank, null);
  assert.equal(report.queries[1].passed, false);
});

test('all required core queries pass after the connector wins the download tie-break', () => {
  const leadingConnector = { ...connector, downloads: 40_000 };
  const required = DEFAULT_QUERIES.filter((query) => query.required);
  const report = checkMarketSearchRank({ catalog: catalog([leadingConnector, windows]), queries: required, lang: 'zh' });
  assert.equal(report.ok, true);
  assert.ok(report.queries.every((query) => query.rank === 1 && query.passed));
});

test('renders fixed conditions and the no-conversion boundary in summaries', () => {
  const report = checkMarketSearchRank({
    catalog: catalog(),
    marketVersion: '1.73.11',
    queries: [{ id: 'mcp', query: 'mcp', maxRank: 1, required: true }],
    lang: 'zh',
  });
  const markdown = reportMarkdown(report);
  assert.match(markdown, /`zh` · `all` · `downloads-desc`/);
  assert.match(markdown, /\| `mcp` \| ❌ required \| 2 \| ≤ 1 \| dsh-windows-mcp/);
  assert.match(markdown, /not installation conversion/);
});

test('workflow schedules the monitor and maintains one issue', () => {
  const workflow = readFileSync(new URL('../.github/workflows/market-search-rank.yml', import.meta.url), 'utf8');
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /await reconcileMarketRankIssue\(\{/);
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /MARKET_RANK_REPORT_PATH: market-search-rank-report\.json/);
  assert.match(workflow, /steps\.rank\.outcome == 'failure'/);
});

test('reconciliation excludes pull requests even when their body contains the marker', async () => {
  const marker = '<!-- market-search-rank-monitor -->';
  const calls = await runReconciliation({
    report: rankReport(false),
    issues: [{
      number: 215,
      title: 'DSH Market MCP search rank is below target',
      body: marker,
      user: { login: 'github-actions[bot]' },
      pull_request: { url: 'https://api.github.com/pulls/215' },
    }],
  });
  assert.equal(calls.paginate.length, 1);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.create[0].title, 'DSH Market MCP search rank is below target');
  assert.ok(calls.create[0].body.startsWith(marker));
  assert.match(calls.create[0].body, /mcp.*required.*≤ 3/);
  assert.equal(calls.update.length, 0);
});

test('reconciliation keeps tracking the bot alert after a user renames it', async () => {
  const calls = await runReconciliation({
    report: rankReport(false),
    issues: [{
      number: 212,
      title: 'Investigate current MCP ranking drift',
      body: '<!-- market-search-rank-monitor -->',
      user: { login: 'github-actions[bot]' },
    }],
  });
  assert.equal(calls.create.length, 0);
  assert.equal(calls.update.length, 1);
  assert.equal(calls.update[0].issue_number, 212);
});

test('failure reconciliation finds the single alert after the first API page', async () => {
  const unrelated = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1,
    title: `Unrelated issue ${index + 1}`,
    body: '',
    user: { login: 'someone' },
  }));
  const existing = {
    number: 212,
    title: 'DSH Market MCP search rank is below target',
    body: '<!-- market-search-rank-monitor -->',
    user: { login: 'github-actions[bot]' },
  };
  const calls = await runReconciliation({ report: rankReport(false), issues: [...unrelated, existing] });
  assert.equal(calls.paginate[0].params.per_page, 100);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.update.length, 1);
  assert.equal(calls.update[0].issue_number, 212);
});

test('recovery reconciliation finds a later-page alert, comments, and closes it', async () => {
  const unrelated = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1,
    title: `Unrelated issue ${index + 1}`,
    body: '',
    user: { login: 'someone' },
  }));
  const existing = {
    number: 212,
    title: 'DSH Market MCP search rank is below target',
    body: '<!-- market-search-rank-monitor -->',
    user: { login: 'github-actions[bot]' },
  };
  const calls = await runReconciliation({ report: rankReport(true), issues: [...unrelated, existing] });
  assert.equal(calls.create.length, 0);
  assert.equal(calls.createComment.length, 1);
  assert.equal(calls.createComment[0].issue_number, 212);
  assert.equal(calls.update.length, 1);
  assert.equal(calls.update[0].state, 'closed');
  assert.match(calls.createComment[0].body, /^Every required core query now meets its fixed rank target/);
  assert.match(calls.update[0].body, /✅ required/);
});

const publicCatalogUrl = 'https://awesome-dsh-plugin.com/plugins.json';
const privateUrl = 'https://fixture.invalid/private?signature=FAKE';
const unsafeText = 'fake internal note [link](https://fixture.invalid/private) <!-- comment --> \r\n @example';

test('publishes only projected fields to stdout, the step summary, and the report file', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'market-rank-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stdout = t.mock.method(console, 'log', () => {});
  const env = {
    MARKET_RANK_REGISTRY_URL: privateUrl,
    MARKET_RANK_PACKAGE_URL: 'https://fixture.invalid/npm/latest',
    MARKET_RANK_REPORT_PATH: join(directory, 'report.json'),
    GITHUB_STEP_SUMMARY: join(directory, 'summary.md'),
  };
  const unsafeTop = {
    ...windows,
    name: `MCP ${unsafeText}`,
    npm: privateUrl,
    downloads: 55_000,
  };
  const unsafeCounts = { ...connector, downloads: -1, stars: 1.5 };
  const fixture = { ...catalog([unsafeCounts, unsafeTop]), updated: '2026-02-31' };
  const expected = checkMarketSearchRank({ catalog: fixture });
  const requests = [];
  const status = await runMarketSearchRankCheck({
    env,
    args: ['--strict'],
    fetchImpl: async (url) => {
      requests.push(url);
      return { ok: true, json: async () => url === privateUrl ? fixture : { version: unsafeText } };
    },
  });
  assert.deepEqual(requests, [privateUrl, env.MARKET_RANK_PACKAGE_URL]);
  assert.equal(status, expected.ok ? 0 : 1);

  const artifact = readFileSync(env.MARKET_RANK_REPORT_PATH, 'utf8');
  const markdown = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.deepEqual(stdout.mock.calls.map(call => call.arguments[0]), [artifact.trimEnd()]);
  const report = JSON.parse(artifact);
  assert.equal(report.registryUrl, null);
  assert.equal(report.catalogUpdated, null);
  assert.equal(report.marketVersion, null);
  assert.deepEqual(
    report.queries.map(({ id, rank, maxRank, required, passed }) => ({ id, rank, maxRank, required, passed })),
    expected.queries.map(({ id, rank, maxRank, required, passed }) => ({ id, rank, maxRank, required, passed })),
  );
  assert.equal(expected.queries[0].top[0].name, unsafeTop.name);
  assert.equal(report.queries[0].top[0].name, null);
  assert.equal(report.queries[0].top[0].npm, null);
  assert.equal(report.queries[0].connector.downloads, null);
  assert.equal(report.queries[0].connector.stars, null);
  assert.match(markdown, /Address omitted for a non-default catalog/);
  assert.doesNotMatch(artifact + markdown, /fixture\.invalid|fake internal note|FAKE|@example/);
});

test('uses the configured public catalog link and rechecks dynamic Issue fields', async () => {
  const report = checkMarketSearchRank({
    catalog: catalog([
      { ...connector, stars: -20 },
      ...Array.from({ length: 3 }, (_, index) => ({
        ...windows, name: `MCP Fixture ${index + 1}`, npm: `mcp-fixture-${index + 1}`,
      })),
    ]),
    marketVersion: '1.73.11-rc.1+build',
  });
  assert.equal(report.ok, false);
  const normal = await runReconciliation({ report });
  const body = normal.create[0].body;
  assert.ok(body.includes(publicCatalogUrl));
  assert.match(body, /MCP Fixture 1/);
  assert.match(body, /1\.73\.11-rc\.1\+build/);
  assert.match(body, /2026-11-05/);

  report.registryUrl = privateUrl;
  report.algorithm = unsafeText;
  report.algorithmContract = unsafeText;
  report.category = unsafeText;
  report.sort = unsafeText;
  report.catalogUpdated = unsafeText;
  report.marketVersion = unsafeText;
  report.queries[0].top[0].name = unsafeText;
  report.queries[0].connector.downloads = privateUrl;
  const calls = await runReconciliation({ report });
  const sanitized = calls.create[0].body;
  assert.doesNotMatch(sanitized, /https?:|fixture\.invalid|fake internal note|@example/);
  assert.match(sanitized, /Address omitted for a non-default catalog/);
  assert.match(sanitized, /Market package version: .unknown./);
  assert.match(sanitized, /DSH Market search-rank drift/);
});

test('uses fixed error categories for catalog failures without writing a public report', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'market-rank-failures-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stderr = t.mock.method(console, 'error', () => {});
  const stdout = t.mock.method(console, 'log', () => {});
  const env = {
    MARKET_RANK_REGISTRY_URL: privateUrl,
    MARKET_RANK_REPORT_PATH: join(directory, 'report.json'),
    GITHUB_STEP_SUMMARY: join(directory, 'summary.md'),
  };
  const scenarios = [
    ['HTTP 403', async () => ({ ok: false, status: 403, url: privateUrl })],
    ['Request timed out', async () => { throw new DOMException(unsafeText, 'TimeoutError'); }],
    ['Network request failed', async () => { throw new TypeError(unsafeText); }],
    ['Invalid JSON response', async () => ({ ok: true, json: async () => { throw new SyntaxError(unsafeText); } })],
    ['Invalid JSON response', async () => ({ ok: true, json: async () => ({ detail: unsafeText }) })],
    ['Market rank check failed', async () => { throw new Error(unsafeText); }],
  ];
  for (const [category, fetchCatalog] of scenarios) {
    stderr.mock.resetCalls();
    const status = await runMarketSearchRankCheck({
      env,
      args: ['--strict'],
      fetchImpl: async (url) => url === privateUrl ? fetchCatalog() : { ok: true, json: async () => ({}) },
    });
    assert.equal(status, 1);
    assert.deepEqual(stderr.mock.calls.map(call => call.arguments), [[`DSH Market search-rank check failed: ${category}`]]);
  }
  assert.equal(stdout.mock.callCount(), 0);
  for (const path of [env.MARKET_RANK_REPORT_PATH, env.GITHUB_STEP_SUMMARY]) {
    assert.throws(() => readFileSync(path), { code: 'ENOENT' });
  }
});

test('an optional npm lookup failure keeps the catalog report available', async (t) => {
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  const status = await runMarketSearchRankCheck({
    env: {},
    args: ['--strict'],
    fetchImpl: async (url) => {
      if (url === publicCatalogUrl) {
        return { ok: true, json: async () => catalog([{ ...searchOptimizedConnector, downloads: 40_000 }]) };
      }
      throw new TypeError(unsafeText);
    },
  });
  assert.equal(status, 0);
  assert.equal(stderr.mock.callCount(), 0);
  const report = JSON.parse(stdout.mock.calls[0].arguments[0]);
  assert.equal(report.marketVersion, null);
  assert.equal(report.registryUrl, publicCatalogUrl);
});

test('missing, malformed, or inconsistent reports leave the existing Issue untouched', async () => {
  const issues = [{
    number: 212, user: { login: 'github-actions[bot]' }, body: '<!-- market-search-rank-monitor -->',
  }];
  const invalid = [
    { reportText: undefined },
    { reportText: `{"checkedAt": "${privateUrl}" ` },
    { report: {} },
    ...[
      report => { report.checkedAt = privateUrl; },
      report => { report.queries.pop(); },
      report => { report.queries[1] = report.queries[0]; },
      report => { report.queries[0].maxRank = 99; },
      report => { report.queries[0].rank = 1.5; },
      report => { report.queries[0].matches = 0; },
      report => { report.queries[0].passed = false; },
      report => { report.ok = 'true'; },
      report => { report.ok = false; },
    ].map((invalidate) => {
      const report = rankReport(true);
      invalidate(report);
      return { report };
    }),
  ];
  for (const input of invalid) {
    const calls = await runReconciliation({ ...input, issues });
    assert.deepEqual(calls, {
      paginate: [], update: [], create: [], createComment: [],
      warnings: ['No valid market rank report was produced. Leaving the existing rank issue unchanged.'],
    });
  }
});

test('an observed-query miss still allows recovery and keeps a clean repo quiet', async () => {
  const report = rankReport(true);
  const observation = report.queries.find(query => !query.required);
  Object.assign(observation, { rank: null, matches: 0, passed: false, connector: null, top: [] });
  const existing = { number: 212, user: { login: 'github-actions[bot]' }, body: '<!-- market-search-rank-monitor -->' };
  const recovery = await runReconciliation({ report, issues: [existing] });
  assert.equal(recovery.createComment.length, 1);
  assert.equal(recovery.update[0].state, 'closed');
  const quiet = await runReconciliation({ report });
  assert.equal(quiet.paginate.length, 1);
  assert.equal(quiet.create.length + quiet.update.length + quiet.createComment.length, 0);
});
