// No npm imports here. The notification job never installs or runs market code.
const hour = 3600_000;
const monitor = 'dsh-monitor.yml';
const marker = '<!-- dsh-connector-host-alert-v1 -->';
const title = 'DSH 宿主版本或监测状态需要复核';
const bot = 'github-actions[bot]';

// Only completed observations count for throttling. A red market job can be a
// perfectly valid measurement. A skipped run, missing host result or timeout cannot.
export async function planMonitor({ github, repo, event, upstream, now = Date.now() }) {
  const fallback = event === 'workflow_run' && upstream !== 'Release';
  const actions = github.rest.actions;
  const scope = { ...repo, workflow_id: monitor };
  try {
    const scheduled = (await actions.listWorkflowRuns({
      ...scope, event: 'schedule', per_page: 1,
    })).data.workflow_runs[0];
    const baseline = scheduled?.created_at ?? (await actions.getWorkflow(scope)).data.created_at;
    const age = now - Date.parse(baseline);
    if (!Number.isFinite(age)) throw new Error('Missing trigger timestamp');
    // This health indicator describes trigger delivery only.
    const timing = event !== 'schedule' && age >= 3 * hour ? 'late' : 'ok';
    if (fallback) {
      const recent = (await actions.listWorkflowRuns({
        ...scope, branch: 'main', status: 'completed',
        created: '>=' + new Date(now - hour).toISOString(), per_page: 20,
      })).data.workflow_runs;
      for (const run of recent.slice(0, 5)) {
        if (now - Date.parse(run.created_at) >= hour) continue;
        const jobs = (await actions.listJobsForWorkflowRun({ ...repo, run_id: run.id })).data.jobs;
        if (jobs.some(job => job.name === 'hosts' && job.conclusion === 'success') &&
            jobs.filter(job => job.name.startsWith('Default dsh-market search') &&
              job.steps?.some(step => step.name === 'Check global and China catalogs using the default host filter' &&
                ['success', 'failure'].includes(step.conclusion))).length >= 2) {
          return { run: false, timing };
        }
      }
    }
    return { run: true, timing };
  } catch {
    // Do not disable real probes when the Actions history API fails.
    return { run: true, timing: 'unknown' };
  }
}

function version(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value)
      || value.length > 100) throw new Error('Invalid public version');
  return value;
}

export function hostAlerts({ snapshot, timing, result }) {
  const lines = [];
  if (timing === 'late') lines.push('GitHub 定时触发已超过 3 小时没有新记录。请核对调度历史与补跑结果。');
  else if (timing !== 'ok') lines.push('无法核对 GitHub 定时运行记录。');
  try {
    const { changes, review, local, live } = JSON.parse(snapshot);
    const facts = [];
    for (const { channel, from, to } of changes) {
      if (!['latest', 'next', 'alpha'].includes(channel)) throw new Error('Invalid channel');
      facts.push(channel + ' 与已核对基线不同，' + version(from) + ' → ' + (to === null ? '已移除' : version(to)));
    }
    for (const [label, values] of [['待跑真实宿主回归', review], ['主分支拒绝加载', local], ['npm 正式包拒绝加载', live]]) {
      if (!Array.isArray(values)) throw new Error('Invalid versions');
      const items = values.map(version);
      if (items.length) facts.push(label + ' ' + items.slice(-12).join('、') + (items.length > 12 ? ' 等共 ' + items.length + ' 项' : ''));
    }
    if (result !== 'success' && !review.length && !local.length && !live.length) throw new Error('Incomplete run');
    lines.push(...facts);
  } catch {
    lines.push('本次未获得有效宿主检查结果，请检查 npm 数据和 Actions 日志。');
  }
  return lines;
}

// Use one bot-owned issue. Repeated identical failures stay quiet. A comment
// on a change also reaches subscribers when the issue is already open.
export async function reconcileHostAlert({ github, repo, state, runId }) {
  if (!/^\d+$/.test(String(runId))) throw new Error('Invalid run ID');
  const issues = github.rest.issues;
  const lines = hostAlerts(state);
  const list = await github.paginate(issues.listForRepo, {
    ...repo, creator: bot, state: 'all', per_page: 100,
  });
  const existing = list.find(i => !i.pull_request && i.user?.login === bot && i.body?.startsWith(marker + '\n'));
  const link = '[检查记录](https://github.com/' + repo.owner + '/' + repo.repo + '/actions/runs/' + runId + ')';
  const issue = { ...repo, issue_number: existing?.number };
  if (!lines.length) {
    if (existing?.state !== 'open') return 'quiet';
    await issues.createComment({ ...issue, body: '宿主与调度检查已恢复正常。' + link });
    await issues.update({ ...issue, state: 'closed' });
    return 'closed';
  }
  const heading = marker + '\n' + lines.map(line => '- ' + line).join('\n') + '\n\n';
  if (existing?.state === 'open' && existing.body.startsWith(heading)) return 'quiet';
  const body = heading + link + '。请核对运行摘要。通道发生变化时，先确认真实宿主回归结果再更新基线。此提醒由监测工作流维护。';
  if (!existing) {
    await issues.create({ ...repo, title, body });
    return 'created';
  }
  await issues.update({ ...issue, state: 'open', body });
  await issues.createComment({ ...issue, body: '检查结果有变化。\n\n' + body.slice(marker.length + 1) });
  return 'updated';
}
