import semver from 'semver';
import { host, readChannels, rejects, requirements, testedHosts, validateConnector } from './check-dsh-hosts.mjs';

// Policy is independent of the checkout being tested. Historical releases
// retain their specific CI suites, not a claim of full modern coverage.
const historical = '^0.1.1-rc.2 || >=0.2.0-rc.1 <0.3.0-0';
const modern = '0.3.0-alpha.1 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0';
const policy = historical + ' || ' + modern;
const options = { includePrerelease: true };
const special = {
  '0.2.1-rc.2': 'visibility', '0.2.1-rc.3': 'visibility',
  '0.2.2-rc.1': 'smart', '0.2.3-alpha.3': 'injection',
};
export const platforms = ['ubuntu-latest', 'windows-latest'];

export function groupsFor(version) {
  if (!semver.satisfies(version, modern, options)) return [];
  const groups = ['base'];
  if (semver.gte(version, '0.3.0-rc.4')) groups.push('workspace', 'json');
  if (semver.gte(version, '0.3.0-rc.5')) groups.push('web');
  return groups;
}

export function integrityOf(pkg) {
  const value = pkg?.dist?.integrity;
  if (typeof value !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)) {
    throw new Error('Missing or invalid integrity for ' + pkg?.version);
  }
  return value;
}

export function planHosts(metadata, candidate, previous = {}) {
  const { tags } = readChannels(metadata);
  const channels = Object.fromEntries(['latest', 'next', 'alpha'].map(k => [k, metadata['dist-tags'][k] ?? null]));
  validateConnector(candidate);
  const catalog = {};
  const cordisRanges = {}, loaderRanges = {};
  const hosts = [];
  const legacy = [];
  const review = [];
  const changed = [];
  const errors = [];
  const versions = Object.keys(metadata.versions);
  for (const version of versions) {
    const pkg = metadata.versions[version];
    if (semver.valid(version) !== version || pkg?.name !== host || pkg.version !== version) {
      throw new Error('Inconsistent DSH registry entry');
    }
    catalog[version] = integrityOf(pkg);
    if (pkg.dependencies?.['@deepseek-ai/cordis']) cordisRanges[version] = pkg.dependencies['@deepseek-ai/cordis'];
    const loader = pkg.dependencies?.['@deepseek-ai/cordis-plugin-loader'];
    if (loader) loaderRanges[version] = loader;
  }

  for (const version of [...testedHosts, ...Object.keys(special), ...Object.keys(previous)]) {
    if (!catalog[version] && semver.satisfies(version, policy, options)) throw new Error('Missing DSH ' + version);
  }
  for (const version of versions.sort(semver.compare)) {
    const integrity = catalog[version];
    const channels = tags.get(version) ?? [];
    const groups = groupsFor(version);
    if (previous[version] && previous[version] !== integrity) changed.push(version);
    if (groups.length) hosts.push({ version, integrity, channels, groups });
    else if (special[version]) legacy.push({ version, integrity, channels, groups: [special[version]] });
    else if (channels.length || semver.gte(version, '0.3.0-0') ||
      (Object.keys(previous).length && !previous[version] && semver.satisfies(version, historical, options))) {
      review.push(version);
    }
    if (channels.includes('latest') && !semver.satisfies(version, policy, options)) {
      errors.push('Unsupported default DSH ' + version);
    }
    if (semver.satisfies(version, policy, options) && rejects(candidate, version).length) {
      errors.push('Checkout rejects DSH ' + version);
    }
  }
  for (const version of changed) errors.push('Changed DSH integrity ' + version);
  for (const [key, range] of Object.entries(requirements(candidate))) {
    if (key !== 'engines.dsh' && ['workspace:^', 'workspace:~', 'workspace:*'].includes(range)) continue;
    if (typeof range !== 'string' || !range.trim() || !semver.validRange(range, options) ||
        !semver.subset(policy, range, options)) errors.push('Reduced DSH support in ' + key);
  }
  const matrix = hosts.flatMap(({ version, integrity, groups }) =>
    platforms.map(os => ({ version, integrity, os, groups })));
  return { catalog, channels, hosts, legacy, review, changed, errors, matrix, cordisRanges, loaderRanges };
}
