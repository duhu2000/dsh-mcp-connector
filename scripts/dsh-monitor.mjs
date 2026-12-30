// This module also runs in the notification jobs. Use only built-ins, validated
// version facts and fixed result codes; never load packages or market code there.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Minimum known releases for old checkpoint migration and withdrawal detection.
export const testedHosts = ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1'];
const regions = ['global', 'china'];
const hour = 3600_000;
const monitor = 'dsh-monitor.yml';
const bot = 'github-actions[bot]';
const artifact = 'dsh-monitor-state-v2';
const messages = {
  missing: '目录条目缺失或身份不唯一',
  invalid: '目录版本无效',
  stale: '目录版本与 npm 不一致',
  hidden: '默认兼容筛选隐藏插件',
  absent: '未在搜索首页找到插件',
  rank: '默认排名未达目标',
  incompatible: '目录版本兼容性异常',
  filter: '市场默认筛选未启用',
};

function version(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value)
      || value.length > 100) throw new Error('Invalid public version');
  return value;
}

function connectorNextFacts(tag) {
  // Checkpoints written before the connector tag probe have no such field.
  if (tag === undefined) return [];
  if (tag?.error === 'not-found') return ['最近一次插件 npm next 标签查询返回 404，请核对标签是否存在。'];
  if (tag?.error === 'unavailable') return ['无法取得有效的插件 npm next 版本声明，等待重查。'];
  if (tag?.error !== undefined || !Array.isArray(tag?.rejected)) throw new Error('Invalid connector next result');
  const release = version(tag.version);
  const hosts = tag.rejected.map(version);
  return hosts.length ? ['插件 npm next（' + release + '）不兼容的 DSH 版本为 ' +
    hosts.slice(-12).join('、') + (hosts.length > 12 ? ' 等共 ' + hosts.length + ' 项' : '')] : [];
}

function hostFacts(snapshot) {
  const { changes, review, local, live } = snapshot;
  if (!Array.isArray(changes) || changes.length > 3) throw new Error('Invalid channels');
  const facts = changes.map(({ channel, from, to }) => {
    if (!['latest', 'next', 'alpha'].includes(channel)) throw new Error('Invalid channel');
    return 'DSH ' + channel + ' 变更，' + (from === null ? '新增' : version(from)) + ' → ' + (to === null ? '已移除' : version(to));
  });
  for (const [label, values] of [['需独立复核的宿主', review], ['主分支拒绝加载', local], ['npm 正式包拒绝加载', live]]) {
    if (!Array.isArray(values)) throw new Error('Invalid versions');
    const items = values.map(version);
    if (items.length) facts.push(label + ' ' + items.slice(-12).join('、') + (items.length > 12 ? ' 等共 ' + items.length + ' 项' : ''));
  }
  for (const { key, target, groups } of snapshot.faults ?? []) {
    const [label, host, os, ...extra] = key.split('/');
    if (extra.length || !['main', 'latest', 'next'].includes(label) ||
        !['windows-latest', 'ubuntu-latest'].includes(os) || !Array.isArray(groups) || !groups.length ||
        groups.some(g => !['base', 'json', 'web', 'workspace', 'admission'].includes(g))) {
      throw new Error('Invalid regression finding');
    }
    facts.push(label + ' ' + version(target.version) + ' · DSH ' + version(host) + ' · ' + os + ' · ' + [...groups].sort().join(', '));
  }
  return facts.concat(connectorNextFacts(snapshot.connectorNext));
}

// Compare against the previous observation, not just the reviewed baseline.
// A pending version should not force a new search on every poll.
export function hostSignal(snapshot) {
  if (!snapshot) return '';
  if (snapshot.channels) {
    return createHash('sha256').update(JSON.stringify([snapshot.channels, snapshot.versions, snapshot.review])).digest('hex');
  }
  hostFacts(snapshot);
  return createHash('sha256').update(JSON.stringify([snapshot.changes, snapshot.review])).digest('hex');
}

// Only select checkpoints produced by this repository's own main workflow.
// The artifact is downloaded by the read-only planner, never by an Issue writer.
export async function findHistory({ github, repo, repositoryId, now = Date.now(),
  workflowFile = monitor, artifactName = artifact }) {
  const actions = github.rest.actions;
  const scope = { ...repo, workflow_id: workflowFile };
  let timing = 'unknown';
  const candidates = [];
  try {
    const { data: workflow } = await actions.getWorkflow(scope);
    try {
      const { data: runs } = await actions.listWorkflowRuns({ ...scope, event: 'schedule', per_page: 1 });
      const baseline = Date.parse(runs.workflow_runs[0]?.created_at ?? workflow.created_at);
      if (Number.isFinite(baseline)) timing = now - baseline >= 3 * hour ? 'late' : 'ok';
    } catch {
      // A missing schedule diagnostic must not discard a usable checkpoint.
    }
    const artifacts = await github.paginate(actions.listArtifactsForRepo, { ...repo, name: artifactName, per_page: 100 });
    const matches = artifacts.filter(a => !a.expired && a.name === artifactName &&
      a.workflow_run?.head_branch === 'main' && a.workflow_run.repository_id === repositoryId &&
      a.workflow_run.head_repository_id === repositoryId);
    // IDs identify downloads, not their order. Even consecutive uploads can
    // have decreasing IDs. The planner downloads up to three distinct runs.
    const dated = matches.filter(a => Number.isSafeInteger(a.id) && a.id > 0 &&
      Number.isSafeInteger(a.workflow_run.id) && a.workflow_run.id > 0 &&
      Date.parse(a.created_at) > 0 && Date.parse(a.created_at) <= now);
    dated.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    for (const a of dated) {
      if (candidates.some(c => c.runId === a.workflow_run.id)) continue;
      const { data: run } = await actions.getWorkflowRun({ ...repo, run_id: a.workflow_run.id });
      if (run.id === a.workflow_run.id && run.workflow_id === workflow.id && run.head_branch === 'main' &&
          ['schedule', 'workflow_run', 'push', 'workflow_dispatch'].includes(run.event)) {
        candidates.push({ id: a.id, runId: run.id, createdAt: Date.parse(a.created_at),
          ...(run.run_attempt && { attempt: String(run.run_attempt) }) });
        if (candidates.length === 3) break;
      }
    }
    return { timing, candidates, unavailable: dated.length !== matches.length };
  } catch {
    return { timing, candidates, unavailable: true };
  }
}

// Older v2 checkpoints included informational results in the fault list.
// Preserve real findings and reject any other unrecognized codes.
function marketFaults(codes) {
  if (!Array.isArray(codes)) throw new Error('Invalid market result');
  const faults = codes.filter(code => code !== 'backend' && code !== 'preview');
  if (faults.some(code => typeof code !== 'string' || !Object.hasOwn(messages, code))) {
    throw new Error('Invalid market result');
  }
  return faults;
}

function marketSlots(hosts) {
  if (!Array.isArray(hosts) || !hosts.length || new Set(hosts).size !== hosts.length) throw new Error('Invalid market hosts');
  return hosts.flatMap(host => regions.map(region => version(host) + '/' + region));
}

export function readCheckpoint(path, now = Date.now()) {
  const state = JSON.parse(readFileSync(path, 'utf8'));
  if (state.schema !== 2 || !Number.isSafeInteger(state.since) || state.since <= 0 || state.since > now) {
    throw new Error('Invalid monitor state');
  }
  for (const entry of [state.host, state.market]) {
    if (typeof entry.failed !== 'boolean' || !Number.isSafeInteger(entry.at) ||
        (entry.at !== 0 && (entry.at < state.since || entry.at > now))) throw new Error('Invalid timestamp');
    if (!entry.at && !entry.failed) throw new Error('Missing observation');
  }
  if (state.host.at) {
    hostFacts(state.host.snapshot);
    if (state.host.at !== state.host.snapshot.at) throw new Error('Mismatched host observation');
  } else if (state.host.snapshot !== null) throw new Error('Unexpected host snapshot');
  if (state.host.partial) {
    if (!state.host.failed || !state.host.partial.connectorNext?.error ||
        !validTime(state.host.partial.at, state.since, now, state.host)) throw new Error('Invalid partial host check');
    hostFacts(state.host.partial);
  }
  // A previous matrix can lack both regions of a newly tested host. Keep
  // existing findings and timestamps, but require a complete market probe.
  if (state.host.pending) hostFacts(state.host.pending);
  const { issues, hosts = testedHosts } = state.market;
  const slots = marketSlots(hosts);
  if (!slots.some(key => Object.hasOwn(issues, key))) throw new Error('Missing market observations');
  for (const host of hosts) {
    const keys = regions.map(region => host + '/' + region);
    if (keys.every(key => !Object.hasOwn(issues, key))) {
      state.market.failed = true;
      for (const key of keys) issues[key] = [];
    }
    for (const key of keys) issues[key] = marketFaults(issues[key]);
  }
  return state;
}

// Restore whole observations, including their findings. A newer upload may
// have copied an older observation when it skipped one of the two probes.
function restoreHistory({ core, history, directory, downloads, now }) {
  const readable = [];
  for (const [index, candidate] of history.candidates.entries()) {
    const { runId, id, createdAt } = candidate;
    const label = 'run=' + runId + ' artifact=' + id + ' created=' + new Date(createdAt).toISOString();
    try {
      // Do not use a file left on disk by a failed download or digest check.
      if (downloads[index] !== 'success') throw new Error('Download failed');
      // GitHub timestamps have second precision. An upload cannot contain
      // an observation made after it was produced.
      const state = readCheckpoint(join(directory, String(index), 'state.json'), Math.min(now, createdAt + 999));
      if (state.regression && (state.writer ?? state.regression.run?.id) !== String(runId)) {
        state.regression.recheck = true;
        core.warning('Regression checkpoint source mismatch. Rechecking all hosts.');
      }
      if (candidate.attempt && state.regression?.run?.id === String(runId) &&
          candidate.attempt !== state.regression.run.attempt) state.regression.attemptGap = true;
      readable.push({ state, index, createdAt, label });
      core.info('Checkpoint ' + label + ' host=' + state.host.at + ' market=' + state.market.at);
    } catch {
      core.warning('Skipping unreadable checkpoint ' + label);
    }
  }
  const [latest] = readable;
  if (!latest) return {};
  const previous = { ...latest.state };
  const recheck = {};
  if (previous.regression?.recheck) recheck.host = true;
  if (history.unavailable || latest.index !== 0 || latest.createdAt === readable[1]?.createdAt) {
    core.warning('Checkpoint order or latest state uncertain. Keeping known findings and checking both.');
    recheck.host = recheck.market = true;
  }
  for (const kind of ['host', 'market']) {
    // Only a fresh observation can clear a pending retry. An old copy of
    // the same observation with failed=false is not evidence of recovery.
    const source = readable.reduce((best, row) => {
      const a = best.state[kind], b = row.state[kind];
      return b.at > a.at || (b.at === a.at && b.failed && !a.failed) ? row : best;
    });
    const current = previous[kind];
    if (source !== latest) {
      const restored = source.state[kind];
      previous.since = Math.min(previous.since, source.state.since);
      previous[kind] = { ...restored, failed: current.failed || restored.failed };
      // A later incomplete search may have recorded additional problems
      // even though it could not advance the last complete observation.
      if (kind === 'market' && current.failed) {
        const hosts = [...new Set([...(restored.hosts ?? testedHosts), ...(current.hosts ?? testedHosts)])];
        if (restored.hosts || current.hosts) previous.market.hosts = hosts;
        previous.market.issues = Object.fromEntries(marketSlots(hosts).map(key =>
          [key, [...new Set([...(restored.issues[key] ?? []), ...(current.issues[key] ?? [])])].sort()]));
      }
      recheck[kind] = true;
      const reason = restored.at === current.at ? 'retry flag lost' :
        'observation regressed from ' + restored.at + ' to ' + current.at;
      core.warning(kind + ' ' + reason + '. Restoring and rechecking ' + source.label);
    }
    core.info(kind + ' checkpoint ' + source.label + ' observed=' +
      (previous[kind].at ? new Date(previous[kind].at).toISOString() : 'none'));
  }
  if (previous.regression && recheck.host) previous.regression.recheck = true;
  return { previous, recheck };
}

export function planMonitor({ previous, event, upstream, now = Date.now(), recheck = {}, log = () => {} }) {
  const force = event === 'push' || event === 'workflow_dispatch' || upstream === 'Release';
  function due(kind, hours) {
    const entry = previous?.[kind];
    const reason = !entry?.at ? 'missing observation' : recheck[kind] ? 'history recovery'
      : entry.failed ? 'retry pending' : force ? 'forced by ' + (upstream || event)
      : kind === 'host' && event === 'schedule' ? 'native schedule'
      : now - entry.at >= hours * hour ? 'due' : null;
    const deadline = entry?.at ? ' (due ' + new Date(entry.at + hours * hour).toISOString() + ')' : '';
    log(kind + ': ' + (reason ?? 'not due') + deadline);
    return reason !== null;
  }
  return {
    // Keep every native hourly opportunity, even when the previous probe
    // finished a few seconds after its scheduled minute.
    host: due('host', 1),
    market: due('market', 6),
    signal: hostSignal(previous?.host.discovery ?? previous?.host.partial ?? previous?.host.snapshot),
  };
}

function validTime(at, since, now, previous) {
  return Number.isSafeInteger(at) && at >= since && at >= (previous?.at ?? 0) && at <= now;
}

export function discovery(plan) {
  return { channels: plan.hostChannels, versions: plan.hosts.map(h => h.version), review: plan.review };
}

export function regressionEntry(plan, state, previous, now = Date.now()) {
  if (!isDeepStrictEqual(state.run, plan.run) || state.run.mode !== 'monitor' || now < (previous?.at ?? 0)) {
    throw new Error('Unexpected regression source');
  }
  const facts = discovery(plan);
  const last = previous?.discovery ?? previous?.snapshot;
  const changes = [];
  if (last?.channels) for (const [channel, to] of Object.entries(facts.channels)) {
    const from = last.channels[channel];
    if (from !== to) changes.push({ channel, from, to });
  }
  const complete = state.outcomes.length === plan.rows.length &&
    state.outcomes.every((o, i) => o.id === i && ['passed', 'failed'].includes(o.status)) &&
    !state.errors.some(e => !['Matrix failure'].includes(e) && !e.startsWith('Unverified ')) &&
    state.errors.filter(e => e.startsWith('Unverified ')).every(e => state.faults.some(f => e === 'Unverified ' + f.key));
  const faults = state.faults.map(({ key, target, groups }) => ({ key, target: { version: target.version }, groups }));
  const snapshot = { ...facts, changes, at: now, faults, local: [], live: [],
    connectorNext: plan.channels.next ? { version: plan.channels.next.version, rejected: [] } : { error: 'unavailable' } };
  if (!complete) for (const fault of previous?.pending?.faults ?? []) {
    if (state.slots?.[fault.key]?.pass) continue;
    const current = faults.find(f => f.key === fault.key && f.target.version === fault.target.version);
    if (!current) faults.push(fault);
    else current.groups = [...new Set([...fault.groups, ...current.groups])];
  }
  hostFacts(snapshot);
  // An old success can describe current coverage but cannot prove recovery
  // from an incident announced after the last durable checkpoint.
  const checked = {};
  const coverage = {};
  for (const [key, { pass, fault, notice, source }] of Object.entries(state.slots ?? {})) {
    const [label, version] = key.split('/');
    if (!pass || fault || !plan.hosts.some(h => h.version === version && h.integrity === pass.integrity)) continue;
    if (label !== 'main' && !isDeepStrictEqual(plan.channels[label], pass.target)) continue;
    coverage[key] = pass.groups;
    if (isDeepStrictEqual(source, plan.run)) checked[key] = true;
    else if (notice) checked[key] = notice;
  }
  if (complete) return { at: now, failed: false, snapshot, coverage, checked };
  // Keep the last complete time. Clear only findings whose exact slot passed.
  let retained = previous?.snapshot ?? null;
  if (retained?.faults) {
    retained = { ...retained, faults: retained.faults.filter(({ key }) => !state.slots?.[key]?.pass) };
  }
  return { at: previous?.at ?? 0, failed: true, snapshot: retained,
    discovery: facts, pending: snapshot, partial: previous?.partial, coverage, checked };
}

export function observeHost({ previous, snapshot, result, since, now = Date.now() }) {
  try {
    const data = JSON.parse(snapshot);
    hostFacts(data);
    const tag = data.connectorNext;
    if (!tag) throw new Error('Missing connector next result');
    const rejected = data.review.length || data.local.length || data.live.length || tag.error || tag.rejected.length;
    if (!validTime(data.at, since, now, previous?.partial ?? previous) || result !== (rejected ? 'failure' : 'success')) {
      throw new Error('Incomplete host observation');
    }
    if (tag.error) {
      // Show current DSH and latest findings without advancing the complete
      // observation or clearing a previously incompatible connector tag.
      return { at: previous?.at ?? 0, failed: true, snapshot: previous?.snapshot ?? null, partial: data };
    }
    return { at: data.at, failed: false, snapshot: data };
  } catch {
    // A total outage must not discard more recent DSH or latest findings.
    if (previous?.partial) return previous;
    return { at: previous?.at ?? 0, failed: true, snapshot: previous?.snapshot ?? null };
  }
}

// An observed negative result counts. Missing data never resets the clock
// or resolves an outstanding finding in that host/region.
export function observeMarket({ previous, reports, since, now = Date.now(), hosts, run }) {
  const slots = marketSlots(hosts ?? testedHosts);
  const issues = {};
  const covered = [];
  let failed = false;
  let at = now;
  for (const key of slots) {
    const [host, region] = key.split('/');
    const report = reports[host];
    try {
      const row = report[region];
      if ((run && !isDeepStrictEqual(run, report.run)) || report.host !== host || !validTime(report.at, since, now, previous) || typeof row.complete !== 'boolean') {
        throw new Error('Invalid report');
      }
      const faults = marketFaults(row.codes);
      if (!row.complete) failed = true;
      else covered.push(key);
      const unresolved = !row.complete ? previous?.issues[key] ?? [] : [];
      issues[key] = [...new Set([...faults, ...unresolved])].sort();
      at = Math.min(at, report.at);
    } catch {
      failed = true;
      issues[key] = previous?.issues[key] ?? [];
    }
  }
  return { at: failed ? previous?.at ?? 0 : at, failed, issues, covered, ...(hosts ? { hosts } : {}) };
}

export function ageWarning(kind, entry, since, now = Date.now()) {
  const elapsed = now - (entry?.at || since);
  if (elapsed >= 24 * hour) return '重要提醒：已至少 24 小时没有有效' + (kind === 'host' ? '宿主检查' : '市场检查') + '。';
  if (kind === 'host' && elapsed >= 12 * hour) return '已至少 12 小时没有有效宿主检查。';
  return '';
}

export function alertLines(kind, entry, since, now = Date.now()) {
  const host = kind === 'host';
  const lines = [];
  if (entry.failed && !(host && entry.partial)) {
    lines.push(host ? '本次未获得有效宿主检查结果。' : '本次市场检查数据不完整，等待补查。');
  }
  const stale = ageWarning(kind, entry, since, now);
  if (stale) lines.push(stale);
  if (host) {
    if (entry.metadataOnly && entry.declarations) lines.push(...hostFacts(entry.declarations));
    if (entry.pending) lines.push(...hostFacts(entry.pending));
    if (entry.partial) {
      lines.push(...hostFacts(entry.partial));
      for (const fact of connectorNextFacts(entry.snapshot?.connectorNext)) lines.push('上次有效检查显示，' + fact);
    } else if (entry.snapshot) lines.push(...hostFacts(entry.snapshot));
  } else {
    for (const key of marketSlots(entry.hosts ?? testedHosts)) {
      const codes = marketFaults(entry.issues[key]);
      if (codes.length) lines.push('DSH ' + key + ' · ' + codes.map(code => messages[code]).join('、'));
    }
  }
  return [...new Set(lines)];
}


export function prepareMonitor({ core, savePrevious, history, directory, downloads, event, upstream, now = Date.now() }) {
  const { previous, recheck } = restoreHistory({ core, history, directory, downloads, now });
  if (!previous) core.warning('No usable checkpoint. Running both checks.');
  core.info('Native schedule delivery (3h diagnostic): ' + history.timing);
  const since = previous?.since ?? now;
  for (const kind of ['host', 'market']) {
    const gap = ageWarning(kind, previous?.[kind], since, now);
    if (gap) core.warning('补查前：' + gap);
  }
  if (previous?.regression && history.admissions?.length) {
    previous.regression.retry = Object.fromEntries(history.admissions);
    if (history.admissions.some(([key, notice]) => {
      const slot = previous.regression.slots?.[key];
      return slot?.pass && slot.notice !== notice;
    })) recheck.host = true;
  }
  const plan = planMonitor({ previous, event, upstream, now, recheck, log: message => core.info(message) });
  core.info(JSON.stringify({ host: plan.host, market: plan.market, lastHost: previous?.host.at, lastMarket: previous?.market.at }));
  // Keep the potentially large per-host checkpoint in a file, never in an environment variable.
  if (!savePrevious) core.setOutput('previous', previous ? JSON.stringify(previous) : '');
  else savePrevious(previous && (recheck.host || recheck.market) ? { ...previous, recheck } : previous ?? null);
  core.setOutput('started', String(now));
  for (const [key, value] of Object.entries(plan)) core.setOutput(key, String(value));
}

export function hostEntry(env, now = Date.now()) {
  const previous = JSON.parse(env.PREVIOUS || 'null');
  if (env.HOST_RESULT === 'skipped') return previous?.host;
  const result = observeHost({ previous: previous?.host, result: env.HOST_RESULT,
    snapshot: env.HOST_SNAPSHOT, since: Number(env.STARTED), now });
  // The previous workflow calls this entry on rollback. Declaration checks
  // have no evidence of recovery for real runtime failures.
  const last = previous?.host;
  if (last?.snapshot?.faults?.length || last?.pending?.faults?.length || previous?.regression?.faults?.length) {
    return { ...last, failed: true, metadataOnly: true, declarations: result.snapshot };
  }
  return { ...result, metadataOnly: true };
}

export function recordMonitor({ env, directory, now = Date.now(), plan, regression,
  previous = JSON.parse(env.PREVIOUS || 'null') }) {
  const started = Number(env.STARTED);
  const state = { schema: 2, since: previous?.since ?? started, host: previous?.host,
    market: previous?.market, regression: previous?.regression };
  if (env.MODE === 'monitor' && env.GITHUB_RUN_ID) state.writer = env.GITHUB_RUN_ID;
  if (plan && regression) {
    state.host = regressionEntry(plan, regression, previous?.host, now);
    state.regression = regression;
  } else if (env.MODE === 'monitor') {
    state.host = { at: 0, snapshot: null, ...previous?.host, failed: true, coverage: {} };
    // An early rejection can precede a failed component lookup. Even a
    // rollback to the previously green package needs a later observation.
    if (state.regression && env.ADMISSION) {
      const slots = { ...state.regression.slots };
      for (const { key } of JSON.parse(env.ADMISSION)) {
        if (slots[key]?.pass) delete slots[key];
      }
      state.regression = { ...state.regression, slots, ok: false };
    }
  } else state.host = hostEntry(env, now);
  if (env.MARKET_RESULT !== 'skipped' || !state.market || env.MARKET_DUE === 'true') {
    const reports = {};
    const hosts = plan?.hosts.map(h => h.version) ?? previous?.market?.hosts;
    for (const host of hosts ?? testedHosts) {
      try {
        const prefix = plan ? 'dsh-market-' + plan.run.attempt + '-' : 'dsh-market-';
        reports[host] = JSON.parse(readFileSync(join(directory, prefix + host, 'observation.json'), 'utf8'));
      } catch {
        // A failed install, timeout or missing artifact is an incomplete probe.
      }
    }
    state.market = observeMarket({ previous: previous?.market, reports, since: started, now, hosts, run: plan?.run });
  }
  if (!state.host || !state.market) throw new Error('Missing initial probe');
  for (const kind of ['host', 'market']) {
    if (state[kind].failed && (previous?.recheck?.[kind] || previous?.[kind]?.historyGap)) {
      state[kind] = { ...state[kind], historyGap: true };
    }
  }
  if (!state.regression) delete state.regression;
  return state;
}

// Separate bot-owned issues. Keep the original host marker so existing
// subscribers see the transition without a duplicate issue.
// Old bot findings can veto recovery after checkpoint loss. Never copy
// arbitrary Issue text into a new notification or treat it as a pass.
const finding = /^(?:- )?(main|latest|next) (\S+) · DSH (\S+) · ((?:windows|ubuntu)-latest) · ([a-z, ]+)$/gm;
function missingCoverage(host, entry, body, notices) {
  if (host) {
    const faults = [...entry.snapshot?.faults ?? [], ...entry.pending?.faults ?? []];
    for (const [, label, target, version, os, groups] of body.matchAll(finding)) {
      const key = [label, version, os].join('/');
      const checked = entry.coverage?.[key];
      for (const group of groups.split(', ')) {
        const verified = entry.checked?.[key];
        if (checked?.includes(group === 'admission' ? 'base' : group) &&
            (verified === true || (verified && verified === notices.get(key)))) continue;
        if (!faults.some(f => f.key === key && f.target.version === target && f.groups.includes(group))) return true;
      }
    }
  } else for (const [, version, region] of body.matchAll(/^(?:- )?DSH ([^\s/]+)\/(china|global) · /gm)) {
    const key = version + '/' + region;
    if (!(entry.hosts ?? testedHosts).includes(version) || !Object.hasOwn(entry.issues, key) ||
        !(entry.covered?.includes(key) ?? !entry.failed)) return true;
  }
  return false;
}

async function currentPackage(label) {
  const response = await fetch('https://registry.npmjs.org/dsh-mcp-connector/' + label,
    { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Cannot confirm npm channel');
  return response.json();
}

// Only add confirmed refusals. Final reconciliation owns recovery.
export async function notifyAdmission({ github, repo, rejected, runId, read = currentPackage }) {
  const faults = [];
  const checked = new Map();
  for (const { key, target } of rejected) {
    const label = key.split('/')[0];
    if (label !== 'main') {
      if (!['latest', 'next'].includes(label)) throw new Error('Invalid npm channel');
      if (!checked.has(label)) checked.set(label, await read(label).catch(() => null));
      const pkg = checked.get(label);
      if (pkg?.name !== 'dsh-mcp-connector' || pkg.version !== target.version ||
          !target.integrity || pkg.dist?.integrity !== target.integrity) continue;
      const requirements = Object.hasOwn(pkg.engines ?? {}, 'dsh') ? { 'engines.dsh': pkg.engines.dsh } :
        Object.fromEntries(Object.entries(pkg.peerDependencies ?? {}).filter(([k]) => /^@deepseek-ai\/dsh(?:-|$)/.test(k)));
      if (!isDeepStrictEqual(target.requirements, requirements)) continue;
    }
    faults.push({ key, target: { version: target.version }, groups: ['admission'] });
  }
  if (!faults.length) return 'quiet';
  const snapshot = { changes: [], review: [], local: [], live: [], faults };
  const now = Date.now();
  return reconcileAlert({ github, repo, kind: 'host', runId, since: now, now,
    entry: { admissionOnly: true, snapshot, at: now, failed: false } });
}

function pendingNotices(comments) {
  const boundary = comments.findLastIndex(c => /^(?:检查结果有变化。|宿主检查正常。|市场默认搜索检查已恢复正常。)/.test(c.body));
  return comments.slice(boundary + 1).filter(c => c.body?.startsWith('<!-- dsh-monitor-pending -->\n'));
}

// Bot-owned outstanding failures can invalidate old passes. Never pass
// Issue text to the matrix or use an Issue as positive evidence.
export async function pendingAdmissions({ github, repo }) {
  const issues = github.rest.issues;
  const list = await github.paginate(issues.listForRepo, { ...repo, creator: bot, state: 'open', per_page: 100 });
  const issue = list.find(i => !i.pull_request && i.state === 'open' && i.user?.login === bot &&
    i.body?.startsWith('<!-- dsh-connector-host-alert-v1 -->\n'));
  if (!issue) return [];
  const comments = await github.paginate(issues.listComments, { ...repo, issue_number: issue.number, per_page: 100 });
  const pending = pendingNotices(comments.filter(c => c.user?.login === bot));
  return [...faultNotices(issue, pending)];
}

function earlyNotice(body) {
  const lines = body.split('\n').filter(line => line.startsWith('- '));
  return lines.length > 0 && lines.every(line => line.endsWith(' · admission'));
}

// Match a pass to the outstanding failure it followed, including runtime
// failures whose checkpoint upload never completed.
function faultNotices(issue, pending) {
  const notices = new Map();
  for (const { body, id } of [issue, ...pending]) {
    if (!body) continue;
    const run = body.match(/\/actions\/runs\/(\d+)/)?.[1];
    for (const [line, label, , version, os] of body.matchAll(finding)) {
      const key = [label, version, os].join('/');
      if (!notices.has(key) || earlyNotice(body)) {
        notices.set(key, createHash('sha256').update([id, run, line].join('/')).digest('hex'));
      }
    }
  }
  return notices;
}

export async function reconcileAlert({ github, repo, kind, entry, since, runId, now = Date.now() }) {
  if (!/^\d+$/.test(String(runId)) || !['host', 'market'].includes(kind)) throw new Error('Invalid alert');
  const host = kind === 'host';
  const marker = host ? '<!-- dsh-connector-host-alert-v1 -->' : '<!-- dsh-connector-market-alert-v1 -->';
  const title = host ? 'DSH 宿主版本或监测状态需要复核' : 'DSH 市场默认搜索或监测状态需要复核';
  const issues = github.rest.issues;
  const lines = alertLines(kind, entry, since, now);
  if (host) lines.sort();
  const list = await github.paginate(issues.listForRepo, {
    ...repo, creator: bot, state: 'all', per_page: 100,
  });
  const existing = list.find(i => !i.pull_request && i.user?.login === bot && i.body?.startsWith(marker + '\n'));
  const link = '[检查记录](https://github.com/' + repo.owner + '/' + repo.repo + '/actions/runs/' + runId + ')';
  const issue = { ...repo, issue_number: existing?.number };
  // Leave the original incident untouched after losing history. Only send
  // validated current observations and deduplicate the pending update.
  if (entry.admissionOnly && existing?.state === 'open' &&
      lines.every(line => existing.body.split('\n').includes('- ' + line))) return 'quiet';
  // A pending comment may be the only durable copy of a failure. Only
  // consider this bot's outstanding notices after its last reconciliation.
  const comments = existing?.state === 'open' && issues.listComments
    ? (await github.paginate(issues.listComments, { ...issue, per_page: 100 })).filter(c => c.user?.login === bot) : [];
  const pending = pendingNotices(comments);
  const outstanding = [existing?.body, ...pending.map(c => c.body)].join('\n');
  const lacksEvidence = entry.admissionOnly || missingCoverage(host, entry, outstanding, host && faultNotices(existing ?? {}, pending)) ||
    entry.failed && (!entry.at || entry.historyGap) ||
    host && entry.metadataOnly && / · DSH [^\n]+ · (?:windows|ubuntu)-latest · /.test(outstanding);
  if (existing?.state === 'open' && lacksEvidence) {
    const message = '<!-- dsh-monitor-pending -->\n暂未完成复核，保留原有故障。\n' +
      lines.map(line => '- ' + line).join('\n') + '\n\n';
    // Early admission and final collection notices may alternate indefinitely.
    // The final observation can contain exactly the same refusals as the
    // early alert. Classify both sides by their facts, regardless of phase.
    const refusals = earlyNotice(message);
    const last = pending.findLast(c => earlyNotice(c.body) === refusals);
    if (last?.body?.startsWith(message)) return 'quiet';
    await issues.createComment({ ...issue, body: message + link });
    return 'pending';
  }
  if (!lines.length) {
    if (existing?.state !== 'open') return 'quiet';
    const recovery = host ? '宿主检查正常。原生定时记录单独诊断，补跑也计入有效检查。' : '市场默认搜索检查已恢复正常。';
    await issues.createComment({ ...issue, body: recovery + link });
    await issues.update({ ...issue, state: 'closed' });
    return 'closed';
  }
  const heading = marker + '\n' + lines.map(line => '- ' + line).join('\n') + '\n\n';
  if (existing?.state === 'open' && existing.body.startsWith(heading)) return 'quiet';
  const body = heading + link + '。请核对运行摘要。' +
    (host ? '通道变化时请先确认真实宿主回归结果。' : '默认搜索以实际目录为准，模拟结果仅供参考。') +
    '此提醒由监测工作流维护。';
  if (!existing) {
    await issues.create({ ...repo, title, body });
    return 'created';
  }
  // Do not announce the same addition twice when the final observation only
  // confirms what the early notification already told subscribers.
  let announced = false;
  if (host && existing.state === 'open' && lines.some(line => line.endsWith(' · admission'))) {
    const previous = existing.body.split('\n').filter(line => line.startsWith('- '));
    const current = lines.map(line => '- ' + line);
    const added = current.filter(line => !previous.includes(line));
    if (added.length && previous.every(line => current.includes(line)) && added.every(line => line.endsWith(' · admission'))) {
      const last = pending.findLast(c => earlyNotice(c.body))?.body;
      announced = last?.startsWith('<!-- dsh-monitor-pending -->\n') && added.every(line => last.split('\n').includes(line));
    }
  }
  await issues.update({ ...issue, state: 'open', body });
  if (announced) return 'updated';
  await issues.createComment({ ...issue, body: '检查结果有变化。\n\n' + body.slice(marker.length + 1) });
  return 'updated';
}
