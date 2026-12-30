import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import spawn from 'cross-spawn';

export const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const hash = value => createHash('sha256').update(value).digest('hex');

export function dependencies() {
  const { packages } = JSON.parse(readFileSync('node_modules/.package-lock.json', 'utf8'));
  const locked = Object.keys(packages).sort().map(path => {
    const { version, integrity } = packages[path];
    assert.ok(version && integrity, 'Unidentified test dependency ' + path);
    return [path, version, integrity];
  });
  assert.ok(locked.length, 'Missing test dependencies');
  return hash(JSON.stringify(locked));
}

export function reviewedFiles(sha) {
  assert.equal(head(), sha, 'Wrong checkout');
  try { execFileSync('git', ['diff', '--quiet', 'HEAD', '--', '.']); }
  catch { throw new Error('Candidate must be a clean checkout of the exact commit'); }
  const directory = mkdtempSync(join(tmpdir(), 'dsh-review-'));
  try {
    const env = { ...process.env, DSH_PACKAGE_PROOF: '1' };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    const result = spawn.sync('npm', ['run', 'pack:reviewed', '--', directory], {
      env, encoding: 'utf8', timeout: 120000,
    });
    const proof = /^DSH package contents ([0-9a-f]{64})\r?$/m.exec(result.stdout ?? '');
    if (result.status !== 0 || !proof) throw new Error('Package review failed. Check npm run pack:reviewed.');
    if (process.env.REVIEWED_TGZ) {
      const files = readdirSync(directory);
      assert.equal(files.length, 1);
      assert.equal(hash(readFileSync(process.env.REVIEWED_TGZ)), hash(readFileSync(join(directory, files[0]))),
        'Publish archive no longer matches the reviewed package');
    }
    return proof[1];
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
