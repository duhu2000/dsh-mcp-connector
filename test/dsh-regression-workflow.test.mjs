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

test('shared read-only matrix has no schedule, publisher or second history writer', () => {
  const read = file => readFileSync(new URL('../.github/workflows/' + file + '.yml', import.meta.url), 'utf8');
  const matrix = read('dsh-regression');
  assert.doesNotMatch(matrix, /issues:|id-token:|: write|secrets\.|pull_request_target|npm publish|dsh-monitor-state-v2/);
  assert.match(matrix, /fail-fast: false/);
  assert.match(matrix, /fromJSON\(inputs\.matrix\)/);
  assert.match(matrix, /workflow_call:/);
  assert.match(matrix, /dsh-regression-row-\${{ github.run_attempt }}-\${{ matrix.id }}/);
  assert.doesNotMatch(matrix, /schedule:|push:|dsh-regression-state/);
  for (const name of ['ci', 'dsh-monitor']) assert.match(read(name), /uses: .\/.github\/workflows\/dsh-regression.yml/);
  assert.match(read('ci'), /needs: \[test, windows, zod-compat, host-visibility, host-03, smart-host, fresh-install, plan, host-summary\]/);
});
