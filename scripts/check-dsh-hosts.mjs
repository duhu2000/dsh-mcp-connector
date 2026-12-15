import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import semver from 'semver';

// A new release needs an explicit review even when a broad peer range admits it.
// These are the hosts we exercise end to end in the host-03 CI matrix.
export const testedHosts = ['0.3.0-rc.1', '0.3.0-rc.2'];
// Reviewed release channels. A promotion between two tested builds is still news.
export const reviewedChannels = { latest: '0.3.0-rc.2', next: '0.3.0-rc.2', alpha: '0.3.0-alpha.1' };
// Acknowledging a tag change must never silently waive a new host.
const excludedAlpha = '0.3.0-alpha.1';
const channels = Object.keys(reviewedChannels);
const connector = 'dsh-mcp-connector';
const host = '@deepseek-ai/dsh';

export async function npmJson(path, request = fetch) {
  const response = await request('https://registry.npmjs.org/' + path, {
    signal: AbortSignal.timeout(45000), redirect: 'error',
  });
  if (!response.ok) throw new Error('npm HTTP ' + response.status);
  return response.json();
}

// Mirrors DSH app-boot: engines.dsh takes precedence. Otherwise every DSH peer
// must accept the runtime version, including prereleases, without exemptions.
export function rejects(manifest, version) {
  const requirements = Object.hasOwn(manifest.engines ?? {}, 'dsh')
    ? { 'engines.dsh': manifest.engines.dsh }
    : Object.fromEntries(Object.entries(manifest.peerDependencies ?? {})
      .filter(([name]) => /^@deepseek-ai\/dsh(?:-|$)/.test(name)));
  return Object.entries(requirements).filter(([key, range]) => {
    if (key !== 'engines.dsh' && ['workspace:^', 'workspace:~', 'workspace:*'].includes(range)) return false;
    return typeof range !== 'string' || !range.trim() || !semver.satisfies(version, range, { includePrerelease: true });
  }).map(([name]) => name);
}

export function inspectHosts(metadata, candidate, published) {
  if (metadata?.name !== host || !metadata.versions || !metadata['dist-tags']) throw new Error('Invalid DSH registry data');
  for (const pkg of published === null ? [candidate] : [candidate, published]) {
    if (pkg?.name !== connector || !semver.valid(pkg.version) || !pkg.dsh?.bundle ||
        !pkg.peerDependencies?.['@deepseek-ai/dsh-mcp-client']) throw new Error('Invalid connector manifest');
  }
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
  // Also notice releases that appeared and left a moving tag between polls.
  const newestTested = semver.rsort([...testedHosts])[0];
  const newVersions = Object.keys(metadata.versions).filter(v => semver.valid(v) && semver.gt(v, newestTested));
  const versions = [...new Set([...testedHosts, ...tags.keys(), ...newVersions])].sort(semver.compare);
  const results = versions.map(version => {
    const labels = tags.get(version) ?? [];
    const excluded = version === excludedAlpha && labels.length === 1 && labels[0] === 'alpha';
    const tested = testedHosts.includes(version);
    const local = rejects(candidate, version);
    const live = published === null ? null : rejects(published, version);
    return { version, channels: labels, tested, excluded, local, live,
      review: !tested && !excluded };
  });
  return { candidate: candidate.version, published: published?.version ?? null, results, channelChanges,
    candidateOk: results.every(r => r.excluded || (!r.review && !r.local.length)),
    publishedOk: published === null ? null : results.every(r => r.excluded || (!r.review && !r.live.length)) };
}

export async function runHostCheck({ request = fetch, candidateOnly = false } = {}) {
  const candidate = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const [metadata, published] = await Promise.all([
    npmJson(encodeURIComponent(host), request),
    candidateOnly ? null : npmJson(connector + '/latest', request),
  ]);
  if (!candidateOnly && published === null) throw new Error('Missing published connector manifest');
  const report = inspectHosts(metadata, candidate, published);
  if (!candidateOnly && process.env.GITHUB_OUTPUT) {
    // Only pass version facts to the separate, privileged notification job.
    const snapshot = {
      changes: report.channelChanges,
      review: report.results.filter(r => r.review).map(r => r.version),
      local: report.results.filter(r => !r.excluded && r.local.length).map(r => r.version),
      live: report.results.filter(r => !r.excluded && r.live.length).map(r => r.version),
    };
    appendFileSync(process.env.GITHUB_OUTPUT, 'snapshot=' + JSON.stringify(snapshot) + '\n');
  }
  const lines = [
    '## DSH host compatibility',
    ...report.channelChanges.map(c => '- ' + c.channel + ' ' + c.from + ' → ' + (c.to ?? 'removed')),
    '', 'Runtime | Channel | CI coverage | Checkout ' + report.candidate + (candidateOnly ? ' | npm not checked' : ' | npm ' + report.published),
    '---|---|---|---|---',
    ...report.results.map(r => [r.version, r.channels.join(', ') || 'pinned / untagged',
      r.excluded ? 'Excluded alpha' : r.tested ? 'In matrix' : 'Needs review',
      r.local.length ? 'Rejected' : 'Admitted', candidateOnly ? '–' : r.live.length ? 'Rejected' : 'Admitted'].join(' | ')),
  ];
  console.log(JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  return report.candidateOk && (candidateOnly || report.publishedOk) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runHostCheck({ candidateOnly: process.argv.includes('--candidate') })
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error('DSH version or npm manifest check unavailable.'); process.exitCode = 1; });
}
