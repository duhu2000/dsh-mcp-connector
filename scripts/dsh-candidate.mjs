import { isDeepStrictEqual as same } from 'node:util';
import { planRun, summarize } from './dsh-regression.mjs';
import { legacyEvidence } from './dsh-legacy-result.mjs';
import { platforms } from './dsh-host-plan.mjs';
import { confirmedFailure } from './dsh-tap.mjs';

export const repository = 'duhu2000/dsh-mcp-connector';
const identity = ({ version, integrity, groups }) => ({ version, integrity, groups });
const requirements = scan => [...scan.hosts, ...scan.legacy].map(identity);

export function validPlan({ scan }) {
  if (scan.errors.length) throw new Error(scan.errors.join(', '));
  if (!scan.hosts.length || scan.legacy.length !== 4 || scan.matrix.length !== scan.hosts.length * platforms.length) {
    throw new Error('Incomplete DSH host plan');
  }
}

export function samePlan(a, b) {
  return a.sha === b.sha && a.files === b.files && a.dependencies === b.dependencies && a.suite === b.suite &&
    same(requirements(a.scan), requirements(b.scan));
}

export function trustedSource(input, meta) {
  if (!meta || meta.repository?.full_name !== repository || !meta.repository.id ||
      meta.head_repository?.id !== meta.repository.id || meta.head_sha !== input.sha ||
      ![meta.id, meta.run_number, meta.run_attempt].every(n => Number.isSafeInteger(n) && n > 0)) return false;
  if (meta.path === '.github/workflows/ci.yml') {
    return meta.head_branch === 'main' && ['push', 'workflow_dispatch'].includes(meta.event);
  }
  return meta.path === '.github/workflows/release.yml' && meta.event === 'push' &&
    meta.run_attempt === 1 && String(meta.id) === input.releaseRun && meta.head_branch === 'v' + input.candidate.version;
}

export function legacyResult(plan, receipts) {
  const expected = plan.legacy.flatMap(h => platforms.map(os => ({
    version: h.version, integrity: h.integrity, groups: h.groups, os, run: plan.run,
  })));
  if (expected.length !== 8 || !Array.isArray(receipts)) return 'incomplete';
  let missing = receipts.length !== expected.length;
  for (const task of expected) {
    const matches = receipts.filter(r => r && same(r.run, task.run) && r.version === task.version &&
      r.os === task.os && same(r.groups, task.groups));
    if (matches.some(r => r.ok === false)) return 'failed';
    if (matches.length !== 1 || matches[0].ok !== true || !legacyEvidence(task, matches[0])) missing = true;
  }
  return missing ? 'incomplete' : 'passed';
}

export function withdrawn(input, data) {
  const hosts = Array.isArray(data?.hosts) ? data.hosts : [];
  return hosts.filter(h => typeof h?.version === 'string' && !input.scan.catalog[h.version]).map(h => h.version);
}

// Reconstruct all expected rows from fresh metadata. No fields from a different
// report can fill gaps in this one. Moving dist-tags do not change the contract.
export function hostEvidence(input, meta, data) {
  try { validPlan(input); } catch { return 'stop'; }
  if (!trustedSource(input, meta) || !data || !Array.isArray(data.reports)) return 'retest';
  const run = { mode: 'main', sha: input.sha, id: String(meta.id), number: meta.run_number, attempt: String(meta.run_attempt) };
  if (!same(run, data.run)) return 'retest';
  const { scan, candidate, suite, files, dependencies } = input;
  if (data.files !== files || !files || !dependencies || !suite) return 'retest';
  // A confirmed failure for this commit is not a cache miss, even after a new host appears.
  const failed = data.reports.some(r => r && same(r.row?.run, run) && r.row.target?.sha === input.sha &&
    Array.isArray(r.results) && r.results.some(confirmedFailure));
  const plan = planRun({ scan, candidate, run, suite });
  const legacy = legacyResult(plan, data.legacy);
  if (failed || legacy === 'failed') return 'stop';
  if (withdrawn(input, data).length) return 'stop';
  if (data.suite !== suite || data.dependencies !== dependencies || legacy !== 'passed' ||
      !Array.isArray(data.hosts) || !Array.isArray(data.legacyHosts) ||
      !same([...data.hosts, ...data.legacyHosts].map(h => h && identity(h)), requirements(scan))) return 'retest';
  const content = input.content ?? data.reports[0]?.content;
  if (!content || data.reports.some(r => r?.content !== content)) return 'retest';
  if (data.status !== 'success' || typeof data.node !== 'string' || !/^24\.\d+\.\d+$/.test(data.node) ||
      input.node && input.node !== data.node || data.reports.some(r => r?.node !== data.node)) return 'retest';
  return summarize(plan, data.reports, {}, data.status).ok ? 'passed' : 'retest';
}

export function decideReport(input, meta, data) {
  const evidence = hostEvidence(input, meta, data);
  if (evidence !== 'passed') return evidence;
  const currentRelease = String(meta.id) === input.releaseRun && meta.status === 'in_progress';
  return currentRelease || (meta.status === 'completed' && meta.conclusion === 'success') ? 'reuse' : 'retest';
}

export async function prepareCandidate({ inspect, lookup, dispatch, deadline = Date.now() + 60 * 60 * 1000 }) {
  let requested = false;
  for (;;) {
    if (Date.now() >= deadline) throw new Error('Candidate verification timed out');
    const input = await inspect();
    validPlan(input);
    let result = await lookup(input);
    if (result.action === 'retest') {
      requested = true;
      result = await dispatch(input, deadline);
    }
    if (result.action === 'stop' || result.sha !== input.sha) {
      throw new Error('Candidate verification failed: ' + (result.reason || result.action));
    }
    const final = result.inspected ?? await inspect();
    validPlan(final);
    if (final.sha !== input.sha || final.files !== input.files) throw new Error('Candidate changed while waiting');
    const absent = withdrawn(final, input.scan);
    if (absent.length) throw new Error('Missing DSH ' + absent.join(', '));
    if (!samePlan(input, final) && !(result.inspected && result.action === 'reuse')) continue;
    if (result.action !== 'reuse' || !result.url) throw new Error('Incomplete candidate report');
    const verified = await lookup({ ...final, source: result.source });
    if (verified.action !== 'reuse' || verified.url !== result.url || verified.sha !== final.sha) {
      throw new Error(verified.reason || 'Candidate report changed while waiting');
    }
    if (Date.now() >= deadline) throw new Error('Candidate verification timed out');
    return { sha: final.sha, url: result.url, requested, hosts: final.scan.hosts.map(h => h.version), platforms };
  }
}
