import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { hostSignal, testedHosts } from './dsh-monitor.mjs';

export { testedHosts };
// Reviewed release channels. A promotion between two tested builds is still news.
export const reviewedChannels = { latest: '0.3.0-rc.5', next: '0.4.0-rc.1', alpha: '0.4.0-alpha.3' };
const channels = Object.keys(reviewedChannels);
export const connector = 'dsh-mcp-connector';
export const host = '@deepseek-ai/dsh';

export async function npmJson(path, request = fetch) {
  const response = await request('https://registry.npmjs.org/' + path, {
    signal: AbortSignal.timeout(45000), redirect: 'error',
  });
  if (!response.ok) throw Object.assign(new Error('npm HTTP ' + response.status), { status: response.status });
  return response.json();
}

// Mirrors DSH app-boot: engines.dsh takes precedence. Otherwise every DSH peer
// must accept the runtime version, including prereleases, without exemptions.
export function requirements(manifest) {
  return Object.hasOwn(manifest.engines ?? {}, 'dsh')
    ? { 'engines.dsh': manifest.engines.dsh }
    : Object.fromEntries(Object.entries(manifest.peerDependencies ?? {})
      .filter(([name]) => /^@deepseek-ai\/dsh(?:-|$)/.test(name)));
}

export function rejects(manifest, version) {
  return Object.entries(requirements(manifest)).filter(([key, range]) => {
    if (key !== 'engines.dsh' && ['workspace:^', 'workspace:~', 'workspace:*'].includes(range)) return false;
    return typeof range !== 'string' || !range.trim() || !semver.satisfies(version, range, { includePrerelease: true });
  }).map(([name]) => name);
}

export function validateConnector(pkg) {
  if (pkg?.name !== connector || !semver.valid(pkg.version) || !pkg.dsh?.bundle ||
      !pkg.peerDependencies?.['@deepseek-ai/dsh-mcp-client']) throw new Error('Invalid connector manifest');
}

async function readConnectorNext(request) {
  try {
    const pkg = await npmJson(connector + '/next', request);
    validateConnector(pkg);
    return { pkg };
  } catch (error) {
    return { error: error?.status === 404 ? 'not-found' : 'unavailable' };
  }
}

export function readChannels(metadata) {
  if (metadata?.name !== host || !metadata.versions || !metadata['dist-tags']) throw new Error('Invalid DSH registry data');
  const tags = new Map();
  const channelChanges = [];
  for (const channel of channels) {
    const version = metadata['dist-tags'][channel];
    if (version !== reviewedChannels[channel]) {
      channelChanges.push({ channel, from: reviewedChannels[channel], to: version ?? null });
    }
    if (version === undefined && channel !== 'latest') continue;
    if (!semver.valid(version) || metadata.versions[version]?.version !== version) {
      throw new Error('Incomplete DSH channel ' + channel);
    }
    if (!tags.has(version)) tags.set(version, []);
    tags.get(version).push(channel);
  }
  return { tags, channelChanges };
}

export function inspectHosts(metadata, candidate, published) {
  const { tags, channelChanges } = readChannels(metadata);
  validateConnector(candidate);
  if (published !== null) validateConnector(published);
  // A tested 0.4 alpha must not hide 0.3 releases that left a tag between polls.
  const newVersions = Object.keys(metadata.versions).filter(v => semver.valid(v) && semver.gt(v, reviewedChannels.latest));
  const versions = [...new Set([...testedHosts, ...tags.keys(), ...newVersions])].sort(semver.compare);
  const results = versions.map(version => {
    const labels = tags.get(version) ?? [];
    const tested = testedHosts.includes(version);
    const local = rejects(candidate, version);
    const live = published === null ? null : rejects(published, version);
    return { version, channels: labels, tested, local, live, review: !tested };
  });
  return { candidate: candidate.version, published: published?.version ?? null, results, channelChanges,
    candidateOk: results.every(r => r.tested && !r.local.length),
    publishedOk: published === null ? null : results.every(r => r.tested && !r.live.length) };
}

export async function runHostCheck({ request = fetch, candidateOnly = false, env = process.env } = {}) {
  const candidate = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const [metadata, published, next] = await Promise.all([
    npmJson(encodeURIComponent(host), request),
    candidateOnly ? null : npmJson(connector + '/latest', request),
    candidateOnly ? null : readConnectorNext(request),
  ]);
  if (!candidateOnly && published === null) throw new Error('Missing published connector manifest');
  const report = inspectHosts(metadata, candidate, published);
  // The connector tag is independent of the DSH channel of the same name.
  // Compare its own requirements against exactly the same host versions.
  if (next) {
    report.connectorNext = next.error ? { error: next.error } : {
      version: next.pkg.version,
      rejected: report.results.filter(r => rejects(next.pkg, r.version).length).map(r => r.version),
    };
  }
  const tag = report.connectorNext;
  if (!candidateOnly && env.GITHUB_OUTPUT) {
    // Only pass version facts and fixed codes to the notification job.
    const snapshot = {
      at: Date.now(),
      changes: report.channelChanges,
      review: report.results.filter(r => r.review).map(r => r.version),
      local: report.results.filter(r => r.local.length).map(r => r.version),
      live: report.results.filter(r => r.live.length).map(r => r.version),
      connectorNext: tag,
    };
    appendFileSync(env.GITHUB_OUTPUT, 'snapshot=' + JSON.stringify(snapshot) + '\nsignal=' + hostSignal(snapshot) + '\n');
  }
  const headers = ['DSH runtime', 'DSH channel', 'CI coverage', 'Checkout ' + report.candidate];
  if (tag) headers.push('npm latest ' + report.published, 'npm next ' + (tag.version ?? tag.error));
  const verdict = denied => denied ? 'Rejected' : 'Admitted';
  const lines = [
    '## DSH host compatibility',
    ...report.channelChanges.map(c => '- ' + c.channel + ' ' + c.from + ' → ' + (c.to ?? 'removed')),
    '', headers.join(' | '), headers.map(() => '---').join('|'),
    ...report.results.map(r => {
      const row = [r.version, r.channels.join(', ') || 'pinned / untagged',
        r.tested ? 'In matrix' : 'Needs review', verdict(r.local.length)];
      if (tag) row.push(verdict(r.live.length), tag.error ? 'Unknown' : verdict(tag.rejected.includes(r.version)));
      return row.join(' | ');
    }),
  ];
  console.log(JSON.stringify(report, null, 2));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  return report.candidateOk && (candidateOnly || (report.publishedOk && !tag.error && !tag.rejected.length)) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runHostCheck({ candidateOnly: process.argv.includes('--candidate') })
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error('DSH version or npm manifest check unavailable.'); process.exitCode = 1; });
}
