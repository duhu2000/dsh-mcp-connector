import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { planMonitor, hostAlerts, reconcileHostAlert } from '../scripts/dsh-monitor.mjs';

const now = Date.parse('2026-10-02T12:00:00Z');
const stamp = minutes => new Date(now - minutes * 60000).toISOString();
const repo = { owner: 'example', repo: 'connector' };

function plan({ event = 'workflow_run', upstream = 'CI', age = 210, recent = [], jobs = [] } = {}) {
  const actions = {
    getWorkflow: async () => ({ data: { created_at: stamp(210) } }),
    listWorkflowRuns: async options => ({ data: { workflow_runs: options.event === 'schedule'
      ? age === null ? [] : [{ created_at: stamp(age) }] : recent } }),
    listJobsForWorkflowRun: async () => ({ data: { jobs } }),
  };
  return planMonitor({ now, repo, github: { rest: { actions } }, event, upstream });
}

const recent = [{ id: 1, created_at: stamp(15) }];
const jobs = [
  { name: 'hosts', conclusion: 'success' },
  ...[1, 2].map(rc => ({ name: 'Default dsh-market search (DSH 0.3.0-rc.' + rc + ')',
    steps: [{ name: 'Check global and China catalogs using the default host filter', conclusion: 'failure' }] })),
];

test('late and never-delivered schedules trigger fallback, while history failures leave probes enabled', async () => {
  for (const age of [null, 180, 1000]) assert.deepEqual(await plan({ age }), { run: true, timing: 'late' });
  assert.deepEqual(await plan({ age: 50 }), { run: true, timing: 'ok' });
  const github = { rest: { actions: { listWorkflowRuns() { throw new Error('unavailable'); } } } };
  assert.deepEqual(await planMonitor({ github, repo, event: 'workflow_run' }), { run: true, timing: 'unknown' });
});

test('fallback ignores skipped or incomplete runs, but recognizes a completed red visibility check', async () => {
  assert.equal((await plan({ recent, jobs })).run, false);
  for (const partial of [[], jobs.slice(1), jobs.slice(0, 2), [{ ...jobs[0], conclusion: 'skipped' }, ...jobs.slice(1)]]) {
    assert.equal((await plan({ recent, jobs: partial })).run, true);
  }
  assert.equal((await plan({ recent: [{ created_at: stamp(61) }], jobs })).run, true);
  for (const event of ['schedule', 'workflow_dispatch', 'push']) assert.equal((await plan({ recent, jobs, event })).run, true);
  assert.equal((await plan({ recent, jobs, upstream: 'Release' })).run, true);
});

const healthy = { changes: [], review: [], local: [], live: [] };
const promotion = { ...healthy, changes: [{ channel: 'latest', from: '0.3.0-rc.1', to: '0.3.0-rc.2' }] };
const state = (data = healthy, timing = 'ok', result = 'success') => ({ timing, result, snapshot: JSON.stringify(data) });

test('report changes inside the tested matrix, stale triggers, outages and live rejection separately', () => {
  assert.deepEqual(hostAlerts(state()), []);
  assert.match(hostAlerts(state(promotion))[0], /latest.*rc\.1.*rc\.2/);
  assert.match(hostAlerts(state(healthy, 'late'))[0], /3 小时/);
  assert.match(hostAlerts(state({ ...healthy, live: ['0.3.0-rc.2'] }, 'ok', 'failure'))[0], /npm.*rc\.2/);
  for (const data of [state(healthy, 'ok', 'failure'), { timing: 'ok', snapshot: '' },
    state({ ...healthy, review: ['@example https://example.invalid'] })]) {
    const msg = hostAlerts(data).join();
    assert.match(msg, /未获得/);
    assert.doesNotMatch(msg, /@example|example\.invalid/);
  }
});

test('one bot issue, no duplicate writes, notify on changed facts and recovery, reopen on recurrence', async () => {
  const rows = [], writes = [];
  const issues = {
    create: async payload => {
      writes.push('create');
      rows.push({ user: { login: 'github-actions[bot]' }, number: 17, state: 'open', ...payload });
    },
    update: async payload => {
      assert.equal(payload.issue_number, 17);
      writes.push('update');
      Object.assign(rows.find(r => r.number === 17), payload);
    },
    createComment: async payload => {
      assert.equal(payload.issue_number, 17);
      writes.push('comment');
    },
  };
  const github = { rest: { issues }, paginate: async () => rows };
  let runId = 1;
  const check = value => reconcileHostAlert({ github, repo, state: value, runId: runId++ });
  assert.equal(await check(state()), 'quiet');
  assert.equal(await check(state(promotion)), 'created');
  rows.unshift({ ...rows[0], number: 3, user: { login: 'someone' } }, { ...rows[0], number: 4, pull_request: {} });
  assert.equal(await check(state(promotion)), 'quiet');
  assert.deepEqual(writes, ['create']);
  assert.equal(await check(state({ ...promotion, review: ['0.3.0-rc.3'] })), 'updated');
  assert.equal(await check(state()), 'closed');
  assert.equal(await check(state()), 'quiet');
  assert.equal(await check(state(promotion)), 'updated');
  assert.deepEqual(writes, ['create', 'update', 'comment', 'comment', 'update', 'update', 'comment']);
});

test('workflow uses main-only trusted code and isolates issue writes from network probes', () => {
  const workflow = readFileSync(new URL('../.github/workflows/dsh-monitor.yml', import.meta.url), 'utf8');
  const [read, notify] = workflow.split('\n  notify:');
  assert.match(read, /cron: '\d+ \* \* \* \*'/);
  assert.ok(read.includes('workflow_dispatch:') && read.includes('workflow_run:'));
  assert.ok(read.includes("head_repository.full_name == github.repository"));
  assert.doesNotMatch(read, /issues: write|actions: write|pull_request_target/);
  assert.match(notify, /always\(\).*github.repository/);
  assert.match(notify, /github.ref == 'refs\/heads\/main'/);
  assert.match(notify, /issues: write/);
  assert.doesNotMatch(notify, /npm install|download-artifact|market-source/);
  assert.ok(workflow.includes(jobs[1].steps[0].name));
});
