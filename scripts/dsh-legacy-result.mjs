import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { readTap } from './dsh-tap.mjs';

const visibility = ['native', 'microtask', 'immediate'].map(x => 'installed Host visibility lifecycle: ' + x + ' tools/change');
const suites = {
  visibility: { files: ['visibility-host'], required: visibility },
  injection: { files: ['session-injection-host'], anchor: 'DSH_SESSION_HOST_INTEGRATION_ANCHOR',
    required: ['session tools are hidden, activated per Agent, and guarded at dispatch'] },
  workspace: { files: ['live-workspace-host'], anchor: 'DSH_WORKSPACE_HOST_INTEGRATION_ANCHOR', minimum: 16,
    required: ['real DSH first tool declaration', 'real DSH updates project and activated tools on root changes and JSONL resume',
      'real DSH never sends revoked declarations', 'real DSH keeps explicit ownership for nested and shared roots'] },
  web: { files: ['web-dsh-host'], anchor: 'DSH_WEB_TEST_ANCHOR',
    required: ['DSH Connection admits signed browser sessions', 'older DSH webStartup authenticates all Connector routes'] },
  nested: { files: ['tool-input-guard', 'tool-input-guard-host'], minimum: 4,
    required: ['real Host → Streamable HTTP:', 'DZH nested arguments:'] },
  offline: { required: [...visibility, 'installed Host smart lifecycle:', 'normal plugin startup:', 'independent acceptance:'] },
};
const phases = ['candidate-file-list', 'pack-candidate', 'pack-stable-baseline', 'fresh-install',
  'fresh-fresh', 'fresh-restart', 'invalid-install', 'fresh-repair', 'stable-install', 'upgrade-baseline',
  'upgrade-install', 'upgrade-upgrade', 'upgrade-restart', 'upgrade-withdraw', 'downgrade-install',
  'upgrade-downgrade', 'return-install', 'upgrade-return', 'upgrade-restart'];
const ids = (group, os) => group === 'smart'
  ? ['workspace', 'web', 'offline', 'nested', 'lifecycle', ...(os === 'windows-latest' ? ['msys'] : [])] : [group];

function complete(id, names) {
  const suite = suites[id];
  if (!Array.isArray(names)) return false;
  if (!suite) return names.length === phases.length && phases.every((label, i) => names[i] === label);
  return names.length >= (suite.minimum ?? suite.required.length) && names.every(n => typeof n === 'string') &&
    suite.required.every(prefix => names.some(name => name.startsWith(prefix)));
}

// Preparation and install failures (including registry/network outages) do
// not demonstrate a broken runtime. Never treat them as a passing receipt.
export function lifecycleResult({ passed, results }) {
  if (!Array.isArray(results)) return null;
  for (const [i, step] of results.entries()) {
    const label = phases[i];
    const negative = label === 'invalid-install';
    if (!label || step?.label !== label || step.expectedFailure !== negative || !Number.isInteger(step.exitCode)) return null;
    if (negative ? step.exitCode === 0 : step.exitCode !== 0) {
      if (passed !== false || !negative && (label.endsWith('-install') || i < 3)) return null;
      return false;
    }
  }
  return passed === true && results.length === phases.length ? true : null;
}

// Direct imports and plugins installed by live-workspace-host.
export function workspaceParts(version) {
  return ['workspace', 'agent-loop', 'storage-domain', 'storage-json', 'llm', 'agent',
    'session-projection', 'system-prompt', 'fs-local', 'working-directory', 'session-persistence-jsonl',
    ...(version === '0.2.2-rc.1' ? ['session'] : ['session-store', 'session-data-persisted']),
    ...(version.startsWith('0.4.') ? ['sandbox-policy', 'session-environment'] : [])];
}

export function smartParts(version) {
  return Object.fromEntries([...workspaceParts(version), 'tools', 'tool-executor-native', 'client-connection',
    'api-session-controller', 'mcp-client']
    .map(part => ['dsh-' + part, version]));
}

export function legacyParts(group, version) {
  if (group === 'smart') return { 'dsh-client-connection': '0.1.5-rc.3', 'dsh-credentials': '0.1.5-rc.3', cordis: '4.0.2' };
  const injection = group === 'injection';
  return { 'dsh-tools': version, 'dsh-scope': version, 'dsh-llm': version,
    [injection ? 'dsh-error' : 'dsh-sandbox']: version, cordis: injection ? '4.2.0-alpha.2' : '4.0.5' };
}

export function legacyEvidence({ version, groups: [group], os, integrity, componentDigests }, result) {
  return result.installed === version && (group !== 'smart' || result.integrity === integrity) &&
    componentDigests && same(componentDigests, result.installedComponents) &&
    ids(group, os).every(id => complete(id, result.checks?.[id]));
}

export function legacyTest(id, result) {
  return readTap(result, names => complete(id, names));
}

const env = process.env;
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const receipt = id => join(env.RUNNER_TEMP, 'legacy-' + id + '.json');

function installed(anchor, parts, runtime = false) {
  const dir = dirname(realpathSync(anchor));
  const lock = json(join(dir, 'package-lock.json')).packages;
  const digests = {};
  const root = createRequire(anchor);
  const loop = runtime && createRequire(root.resolve('@deepseek-ai/dsh-agent-loop'));
  for (const [part, expected] of Object.entries(parts)) {
    const name = '@deepseek-ai/' + part;
    const path = join(dir, 'node_modules', name);
    assert.equal(realpathSync(path), path);
    if (loop) {
      // The smart harness resolves its runtime from agent-loop. The
      // workspace and browser fixtures also resolve from the install root.
      const manifest = name + '/package.json';
      assert.equal(realpathSync(root.resolve(manifest)), join(path, 'package.json'));
      assert.equal(realpathSync(loop.resolve(manifest)), join(path, 'package.json'));
    }
    const pkg = json(join(path, 'package.json'));
    const entry = lock['node_modules/' + name];
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, expected);
    assert.equal(entry.version, expected);
    assert.ok(entry.integrity);
    digests[name + '@' + expected] = entry.integrity;
  }
  return digests;
}

function run(id) {
  const suite = suites[id];
  const anchor = env[suite.anchor ?? 'DSH_HOST_INTEGRATION_ANCHOR'] ??
    (id === 'offline' ? resolve('.smart-host-runtime/package.json') : undefined);
  const version = env.LEGACY_HOST;
  const runtime = { installed: version };
  if (['visibility', 'injection'].includes(id)) {
    runtime.installedComponents = installed(anchor, legacyParts(id, version));
  } else {
    runtime.integrity = installed(anchor, { dsh: version })['@deepseek-ai/dsh@' + version];
    const cordis = json(join(dirname(anchor), 'node_modules/@deepseek-ai/cordis/package.json')).version;
    runtime.installedComponents = installed(anchor, { ...smartParts(version), cordis }, true);
    if (id === 'web') Object.assign(runtime.installedComponents,
      installed(env.DSH_WEB_LEGACY_TEST_ANCHOR, legacyParts('smart')));
  }
  const args = id === 'offline' ? ['scripts/run-smart-mode-qa.mjs', 'check', '--anchor', anchor]
    : ['--test', '--test-reporter=tap', ...suite.files.map(file => 'test/' + file + '.test.mjs')];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  const check = legacyTest(id, result);
  writeFileSync(receipt(id), JSON.stringify({ ...runtime, ...check }));
  if (!check.ok) throw new Error(id + (check.ok === false ? ' failed' : ' did not complete the required cases'));
}

function collect() {
  const os = { linux: 'ubuntu-latest', win32: 'windows-latest' }[process.platform];
  const version = env.LEGACY_HOST;
  const group = version === '0.2.2-rc.1' ? 'smart' : version === '0.2.3-alpha.3' ? 'injection' : 'visibility';
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), env.GITHUB_SHA);
  const steps = JSON.parse(env.LEGACY_STEPS);
  const run = { mode: env.MODE, sha: env.GITHUB_SHA, number: Number(env.GITHUB_RUN_NUMBER),
    id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT };
  const result = { run, os, version, groups: [group], checks: {} };
  let failed = false;
  for (const id of ids(group, os)) {
    const lifecycle = !suites[id];
    const file = lifecycle ? join(env.RUNNER_TEMP, 'smart-mode-package-evidence' + (id === 'msys' ? '-msys' : ''),
      'package-lifecycle-result.json') : receipt(id);
    if (!existsSync(file)) continue;
    const check = json(file);
    if (lifecycle) {
      if (check.host !== version) continue;
      const status = lifecycleResult(check);
      if (status === false) failed = true;
      if (status === true && steps[id]?.outcome === 'success') result.checks[id] = check.results.map(r => r.label);
    } else {
      if (check.installed !== version || result.integrity && check.integrity !== result.integrity) continue;
      result.installed = check.installed;
      if (!check.installedComponents) continue;
      result.installedComponents ??= {};
      for (const [key, value] of Object.entries(check.installedComponents)) {
        if (Object.hasOwn(result.installedComponents, key)) assert.equal(result.installedComponents[key], value);
        result.installedComponents[key] = value;
      }
      result.integrity = check.integrity;
      if (check.ok === false) failed = true;
      if (check.ok === true && steps[id]?.outcome === 'success') result.checks[id] = check.names;
    }
  }
  result.ok = failed ? false : legacyEvidence({ ...result, componentDigests: result.installedComponents }, result) ? true : null;
  writeFileSync(join(env.RUNNER_TEMP, 'legacy.json'), JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2]) run(process.argv[2]);
  else collect();
}
