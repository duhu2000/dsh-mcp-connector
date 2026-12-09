import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkDiscoverRelease } from '../scripts/check-discover-release.mjs';

test('only propose the verified npm version without replacing a newer index', async t => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'discover-release-'));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const path = 'distribution/dsh-index/index.json';
  const index = version => JSON.stringify({ plugins: [{ name: 'dsh-mcp-connector', versions: [{ version }] }] }) + '\n';
  mkdirSync('distribution/dsh-index', { recursive: true });
  writeFileSync(path, index('0.2.5'));
  const git = (...args) => execFileSync('git', args, { stdio: 'pipe' });
  git('init', '--quiet');
  git('add', path);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'index fixture');

  const repo = { owner: 'example', repo: 'plugin' };
  const branch = 'automation/discover-index';
  async function check(tag, latest, pending) {
    writeFileSync(path, index(latest));
    const getContent = async (request) => {
      assert.deepEqual(request, { ...repo, path, ref: branch });
      if (typeof pending === 'number') throw Object.assign(new Error('GitHub ' + pending), { status: pending });
      return { data: { content: Buffer.from(index(pending)).toString('base64') } };
    };
    return checkDiscoverRelease({ rest: { repos: { getContent } } }, repo, tag, branch);
  }

  assert.equal(await check('v0.2.6', '0.2.6', 404), true);      // first PR
  assert.equal(await check('v0.2.7', '0.2.7', '0.2.6'), true);  // update the same branch
  assert.equal(await check('v0.2.6', '0.2.6', '0.2.7'), false); // newer pending PR
  assert.equal(await check('v0.2.4', '0.2.4', 404), false);      // main is already newer
  assert.equal(await check('v0.2.5', '0.2.7', 404), false);      // superseded release
  assert.equal(await check('v0.2.5', '0.2.5', 404), false);      // already merged
  await assert.rejects(check('v0.2.7', '0.2.6', 404), /does not match verified/);
  await assert.rejects(check('v0.2.6', '0.2.6', 503), /GitHub 503/);
});
