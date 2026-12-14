import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspectHosts, rejects, testedHosts, npmJson } from '../scripts/check-dsh-hosts.mjs';
import { checkRegion, connectorEntry, marketVersion } from '../scripts/check-market-visibility.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const candidate = JSON.parse(read('package.json'));
const client = '@deepseek-ai/dsh-mcp-client';
const latest = '0.3.0-rc.1';
const next = '0.3.0-rc.2';
const alpha = '0.3.0-alpha.1';
const previous = { ...candidate, version: '0.2.128', peerDependencies: { [client]: latest } };
function registry(tags = {}, extra = []) {
  const channels = { latest, next, alpha, ...tags };
  return { name: '@deepseek-ai/dsh', 'dist-tags': channels,
    versions: Object.fromEntries([...Object.values(channels), ...extra].map(v => [v, { version: v }])) };
}

test('real Host CI, scheduled checks and the manifest agree on the supported matrix', () => {
  const ci = read('.github/workflows/ci.yml').split('  host-03:')[1].split('  smart-host:')[0];
  const check = read('.github/workflows/dsh-monitor.yml');
  for (const section of [ci, check]) {
    const matrix = section.match(/host: \[([^\]]+)\]/)[1].split(/,\s*/);
    assert.deepEqual(matrix, testedHosts);
    assert.ok(section.includes('@deepseek-ai/dsh@${{ matrix.host }}'));
    assert.ok(section.includes('DSH_SESSION_HOST_VERSION: ${{ matrix.host }}'));
  }
  assert.ok(check.includes('dshmarket@' + marketVersion));
  assert.match(check, /ref: [0-9a-f]{40}/);
  assert.ok(ci.includes('test/plugin-compatibility-host.test.mjs'));
  for (const v of ['0.1.1-rc.2', '0.2.0-rc.1', '0.2.2-rc.1', '0.2.3-alpha.3', ...testedHosts, '0.3.0', '0.3.5']) {
    assert.deepEqual(rejects(candidate, v), [], v);
  }
  for (const v of [alpha, '0.3.0-beta.1', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0']) {
    assert.deepEqual(rejects(candidate, v), [client], v);
  }
});

test('a compatible candidate cannot mask incompatibility of the published connector', () => {
  const report = inspectHosts(registry(), candidate, previous);
  assert.equal(report.candidateOk, true);
  assert.equal(report.publishedOk, false);
  assert.equal(report.results.find(r => r.version === alpha).excluded, true);
  assert.deepEqual(report.results.find(r => r.version === next).live, [client]);
  assert.equal(inspectHosts(registry(), candidate, candidate).publishedOk, true);
});

test('new alpha, next, latest and intermediate releases need review even inside the range', () => {
  for (const tags of [{ alpha: '0.3.0-alpha.2' }, { next: '0.3.0-rc.3' }, { latest: '0.3.0' }, { latest: alpha }]) {
    const report = inspectHosts(registry(tags), candidate, candidate);
    assert.equal(report.candidateOk, false);
    assert.ok(report.results.some(r => r.review));
  }
  const result = inspectHosts(registry({}, ['0.3.1']), candidate, candidate).results.at(-1);
  assert.equal(result.review, true);
  assert.deepEqual(result.local, []);
});

test('engine precedence, workspace peers and unrelated dependencies match Host rules', () => {
  assert.deepEqual(rejects({ ...previous, engines: { dsh: next } }, next), []);
  assert.deepEqual(rejects({ ...candidate, engines: { dsh: latest } }, next), ['engines.dsh']);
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
    enabled: true,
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
      assert.equal(options.query, entry.name);
      return plugins.filter(p => !options.compatibleWithHost || options.hostCompatibility[p.npm]?.status !== 'incompatible');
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
