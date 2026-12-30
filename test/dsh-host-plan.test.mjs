import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { upcomingRCs } from '../fixtures/dsh-releases.mjs';
import { planHosts } from '../scripts/dsh-host-plan.mjs';
import { testedHosts } from '../scripts/check-dsh-hosts.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const client = '@deepseek-ai/dsh-mcp-client';
const legacy = ['0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'];
const [backfill] = upcomingRCs('0.3.0', 1);
const full = ['base', 'workspace', 'json', 'web'];
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
function registry(extra = [], tags = {}) {
  const name = '@deepseek-ai/dsh';
  return { name, 'dist-tags': { latest: '0.4.0-rc.1', next: '0.4.0-rc.1', alpha: '0.4.0-alpha.3', ...tags },
    versions: Object.fromEntries([...legacy, ...testedHosts, ...extra].map(version =>
      [version, { name, version, dist: { integrity } }])) };
}

test('scan untagged intermediate releases and backfills below latest once per platform', () => {
  const added = [backfill, ...upcomingRCs('0.4.0', 3)];
  const plan = planHosts(registry(added, { next: added[3] }), pkg);
  assert.equal(plan.hosts.length, testedHosts.length + 4);
  assert.equal(plan.matrix.length, (testedHosts.length + 4) * 2);
  for (const v of [...testedHosts, ...added]) {
    assert.deepEqual(plan.matrix.filter(r => r.version === v).map(r => r.os), ['ubuntu-latest', 'windows-latest']);
  }
  assert.deepEqual(plan.legacy.map(h => h.version), legacy);
  assert.deepEqual(plan.errors, []);
});

test('a withdrawn support line or a future hole is a failure even with no release in the hole', () => {
  const range = pkg.peerDependencies[client];
  for (const changed of [range.split(' || ').at(-1), range.replace('<0.5.0-0', '<0.4.99'),
    range.replace('^0.1.1-rc.2', '0.1.1-rc.2'), range.replace('<0.4.0-0', '<0.3.7 || >=0.3.8 <0.4.0-0')]) {
    const plan = planHosts(registry(), { ...pkg, engines: { dsh: changed } });
    assert.ok(plan.errors?.length, changed);
    assert.equal(plan.hosts.length, testedHosts.length);
  }
});

test('out-of-policy prereleases are separate notices, unsupported default needs review', () => {
  const other = '0.5.0-alpha.1';
  const plan = planHosts(registry([other], { alpha: other }), pkg);
  assert.deepEqual(plan.review, [other]);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.hosts.length, testedHosts.length);
  assert.ok(planHosts(registry([other], { latest: other }), pkg).errors.length);
});

test('numeric prerelease thresholds and future stable and patch releases retain their groups', () => {
  const baseOnly = ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'];
  const extra = ['0.3.0-rc.10', '0.4.0', '0.4.1-alpha.1', '0.4.1'];
  const plan = planHosts(registry(extra), pkg);
  assert.ok(plan.matrix?.length);
  for (const row of plan.matrix) {
    const expected = baseOnly.includes(row.version) ? ['base'] : row.version === '0.3.0-rc.4' ? full.slice(0, 3) : full;
    assert.deepEqual(row.groups, expected, row.version);
  }
});

test('empty, incomplete and withdrawn metadata cannot silently shrink the plan', () => {
  const initial = planHosts(registry([backfill]), pkg);
  const data = registry();
  assert.throws(() => planHosts(data, pkg, initial.catalog), { message: 'Missing DSH ' + backfill });
  assert.throws(() => planHosts({ ...data, versions: {} }, pkg), /Incomplete|empty/);
  const v = testedHosts[0];
  data.versions[v].dist = {};
  assert.throws(() => planHosts(data, pkg), /integrity/);
  delete data.versions[v];
  assert.throws(() => planHosts(data, pkg), /missing/i);
});

test('changed integrity forces review and newly published historical versions have no invented suite', () => {
  const before = planHosts(registry(['0.2.2-rc.2']), pkg);
  const data = registry(['0.2.2-rc.2', '0.2.2-rc.6']);
  data.versions[testedHosts[0]].dist.integrity = 'sha512-' + Buffer.alloc(64, 2).toString('base64');
  const after = planHosts(data, pkg, before.catalog);
  assert.deepEqual(after.review, ['0.2.2-rc.6']);
  assert.deepEqual(after.changed, [testedHosts[0]]);
  assert.ok(after.errors.length);
  assert.equal(after.matrix.length, testedHosts.length * 2);
});
