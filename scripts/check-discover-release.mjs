import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { compareVersions } from '../lib/version-status.js';

const indexPath = 'distribution/dsh-index/index.json';

function connectorVersion(json) {
  const plugin = JSON.parse(json).plugins.find(entry => entry.name === 'dsh-mcp-connector');
  const version = plugin?.versions[0]?.version;
  if (!version) throw new Error('Missing connector version in Discover index');
  return version;
}

export async function checkDiscoverRelease(github, repo, tag, branch) {
  const released = tag.slice(1);
  const generated = readFileSync(indexPath, 'utf8');
  const latest = connectorVersion(generated);
  const base = execFileSync('git', ['show', 'HEAD:' + indexPath], { encoding: 'utf8' });
  if (compareVersions(latest, released) > 0 || compareVersions(connectorVersion(base), released) > 0) {
    console.log('A newer connector version is already published or indexed. Skipping ' + tag);
    return false;
  }
  if (latest !== released) throw new Error('Generated npm latest ' + latest + ' does not match verified ' + tag);

  if (generated === base) return false;

  // A newer release may already have a PR awaiting review while main still pins the old version.
  try {
    const { data } = await github.rest.repos.getContent({ ...repo, path: indexPath, ref: branch });
    const pending = connectorVersion(Buffer.from(data.content, 'base64').toString('utf8'));
    if (compareVersions(pending, released) > 0) {
      console.log('Keeping the newer pending index for ' + pending);
      return false;
    }
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  return true;
}
