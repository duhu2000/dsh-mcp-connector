import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeMarket, alertLines, hostSignal, testedHosts, recordMonitor } from '../scripts/dsh-monitor.mjs';
import * as monitor from '../scripts/dsh-monitor.mjs';
import * as market from '../scripts/check-market-visibility.mjs';
import { planHosts } from '../scripts/dsh-host-plan.mjs';
import { cases } from '../fixtures/dsh-releases.mjs';
import { bindComponents, componentsFor } from '../scripts/dsh-regression-runner.mjs';
import { execFileSync } from 'node:child_process';
import { planRun, summarize } from '../scripts/dsh-regression.mjs';
import { upcomingRCs } from '../fixtures/dsh-releases.mjs';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const [added] = upcomingRCs('0.4.0', 1);
const hosts = [...testedHosts, added];
const ok = { complete: true, codes: [] };
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const name = '@deepseek-ai/dsh';
const run = { mode: 'monitor', id: '71', attempt: '1', number: 8, sha: 'a'.repeat(40) };
const versions = [...hosts, '0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'];
const scan = bindComponents(planHosts({ name, 'dist-tags': { latest: added },
  versions: Object.fromEntries(versions.map(version => [version, { name, version, dist: { integrity } }])) }, pkg),
(name, version) => ({ name, version, dist: { integrity } }));
const published = { ...pkg, dist: { integrity } };
const plan = planRun({ scan, run, candidate: pkg, suite: 'a', packages: { latest: published, next: published } });
test('a new host is searched in both regions, missing region preserves the last fault and clock', () => {
  const reports = Object.fromEntries(hosts.map(host => [host, { host, at: 10, global: ok, china: ok }]));
  reports[added].china = { complete: true, codes: ['hidden'] };
  const first = observeMarket({ hosts, reports, now: 11, since: 1 });
  assert.deepEqual(first.issues[added + '/china'], ['hidden']);
  assert.match(alertLines('market', first, 1, 11).join(), /china.*隐藏/);
  delete reports[added].china;
  const retry = observeMarket({ hosts, reports, now: 12, since: 1, previous: first });
  assert.equal(retry.failed, true);
  assert.equal(retry.at, first.at);
  assert.deepEqual(retry.issues, first.issues);
  assert.throws(() => observeMarket({ reports, hosts: [] }));
});

test('market entry checks the actual installed host and digest against this attempt', () => {
  assert.equal(market.verifyMarketHost(plan, run, added, added, integrity), added);
  assert.throws(() => market.verifyMarketHost(plan, run, added, hosts[0], integrity));
  assert.throws(() => market.verifyMarketHost(plan, run, added, added, 'wrong'));
  assert.throws(() => market.verifyMarketHost(plan, { ...run, attempt: '2' }, added, added, integrity));
});

test('compare channels to the last observation, never trigger an extra search on the next quiet poll', () => {
  const previous = { snapshot: { channels: { latest: hosts[0], next: null, alpha: null } } };
  const state = { run, ok: true, faults: [], errors: [], outcomes: plan.rows.map(({ id }) => ({ id, status: 'passed' })) };
  const a = monitor.regressionEntry(plan, state, previous, 12);
  assert.equal(a.snapshot.changes.length, 1);
  const b = monitor.regressionEntry(plan, state, a, 13);
  assert.deepEqual(b.snapshot.changes, []);
  assert.equal(hostSignal(a.snapshot), hostSignal(b.snapshot));
  assert.equal(b.failed, false);
});
test('incomplete regression cannot silence a previous npm incident or clear an older observation', () => {
  const fault = { key: 'next/' + added + '/windows-latest', target: { version: pkg.version }, groups: ['base'] };
  const previous = { at: 10, failed: false, snapshot: { at: 10, changes: [], review: [], local: [], live: [],
    connectorNext: { version: pkg.version, rejected: [] }, faults: [fault] } };
  const incomplete = { run, ok: false, faults: [], errors: ['missing'], outcomes: [] };
  const result = monitor.regressionEntry(plan, incomplete, previous, 12);
  assert.equal(result.failed, true);
  assert.equal(result.at, 10);
  assert.match(alertLines('host', result, 1, 13).join(), /next.*windows-latest.*base/);
  assert.throws(() => monitor.regressionEntry(plan, { ...incomplete, run: { ...run, id: '70' } }, previous, 12));
});
test('PR test package runs after failures and refuses any missing required job', () => {
  const ci = read('.github/workflows/ci.yml').split('\n  pr-package:')[1];
  assert.match(ci, /always\(\)/);
  assert.match(ci, /needs:.*host-summary/);
  assert.match(ci, /toJSON\(needs\)/);
  assert.ok(ci.indexOf('toJSON(needs)') < ci.indexOf('pack:reviewed'));
  const script = /node -e '([^']+)'/.exec(ci)[1];
  const check = jobs => execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, REQUIRED: JSON.stringify(jobs) }, stdio: 'ignore',
  });
  const jobs = Object.fromEntries(/needs: \[([^\]]+)\]/.exec(ci)[1].split(', ').map(k => [k, { result: 'success' }]));
  check(jobs);
  for (const result of ['failure', 'skipped', 'cancelled']) assert.throws(() => check({ ...jobs, 'host-03': { result } }));
  delete jobs['host-summary'];
  assert.throws(() => check(jobs));
});

function receipts(plan) {
  return plan.rows.map(row => ({ row, node: '24.24.0', content: 'c'.repeat(64), components: componentsFor(row),
    installedComponents: row.componentDigests,
    results: row.groups.map(group => ({ group, names: cases[group], ok: true })) }));
}

test('single monitor round preserves a fault across a failed job even when all files look green', () => {
  const packages = { latest: published, next: published };
  const reports = receipts(plan);
  const row = reports.at(-1);
  row.results[0].ok = false;
  const before = summarize(plan, reports, packages, 'failure');
  assert.equal(before.faults.length, 2);
  const retry = planRun({ scan, run: { ...run, number: 9, id: '72' }, candidate: pkg, suite: 'a', packages, previous: before });
  assert.equal(retry.rows.length, 1);
  const broken = summarize(retry, receipts(retry), packages, 'failure');
  const entry = monitor.regressionEntry(retry, broken, null, 42);
  assert.ok(entry.failed);
  assert.equal(broken.faults.length, 2);
  assert.match(alertLines('host', entry, 1, 43).join(), /next.*base/);
  const clean = summarize(retry, receipts(retry), packages);
  assert.equal(clean.ok, true);
  assert.equal(clean.faults.length, 0);
});

test('new host only, then no work, then one npm tag changes without another host release', () => {
  const packages = { latest: published, next: published };
  const opts = { scan, run, candidate: pkg, suite: 'a', packages };
  const before = planRun({ ...opts, scan: { ...scan, hosts: scan.hosts.slice(0, -1),
    matrix: scan.matrix.filter(h => h.version !== added) } });
  const state = summarize(before, receipts(before), packages);
  const next = planRun({ ...opts, previous: state });
  assert.equal(next.rows.length, 4);
  assert.ok(next.rows.every(r => r.version === added));
  const fresh = summarize(next, receipts(next), packages);
  assert.equal(planRun({ ...opts, previous: fresh }).rows.length, 0);
  const changed = { ...packages, latest: { ...published, version: '0.2.999' } };
  const refresh = planRun({ ...opts, previous: fresh, packages: changed });
  assert.equal(refresh.rows.length, hosts.length * 2);
  assert.ok(refresh.rows.every(row => row.labels.join() === 'latest'));
  const previous = { host: { at: 100, snapshot: {} }, market: { at: 100 }, since: 1, regression: fresh };
  const outage = recordMonitor({ env: { MODE: 'monitor', MARKET_RESULT: 'skipped' }, previous });
  assert.ok(outage.host.failed);
  assert.equal(outage.host.at, 100);
  assert.equal(outage.regression, fresh);
});

test('local market probing also obtains a dynamic plan, while Actions must use this run’s plan', async () => {
  const request = async () => ({ ok: true, json: async () => ({ name, 'dist-tags': { latest: added },
    versions: Object.fromEntries(versions.map(version => [version, { version, name, dist: { integrity } }])) }) });
  const input = await market.marketPlan({}, pkg, request);
  assert.equal(market.verifyMarketHost(input.plan, input.run, added, added, integrity), added);
  await assert.rejects(market.marketPlan({ GITHUB_ACTIONS: 'true' }, pkg, request));
});

test('a retained success must identify its actual run, attempt and SHA before it can suppress work', () => {
  const packages = { latest: published, next: published };
  for (const field of ['id', 'number', 'sha', 'attempt']) {
    const previous = structuredClone(summarize(plan, receipts(plan), packages));
    const key = 'next/' + added + '/windows-latest';
    previous.slots[key].source = { ...run, [field]: undefined };
    const retry = planRun({ scan, run, candidate: pkg, suite: 'a', packages, previous });
    assert.equal(retry.rows.length, 1);
    assert.deepEqual(retry.rows[0].labels, ['next']);
  }
});

function incidents() {
  const packages = { latest: published, next: published };
  const results = receipts(plan);
  results.at(-1).results[0].ok = false;
  const regression = summarize(plan, results, packages, 'failure');
  const host = monitor.regressionEntry(plan, regression, null, 10);
  return { packages, regression, host };
}

test('a timeout cannot advance the monitor clock or replace a confirmed failure', async () => {
  const { readResults } = await import('../scripts/dsh-regression-runner.mjs');
  const { packages, regression, host } = incidents();
  const retry = planRun({ scan, run, candidate: pkg, suite: 'a', packages, previous: regression });
  const results = receipts(retry);
  results[0].results[0] = readResults({ signal: 'SIGTERM', error: { code: 'ETIMEDOUT' }, status: null }, 'base', added);
  const state = summarize(retry, results, packages, 'failure');
  const entry = monitor.regressionEntry(retry, state, host, 20);
  assert.equal(entry.at, 10);
  assert.equal(entry.failed, true);
  assert.deepEqual(state.faults, regression.faults);
});

test('a fully recovered latest disappears from the alert even while next is incomplete', () => {
  const { packages, regression, host } = incidents();
  const changed = { ...packages, latest: { ...published, version: '0.2.998' } };
  const retry = planRun({ scan, run, candidate: pkg, suite: 'a', packages: changed, previous: regression });
  const state = summarize(retry, receipts(retry).filter(r => r.row.labels.includes('latest')), changed, 'failure');
  const entry = monitor.regressionEntry(retry, state, host, 20);
  assert.equal(entry.at, 10);
  const lines = alertLines('host', entry, 1, 20).join();
  assert.match(lines, /next .*windows-latest/);
  assert.doesNotMatch(lines, /latest \d+\./);
  const outage = recordMonitor({ env: { MODE: 'monitor', MARKET_RESULT: 'skipped' },
    previous: { host: entry, market: { at: 10 }, since: 1, regression: state } });
  assert.doesNotMatch(alertLines('host', outage.host, 1, 21).join(), /latest \d+\./);
});

test('a lost checkpoint and incomplete recheck cannot overwrite the open incident', async () => {
  const { host } = incidents();
  const marker = '<!-- dsh-connector-host-alert-v1 -->\n';
  const original = marker + alertLines('host', host, 1, 10).join('\n');
  const issue = { user: { login: 'github-actions[bot]' }, number: 363, state: 'open', body: original };
  const writes = [];
  const github = { paginate: async method => method === 'comments' ? writes : [issue], rest: { issues: {
    listComments: 'comments', update: async patch => Object.assign(issue, patch),
    createComment: async payload => writes.push({ ...payload, user: issue.user }),
  } } };
  const entry = { failed: true, at: 0, snapshot: null };
  const args = { github, repo: { owner: 'example', repo: 'example' }, kind: 'host', since: 1, now: 20, runId: 5 };
  await monitor.reconcileAlert({ ...args, entry });
  assert.equal(issue.state, 'open');
  assert.ok(issue.body.includes('next ' + pkg.version));
  await monitor.reconcileAlert({ ...args, entry, runId: 6 });
  assert.equal(writes.length, 1);
  assert.match(writes[0].body, /保留原有故障/);
});

test('consecutive incomplete rows retain both group incidents until a verified recovery', () => {
  const packages = { latest: published, next: published };
  const list = receipts(plan);
  const row = list.find(r => r.row.version === added && r.row.labels.includes('main'));
  row.results[0].ok = false;
  const first = summarize(plan, list.filter(r => r !== list.at(-1)), packages, 'failure');
  const original = monitor.regressionEntry(plan, first, null, 10);
  assert.equal(original.failed, true);
  const retry = planRun({ scan, run, candidate: pkg, suite: 'a', packages, previous: first });
  const second = receipts(retry);
  const changed = second.find(r => r.row.labels.includes('main'));
  changed.results[0] = { group: 'base', ok: false, incomplete: true, names: [] };
  changed.results[1].ok = false;
  const partial = summarize(retry, second, packages, 'failure');
  const entry = monitor.regressionEntry(retry, partial, original, 20);
  assert.equal(entry.at, 0);
  for (const group of ['base', 'workspace']) {
    assert.ok(alertLines('host', entry, 1, 20).some(line => line.includes(added) && line.includes(group)));
    assert.ok(partial.faults.some(f => f.groups.includes(group)));
  }
  const good = summarize(retry, receipts(retry), packages);
  assert.deepEqual(alertLines('host', monitor.regressionEntry(retry, good, entry, 30), 1, 30), []);
});

test('after history loss a shorter green plan cannot close an unobserved host or region', async () => {
  for (const kind of ['host', 'market']) {
    const { host, packages } = incidents();
    const reports = Object.fromEntries(hosts.map(host => [host, { host, at: 10, global: ok, china: ok }]));
    reports[added].china = { complete: true, codes: ['hidden'] };
    const previous = kind === 'host' ? host : observeMarket({ hosts, reports, now: 11, since: 1 });
    const marker = '<!-- dsh-connector-' + kind + '-alert-v1 -->\n';
    const issue = { user: { login: 'github-actions[bot]' }, number: 1, state: 'open',
      body: marker + alertLines(kind, previous, 1, 11).map(line => '- ' + line).join('\n') };
    const comments = [];
    const github = { paginate: async method => method === 'comments' ? comments : [issue], rest: { issues: {
      listComments: 'comments', update: async patch => Object.assign(issue, patch),
      createComment: async patch => comments.push({ ...patch, user: issue.user }),
    } } };
    reports[added].china = ok;
    const check = async versions => {
      const fresh = planRun({ scan: { ...scan, hosts: scan.hosts.filter(h => versions.includes(h.version)),
        matrix: scan.matrix.filter(h => versions.includes(h.version)) }, run, candidate: pkg, suite: 'a', packages });
      const entry = kind === 'host' ? monitor.regressionEntry(fresh, summarize(fresh, receipts(fresh), packages), null, 20)
        : observeMarket({ hosts: versions, reports, now: 20, since: 1 });
      return monitor.reconcileAlert({ github, repo: {}, kind, entry, since: 1, now: 20, runId: 5 });
    };
    assert.equal(await check(testedHosts), 'pending');
    assert.equal(await check(testedHosts), 'quiet');
    assert.equal(issue.state, 'open');
    assert.equal(await check(hosts), 'closed');
  }
});

test('only a current admission may raise an early alert, never close or duplicate an incident', async () => {
  const latest = { ...published, version: '0.2.998', engines: { dsh: '<' + added } };
  const packages = { latest, next: published };
  const rejected = planRun({ scan, run, candidate: pkg, suite: 'a', packages });
  const issue = { number: 1, user: { login: 'github-actions[bot]' }, state: 'open',
    body: '<!-- dsh-connector-host-alert-v1 -->\n- next ' + pkg.version + ' · DSH ' + added + ' · windows-latest · base' };
  const writes = [];
  const github = { paginate: async method => method === 'comments' ? writes : [issue], rest: { issues: {
    listComments: 'comments', createComment: async patch => writes.push({ ...patch, user: issue.user }),
  } } };
  const alert = async current => monitor.notifyAdmission({ github, repo: {}, rejected: rejected.rejected, runId: 5,
    read: async label => current[label] });
  assert.equal(await alert({ latest: published, next: published }), 'quiet');
  assert.equal(await alert(packages), 'pending');
  assert.equal(await alert(packages), 'quiet');
  assert.equal(writes.length, 1);
  assert.match(writes[0].body, /latest .*admission/);
  assert.match(issue.body, /next .*base/);
  github.rest.issues.update = async patch => Object.assign(issue, patch);
  const rows = receipts(rejected);
  rows.find(r => r.row.version === added && r.row.os === 'windows-latest' &&
    r.row.labels.includes('next')).results[0].ok = false;
  const state = summarize(rejected, rows, packages, 'failure');
  const entry = monitor.regressionEntry(rejected, state, null, 20);
  await monitor.reconcileAlert({ github, repo: {}, kind: 'host', entry, since: 1, now: 20, runId: 5 });
  assert.match(issue.body, /latest .*admission/);
  assert.equal(writes.length, 1);
  assert.equal(await alert(packages), 'quiet');
  const workflow = read('.github/workflows/dsh-monitor.yml');
  assert.match(workflow, /notify-admission:\s+needs: plan/);
  assert.match(workflow, /needs: \[record, notify-admission\]/);
  assert.ok(read('scripts/run-dsh-regression.mjs').includes("output('admission'"));
  const writer = read('.github/workflows/dsh-host-alert.yml');
  assert.doesNotMatch(writer, /npm install|download-artifact|actions: write|id-token/);
  assert.equal(workflow.split('uses: ./.github/workflows/dsh-host-alert.yml').length, 3);
});

test('an overdue market alert reaches the writer even when discovery skips visibility', () => {
  const state = recordMonitor({ env: { MODE: 'monitor', MARKET_RESULT: 'skipped', MARKET_DUE: 'true', STARTED: '10' },
    previous: { since: 1, market: { at: 2, failed: false, issues: {} } }, now: 26 * 3600_000 });
  assert.equal(state.market.failed, true);
  assert.match(alertLines('market', state.market, 1, 26 * 3600_000).join(), /24 小时/);
  const writer = read('.github/workflows/dsh-monitor.yml').split('\n  notify-market:')[1];
  assert.match(writer, /needs\.plan\.outputs\.market == 'true'/);
});

test('a host name without proof of the original group and platform cannot clear a bot finding', async () => {
  const issue = { number: 1, user: { login: 'github-actions[bot]' }, state: 'open',
    body: '<!-- dsh-connector-host-alert-v1 -->\n- main ' + pkg.version + ' · DSH ' + added + ' · windows-latest · workspace' };
  const github = { paginate: async method => method === 'comments' ? [] : [issue], rest: { issues: {
    listComments: 'comments', createComment: async () => {}, update: async patch => Object.assign(issue, patch),
  } } };
  const entry = monitor.regressionEntry(plan, summarize(plan, receipts(plan), { latest: published, next: published }), null, 30);
  const check = () => monitor.reconcileAlert({ github, repo: {}, kind: 'host', entry, since: 1, now: 30, runId: 5 });
  const original = entry.coverage;
  entry.coverage = { ['main/' + added + '/windows-latest']: ['base'] };
  assert.equal(await check(), 'pending');
  entry.coverage = original;
  assert.equal(await check(), 'closed');
});


test('the rollback metadata-only entry cannot mark a real host incident recovered', async t => {
  const { host, regression } = incidents();
  const directory = mkdtempSync(join(tmpdir(), 'monitor-rollback-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '0'));
  const reports = Object.fromEntries(hosts.map(host => [host, { host, at: 10, global: ok, china: ok }]));
  const market = observeMarket({ hosts, reports, now: 11, since: 1 });
  const file = join(directory, '0', 'state.json');
  writeFileSync(file, JSON.stringify({ schema: 2, since: 1, host, regression, market }));
  const outputs = {};
  const core = { info() {}, warning() {}, setOutput: (k, v) => { outputs[k] = v; } };
  monitor.prepareMonitor({ core, directory, downloads: ['success'], event: 'schedule', now: 11,
    history: { candidates: [{ id: 1, runId: Number(run.id), createdAt: 10 }] } });
  const env = { PREVIOUS: outputs.previous, STARTED: outputs.started, HOST_RESULT: 'success', MARKET_RESULT: 'skipped',
    HOST_SNAPSHOT: JSON.stringify({ at: 15, changes: [], review: [], live: [], local: [],
      connectorNext: { version: pkg.version, rejected: [] } }) };
  const state = recordMonitor({ env, now: 20 });
  writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(monitor.readCheckpoint(file, 21).regression.faults, regression.faults);
  for (const entry of [state.host, monitor.hostEntry(env, 20)]) {
    assert.match(alertLines('host', entry, 1, 20).join(), /next .*windows-latest/);
    assert.equal(entry.at, 10);
  }
  const original = '<!-- dsh-connector-host-alert-v1 -->\n' + alertLines('host', host, 1, 10).join('\n');
  const issue = { user: { login: 'github-actions[bot]' }, number: 363, state: 'open', body: original };
  const github = { paginate: async method => method === 'comments' ? [] : [issue], rest: { issues: {
    listComments: 'comments', createComment: async () => {}, update: async patch => Object.assign(issue, patch),
  } } };
  for (const previous of [outputs.previous, '']) {
    const entry = monitor.hostEntry({ ...env, PREVIOUS: previous }, 20);
    await monitor.reconcileAlert({ github, repo: { owner: 'example', repo: 'example' }, kind: 'host',
      entry, since: 1, now: 20, runId: 5 });
    assert.equal(issue.state, 'open');
    assert.equal(issue.body, original);
  }
});

function alertHarness(kind, state = 'open') {
  const issue = { number: 1, user: { login: 'github-actions[bot]' }, state,
    body: '<!-- dsh-connector-' + kind + '-alert-v1 -->\n- channel changed' };
  const comments = [];
  const github = { paginate: async method => method === 'comments' ? comments : [issue], rest: { issues: {
    listComments: 'comments', update: async patch => Object.assign(issue, patch),
    createComment: async patch => comments.push({ ...patch, id: comments.length + 1, user: issue.user }),
  } } };
  const args = { github, repo: {}, runId: 9 };
  const latest = { ...published, version: '0.2.998', engines: { dsh: '<' + added } };
  const packages = { latest, next: published };
  const rejected = planRun({ scan, run, candidate: pkg, suite: 'a', packages }).rejected;
  return { issue, comments, rejected, github,
    refuse: () => monitor.notifyAdmission({ ...args, rejected, read: async label => packages[label] }),
    check: (entry, now = 45) => monitor.reconcileAlert({ ...args, kind, entry, since: 1, now, runId: 10 }) };
}

const both = { latest: published, next: published };
function green(p) {
  return monitor.regressionEntry(p, summarize(p, receipts(p), both), null, 20);
}

test('only a pending bot comment records the refusal when history and one host disappear', async () => {
  const h = alertHarness('host');
  assert.equal(await h.refuse(), 'pending');
  assert.ok(!h.issue.body.includes(added));
  const short = planRun({ run, candidate: pkg, suite: 'a', packages: both,
    scan: { ...scan, hosts: scan.hosts.slice(0, -1), matrix: scan.matrix.filter(h => h.version !== added) } });
  assert.equal(await h.check(green(short)), 'pending');
  assert.equal(h.issue.state, 'open');
  assert.equal(await h.check(green(short)), 'quiet');
  assert.equal(await h.check(green(plan)), 'closed');
  const other = alertHarness('host');
  other.comments.push({ ...h.comments[0], user: { login: 'someone' } });
  assert.equal(await other.check(green(short)), 'closed');
});

test('discovery outage cannot clear a newer rejection with old package coverage', async () => {
  const h = alertHarness('host', 'closed');
  const previous = { host: green(plan), regression: summarize(plan, receipts(plan), both),
    market: { at: 20, failed: false, issues: {} } };
  await h.refuse();
  assert.match(h.issue.body, /0.2.998 .*admission/);
  const state = recordMonitor({ env: { MODE: 'monitor', STARTED: '30', MARKET_RESULT: 'skipped',
    ADMISSION: JSON.stringify(h.rejected) }, previous, now: 40 });
  assert.equal(state.host.at, 20);
  assert.equal(await h.check(state.host), 'pending');
  assert.match(h.issue.body, /0.2.998 .*admission/);
  const retry = planRun({ run, candidate: pkg, suite: 'a', packages: both, scan, previous: state.regression });
  assert.equal(retry.rows.filter(row => row.version === added && row.labels.includes('latest')).length, 2);
  assert.equal(await h.check(green(retry)), 'closed');
});

test('empty missing or incomplete market rows are not recovery after checkpoint loss', async () => {
  for (const china of [undefined, { complete: false, codes: [] }]) {
    const h = alertHarness('market', 'closed');
    const reports = Object.fromEntries(hosts.map(host => [host, { host, at: 10, global: ok, china: ok }]));
    const observe = (hosts, previous) => observeMarket({ hosts, previous, reports, now: 11, since: 1 });
    reports[added].china = { complete: true, codes: ['hidden'] };
    await h.check(observe(hosts));
    const short = observe(testedHosts);
    assert.equal(await h.check(short), 'pending');
    reports[added].china = china;
    const missing = observe(hosts, short);
    assert.equal(missing.at, short.at);
    assert.equal(await h.check(missing), 'pending');
    assert.match(h.issue.body, /china .*隐藏/);
    reports[added].china = ok;
    assert.equal(await h.check(observe(hosts, missing)), 'closed');
  }
});

test('a lost checkpoint cannot clear a notified rejection on rollback without a later pass', async () => {
  const previous = summarize(plan, receipts(plan), both);
  const later = { ...run, number: run.number + 2, id: '73' };
  for (const status of ['open', 'closed']) {
    const h = alertHarness('host', status);
    await h.refuse();
    const rollback = planRun({ run: later, candidate: pkg, scan, previous, packages: both, suite: 'a' });
    assert.equal(rollback.rows.length, 0);
    assert.equal(await h.check(green(rollback)), 'pending');
    assert.equal(h.issue.state, 'open');
    const retry = Object.fromEntries(await monitor.pendingAdmissions({ github: h.github, repo: {} }));
    const verified = planRun({ run: later, candidate: pkg, scan,
      previous: { ...previous, retry }, packages: both, suite: 'a' });
    assert.deepEqual(verified.rows.map(r => [r.labels, r.version, r.os]), [
      [['latest'], added, 'ubuntu-latest'], [['latest'], added, 'windows-latest']]);
    assert.equal(await h.check(green(verified)), 'closed');
    assert.deepEqual(await monitor.pendingAdmissions({ github: h.github, repo: {} }), []);
  }
  assert.match(read('.github/workflows/dsh-monitor.yml'), /await pendingAdmissions\(/);
});

test('alternating admission and outage notices deduplicate independently until recovery', async () => {
  const h = alertHarness('host');
  const lost = { at: 0, snapshot: null, failed: true };
  for (let i = 0; i < 3; i++) {
    await h.refuse();
    await h.check(lost);
  }
  assert.equal(h.comments.length, 2);
  assert.equal(await h.check(lost, 13 * 3600_000), 'pending');
  assert.equal(await h.refuse(), 'quiet');
  assert.equal(await h.check(lost, 25 * 3600_000), 'pending');
  assert.equal(await h.check(green(plan)), 'closed');
  assert.equal(await h.refuse(), 'updated');
});

test('a partial rollback rechecks only the missing platform for the same pending refusal', async () => {
  const h = alertHarness('host');
  await h.refuse();
  const retry = Object.fromEntries(await monitor.pendingAdmissions({ github: h.github, repo: {} }));
  const after = (previous, number) => planRun({ run: { ...run, id: String(number), number },
    candidate: pkg, scan, previous: { ...previous, retry }, packages: both, suite: 'a' });
  const first = after(summarize(plan, receipts(plan), both), 10);
  const partial = summarize(first, receipts(first).slice(0, 1), both, 'failure');
  assert.equal(await h.check(monitor.regressionEntry(first, partial, null, 50)), 'pending');
  const next = after(partial, 11);
  assert.deepEqual(next.rows.map(r => r.os), ['windows-latest']);
  assert.equal(await h.check(green(next)), 'closed');
});

test('pending final notices containing a refusal do not repeat the early alert', async () => {
  const h = alertHarness('host');
  const lost = { at: 0, failed: true, pending: { ...green(plan).snapshot,
    faults: h.rejected.map(({ key, target }) => ({ key, target, groups: ['admission'] })) } };
  for (let i = 0; i < 3; i++) {
    await h.refuse();
    await h.check(lost);
  }
  assert.equal(h.comments.length, 2);
});

function round(number, previous, packages = both, attempt = 1) {
  return planRun({ run: { ...run, id: String(number), number, attempt: String(attempt) },
    candidate: pkg, scan, previous, packages, suite: 'a' });
}

async function restore(h, previous) {
  const notices = await monitor.pendingAdmissions({ github: h.github, repo: {} });
  return { ...previous, retry: Object.fromEntries(notices) };
}

for (const group of ['base', 'workspace', 'json', 'web']) {
  test('a bot-reported ' + group + ' failure survives a completely missing checkpoint', async () => {
    const h = alertHarness('host');
    const packages = { latest: published, next: { ...published, version: '0.2.135' } };
    const label = group === 'base' ? 'latest' : 'main';
    const initial = round(100, null, packages);
    const prior = summarize(initial, receipts(initial), packages);
    const second = round(101, { ...prior, recheck: true }, packages);
    const match = r => r.version === added && r.os === 'windows-latest' && r.labels.includes(label);
    const fail = p => {
      const rows = receipts(p);
      rows.find(r => match(r.row)).results.find(g => g.group === group).ok = false;
      return summarize(p, rows, packages, 'failure');
    };
    const incident = monitor.regressionEntry(second, fail(second), null, 20);
    assert.equal(await h.check(incident), 'updated');
    // Upload of 101 failed. A quiet pass from 100 must not close this incident.
    const stale = round(102, prior, packages);
    assert.equal(stale.rows.length, 0);
    const entry = monitor.regressionEntry(stale, summarize(stale, [], packages, 'skipped'), null, 30);
    assert.equal(await h.check(entry), 'pending');
    const retry = round(102, await restore(h, prior), packages);
    assert.equal(retry.rows.length, 1);
    assert.ok(match(retry.rows[0]));
    const continued = fail(retry);
    await h.check(monitor.regressionEntry(retry, continued, null, 40));
    assert.equal(h.issue.state, 'open');
    const fixed = round(103, await restore(h, continued), packages);
    assert.equal(fixed.rows.length, 1);
    assert.equal(await h.check(monitor.regressionEntry(fixed, summarize(fixed, receipts(fixed), packages), null, 45)), 'closed');
  });
}

test('a repeated refusal without a checkpoint cannot borrow a previous partial recovery', async () => {
  const h = alertHarness('host');
  const prior = summarize(plan, receipts(plan), both);
  await h.refuse();
  const first = round(102, await restore(h, prior));
  const partial = summarize(first, receipts(first).slice(0, 1), both, 'failure');
  assert.equal(await h.check(monitor.regressionEntry(first, partial, null, 30)), 'pending');
  const previous = await restore(h, partial);
  assert.deepEqual(round(103, previous).rows.map(r => r.os), ['windows-latest']);
  // 103 observes the same refusal, sends no duplicate, and loses its checkpoint.
  assert.equal(await h.refuse(), 'quiet');
  for (const retry of [round(104, await restore(h, partial)), round(103, previous, both, 2)]) {
    assert.deepEqual(retry.rows.map(r => r.os), ['ubuntu-latest', 'windows-latest']);
  }
});

test('a final refusal with an older unresolved runtime failure stays quiet across polls', async () => {
  const h = alertHarness('host');
  const changed = { latest: { ...published, version: '0.2.997' }, next: published };
  const rejected = { latest: { ...published, version: '0.2.998', engines: { dsh: '<' + added } }, next: published };
  const first = round(101, summarize(plan, receipts(plan), both), changed);
  const rows = receipts(first);
  rows.find(r => r.row.version === added && r.row.os === 'windows-latest').results[0].ok = false;
  let state = summarize(first, rows, changed, 'failure');
  let entry = monitor.regressionEntry(first, state, null, 20);
  await h.check(entry);
  assert.match(h.issue.body, /0\.2\.997 .*base/);
  const count = h.comments.length;
  for (let n = 102; n <= 105; n++) {
    const p = round(n, await restore(h, state), rejected);
    assert.equal(await h.refuse(), n === 102 ? 'pending' : 'quiet');
    state = summarize(p, receipts(p), rejected, p.rows.length ? 'success' : 'skipped');
    entry = monitor.regressionEntry(p, state, entry, n);
    if (n % 2) entry.snapshot.faults.reverse();
    assert.equal(await h.check(entry, n), 'quiet');
    assert.equal(h.comments.length, count + 1);
    assert.equal(h.issue.state, 'open');
  }
});
