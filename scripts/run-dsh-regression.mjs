import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import spawn from 'cross-spawn';
import { connector, host, npmJson, rejects, validateConnector } from './check-dsh-hosts.mjs';
import { planHosts, integrityOf } from './dsh-host-plan.mjs';
import { planRun, published, summarize } from './dsh-regression.mjs';
import { legacyResult } from './dsh-candidate.mjs';
import { dependencies, reviewedFiles } from './dsh-evidence.mjs';
import { discovery, hostSignal, recordMonitor } from './dsh-monitor.mjs';
import { checkoutContent, componentPlan, runRow } from './dsh-regression-runner.mjs';
import { smartModeQaVersion } from './fixtures/smart-mode-package-version.mjs';

const env = process.env;
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, data) => writeFileSync(file, JSON.stringify(data));
const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + JSON.stringify(value) + '\n');
const note = lines => appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
const digest = file => 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');

export async function retry(fn, ms = 2000) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (error) {
      if (i === 2) throw error;
      await delay(ms * (i + 1));
    }
  }
}

export function resolveComponents(scan, monitor = false) {
  return retry(() => componentPlan(scan, name => npmJson(encodeURIComponent(name)), monitor));
}

async function packages(mode) {
  if (mode !== 'monitor') return {};
  const entries = await Promise.all(['latest', 'next'].map(async label => {
    try {
      const pkg = await retry(() => npmJson(connector + '/' + label));
      validateConnector(pkg);
      integrityOf(pkg);
      return [label, pkg];
    } catch { return [label, null]; }
  }));
  return Object.fromEntries(entries);
}

function npm(args) {
  const result = spawn.sync('npm', args, { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('npm ' + args[0] + ' failed');
}

function buildPr(candidate, directory) {
  const version = smartModeQaVersion(candidate.version, { pullRequest: Number(env.PR_NUMBER),
    buildNumber: Date.now(), commit: env.PR_HEAD_SHA });
  const original = readFileSync('package.json');
  try {
    save('package.json', { ...candidate, version });
    npm(['run', 'pack:reviewed', '--', directory, '--pr']);
  } finally { writeFileSync('package.json', original); }
  const archives = readdirSync(directory).filter(name => name.endsWith('.tgz'));
  assert.equal(archives.length, 1);
  return { kind: 'pr', version, file: archives[0], integrity: digest(join(directory, archives[0])) };
}

// Hash test contracts and their helpers, not unrelated checkout changes.
export function suiteId() {
  const hash = createHash('sha256');
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/dsh-regression.yml',
    'scripts/dsh-tap.mjs', 'scripts/dsh-legacy-result.mjs', 'scripts/dsh-host-plan.mjs', 'scripts/dsh-regression-runner.mjs', 'scripts/dsh-regression.mjs',
    'scripts/run-dsh-regression.mjs', 'scripts/check-dsh-hosts.mjs', 'scripts/fixtures/session-storage-worker.mjs',
    'fixtures/local-overrides-server.cjs', 'fixtures/nested-arguments.mjs', 'test/mock-public-egress.mjs',
    'test/mock-oauth-server.mjs', 'test/plugin-compatibility-host.test.mjs', 'test/session-injection-host.test.mjs',
    'test/local-overrides-host.test.mjs', 'test/tool-input-guard-host.test.mjs', 'test/live-workspace-host.test.mjs',
    'test/plugin-flow.test.mjs', 'test/session-storage.test.mjs', 'test/web-dsh-host.test.mjs']) {
    hash.update(file).update(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
  }
  return hash.digest('hex');
}

function history(run) {
  if (run.mode !== 'monitor') return null;
  const previous = read(join(env.RUNNER_TEMP, 'dsh-plan', 'previous.json'))?.regression;
  if (previous?.run?.mode === 'monitor' && previous.catalog && previous.slots &&
      Number.isSafeInteger(previous.run.number)) return previous;
  note(['No usable checkpoint. Rechecking all hosts.']);
  return null;
}

// Isolated branch CI only. Replay the published catalog immediately before
// and after RC.2, using the actual npm manifests and package digests.
export function hostWindow(index, mode) {
  if (mode !== 'main' || env.GITHUB_EVENT_NAME !== 'push') return index;
  const ref = env.GITHUB_REF;
  const before = ref === 'refs/heads/feat/dsh-host-window-base';
  if (!before && ref !== 'refs/heads/feat/dsh-host-window-prepare' &&
      ref !== 'refs/heads/feat/dsh-host-window-recheck') return index;
  const limit = index.time[before ? '0.4.0-rc.2' : '0.4.1-alpha.1'];
  const latest = before ? '0.4.0-rc.1' : '0.4.0-rc.2';
  const versions = Object.fromEntries(Object.entries(index.versions).filter(([v]) => index.time[v] < limit));
  return { ...index, versions, 'dist-tags': { latest, next: latest, alpha: '0.4.0-alpha.3' } };
}

async function prepare(directory, run) {
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && run.mode === 'main') {
    assert.equal(env.GITHUB_REF, 'refs/heads/main', 'Dispatch must use main');
    assert.equal(env.REQUESTED_SHA, run.sha, 'Dispatched commit differs from candidate');
  }
  const previous = history(run);
  const candidate = read('package.json');
  const trusted = run.mode === 'main' && (env.GITHUB_REF === 'refs/heads/main' || env.TAG_CHECK === 'true');
  const discovered = trusted ? await (await import('./dsh-release.mjs')).candidatePlan(run.sha, candidate)
    : planHosts(hostWindow(await retry(() => npmJson(encodeURIComponent(host))), run.mode), candidate, previous?.catalog);
  const channels = await packages(run.mode);
  if (run.mode === 'monitor') {
    // A transient component outage must not hide a confirmed declaration fault.
    const admission = [];
    for (const [label, manifest] of Object.entries({ main: candidate, ...channels })) {
      if (!manifest) continue;
      const target = label === 'main' ? { version: candidate.version } : published(manifest);
      for (const { version, os } of discovered.matrix) if (rejects(manifest, version).length) {
        admission.push({ key: [label, version, os].join('/'), target });
      }
    }
    if (admission.length) output('admission', admission);
  }
  const scan = await resolveComponents(discovered, run.mode === 'monitor');
  mkdirSync(directory, { recursive: true });
  const pr = run.mode === 'pr' ? buildPr(candidate, directory) : undefined;
  let rechecks = [];
  if (run.mode === 'monitor' && previous) {
    const { monitorRechecks } = await import('./dsh-release.mjs');
    try { rechecks = await monitorRechecks(run.sha, scan, previous); }
    catch { note(['Cannot inspect retained catalogs. Retry conflict review on the next poll.']); }
  }
  const plan = planRun({ scan, candidate, run, pr, previous, packages: channels, suite: suiteId(), rechecks });
  if (run.mode !== 'monitor') {
    plan.dependencies = dependencies();
    plan.node = process.versions.node;
    if (run.mode === 'main') plan.files = reviewedFiles(run.sha);
    if (env.TAG_CHECK === 'true') {
      const { checkTag } = await import('./dsh-release.mjs');
      const reused = await checkTag({ scan, sha: run.sha, candidate, suite: plan.suite, files: plan.files,
        dependencies: plan.dependencies, node: plan.node, content: checkoutContent(candidate) });
      output('reuse', Boolean(reused));
      if (reused) {
        note(['Verified complete DSH report: ' + reused]);
        return;
      }
    }
    assert.ok(plan.rows.length, 'No DSH jobs planned');
  }
  save(join(directory, 'plan.json'), plan);
  if (run.mode === 'monitor') {
    output('market', scan.hosts.map(h => h.version));
    const changed = hostSignal(discovery(plan)) !== env.PREVIOUS_SIGNAL;
    output('market_due', changed || env.MARKET_DUE === 'true');
  }
  note(['## DSH discovery', '', scan.hosts.length + ' modern versions, ' + plan.rows.length + ' jobs due.',
    'Legacy suites remain in CI: ' + scan.legacy.map(h => h.version).join(', '), '',
    ...scan.hosts.map(h => '- ' + h.version + ' (' + (h.channels.join(', ') || 'untagged') + ') · ' + h.groups.join(', ')),
    ...scan.review.map(v => '- Review separately: ' + v), ...plan.errors.map(e => '- ' + e),
    ...plan.rejected.map(r => '- Admission rejected: ' + r.key)]);
  output('pending', plan.rows.length > 0);
  output('matrix', { include: plan.rows.map(({ id, os, version, target }) => ({ id, os, version, kind: target.kind })) });
}

function execute(directory, plan) {
  const row = plan.rows[Number(env.ROW_ID)];
  assert.equal(row.suite, suiteId());
  if (plan.dependencies) {
    assert.equal(dependencies(), plan.dependencies, 'Different dependency resolution');
    assert.equal(process.versions.node, plan.node, 'Different Node runtime');
  }
  const fixture = mkdtempSync(join(env.RUNNER_TEMP, 'dsh-'));
  // Let the host resolve its own peer graph first. Installing the connector
  // alongside it can hoist a newer DSH and silently change the runtime.
  const install = ['install', '--registry=https://registry.npmjs.org', '--save-exact',
    '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=2'];
  npm([...install, '--prefix', fixture, host + '@' + row.version]);
  let archive;
  if (row.target.kind === 'npm') archive = connector + '@' + row.target.version;
  if (row.target.kind === 'pr') {
    const file = join(directory, row.target.file);
    assert.equal(digest(file), row.target.integrity);
    archive = file;
  }
  if (archive) npm([...install, '--prefix', join(fixture, 'profile'), '--legacy-peer-deps', archive]);
  const report = runRow(row, fixture);
  save(join(env.RUNNER_TEMP, 'report.json'), report);
  if (!report.results.every(r => r.ok)) process.exitCode = 1;
}

async function collect(plan) {
  const dir = join(env.RUNNER_TEMP, 'reports');
  const reports = (existsSync(dir) ? readdirSync(dir) : []).map(name => {
    try {
      const report = read(join(dir, name, 'report.json'));
      if (name === 'dsh-regression-row-' + plan.run.attempt + '-' + report.row.id) return report;
    } catch { /* An invalid artifact is missing evidence. */ }
    return null;
  });
  const result = summarize(plan, reports, await packages(plan.run.mode), env.MATRIX_STATUS);
  if (plan.run.mode !== 'monitor') {
    const legacyDir = join(env.RUNNER_TEMP, 'legacy');
    const legacy = (existsSync(legacyDir) ? readdirSync(legacyDir) : []).map(name => {
      try {
        const r = read(join(legacyDir, name, 'legacy.json'));
        if (name === 'dsh-legacy-' + plan.run.attempt + '-' + r.version + '-' + r.os) return r;
      } catch { /* A missing receipt cannot be reconstructed from the aggregate job status. */ }
      return null;
    });
    const status = legacyResult(plan, legacy);
    if (status !== 'passed' || env.VISIBILITY_STATUS !== 'success' || env.SMART_STATUS !== 'success') {
      result.errors.push('Legacy coverage ' + status);
      result.ok = false;
    }
    if (plan.run.mode === 'main' && (reviewedFiles(plan.run.sha) !== plan.files ||
        reports.some(r => r?.content !== checkoutContent(read('package.json'))) ||
        dependencies() !== plan.dependencies || suiteId() !== plan.suite || process.versions.node !== plan.node)) {
      result.errors.push('Candidate, test inputs or environment changed');
      result.ok = false;
    }
    save(join(env.RUNNER_TEMP, 'candidate.json'), { run: plan.run, reports, legacy, node: plan.node,
      status: result.ok ? 'success' : 'failure', files: plan.files, dependencies: plan.dependencies,
      suite: plan.suite, hosts: plan.hosts, legacyHosts: plan.legacy });
    note(['Legacy coverage: ' + status + ' (' + legacy.length + ' receipts).']);
  }
  note(['## DSH regression · ' + (result.ok ? 'passed' : 'incomplete or failed'),
    '', plan.run.mode === 'main' ? 'Candidate ' + plan.run.sha : 'Not release evidence.', '',
    ...result.outcomes.map(({ id, status, groups }) => {
      const r = plan.rows[id];
      return '- ' + [r.labels.join('/'), r.target.version, r.version, r.os, status, (groups ?? r.groups).join(', ')].join(' · ');
    }), ...result.errors.map(e => '- ' + e), ...result.faults.map(f => '- Open: ' + f.key + ' ' + f.groups.join(', '))]);
  return result;
}

async function main(command) {
  const run = { mode: env.MODE, id: env.GITHUB_RUN_ID, number: Number(env.GITHUB_RUN_NUMBER),
    attempt: env.GITHUB_RUN_ATTEMPT, sha: env.GITHUB_SHA };
  assert.ok(Number.isSafeInteger(run.number) && run.number > 0);
  assert.ok(['main', 'pr', 'monitor'].includes(run.mode));
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), run.sha);
  const directory = join(env.RUNNER_TEMP, 'dsh-plan');
  if (command === 'plan') return prepare(directory, run);
  if (command === 'record') {
    const previous = read(join(directory, 'previous.json'));
    const plan = env.DISCOVERED === 'success' ? read(join(directory, 'plan.json')) : null;
    if (plan) assert.deepEqual(plan.run, run);
    const regression = plan ? await collect(plan) : null;
    const state = recordMonitor({ env, directory: join(env.RUNNER_TEMP, 'observations'), previous, plan, regression });
    save(join(env.RUNNER_TEMP, 'state.json'), state);
    for (const key of ['host', 'market', 'since']) output(key, state[key]);
    output('incomplete', state.host.failed || state.market.failed || !regression?.ok);
    return;
  }
  const plan = read(join(directory, 'plan.json'));
  assert.deepEqual(plan.run, run);
  if (command === 'run') return execute(directory, plan);
  if (command === 'summary') {
    const result = await collect(plan);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  throw new Error('Expected plan, run or summary');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv[2]).catch(error => {
    note(['DSH ' + process.argv[2] + ' incomplete. No passing result.']);
    console.error(error);
    process.exitCode = 1;
  });
}
