import { testedHosts } from '../scripts/check-dsh-hosts.mjs';

// Keep the simulated releases ahead of the reviewed matrix, including old-line backfills.
export function upcomingRCs(line, count) {
  const prefix = line + '-rc.';
  const numbers = testedHosts.filter(v => v.startsWith(prefix)).map(v => Number(v.slice(prefix.length)));
  const last = Math.max(0, ...numbers.filter(Number.isSafeInteger));
  return Array.from({ length: count }, (_, i) => prefix + (last + i + 1));
}

export const cases = {
  base: ['DSH MCP client and connector agree', 'DSH composes the connector bundle without a version exemption',
    'session tools are hidden', 'installed DSH bridge:', 'real Host → Streamable HTTP:'],
  workspace: ['real DSH first tool declaration', 'real DSH updates project and activated tools on root changes and JSONL resume',
    'real DSH never sends revoked declarations', 'real DSH keeps explicit ownership for nested and shared roots',
    'resource removal, subdirectory access and project switch', ...Array.from({ length: 12 }, (_, i) => 'other ' + i)],
  json: ['startup OAuth consolidation isolates the previous grant catalog: DSH JSON',
    'shared OAuth timeout rollback adopts a peer refresh after foreground return: DSH JSON',
    'session write lock: concurrent Hosts recover after a writer exits (dsh)',
    'session allowlist stops root clients before retiring guards in the installed Cordis loader',
    ...Array.from({ length: 141 }, (_, i) => 'session allowlist ' + i)],
  web: ['DSH Connection admits signed browser sessions on the bind IP and configured hosts'],
};
