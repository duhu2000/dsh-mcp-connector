import assert from 'node:assert/strict';
import test from 'node:test';

import { assertCurrentReferences, referencedVersions } from '../scripts/check-readme-version.mjs';
import { smartModeQaBaselineVersion } from '../scripts/fixtures/smart-mode-package-version.mjs';

const current = '[`dsh-mcp-connector@0.2.27`](https://www.npmjs.com/package/dsh-mcp-connector) and [Release v0.2.27](https://github.com/duhu2000/dsh-mcp-connector/releases/tag/v0.2.27)';

test('README version guard accepts matching npm and release references', () => {
  assert.doesNotThrow(() => assertCurrentReferences('README.md', current, '0.2.27'));
});

test('only desktop picker builds use the public release for README and QA baselines', () => {
  const version = '0.2.27-picker-lazy.5';
  assert.doesNotThrow(() => assertCurrentReferences('README.md', current, version));
  assert.equal(smartModeQaBaselineVersion(version), '0.2.27');
  for (const suffix of ['-pr.1', '-picker-lazy.', '-picker-lazy.5.dev', '-picker-lazy.5+test']) {
    assert.throws(() => assertCurrentReferences('README.md', current, '0.2.27' + suffix));
    assert.throws(() => smartModeQaBaselineVersion('0.2.27' + suffix));
  }
  assert.throws(() => smartModeQaBaselineVersion(version, version));
});

test('README version guard rejects stale references', () => {
  assert.throws(
    () => assertCurrentReferences('README.md', current, '0.2.28'),
    /references 0\.2\.27, expected 0\.2\.28/,
  );
});

test('README version guard requires both reference types', () => {
  assert.throws(
    () => assertCurrentReferences('README.md', 'dsh-mcp-connector@0.2.27', '0.2.27'),
    /missing GitHub Release/,
  );
});

test('referencedVersions returns every captured semantic version', () => {
  assert.deepEqual(
    referencedVersions('v0.2.27 and v0.2.28', /v(\d+\.\d+\.\d+)/g),
    ['0.2.27', '0.2.28'],
  );
});
