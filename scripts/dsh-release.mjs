import assert from 'node:assert/strict';
import { isDeepStrictEqual as same } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { actionsClient } from './dsh-actions.mjs';
import { reviewable } from './dsh-regression.mjs';
import { confirmedFailure } from './dsh-tap.mjs';
import { decideReport, hostEvidence, prepareCandidate, repository, samePlan, trustedSource, validPlan, withdrawn } from './dsh-candidate.mjs';
import { dependencies, head, reviewedFiles } from './dsh-evidence.mjs';
import { host, npmJson } from './check-dsh-hosts.mjs';
import { groupsFor, planHosts, platforms } from './dsh-host-plan.mjs';
import { checkoutContent, componentPlan } from './dsh-regression-runner.mjs';
import { resolveComponents, retry, suiteId } from './run-dsh-regression.mjs';

const url = run => 'https://github.com/' + repository + '/actions/runs/' + run.id + '/attempts/' + run.run_attempt;
function decision(input, run, data) {
  const action = decideReport(input, run, data);
  const result = { action, sha: run.head_sha, url: url(run), source: run.id + '/' + run.run_attempt };
  if (action === 'stop') {
    const failures = [];
    for (const r of data?.reports ?? []) for (const g of r?.results ?? []) {
      if (confirmedFailure(g)) failures.push([r.row?.version, r.row?.os, g.group].join('/'));
    }
    for (const r of data?.legacy ?? []) if (r?.ok === false) failures.push(r.version + '/' + r.os);
    const absent = withdrawn(input, data);
    result.reason = (absent.length ? 'Missing DSH ' + absent.join(', ') :
      'Confirmed host failure ' + failures.join(', ')) + ' ' + result.url;
  }
  return result;
}

// A fresh observation resolves a catalog conflict only. It cannot certify
// a release and must itself agree with the independent npm read.
async function rechecked(version, monitor, ci, api) {
  const { state, run } = monitor;
  if (state.recheck || !reviewable(state, version) || state.run.id !== String(run.id) || state.run.sha !== run.head_sha ||
      state.run.attempt !== String(run.run_attempt) || state.run.number !== run.run_number) return false;
  // A quiet poll carries forward the original verification, not its date.
  const review = state.reviews?.[version];
  if (!state.ok && !review) return false;
  const proof = review?.source ?? state.slots?.['main/' + version + '/' + platforms[0]]?.source;
  if (review && (review.integrity !== state.catalog[version] || !same(review.groups, groupsFor(version)))) return false;
  if (proof?.mode !== 'monitor' || !/^[1-9]\d*$/.test(proof.id) || !/^[1-9]\d*$/.test(proof.attempt)) return false;
  const observed = proof.id === state.run.id ? run : await api.attempt(Number(proof.id), Number(proof.attempt));
  if (observed.id !== Number(proof.id) || observed.run_attempt !== Number(proof.attempt) ||
      observed.run_number !== proof.number || observed.head_sha !== proof.sha || observed.path !== run.path ||
      observed.head_branch !== 'main' || observed.repository?.id !== run.repository.id ||
      observed.head_repository?.id !== run.repository.id ||
      !(Date.parse(observed.run_started_at) > Date.parse(ci.updated_at))) return false;
  return platforms.every(os => ['main', 'latest', 'next'].every(label => {
    const slot = state.slots?.[[label, version, os].join('/')];
    const groups = label === 'main' ? groupsFor(version) : ['base'];
    if (!slot?.pass || slot.fault || slot.pass.integrity !== state.catalog[version] || !same(slot.pass.groups, groups)) return false;
    if (!review || proof.id === state.run.id) return same(slot.source, proof);
    return slot.pass.suite === review.suite && slot.source?.mode === 'monitor' &&
      (label !== 'main' || same(slot.pass.componentDigests, review.componentDigests));
  }));
}

async function retainedCatalogs(sha, api) {
  const known = {};
  let monitor, ci;
  let seenCI = false, seenMonitor = false;
  for await (const run of await api.mainRuns(sha)) {
    if (run.head_branch !== 'main' || run.repository?.full_name !== repository || !run.repository.id ||
        run.head_repository?.id !== run.repository.id) continue;
    if (run.path === '.github/workflows/dsh-monitor.yml') {
      if (seenMonitor || !['schedule', 'workflow_run', 'push', 'workflow_dispatch'].includes(run.event)) continue;
      const state = await retry(() => api.report(run), 300);
      if (state?.schema === 2 && state.writer === String(run.id) && state.regression?.run?.mode === 'monitor') {
        monitor = { run, state: state.regression };
      }
      seenMonitor = true;
      if (seenCI) break;
      continue;
    }
    if (seenCI || run.head_sha === sha || !trustedSource({ sha: run.head_sha }, run)) continue;
    const data = await retry(() => api.report(run), 300);
    if (data?.run?.mode !== 'main' || data.run.id !== String(run.id) || data.run.sha !== run.head_sha ||
        data.run.attempt !== String(run.run_attempt) || data.run.number !== run.run_number || !data.hosts?.length) continue;
    ci = run;
    for (const host of data.hosts) if (groupsFor(host.version).length) known[host.version] = host.integrity;
    seenCI = true;
    if (seenMonitor) break;
  }
  return { known, monitor, ci };
}

// If a conflict has no single-attempt review, schedule both platforms for
// this host only. Ordinary incomplete observations still retry just gaps.
export async function monitorRechecks(sha, scan, previous, api = actionsClient()) {
  if (!previous || previous.recheck) return [];
  const { known, monitor, ci } = await retainedCatalogs(sha, api);
  const due = [];
  for (const { version, integrity } of scan.hosts) {
    if (!known[version] || known[version] === integrity) continue;
    if (!monitor || !same(monitor.state.run, previous.run) || monitor.state.catalog[version] !== integrity ||
        !await rechecked(version, monitor, ci, api).catch(() => false)) due.push(version);
  }
  return due;
}

// Historical versions can veto a shrinking plan, never supply passing rows.
export async function knownHosts(sha, api = actionsClient()) {
  const { known, monitor, ci } = await retainedCatalogs(sha, api);
  for (const [version, digest] of Object.entries(monitor?.state.catalog ?? {})) {
    if (!groupsFor(version).length) continue;
    if (Object.hasOwn(known, version) && known[version] !== digest && !await rechecked(version, monitor, ci, api)) {
      throw new Error('Conflicting DSH integrity for ' + version + '. Review CI and monitor catalogs before release.');
    }
    known[version] = digest;
  }
  return known;
}

export async function candidatePlan(sha, candidate, api = actionsClient(),
  read = () => npmJson(encodeURIComponent(host)), delayMs = 2000) {
  const known = await knownHosts(sha, api);
  // Retry the actual registry read, including recovery from a truncated index.
  return retry(async () => planHosts(await read(), candidate, known), delayMs);
}

// Individual receipts can veto a candidate. They can never supply a pass.
async function earlyFailure(run, api, cache) {
  const { reports, legacy, unreadable } = await api.receipts(run, cache);
  const matches = ref => ref?.mode === 'main' && ref.sha === run.head_sha && ref.number === run.run_number &&
    ref.id === String(run.id) && ref.attempt === String(run.run_attempt);
  for (const { row, results } of reports) {
    const failed = Array.isArray(results) && results.find(g => g && confirmedFailure(g));
    if (failed && matches(row?.run) && row.target?.sha === run.head_sha && row.target.kind === 'main') {
      return [row.version, row.os, failed.group].join('/');
    }
  }
  for (const r of legacy) if (matches(r?.run) && r.ok === false && Array.isArray(r.groups)) {
    return [r.version, r.os, ...r.groups].join('/');
  }
  if (unreadable) throw new Error('Incomplete host receipts');
}

export async function findCandidate(input, api, beforeConfirm) {
  validPlan(input);
  const cache = new Map();
  const unavailable = new Set();
  // A receipt, a completed summary or a new attempt may appear while we
  // download. Recheck before reuse or dispatching a replacement run.
  for (let pass = 0; pass < 3; pass++) {
    const before = cache.size;
    const scan = { retried: false, unavailable, active: [] };
    const result = await scanCandidate(input, api, cache, scan, pass === 2);
    if (result.action === 'stop') return result;
    if (result.action === 'reuse' && !input.source) input = { ...input, source: result.source };
    if (!pass || scan.retried || before !== cache.size) continue;
    // Finish slow registry reads before the last, non-retrying confirmation.
    // Pin the whole report and keep the digest-verified ZIP cache.
    if (beforeConfirm && result.action === 'reuse') {
      await beforeConfirm();
      scan.active = [];
      const final = await scanCandidate(input, api, cache, scan, true);
      if (final.action !== 'reuse') return final;
    }
    // An in-flight run can publish rows without changing its run status
    // while older evidence is being checked. Read these last.
    for (const check of scan.active) {
      const veto = await check();
      if (veto) return veto;
    }
    // A new ZIP or a fresh download failure can make the preceding
    // registry check stale too. Re-enter the same bounded loop.
    if (!scan.retried && before === cache.size &&
        same(scan.runs, runSnapshot(input, await api.runs(input.sha)))) return result;
  }
  throw new Error('Candidate evidence changed during verification');
}

function runSnapshot(input, runs) {
  return runs.filter(run => trustedSource(input, run))
    .map(({ id, run_attempt, status, conclusion, updated_at }) => [id, run_attempt, status, conclusion, updated_at])
    .sort((a, b) => a[0] - b[0]);
}

async function scanCandidate(input, api, cache, scan, confirming) {
  const sources = (await api.runs(input.sha)).filter(run => trustedSource(input, run));
  scan.runs = runSnapshot(input, sources);
  const recent = (a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at) ||
    b.id - a.id || b.run_attempt - a.run_attempt;
  let selected;
  let resolved;
  // The runs endpoint shows only the last attempt. A cancelled retry cannot
  // hide an earlier confirmed failure, or donate rows to an incomplete run.
  while (sources.length) {
    const run = sources.sort(recent).shift();
    // The host artifact can already contain a failure while unrelated CI is
    // running. Only a completed CI may supply a pass. A reused tag has no rows.
    // Start order alone does not prove that a pass followed a failure.
    let superseded = resolved && (resolved.id === run.id && resolved.run_attempt > run.run_attempt ||
      run.status === 'completed' && Date.parse(run.updated_at) < Date.parse(resolved.run_started_at));
    const pinned = input.source && !superseded;
    let data, failure, unreadable = false;
    // A failed download consumes time without growing the cache. After
    // retries, confirm against fresh lists without retrying the same obsolete
    // attempt indefinitely. Never suppress an unresolved or changed run.
    const key = JSON.stringify([run.id, run.run_attempt, run.updated_at, run.conclusion]);
    let requested = false;
    const read = async (recheck = false) => {
      if (requested && !recheck) scan.retried = true;
      requested = true;
      let report, error;
      try { report = await api.report(run, cache); } catch (e) { error = e; }
      if (resolved && Date.parse(api.reportTime?.(report)) < Date.parse(resolved.run_started_at)) superseded = true;
      if (!superseded && api.receipts && run.path === '.github/workflows/ci.yml' &&
          (!report || hostEvidence(input, run, report) === 'retest')) {
        failure = await earlyFailure(run, api, cache);
        if (failure) return null;
      }
      if (error) throw error;
      if (pinned && !report && run.conclusion === 'failure') throw new Error('Missing failed CI report');
      return report;
    };
    try {
      if (!(confirming && superseded && scan.unavailable.has(key))) {
        // The last pass still checks individual receipts. A missing unpinned
        // report permits a full retest, never reuse on the strength of a retry.
        data = confirming ? await read() : await retry(read, 300);
      }
    } catch {
      unreadable = true;
      if (superseded) {
        scan.unavailable.add(key);
        scan.retried = true;
      }
    }
    if (!data && !unreadable && String(run.id) === input.releaseRun && input.source !== run.id + '/' + run.run_attempt) continue;
    const result = decision(input, run, data);
    if (failure) return { ...result, action: 'stop', reason: 'Confirmed host failure ' + failure + ' ' + result.url };
    // An unavailable newer failure is not evidence that the pinned pass is safe.
    if (pinned && !superseded && (unreadable || (run.conclusion === 'failure' && hostEvidence(input, run, data) === 'retest'))) {
      return { ...result, action: 'stop', reason: 'Cannot verify newer CI evidence ' + result.url };
    }
    // A newer pass resolves older failures, never a missing required version.
    // At upload, keep the original whole report even if another CI also passed.
    if (result.action === 'stop' && (!superseded || withdrawn(input, data).length)) return result;
    if (!superseded && run.status !== 'completed' && run.path === '.github/workflows/ci.yml') {
      scan.active.push(async () => {
        try {
          const latest = decision(input, run, await read(true));
          if (failure) return { ...latest, action: 'stop', reason: 'Confirmed host failure ' + failure + ' ' + latest.url };
          if (latest.action === 'stop') return latest;
        } catch {
          if (pinned) return { ...result, action: 'stop', reason: 'Cannot verify newer CI evidence ' + result.url };
        }
      });
    }
    if (!input.source || result.source === input.source) {
      const unrelated = run.conclusion === 'failure' && hostEvidence(input, run, data) === 'passed';
      if (!unrelated) selected ??= result;
      if (result.action === 'reuse') resolved ??= run;
    }
    if (run.run_attempt > 1) {
      const earlier = await api.attempt(run.id, run.run_attempt - 1);
      if (!trustedSource(input, earlier) || earlier.id !== run.id || earlier.run_attempt !== run.run_attempt - 1) {
        throw new Error('Cannot verify previous CI attempt');
      }
      sources.push(earlier);
    }
  }
  return selected ?? { action: 'retest', reason: 'No complete trusted report' };
}

export async function dispatchCandidate(input, api, deadline, { refresh, now = Date.now, sleep = delay }) {
  const id = await api.dispatch(input.sha, randomUUID());
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Missing workflow run ID');
  while (now() < deadline) {
    const run = await api.run(id);
    if (run.id !== id || !trustedSource(input, run) || run.event !== 'workflow_dispatch' || run.run_attempt !== 1) {
      throw new Error('Dispatched workflow or commit mismatch');
    }
    if (run.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error('Candidate CI ' + run.conclusion + ' ' + url(run));
      const data = await retry(() => api.report(run), 300);
      // The dispatched planner can already have seen a newer npm release.
      const inspected = await refresh();
      if (inspected.sha !== input.sha || inspected.files !== input.files) throw new Error('Candidate changed while waiting');
      validPlan(inspected);
      const result = decision(inspected, run, data);
      if (result.action === 'retest' && data?.dependencies && data.dependencies !== inspected.dependencies) {
        throw new Error('CI dependencies differ from the local installation. Reinstall with the CI npm install flags and retry. ' + url(run));
      }
      return { ...result, inspected };
    }
    await sleep(15000);
  }
  throw new Error('Candidate CI timed out');
}

export async function requireCandidate(input, api, beforeConfirm) {
  const result = await findCandidate(input, api, beforeConfirm);
  if (result.action !== 'reuse' || (input.source && input.source !== result.source)) {
    throw new Error(result.reason || 'Final host verification failed: plan or report mismatch');
  }
  return result;
}

async function inspect(api, release = false) {
  const sha = head();
  const candidate = JSON.parse(readFileSync('package.json', 'utf8'));
  const files = reviewedFiles(sha);
  if (release) await verifyTag(api, sha, candidate);
  else assert.equal(await api.main(), sha, 'Candidate must be the current main commit');
  const scan = await resolveComponents(await candidatePlan(sha, candidate, api));
  return { scan, candidate, sha, files, content: checkoutContent(candidate),
    dependencies: dependencies(), suite: suiteId(),
    ...(release && { node: process.versions.node, releaseRun: process.env.GITHUB_RUN_ID, source: process.env.DSH_SOURCE }) };
}

async function verifyTag(api, sha, candidate) {
  const env = process.env;
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_EVENT_NAME, 'push');
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1');
  assert.equal(env.GITHUB_REF, 'refs/tags/v' + candidate.version);
  assert.equal(await api.tag('v' + candidate.version), sha, 'Release tag moved');
}

export async function checkTag(input, api = actionsClient()) {
  await verifyTag(api, input.sha, input.candidate);
  const result = await findCandidate(input, api);
  if (result.action === 'stop') throw new Error(result.reason);
  const source = result.action === 'reuse' ? result.source : process.env.GITHUB_RUN_ID + '/' + process.env.GITHUB_RUN_ATTEMPT;
  appendFileSync(process.env.GITHUB_OUTPUT, 'source=' + source + '\n');
  return result.action === 'reuse' ? result.url : null;
}

async function refreshPlan({ candidate, scan }) {
  // A component tag can move during root index backoff. Retry both reads together.
  const { fresh, index } = await retry(async () => {
    const fresh = await componentPlan(scan, name => npmJson(encodeURIComponent(name)));
    const index = await npmJson(encodeURIComponent(host));
    return { fresh, index };
  });
  const latest = planHosts(index, candidate, scan.catalog);
  // The final root read must still describe the ranges we just resolved.
  const checked = new Map([...fresh.hosts, ...fresh.legacy].map(h => [h.version, h]));
  for (const h of [...latest.hosts, ...latest.legacy]) {
    const prior = checked.get(h.version);
    for (const key of ['cordis', 'loader']) {
      const ranges = key + 'Ranges';
      if (prior?.[key] && latest[ranges][h.version] !== scan[ranges][h.version]) {
        throw new Error('Changed ' + key + ' requirements for DSH ' + h.version);
      }
    }
    h.componentDigests = prior?.componentDigests;
  }
  return latest;
}

export async function finalCheck(api = actionsClient(), inspectCandidate = inspect, refresh = refreshPlan) {
  const release = process.env.GITHUB_ACTIONS === 'true';
  if (release && (!process.env.DSH_SOURCE || !process.env.REVIEWED_TGZ)) throw new Error('Missing release evidence');
  const input = await inspectCandidate(api, release);
  const result = await requireCandidate(input, api, async () => {
    const latest = { ...input, scan: await refresh(input) };
    validPlan(latest);
    if (!samePlan(input, latest)) {
      const added = latest.scan.hosts.filter(h => !input.scan.catalog[h.version]).map(h => h.version);
      throw new Error('DSH plan changed after report verification: ' + (added.join(', ') || 'check host requirements'));
    }
  });
  if (release) await verifyTag(api, input.sha, input.candidate);
  console.log('Verified candidate ' + input.sha + ' ' + result.url);
  return 0;
}

export async function preflight(api = actionsClient(), inspectCandidate = inspect) {
  const result = await prepareCandidate({
    inspect: () => inspectCandidate(api),
    lookup: input => findCandidate(input, api),
    dispatch: (input, deadline) => dispatchCandidate(input, api, deadline, { refresh: () => inspectCandidate(api) }),
  });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  preflight().catch(error => { console.error(error.message); process.exitCode = 1; });
}
