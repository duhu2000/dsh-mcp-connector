import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

test('external GitHub Actions and reusable workflows use full commit SHAs', () => {
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(dir).filter(name => /\.ya?ml$/.test(name))) {
    const workflow = readFileSync(new URL(name, dir), 'utf8');
    for (const [, ref] of workflow.matchAll(/^[ \t]*(?:-[ \t]+)?uses:[ \t]+['"]?([^'"\s#]+)/gm)) {
      if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
      assert.match(ref, /@[0-9a-f]{40}$/i, name + ' must pin ' + ref + ' to a commit SHA');
    }
  }
});
