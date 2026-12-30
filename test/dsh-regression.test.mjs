import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkCases, checkTarget, readResults } from '../scripts/dsh-regression-runner.mjs';

test('zero matches, a filtered skip, todo, cancellation or abnormal exit cannot count as a successful group', () => {
  const stdout = ['TAP version 13', 'ok 1 - DSH Connection admits signed browser sessions on the bind IP and configured hosts',
    '# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0'].join('\n');
  const check = (text, status = 0) => readResults({ stdout: text, status }, 'web', '0.4.1').ok;
  assert.ok(check(stdout));
  for (const k of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(check(stdout.replace(k + ' 0', k + ' 1')), false);
  assert.equal(check(stdout.replace('tests 1', 'tests 0')), false);
  assert.equal(check(stdout, 1), false);
  assert.equal(check(''), false);
});

test('modern workspace must exercise removal, project switch and revocation explicitly', () => {
  const source = readFileSync(new URL('./live-workspace-host.test.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /startsWith\('0\.4\.0-'\)|if \(!f\.modern\) return;/);
  assert.match(source, /t\.test\('resource removal, subdirectory access and project switch'/);
  assert.equal(checkCases('workspace', '0.4.1', Array.from({ length: 17 }, (_, i) => 'real DSH ' + i)), false);
});

test('a successful CLI exit with zero matches or only a subset of required cases is insufficient', () => {
  const web = 'DSH Connection admits signed browser sessions on the bind IP and configured hosts';
  assert.equal(checkCases('web', '0.4.0', [web]), true);
  for (const names of [[], [web, web], ['unrelated']]) assert.equal(checkCases('web', '0.4.0', names), false);
  assert.equal(checkCases('json', '0.3.0-rc.6', ['session allowlist x']), false);
  assert.equal(checkCases('base', '0.4.1-alpha.1', ['DSH composes the connector bundle without a version exemption']), false);
});

test('the checkout cannot supply npm evidence even if its version is identical', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.throws(() => checkTarget(process.cwd(), process.cwd(), { kind: 'npm', version: pkg.version }), /path/i);
});
