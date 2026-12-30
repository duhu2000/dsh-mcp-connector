import { testedHosts } from '../scripts/check-dsh-hosts.mjs';

// Keep the simulated releases ahead of the reviewed matrix, including old-line backfills.
export function upcomingRCs(line, count) {
  const prefix = line + '-rc.';
  const numbers = testedHosts.filter(v => v.startsWith(prefix)).map(v => Number(v.slice(prefix.length)));
  const last = Math.max(0, ...numbers.filter(Number.isSafeInteger));
  return Array.from({ length: count }, (_, i) => prefix + (last + i + 1));
}
