import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import * as regression from '../scripts/dsh-regression.mjs';
import { actionsClient } from '../scripts/dsh-actions.mjs';
import { planHosts } from '../scripts/dsh-host-plan.mjs';
import { testedHosts } from '../scripts/dsh-monitor.mjs';
import { cases, upcomingRCs } from '../fixtures/dsh-releases.mjs';
import { bindComponents, componentsFor } from '../scripts/dsh-regression-runner.mjs';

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
const fixtureComponent = (name, version) => ({ name, version, dist: { integrity } });
function current(extra = [], latest = testedHosts[0]) {
  const versions = [...testedHosts, ...extra, '0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'];
  const scan = planHosts({ name, 'dist-tags': { latest }, versions: Object.fromEntries(versions.map(version =>
    [version, { version, name, dist: { integrity } }])) }, candidate);
  return { scan: bindComponents(scan, fixtureComponent), sha, suite, candidate, files: 'c'.repeat(64), dependencies: 'd'.repeat(64) };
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
    installedComponents: row.componentDigests,
    results: row.groups.map(group => ({ group, ok: true, names: cases[group] })) }));
  const legacy = plan.legacy.flatMap(h => ['ubuntu-latest','windows-latest'].map(os => ({
    run, os, version: h.version, installed: h.version, integrity: h.integrity, groups: h.groups,
    installedComponents: h.componentDigests,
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
    const wait = () => dispatchCandidate(input, api, 30, {
      refresh: () => input, now: () => clock, sleep: async () => { clock += 10; },
    });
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
  assert.equal(await finalCheck(api, inspect, async () => input.scan), 0);
  input = current([rc]);
  await assert.rejects(finalCheck(api, inspect), /mismatch|failed/i);
  assert.equal(await checkTag(input, api), null);
  assert.equal(selected(), '22/1');
  process.env.DSH_SOURCE = selected();
  await assert.rejects(finalCheck(api, inspect));
  api.runs = async () => [source, tag];
  assert.equal(await finalCheck(api, inspect, async () => input.scan), 0);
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
test('same-attempt modern or legacy failures veto a pass before the candidate is uploaded', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  for (const status of ['in_progress', 'completed']) for (const legacy of [false, true]) {
    const active = { ...newer, status, conclusion: status === 'completed' ? 'cancelled' : null };
    const data = report(current(), active);
    if (legacy) data.legacy[0].ok = false;
    else data.reports[0].results[0].ok = false;
    const api = { runs: async () => [active, source], report: async r => r === source ? report() : null,
      receipts: async r => { assert.equal(r, active); return { reports: data.reports.slice(0, 1), legacy: data.legacy.slice(0, 1) }; } };
    for (const input of [current(), { ...current(), source: '10/1' }]) {
      const result = await findCandidate(input, api);
      assert.equal(result.action, 'stop');
      assert.match(result.reason, /ubuntu-latest/);
    }
    api.receipts = async () => ({ reports: report().reports, legacy: [] });
    assert.equal((await findCandidate(current(), api)).action, 'retest');
  }
});

test('only a successful run started after a confirmed failure can supersede it', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const bad = { ...source, conclusion: 'failure', updated_at: '2026-01-05T01:00:00Z' };
  const failed = report();
  failed.reports[0].results[0].ok = false;
  const api = { runs: async () => [newer, bad], report: async r => r === bad ? failed : report(current(), r) };
  for (const input of [current(), { ...current(), source: '41/1' }]) {
    assert.equal((await findCandidate(input, api)).action, 'stop');
  }
  bad.updated_at = '2026-01-04T23:59:59Z';
  assert.equal((await findCandidate(current(), api)).action, 'reuse');
});

test('final verification reads the registry again after the last artifact', async t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, GITHUB_ACTIONS: 'false' };
  const { finalCheck } = await import('../scripts/dsh-release.mjs');
  let read = false;
  const api = { runs: async () => [source], report: async () => { read = true; return report(); } };
  const inspect = async () => current();
  await assert.rejects(finalCheck(api, inspect, async () => {
    assert.ok(read);
    return current([rc]).scan;
  }), /plan|DSH/i);
  await assert.rejects(finalCheck(api, inspect, async () => { throw Error('Registry unavailable'); }), /Registry/);
  assert.equal(await finalCheck(api, inspect, async () => current([], testedHosts.at(-1)).scan), 0);
});

test('conflicting retained digests do not depend on enumeration order', async () => {
  const { knownHosts } = await import('../scripts/dsh-release.mjs');
  const prior = { ...source, head_sha: 'e'.repeat(40), id: 8 };
  const ci = report(current(), prior);
  ci.run.sha = prior.head_sha;
  const monitor = { ...source, id: 12, path: '.github/workflows/dsh-monitor.yml', event: 'schedule' };
  const state = { schema: 2, writer: '12', regression: { run: { mode: 'monitor' },
    catalog: { [testedHosts[0]]: 'sha512-' + Buffer.alloc(64, 3).toString('base64') } } };
  for (const order of [[prior, monitor], [monitor, prior]]) {
    await assert.rejects(knownHosts(sha, { mainRuns: async () => order, report: async r => r === prior ? ci : state }),
      /conflicting.*integrity/i);
  }
});

test('a successful dispatch with different dependencies gives actionable guidance once', async () => {
  const { preflight } = await import('../scripts/dsh-release.mjs');
  let count = 0;
  const run = { ...newer, event: 'workflow_dispatch' };
  const api = { runs: async () => [], dispatch: async () => { count++; return run.id; }, run: async () => run,
    report: async () => report({ ...current(), dependencies: 'e'.repeat(64) }, run) };
  await assert.rejects(preflight(api, async () => current()), /dependenc.*install/i);
  assert.equal(count, 1);
});

test('a fully verified host pass in unrelated failed CI does not displace an eligible green run', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const failed = { ...newer, conclusion: 'failure' };
  const api = { runs: async () => [failed, source], report: async r => report(current(), r) };
  const result = await findCandidate(current(), api);
  assert.equal(result.action, 'reuse');
  assert.equal(result.source, '10/1');
  assert.equal((await findCandidate(current(), { ...api, runs: async () => [failed] })).action, 'retest');
});

test('missing or substituted installed component digests invalidate modern and all legacy receipts', async () => {
  const input = current();
  for (const row of ['base', 'visibility', 'injection', 'smart']) {
    const data = report(input);
    const item = row === 'base' ? data.reports[0] : data.legacy.find(r => r.groups[0] === row);
    item.installedComponents = { ...item.installedComponents, ['@deepseek-ai/dsh-tools@' + (item.version ?? item.row.version)]: 'changed' };
    assert.equal(await decide(input, data), 'retest', row);
    delete item.installedComponents;
    assert.equal(await decide(input, data), 'retest', row);
  }
});

test('registry component identity is checked again even when the DSH root digest is unchanged', async () => {
  const old = current(), fresh = current();
  fresh.scan.hosts[0].componentDigests = { unexpected: 'changed' };
  const { samePlan } = await import('../scripts/dsh-candidate.mjs');
  assert.equal(samePlan(old, fresh), false);
  assert.equal(await decide(fresh, report(old)), 'retest');
});

test('a later complete monitor recheck resolves the exact digest conflict, never a partial pass', async () => {
  const { knownHosts } = await import('../scripts/dsh-release.mjs');
  const prior = { ...source, head_sha: 'e'.repeat(40), id: 8, updated_at: '2026-01-02T00:00:00Z' };
  const ci = report(current(), prior);
  ci.run.sha = prior.head_sha;
  ci.hosts[0].integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
  const monitor = { ...newer, path: '.github/workflows/dsh-monitor.yml', event: 'schedule' };
  const run = { id: '41', mode: 'monitor', attempt: '1', number: 7, sha };
  const pkg = { ...candidate, dist: { integrity } };
  const packages = { latest: pkg, next: pkg };
  const plan = regression.planRun({ ...current(), run, packages });
  const rows = plan.rows.map(row => ({ row, node: '24.24.0', content: 'b'.repeat(64), components: componentsFor(row),
    installedComponents: row.componentDigests, results: row.groups.map(group => ({ group, ok: true, names: cases[group] })) }));
  const state = { schema: 2, writer: '41', regression: regression.summarize(plan, rows, packages) };
  const api = { mainRuns: async () => [monitor, prior], report: async r => r === prior ? ci : state };
  assert.equal((await knownHosts(sha, api))[testedHosts[0]], integrity);
  const quiet = { ...monitor, id: 42, run_number: 8 };
  const copied = { ...state, writer: '42', regression: { ...state.regression, run: { ...run, id: '42', number: 8 } } };
  const poll = { mainRuns: async () => [prior, quiet], report: async r => r === prior ? ci : copied,
    attempt: async () => monitor };
  assert.equal((await knownHosts(sha, poll))[testedHosts[0]], integrity);
  await assert.rejects(knownHosts(sha, { ...poll, attempt: async () => prior }), /conflicting/i);
  delete state.regression.slots['main/' + testedHosts[0] + '/windows-latest'];
  await assert.rejects(knownHosts(sha, api), /conflicting/i);
});

test('an unfinished summary cannot conceal an uploaded assertion, or override its timestamp', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const active = { ...newer, status: 'in_progress', conclusion: null };
  const failed = report(current(), active);
  failed.reports[0].results[0].ok = false;
  const api = { runs: async () => [active, source], report: async r => r === source ? report() : { run: failed.run },
    receipts: async () => ({ reports: failed.reports, legacy: [] }) };
  assert.equal((await findCandidate({ ...current(), source: '10/1' }, api)).action, 'stop');
  const slow = { ...source, updated_at: '2026-01-06T00:00:00Z', conclusion: 'failure' };
  const early = report();
  early.reports[0].results[0].ok = false;
  const later = { runs: async () => [slow, newer], report: async r => r === slow ? early : report(current(), r),
    reportTime: data => data === early ? '2026-01-02T00:00:00Z' : undefined };
  assert.equal((await findCandidate(current(), later)).action, 'reuse');
});

test('pinned evidence cannot bypass an unreadable newer failed run', async () => {
  const { requireCandidate } = await import('../scripts/dsh-release.mjs');
  const failed = { ...newer, conclusion: 'failure' };
  const input = { ...current(), source: '10/1', releaseRun: '77' };
  const api = { runs: async () => [source, failed], report: async r => r.id === 10 ? report() : null };
  await assert.rejects(requireCandidate(input, api), /runs\/41\/attempts\/1/);
  const tag = { ...newer, id: 77, path: '.github/workflows/release.yml', head_branch: 'v' + candidate.version,
    status: 'in_progress', conclusion: null };
  assert.equal((await requireCandidate(input, { ...api, runs: async () => [source, tag] })).source, '10/1');
});

test('an uploaded candidate that cannot be downloaded is distinct from no artifact', async () => {
  const artifact = { id: 88, name: 'dsh-candidate-41-1', workflow_run: { id: 41, head_sha: sha,
    repository_id: repo.id, head_repository_id: repo.id } };
  let downloads = 0;
  const api = actionsClient('', async url => {
    if (String(url).endsWith('/zip')) return Response.redirect('https://example.blob.core.windows.net/test');
    if (String(url).endsWith('/test')) { downloads++; throw Error('timeout'); }
    return Response.json({ artifacts: [artifact] });
  });
  await assert.rejects(api.report(newer), /41\/1/);
  assert.ok(downloads > 0);
});

test('a new host already included by dispatched CI is not a withdrawal from the original scan', async () => {
  const { preflight } = await import('../scripts/dsh-release.mjs');
  const requested = { ...newer, event: 'workflow_dispatch' };
  const latest = current([rc]);
  const full = report(latest, requested);
  let reads = 0, sends = 0;
  const api = {
    dispatch: async () => { sends++; return requested.id; },
    run: async () => requested,
    runs: async () => sends ? [requested] : [],
    report: async () => full,
  };
  const result = await preflight(api, async () => ++reads === 1 ? current() : latest);
  assert.equal(full.reports.length, (testedHosts.length + 1) * 2);
  assert.equal(sends, 1);
  assert.ok(result.hosts.includes(rc));
  assert.match(result.url, /runs\/41\/attempts\/1$/);
});

test('an assertion survives a timeout in the same TAP group and stops release', async () => {
  const { readResults } = await import('../scripts/dsh-regression-runner.mjs');
  const { legacyTest } = await import('../scripts/dsh-legacy-result.mjs');
  const mixed = { status: 1, stdout: [
    'not ok 1 - assertion', "  failureType: 'testCodeFailure'", "  code: 'ERR_ASSERTION'",
    'not ok 2 - timeout', "  failureType: 'testTimeoutFailure'", '# tests 2', '# fail 1', '# cancelled 1',
  ].join('\n') };
  const data = report();
  data.reports[0].results[0] = readResults(mixed, 'base', testedHosts[0]);
  assert.equal(await decide(current(), data), 'stop');
  assert.equal(data.reports[0].results[0].incomplete, true);
  assert.equal(legacyTest('visibility', mixed).ok, false);
  const timeout = { status: 1, stdout: "not ok 1 - timeout\n  failureType: 'testTimeoutFailure'\n# fail 0\n# cancelled 1" };
  assert.equal(legacyTest('visibility', timeout).ok, null);
});

test('a prior main commit can identify a missing host but cannot certify the new candidate', async () => {
  const { candidatePlan, requireCandidate } = await import('../scripts/dsh-release.mjs');
  const previous = { ...source, id: 9, head_sha: 'e'.repeat(40), run_number: 4 };
  const prior = report(current([rc]), previous);
  prior.run.sha = previous.head_sha;
  const api = {
    mainRuns: async () => [source, previous],
    runs: async () => [source],
    report: async run => run.id === 9 ? prior : report(),
    metadata: async () => ({ name, 'dist-tags': { latest: testedHosts[0] },
      versions: Object.fromEntries(Object.keys(current().scan.catalog).map(version =>
        [version, { version, name, dist: { integrity } }])) }),
  };
  await assert.rejects(candidatePlan(sha, candidate, api, api.metadata, 0), /Missing DSH/);
  let reads = 0;
  const recovered = await candidatePlan(sha, candidate, api, async () => {
    const metadata = await api.metadata();
    if (++reads > 1) metadata.versions[rc] = { name, version: rc, dist: { integrity } };
    return metadata;
  }, 0);
  assert.equal(reads, 2);
  assert.equal(recovered.matrix.length, (testedHosts.length + 1) * 2);
  await assert.rejects(requireCandidate({ ...current(), scan: recovered, source: '10/1' }, api));
  await assert.rejects(requireCandidate(current([rc]), { ...api, runs: async () => [] }));
  const untrusted = { ...previous, event: 'pull_request' };
  const scan = await candidatePlan(sha, candidate, { ...api, mainRuns: async () => [untrusted] }, api.metadata, 0);
  assert.equal((await requireCandidate({ ...current(), scan: bindComponents(scan, fixtureComponent) }, api)).source, '10/1');
});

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

test('the previous main plan cannot mask a host seen by the latest monitor', async () => {
  const { knownHosts } = await import('../scripts/dsh-release.mjs');
  const prior = { ...source, head_sha: 'e'.repeat(40), id: 8 };
  const ci = report(current(), prior);
  ci.run.sha = prior.head_sha;
  const monitor = { ...source, id: 12, path: '.github/workflows/dsh-monitor.yml', event: 'schedule' };
  const state = { schema: 2, writer: '12', regression: { run: { mode: 'monitor' },
    catalog: { ...current([rc]).scan.catalog, '0.5.0-alpha.1': integrity } } };
  const api = { mainRuns: async () => [prior, monitor], report: async run => run === prior ? ci : state };
  assert.equal((await knownHosts(sha, api))[rc], integrity);
  assert.equal((await knownHosts(sha, api))['0.5.0-alpha.1'], undefined);
  state.writer = '13';
  assert.equal((await knownHosts(sha, api))[rc], undefined);
});

// Artifact IDs may decrease between uploads, including across page boundaries.
function historyClient(kind, artifacts) {
  const { length: total_count } = artifacts;
  const api = actionsClient('', async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/actions/artifacts')) {
      const from = (Number(searchParams.get('page')) - 1) * 100;
      return Response.json({ artifacts: artifacts.slice(from, from + 100), total_count });
    }
    const id = Number(pathname.match(/\/runs\/(\d+)/)[1]);
    const ref = artifacts.find(a => a.workflow_run?.id === id).workflow_run;
    return Response.json({ ...source, id, head_sha: ref.head_sha, ...(kind === 'monitor'
      ? { path: '.github/workflows/dsh-monitor.yml', event: 'schedule' } : {}) });
  });
  api.report = async run => {
    const fresh = run.id === 9;
    if (kind === 'monitor') return fresh
      ? { schema: 2, writer: '9', regression: { run: { mode: 'monitor' }, catalog: current([rc]).scan.catalog } }
      : { schema: 2 };
    const data = report(current(fresh ? [rc] : []), run);
    data.run.sha = run.head_sha;
    return data;
  };
  return api;
}

function historyArtifact(kind, id, created_at) {
  return { id: 100 - id, created_at, name: kind === 'monitor' ? 'dsh-monitor-state-v2' : 'dsh-candidate-' + id + '-1',
    workflow_run: { id, head_sha: String(id).repeat(40), head_branch: 'main',
      repository_id: repo.id, head_repository_id: repo.id } };
}

for (const kind of ['monitor', 'CI']) {
  const older = historyArtifact(kind, 8, '2026-01-01T00:01:00Z');
  const latest = historyArtifact(kind, 9, '2026-01-01T00:02:00Z');
  for (const split of [false, true]) {
    test(`newest ${kind} catalog protects an untagged host ${split ? 'across pages' : 'in either list order'}`, async () => {
      const { candidatePlan, knownHosts } = await import('../scripts/dsh-release.mjs');
      const filler = split ? Array(99).fill({ name: 'other' }) : [];
      const registry = { name, 'dist-tags': { latest: testedHosts[0] }, versions: Object.fromEntries(
        Object.keys(current().scan.catalog).map(v => [v, fixtureComponent(name, v)])) };
      for (const order of [[older, ...filler, latest], [latest, ...filler, older]]) {
        const api = historyClient(kind, order);
        assert.equal((await knownHosts(sha, api))[rc], integrity);
        await assert.rejects(candidatePlan(sha, candidate, api, () => registry, 0), /Missing DSH/);
        const changed = fixtureComponent(name, rc);
        changed.dist.integrity = 'sha512-' + Buffer.alloc(64, 2).toString('base64');
        const scan = await candidatePlan(sha, candidate, api,
          () => ({ ...registry, versions: { ...registry.versions, [rc]: changed } }), 0);
        assert.deepEqual(scan.changed, [rc]);
      }
    });
  }
  test(`a repeated page boundary entry is still one ${kind} artifact`, async () => {
    const { knownHosts } = await import('../scripts/dsh-release.mjs');
    const api = historyClient(kind, [...Array(99).fill({ name: 'other' }), latest, latest, older]);
    assert.equal((await knownHosts(sha, api))[rc], integrity);
  });
  test(`ambiguous ${kind} artifact times cannot select an arbitrary catalog`, async () => {
    const { knownHosts } = await import('../scripts/dsh-release.mjs');
    for (const created_at of ['invalid', older.created_at]) {
      const api = historyClient(kind, [older, { ...latest, created_at }]);
      await assert.rejects(knownHosts(sha, api), /artifact time/i);
    }
  });
}

test('a cancelled main retry cannot hide a retained plan from the prior attempt', async () => {
  const { knownHosts } = await import('../scripts/dsh-release.mjs');
  const previous = { ...source, id: 8, head_sha: 'f'.repeat(40) };
  const artifact = { id: 88, name: 'dsh-candidate-8-1', created_at: '2026-01-01T00:01:00Z',
    workflow_run: { id: 8, head_sha: previous.head_sha, head_branch: 'main',
      repository_id: repo.id, head_repository_id: repo.id } };
  const api = actionsClient('', async url => {
    if (url.includes('/artifacts?')) return Response.json({ artifacts: [artifact], total_count: 1 });
    if (url.endsWith('/attempts/1')) return Response.json(previous);
    return Response.json({ ...previous, run_attempt: 2, conclusion: 'cancelled' });
  });
  api.report = async run => {
    assert.equal(run.run_attempt, 1);
    const prior = report(current([rc]), run);
    prior.run.sha = run.head_sha;
    return prior;
  };
  assert.equal((await knownHosts(sha, api))[rc], integrity);
});

test('a newer unreadable artifact retries, a validated unrelated CI failure does not veto the host pass', async () => {
  const { requireCandidate } = await import('../scripts/dsh-release.mjs');
  const input = { ...current(), source: '10/1' };
  const failed = { ...newer, conclusion: 'failure' };
  let reads = 0;
  const api = { runs: async () => [failed, source], report: async run => {
    if (run === failed && ++reads === 1) throw Error('storage unavailable');
    return report(input, run);
  } };
  assert.equal((await requireCandidate(input, api)).source, '10/1');
  assert.equal(reads, 3); // transient error, retry and final metadata pass
  api.report = async run => run === failed ? { status: 'success' } : report();
  await assert.rejects(requireCandidate(input, api), /runs\/41\/attempts\/1/);
});

test('a completed dispatch covering the old plan starts a whole second run when npm grows', async () => {
  const { preflight } = await import('../scripts/dsh-release.mjs');
  const latest = current([rc]);
  const jobs = [], runs = [];
  let reads = 0;
  const result = await preflight({
    dispatch: async () => {
      const id = 50 + runs.length;
      runs.unshift({ ...newer, id, event: 'workflow_dispatch' });
      return id;
    },
    run: async () => runs[0],
    runs: async () => runs,
    report: async run => {
      const data = report(run.id === 50 ? current() : latest, run);
      jobs[run.id - 50] = data.reports.length;
      return data;
    },
  }, async () => ++reads === 1 ? current() : latest);
  assert.deepEqual(jobs, [testedHosts.length * 2, (testedHosts.length + 1) * 2]);
  assert.match(result.url, /runs\/51\/attempts\/1$/);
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
  const completed = { ...source, updated_at: '2026-01-02T00:00:00Z' };
  assert.equal((await findCandidate(current(), { runs: async () => [newer, completed], report: async r =>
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

for (const timing of ['row download', 'older summary download', 'new attempt']) {
  test('final verification notices a new failure during ' + timing, async () => {
    const { requireCandidate } = await import('../scripts/dsh-release.mjs');
    const input = { ...current(), source: '10/1' };
    const active = { ...newer, status: 'in_progress', conclusion: null };
    const bad = report(input, active);
    bad.reports[1].results[0].ok = false;
    let changed = false;
    const api = {
      runs: async () => [source, timing === 'new attempt' && changed ? { ...active, run_attempt: 2 } : active],
      attempt: async () => active,
      report: async run => {
        if (run.id === source.id) {
          if (timing !== 'row download') changed = true;
          return report();
        }
        if (timing === 'new attempt' && run.run_attempt === 2) {
          const failed = report(input, run);
          failed.legacy[0].ok = false;
          return failed;
        }
        return timing === 'older summary download' && changed ? bad : null;
      },
      receipts: async () => {
        const reports = bad.reports.slice(0, changed ? 2 : 1);
        if (timing === 'row download') changed = true;
        return { reports, legacy: [] };
      },
    };
    await assert.rejects(requireCandidate(input, api), /Confirmed host failure/);
    api.runs = async () => [source, active];
    api.receipts = async () => ({ reports: [], legacy: [] });
    api.report = async run => run === source ? report() : null;
    assert.equal((await requireCandidate(input, api)).source, input.source);
  });
}

test('a damaged summary never hides a confirmed failure in an individual receipt', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  const bad = report(current(), newer);
  bad.legacy[0].ok = false;
  const result = await findCandidate(current(), {
    runs: async () => [newer, source],
    report: async run => { if (run === newer) throw Error('corrupt summary'); return report(); },
    receipts: async () => ({ reports: [], legacy: bad.legacy }),
  });
  assert.equal(result.action, 'stop');
  assert.match(result.reason, /ubuntu-latest/);
});

test('one unreadable row does not abort independent modern and legacy downloads', async () => {
  const names = ['dsh-regression-row-1-0', 'dsh-legacy-1-0.2.2-rc.1-windows-latest'];
  const artifacts = names.map((name, id) => ({ name, id, workflow_run: { id: newer.id, head_sha: sha,
    repository_id: repo.id, head_repository_id: repo.id } }));
  const fetched = [];
  const api = actionsClient('', async url => {
    if (url.endsWith('/zip')) { fetched.push(url.split('/').at(-2)); throw Error('timeout'); }
    return Response.json({ artifacts, total_count: 2 });
  });
  const rows = await api.receipts(newer);
  assert.deepEqual(fetched, ['0', '1']);
  assert.equal(rows.unreadable, true);
});

test('a failed receipt takes precedence over unreadable siblings in either order', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  for (const legacy of [true, false]) for (const first of [true, false]) {
    const data = report(current(), newer);
    if (legacy) data.legacy[0].ok = false;
    else data.reports[0].results[0].ok = false;
    const reports = [data.reports[0], {}];
    const api = { runs: async () => [newer, source], report: async run => run === source ? report() : null,
      receipts: async () => ({ reports: first ? reports : reports.reverse(), legacy: data.legacy, unreadable: true }) };
    const result = await findCandidate(current(), api);
    assert.equal(result.action, 'stop');
    assert.match(result.reason, /ubuntu-latest/);
  }
});

test('isolated smart and modern runtime changes require a fresh whole report', async () => {
  const { componentPlan } = await import('../scripts/dsh-regression-runner.mjs');
  const { samePlan } = await import('../scripts/dsh-candidate.mjs');
  const input = current();
  const modern = testedHosts.at(-1), smart = '0.2.2-rc.1';
  const versions = [...Object.keys(input.scan.catalog), '0.1.5-rc.3'];
  const resolve = async (change, patch = false) => {
    const scan = { ...input.scan, loaderRanges: Object.fromEntries(versions.map(v => [v, '~1.3.0'])),
      cordisRanges: Object.fromEntries(versions.map(v => [v, v === smart ? '~4.1.0' : '~4.3.0'])) };
    return componentPlan(scan, async name => ({
      versions: Object.fromEntries((name.endsWith('/cordis-plugin-loader') ? ['1.3.0'] : name.endsWith('/cordis') ?
        ['4.0.2', '4.0.5', '4.2.0-alpha.2', '4.1.0', '4.3.0', ...(patch ? ['4.3.1'] : [])] : versions)
        .filter(v => !name.endsWith('executor-native') || v === smart)
        .map(v => [v, { name, version: v, dist: { integrity: change === name + '@' + v
          ? 'sha512-' + Buffer.alloc(64, 8).toString('base64') : integrity } }])),
    }));
  };
  input.scan = await resolve();
  const data = report(input);
  assert.equal(await decide(input, data), 'reuse');
  for (const component of [
    ...['tools', 'agent-loop', 'tool-executor-native', 'client-connection', 'api-session-controller']
      .map(p => 'dsh-' + p + '@' + smart),
    ...['llm', 'tool-registry-native', 'host-authentication-token'].map(p => 'dsh-' + p + '@' + modern),
    ...['working-directory', 'session-persistence-jsonl', 'session-environment', 'session-store',
      'session-data-persisted', 'sandbox-policy', 'session-projection', 'system-prompt', 'fs-local', 'agent']
      .map(p => 'dsh-' + p + '@' + modern),
    'dsh-session@' + smart, 'dsh-working-directory@' + smart,
    'cordis-plugin-loader@1.3.0', 'cordis@4.1.0', 'cordis@4.3.0',
  ]) {
    const changed = { ...input, scan: await resolve('@deepseek-ai/' + component) };
    assert.equal(samePlan(input, changed), false, component);
    assert.equal(await decide(changed, data), 'retest', component);
  }
  assert.equal(await decide({ ...input, scan: await resolve(null, true) }, data), 'retest');
});

test('catalog review survives a channel update but never certifies a split observation', async () => {
  const { knownHosts, monitorRechecks } = await import('../scripts/dsh-release.mjs');
  const version = testedHosts[0];
  const ciRun = { ...source, head_sha: 'e'.repeat(40), id: 8, updated_at: '2026-01-02T00:00:00Z' };
  const ci = report(current(), ciRun);
  ci.run.sha = ciRun.head_sha;
  ci.hosts[0].integrity = 'sha512-' + Buffer.alloc(64, 2).toString('base64');
  const published = { ...candidate, dist: { integrity } };
  const both = { latest: published, next: published };
  function poll(n, previous, packages = both, omit = false, rechecks = []) {
    const run = { id: String(n), mode: 'monitor', attempt: '1', number: n, sha };
    const plan = regression.planRun({ ...current(), run, previous, packages, rechecks });
    const rows = plan.rows.map(row => ({ row, node: '24.24.0', content: 'b'.repeat(64), components: componentsFor(row),
      installedComponents: row.componentDigests, results: row.groups.map(group => ({ group, ok: true, names: cases[group] })) }));
    if (omit) rows.splice(rows.findIndex(r => r.row.version === version && r.row.labels.includes('latest')), 1);
    return regression.summarize(plan, rows, packages);
  }
  const observed = id => ({ ...newer, id: Number(id), run_number: Number(id), path: '.github/workflows/dsh-monitor.yml',
    event: 'schedule', run_started_at: '2026-01-03T00:00:00Z' });
  const api = state => ({ mainRuns: async () => [ciRun, observed(state.run.id)], attempt: async id => observed(id),
    report: async r => r === ciRun ? ci : { schema: 2, writer: state.run.id, regression: state } });
  const first = poll(41);
  assert.equal((await knownHosts(sha, api(first)))[version], integrity);
  for (const label of ['latest', 'next']) {
    const packages = { ...both, [label]: { ...published, version: '0.2.997' } };
    const updated = poll(42, first, packages);
    assert.equal(updated.outcomes.length, 20);
    const quiet = poll(43, updated, packages);
    assert.equal(quiet.outcomes.length, 0);
    assert.equal((await knownHosts(sha, api(quiet)))[version], integrity);
    const expired = { ...api(quiet), attempt: async () => { throw Error('review unavailable'); } };
    await assert.rejects(knownHosts(sha, expired));
    assert.deepEqual(await monitorRechecks(sha, current().scan, quiet, expired), [version]);
  }
  const split = poll(45, poll(44, null, both, true));
  assert.equal(split.outcomes.length, 1);
  assert.equal(split.ok, true);
  await assert.rejects(knownHosts(sha, api(split)), /Conflicting/);
  const due = await monitorRechecks(sha, current().scan, split, api(split));
  assert.deepEqual(due, [version]);
  const verified = poll(46, split, both, false, due);
  assert.equal(verified.outcomes.length, 4);
  assert.equal((await knownHosts(sha, api(verified)))[version], integrity);
  assert.deepEqual(await monitorRechecks(sha, current().scan, verified, api(verified)), []);
  ciRun.updated_at = '2026-01-04T00:00:00Z';
  await assert.rejects(knownHosts(sha, api(verified)), /Conflicting/);
  assert.deepEqual(await monitorRechecks(sha, current().scan, verified, api(verified)), [version]);
});

test('preparation rechecks a partial run before dispatching replacement work', async () => {
  const { preflight } = await import('../scripts/dsh-release.mjs');
  const active = { ...newer, status: 'in_progress', conclusion: null };
  const bad = report(current(), active);
  bad.reports[1].results[0].ok = false;
  let visible = false, dispatched = false;
  const api = {
    runs: async () => [active, source],
    report: async run => run === source ? report() : null,
    receipts: async () => {
      const reports = bad.reports.slice(0, visible ? 2 : 1);
      visible = true;
      return { reports, legacy: [] };
    },
    dispatch: async () => { dispatched = true; throw Error('unexpected dispatch'); },
  };
  await assert.rejects(preflight(api, async () => current()), /Confirmed host failure/);
  assert.equal(dispatched, false);
});

for (const kind of ['modern', 'legacy', 'summary', 'new attempt', 'unchanged']) {
  test('recheck after repeated obsolete download errors: ' + kind, async () => {
    const { requireCandidate } = await import('../scripts/dsh-release.mjs');
    const input = { ...current(), source: '10/1' };
    const old = { ...source, id: 7, run_number: 3, updated_at: '2025-12-28T00:00:00Z',
      run_started_at: '2025-12-27T00:00:00Z' };
    const active = { ...newer, status: 'in_progress', conclusion: null };
    const bad = report(input, active);
    bad.reports[1].results[0].ok = false;
    bad.legacy[0].ok = false;
    bad.status = 'failure';
    let scans = 0, visible = false;
    const api = {
      runs: async () => {
        scans++;
        return [old, source, visible && kind === 'new attempt' ? { ...active, run_attempt: 2 } : active];
      },
      attempt: async () => active,
      report: async run => {
        if (run === source) return report();
        if (run === old) {
          if (scans === 2) visible = true;
          throw Error('older ZIP unavailable');
        }
        if (run.run_attempt === 2) {
          const failed = report(input, run);
          failed.legacy[0].ok = false;
          return failed;
        }
        return visible && kind === 'summary' ? bad : null;
      },
      receipts: async () => ({ reports: bad.reports.slice(0, visible && kind === 'modern' ? 2 : 1),
        legacy: visible && kind === 'legacy' ? bad.legacy : [] }),
    };
    if (kind === 'unchanged') assert.equal((await requireCandidate(input, api)).source, input.source);
    else await assert.rejects(requireCandidate(input, api), /Confirmed host failure/);
  });
}

test('a floating loader patch changes JSON evidence without changing the host', async t => {
  const original = process.env;
  process.env = { ...original, GITHUB_ACTIONS: 'false' };
  t.after(() => { process.env = original; });
  const { componentPlan } = await import('../scripts/dsh-regression-runner.mjs');
  const { finalCheck } = await import('../scripts/dsh-release.mjs');
  const input = current();
  const versions = Object.keys(input.scan.catalog);
  const loader = '@deepseek-ai/cordis-plugin-loader';
  const scan = planHosts({ name, 'dist-tags': { latest: versions[0] },
    versions: Object.fromEntries(versions.map(v => [v, { ...fixtureComponent(name, v),
      dependencies: { '@deepseek-ai/cordis': '~4.1.0', [loader]: '~1.3.0' } }])) }, candidate);
  const resolve = patches => componentPlan(scan, async n => {
    const available = n === loader ? patches : [...versions, '0.1.5-rc.3', '4.0.2', '4.0.5', '4.1.0', '4.2.0-alpha.2'];
    return { versions: Object.fromEntries(available.map(v => [v, fixtureComponent(n, v)])) };
  });
  input.scan = await resolve(['1.3.0']);
  const data = report(input);
  const upgraded = await resolve(['1.3.0', '1.3.1', '1.4.0']);
  assert.equal(await decide({ ...input, scan: upgraded }, data), 'retest');
  for (const h of upgraded.hosts) {
    assert.equal(!!h.componentDigests[loader + '@1.3.1'], h.groups.includes('json'));
  }
  await assert.rejects(resolve(['1.4.0']), /loader/i);
  await assert.rejects(finalCheck({ runs: async () => [source], report: async () => data },
    async () => ({ ...input, source: '10/1' }), async () => upgraded), /plan changed/);
});

test('JSON evidence must include the installed loader case', async () => {
  const input = current(), data = report(input);
  const group = data.reports.flatMap(r => r.results).find(g => g.group === 'json');
  group.names = [...group.names.filter(n => !n.includes('installed Cordis loader')), 'another test'];
  assert.equal(await decide(input, data), 'retest');
});

test('an unrelated published failure cannot invalidate or prevent a complete catalog review', async () => {
  const { knownHosts, monitorRechecks } = await import('../scripts/dsh-release.mjs');
  const version = testedHosts[0];
  const prior = { ...source, head_sha: 'e'.repeat(40), id: 8, updated_at: '2026-01-02T00:00:00Z' };
  const ci = report(current(), prior);
  ci.run.sha = prior.head_sha;
  ci.hosts[0].integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
  const pkg = { ...candidate, dist: { integrity } };
  const observed = id => ({ ...newer, id: Number(id), run_number: Number(id), path: '.github/workflows/dsh-monitor.yml',
    event: 'schedule', run_started_at: '2026-01-03T00:00:00Z' });
  function poll(n, previous, failure, rechecks) {
    const run = { id: String(n), mode: 'monitor', attempt: '1', number: n, sha };
    const packages = { latest: n === 40 ? pkg : { ...pkg, version: '0.2.999' }, next: pkg };
    const plan = regression.planRun({ ...current(), run, previous, packages, rechecks });
    const rows = plan.rows.map(row => ({ row, node: '24.24.0', content: 'b'.repeat(64), components: componentsFor(row),
      installedComponents: row.componentDigests, results: row.groups.map(group => ({ group, ok: true, names: cases[group] })) }));
    if (failure) rows.find(r => r.row.version === failure && r.row.labels.includes('latest') &&
      r.row.os === 'windows-latest').results[0].ok = false;
    return regression.summarize(plan, rows, packages, failure ? 'failure' : 'success');
  }
  const api = state => ({ mainRuns: async () => [prior, observed(state.run.id)], attempt: async id => observed(id),
    report: async r => r === prior ? ci : { schema: 2, writer: state.run.id, regression: state } });
  const initial = poll(40);
  const other = testedHosts.at(-1);
  const changed = poll(41, initial, other);
  for (const state of [changed, poll(42, changed, other), poll(43, changed, other, [version])]) {
    assert.equal(state.ok, false);
    assert.equal(state.faults.length, 1);
    assert.equal((await knownHosts(sha, api(state)))[version], integrity);
    assert.deepEqual(await monitorRechecks(sha, current().scan, state, api(state)), []);
  }
  const same = poll(44, initial, version);
  await assert.rejects(knownHosts(sha, api(same)), /Conflicting/);
  assert.deepEqual(await monitorRechecks(sha, current().scan, same, api(same)), [version]);
});

test('an unavailable unpinned summary still allows a full retest after checking fresh receipts', async () => {
  const { findCandidate } = await import('../scripts/dsh-release.mjs');
  let reads = 0;
  const failed = report();
  failed.reports[1].results[0].ok = false;
  const api = { runs: async () => [source],
    report: async () => { throw Error('unavailable ZIP'); },
    receipts: async () => { reads++; return { reports: [], legacy: [] }; } };
  assert.equal((await findCandidate(current(), api)).action, 'retest');
  assert.ok(reads > 1);
  api.receipts = async () => ({ reports: failed.reports, legacy: [] });
  assert.equal((await findCandidate(current(), api)).action, 'stop');
});

function componentFixture() {
  const versions = Object.keys(current().scan.catalog);
  const loader = '@deepseek-ai/cordis-plugin-loader';
  const cordis = '@deepseek-ai/cordis';
  const registry = { name, 'dist-tags': { latest: versions[0] },
    versions: Object.fromEntries(versions.map(v => [v, { ...fixtureComponent(name, v),
      dependencies: { [cordis]: '~4.1.0', [loader]: '~1.3.0' } }])) };
  const index = (n, available, latest = available[0]) => ({ name: n, 'dist-tags': { latest },
    versions: Object.fromEntries(available.map(v => [v, fixtureComponent(n, v)])) });
  const read = n => n === name ? registry : n === loader ? index(n, ['1.3.0']) :
    index(n, [...versions, '0.1.5-rc.3', '4.0.2', '4.0.5', '4.1.0', '4.2.0-alpha.2']);
  return { loader, cordis, registry, index, read, scan: planHosts(registry, candidate) };
}

async function uploadFixture(t, fixture = componentFixture()) {
  const { componentPlan } = await import('../scripts/dsh-regression-runner.mjs');
  const { finalCheck } = await import('../scripts/dsh-release.mjs');
  const input = { ...current(), scan: await componentPlan(fixture.scan, fixture.read), source: '10/1' };
  const original = process.env, request = globalThis.fetch;
  t.after(() => { process.env = original; globalThis.fetch = request; });
  process.env = { ...original, GITHUB_ACTIONS: 'true', GITHUB_RUN_ATTEMPT: '1', DSH_SOURCE: input.source,
    GITHUB_REPOSITORY: repo.full_name, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v' + candidate.version,
    REVIEWED_TGZ: 'mock' };
  const active = { ...newer, status: 'in_progress', conclusion: null };
  const bad = report(input, active).reports[1];
  bad.results[0].ok = false;
  const api = { runs: async () => [active, source], tag: async () => sha,
    report: async r => r === source ? report(input) : null,
    receipts: async () => ({ reports: [], legacy: [] }) };
  return { ...fixture, api, bad, run: () => finalCheck(api, async () => input) };
}

for (const change of ['host', 'loader', 'tag', 'unchanged']) {
  test('upload checks evidence after registry retries: ' + change, async t => {
    const { api, bad, read, loader, run } = await uploadFixture(t);
    let retry = false;
    globalThis.fetch = async url => {
      const n = decodeURIComponent(url.split('/').at(-1));
      if (!retry && n === (change === 'loader' ? loader : name)) {
        retry = true;
        if (change === 'tag') api.tag = async () => 'moved';
        else if (change !== 'unchanged') api.receipts = async () => ({ reports: [bad], legacy: [] });
        return new Response('', { status: 503 });
      }
      return Response.json(read(n));
    };
    if (change === 'unchanged') assert.equal(await run(), 0);
    else await assert.rejects(run(), change === 'tag' ? /tag moved/ : /Confirmed host failure/);
    assert.ok(retry);
  });
}

for (const pinned of [true, false]) {
  test('a late receipt while checking older evidence vetoes ' + (pinned ? 'reuse' : 'dispatch'), async () => {
    const { preflight, requireCandidate } = await import('../scripts/dsh-release.mjs');
    const active = { ...newer, status: 'in_progress', conclusion: null };
    const obsolete = { ...source, id: 7, run_number: 3, updated_at: '2025-12-28T00:00:00Z',
      run_started_at: '2025-12-27T00:00:00Z' };
    const bad = report(current(), active).reports[1];
    bad.results[0].ok = false;
    let rounds = 0, visible = false, dispatched = false;
    const api = {
      runs: async () => { rounds++; return pinned ? [active, source, obsolete] : [active, source]; },
      report: async run => {
        if (run === obsolete) throw Error('obsolete ZIP');
        if (run === source && rounds >= (pinned ? 3 : 2)) visible = true;
        return run === source && pinned ? report() : null;
      },
      receipts: async run => ({ reports: visible && run === active ? [bad] : [], legacy: [] }),
      dispatch: async () => { dispatched = true; throw Error('unexpected dispatch'); },
    };
    await assert.rejects(pinned ? requireCandidate({ ...current(), source: '10/1' }, api) :
      preflight(api, async () => current()), /Confirmed host failure/);
    assert.equal(dispatched, false);
  });
}

for (const [part, stable, patch] of [['loader', '1.3.0', '1.3.1'], ['cordis', '4.1.0', '4.1.1']]) {
  test('floating component follows npm promotion and rollback: ' + part, async () => {
    const { componentPlan } = await import('../scripts/dsh-regression-runner.mjs');
    const fixture = componentFixture();
    const name = fixture[part];
    const resolve = async latest => ({ ...current(), scan: await componentPlan(fixture.scan, n => n === name
      ? fixture.index(n, [...Object.keys(fixture.read(n).versions), patch, '8.0.0', patch + '-rc.1'], latest)
      : fixture.read(n)) });
    const before = await resolve(stable);
    const promoted = await resolve(patch);
    const outside = await resolve('8.0.0');
    const row = input => input.scan.hosts.find(h => h.groups.includes('json'));
    assert.equal(row(before)[part], stable);
    assert.equal(row(promoted)[part], patch);
    assert.equal(row(outside)[part], patch);
    assert.equal(await decide(promoted, report(before)), 'retest');
    assert.equal(await decide(before, report(promoted)), 'retest');
    assert.equal(await decide(before, report(before)), 'reuse');
  });

  for (const [from, to, failures] of [[stable, patch, 1], [patch, stable, 2]]) {
    test('upload refreshes ' + part + ' after root retries: ' + from + ' to ' + to, async t => {
      const fixture = componentFixture();
      let latest = from, roots = 0;
      const versions = [...Object.keys(fixture.read(fixture[part]).versions), patch];
      const read = n => n === fixture[part] ? fixture.index(n, versions, latest) : fixture.read(n);
      const { run } = await uploadFixture(t, { ...fixture, read });
      globalThis.fetch = async url => {
        const n = decodeURIComponent(url.split('/').at(-1));
        if (n === name && ++roots <= failures) {
          // Only the default component tag moves, on the last failed root read.
          if (roots === failures) latest = to;
          return new Response('', { status: 503 });
        }
        return Response.json(read(n));
      };
      await assert.rejects(run(), /DSH plan changed/);
      assert.equal(roots, failures + 1);
    });
  }

  test('upload rejects a missing or changed final dependency range: ' + part, async t => {
    const { read, registry, run, ...fixture } = await uploadFixture(t);
    globalThis.fetch = async url => Response.json(read(decodeURIComponent(url.split('/').at(-1))));
    const deps = registry.versions[testedHosts.at(-1)].dependencies;
    delete deps[fixture[part]];
    await assert.rejects(run(), /component|cordis|loader|requirements/i);
    deps[fixture[part]] = '~8.0.0';
    await assert.rejects(run(), /component|cordis|loader|requirements/i);
  });
}

test('monitor requests the executor index only for an actual user', async () => {
  const { componentPlan } = await import('../scripts/dsh-regression-runner.mjs');
  const { scan, read } = componentFixture();
  const executor = name + '-tool-executor-native';
  const registry = name + '-tool-registry-native';
  let calls = 0, fallback = false;
  const lookup = n => {
    if (n === executor) { calls++; throw Error('executor unavailable'); }
    const data = read(n);
    if (n === registry && fallback) delete data.versions[testedHosts[0]];
    return data;
  };
  const modern = await componentPlan(scan, lookup, true);
  assert.equal(calls, 0);
  assert.equal(modern.matrix.length, 20);
  await assert.rejects(componentPlan(scan, lookup), /executor unavailable/);
  fallback = true;
  await assert.rejects(componentPlan(scan, lookup, true), /executor unavailable/);
  assert.equal(calls, 2);
  await assert.rejects(componentPlan(scan, n => {
    if (n === registry) throw Error('registry unavailable');
    return read(n);
  }, true), /registry unavailable/);
});

test('late downloads invalidate the upload plan until all evidence is stable', async t => {
  const { api, read, registry, run } = await uploadFixture(t);
  let rootReads = 0;
  globalThis.fetch = async url => {
    const n = decodeURIComponent(url.split('/').at(-1));
    if (n === name && ++rootReads > 1) registry.versions[rc] = fixtureComponent(name, rc);
    return Response.json(read(n));
  };
  api.receipts = async (active, cache) => {
    // An in-flight run added a row after the npm check. Its first download
    // spanned a new host release, even though the run is still in progress.
    if (rootReads) cache.set('new-row', true);
    return { reports: [], legacy: [] };
  };
  await assert.rejects(run(), /plan changed|evidence changed/);
});
