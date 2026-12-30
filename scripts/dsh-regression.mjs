import { isDeepStrictEqual as same } from 'node:util';
import { validateConnector, rejects, requirements } from './check-dsh-hosts.mjs';
import { integrityOf, groupsFor, platforms } from './dsh-host-plan.mjs';
import { checkCases, componentsFor } from './dsh-regression-runner.mjs';
import { confirmedFailure } from './dsh-tap.mjs';

const labels = ['latest', 'next'];
const keyOf = (label, row) => [label, row.version, row.os].join('/');
const identity = ({ target, integrity, groups, suite, componentDigests }) =>
  ({ target, integrity, groups, suite, componentDigests });

function alreadyChecked(slot, row) {
  if (!slot?.pass || slot.fault || !slot.source || slot.source.mode !== 'monitor') return false;
  const { id, attempt, number, sha } = slot.source;
  if (!/^[1-9]\d*$/.test(id) || !/^[1-9]\d*$/.test(attempt) || !/^[a-f0-9]{40}$/.test(sha) ||
      !Number.isSafeInteger(number) || number <= 0 || number > row.run.number) return false;
  // A push runs full CI. For periodic discovery, keep the original main
  // observation (including its SHA); never attribute it to a later commit.
  if (row.target.kind === 'main' && slot.pass.target?.kind === 'main') {
    return slot.source.sha === slot.pass.target.sha && same(slot.pass, { ...identity(row), target: slot.pass.target });
  }
  return same(slot.pass, identity(row));
}

export function published(pkg) {
  if (!pkg) return null;
  validateConnector(pkg);
  return { kind: 'npm', version: pkg.version, integrity: integrityOf(pkg), requirements: requirements(pkg) };
}

// The checkpoint belongs only to the monitor. Never treat it as
// evidence for a full run, even when the version numbers happen to match.
export function planRun({ scan, candidate, run, packages = {}, previous, suite, pr, rechecks = [] }) {
  const monitor = run.mode === 'monitor';
  const prior = monitor ? previous : null;
  if (prior && (prior.run.number > run.number ||
      (prior.run.id === run.id && Number(prior.run.attempt) > Number(run.attempt)))) {
    throw new Error('Older monitor run cannot supersede the current checkpoint');
  }
  const slots = { ...prior?.slots };
  // A partial or recovered checkpoint may retain faults but cannot grant passes.
  const retry = prior?.retry ?? {};
  for (const [key, notice] of Object.entries(retry)) {
    // An intervening run or attempt may have seen the same incident again
    // without leaving a checkpoint or a duplicate comment. Only invalidate
    // positions still reported by the bot, not the rest of the matrix.
    const gap = prior.run.number + 1 !== run.number || run.attempt !== '1' || prior.attemptGap;
    if (slots[key]?.pass && (slots[key].notice !== notice || gap)) delete slots[key];
  }
  if (prior?.recheck) for (const [key, slot] of Object.entries(slots)) slots[key] = { fault: slot.fault };
  const errors = [...scan.errors];
  const rows = [];
  const rejected = [];
  const channels = {};
  const targets = [{ target: pr ?? { kind: 'main', version: candidate.version, sha: run.sha },
    manifest: candidate, labels: [pr ? 'pr' : 'main'] }];
  if (monitor) for (const label of labels) {
    const target = published(packages[label]);
    channels[label] = target;
    if (!target) {
      errors.push('Unavailable npm ' + label);
      continue;
    }
    const existing = targets.find(t => same(t.target, target));
    if (existing) existing.labels.push(label);
    else targets.push({ target, manifest: packages[label], labels: [label] });
  }

  for (const host of scan.matrix) for (const item of targets) {
    const { target, manifest } = item;
    const row = { ...host, target, suite, run, groups: target.kind === 'npm' ? ['base'] : host.groups };
    if (target.kind === 'npm') {
      const keys = componentsFor(row).map(part => '@deepseek-ai/dsh-' + part + '@' + row.version);
      if (row.cordis) keys.push('@deepseek-ai/cordis@' + row.cordis);
      row.componentDigests = Object.fromEntries(keys.map(key => [key, host.componentDigests[key]]));
    }
    const needed = [];
    for (const label of item.labels) {
      const key = keyOf(label, row);
      const slot = slots[key];
      if (rejects(manifest, host.version).length) {
        rejected.push({ key, target });
      } else if ((monitor && rechecks.includes(host.version)) || !alreadyChecked(slot, row)) needed.push(label);
    }
    if (needed.length) rows.push({ ...row, labels: needed, id: rows.length });
  }
  const reviews = {};
  if (monitor && !prior?.recheck) for (const h of scan.hosts) {
    const proof = prior?.reviews?.[h.version];
    if (proof && !rechecks.includes(h.version) && proof.integrity === h.integrity && proof.suite === suite &&
        same(proof.componentDigests, h.componentDigests) && same(proof.groups, h.groups)) reviews[h.version] = proof;
  }
  return { run, rows, slots, rejected, errors, channels, catalog: scan.catalog, ...(monitor && { reviews, retry }),
    hostChannels: scan.channels, hosts: scan.hosts, legacy: scan.legacy, review: scan.review, suite };
}

function verify(row, report) {
  if (!same(row, report?.row) || !Array.isArray(report.results) ||
      !/^[a-f0-9]{64}$/.test(report.content) || !report.node ||
      !same(componentsFor(row), report.components) ||
      !row.componentDigests || !same(row.componentDigests, report.installedComponents) ||
      !same(row.groups, report.results.map(item => item?.group))) return { status: 'incomplete' };
  const failed = report.results.filter(confirmedFailure);
  const incomplete = report.results.some(r => r.incomplete ||
    r.ok !== false && (r.ok !== true || !checkCases(r.group, row.version, r.names)));
  if (failed.length) return { status: 'failed', groups: failed.map(r => r.group), ...(incomplete && { incomplete }) };
  return { status: incomplete ? 'incomplete' : 'passed' };
}

// A known failure on a different host does not invalidate a full catalog
// observation here. Unknown matrix errors and missing evidence still do.
export function reviewable({ ok, errors, faults }, version) {
  if (ok) return true;
  if (!faults?.length || faults.some(f => f.key.split('/')[1] === version)) return false;
  return errors.every(e => e === 'Matrix failure' || faults.some(f => e === 'Unverified ' + f.key));
}

export function summarize(plan, reports, packages = {}, matrixStatus = 'success') {
  const { run, catalog, rows, channels, suite } = plan;
  const slots = { ...plan.slots };
  const errors = [...plan.errors];
  const outcomes = [];
  const outdated = new Set();
  const monitor = run.mode === 'monitor';
  if (monitor) for (const label of labels) {
    if (!channels[label] || !same(published(packages[label]), channels[label])) {
      outdated.add(label);
      errors.push('Recheck npm ' + label);
    }
  }
  // Only replace the previous incident after rechecking the channel identity.
  for (const { key, target } of plan.rejected) {
    if (!outdated.has(key.split('/')[0])) slots[key] = { fault: { key, target, groups: ['admission'] } };
  }
  if (matrixStatus !== 'success' && !(matrixStatus === 'skipped' && !rows.length && monitor)) {
    errors.push('Matrix ' + matrixStatus);
  }
  if (reports.length !== rows.length) errors.push('Unexpected report count');
  if (!plan.hosts.length || !rows.length && !monitor) errors.push('Empty host matrix');
  const seen = new Set();
  for (const [id, row] of rows.entries()) {
    const matches = reports.filter(report => report?.row?.id === id);
    const valid = row.id === id && same(row.run, run) && row.suite === suite && row.integrity === catalog[row.version] &&
      same(row.groups, row.target.kind === 'npm' ? ['base'] : groupsFor(row.version));
    const outcome = valid && matches.length === 1 && ['success', 'failure'].includes(matrixStatus)
      ? verify(row, matches[0]) : { status: 'incomplete' };
    outcomes.push({ id, ...outcome });
    if (outcome.incomplete) errors.push('Incomplete row ' + id);
    for (const label of row.labels) {
      const key = keyOf(label, row);
      if (seen.has(key)) errors.push('Duplicate ' + key);
      seen.add(key);
      if (outdated.has(label) || outcome.status === 'incomplete') {
        slots[key] = { fault: slots[key]?.fault };
      } else if (outcome.status === 'passed') {
        slots[key] = { pass: identity(row), source: run };
        if (monitor && plan.retry?.[key]) slots[key].notice = plan.retry[key];
      } else {
        const prior = slots[key]?.fault;
        const keep = outcome.incomplete && same(prior?.target, row.target) ? prior.groups : [];
        slots[key] = { fault: { key, target: row.target, groups: [...new Set([...keep, ...outcome.groups])] } };
      }
    }
  }
  // A failed matrix with no failed or missing row is not a complete observation.
  // Keep previous incidents until the infrastructure failure is resolved.
  if (monitor && matrixStatus === 'failure' && outcomes.every(o => o.status === 'passed')) {
    for (const row of rows) for (const label of row.labels) {
      const key = keyOf(label, row);
      slots[key] = { fault: plan.slots[key]?.fault };
      outcomes[row.id] = { id: row.id, status: 'incomplete' };
    }
  }
  // Even a zero-work poll must account for both platforms of every target.
  const expected = monitor ? ['main', ...labels] : [run.mode];
  for (const host of plan.hosts) for (const os of platforms) for (const label of expected) {
    const key = keyOf(label, { ...host, os });
    const slot = slots[key];
    if (!slot?.pass || outdated.has(label) || !same(slot.pass.groups, labels.includes(label) ? ['base'] : host.groups) ||
        slot.pass.suite !== suite || slot.pass.integrity !== host.integrity ||
        (labels.includes(label) && !same(slot.pass.target, channels[label])) ||
        (!monitor && !seen.has(key))) errors.push('Unverified ' + key);
    if (outdated.has(label)) slots[key] = { fault: slot?.fault };
  }
  const faults = Object.values(slots).flatMap(slot => slot.fault ? [slot.fault] : []);
  const ok = !errors.length && !faults.length && !plan.rejected.length && outcomes.every(o => o.status === 'passed');
  const reviews = { ...plan.reviews };
  // A catalog review survives unrelated incremental package checks. Only
  // a complete observation in this attempt may create or replace one.
  if (monitor) for (const { version, integrity, groups, componentDigests } of plan.hosts) {
    if (!reviewable({ ok, errors, faults }, version)) continue;
    const full = platforms.every(os => expected.every(label => {
      const key = [label, version, os].join('/');
      return seen.has(key) && same(slots[key]?.source, run) && slots[key].pass?.integrity === integrity;
    }));
    if (full) reviews[version] = { source: run, integrity, suite, groups, componentDigests };
  }
  return { run, catalog, slots, faults, outcomes, errors, ok, ...(monitor && { reviews }) };
}
