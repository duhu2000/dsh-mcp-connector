import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connector, host, requirements } from './check-dsh-hosts.mjs';
import { readTap } from './dsh-tap.mjs';
import { groupsFor, integrityOf } from './dsh-host-plan.mjs';
import pickManifest from 'npm-pick-manifest';
import semver from 'semver';
import { legacyParts, smartParts, workspaceParts } from './dsh-legacy-result.mjs';

const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const suites = {
  base: { files: ['plugin-compatibility-host', 'session-injection-host', 'local-overrides-host', 'tool-input-guard-host'],
    required: ['DSH MCP client and connector agree', 'DSH composes the connector bundle without a version exemption',
      'session tools are hidden', 'installed DSH bridge:', 'real Host → Streamable HTTP:'], minimum: 5 },
  workspace: { files: ['live-workspace-host'], minimum: 16,
    required: ['real DSH first tool declaration', 'real DSH updates project and activated tools on root changes and JSONL resume',
      'real DSH never sends revoked declarations', 'real DSH keeps explicit ownership for nested and shared roots'] },
  json: { files: ['plugin-flow', 'session-storage'], pattern: 'session allowlist|: DSH JSON$|\\(dsh\\)$',
    minimum: 145, required: ['session allowlist stops root clients before retiring guards in the installed Cordis loader', 'startup OAuth consolidation isolates the previous grant catalog: DSH JSON',
      'shared OAuth timeout rollback adopts a peer refresh after foreground return: DSH JSON',
      'session write lock: concurrent Hosts recover after a writer exits (dsh)'] },
  web: { files: ['web-dsh-host'], pattern: 'DSH Connection admits', minimum: 1,
    required: ['DSH Connection admits signed browser sessions on the bind IP and configured hosts'] },
};

export function checkCases(group, version, names) {
  const suite = suites[group];
  if (!suite || !Array.isArray(names) || names.length < suite.minimum || !names.every(n => typeof n === 'string') ||
      new Set(names).size !== names.length) return false;
  if (group === 'workspace' && version.startsWith('0.4.') &&
      !names.includes('resource removal, subdirectory access and project switch')) return false;
  return suite.required.every(prefix => names.some(name => name.startsWith(prefix)));
}

function checkInstall(directory, name, version, integrity) {
  const path = join(directory, 'node_modules', name);
  const manifest = json(join(path, 'package.json'));
  const entry = json(join(directory, 'package-lock.json')).packages['node_modules/' + name];
  assert.equal(realpathSync(path), path);
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.equal(entry.version, version);
  assert.ok(integrity && entry.integrity === integrity, 'Unexpected integrity for ' + name);
}

// Test helpers are placed next to the installed package, so even static
// ../lib imports use its files. Never copy connector code into the fixture.
export function checkTarget(directory, root, target) {
  if (target.kind === 'main') {
    assert.equal(root, repo);
  } else {
    assert.ok(['npm', 'pr'].includes(target.kind));
    assert.equal(root, join(directory, 'node_modules', connector), 'Incorrect connector path');
    checkInstall(directory, connector, target.version, target.integrity);
  }
  assert.equal(realpathSync(join(root, 'lib')), join(root, 'lib'));
  const pkg = json(join(root, 'package.json'));
  assert.equal(pkg.name, connector);
  assert.equal(pkg.version, target.version);
  if (target.kind === 'npm') assert.deepEqual(requirements(pkg), target.requirements);
  const hash = createHash('sha256');
  for (const file of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/session-injection.js']) {
    const path = join(root, file);
    assert.equal(realpathSync(path), path);
    hash.update(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
  }
  return hash.digest('hex');
}

export function checkoutContent(candidate) {
  return checkTarget(null, repo, { kind: 'main', version: candidate.version });
}

export function componentsFor(row) {
  const names = ['app-boot', 'tools', 'scope', 'mcp-client', row.native ?? 'tool-registry-native'];
  if (row.groups.includes('workspace')) names.push(...workspaceParts(row.version));
  if (row.groups.includes('web')) {
    names.push('client-connection');
    if (row.separateAuth !== false) names.push('host-authentication-token');
  }
  return names;
}

function requiredParts(item) {
  if (['smart', 'injection', 'visibility'].includes(item.groups[0])) return legacyParts(item.groups[0], item.version);
  const parts = Object.fromEntries(componentsFor(item).map(part => ['dsh-' + part, item.version]));
  if (item.groups.includes('json') && item.loader) parts['cordis-plugin-loader'] = item.loader;
  return parts;
}

export function bindComponents(scan, lookup, monitor = false) {
  const add = item => {
    const componentDigests = {};
    const parts = Object.entries(requiredParts(item));
    if (item.groups[0] === 'smart') parts.push(...Object.entries(smartParts(item.version)));
    if (item.cordis) parts.push(['cordis', item.cordis]);
    for (const [part, version] of parts) {
      const name = '@deepseek-ai/' + part;
      const pkg = lookup(name, version);
      if (pkg?.name !== name || pkg.version !== version) throw new Error('Missing component ' + name + '@' + version);
      componentDigests[name + '@' + version] = integrityOf(pkg);
    }
    return { ...item, componentDigests };
  };
  return { ...scan, hosts: scan.hosts.map(add), matrix: scan.matrix.map(add),
    legacy: monitor ? scan.legacy : scan.legacy.map(add) };
}

// Resolve each package once for all versions and both platforms.
export async function componentPlan(scan, read, monitor = false) {
  const items = monitor ? scan.hosts : [...scan.hosts, ...scan.legacy];
  const parts = new Set(items.flatMap(item => Object.keys(requiredParts(item))));
  parts.add('cordis');
  if (items.some(item => item.groups.includes('json'))) parts.add('cordis-plugin-loader');
  for (const item of items) if (item.groups[0] === 'smart') {
    for (const part of Object.keys(smartParts(item.version))) parts.add(part);
  }
  const indexes = new Map();
  const load = async part => {
    const name = '@deepseek-ai/' + part;
    indexes.set(name, await read(name));
  };
  await Promise.all([...parts].map(load));
  const lookup = (name, version) => indexes.get(name)?.versions[version];
  if (!parts.has('dsh-tool-executor-native') &&
      scan.hosts.some(h => !lookup(host + '-tool-registry-native', h.version))) {
    await load('dsh-tool-executor-native');
  }
  // npm may prefer an in-range default tag over a newer non-default patch.
  const select = (part, range, version) => {
    const name = '@deepseek-ai/' + part;
    if (!range || !semver.validRange(range)) throw new Error('Missing ' + name + ' range for DSH ' + version);
    return pickManifest({ name, ...indexes.get(name) }, range).version;
  };
  const resolve = item => {
    if (['visibility', 'injection'].includes(item.groups[0])) return item;
    const cordis = select('cordis', scan.cordisRanges?.[item.version], item.version);
    if (item.groups[0] === 'smart') return { ...item, cordis };
    const native = lookup(host + '-tool-registry-native', item.version) ? 'tool-registry-native' : 'tool-executor-native';
    const separateAuth = item.groups.includes('web') && !!lookup(host + '-host-authentication-token', item.version);
    const resolved = { ...item, cordis, native, separateAuth };
    if (item.groups.includes('json')) {
      resolved.loader = select('cordis-plugin-loader', scan.loaderRanges?.[item.version], item.version);
    }
    return resolved;
  };
  return bindComponents({ ...scan, hosts: scan.hosts.map(resolve), matrix: scan.matrix.map(resolve),
    legacy: monitor ? scan.legacy : scan.legacy.map(resolve) }, lookup, monitor);
}

function checkHost(directory, row) {
  checkInstall(directory, host, row.version, row.integrity);
  const require = createRequire(join(directory, 'package.json'));
  const installed = {};
  assert.ok(row.cordis);
  for (const [part, version] of Object.entries({ ...requiredParts(row), cordis: row.cordis })) {
    const name = '@deepseek-ai/' + part;
    const from = part === 'dsh-tool-executor-native' ? createRequire(require.resolve(host + '-agent-loop')) : require;
    const file = from.resolve(name + '/package.json');
    assert.equal(realpathSync(file), join(directory, 'node_modules', name, 'package.json'));
    const key = name + '@' + version;
    checkInstall(directory, name, version, row.componentDigests[key]);
    installed[key] = row.componentDigests[key];
  }
  return installed;
}

function installTests(root, groups) {
  const paths = ['fixtures/local-overrides-server.cjs', 'fixtures/nested-arguments.mjs'];
  for (const group of groups) for (const file of suites[group].files) paths.push('test/' + file + '.test.mjs');
  if (groups.includes('json')) paths.push('test/mock-oauth-server.mjs', 'test/mock-public-egress.mjs',
    'scripts/fixtures/session-storage-worker.mjs');
  for (const file of paths) {
    const dest = join(root, file);
    mkdirSync(dirname(dest), { recursive: true });
    assert.equal(realpathSync(dirname(dest)), dirname(dest));
    copyFileSync(join(repo, file), dest);
  }
}

export function readResults(result, group, version) {
  const { names, ok, incomplete } = readTap(result, names => checkCases(group, version, names));
  return { group, names, ok: ok === true, ...(ok === null && { incomplete: true }),
    ...(incomplete && { incomplete: true, failed: true }) };
}

export function runRow(row, fixture) {
  const directory = realpathSync(resolve(fixture));
  const { target, version } = row;
  assert.equal(row.os, ({ linux: 'ubuntu-latest', win32: 'windows-latest' })[process.platform]);
  assert.deepEqual(row.groups, target.kind === 'npm' ? ['base'] : groupsFor(version));
  const installedComponents = checkHost(directory, row);
  const profile = join(directory, 'profile');
  const root = target.kind === 'main' ? repo : join(profile, 'node_modules', connector);
  const content = checkTarget(profile, root, target);
  if (root !== repo) installTests(root, row.groups);
  const anchor = join(directory, 'package.json');
  const env = { ...process.env, DSH_SESSION_HOST_VERSION: version, DSH_CONNECTOR_ROOT: root,
    DSH_EXPECT_NATIVE: row.native, DSH_EXPECT_SEPARATE_AUTH: String(row.separateAuth),
    DSH_CONNECTOR_KIND: target.kind, DSH_HOST_INTEGRATION_ANCHOR: anchor, DSH_SESSION_HOST_INTEGRATION_ANCHOR: anchor,
    DSH_WORKSPACE_HOST_INTEGRATION_ANCHOR: anchor, DSH_WEB_TEST_ANCHOR: anchor };
  const results = row.groups.map(group => {
    const { files, pattern } = suites[group];
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap',
      ...(pattern ? ['--test-name-pattern=' + pattern] : []), ...files.map(f => 'test/' + f + '.test.mjs')],
    { cwd: root, env, encoding: 'utf8', timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
    const result = readResults(run, group, version);
    console.log(version, target.kind, group, result.names.length, result.ok ? 'passed' : 'failed');
    if (!result.ok) console.error(run.error?.code ?? run.signal ?? run.stderr, run.stdout?.slice(-4000));
    return result;
  });
  assert.equal(checkTarget(profile, root, target), content);
  return { row, node: process.versions.node, components: componentsFor(row), installedComponents, content, results };
}
