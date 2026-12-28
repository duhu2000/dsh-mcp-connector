import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { testedHosts } from '../scripts/check-dsh-hosts.mjs';
import { planHosts } from '../scripts/dsh-host-plan.mjs';
import { planRun, summarize } from '../scripts/dsh-regression.mjs';

const candidate = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const pkg = { ...candidate, dist: { integrity } };
const packages = { latest: pkg, next: pkg };
const run = { id: '100', attempt: '1', sha: 'a'.repeat(40), mode: 'monitor' };
function scan(extra = []) {
  const name = '@deepseek-ai/dsh';
  const versions = [...testedHosts, ...extra, '0.2.1-rc.2', '0.2.1-rc.3', '0.2.2-rc.1', '0.2.3-alpha.3'];
  return planHosts({ name, 'dist-tags': { latest: testedHosts.at(-1) },
    versions: Object.fromEntries(versions.map(version => [version, { version, name, dist: { integrity } }])) }, candidate);
}
const plan = (options = {}) => planRun({ scan: scan(), candidate, run, packages, suite: 'a', ...options });
const cases = {
  base: ['DSH MCP client and connector agree', 'DSH composes the connector bundle without a version exemption',
    'session tools are hidden', 'installed DSH bridge:', 'real Host → Streamable HTTP:'],
  workspace: ['real DSH first tool declaration', 'real DSH updates project and activated tools on root changes and JSONL resume',
    'real DSH never sends revoked declarations', 'real DSH keeps explicit ownership for nested and shared roots',
    'resource removal, subdirectory access and project switch', ...Array.from({ length: 12 }, (_, i) => 'other ' + i)],
  json: ['startup OAuth consolidation isolates the previous grant catalog: DSH JSON',
    'shared OAuth timeout rollback adopts a peer refresh after foreground return: DSH JSON',
    'session write lock: concurrent Hosts recover after a writer exits (dsh)',
    ...Array.from({ length: 142 }, (_, i) => 'session allowlist ' + i)],
  web: ['DSH Connection admits signed browser sessions on the bind IP and configured hosts'],
};
function reports(p) {
  return p.rows.map(row => ({ row: structuredClone(row), node: '24.22.3', content: 'a'.repeat(64),
    components: ['app-boot', 'tools', 'scope', 'mcp-client', ...(row.groups.includes('workspace')
      ? ['workspace', 'agent-loop', 'storage-domain', 'storage-json'] : []),
    ...(row.groups.includes('web') ? ['client-connection'] : [])],
    results: row.groups.map(group => ({ group, names: cases[group], ok: true })) }));
}

test('coalesce identical packages, retain channel ownership and run only new hosts on the next poll', () => {
  const first = plan();
  assert.equal(first.rows.length, 40);
  const previous = summarize(first, reports(first), packages);
  assert.equal(previous.ok, true);
  assert.equal(plan({ previous }).rows.length, 0);
  const next = plan({ previous, scan: scan(['0.4.0-rc.2']) });
  assert.equal(next.rows.length, 4);
  assert.ok(next.rows.every(row => row.version === '0.4.0-rc.2'));
  assert.equal(plan({ previous: summarize(next, reports(next), packages), scan: scan(['0.4.0-rc.2']) }).rows.length, 0);
  assert.equal(plan({ previous, suite: 'b' }).rows.length, 40);
  assert.equal(plan({ previous, run: { ...run, mode: 'main' } }).rows.length, 20);
});

test('full run checks one attempt, every platform, exact target, all groups and actual test cases', () => {
  const p = plan({ run: { ...run, mode: 'main' } });
  assert.equal(summarize(p, reports(p)).ok, true);
  for (const mutate of [
    list => list.pop(), list => list.push(list[0]), list => { list[0].row.run.attempt = '2'; },
    list => { list[0].row.os = 'windows-latest'; }, list => { list[0].row.target.kind = 'npm'; },
    list => { list[0].row.integrity = 'wrong'; }, list => { list[0].content = ''; },
    list => { list[0].components = []; }, list => { list[0].results[0].ok = false; },
    list => list.at(-1).results.pop(), list => { list.at(-1).results[1].names = []; },
    list => { list[0].row.run.id = '99'; },
  ]) {
    const list = reports(p);
    mutate(list);
    assert.equal(summarize(p, list).ok, false, String(mutate));
  }
  assert.equal(summarize({ ...p, rows: [] }, []).ok, false);
  assert.equal(summarize(p, reports(p), {}, 'cancelled').ok, false);
});

test('four untagged and tagged additions produce 28 distinct full checks and eight incremental checks per object', () => {
  const extra = ['0.3.0-rc.6', '0.4.0-rc.2', '0.4.0-rc.3', '0.4.0-rc.4'];
  const updated = scan(extra);
  const full = plan({ scan: updated, run: { ...run, mode: 'main' } });
  assert.equal(full.rows.length, 28);
  assert.equal(summarize(full, reports(full)).ok, true);
  const first = plan();
  const added = plan({ scan: updated, previous: summarize(first, reports(first), packages) });
  assert.equal(added.rows.length, 16);
  assert.equal(new Set(added.rows.map(r => [r.target.kind, r.version, r.os].join('/'))).size, 16);
  assert.ok(added.rows.every(r => extra.includes(r.version)));
  const complete = summarize(added, reports(added), packages);
  assert.equal(complete.ok, true);
  assert.equal(plan({ scan: updated, previous: complete }).rows.length, 0);
});

test('incomplete retries retain faults, later package success only clears its own channel', () => {
  const first = plan();
  const list = reports(first);
  const bad = list.find(r => r.row.target.kind === 'npm' && r.row.os === 'windows-latest');
  bad.results[0].ok = false;
  const previous = summarize(first, list, packages);
  assert.equal(previous.faults.length, 2);
  const retry = plan({ previous });
  assert.equal(retry.rows.length, 1);
  const missing = summarize(retry, [], packages);
  assert.deepEqual(missing.faults, previous.faults);
  const updated = { ...packages, latest: { ...pkg, version: '0.2.137' } };
  const swapped = plan({ previous: missing, packages: updated });
  assert.equal(swapped.rows.length, 21);
  const fixed = summarize(swapped, reports(swapped).filter(r => r.row.labels.includes('latest')), updated);
  assert.equal(fixed.faults.length, 1);
  assert.match(fixed.faults[0].key, /^next\//);
  const stale = summarize(retry, reports(retry), updated);
  assert.equal(stale.ok, false);
  assert.ok(stale.faults.some(f => f.key.startsWith('latest/')));
  assert.equal(plan({ previous: null }).rows.length, 40);
});

test('a declaration rejection is recorded before execution without blocking the other object', () => {
  const stale = { ...pkg, engines: { dsh: '0.3.0-alpha.1' } };
  const p = plan({ packages: { latest: pkg, next: stale } });
  assert.equal(p.rejected.length, 18);
  assert.equal(p.rows.filter(r => r.target.kind === 'main').length, 20);
  assert.equal(summarize(p, [], packages).ok, false);
});

test('a late attempt, unavailable npm channel and unreported combinations require another poll', () => {
  const p = plan();
  const previous = summarize(p, reports(p), packages);
  const partial = plan({ previous, packages: { latest: pkg } });
  const state = summarize(partial, [], { latest: pkg }, 'skipped');
  assert.equal(state.ok, false);
  assert.equal(plan({ previous: state }).rows.length, 20);
  const next = plan({ run: { ...run, attempt: '2' } });
  assert.equal(summarize(next, reports(p), packages).ok, false);
  assert.equal(summarize({ ...p, rows: p.rows.slice(1) }, reports(p).slice(1), packages).ok, false);
});

test('a cancelled matrix cannot clear a previous fault even when its artifacts arrived', () => {
  const initial = plan();
  const list = reports(initial);
  list[1].results[0].ok = false;
  const previous = summarize(initial, list, packages);
  const retry = plan({ previous });
  const partial = summarize(retry, reports(retry), packages, 'cancelled');
  assert.deepEqual(partial.faults, previous.faults);
  assert.equal(plan({ previous: partial }).rows.length, 1);
});

test('a push has full CI, while monitor keeps the actual source SHA for existing successful hosts', () => {
  const initial = plan();
  const previous = summarize(initial, reports(initial), packages);
  const newRun = { ...run, id: '101', sha: 'b'.repeat(40) };
  const poll = plan({ previous, run: newRun, scan: scan(['0.4.0-rc.2']) });
  assert.equal(poll.rows.length, 4);
  assert.equal(poll.slots['main/0.4.0-rc.1/windows-latest'].source.sha, run.sha);
  assert.equal(plan({ previous, run: { ...newRun, mode: 'main' } }).rows.length, 20);
});

test('a late rerun cannot replace a newer monitor checkpoint, and partial history is rechecked', () => {
  const initial = plan({ run: { ...run, number: 12 } });
  const previous = summarize(initial, reports(initial), packages);
  assert.throws(() => plan({ previous, run: { ...run, number: 11, attempt: '2' } }), /older/i);
  const next = { ...run, number: 13 };
  delete previous.slots['latest/0.3.0-alpha.1/windows-latest'].source;
  const partial = plan({ previous, run: next });
  assert.equal(partial.rows.length, 1);
  assert.deepEqual(partial.rows[0].labels, ['latest']);
  const recovered = summarize(partial, reports(partial), packages);
  const idle = plan({ previous: recovered, run: { ...run, number: 14 } });
  assert.equal(idle.rows.length, 0);
  assert.equal(summarize(idle, [], packages, 'skipped').ok, true);
});
