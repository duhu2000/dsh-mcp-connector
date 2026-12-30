import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { retry } from '../scripts/run-dsh-regression.mjs';

test('short npm outages are bounded, not successful observations', async () => {
  let calls = 0;
  const request = () => {
    if (++calls < 3) throw Object.assign(new Error('not ready'), { status: 404 });
    return 'ready';
  };
  assert.equal(await retry(request, 0), 'ready');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retry(() => { calls++; throw new Error('timeout'); }, 0), /timeout/);
  assert.equal(calls, 3);
});

test('parallel workflow is isolated from notifications, publishing and fixed checks', () => {
  const read = file => readFileSync(new URL('../.github/workflows/' + file + '.yml', import.meta.url), 'utf8');
  const shadow = read('dsh-regression');
  assert.doesNotMatch(shadow, /issues:|id-token:|: write|secrets\.|pull_request_target|npm publish|dsh-monitor-state-v2/);
  assert.match(shadow, /fail-fast: false/);
  assert.match(shadow, /fromJSON\(needs\.plan\.outputs\.matrix\)/);
  assert.match(shadow, /always\(\)/);
  assert.match(shadow, /dsh-regression-row-\${{ github.run_attempt }}-\${{ matrix.id }}/);
  assert.match(shadow, /dsh-regression-state-v1/);
  assert.match(shadow, /push:\s+branches: \[main\]/);
  assert.doesNotMatch(shadow, /feat\/\*\*/);
  for (const name of ['release', 'ci', 'dsh-monitor']) assert.doesNotMatch(read(name), /dsh-regression/);
  assert.match(read('ci'), /needs: \[test, windows, zod-compat, host-visibility, host-03, smart-host, fresh-install\]/);
});
