import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ageWarning, alertLines, findHistory, hostSignal, observeHost, observeMarket, planMonitor,
  prepareMonitor, readCheckpoint, reconcileAlert, recordMonitor, testedHosts,
} from '../scripts/dsh-monitor.mjs';

const now = Date.parse('2026-10-02T12:00:00Z');
const ago = hours => now - hours * 3600_000;
const since = ago(48);
const repo = { owner: 'example', repo: 'connector' };
const clean = { at: now, changes: [], review: [], local: [], live: [] };
const promotion = { ...clean, changes: [{ channel: 'latest', from: '0.3.0-rc.1', to: '0.3.0-rc.2' }] };
const healthy = { complete: true, codes: [] };
const hidden = { complete: true, codes: ['stale', 'hidden'] };
const unavailable = { complete: false, codes: [] };

function host(data = clean, result = 'success', previous) {
  return observeHost({ since, now, snapshot: JSON.stringify(data), result, previous });
}
function reports(at = now) {
  return Object.fromEntries(testedHosts.map(v => [v, { host: v, at, global: healthy, china: healthy }]));
}
function market(data = reports(), previous) {
  return observeMarket({ reports: data, previous, since, now });
}
function state(h = 0.5, m = 2) {
  return { schema: 2, since, host: host({ ...clean, at: ago(h) }), market: market(reports(ago(m))) };
}
const plan = (previous, event = 'workflow_run', upstream = 'CI') =>
  planMonitor({ previous, event, upstream, now });

test('independent 1h/6h clocks, exact boundaries, native hourly checks and forced entry points', () => {
  for (const [h, m, expected] of [[0.5, 5.99, [false, false]], [1, 2, [true, false]],
    [0.9, 6, [false, true]], [1, 6, [true, true]]]) {
    const next = plan(state(h, m));
    assert.deepEqual([next.host, next.market], expected);
  }
  assert.deepEqual(plan(state(), 'schedule'), { host: true, market: false, signal: hostSignal(clean) });
  for (const next of [plan(null), plan(state(), 'push'), plan(state(), 'workflow_dispatch'),
    plan(state(), 'workflow_run', 'Release')]) assert.ok(next.host && next.market);
});

test('new host, removed channel and promotion trigger once; poll time and continued drift do not', () => {
  const next = plan(state());
  for (const value of [promotion, { ...clean, review: ['0.3.0-rc.3'] },
    { ...clean, changes: [{ ...promotion.changes[0], to: null }] }]) {
    assert.notEqual(hostSignal(value), next.signal);
    assert.equal(hostSignal({ ...value, at: now + 1000 }), hostSignal(value));
  }
  assert.equal(plan({ ...state(), host: host(promotion) }).signal, hostSignal(promotion));
  assert.equal(hostSignal(clean), next.signal);
});

test('incompatibility is observed; invalid payloads and outages preserve findings and retry only host', () => {
  const rejection = host({ ...clean, at: ago(0.5), review: ['0.3.0-rc.3'], live: ['0.3.0-rc.3'] }, 'failure');
  assert.equal(rejection.failed, false);
  assert.equal(plan({ ...state(), host: rejection }).host, false);
  for (const payload of [undefined, clean, { ...clean, at: now + 500, review: ['0.3.0'] },
    { ...clean, review: ['@example https://example.invalid'] }, { ...clean, review: 'bad' }]) {
    const broken = host(payload, 'failure', rejection);
    const lines = alertLines('host', broken, since, now).join();
    assert.match(lines, /未获得.*npm.*rc\.3/);
    assert.doesNotMatch(lines, /@example|example\.invalid/);
    assert.equal(broken.at, rejection.at);
    const next = plan({ ...state(), host: broken });
    assert.ok(next.host && !next.market);
  }
});

test('both regions of every host must be observed; hidden counts, unknown data retries only market', () => {
  const data = reports(ago(2));
  data[testedHosts[0]].china = hidden;
  const measured = market(data);
  assert.equal(measured.failed, false);
  assert.equal(plan({ ...state(), market: measured }).market, false);
  for (const invalid of [undefined, unavailable, { ...healthy, codes: ['@malicious'] }]) {
    const partial = reports();
    partial[testedHosts[0]].china = invalid;
    const incomplete = market(partial, measured);
    assert.equal(incomplete.at, measured.at);
    const lines = alertLines('market', incomplete, since, now).join();
    assert.match(lines, /数据不完整.*china.*隐藏/);
    assert.doesNotMatch(lines, /malicious/);
    const next = plan({ ...state(), market: incomplete });
    assert.ok(!next.host && next.market);
    assert.deepEqual(alertLines('market', market(reports(), incomplete), since, now), []);
  }
  assert.ok(market({ [testedHosts[0]]: data[testedHosts[0]] }).failed);
  assert.ok(market({ ...data, [testedHosts[1]]: data[testedHosts[0]] }).failed);
});

test('12h host warning, 24h escalation, cold failure clock and gap detection before recovery', () => {
  assert.equal(ageWarning('host', state(11.99).host, since, now), '');
  assert.match(ageWarning('host', state(12).host, since, now), /12 小时/);
  assert.equal(ageWarning('market', state(1, 23.99).market, since, now), '');
  for (const kind of ['host', 'market']) {
    assert.match(ageWarning(kind, state(24, 24)[kind], since, now), /重要.*24 小时/);
    assert.match(ageWarning(kind, { at: 0 }, ago(24), now), /重要/);
  }
  assert.deepEqual(alertLines('host', host(), since, now), []);
});

test('checkpoint history ignores fork, wrong workflow and expired artifacts; 3h is diagnostic only', async () => {
  const candidate = { name: 'dsh-monitor-state-v2', workflow_run: {
    head_branch: 'main', repository_id: 7, head_repository_id: 7, id: 12 } };
  const actions = {
    getWorkflow: async () => ({ data: { id: 2, created_at: new Date(ago(3)).toISOString() } }),
    listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
    listArtifactsForRepo: async () => ({ data: { artifacts: [
      { ...candidate, id: 1 }, { ...candidate, id: 4, expired: true },
      { ...candidate, id: 3, workflow_run: { ...candidate.workflow_run, head_repository_id: 6 } },
      { ...candidate, id: 2, workflow_run: { ...candidate.workflow_run, id: 13 } },
    ] } }),
    getWorkflowRun: async ({ run_id }) => ({ data: {
      id: run_id, workflow_id: run_id === 12 ? 2 : 9, head_branch: 'main', event: 'workflow_run',
    } }),
  };
  const read = () => findHistory({ github: { rest: { actions } }, repo, repositoryId: 7, now });
  assert.deepEqual(await read(), { timing: 'late', runId: 12 });
  actions.listWorkflowRuns = async () => ({ data: { workflow_runs: [{ created_at: new Date(now).toISOString() }] } });
  assert.equal((await read()).timing, 'ok');
  actions.listArtifactsForRepo = async () => { throw new Error('network'); };
  assert.equal((await read()).unavailable, true);
});

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-monitor-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('adding alpha preserves earlier RC findings and schedules a full market observation', t => {
  const path = join(folder(t), 'state.json');
  const previous = state();
  const rc = '0.3.0-rc.2/china';
  previous.market.issues[rc] = ['hidden'];
  for (const region of ['global', 'china']) delete previous.market.issues['0.3.0-alpha.1/' + region];
  writeFileSync(path, JSON.stringify(previous));
  const migrated = readCheckpoint(path, now);
  assert.deepEqual(migrated.host, previous.host);
  assert.equal(migrated.market.at, previous.market.at);
  assert.deepEqual(migrated.market.issues[rc], ['hidden']);
  assert.deepEqual([plan(migrated).host, plan(migrated).market], [false, true]);
  const partial = reports();
  delete partial['0.3.0-alpha.1'];
  assert.ok(market(partial, migrated.market).failed);
  assert.equal(market(reports(), migrated.market).failed, false);
  previous.market.issues = {};
  writeFileSync(path, JSON.stringify(previous));
  assert.throws(() => readCheckpoint(path, now), /Missing market observations/);
});

test('replay checkpoints including skipped lanes, partial failure, stale history and corrupt state', t => {
  const directory = folder(t);
  const path = join(directory, 'state.json');
  const data = state(1, 2);
  const env = { PREVIOUS: JSON.stringify(data), STARTED: String(ago(0.1)),
    HOST_RESULT: 'success', HOST_SNAPSHOT: JSON.stringify(clean), MARKET_RESULT: 'skipped' };
  const a = recordMonitor({ env, directory, now });
  assert.deepEqual(a.market, data.market);
  assert.equal(a.host.at, now);
  const retry = { ...env, PREVIOUS: JSON.stringify(a), HOST_RESULT: 'skipped', MARKET_RESULT: 'failure' };
  const b = recordMonitor({ env: retry, directory, now });
  assert.deepEqual(b.host, a.host);
  assert.equal(b.market.at, a.market.at);
  assert.ok(b.market.failed);
  const samples = reports();
  samples[testedHosts[1]].global = hidden;
  for (const [v, row] of Object.entries(samples)) {
    const dir = join(directory, 'dsh-market-' + v);
    mkdirSync(dir);
    writeFileSync(join(dir, 'observation.json'), JSON.stringify(row));
  }
  const c = recordMonitor({ env: { ...retry, PREVIOUS: JSON.stringify(b) }, directory, now });
  assert.equal(c.market.at, now);
  assert.equal(c.market.failed, false);
  writeFileSync(path, JSON.stringify(c));
  assert.deepEqual(readCheckpoint(path, now), c);
  const output = {}, warnings = [];
  const core = { info() {}, warning: x => warnings.push(x), setOutput: (k, v) => { output[k] = v; } };
  const prepare = () => prepareMonitor({ core, path, history: { timing: 'late', runId: 1 }, event: 'workflow_run', now });
  prepare();
  assert.deepEqual([output.host, output.market, warnings.length], ['false', 'false', 0]);
  writeFileSync(path, JSON.stringify(state(25, 25)));
  prepare();
  assert.equal(warnings.filter(w => w.includes('24 小时')).length, 2);
  for (const invalid of ['{', JSON.stringify({ ...a, host: { ...a.host, at: now + 1 } }), JSON.stringify({ ...a, schema: 1 })]) {
    writeFileSync(path, invalid);
    prepare();
    assert.deepEqual([output.host, output.market, output.previous], ['true', 'true', '']);
  }
});

test('bot issues are independent, quiet on identical state, close and reopen only the affected alert', async () => {
  const rows = [], writes = [];
  const issues = {
    create: async payload => {
      writes.push('create');
      rows.push({ user: { login: 'github-actions[bot]' }, number: rows.length + 17, state: 'open', ...payload });
    },
    update: async payload => {
      writes.push('update');
      Object.assign(rows.find(r => r.number === payload.issue_number), payload);
    },
    createComment: async () => writes.push('comment'),
  };
  const github = { rest: { issues }, paginate: async () => rows };
  let runId = 1;
  const check = (kind, entry) => reconcileAlert({ github, repo, kind, entry, since, now, runId: runId++ });
  assert.equal(await check('host', host()), 'quiet');
  assert.equal(await check('host', host(promotion)), 'created');
  const data = reports();
  data[testedHosts[1]].china = hidden;
  assert.equal(await check('market', market(data)), 'created');
  assert.equal(await check('market', market(data)), 'quiet');
  const [hostRow, marketRow] = rows;
  assert.match(hostRow.body, /latest.*rc\.1.*rc\.2/);
  rows.unshift({ ...hostRow, number: 3, user: { login: 'someone' } }, { ...hostRow, number: 4, pull_request: {} });
  assert.equal(await check('host', host(promotion)), 'quiet');
  assert.deepEqual(writes, ['create', 'create']);
  assert.equal(await check('host', host({ ...promotion, review: ['0.3.0-rc.3'] }, 'failure')), 'updated');
  assert.equal(await check('host', host()), 'closed');
  assert.equal(hostRow.state, 'closed');
  assert.equal(marketRow.state, 'open');
  assert.equal(await check('host', host()), 'quiet');
  assert.equal(await check('market', market()), 'closed');
  assert.equal(await check('host', host(promotion)), 'updated');
  assert.deepEqual(writes.slice(2), ['update', 'comment', 'comment', 'update', 'comment', 'update', 'update', 'comment']);
});

test('main-only checks preserve their cadence and isolate both Issue writers from dependencies and artifacts', () => {
  const workflow = readFileSync(new URL('../.github/workflows/dsh-monitor.yml', import.meta.url), 'utf8');
  const [read, notify] = workflow.split('\n  notify:');
  assert.ok(read.includes("cron: '37 * * * *'"));
  assert.ok(read.includes('workflow_dispatch:') && read.includes('workflow_run:'));
  assert.ok(read.includes('head_repository.full_name == github.repository'));
  assert.doesNotMatch(read, /issues: write|actions: write|pull_request_target/);
  const hostJob = read.split('\n  hosts:')[1].split('\n  visibility:')[0];
  assert.match(hostJob, /devDependencies\.semver/);
  assert.match(hostJob, /npm install --prefix scripts .*--ignore-scripts/);
  assert.doesNotMatch(hostJob, /market:visibility|legacy-peer-deps/);
  assert.match(read, /needs\.hosts\.outputs\.signal != needs\.plan\.outputs\.signal/);
  assert.match(read, /needs\.plan\.outputs\.market == 'true'/);
  assert.match(read, /steps\.search\.outcome != 'skipped'/);
  assert.match(read, /!cancelled\(\) && needs\.plan\.result == 'success'/);
  assert.match(read, /name: dsh-monitor-state-v2/);
  assert.equal(notify.split('issues: write').length, 3);
  for (const writer of notify.split('\n  notify-market:')) {
    assert.match(writer, /always\(\).*github.repository/);
    assert.match(writer, /github.ref == 'refs\/heads\/main'/);
    assert.doesNotMatch(writer, /npm install|download-artifact|market-source|actions: write/);
  }
});

test('24 hourly opportunities keep all host checks, with one extra search after a new version', () => {
  for (const change of [false, true]) {
    const checked = [];
    let previous;
    for (let i = 0; i < 24; i++) {
      const time = ago(24 - i);
      const next = planMonitor({ previous, event: 'schedule', now: time });
      assert.equal(next.host, true);
      const snapshot = { ...(change && i >= 9 ? promotion : clean), at: time };
      const observed = host(snapshot);
      const search = next.market || hostSignal(snapshot) !== next.signal;
      if (search) checked.push(i);
      previous = { host: observed, market: search ? market(reports(time)) : previous.market };
    }
    assert.deepEqual(checked, change ? [0, 6, 9, 15, 21] : [0, 6, 12, 18]);
  }
});

test('bad observations cannot forge recovery or output arbitrary market content', () => {
  const stale = market(reports(ago(25)));
  const lost = market({}, stale);
  assert.match(alertLines('market', lost, since, now).join(), /重要.*24 小时/);
  const future = reports(now + 1000);
  assert.ok(market(future).failed);
  const data = reports();
  data[testedHosts[0]].china = { complete: true, codes: ['constructor'] };
  assert.ok(market(data).failed);
  assert.ok(host({ ...clean, local: ['0.3.0'] }, 'success').failed);
  assert.match(alertLines('host', host(undefined, 'failure', state(12).host), since, now).join(), /12 小时/);
});
