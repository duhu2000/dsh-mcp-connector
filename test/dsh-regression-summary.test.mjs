import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import semver from 'semver';
import { cases, upcomingRCs } from '../fixtures/dsh-releases.mjs';
import { testedHosts } from '../scripts/check-dsh-hosts.mjs';
import { planHosts } from '../scripts/dsh-host-plan.mjs';
import { planRun, summarize } from '../scripts/dsh-regression.mjs';
import { bindComponents } from '../scripts/dsh-regression-runner.mjs';

const candidate = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const pkg = { ...candidate, dist: { integrity } };
const packages = { latest: pkg, next: pkg };
const run = { id: '100', number: 1, attempt: '1', sha: 'a'.repeat(40), mode: 'monitor' };
const [nextRC, followingRC, finalRC] = upcomingRCs('0.4.0', 3);
const [backfill] = upcomingRCs('0.3.0', 1);
const platformPairs = testedHosts.length * 2;

function scan(extra = []) {
  const name = '@deepseek-ai/dsh';
  const versions = [...testedHosts, ...extra, '0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'];
  return bindComponents(planHosts({ name, 'dist-tags': { latest: testedHosts.at(-1) },
    versions: Object.fromEntries(versions.map(version => [version, { version, name, dist: { integrity } }])) }, candidate),
  (name, version) => ({ name, version, dist: { integrity } }));
}
const plan = (options = {}) => planRun({ scan: scan(), candidate, run, packages, suite: 'a', ...options });
function reports(p) {
  return p.rows.map(row => ({ row: structuredClone(row), node: '24.22.3', content: 'a'.repeat(64),
    installedComponents: row.componentDigests,
    components: ['app-boot', 'tools', 'scope', 'mcp-client', 'tool-registry-native', ...(row.groups.includes('workspace')
      ? ['workspace', 'agent-loop', 'storage-domain', 'storage-json', 'llm', 'agent', 'session-projection',
        'system-prompt', 'fs-local', 'working-directory', 'session-persistence-jsonl', 'session-store',
        'session-data-persisted', ...(row.version.startsWith('0.4.') ? ['sandbox-policy', 'session-environment'] : [])] : []),
    ...(row.groups.includes('web') ? ['client-connection', 'host-authentication-token'] : [])],
    results: row.groups.map(group => ({ group, names: cases[group], ok: true })) }));
}

for (const [extra, added] of [[[], nextRC], [[nextRC], followingRC]]) {
  test(`coalesce identical packages and run only ${added} on the next poll`, () => {
    const current = scan(extra);
    const pairs = (testedHosts.length + extra.length) * 2;
    const first = plan({ scan: current });
    assert.equal(first.rows.length, pairs * 2);
    const previous = summarize(first, reports(first), packages);
    assert.equal(previous.ok, true);
    assert.equal(plan({ previous, scan: current }).rows.length, 0);
    const updated = scan([...extra, added]);
    const next = plan({ previous, scan: updated });
    assert.equal(next.rows.length, 4);
    assert.ok(next.rows.every(row => row.version === added));
    const complete = summarize(next, reports(next), packages);
    assert.equal(complete.ok, true);
    assert.equal(plan({ previous: complete, scan: updated }).rows.length, 0);
    assert.equal(plan({ previous, scan: current, suite: 'b' }).rows.length, pairs * 2);
    assert.equal(plan({ previous, scan: current, run: { ...run, mode: 'main' } }).rows.length, pairs);
  });
}

test('mixed cancellation and assertion retain the monitor fault without advancing observation time', async () => {
  const { readResults } = await import('../scripts/dsh-regression-runner.mjs');
  const { regressionEntry } = await import('../scripts/dsh-monitor.mjs');
  const p = plan();
  const rows = reports(p);
  rows[0].results[0] = readResults({ status: 1, stdout:
    "not ok 1 - assertion\n  failureType: 'testCodeFailure'\n# fail 1\n# cancelled 1" }, 'base', testedHosts[0]);
  const result = summarize(p, rows, packages, 'failure');
  assert.equal(result.outcomes[0].status, 'failed');
  assert.equal(result.outcomes[0].incomplete, true);
  const entry = regressionEntry(p, result, { at: 10 }, 20);
  assert.equal(entry.at, 10);
  assert.deepEqual(entry.pending.faults[0].groups, ['base']);
});

test('full run checks one attempt, every platform, exact target, all groups and actual test cases', () => {
  const p = plan({ run: { ...run, mode: 'main' } });
  assert.equal(summarize(p, reports(p)).ok, true);
  for (const mutate of [
    list => list.pop(), list => list.push(list[0]), list => { list[0].row.run.attempt = '2'; },
    list => { list[0].row.os = 'windows-latest'; }, list => { list[0].row.target.kind = 'npm'; },
    list => { list[0].row.integrity = 'wrong'; }, list => { list[0].content = ''; },
    list => { list[0].components = []; }, list => { list[0].results[0].ok = false; },
    list => list.at(-1).results.pop(), list => { list.at(-1).results[1].names = []; },
    list => { list[0].row.run.id = '99'; },
  ]) {
    const list = reports(p);
    mutate(list);
    assert.equal(summarize(p, list).ok, false, String(mutate));
  }
  assert.equal(summarize({ ...p, rows: [] }, []).ok, false);
  assert.equal(summarize(p, reports(p), {}, 'cancelled').ok, false);
});

test('four untagged and tagged additions produce 28 distinct full checks and eight incremental checks per object', () => {
  const extra = [backfill, nextRC, followingRC, finalRC];
  const updated = scan(extra);
  const full = plan({ scan: updated, run: { ...run, mode: 'main' } });
  assert.equal(full.rows.length, platformPairs + 8);
  assert.equal(summarize(full, reports(full)).ok, true);
  const first = plan();
  const added = plan({ scan: updated, previous: summarize(first, reports(first), packages) });
  assert.equal(added.rows.length, 16);
  assert.equal(new Set(added.rows.map(r => [r.target.kind, r.version, r.os].join('/'))).size, 16);
  assert.ok(added.rows.every(r => extra.includes(r.version)));
  const complete = summarize(added, reports(added), packages);
  assert.equal(complete.ok, true);
  assert.equal(plan({ scan: updated, previous: complete }).rows.length, 0);
});

for (const version of [candidate.version, semver.inc(candidate.version, 'patch')]) {
  test(`incomplete retries retain faults when latest moves on from ${version}`, () => {
    const original = { ...pkg, version };
    const channels = { latest: original, next: original };
    const first = plan({ packages: channels });
    const list = reports(first);
    const bad = list.find(r => r.row.target.kind === 'npm' && r.row.os === 'windows-latest');
    bad.results[0].ok = false;
    const previous = summarize(first, list, channels);
    assert.equal(previous.faults.length, 2);
    const retry = plan({ previous, packages: channels });
    assert.equal(retry.rows.length, 1);
    const missing = summarize(retry, [], channels);
    assert.deepEqual(missing.faults, previous.faults);
    const latest = { ...original, version: semver.inc(version, 'patch') };
    const updated = { ...channels, latest };
    const swapped = plan({ previous: missing, packages: updated });
    const fresh = swapped.rows.filter(row => row.labels.includes('latest'));
    assert.equal(fresh.length, platformPairs);
    assert.ok(fresh.every(row => row.target.version === latest.version));
    assert.equal(swapped.rows.length, platformPairs + 1);
    const fixed = summarize(swapped, reports(swapped).filter(r => r.row.labels.includes('latest')), updated);
    assert.equal(fixed.faults.length, 1);
    assert.match(fixed.faults[0].key, /^next\//);
    const stale = summarize(retry, reports(retry), updated);
    assert.equal(stale.ok, false);
    assert.ok(stale.faults.some(f => f.key.startsWith('latest/')));
    assert.equal(plan({ previous: null, packages: channels }).rows.length, platformPairs * 2);
  });
}

test('complete assertion diagnostics survive outer timeouts without accepting truncated TAP', async () => {
  const { spawnSync } = await import('node:child_process');
  const { readResults } = await import('../scripts/dsh-regression-runner.mjs');
  const child = spawnSync(process.execPath, ['--test-reporter=tap', '-e',
    "const t=require('node:test');t('failed',()=>require('node:assert/strict').equal(1,2));" +
    "t('slow',()=>new Promise(r=>setTimeout(r,30000)))"], { encoding: 'utf8', timeout: 2500,
    env: { NODE_DISABLE_COMPILE_CACHE: '1', SystemRoot: process.env.SystemRoot } });
  assert.equal(child.error?.code, 'ETIMEDOUT');
  assert.match(child.stdout, /ERR_ASSERTION/);
  const read = stdout => readResults({ ...child, stdout }, 'base', nextRC);
  assert.equal(read(child.stdout).failed, true);
  for (const text of ['', 'not ok 1 - missing', child.stdout.split('ERR_ASSERTION')[0],
    child.stdout.replace(' - failed', ' - failed # TODO'), child.stdout.replace(' - failed', ' - failed # SKIP')]) {
    assert.equal(read(text).incomplete, true);
    assert.ok(!read(text).failed);
  }
});

function windowsIncident() {
  const p = plan({ scan: scan([nextRC]) });
  const list = reports(p);
  list.find(r => r.row.version === nextRC && r.row.target.kind === 'npm' &&
    r.row.os === 'windows-latest').results[0].ok = false;
  return summarize(p, list, packages, 'failure');
}

test('a transiently rejected label cannot replace a previous base failure', () => {
  const previous = windowsIncident();
  const latest = { ...pkg, version: semver.inc(pkg.version, 'patch'), engines: { dsh: '<' + nextRC } };
  const changed = { ...packages, latest };
  const p = plan({ previous, packages: changed, scan: scan([nextRC]) });
  const stable = summarize(p, reports(p), changed);
  assert.ok(stable.faults.some(f => f.groups.includes('admission')));
  const reverted = summarize(p, reports(p), packages);
  assert.deepEqual(reverted.faults, previous.faults.filter(f => f.key.startsWith('latest/')));
  assert.ok(plan({ previous: reverted, scan: scan([nextRC]) }).rows.every(r => r.labels.join() === 'latest'));
});

test('a failed matrix with green receipts cannot clear the last two channel incidents', () => {
  const previous = windowsIncident();
  const retry = plan({ previous, scan: scan([nextRC]) });
  assert.equal(retry.rows.length, 1);
  const failed = summarize(retry, reports(retry), packages, 'failure');
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.faults, previous.faults);
  const again = plan({ previous: failed, scan: scan([nextRC]) });
  assert.equal(again.rows.length, 1);
  assert.equal(summarize(again, reports(again), packages).ok, true);
});

test('a declaration rejection is recorded before execution without blocking the other object', () => {
  const stale = { ...pkg, engines: { dsh: '0.3.0-alpha.1' } };
  const p = plan({ packages: { latest: pkg, next: stale } });
  assert.equal(p.rejected.length, platformPairs - 2);
  assert.equal(p.rows.filter(r => r.target.kind === 'main').length, platformPairs);
  assert.equal(summarize(p, [], packages).ok, false);
});

test('a late attempt, unavailable npm channel and unreported combinations require another poll', () => {
  const p = plan();
  const previous = summarize(p, reports(p), packages);
  const partial = plan({ previous, packages: { latest: pkg } });
  const state = summarize(partial, [], { latest: pkg }, 'skipped');
  assert.equal(state.ok, false);
  assert.equal(plan({ previous: state }).rows.length, platformPairs);
  const next = plan({ run: { ...run, attempt: '2' } });
  assert.equal(summarize(next, reports(p), packages).ok, false);
  assert.equal(summarize({ ...p, rows: p.rows.slice(1) }, reports(p).slice(1), packages).ok, false);
});

test('a cancelled matrix cannot clear a previous fault even when its artifacts arrived', () => {
  const initial = plan();
  const list = reports(initial);
  list[1].results[0].ok = false;
  const previous = summarize(initial, list, packages);
  const retry = plan({ previous });
  const partial = summarize(retry, reports(retry), packages, 'cancelled');
  assert.deepEqual(partial.faults, previous.faults);
  assert.equal(plan({ previous: partial }).rows.length, 1);
});

test('a push has full CI, while monitor keeps the actual source SHA for existing successful hosts', () => {
  const initial = plan();
  const previous = summarize(initial, reports(initial), packages);
  const newRun = { ...run, id: '101', sha: 'b'.repeat(40) };
  const poll = plan({ previous, run: newRun, scan: scan([nextRC]) });
  assert.equal(poll.rows.length, 4);
  assert.equal(poll.slots['main/0.4.0-rc.1/windows-latest'].source.sha, run.sha);
  assert.equal(plan({ previous, run: { ...newRun, mode: 'main' } }).rows.length, platformPairs);
});

test('a late rerun cannot replace a newer monitor checkpoint, and partial history is rechecked', () => {
  const initial = plan({ run: { ...run, number: 12 } });
  const previous = summarize(initial, reports(initial), packages);
  assert.throws(() => plan({ previous, run: { ...run, number: 11, attempt: '2' } }), /older/i);
  const next = { ...run, number: 13 };
  delete previous.slots['latest/0.3.0-alpha.1/windows-latest'].source;
  const partial = plan({ previous, run: next });
  assert.equal(partial.rows.length, 1);
  assert.deepEqual(partial.rows[0].labels, ['latest']);
  const recovered = summarize(partial, reports(partial), packages);
  const idle = plan({ previous: recovered, run: { ...run, number: 14 } });
  assert.equal(idle.rows.length, 0);
  assert.equal(summarize(idle, [], packages, 'skipped').ok, true);
});
