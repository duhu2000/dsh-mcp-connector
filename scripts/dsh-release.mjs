import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { actionsClient } from './dsh-actions.mjs';
import { confirmedFailure } from './dsh-tap.mjs';
import { decideReport, hostEvidence, prepareCandidate, repository, trustedSource, validPlan, withdrawn } from './dsh-candidate.mjs';
import { dependencies, head, reviewedFiles } from './dsh-evidence.mjs';
import { host, npmJson } from './check-dsh-hosts.mjs';
import { groupsFor, planHosts } from './dsh-host-plan.mjs';
import { checkoutContent } from './dsh-regression-runner.mjs';
import { retry, suiteId } from './run-dsh-regression.mjs';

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

// Historical versions can veto a shrinking plan, never supply passing rows.
export async function knownHosts(sha, api = actionsClient()) {
  const known = {};
  let seenCI = false, seenMonitor = false;
  for await (const run of await api.mainRuns(sha)) {
    if (run.head_branch !== 'main' || run.repository?.full_name !== repository || !run.repository.id ||
        run.head_repository?.id !== run.repository.id) continue;
    if (run.path === '.github/workflows/dsh-monitor.yml') {
      if (seenMonitor || !['schedule', 'workflow_run', 'push', 'workflow_dispatch'].includes(run.event)) continue;
      const state = await retry(() => api.report(run), 300);
      if (state?.schema === 2 && state.writer === String(run.id) && state.regression?.run?.mode === 'monitor') {
        for (const [version, integrity] of Object.entries(state.regression.catalog ?? {})) {
          if (groupsFor(version).length) known[version] = integrity;
        }
      }
      seenMonitor = true;
      if (seenCI) break;
      continue;
    }
    if (seenCI || run.head_sha === sha || !trustedSource({ sha: run.head_sha }, run)) continue;
    const data = await retry(() => api.report(run), 300);
    if (data?.run?.mode !== 'main' || data.run.id !== String(run.id) || data.run.sha !== run.head_sha ||
        data.run.attempt !== String(run.run_attempt) || data.run.number !== run.run_number || !data.hosts?.length) continue;
    for (const host of data.hosts) known[host.version] = host.integrity;
    seenCI = true;
    if (seenMonitor) break;
  }
  return known;
}

export async function candidatePlan(sha, candidate, api = actionsClient(),
  read = () => npmJson(encodeURIComponent(host)), delayMs = 2000) {
  const known = await knownHosts(sha, api);
  // Retry the actual registry read, including recovery from a truncated index.
  return retry(async () => planHosts(await read(), candidate, known), delayMs);
}

export async function findCandidate(input, api) {
  validPlan(input);
  const sources = (await api.runs(input.sha)).filter(run => trustedSource(input, run));
  const recent = (a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at) ||
    b.id - a.id || b.run_attempt - a.run_attempt;
  let selected;
  let resolved = false;
  // The runs endpoint shows only the last attempt. A cancelled retry cannot
  // hide an earlier confirmed failure, or donate rows to an incomplete run.
  while (sources.length) {
    const run = sources.sort(recent).shift();
    // The host artifact can already contain a failure while unrelated CI is
    // running. Only a completed CI may supply a pass. A reused tag has no rows.
    const pinned = input.source && !resolved;
    let data, unreadable = false;
    try {
      data = await retry(async () => {
        const report = await api.report(run);
        if (pinned && !report && run.conclusion === 'failure') throw new Error('Missing failed CI report');
        return report;
      }, 300);
    } catch {
      unreadable = true;
    }
    if (!data && !unreadable && String(run.id) === input.releaseRun && input.source !== run.id + '/' + run.run_attempt) continue;
    const result = decision(input, run, data);
    // An unavailable newer failure is not evidence that the pinned pass is safe.
    if (pinned && (unreadable || (run.conclusion === 'failure' && hostEvidence(input, run, data) === 'retest'))) {
      return { ...result, action: 'stop', reason: 'Cannot verify newer CI evidence ' + result.url };
    }
    // A newer pass resolves older failures, never a missing required version.
    // At upload, keep the original whole report even if another CI also passed.
    if (result.action === 'stop' && (!resolved || withdrawn(input, data).length)) return result;
    if (!input.source || result.source === input.source) {
      selected ??= result;
      if (result.action === 'reuse') resolved = true;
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
      return { ...decision(inspected, run, data), inspected };
    }
    await sleep(15000);
  }
  throw new Error('Candidate CI timed out');
}

export async function requireCandidate(input, api) {
  const result = await findCandidate(input, api);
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
  const scan = await candidatePlan(sha, candidate, api);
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

export async function finalCheck(api = actionsClient(), inspectCandidate = inspect) {
  const release = process.env.GITHUB_ACTIONS === 'true';
  if (release && (!process.env.DSH_SOURCE || !process.env.REVIEWED_TGZ)) throw new Error('Missing release evidence');
  const input = await inspectCandidate(api, release);
  const result = await requireCandidate(input, api);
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
