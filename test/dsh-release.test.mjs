import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import * as regression from '../scripts/dsh-regression.mjs';
import { planHosts } from '../scripts/dsh-host-plan.mjs';
import { testedHosts } from '../scripts/dsh-monitor.mjs';
import { cases, upcomingRCs } from '../fixtures/dsh-releases.mjs';
import { componentsFor } from '../scripts/dsh-regression-runner.mjs';

const sha = 'a'.repeat(40);
const suite = 'b'.repeat(64);
const candidate = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const name = '@deepseek-ai/dsh';
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const repo = { full_name: 'duhu2000/dsh-mcp-connector', id: 123 };
const [rc] = upcomingRCs('0.4.0', 1);
const source = { path: '.github/workflows/ci.yml', id: 10, run_number: 5, run_attempt: 1,
  event: 'push', head_branch: 'main', head_sha: sha, repository: repo, head_repository: repo,
  status: 'completed', conclusion: 'success', run_started_at: '2026-01-01T00:00:00Z' };
function current(extra = [], latest = testedHosts[0]) {
  const versions = [...testedHosts, ...extra, '0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'];
  const scan = planHosts({ name, 'dist-tags': { latest }, versions: Object.fromEntries(versions.map(version =>
    [version, { version, name, dist: { integrity } }])) }, candidate);
  return { scan, sha, suite, candidate, files: 'c'.repeat(64), dependencies: 'd'.repeat(64) };
}
function legacyChecks(group) {
  const visibility = ['native', 'microtask', 'immediate'].map(x => 'installed Host visibility lifecycle: ' + x + ' tools/change');
  if (group === 'visibility') return { visibility };
  if (group === 'injection') return { injection: ['session tools are hidden, activated per Agent, and guarded at dispatch'] };
  const lifecycle = ['candidate-file-list', 'pack-candidate', 'pack-stable-baseline', 'fresh-install',
    'fresh-fresh', 'fresh-restart', 'invalid-install', 'fresh-repair', 'stable-install', 'upgrade-baseline',
    'upgrade-install', 'upgrade-upgrade', 'upgrade-restart', 'upgrade-withdraw', 'downgrade-install',
    'upgrade-downgrade', 'return-install', 'upgrade-return', 'upgrade-restart'];
  return { workspace: cases.workspace, web: [...cases.web, 'older DSH webStartup authenticates all Connector routes'],
    offline: [...visibility, 'installed Host smart lifecycle:', 'normal plugin startup:', 'independent acceptance:'],
    nested: ['real Host → Streamable HTTP:', 'DZH nested arguments:', 'guard', 'schema'], lifecycle, msys: lifecycle };
}
function report(input = current(), meta = source) {
  const run = { id: String(meta.id), attempt: String(meta.run_attempt), sha, mode: 'main', number: meta.run_number };
  const plan = regression.planRun({ ...input, run });
  const reports = plan.rows.map(row => ({ row, content: 'b'.repeat(64), node: '24.24.0', components: componentsFor(row),
    results: row.groups.map(group => ({ group, ok: true, names: cases[group] })) }));
  const legacy = plan.legacy.flatMap(h => ['ubuntu-latest','windows-latest'].map(os => ({
    run, os, version: h.version, installed: h.version, integrity: h.integrity, groups: h.groups,
    checks: legacyChecks(h.groups[0]), ok: true })));
  return { run, node: '24.24.0', files: input.files, dependencies: input.dependencies, suite: input.suite, hosts: plan.hosts,
    legacyHosts: plan.legacy, reports, legacy, status: 'success' };
}
const decide = async (input, data, meta = source) => {
  const { decideReport } = await import('../scripts/dsh-candidate.mjs');
  return decideReport(input, meta, data);
};
test('only an entire same-attempt candidate passes, host channel movement is immaterial', async () => {
  assert.equal(await decide(current(), report()), 'reuse');
  assert.equal(await decide(current([], testedHosts.at(-1)), report()), 'reuse');
  for (const change of [{ sha: 'b'.repeat(40) }, { files: 'e' }, { dependencies: 'e' }, { suite: 'e' }]) {
    assert.equal(await decide({ ...current(), ...change }, report()), 'retest');
  }
  for (const change of [{ event: 'pull_request' }, { event: 'schedule' }, { run_attempt: 2 }, { head_branch: 'feature' },
    { head_repository: { ...repo, id: 999 } }, { path: '.github/workflows/dsh-monitor.yml' }]) {
    assert.equal(await decide(current(), report(), { ...source, ...change }), 'retest');
  }
  assert.equal(await decide(current([rc]), report()), 'retest');
});
test('missing or mixed results, skipped groups, failed legacy and newer regressions cannot pass', async () => {
  for (const corrupt of [d => d.reports.pop(), d => d.legacy.pop(), d => d.legacy.push(d.legacy[0]),
    d => d.reports[0].row.run.attempt = '2', d => d.reports[0].results.pop(),
    d => d.reports.push(d.reports[0]), d => d.hosts[0].integrity = 'changed', d => d.status = 'cancelled']) {
    const d = structuredClone(report());
    corrupt(d);
    assert.equal(await decide(current(), d), 'retest');
  }
  for (const fail of [d => d.reports[0].results[0].ok = false, d => d.legacy[1].ok = false]) {
    const d = report();
    fail(d);
    assert.equal(await decide(current(), d, { ...source, conclusion: 'failure' }), 'stop');
  }
  const denied = current();
  denied.scan.errors.push('Reduced DSH support');
  assert.equal(await decide(denied, report()), 'stop');
});
test('prepare rechecks after waiting, dispatches the complete new plan and stops on subsequent failure', async () => {
  const { prepareCandidate } = await import('../scripts/dsh-candidate.mjs');
  let reads = 0;
  const runs = [];
  const input = current();
  const newer = current([rc]);
  const api = {
    inspect: async () => (++reads === 1 ? input : newer),
    lookup: async () => runs.length === 2 ? { action: 'reuse', sha, url: 'https://example.org/run' } : { action: 'retest' },
    dispatch: async target => { runs.push(target.scan.matrix.length); return { action: 'reuse', sha, url: 'https://example.org/run' }; },
  };
  const done = await prepareCandidate(api);
  assert.equal(done.sha, sha);
  assert.deepEqual(runs, [testedHosts.length * 2, (testedHosts.length + 1) * 2]);
  for (const result of [{ action: 'stop' }, { action: 'cancelled' }, { action: 'reuse', sha: 'wrong' }]) {
    await assert.rejects(prepareCandidate({ ...api, lookup: async () => ({ action: 'retest' }), dispatch: async () => result }));
  }
  await assert.rejects(prepareCandidate({ ...api, lookup: async () => ({ action: 'stop' }) }));
});

test('dispatch is correlated to one main run and rejects cancellation, timeout, wrong SHA and failure', async () => {
  const { dispatchCandidate } = await import('../scripts/dsh-release.mjs');
  const input = current();
  for (const outcome of ['success', 'cancelled', 'wrong', 'failure', 'timeout', 'denied']) {
    let sent = 0;
    let clock = 0;
    const api = { dispatch: async (ref, id) => {
      assert.equal(ref, sha);
      assert.ok(id);
      sent++;
      if (outcome === 'denied') throw new Error('Denied');
      return 10;
    }, run: async () => ({ ...source, event: 'workflow_dispatch',
      head_sha: outcome === 'wrong' ? 'wrong' : sha, status: outcome === 'timeout' ? 'queued' : 'completed',
      conclusion: outcome }), report: async () => report() };
    const wait = () => dispatchCandidate(input, api, 30, () => clock, async () => { clock += 10; });
    if (outcome === 'success') assert.equal((await wait()).action, 'reuse');
    else await assert.rejects(wait());
    assert.equal(sent, 1);
  }
});

test('newer real failure wins over older green, missing report retests and final gate never dispatches', async () => {
  const { findCandidate, requireCandidate } = await import('../scripts/dsh-release.mjs');
  const input = current();
  const newer = { ...source, id: 11, run_number: 6, conclusion: 'failure', run_started_at: '2026-01-02T00:00:00Z' };
  const failed = report(input, newer);
  failed.reports[0].results[0].ok = false;
  const api = { runs: async () => [source, newer], report: async run => run.id === 10 ? report() : failed };
  assert.equal((await findCandidate(input, api)).action, 'stop');
  await assert.rejects(requireCandidate(input, api), /failed|failure/i);
  const missing = { ...api, report: async run => run.id === 10 ? report() : null };
  assert.equal((await findCandidate(input, missing)).action, 'retest');
  await assert.rejects(requireCandidate(input, missing));
  const passed = { ...api, runs: async () => [source] };
  assert.equal((await requireCandidate(input, passed)).action, 'reuse');
  await assert.rejects(requireCandidate(current([rc]), passed));
});

test('tag check accepts only the current Release retest, never a manual recovery or a second attempt', async () => {
  const input = { ...current([rc]), releaseRun: '11' };
  const tag = { ...source, id: 11, status: 'in_progress', conclusion: null,
    head_branch: 'v' + candidate.version, path: '.github/workflows/release.yml' };
  const data = report(input, tag);
  assert.equal(await decide(input, data, tag), 'reuse');
  for (const patch of [{ id: 12 }, { event: 'workflow_dispatch' }, { run_attempt: 2 }]) {
    assert.equal(await decide(input, data, { ...tag, ...patch }), 'retest');
  }
});

test('only a read-only initial tag gate supplies the source to final verification', () => {
  const workflow = name => readFileSync('.github/workflows/' + name + '.yml', 'utf8').replaceAll('\r', '');
  const release = workflow('release');
  const gate = release.split('\n  host-gate:')[1]?.split('\n  publish:')[0];
  assert.ok(gate);
  assert.match(gate, /uses: .\/.github\/workflows\/ci.yml/);
  assert.match(gate, /github.event.created.*github.run_attempt == '1'/);
  assert.doesNotMatch(gate, /write|publish|secrets/);
  const publish = release.split('\n  publish:')[1].split('\n  verify:')[0];
  assert.match(publish, /needs: host-gate/);
  assert.match(publish, /DSH_SOURCE: .*needs.host-gate.outputs.source/);
  assert.doesNotMatch(publish, /run-dsh-regression|release:preflight/);
  assert.match(workflow('ci'), /workflow_call:\n +outputs:[\s\S]*jobs.plan.outputs.source/);
  assert.equal(candidate.scripts['release:preflight'], 'node scripts/dsh-release.mjs');
});

test('report verification rejects mixed runtimes, malformed evidence and withdrawn hosts', async () => {
  const input = { ...current(), node: '24.24.0' };
  for (const node of ['24.20.0', '22.0.0', {}, undefined]) {
    const data = report();
    data.reports[0].node = node;
    assert.equal(await decide(input, data), 'retest');
  }
  assert.equal(await decide(input, report(current([rc]))), 'stop');
});

test('same commit, changed plan while CI starts, and a final lookup that finds a newer failure', async () => {
  const { prepareCandidate } = await import('../scripts/dsh-candidate.mjs');
  const input = current();
  const next = current([rc]);
  const reuse = { action: 'reuse', sha, url: 'https://example.org/run' };
  let reads = 0;
  let requested = false;
  const options = {
    inspect: async () => ++reads === 1 ? input : next,
    lookup: async () => requested ? reuse : { action: 'retest' },
    dispatch: async () => { requested = true; return { action: 'retest', sha }; },
  };
  const outcome = await prepareCandidate(options);
  assert.equal(outcome.hosts.length, testedHosts.length + 1);
  let lookups = 0;
  await assert.rejects(prepareCandidate({ ...options, lookup: async () =>
    ++lookups === 1 ? reuse : { action: 'stop', reason: 'regression' } }), /regression/);
});

test('all candidate rows match the checked-out connector content, even across platforms', async () => {
  const input = { ...current(), content: 'b'.repeat(64) };
  const data = report();
  assert.equal(await decide(input, data), 'reuse');
  data.reports[0].content = 'a'.repeat(64);
  assert.equal(await decide(input, data), 'retest');
});

test('read-only final check is pinned to the exact attempt and rejects untrusted plans', async () => {
  const { requireCandidate } = await import('../scripts/dsh-release.mjs');
  const api = { runs: async () => [source], report: async () => report() };
  await assert.rejects(requireCandidate({ ...current(), source: '10/2' }, api));
  const invalid = current();
  invalid.scan.matrix = [];
  await assert.rejects(requireCandidate(invalid, api), /Incomplete/);
  await assert.rejects(requireCandidate(current(), { runs: async () => { throw Error('unavailable'); } }), /unavailable/);
});

test('preparation, tag and final check share one complete report, or require a full replacement', async t => {
  const { preflight, checkTag, finalCheck } = await import('../scripts/dsh-release.mjs');
  const temp = mkdtempSync(join(tmpdir(), 'dsh-tag-'));
  const original = process.env;
  const output = join(temp, 'outputs');
  t.after(() => { process.env = original; rmSync(temp, { recursive: true, force: true }); });
  process.env = { ...original, GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '22', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_REPOSITORY: repo.full_name, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v' + candidate.version,
    GITHUB_OUTPUT: output, REVIEWED_TGZ: 'mock' };
  let input = current();
  const tag = { ...source, id: 22, run_number: 1, head_branch: 'v' + candidate.version,
    path: '.github/workflows/release.yml', status: 'in_progress', conclusion: null,
    run_started_at: '2026-01-03T00:00:00Z' };
  const api = {
    tag: async () => sha,
    runs: async () => [source],
    report: async run => run.id === 22 ? report(current([rc]), tag) : report(),
  };
  const inspect = async () => ({ ...input, releaseRun: '22', source: process.env.DSH_SOURCE });
  const first = await preflight(api, inspect);
  assert.equal(first.requested, false);
  assert.equal(await checkTag(input, api), first.url);
  const selected = () => readFileSync(output, 'utf8').trim().split('\n').at(-1).split('=')[1];
  assert.equal(selected(), '10/1');
  process.env.DSH_SOURCE = selected();
  assert.equal(await finalCheck(api, inspect), 0);
  input = current([rc]);
  await assert.rejects(finalCheck(api, inspect), /mismatch|failed/i);
  assert.equal(await checkTag(input, api), null);
  assert.equal(selected(), '22/1');
  process.env.DSH_SOURCE = selected();
  await assert.rejects(finalCheck(api, inspect));
  api.runs = async () => [source, tag];
  assert.equal(await finalCheck(api, inspect), 0);
  await assert.rejects(finalCheck(api, async () => { throw Error('No npm metadata'); }), /metadata/);
  process.env.GITHUB_RUN_ATTEMPT = '2';
  await assert.rejects(checkTag(input, api));
});

test('on-demand CI round trip uses the exact dispatch run and latest full plan', async () => {
  const { preflight } = await import('../scripts/dsh-release.mjs');
  const requested = { ...source, id: 24, event: 'workflow_dispatch', run_number: 10,
    run_started_at: '2026-01-04T00:00:00Z' };
  const input = current([rc]);
  let sent = 0;
  const api = {
    dispatch: async ref => { assert.equal(ref, sha); sent++; return requested.id; },
    run: async id => { assert.equal(id, requested.id); return requested; },
    runs: async () => sent ? [source, requested] : [source],
    report: async run => run === source ? report() : report(input, run),
  };
  const result = await preflight(api, async () => input);
  assert.equal(sent, 1);
  assert.equal(result.requested, true);
  assert.equal(result.hosts.length * result.platforms.length, (testedHosts.length + 1) * 2);
  assert.match(result.url, /runs\/24\/attempts\/1$/);
});

test('a later incomplete rerun cannot erase a confirmed failure on this same commit', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const first = { ...source, id: 24, conclusion: 'failure', run_started_at: '2026-01-02T00:00:00Z' };
  const retry = { ...first, run_attempt: 2, conclusion: 'cancelled', run_started_at: '2026-01-03T00:00:00Z' };
  const data = report(current(), first);
  data.legacy[0].ok = false;
  const result = await findCandidate(current(), {
    runs: async () => [source, retry],
    attempt: async () => first,
    report: async run => run.id === 10 ? report() : run.run_attempt === 1 ? data : null,
  });
  assert.equal(result.action, 'stop');
});

const newer = { ...source, id: 41, run_number: 7, run_started_at: '2026-01-05T00:00:00Z' };
test('a newer green run must not invalidate the complete report selected at tag time', async () => {
  const { requireCandidate } = await import('../scripts/dsh-release.mjs');
  const input = { ...current(), source: '10/1' };
  const api = { runs: async () => [source, newer], report: async run => report(input, run) };
  assert.equal((await requireCandidate(input, api)).source, input.source);
  await assert.rejects(requireCandidate(input, { ...api, report: async r => r.id === 10 ? null : report(input, r) }));
  const failed = report(input, newer);
  failed.reports[0].results[0].ok = false;
  await assert.rejects(requireCandidate(input, { ...api, report: async r => r.id === 41 ? failed : report() }), /failure/i);
});

test('an already uploaded failure blocks even while other jobs are running, green is not final', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const active = { ...newer, status: 'in_progress', conclusion: null };
  const data = report(current(), active);
  const api = { runs: async () => [active, source], report: async r => r.id === active.id ? data : report() };
  assert.equal((await findCandidate(current(), api)).action, 'retest');
  data.reports[0].results[0].ok = false;
  assert.equal((await findCandidate(current(), api)).action, 'stop');
});

test('failed assertions block, interrupted test processes require fresh evidence', async () => {
  const { readResults } = await import('../scripts/dsh-regression-runner.mjs');
  const data = report();
  const check = async result => {
    data.reports[0].results[0] = readResults(result, 'base', testedHosts[0]);
    return decide(current(), data, { ...source, conclusion: 'failure' });
  };
  for (const result of [{ error: { code: 'ETIMEDOUT' }, signal: 'SIGTERM', status: null },
    { status: null, signal: 'SIGKILL' }, { status: 1, stdout: '# cancelled 1' }]) {
    assert.equal(await check(result), 'retest');
  }
  assert.equal(await check({ status: 1, stdout: 'not ok 1 - loads\n# tests 1\n# fail 1\n# cancelled 0' }), 'stop');
});

test('newer shorter green reports cannot hide a previously required release', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const api = { runs: async () => [newer, source], report: async r => report(r.id === 10 ? current([rc]) : current(), r) };
  const result = await findCandidate(current(), api);
  assert.equal(result.action, 'stop');
  assert.ok(result.reason.includes(rc));
  const oldFailure = report();
  oldFailure.reports[0].results[0].ok = false;
  assert.equal((await findCandidate(current(), { ...api, report: async r =>
    r.id === 10 ? oldFailure : report(current(), r) })).action, 'reuse');
});

test('a green step alone cannot certify legacy execution, a skipped or substituted suite is incomplete', async () => {
  for (const patch of [{ checks: undefined }, { checks: { visibility: [] } },
    { checks: { visibility: ['unrelated', 'tests', 'only'] } }, { installed: '0.2.1-rc.9' }]) {
    const data = report();
    Object.assign(data.legacy[0], patch);
    assert.equal(await decide(current(), data), 'retest');
  }
});

test('preflight keeps its original evidence when another successful CI arrives', async () => {
  const { preflight } = await import('../scripts/dsh-release.mjs');
  let lookups = 0;
  const result = await preflight({ runs: async () => ++lookups === 1 ? [source] : [source, newer],
    report: async r => report(current(), r) }, async () => current());
  assert.match(result.url, /runs\/10\/attempts\/1$/);
});

test('a required release disappearing during preparation stops the wait', async () => {
  const { prepareCandidate } = await import('../scripts/dsh-candidate.mjs');
  let calls = 0;
  await assert.rejects(prepareCandidate({ inspect: async () => ++calls === 1 ? current([rc]) : current(),
    lookup: async () => ({ action: 'reuse', sha, url: 'https://example.org/run' }) }), /Missing DSH/);
});

test('legacy TAP coverage excludes skipped, empty, partial and unrelated executions', async () => {
  const { legacyTest } = await import('../scripts/dsh-legacy-result.mjs');
  const names = ['native', 'microtask', 'immediate'].map(x => 'installed Host visibility lifecycle: ' + x + ' tools/change');
  const tap = names.map((n, i) => 'ok ' + (i + 1) + ' - ' + n).join('\n') +
    '\n# tests 3\n# pass 3\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0';
  assert.deepEqual(legacyTest('visibility', { stdout: tap, status: 0 }), { ok: true, names });
  for (const stdout of ['', tap.replace('skipped 0', 'skipped 1'), tap.replace('native', 'other'),
    tap.replace('tests 3', 'tests 4'), tap.replace('pass 3', 'pass 0')]) {
    assert.equal(legacyTest('visibility', { stdout, status: 0 }).ok, null);
  }
  assert.equal(legacyTest('visibility', { stdout: tap, status: null, signal: 'SIGTERM' }).ok, null);
  assert.equal(legacyTest('visibility', { stdout: tap.replace('fail 0', 'fail 1'), status: 1 }).ok, false);
  for (const id of ['offline', 'lifecycle', 'msys']) {
    const data = report();
    const r = data.legacy.find(r => r.groups[0] === 'smart' && r.os === 'windows-latest');
    delete r.checks[id];
    assert.equal(await decide(current(), data), 'retest');
  }
});

test('legacy lifecycle requires both upgrade restarts and the complete ordered sequence', async () => {
  for (const action of [a => a.pop(), a => a.splice(12, 1), a => a.reverse(), a => a.push(a[0])]) {
    const data = report();
    const item = data.legacy.find(r => r.groups[0] === 'smart' && r.os === 'windows-latest');
    action(item.checks.lifecycle);
    assert.equal(await decide(current(), data), 'retest');
  }
});

test('an interrupted install or unavailable baseline is incomplete, a failed runtime contract stops release', async () => {
  const { lifecycleResult } = await import('../scripts/dsh-legacy-result.mjs');
  const rows = legacyChecks('smart').lifecycle.map(label => ({ label, expectedFailure: label === 'invalid-install',
    exitCode: label === 'invalid-install' ? 1 : 0 }));
  const failure = (label, exitCode) => {
    const results = rows.slice(0, rows.findIndex(r => r.label === label) + 1);
    results[results.length - 1] = { ...results.at(-1), exitCode };
    return lifecycleResult({ results, passed: false });
  };
  assert.equal(failure('pack-stable-baseline', 1), null);
  assert.equal(failure('fresh-install', 1), null);
  assert.equal(failure('upgrade-restart', null), null);
  assert.equal(failure('upgrade-restart', 1), false);
  assert.equal(failure('invalid-install', 0), false);
  assert.equal(lifecycleResult({ results: rows, passed: true }), true);
  assert.equal(lifecycleResult({ results: rows.slice(0, -1), passed: true }), null);
});
