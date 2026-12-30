import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { repository } from './dsh-candidate.mjs';

function accessToken() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) return token;
  if (process.env.GITHUB_ACTIONS) throw new Error('Missing Actions read token');
  try {
    const credential = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\npath=' + repository + '.git\n\n',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
      stdio: ['pipe', 'pipe', 'ignore'], encoding: 'utf8', timeout: 10000,
    });
    return credential.match(/^password=(.+)$/m)?.[1];
  } catch { return undefined; }
}

export function actionsClient(token = accessToken(), request = fetch) {
  const times = new WeakMap();
  async function call(path, body) {
    if (body && !token) throw new Error('Set GH_TOKEN with permission to run CI');
    const response = await request('https://api.github.com/repos/' + repository + '/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
        ...(token && { Authorization: 'Bearer ' + token }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    if (response.status === 302 && path.endsWith('/zip')) return response.headers.get('location');
    if (!response.ok) throw new Error('GitHub ' + path + ' returned ' + response.status);
    return response.json();
  }
  return {
    main: async () => (await call('git/ref/heads/main')).object.sha,
    async tag(tag) {
      let { object } = await call('git/ref/tags/' + encodeURIComponent(tag));
      while (object.type === 'tag') object = (await call('git/tags/' + object.sha)).object;
      if (object.type !== 'commit') throw new Error('Missing tag commit');
      return object.sha;
    },
    async runs(sha) {
      const runs = [];
      for (let page = 1; ; page++) {
        const data = await call('actions/runs?head_sha=' + sha + '&per_page=100&page=' + page);
        runs.push(...data.workflow_runs);
        if (runs.length >= data.total_count) return runs;
        if (!data.workflow_runs.length || page >= 10) throw new Error('Incomplete workflow history');
      }
    },
    run: id => call('actions/runs/' + id),
    async *mainRuns(sha) {
      // Artifact IDs and page order can disagree with upload time. Compare each
      // source across all pages before a consumer can stop at its first match.
      const checkpoints = new Map(), candidates = new Map();
      for (let page = 1; ; page++) {
        const data = await call('actions/artifacts?per_page=100&page=' + page);
        for (const a of data.artifacts) {
          const ref = a.workflow_run;
          if (a.expired || ref?.head_branch !== 'main' || !Number.isSafeInteger(ref.id) ||
              ref.repository_id !== ref.head_repository_id) continue;
          const monitor = a.name === 'dsh-monitor-state-v2';
          const match = /^dsh-candidate-(\d+)-([1-9]\d*)$/.exec(a.name);
          if (!monitor && (ref.head_sha === sha || match?.[1] !== String(ref.id))) continue;
          const created = Date.parse(a.created_at);
          if (!Number.isSafeInteger(a.id) || a.id <= 0 || !Number.isFinite(created)) {
            throw new Error('Invalid Actions artifact time or ID');
          }
          const history = monitor ? checkpoints : candidates;
          history.set(a.id, { ref, created, attempt: match?.[2] });
        }
        if (page * 100 >= data.total_count) break;
        if (!data.artifacts.length) throw new Error('Incomplete Actions artifact history');
      }

      for (const entries of [checkpoints, candidates]) {
        const history = [...entries.values()].sort((a, b) => b.created - a.created);
        for (const [i, { ref, created, attempt }] of history.entries()) {
          const run = await call('actions/runs/' + ref.id + (attempt ? '/attempts/' + attempt : ''));
          if (run.id !== ref.id || run.head_sha !== ref.head_sha || run.repository?.id !== ref.repository_id) continue;
          if (attempt) {
            if (run.path !== '.github/workflows/ci.yml' || String(run.run_attempt) !== attempt) continue;
          } else if (run.path !== '.github/workflows/dsh-monitor.yml') continue;
          if (history[i + 1]?.created === created) throw new Error('Ambiguous Actions artifact time');
          yield run;
          if (!attempt) break;
        }
      }
    },
    attempt: (id, number) => call('actions/runs/' + id + '/attempts/' + number),
    async dispatch(sha, id) {
      const result = await call('actions/workflows/ci.yml/dispatches', {
        ref: 'main', inputs: { candidate: sha, request_id: id },
      });
      return result.workflow_run_id;
    },
    async receipts(run, cache) {
      let unreadable = false;
      const reports = [], legacy = [];
      const row = 'dsh-regression-row-' + run.run_attempt + '-';
      const old = 'dsh-legacy-' + run.run_attempt + '-';
      for (let page = 1; ; page++) {
        const list = await call('actions/runs/' + run.id + '/artifacts?per_page=100&page=' + page).catch(() => null);
        if (!Array.isArray(list?.artifacts)) return { reports, legacy, unreadable: true };
        for (const item of list.artifacts) {
          if (item.expired || !(item.name.startsWith(row) || item.name.startsWith(old))) continue;
          const modern = item.name.startsWith(row);
          try {
            const receipt = await download(run, item, modern ? 'report.json' : 'legacy.json', cache);
            const expected = modern ? row + receipt.row.id : old + receipt.version + '-' + receipt.os;
            if (item.name !== expected) throw new Error('Mismatched host receipt');
            (modern ? reports : legacy).push(receipt);
          } catch { unreadable = true; }
        }
        if (page * 100 >= list.total_count) return { reports, legacy, unreadable };
        if (!list.artifacts.length) return { reports, legacy, unreadable: true };
      }
    },
    reportTime: data => times.get(data),
    async report(run, cache) {
      const monitor = run.path === '.github/workflows/dsh-monitor.yml';
      const name = monitor ? 'dsh-monitor-state-v2' : 'dsh-candidate-' + run.id + '-' + run.run_attempt;
      const path = 'actions/runs/' + run.id + '/artifacts?name=' + name;
      const { artifacts } = await call(path);
      const matches = artifacts.filter(a => a.name === name && !a.expired &&
        a.workflow_run?.id === run.id && a.workflow_run.head_sha === run.head_sha &&
        a.workflow_run.repository_id === run.repository.id && a.workflow_run.head_repository_id === run.repository.id);
      if (!artifacts.some(a => a.name === name && !a.expired)) return null;
      const unreadable = new Error('Unreadable DSH report ' + run.id + '/' + run.run_attempt);
      if (matches.length !== 1) throw unreadable;
      const data = await download(run, matches[0], monitor ? 'state.json' : 'candidate.json', cache);
      times.set(data, matches[0].created_at);
      return data;
    },
  };

  async function download(run, artifact, file, cache) {
    const unreadable = new Error('Unreadable DSH report ' + run.id + '/' + run.run_attempt);
    const ref = artifact.workflow_run;
    if (ref?.id !== run.id || ref.head_sha !== run.head_sha || ref.repository_id !== run.repository.id ||
        ref.head_repository_id !== run.repository.id) throw unreadable;
    // Re-list on every pass. Only immutable, digest-verified bytes from this
    // exact attempt can be reused within a single candidate lookup.
    const key = JSON.stringify([run.id, run.run_attempt, artifact.id, artifact.digest, file]);
    if (cache?.has(key)) return cache.get(key);
    try {
      const location = new URL(await call('actions/artifacts/' + artifact.id + '/zip'));
      if (location.protocol !== 'https:' || !/\.(blob\.core\.windows\.net|githubusercontent\.com|actions\.githubusercontent\.com)$/.test(location.hostname)) throw unreadable;
      // Never forward the GitHub token or print signed download locations.
      const response = await request(location, { redirect: 'error', signal: AbortSignal.timeout(45000) });
      if (!response.ok) throw unreadable;
      const zip = Buffer.from(await response.arrayBuffer());
      if ('sha256:' + createHash('sha256').update(zip).digest('hex') !== artifact.digest) throw unreadable;
      const code = [
        'import io, sys, zipfile',
        'z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
        'name = "' + file + '"',
        'if z.namelist() != [name] or z.infolist()[0].file_size > 16*1024*1024: sys.exit(1)',
        'sys.stdout.buffer.write(z.read(name))',
      ].join('\n');
      const data = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', code], {
        input: zip, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'],
      }));
      cache?.set(key, data);
      return data;
    } catch { throw unreadable; }
  }
}
