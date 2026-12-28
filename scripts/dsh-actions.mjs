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
    attempt: (id, number) => call('actions/runs/' + id + '/attempts/' + number),
    async dispatch(sha, id) {
      const result = await call('actions/workflows/ci.yml/dispatches', {
        ref: 'main', inputs: { candidate: sha, request_id: id },
      });
      return result.workflow_run_id;
    },
    async report(run) {
      const name = 'dsh-candidate-' + run.id + '-' + run.run_attempt;
      const path = 'actions/runs/' + run.id + '/artifacts?name=' + name;
      const { artifacts } = await call(path);
      const matches = artifacts.filter(a => a.name === name && !a.expired &&
        a.workflow_run?.id === run.id && a.workflow_run.head_sha === run.head_sha &&
        a.workflow_run.repository_id === run.repository.id && a.workflow_run.head_repository_id === run.repository.id);
      if (matches.length !== 1) return null;
      const [artifact] = matches;
      try {
        const location = new URL(await call('actions/artifacts/' + artifact.id + '/zip'));
        if (location.protocol !== 'https:' || !/\.(blob\.core\.windows\.net|githubusercontent\.com|actions\.githubusercontent\.com)$/.test(location.hostname)) return null;
        // Never forward the GitHub token or print signed download locations.
        const response = await request(location, { redirect: 'error', signal: AbortSignal.timeout(45000) });
        if (!response.ok) return null;
        const zip = Buffer.from(await response.arrayBuffer());
        if ('sha256:' + createHash('sha256').update(zip).digest('hex') !== artifact.digest) return null;
        const code = [
          'import io, sys, zipfile',
          'z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
          'if z.namelist() != ["candidate.json"] or z.infolist()[0].file_size > 16*1024*1024: sys.exit(1)',
          'sys.stdout.buffer.write(z.read("candidate.json"))',
        ].join('\n');
        return JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', code], {
          input: zip, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'],
        }));
      } catch { return null; }
    },
  };
}
