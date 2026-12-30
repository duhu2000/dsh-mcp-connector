import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { DEFAULT_QUERIES } from './check-market-search-rank.mjs';
import { isDeepStrictEqual } from 'node:util';
import { host as hostPackage, npmJson } from './check-dsh-hosts.mjs';
import { planHosts } from './dsh-host-plan.mjs';

const name = 'dsh-mcp-connector';
const repository = 'https://github.com/duhu2000/dsh-mcp-connector';
export const marketVersion = '1.88.2';

export function connectorEntry(catalog) {
  const matches = catalog.plugins.filter(p => p.npm === name);
  if (matches.length !== 1 || matches[0].url !== repository) return null;
  return matches[0];
}

export const searchQueries = [
  { query: name, maxRank: 1 },
  ...DEFAULT_QUERIES.filter(q => q.required).map(({ query, maxRank }) => ({ query, maxRank })),
];

const isConnector = p => p.npm === name && p.url === repository;

// In Discover the market ranks the complete list, takes the first page,
// then hides incompatible cards. It does not fill the gaps from page two.
function firstPage(catalog, market, query) {
  const results = market.visiblePlugins(catalog.plugins, {
    query, lang: 'zh', category: 'all', source: 'all', sort: market.sort,
    categories: catalog.categories, compatibleWithHost: false,
  });
  const index = results.findIndex(isConnector);
  const onPage = index >= 0 && index < market.pageSize;
  return { allRank: index < 0 ? null : index + 1, onPage, ahead: onPage ? results.slice(0, index) : [] };
}

// Only entries above the connector can change its position. Never assume
// an unreadable manifest, a source-only card or an ambiguous version is compatible.
async function precedingVerdicts(pages, registry, host, market) {
  const versions = new Map();
  for (const { ahead } of pages) {
    for (const row of ahead) {
      const key = market.hostCompatibilityKey(row);
      if (!key || key !== row.npm || key === name) continue;
      const conflict = versions.has(key) && versions.get(key) !== row.version;
      versions.set(key, conflict ? null : semver.valid(row.version));
    }
  }
  for (const [key, version] of versions) if (!version) versions.delete(key);
  const verdicts = new Map();
  if (!versions.size) return verdicts;
  let facts;
  try {
    facts = await market.index.lookup([...versions.keys()], registry, { versions, record: false });
  } catch {
    // Preserve the verified connector result. Dependent ranks remain unconfirmed.
    return verdicts;
  }
  for (const [key, version] of versions) {
    if (facts[key]?.version !== version) continue;
    // A known manifest with no declaration still occupies a Discover slot.
    // Only a missing lookup leaves the position indeterminate.
    const verdict = market.deriveHostCompatibility(facts[key], host.version, host.packages);
    if (verdict.basis !== 'unavailable') verdicts.set(key, verdict.status);
  }
  return verdicts;
}

function measure(page, verdict, market, verdicts) {
  const { allRank, onPage, ahead } = page;
  const compatibility = verdict?.status;
  const status = !verdict ? 'manifest-unavailable' : !allRank ? 'not-found'
    : !onPage ? 'outside-first-page' : compatibility === 'incompatible' && market.enabled ? 'hidden'
    : compatibility === 'compatible' ? 'visible' : compatibility === 'incompatible' ? 'incompatible' : 'unknown';
  const visible = onPage && !(market.enabled && compatibility === 'incompatible');
  const preceding = ahead.map(p => verdicts.get(market.hostCompatibilityKey(p)));
  const unknown = preceding.filter(v => v === undefined).length;
  const rank = !visible || !verdict || (market.enabled && unknown) ? null
    : market.enabled ? 1 + preceding.filter(v => v !== 'incompatible').length : allRank;
  return { status, visible, all: onPage, allRank, rank, unknown, compatibility };
}

export async function checkRegion(region, host, market, candidate, published) {
  const catalog = await market.loadRegistry(region);
  const entry = connectorEntry(catalog);
  if (!entry || market.hostCompatibilityKey(entry) !== name) return { region, ok: false, error: 'missing-or-ambiguous-identity' };
  if (!semver.valid(entry.version)) return { region, ok: false, error: 'invalid-catalog-version' };
  const registry = market.routesFor(region).npmRegistry;
  const facts = await market.index.lookup([name], registry, {
    versions: new Map([[name, entry.version]]), record: false,
  });
  const actual = facts[name]?.version === entry.version
    ? market.deriveHostCompatibility(facts[name], host.version, host.packages) : null;
  const pages = searchQueries.map(q => firstPage(catalog, market, q.query));
  const verdicts = await precedingVerdicts(pages, registry, host, market);
  const searches = searchQueries.map(({ query, maxRank }, i) => {
    const live = measure(pages[i], actual, market, verdicts);
    return { query, maxRank, live,
      ok: market.enabled === true && live.status === 'visible' && live.rank !== null && live.rank <= maxRank };
  });

  // A checkout preview is diagnostic. Neither its lookups nor a malformed
  // candidate may change a rank measured against the published catalog.
  try {
    const simulated = market.deriveHostCompatibility(market.manifestFacts(candidate), host.version, host.packages);
    let previewPages = pages;
    let previewVerdicts = verdicts;
    if (candidate.version !== entry.version) {
      const replacement = { ...entry, version: candidate.version };
      const preview = { ...catalog, plugins: catalog.plugins.map(p => p === entry ? replacement : p) };
      previewPages = searchQueries.map(q => firstPage(preview, market, q.query));
      previewVerdicts = await precedingVerdicts(previewPages, registry, host, market);
    }
    for (const [i, search] of searches.entries()) {
      search.simulated = measure(previewPages[i], simulated, market, previewVerdicts);
    }
  } catch {
    for (const search of searches) search.simulated = { status: 'unavailable', rank: null };
  }
  const stale = entry.version !== published.version;
  return { region, catalogVersion: entry.version, stale, searches,
    live: searches[0].live, simulated: searches[0].simulated,
    ok: !stale && searches.every(s => s.ok) };
}

// Export only fixed codes and the actual observation time. A valid negative
// (including a stale catalog) differs from a failed request or an unknown rank.
export function marketObservation(report, at = Date.now()) {
  const output = { host: report.host, at };
  for (const row of report.results) {
    const codes = new Set();
    if (!report.defaultFilter) codes.add('filter');
    if (row.stale) codes.add('stale');
    let complete = true;
    if (row.error === 'missing-or-ambiguous-identity') codes.add('missing');
    else if (row.error === 'invalid-catalog-version') codes.add('invalid');
    else if (row.error || row.searches?.length !== searchQueries.length) complete = false;
    else for (const { live, maxRank } of row.searches) {
      if (live.status === 'hidden') codes.add('hidden');
      else if (['not-found', 'outside-first-page'].includes(live.status)) codes.add('absent');
      else if (live.status === 'incompatible') codes.add('incompatible');
      else if (live.status !== 'visible' || live.rank === null) complete = false;
      else if (live.rank > maxRank) codes.add('rank');
    }
    output[row.region] = { complete, codes: [...codes] };
  }
  return output;
}

export function searchSummary(results) {
  return results.flatMap(r => r.searches?.map(s => [
    r.region, r.catalogVersion, r.stale, s.query, s.live.allRank ?? '–', s.live.status,
    s.live.rank ?? (s.live.visible && s.live.unknown ? 'unconfirmed' : '–'),
    s.maxRank, s.simulated.status, s.simulated.rank ?? (s.simulated.visible && s.simulated.unknown ? 'unconfirmed' : '–'), s.ok ? 'pass' : 'check',
  ].join(' | ')) ?? [r.region + ' | ' + r.error]);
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
  const { DEFAULT_PAGE_SIZE } = await client('market-constants');
  const { readSortChoice } = await client('sort-preference');
  const { field, dir } = readSortChoice('discover');
  const { DiscoveryScan } = await client('discovery-scan');
  const { visiblePlugins, hostCompatibilityKey } = await client('market-data');
  const { loadRegistry } = await lib('registry');
  const { routesFor } = await lib('regions');
  const { corePackageNames } = await lib('check');
  const { deriveHostCompatibility, manifestFacts, DiscoveryManifestIndex } = await lib('discovery-compatibility');
  return { pageSize: DEFAULT_PAGE_SIZE, sort: field + '-' + dir, visiblePlugins, hostCompatibilityKey, loadRegistry, routesFor, corePackageNames,
    deriveHostCompatibility, manifestFacts, enabled: new DiscoveryScan(() => {}).getSnapshot().enabled,
    index: new DiscoveryManifestIndex(join(home, 'manifest-cache.json')) };
}

// Only the connector version is required to check catalog freshness. The
// market's moving tag is informational and never selects code to execute.
async function latestMarketVersion(request) {
  try {
    const upstream = await npmJson('dshmarket/latest', request);
    return upstream?.name === 'dshmarket' ? semver.valid(upstream.version) : null;
  } catch {
    return null;
  }
}

export async function inspectMarket({ host, market, candidate, request = fetch }) {
  const [published, marketLatest] = await Promise.all([npmJson(name + '/latest', request), latestMarketVersion(request)]);
  if (published?.name !== name || !semver.valid(published.version)) throw new Error('Unexpected npm response');

  const results = [];
  for (const region of ['global', 'china']) {
    try {
      results.push(await checkRegion(region, host, market, candidate, published));
    } catch {
      results.push({ region, ok: false, error: 'market-check-unavailable' });
    }
  }
  const pinned = marketLatest === null ? null : marketLatest === marketVersion;
  const notice = pinned ? null : 'Search uses dsh-market ' + marketVersion +
    (marketLatest ? '. npm latest is ' + marketLatest + '.' : '. The latest market version is unavailable.');
  return { host: host.version, marketVersion, marketLatest, pinned, notice,
    defaultFilter: market.enabled, npm: published.version, candidate: candidate.version, results,
    ok: results.every(r => r.ok) };
}

export function verifyMarketHost(plan, run, expected, installed, integrity) {
  const matches = plan.hosts.filter(h => h.version === expected);
  if (run.mode !== 'monitor' || !isDeepStrictEqual(plan.run, run) || matches.length !== 1 ||
      expected !== installed || !integrity || matches[0].integrity !== integrity ||
      plan.catalog[installed] !== integrity) throw new Error('Unexpected DSH market runtime');
  return installed;
}

export async function marketPlan(env, candidate, request) {
  if (env.GITHUB_ACTIONS !== 'true') {
    const run = { mode: 'monitor', local: true };
    const metadata = await npmJson(encodeURIComponent(hostPackage), request);
    return { run, plan: { ...planHosts(metadata, candidate), run } };
  }
  const run = { mode: 'monitor', id: env.GITHUB_RUN_ID, number: Number(env.GITHUB_RUN_NUMBER),
    attempt: env.GITHUB_RUN_ATTEMPT, sha: env.GITHUB_SHA };
  return { run, plan: manifest(join(env.RUNNER_TEMP, 'dsh-plan', 'plan.json')) };
}

async function main() {
  const runtime = resolve(process.env.DSH_MARKET_RUNTIME || '.market-runtime');
  const anchor = resolve(process.env.DSH_HOST_INTEGRATION_ANCHOR || '.host-runtime-fixture/package.json');
  const require = createRequire(anchor);
  const hostManifest = require.resolve('@deepseek-ai/dsh/package.json');
  const version = manifest(hostManifest).version;
  const candidate = manifest(new URL('../package.json', import.meta.url));
  const { run, plan } = await marketPlan(process.env, candidate);
  const lock = manifest(resolve(anchor, '..', 'package-lock.json'));
  verifyMarketHost(plan, run, process.env.DSH_SESSION_HOST_VERSION ?? (run.local ? version : null), version,
    lock.packages['node_modules/@deepseek-ai/dsh']?.integrity);
  const home = mkdtempSync(join(tmpdir(), 'connector-market-'));
  try {
    Object.assign(process.env, { DSH_HOME: home, HOME: home, USERPROFILE: home });
    const market = await loadMarket(runtime, home);
    const host = { version, packages: market.corePackageNames(resolve(hostManifest, '..')) };
    if (!host.packages.has('@deepseek-ai/dsh-mcp-client')) throw new Error('Incomplete DSH installation');
    const report = await inspectMarket({ host, market, candidate });
    if (process.env.DSH_MARKET_OBSERVATION) {
      writeFileSync(process.env.DSH_MARKET_OBSERVATION, JSON.stringify({ ...marketObservation(report), run }));
    }
    console.log(JSON.stringify(report, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const summary = [
        '## dsh-market ' + marketVersion + ' on DSH ' + version,
        'Connector on npm ' + report.npm + '. Default compatibility filter ' + (market.enabled ? 'enabled.' : 'disabled.'),
        ...(report.notice ? ['', '> [!NOTE]', '> ' + report.notice] : []),
        '', 'First page of ' + market.pageSize + ', ' + market.sort + '. Only live search confirms visibility.',
        '', 'Region | Catalog | Stale | Query | All rank | Default | Rank | Target ≤ | Preview | Preview rank | Search',
        '---|---|---|---|---|---|---|---|---|---|---',
        ...searchSummary(report.results),
      ];
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
    }
    return report.ok ? 0 : 1;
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
