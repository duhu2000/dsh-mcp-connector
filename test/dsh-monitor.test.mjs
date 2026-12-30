import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import semver from 'semver';
import { upcomingRCs } from '../fixtures/dsh-releases.mjs';
import { inspectHosts, rejects, runHostCheck, testedHosts, npmJson } from '../scripts/check-dsh-hosts.mjs';
import {
  checkRegion, connectorEntry, inspectMarket, marketObservation, marketVersion, searchSummary,
} from '../scripts/check-market-visibility.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const candidate = JSON.parse(read('package.json'));
const client = '@deepseek-ai/dsh-mcp-client';
// Keep historical compatibility examples independent of changes to npm tags.
const latest = '0.3.0-rc.5';
const next = '0.4.0-rc.1';
const [backfill] = upcomingRCs('0.3.0', 1);
const [futureRC] = upcomingRCs('0.4.0', 1);
const untested = semver.inc(semver.rsort([...testedHosts])[0], 'patch');
const alpha = '0.4.0-alpha.3';
const reviewedChannels = { latest, next, alpha };
const previous = { ...candidate, version: '0.2.128', peerDependencies: { [client]: '0.3.0-rc.1' } };
function registry(tags = {}, extra = []) {
  const channels = { latest, next, alpha, ...tags };
  return { name: '@deepseek-ai/dsh', 'dist-tags': channels,
    versions: Object.fromEntries([...testedHosts, ...Object.values(channels), ...extra,
      '0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'].map(v =>
      [v, { version: v, name: '@deepseek-ai/dsh', dist: { integrity: 'sha512-' + Buffer.alloc(64).toString('base64') } }])) };
}

test('real Host CI, scheduled checks and the manifest agree on the supported matrix', () => {
  for (const version of ['0.4.0-alpha.1', '0.4.0-alpha.2', alpha, next]) assert.ok(testedHosts.includes(version), version);
  const ci = read('.github/workflows/ci.yml').split('  host-03:')[1].split('  smart-host:')[0];
  const check = read('.github/workflows/dsh-monitor.yml');
  for (const section of [ci, check]) {
    assert.match(section, /uses: .\/.github\/workflows\/dsh-regression.yml/);
    assert.doesNotMatch(section, /host: \[0\.3/);
  }
  assert.ok(check.includes('dshmarket@' + marketVersion));
  assert.match(check, /ref: [0-9a-f]{40}/);
  assert.match(check, /fromJSON\(needs.plan.outputs.versions\)/);
  const runner = read('scripts/dsh-regression-runner.mjs');
  for (const part of ['plugin-compatibility-host', 'live-workspace-host', 'DSH_WORKSPACE_HOST_INTEGRATION_ANCHOR']) {
    assert.ok(runner.includes(part), part);
  }
  const legacy = read('.github/workflows/ci.yml').split('  smart-host:')[1].split('  fresh-install:')[0];
  assert.ok(legacy.includes('DSH_WORKSPACE_HOST_INTEGRATION_ANCHOR: ${{ github.workspace }}/.smart-host-runtime/package.json'));
  assert.ok(legacy.includes('DSH_SESSION_HOST_VERSION: 0.2.2-rc.1'));
  assert.ok(legacy.includes('node scripts/dsh-legacy-result.mjs workspace'));
  assert.ok(read('scripts/dsh-legacy-result.mjs').includes("files: ['live-workspace-host']"));
  for (const v of ['0.1.1-rc.2', '0.2.0-rc.1', '0.2.2-rc.1', '0.2.3-alpha.3', ...testedHosts, '0.3.0', '0.3.1-alpha.1', '0.3.5']) {
    assert.deepEqual(rejects(candidate, v), [], v);
  }
  for (const v of ['0.3.0-alpha.0', '0.3.0-alpha.2', '0.3.0-beta.1',
    '0.4.0-0', '0.4.0-alpha.0', '0.5.0-0', '0.5.0-alpha.1', '0.5.0-rc.1', '0.5.0', '0.5.1', '1.0.0']) {
    assert.deepEqual(rejects(candidate, v), [client], v);
  }
});

test('new 0.4 peers enter the matrix automatically, independent of previously observed versions', () => {
  assert.equal(Object.hasOwn(candidate.engines ?? {}, 'dsh'), false);
  for (const version of ['0.4.0-alpha.4', '0.4.0-beta.1', futureRC, '0.4.0', '0.4.1-alpha.1', '0.4.1', '0.4.99']) {
    const report = inspectHosts(registry({ next: version }), candidate, candidate);
    assert.deepEqual(report.results.find(r => r.version === version), {
      version, channels: ['next'], planned: true, local: [], live: [], review: false,
    });
    assert.equal(report.candidateOk, true, version);
  }
});

test('the tested npm alpha does not mask a published connector missing its exact version', () => {
  const published = { ...candidate, version: '0.2.132', peerDependencies: {
    ...candidate.peerDependencies, [client]: '^0.1.1-rc.2 || >=0.2.0-rc.1 <0.3.0-0 || 0.3.0-alpha.1 || >=0.3.0-rc.1 <0.4.0-0',
  } };
  const report = inspectHosts(registry(), candidate, published);
  assert.deepEqual(report.results.find(r => r.version === alpha), {
    version: alpha, channels: ['alpha'], planned: true, local: [], live: [client], review: false,
  });
  assert.equal(report.candidateOk, true);
  assert.equal(report.publishedOk, false);
});

test('a compatible candidate cannot mask incompatibility of the published connector', () => {
  const report = inspectHosts(registry(), candidate, previous);
  assert.equal(report.candidateOk, true);
  assert.equal(report.publishedOk, false);
  assert.deepEqual(report.results.find(r => r.version === alpha).live, [client]);
  assert.deepEqual(report.results.find(r => r.version === next).live, [client]);
  assert.equal(inspectHosts(registry(), candidate, candidate).publishedOk, true);
});

test('missing prerelease support in 0.2.129 fails both published and candidate checks independently', () => {
  const old = { ...candidate, version: '0.2.129', peerDependencies: {
    ...candidate.peerDependencies, [client]: '^0.1.1-rc.2 || >=0.2.0-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0',
  } };
  const data = registry();
  const report = inspectHosts(data, candidate, old);
  assert.equal(report.candidateOk, true);
  assert.equal(report.publishedOk, false);
  assert.deepEqual(report.results.filter(r => r.live.length).map(r => r.version),
    testedHosts.filter(v => v === '0.3.0-alpha.1' || v.startsWith('0.4.')));
  assert.equal(inspectHosts(data, old, null).candidateOk, false);
});

test('promoting the tested alpha alerts without blocking the candidate', () => {
  const to = reviewedChannels.latest === alpha ? '0.4.0-alpha.2' : alpha;
  const promoted = inspectHosts(registry({ ...reviewedChannels, latest: to }), candidate, candidate, reviewedChannels);
  assert.deepEqual(promoted.channelChanges, [{ channel: 'latest', from: reviewedChannels.latest, to }]);
  assert.equal(promoted.candidateOk, true);
});

test('new intermediate releases enter the plan, outside previews are flagged separately', () => {
  for (const tags of [{ alpha: futureRC }, { next: backfill }, { latest: untested }]) {
    const report = inspectHosts(registry(tags), candidate, candidate);
    assert.equal(report.candidateOk, true);
    assert.ok(report.results.every(r => r.planned));
  }
  const preview = '0.5.0-alpha.1';
  const report = inspectHosts(registry({ next: preview }, [untested]), candidate, candidate);
  assert.equal(report.results.find(r => r.version === untested).review, false);
  assert.equal(report.results.find(r => r.version === preview).review, true);
  assert.equal(report.candidateOk, true);
  assert.equal(inspectHosts(registry({ latest: preview }), candidate, candidate).candidateOk, false);
});

test('engine precedence, workspace peers and unrelated dependencies match Host rules', () => {
  assert.deepEqual(rejects({ ...previous, engines: { dsh: next } }, next), []);
  assert.deepEqual(rejects({ ...candidate, engines: { dsh: latest } }, alpha), ['engines.dsh']);
  assert.deepEqual(rejects({ peerDependencies: { [client]: 'workspace:^', react: '18' } }, next), []);
  assert.deepEqual(rejects({ peerDependencies: { [client]: '' } }, next), [client]);
});

test('an npm error or missing version does not count as a successful observation', async () => {
  const incomplete = registry();
  delete incomplete.versions[next];
  assert.throws(() => inspectHosts(incomplete, candidate, candidate), /Incomplete/);
  assert.throws(() => inspectHosts(registry(), candidate, {}), /Invalid connector/);
  await assert.rejects(npmJson('dshmarket/latest', async () => ({ ok: false, status: 503 })), /503/);
});

const entry = { name: candidate.name, npm: candidate.name, version: '0.2.126',
  url: 'https://github.com/duhu2000/dsh-mcp-connector' };
const similar = { ...entry, npm: entry.npm + 's', url: entry.url + 's' };

function fakeMarket({ row = entry, facts = { version: row.version, status: 'incompatible' } } = {}) {
  return {
    enabled: true, pageSize: 24, sort: 'downloads-desc',
    loadRegistry: async () => ({ plugins: [similar, row] }),
    routesFor: () => ({ npmRegistry: 'https://registry.npmjs.org' }),
    index: { async lookup(names, url, options) {
      assert.deepEqual(names, [entry.npm]);
      assert.equal(options.versions.get(entry.npm), row.version);
      return { [entry.npm]: facts };
    } },
    hostCompatibilityKey: p => p.npm,
    manifestFacts: p => ({ version: p.version, status: 'compatible' }),
    deriveHostCompatibility: info => ({ status: info.status }),
    visiblePlugins(plugins, options) {
      assert.equal(typeof options.query, 'string');
      return plugins.filter(p => p.npm === entry.npm);
    },
  };
}
const host = { version: next, packages: new Set([client]) };

test('same-name, similar-name, duplicate and conflicting repository entries cannot pass', () => {
  for (const plugins of [[similar], [entry, entry], [{ ...entry, url: similar.url }], [{ ...entry, npm: '' }]]) {
    assert.equal(connectorEntry({ plugins }), null);
  }
});

test('live entry hidden by the default filter remains an alert when the preview is visible', async () => {
  const result = await checkRegion('china', host, fakeMarket(), candidate, previous);
  assert.equal(result.stale, true);
  assert.equal(result.live.all, true);
  assert.equal(result.live.status, 'hidden');
  assert.equal(result.simulated.status, 'visible');
  assert.equal(result.ok, false);
});

test('a missing or wrong manifest and an unknown verdict never produce a green check', async () => {
  for (const facts of [null, { version: '0.1.0' }, { version: entry.version, status: 'unknown' }]) {
    const result = await checkRegion('global', host, fakeMarket({ facts }), candidate, entry);
    assert.equal(result.ok, false);
    assert.ok(['unknown', 'manifest-unavailable'].includes(result.live.status));
  }
});

test('a stale but visible entry is distinguished from a fully synchronized listing', async () => {
  const market = fakeMarket({ facts: { version: entry.version, status: 'compatible' } });
  for (const published of [entry, previous]) {
    const result = await checkRegion('global', host, market, candidate, published);
    assert.equal(result.live.visible, true);
    assert.equal(result.ok, published === entry);
  }
});

test('switching latest to a tested version alerts without blocking a compatible release', () => {
  const current = inspectHosts(registry(reviewedChannels), candidate, candidate);
  assert.deepEqual(current.channelChanges, []);
  assert.equal(current.candidateOk, true);
  const historical = inspectHosts(registry(), candidate, candidate);
  assert.deepEqual(historical.results.find(r => r.version === next), {
    version: next, channels: ['next'], planned: true, local: [], live: [], review: false,
  });
  const shared = inspectHosts(registry({ next: latest }), candidate, candidate);
  assert.deepEqual(shared.results.find(r => r.version === latest).channels, ['latest', 'next']);
  assert.equal(shared.candidateOk, true);
  for (const [channel, to] of [['next', latest], ['latest', '0.3.0-rc.4'], ['next', null]]) {
    const data = registry({ ...reviewedChannels, [channel]: to ?? reviewedChannels[channel] });
    if (to === null) delete data['dist-tags'][channel];
    const result = inspectHosts(data, candidate, candidate, reviewedChannels);
    const from = reviewedChannels[channel];
    assert.deepEqual(result.channelChanges, from === to ? [] : [{ channel, from, to }]);
    assert.equal(result.candidateOk, true);
    assert.equal(result.publishedOk, true);
  }
});

async function probeTags(t, tag, published = candidate, metadata = registry()) {
  const dir = mkdtempSync(join(tmpdir(), 'connector-tags-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary') };
  const request = async url => {
    if (url === 'https://registry.npmjs.org/%40deepseek-ai%2Fdsh') {
      return { ok: true, json: () => metadata };
    }
    if (url === 'https://registry.npmjs.org/dsh-mcp-connector/latest') return { ok: true, json: () => published };
    assert.equal(url, 'https://registry.npmjs.org/dsh-mcp-connector/next');
    if (typeof tag === 'number') return { ok: false, status: tag };
    if (tag instanceof Error) throw tag;
    return { ok: true, json: () => tag };
  };
  const code = await runHostCheck({ env, request });
  const output = readFileSync(env.GITHUB_OUTPUT, 'utf8');
  const [, snapshot, signal] = output.match(/^snapshot=(.+)\nsignal=([a-f0-9]{64})\n$/);
  return { code, snapshot: JSON.parse(snapshot), signal, summary: readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8') };
}

test('both npm tags on 0.2.135 still reject alpha.2, alpha.3 and rc.1 after the checkout passes', async t => {
  const published = { ...candidate, version: '0.2.135', peerDependencies: {
    ...candidate.peerDependencies,
    [client]: '^0.1.1-rc.2 || >=0.2.0-rc.1 <0.3.0-0 || 0.3.0-alpha.1 || >=0.3.0-rc.1 <0.4.0-0 || 0.4.0-alpha.1',
  } };
  const { code, snapshot } = await probeTags(t, published, published);
  assert.equal(code, 1);
  assert.deepEqual(snapshot.review, []);
  assert.deepEqual(snapshot.local, []);
  const rejected = testedHosts.filter(v => v.startsWith('0.4.') && v !== '0.4.0-alpha.1');
  assert.deepEqual(snapshot.live, rejected);
  assert.deepEqual(snapshot.connectorNext, { version: published.version, rejected });
});

test('unsupported preview is advisory on a nondefault tag for both connector channels', async t => {
  const preview = '0.5.0-alpha.1';
  const info = await probeTags(t, candidate, candidate, registry({ next: preview }));
  assert.deepEqual(info.snapshot.review, [preview]);
  assert.deepEqual(info.snapshot.connectorNext.rejected, []);
  assert.deepEqual(info.snapshot.live, []);
  assert.equal(info.code, 0);
  assert.equal((await probeTags(t, candidate, candidate, registry({ latest: preview }))).code, 1);
});

test('a stale connector next is rejected even when latest admits all DSH channels', async t => {
  const old = { ...candidate, version: '0.2.122', peerDependencies: { [client]: '^0.1.1-rc.2 || >=0.2.0-rc.1 <0.3.0-0' } };
  const bad = await probeTags(t, old);
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.snapshot.connectorNext, { version: old.version, rejected: testedHosts });
  assert.deepEqual(bad.snapshot.live, []);
  assert.match(bad.summary, /npm latest .*\| npm next 0\.2\.122/);
  assert.match(bad.summary, /latest \| In matrix \| Admitted \| Admitted \| Rejected/);
  assert.match(bad.summary, /next \| In matrix \| Admitted \| Admitted \| Rejected/);
  for (const pkg of [candidate, { ...candidate, version: '0.3.0-beta.1' }]) {
    const ok = await probeTags(t, pkg);
    assert.equal(ok.code, 0);
    assert.equal(ok.signal, bad.signal);
    assert.deepEqual(ok.snapshot.connectorNext, { version: pkg.version, rejected: [] });
  }
  const latestOnly = await probeTags(t, candidate, old);
  assert.equal(latestOnly.code, 1);
  assert.deepEqual(latestOnly.snapshot.live, testedHosts);
  assert.deepEqual(latestOnly.snapshot.connectorNext.rejected, []);
  const newHost = await probeTags(t, old, candidate, registry({}, [untested]));
  assert.deepEqual(newHost.snapshot.review, []);
  assert.deepEqual(newHost.snapshot.connectorNext.rejected, [...testedHosts, untested].sort(semver.compare));
});

test('a missing, unreadable or malformed next never falls back to latest or echoes the response', async t => {
  for (const data of [404, 503, new Error('private-detail'), null, { ...candidate, name: 'private-detail' }]) {
    const result = await probeTags(t, data);
    assert.equal(result.code, 1);
    assert.deepEqual(result.snapshot.connectorNext, { error: data === 404 ? 'not-found' : 'unavailable' });
    assert.match(result.summary, /Unknown/);
    assert.doesNotMatch(result.summary + JSON.stringify(result.snapshot), /private-detail/);
  }
});

test('candidate gate uses the same final online check as prepublish and never dispatches', async () => {
  let calls = 0;
  const verify = async () => { calls++; return 0; };
  assert.equal(await runHostCheck({ candidateOnly: true, verify, request: async () => assert.fail() }), 0);
  assert.equal(calls, 1);
  await assert.rejects(runHostCheck({ candidateOnly: true, verify: async () => { throw Error('no report'); },
    request: async () => assert.fail() }), /no report/);
  const release = read('.github/workflows/release.yml');
  assert.match(release, /run: npm run host:check -- --candidate\r?\n +- name: Publish[^\n]*\n +run: npm publish/);
  assert.match(candidate.scripts.prepublishOnly, /&& npm run host:check -- --candidate$/);
});

function rankedMarket(statuses, { size = 24, exclude = '', enabled = true } = {}) {
  const market = fakeMarket();
  const ahead = statuses.map((status, i) => ({ npm: 'test-' + i, version: '1.0.0', status }));
  market.loadRegistry = async () => ({ plugins: [...ahead, entry] });
  market.pageSize = size;
  market.enabled = enabled;
  market.visiblePlugins = (rows, { query }) => {
    if (query === exclude) return [];
    return query === 'mcp' ? rows : rows.filter(row => row.npm === entry.npm);
  };
  market.index.lookup = async (keys, registry, { versions }) => Object.fromEntries(keys.map(key => {
    const row = key === entry.npm ? entry : ahead.find(p => p.npm === key);
    assert.equal(versions.get(key), row.version);
    return [key, row.status === 'missing' ? null : { version: row.version, status: row.status ?? 'compatible' }];
  }));
  return market;
}

test('default rank accounts for cards ahead, including known undeclared manifests', async () => {
  const market = rankedMarket(['incompatible', 'unknown', 'compatible']);
  const result = await checkRegion('china', host, market, candidate, entry);
  const mcp = result.searches.find(s => s.query === 'mcp');
  assert.deepEqual(result.searches.map(s => s.query), [entry.npm, 'mcp', 'mcp connector', 'MCP连接器', 'MCP 管理', '连接器']);
  assert.equal(mcp.live.allRank, 4);
  assert.equal(mcp.live.rank, 3);
  assert.equal(result.ok, true);
  assert.match(searchSummary([result]).join('\n'), /mcp \| 4 \| visible \| 3 \| 3/);
});

test('missing card facts, low ranks, an empty Chinese search or disabled default filter cannot pass', async () => {
  for (const market of [rankedMarket(['missing']), rankedMarket(Array(3).fill('compatible')),
    rankedMarket([], { exclude: 'MCP 管理' }), rankedMarket([], { enabled: false })]) {
    const result = await checkRegion('global', host, market, candidate, entry);
    assert.equal(result.live.status, 'visible');
    assert.equal(result.ok, false);
  }
  const missing = await checkRegion('global', host, rankedMarket(['missing']), candidate, entry);
  assert.equal(missing.searches[1].live.rank, null);
  assert.match(searchSummary([missing]).join('\n'), /unconfirmed/);
});

test('failure looking up an earlier card leaves the independently verified connector result intact', async () => {
  const market = rankedMarket(['compatible']);
  const lookup = market.index.lookup;
  market.index.lookup = (keys, ...args) => {
    if (keys[0] !== entry.npm) throw new Error('not available');
    return lookup(keys, ...args);
  };
  const result = await checkRegion('global', host, market, candidate, entry);
  assert.equal(result.searches[1].live.status, 'visible');
  assert.equal(result.searches[1].live.rank, null);
  assert.equal(result.ok, false);
});

test('filtering the first page does not move the connector in from page two', async () => {
  const result = await checkRegion('global', host, rankedMarket(['incompatible'], { size: 1 }), candidate, entry);
  assert.equal(result.searches[1].live.status, 'outside-first-page');
  assert.equal(result.searches[1].live.rank, null);
  assert.equal(result.ok, false);
});

// The pinned search engine must keep checking the connector even if the
// optional upstream version lookup fails or disagrees with the pin.
function inspectSearch(market, upstream, published = entry) {
  return inspectMarket({ host, market, candidate, request: async url => {
    const payload = url.endsWith('/dshmarket/latest') ? upstream
      : url.endsWith('/dsh-mcp-connector/latest') ? published : undefined;
    if (!payload) throw new Error('Registry unavailable');
    return { ok: true, json: async () => payload };
  } });
}

const newerMarket = { name: 'dshmarket', version: semver.inc(marketVersion, 'patch') };

test('market drift and an unavailable or malformed market tag are advisory for both regions', async () => {
  for (const upstream of [newerMarket, null, { name: 'other', version: '2.0.0' },
    { name: 'dshmarket', version: 'invalid' }]) {
    const report = await inspectSearch(rankedMarket([]), upstream);
    assert.equal(report.ok, true);
    assert.equal(report.marketLatest, upstream === newerMarket ? newerMarket.version : null);
    assert.ok(report.notice.includes(marketVersion));
    assert.ok(report.notice.includes(upstream === newerMarket ? newerMarket.version : 'unavailable'));
    const observation = marketObservation(report);
    for (const region of ['global', 'china']) {
      assert.deepEqual(observation[region], { complete: true, codes: [] });
    }
  }
  const same = await inspectSearch(rankedMarket([]), { name: 'dshmarket', version: marketVersion });
  assert.equal(same.notice, null);
  assert.equal(same.ok, true);
  await assert.rejects(inspectSearch(rankedMarket([]), newerMarket, null), /Registry unavailable/);
  await assert.rejects(inspectSearch(rankedMarket([]), newerMarket, { name: 'wrong', version: '1.0.0' }), /npm/);
});

test('market drift does not suppress a live failure or turn an incomplete search green', async () => {
  for (const [market, published, codes] of [
    [fakeMarket(), candidate, ['stale', 'hidden']],
    [rankedMarket([]), candidate, ['stale']],
    [rankedMarket(['compatible', 'compatible', 'compatible']), entry, ['rank']],
    [rankedMarket([], { exclude: '连接器' }), entry, ['absent']],
    [rankedMarket([], { enabled: false }), entry, ['filter']],
    [rankedMarket(['missing']), entry, []],
  ]) {
    const report = await inspectSearch(market, newerMarket, published);
    assert.equal(report.ok, false);
    assert.deepEqual(marketObservation(report).global, { complete: codes.length > 0, codes });
  }
  const market = rankedMarket([]);
  const load = market.loadRegistry;
  market.loadRegistry = region => region === 'china' ? Promise.reject(new Error('offline')) : load(region);
  const report = await inspectSearch(market, newerMarket);
  assert.equal(report.ok, false);
  assert.deepEqual(marketObservation(report).global, { complete: true, codes: [] });
  assert.deepEqual(marketObservation(report).china, { complete: false, codes: [] });
});

test('a hidden or unavailable candidate preview cannot override a healthy live search', async () => {
  for (const status of ['hidden', 'unavailable']) {
    const market = rankedMarket([]);
    market.manifestFacts = () => {
      if (status === 'unavailable') throw new Error('Invalid preview');
      return { status: 'incompatible' };
    };
    const report = await inspectSearch(market, newerMarket);
    assert.equal(report.ok, true);
    assert.equal(report.results[0].simulated.status, status);
    assert.deepEqual(marketObservation(report).global, { complete: true, codes: [] });
  }
});

test('typed market result distinguishes a negative live search from incomplete transport or an uncertain rank', async () => {
  const sample = row => marketObservation({ host: next, results: [row], pinned: true, defaultFilter: true }).global;
  const hidden = await checkRegion('global', host, fakeMarket(), candidate, candidate);
  assert.deepEqual(sample(hidden), { complete: true, codes: ['stale', 'hidden'] });
  const uncertain = await checkRegion('global', host, rankedMarket(['missing']), candidate, entry);
  assert.equal(sample(uncertain).complete, false);
  const missing = await checkRegion('global', host, rankedMarket([], { exclude: '连接器' }), candidate, entry);
  assert.ok(sample(missing).complete && sample(missing).codes.includes('absent'));
  assert.deepEqual(sample({ region: 'global', error: 'market-check-unavailable' }), { complete: false, codes: [] });
  assert.deepEqual(sample({ region: 'global', error: 'missing-or-ambiguous-identity' }), { complete: true, codes: ['missing'] });
  const visible = await checkRegion('global', host, rankedMarket([]), candidate, entry);
  assert.deepEqual(sample(visible), { complete: true, codes: [] });
});
