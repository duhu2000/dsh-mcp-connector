import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { npmJson, testedHosts } from './check-dsh-hosts.mjs';

const name = 'dsh-mcp-connector';
const repository = 'https://github.com/duhu2000/dsh-mcp-connector';
export const marketVersion = '1.88.2';

export function connectorEntry(catalog) {
  const matches = catalog.plugins.filter(p => p.npm === name);
  if (matches.length !== 1 || matches[0].url !== repository) return null;
  return matches[0];
}

// Use the actual market's search and compatibility functions. Other plugins'
// verdicts aren't fetched: the check is about the connector's visibility, not
// the absolute rank of every other card after asynchronous filtering.
export function probeEntry(catalog, entry, facts, host, market) {
  const options = { query: name, lang: 'zh', category: 'all', source: 'all',
    sort: 'downloads-desc', categories: catalog.categories };
  const key = market.hostCompatibilityKey(entry);
  if (key !== name || !semver.valid(entry.version) || facts?.version !== entry.version) {
    return { status: 'manifest-unavailable', visible: false };
  }
  const verdict = market.deriveHostCompatibility(facts, host.version, host.packages);
  const search = compatibleWithHost => market.visiblePlugins(catalog.plugins, {
    ...options, compatibleWithHost, hostCompatibility: { [key]: verdict },
  }).some(p => p.npm === name && p.url === repository);
  const all = search(false);
  const visible = search(market.enabled);
  const status = !all ? 'not-found' : verdict.status === 'unknown' ? 'unknown'
    : !visible ? 'hidden' : verdict.status === 'compatible' ? 'visible' : 'incompatible';
  return { status, visible, all, compatibility: verdict.status };
}

export async function checkRegion(region, host, market, candidate, published) {
  const catalog = await market.loadRegistry(region);
  const entry = connectorEntry(catalog);
  if (!entry) return { region, ok: false, error: 'missing-or-ambiguous-identity' };
  if (!semver.valid(entry.version)) return { region, ok: false, error: 'invalid-catalog-version' };
  const registry = market.routesFor(region).npmRegistry;
  const facts = await market.index.lookup([name], registry, {
    versions: new Map([[name, entry.version]]), record: false,
  });
  const live = probeEntry(catalog, entry, facts[name], host, market);
  const replacement = { ...entry, version: candidate.version };
  const preview = { ...catalog, plugins: catalog.plugins.map(p => p === entry ? replacement : p) };
  const simulated = probeEntry(preview, replacement, market.manifestFacts(candidate), host, market);
  const stale = entry.version !== published.version;
  return { region, catalogVersion: entry.version, stale, live, simulated,
    ok: !stale && live.status === 'visible' && simulated.status === 'visible' };
}

const manifest = path => JSON.parse(readFileSync(path, 'utf8'));
async function loadMarket(runtime, home) {
  const src = join(runtime, 'market-source');
  const pkg = join(runtime, 'node_modules', 'dshmarket');
  for (const dir of [src, pkg]) {
    const meta = manifest(join(dir, 'package.json'));
    if (meta.name !== 'dshmarket' || meta.version !== marketVersion) throw new Error('Market version mismatch');
  }
  const lib = file => import(pathToFileURL(join(pkg, 'lib', file + '.js')).href);
  const client = file => import(pathToFileURL(join(src, 'src', 'client', file + '.ts')).href);
  const { DiscoveryScan } = await client('discovery-scan');
  const { visiblePlugins, hostCompatibilityKey } = await client('market-data');
  const { loadRegistry } = await lib('registry');
  const { routesFor } = await lib('regions');
  const { corePackageNames } = await lib('check');
  const { deriveHostCompatibility, manifestFacts, DiscoveryManifestIndex } = await lib('discovery-compatibility');
  return { visiblePlugins, hostCompatibilityKey, loadRegistry, routesFor, corePackageNames,
    deriveHostCompatibility, manifestFacts, enabled: new DiscoveryScan(() => {}).getSnapshot().enabled,
    index: new DiscoveryManifestIndex(join(home, 'manifest-cache.json')) };
}

async function main() {
  const runtime = resolve(process.env.DSH_MARKET_RUNTIME || '.market-runtime');
  const anchor = resolve(process.env.DSH_HOST_INTEGRATION_ANCHOR || '.host-runtime-fixture/package.json');
  const require = createRequire(anchor);
  const hostManifest = require.resolve('@deepseek-ai/dsh/package.json');
  const version = manifest(hostManifest).version;
  if (!testedHosts.includes(version) || (process.env.DSH_SESSION_HOST_VERSION && version !== process.env.DSH_SESSION_HOST_VERSION)) {
    throw new Error('Unexpected DSH runtime');
  }
  const candidate = manifest(new URL('../package.json', import.meta.url));
  const [published, upstream] = await Promise.all([npmJson(name + '/latest'), npmJson('dshmarket/latest')]);
  if (published.name !== name || !semver.valid(published.version) || upstream.name !== 'dshmarket' ||
      !semver.valid(upstream.version)) throw new Error('Unexpected npm response');

  // Never import an unchecked moving npm version. A new market release is a
  // separate signal to update the pinned backend and matching client source.
  const home = mkdtempSync(join(tmpdir(), 'connector-market-'));
  try {
    Object.assign(process.env, { DSH_HOME: home, HOME: home, USERPROFILE: home });
    const market = await loadMarket(runtime, home);
    const host = { version, packages: market.corePackageNames(resolve(hostManifest, '..')) };
    if (!host.packages.has('@deepseek-ai/dsh-mcp-client')) throw new Error('Incomplete DSH installation');
    const results = [];
    for (const region of ['global', 'china']) {
      try {
        results.push(await checkRegion(region, host, market, candidate, published));
      } catch {
        results.push({ region, ok: false, error: 'market-check-unavailable' });
      }
    }
    const pinned = upstream.version === marketVersion;
    const report = { host: version, marketVersion, marketLatest: upstream.version, pinned,
      defaultFilter: market.enabled, npm: published.version, candidate: candidate.version, results };
    console.log(JSON.stringify(report, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const summary = [
        '## dsh-market ' + marketVersion + ' on DSH ' + version,
        'npm latest ' + published.version + '. Market filter enabled: ' + market.enabled + '.',
        ...(pinned ? [] : ['New dsh-market version ' + upstream.version + ' requires review.']),
        '', 'Region | Catalog | Stale | Live search | Simulated ' + candidate.version,
        '---|---|---|---|---',
        ...results.map(r => [r.region, r.catalogVersion ?? '?', r.stale ?? '?',
          r.live?.status ?? r.error, r.simulated?.status ?? '?'].join(' | ')),
      ];
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
    }
    return pinned && results.every(r => r.ok) ? 0 : 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error('Market visibility check unavailable. Check the pinned runtime, catalog access and npm metadata.',
      error.code ?? error.name);
    process.exitCode = 1;
  });
}
