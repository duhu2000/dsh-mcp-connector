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
const clean = { at: now, changes: [], review: [], local: [], live: [],
  connectorNext: { version: '0.2.131', rejected: [] } };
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

test('connector next failures keep the last complete observation and still report fresh host findings', t => {
  const previous = state();
  const mismatch = { ...clean, at: ago(0.5), connectorNext: { version: '0.2.122', rejected: ['0.3.0-rc.4'] } };
  previous.host = host(mismatch, 'failure');
  assert.equal(previous.host.failed, false);
  assert.equal(plan(previous).host, false);
  assert.equal(plan(previous).signal, hostSignal(clean));
  for (const error of ['not-found', 'unavailable']) {
    const partial = host({ ...promotion, connectorNext: { error } }, 'failure', previous.host);
    assert.equal(partial.failed, true);
    assert.equal(partial.at, previous.host.at);
    const restored = replay(t, [{ ...previous, host: partial }]);
    assert.deepEqual(restored.checks, ['true', 'false']);
    assert.equal(plan(restored.previous).signal, hostSignal(promotion));
    const lines = alertLines('host', restored.previous.host, since, now).join();
    assert.match(lines, /DSH latest/);
    assert.match(lines, error === 'not-found' ? /next.*404/ : /有效的插件 npm next/);
    assert.match(lines, /上次.*next.*0\.2\.122.*0\.3\.0-rc\.4/);
    assert.deepEqual(host(null, 'failure', partial), partial);
    assert.deepEqual(host(clean, 'success', partial), host());
  }
  const legacy = state();
  delete legacy.host.snapshot.connectorNext;
  assert.deepEqual(replay(t, [legacy]).previous, legacy);
  for (const connectorNext of [undefined, null, { error: '@example' }, { version: '@example', rejected: [] },
    { version: '0.2.131', rejected: ['@example'] }]) {
    const broken = host({ ...clean, connectorNext }, 'success', previous.host);
    assert.equal(broken.failed, true);
    assert.deepEqual(broken.snapshot, previous.host.snapshot);
    assert.doesNotMatch(alertLines('host', broken, since, now).join(), /@example/);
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

function artifact(id, runId, createdAt) {
  return { name: 'dsh-monitor-state-v2', id, created_at: new Date(createdAt).toISOString(), workflow_run: {
    head_branch: 'main', repository_id: 7, head_repository_id: 7, id: runId } };
}

function historyApi(artifacts) {
  const actions = {
    getWorkflow: async () => ({ data: { id: 2, created_at: new Date(ago(3)).toISOString() } }),
    listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
    listArtifactsForRepo: async () => artifacts,
    getWorkflowRun: async ({ run_id }) => ({ data: {
      id: run_id, workflow_id: run_id === 13 ? 9 : 2, head_branch: 'main', event: 'workflow_run',
    } }),
  };
  const github = { rest: { actions }, paginate: (method, params) => method(params) };
  return { actions, read: (time = now) => findHistory({ github, repo, repositoryId: 7, now: time }) };
}

test('checkpoint history ignores fork, wrong workflow and expired artifacts; 3h is diagnostic only', async () => {
  const fork = artifact(3, 14, ago(1));
  fork.workflow_run.head_repository_id = 6;
  const { actions, read } = historyApi([
    artifact(1, 12, ago(2)), { ...artifact(4, 15, ago(1)), expired: true }, fork, artifact(2, 13, ago(1)),
  ]);
  const candidates = [{ id: 1, runId: 12, createdAt: ago(2) }];
  assert.deepEqual(await read(), { timing: 'late', candidates, unavailable: false });
  actions.listWorkflowRuns = async () => ({ data: { workflow_runs: [{ created_at: new Date(now).toISOString() }] } });
  assert.equal((await read()).timing, 'ok');
  actions.listWorkflowRuns = async () => { throw new Error('schedule history unavailable'); };
  assert.deepEqual(await read(), { timing: 'unknown', candidates, unavailable: false });
  actions.listArtifactsForRepo = async () => { throw new Error('network'); };
  assert.equal((await read()).unavailable, true);
});

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-monitor-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function replay(t, states, options = {}) {
  const directory = folder(t);
  const { history = { timing: 'ok', candidates: states.map((_, i) => ({
    id: 100 + i, runId: i + 1, createdAt: ago(i / 10),
  })) }, downloads = states.map(() => 'success'), time = now } = options;
  states.forEach((data, i) => {
    const dir = join(directory, String(i));
    mkdirSync(dir);
    writeFileSync(join(dir, 'state.json'), typeof data === 'string' ? data : JSON.stringify(data));
  });
  const output = {}, warnings = [], log = [];
  const core = { info: m => log.push(m), warning: m => warnings.push(m), setOutput: (k, v) => { output[k] = v; } };
  prepareMonitor({ core, history, downloads, directory, event: 'workflow_run', now: time });
  return { previous: JSON.parse(output.previous || 'null'), checks: [output.host, output.market], warnings, log };
}

test('checkpoint from a different run preserves historical incidents but never grants a pass', t => {
  const data = state();
  data.host.snapshot.live = [testedHosts[0]];
  data.regression = { run: { mode: 'monitor', id: '29', number: 8, attempt: '1', sha: 'a'.repeat(40) },
    catalog: {}, slots: {} };
  const restored = replay(t, [data]);
  assert.equal(restored.previous.regression.recheck, true);
  assert.equal(restored.checks[0], 'true');
  assert.deepEqual(restored.previous.host.snapshot.live, data.host.snapshot.live);
});

test('December 15 replay: lower artifact ID is newer, skipped market keeps all stale findings', async t => {
  const at = time => Date.parse('2026-12-15T' + time + '+08:00');
  const first = artifact(16872597949, 49528557427, at('19:24:40'));
  const second = artifact(16871884073, 49530523911, at('19:35:58'));
  const a = { ...state(), host: hostAt('19:23:03'), market: marketAt('19:24:06') };
  const b = { ...state(), host: hostAt('19:34:24'), market: marketAt('19:35:29') };
  function hostAt(time) { return { at: at(time), failed: false, snapshot: { ...clean, at: at(time) } }; }
  function marketAt(time) { return { ...state().market, at: at(time) }; }
  a.host.snapshot.live = ['0.3.0-alpha.1'];
  for (const key of Object.keys(b.market.issues)) {
    if (key.includes('alpha')) a.market.issues[key] = ['hidden'];
    b.market.issues[key] = [...a.market.issues[key], 'stale'];
  }
  for (const order of [[first, second], [second, first]]) {
    const time = at('20:39:42');
    const history = await historyApi(order).read(time);
    assert.deepEqual(history.candidates.map(c => c.id), [second.id, first.id]);
    const result = replay(t, [b, a], { history, time });
    assert.deepEqual(result.checks, ['true', 'false']);
    assert.deepEqual(result.previous, b);
    assert.match(result.log.join(), /run=49530523911 artifact=16871884073/);
    const saved = recordMonitor({ env: {
      PREVIOUS: JSON.stringify(result.previous), STARTED: String(time), HOST_RESULT: 'success',
      HOST_SNAPSHOT: JSON.stringify(hostAt('20:39:53').snapshot), MARKET_RESULT: 'skipped',
    }, now: at('20:40:04') });
    assert.deepEqual(saved.market, b.market);
    for (const [clock, due] of [['01:30:00', false], ['01:35:29', true]]) {
      assert.equal(planMonitor({ previous: saved, event: 'workflow_run',
        now: Date.parse('2026-12-16T' + clock + '+08:00') }).market, due);
    }
  }
});

test('regressed market clock restores the complete observation and keeps pending findings', t => {
  const latest = state(0.1, 4), prior = state(0.3, 2);
  const key = testedHosts[0] + '/china';
  prior.market.issues[key] = ['stale'];
  const restored = replay(t, [latest, prior]);
  assert.deepEqual(restored.checks, ['false', 'true']);
  assert.deepEqual(restored.previous.host, latest.host);
  assert.deepEqual(restored.previous.market, prior.market);
  assert.match(restored.warnings.join(), /market observation regressed/);
  latest.market.failed = true;
  latest.market.issues[key] = ['hidden'];
  const pending = replay(t, [latest, prior]).previous.market;
  assert.equal(pending.failed, true);
  assert.equal(pending.at, prior.market.at);
  assert.deepEqual(pending.issues[key], ['hidden', 'stale']);
  const failedAgain = market({}, pending);
  assert.deepEqual(failedAgain, { ...pending, covered: [] });
  assert.deepEqual(market(reports(), pending), market());
});

test('host regression restores its snapshot only, including retry and channel signal', t => {
  const latest = state(0.8, 1), prior = state(0.4, 2);
  prior.host.snapshot.review = ['0.3.0-rc.3'];
  latest.host.failed = true;
  const result = replay(t, [latest, prior]);
  assert.deepEqual(result.checks, ['true', 'false']);
  assert.deepEqual(result.previous.host, { ...prior.host, failed: true });
  assert.deepEqual(result.previous.market, latest.market);
  assert.equal(plan(result.previous).signal, hostSignal(prior.host.snapshot));
  assert.deepEqual(host({ ...clean, at: ago(0.6) }, 'success', prior.host), result.previous.host);
  assert.deepEqual(market(reports(ago(2)), latest.market), { ...latest.market, failed: true, covered: [] });
});

test('identical observation time cannot clear a retry; a newer complete result can', t => {
  const failed = state();
  failed.market.failed = true;
  failed.market.issues[testedHosts[1] + '/global'] = ['hidden'];
  for (const pair of [[failed, state()], [state(), failed]]) {
    const result = replay(t, pair);
    assert.deepEqual(result.checks, ['false', 'true']);
    assert.deepEqual(result.previous.market, failed.market);
  }
  const fresh = state(0.1, 1);
  assert.deepEqual(replay(t, [fresh, failed]).previous, fresh);
  assert.deepEqual(replay(t, [fresh, failed]).checks, ['false', 'false']);
});

test('history checks distinct trusted runs in date order and handles missing or contradictory timestamps', async t => {
  const rows = [artifact(20, 20, ago(3)), artifact(22, 22, ago(2)), artifact(23, 23, ago(1)),
    artifact(24, 23, ago(0.5)), artifact(25, 25, ago(4)), { ...artifact(26, 26, now), created_at: null }];
  const history = await historyApi(rows).read();
  assert.deepEqual(history.candidates.map(c => c.id), [24, 22, 20]);
  assert.ok(history.unavailable);
  const previous = state(3, 4);
  const result = replay(t, [state(0.1, 1), previous, state(4, 5)], { history });
  assert.deepEqual(result.previous, previous);
  assert.deepEqual(result.checks, ['true', 'true']);
  assert.match(result.warnings.join(), /unreadable checkpoint run=23/);
});

test('tied creation times, failed downloads and corrupted newer files preserve findings and trigger fresh checks', async t => {
  const data = state();
  data.market.issues[testedHosts[0] + '/global'] = ['hidden'];
  const tied = await historyApi([artifact(8, 30, now), artifact(9, 31, now)]).read();
  for (const result of [
    replay(t, [data, state(1, 3)], { history: tied }),
    replay(t, [state(), data], { downloads: ['failure', 'success'] }),
    replay(t, ['{', { schema: 1 }, data]),
    replay(t, [data], { history: { ...tied, candidates: tied.candidates.slice(0, 1), unavailable: true } }),
  ]) {
    assert.deepEqual(result.previous, data);
    assert.deepEqual(result.checks, ['true', 'true']);
    assert.ok(result.warnings.length);
  }
  assert.deepEqual(replay(t, [data, '{']).checks, ['false', 'false']);
  assert.deepEqual(replay(t, []).checks, ['true', 'true']);
});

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

for (const [added, retained] of [
  ['0.3.0-rc.3', '0.3.0-rc.2/global'],
  ['0.3.0-rc.4', '0.3.0-rc.3/china'],
  ['0.3.0-rc.5', '0.3.0-rc.4/global'],
  ['0.4.0-alpha.1', '0.3.0-rc.5/china'],
  ['0.4.0-alpha.2', '0.4.0-alpha.1/global'],
  ['0.4.0-alpha.3', '0.4.0-alpha.2/china'],
  ['0.4.0-rc.1', '0.4.0-alpha.3/global'],
]) {
  test(`upgrading a checkpoint requires both ${added} regions before advancing the market clock`, t => {
    const previous = state();
    previous.market.issues[retained] = ['hidden'];
    // Recreate the checkpoint written before this release joined the matrix.
    for (const version of testedHosts.slice(testedHosts.indexOf(added))) {
      for (const region of ['global', 'china']) delete previous.market.issues[version + '/' + region];
    }
    const { previous: migrated, checks } = replay(t, [previous]);
    assert.deepEqual(checks, ['false', 'true']);
    assert.deepEqual(migrated.host, previous.host);
    assert.deepEqual(migrated.market.issues[retained], ['hidden']);
    for (const region of ['global', 'china']) {
      const partial = reports();
      delete partial[added][region];
      const incomplete = market(partial, migrated.market);
      assert.equal(incomplete.failed, true);
      assert.equal(incomplete.at, previous.market.at);
      assert.deepEqual(market(reports(), incomplete), market());
    }
  });
}

test('replay checkpoints including skipped lanes, partial failure, stale history and corrupt state', t => {
  const directory = folder(t);
  mkdirSync(join(directory, '0'));
  const path = join(directory, '0', 'state.json');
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
  const prepare = () => prepareMonitor({ core, directory, downloads: ['success'], event: 'workflow_run', now,
    history: { timing: 'late', candidates: [{ runId: 1, id: 7, createdAt: now }] } });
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

test('only a verified recovery closes a connector next alert on the existing host Issue', async () => {
  const issue = { user: { login: 'github-actions[bot]' }, number: 363, state: 'closed',
    body: '<!-- dsh-connector-host-alert-v1 -->\n- previous' };
  const github = { paginate: async () => [issue], rest: { issues: {
    update: async payload => Object.assign(issue, payload),
    createComment: async ({ issue_number }) => assert.equal(issue_number, issue.number),
  } } };
  const check = entry => reconcileAlert({ github, repo, kind: 'host', entry, since, now, runId: 1 });
  const bad = host({ ...clean, connectorNext: { version: '0.2.122', rejected: ['0.3.0-rc.4'] } }, 'failure');
  assert.equal(await check(bad), 'updated');
  assert.match(issue.body, /插件 npm next.*0\.2\.122.*0\.3\.0-rc\.4/);
  assert.equal(await check(bad), 'quiet');
  assert.equal(await check(host({ ...clean, connectorNext: { error: 'unavailable' } }, 'failure', bad)), 'updated');
  assert.equal(issue.state, 'open');
  assert.equal(await check(host()), 'closed');
  assert.equal(await check(host()), 'quiet');
});

test('legacy market notices are retired without losing failures, retry flags or observation times', t => {
  const previous = state();
  const key = testedHosts[0] + '/global';
  previous.market.failed = true;
  for (const slot of Object.keys(previous.market.issues)) previous.market.issues[slot] = ['backend'];
  previous.market.issues[key].push('preview', 'stale', 'hidden');
  const { previous: migrated, checks } = replay(t, [previous]);
  assert.deepEqual(checks, ['false', 'true']);
  assert.deepEqual(migrated.host, previous.host);
  assert.equal(migrated.market.at, previous.market.at);
  assert.deepEqual(migrated.market.issues[key], ['stale', 'hidden']);
  const partial = reports();
  partial[testedHosts[0]].global = unavailable;
  const retry = market(partial, migrated.market);
  assert.ok(retry.failed);
  assert.equal(retry.at, previous.market.at);
  const lines = alertLines('market', retry, since, now);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /隐藏/);
  assert.doesNotMatch(lines.join(), /后端版本|模拟/);
  assert.deepEqual(market(reports(), retry), market());
});

test('a previous version-only Issue closes once, stays quiet and reopens on a real rank failure', async () => {
  const row = { number: 367, state: 'open', user: { login: 'github-actions[bot]' },
    body: '<!-- dsh-connector-market-alert-v1 -->\n- 市场后端版本需要复核' };
  const writes = [];
  const github = { paginate: async () => [row], rest: { issues: {
    createComment: async ({ issue_number }) => writes.push(['comment', issue_number]),
    update: async payload => {
      writes.push([payload.state, payload.issue_number]);
      Object.assign(row, payload);
    },
  } } };
  const data = reports();
  // A previous runner can still provide an observation in the old format.
  data[testedHosts[0]].china = { complete: true, codes: ['backend'] };
  const check = () => reconcileAlert({ github, repo, kind: 'market', entry: market(data), since, now, runId: 1 });
  assert.equal(await check(), 'closed');
  assert.equal(await check(), 'quiet');
  data[testedHosts[0]].china = { complete: true, codes: ['backend', 'rank'] };
  assert.equal(await check(), 'updated');
  assert.match(row.body, /排名未达目标/);
  assert.doesNotMatch(row.body, /后端版本/);
  assert.deepEqual(writes, [['comment', 367], ['closed', 367], ['open', 367], ['comment', 367]]);
});

test('main-only checks preserve their cadence and isolate both Issue writers from dependencies and artifacts', () => {
  const workflow = readFileSync(new URL('../.github/workflows/dsh-monitor.yml', import.meta.url), 'utf8');
  const [read, notify] = workflow.split('\n  notify:');
  assert.ok(read.includes("cron: '37 * * * *'"));
  assert.ok(read.includes('workflow_dispatch:') && read.includes('workflow_run:'));
  assert.ok(read.includes('head_repository.full_name == github.repository'));
  assert.doesNotMatch(read, /issues: write|actions: write|pull_request_target/);
  const hostJob = read.split('\n  plan:')[1].split('\n  visibility:')[0];
  assert.match(hostJob, /npm install .*--ignore-scripts/);
  assert.match(hostJob, /PREVIOUS_SIGNAL: .*steps.plan.outputs.signal/);
  assert.match(hostJob, /run-dsh-regression.mjs plan/);
  assert.match(hostJob, /uses: .\/.github\/workflows\/dsh-regression.yml/);
  assert.match(read, /needs\.plan\.outputs\.market == 'true'/);
  assert.match(read, /steps\.search\.outcome != 'skipped'/);
  assert.match(read, /!cancelled\(\) && needs\.plan\.result == 'success'/);
  assert.match(read, /name: dsh-monitor-state-v2/);
  const planner = read.split('\n  regression:')[0];
  assert.equal(read.split('name: dsh-monitor-state-v2').length, 2);
  assert.equal(planner.match(/uses: actions\/download-artifact@[0-9a-f]{40}(?=\s|$)/g)?.length ?? 0, 3);
  for (const i of [0, 1, 2]) {
    assert.ok(planner.includes('artifact-ids: ${{ steps.history.outputs.artifact' + i + ' }}'));
    assert.ok(planner.includes('run-id: ${{ steps.history.outputs.run' + i + ' }}'));
    assert.ok(planner.includes('path: ${{ runner.temp }}/previous/' + i));
  }
  assert.ok(planner.includes('DOWNLOADS: ${{ steps.latest.outcome }},${{ steps.backup.outcome }},${{ steps.older.outcome }}'));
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
