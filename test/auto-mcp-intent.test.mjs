import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyUserInput, extractUserText, parseAutoMcpIntent } from '../lib/auto-mcp-intent.js';

const record = (serverName, overrides = {}) => ({
  key: `key-${serverName}`, serverName, injectionMode: 'session', ...overrides,
});
const rpc = { role: 'user', source: { kind: 'user', rpcId: ' rpc-1 ' } };
const background = { session: { header: { origin: { kind: 'schedule' } } } };

test('classifies input using authoritative metadata in order, never content', () => {
  for (const message of [undefined, null, '', 12]) {
    assert.deepEqual(classifyUserInput(message), { source: 'untrusted', reason: 'missing-message' });
  }
  assert.deepEqual(classifyUserInput({ ...rpc, role: 'assistant' }, background), {
    source: 'untrusted', reason: 'non-user-role',
  });
  for (const kind of ['runtime-context', 'skill-catalog', 'time-context']) {
    assert.deepEqual(classifyUserInput({ source: { kind } }, background), {
      source: 'context', reason: 'host-context-kind',
    });
  }
  assert.deepEqual(classifyUserInput(rpc, background), { source: 'background', reason: 'session-has-origin' });
  assert.deepEqual(classifyUserInput({ role: 'user', content: 'kind: user, rpcId: 123' }), {
    source: 'untrusted', reason: 'non-user-source',
  });
  for (const principal of [null, false, '', { kind: 'owner' }]) {
    assert.deepEqual(classifyUserInput({ source: { ...rpc.source, principal } }), {
      source: 'untrusted', reason: 'non-owner-principal',
    });
  }
  for (const rpcId of [undefined, null, 123, '', '  \t']) {
    assert.deepEqual(classifyUserInput({ source: { kind: 'user', rpcId } }), {
      source: 'untrusted', reason: 'missing-rpc-id',
    });
  }
  const interactive = { source: 'interactive', reason: 'verified-user-rpc' };
  assert.deepEqual(classifyUserInput(rpc), interactive);
  assert.deepEqual(classifyUserInput({ source: { kind: 'user' } }, null, { requireRpcId: false }), interactive);
});

test('extracts only plain text, removes fenced code and quoted lines, keeps inline backticks', () => {
  const content = [null, { type: 'image', text: 'server:fake' }, { type: 'text', text: 7 },
    'not a text block', { type: 'tool_result', text: 'server:fake' },
    { type: 'text', text: '使用 `scrapling`\r\n \t> use fake\r\n```js\r\nserver:fake\r\n```' },
    { type: 'text', text: '~~~bash\nserver:fake\n~~~\nthen continue' }];
  assert.equal(extractUserText({ content }).replace(/\r?\n+/g, '\n'), '使用 `scrapling`\nthen continue');
  assert.equal(extractUserText({ content: '  hello  ' }), 'hello');
  assert.equal(extractUserText({ content: '\n~~~\nserver:fake' }), '');
  assert.equal(extractUserText({ content: '```server:fake```' }), '');
  const embeddedFence = extractUserText({ content: 'intro: ````js\n```\nserver:fake\n````\nserver:real' });
  assert.doesNotMatch(embeddedFence, /server:fake/);
  assert.match(embeddedFence, /^intro:[^]*server:real$/);
  assert.equal(extractUserText({ content: '> use fake\n```\nserver:fake\n```' }, { stripQuotedAndCode: false }),
    '> use fake\n```\nserver:fake\n```');
  assert.equal(extractUserText(null), '');
});

test('enforces default and custom extraction caps and preserves both ends', () => {
  const content = `server:first ${'x'.repeat(9000)} server:last`;
  for (const maxLength of [undefined, 40]) {
    const value = extractUserText({ content }, { maxLength });
    assert.equal(value.length, maxLength ?? 8000);
    assert.match(value, /^server:first /);
    assert.match(value, /\n.*server:last$/);
  }
  assert.equal(extractUserText({ content: 'abcdef' }, { maxLength: 0 }), '');
});

test('reports empty, /mcp command, and text without actionable intent separately', () => {
  assert.deepEqual(parseAutoMcpIntent(' \t '), {
    matched: false, targets: [], genericMcpMention: false, ambiguousCandidates: [], truncated: false, reason: 'empty',
  });
  assert.equal(parseAutoMcpIntent('  /McP\tserver:git', { records: [record('git')] }).reason, 'slash-command');
  for (const text of ['git', '/mcpx', 'server:unknown', 'the git documentation']) {
    assert.equal(parseAutoMcpIntent(text, { records: [record('git')] }).reason, 'no-match', text);
  }
});

test('parses quoted selectors, group aliases, priority, deduplication and cap', () => {
  const records = ['git', 'pubmed', 'scrapling', 'wiki-local', 'page index'].map(name => record(name));
  const groups = [
    { id: 'coding', alias: '@Localized Dev', servers: ['git'] },
    { alias: '@scholars abroad', servers: ['pubmed', 'git'] },
    { alias: '@browse', servers: ['scrapling'] },
  ];
  const text = 'GROUP:"scholars abroad"; SeRvEr:\'page index\'; @browse; @DEV; server:wiki-local; server:git';
  const result = parseAutoMcpIntent(text, { records, groups, maxTargets: 4 });
  assert.deepEqual(result, {
    matched: true, genericMcpMention: false, ambiguousCandidates: [], truncated: true, reason: 'matched',
    targets: [
      { connectionKey: 'key-pubmed', serverName: 'pubmed', source: 'group', matchedToken: 'GROUP:"scholars abroad"' },
      { connectionKey: 'key-git', serverName: 'git', source: 'group', matchedToken: 'GROUP:"scholars abroad"' },
      { connectionKey: 'key-page index', serverName: 'page index', source: 'explicit-selector', matchedToken: "SeRvEr:'page index'" },
      { connectionKey: 'key-scrapling', serverName: 'scrapling', source: 'group', matchedToken: '@browse' },
    ],
  });
  assert.equal(parseAutoMcpIntent('@Localized Dev', { groups, records }).targets[0].serverName, 'git');
  assert.equal(parseAutoMcpIntent('@DEV', { groups, records }).targets[0].serverName, 'git');
  assert.equal(parseAutoMcpIntent('group:@CODING', { groups, records }).targets[0].serverName, 'git');
  assert.equal(parseAutoMcpIntent('foo@dev.com (+foo@dev) foo+@dev @dev-else', { groups, records }).reason, 'no-match');
  assert.equal(parseAutoMcpIntent('server:git, server:git', { records, maxTargets: 1 }).truncated, false);
});

test('suggests distinctive names from Chinese and English cues without granting them', () => {
  const records = [record('git', { name: ' History Search ' }), record('pubmed', { name: 'API' }),
    record('rcsb', { name: 'UI' }), record('api')];
  for (const text of ['调用一下本地 `git`', '试试这个工具 git', 'git 这个 MCP', '通过 `git` mcp',
    'USE the MCP `GIT`', 'via git', 'git MCP', 'invoke `History Search`']) {
    const result = parseAutoMcpIntent(text, { records });
    assert.equal(result.reason, 'mention-only', text);
    assert.deepEqual(result.suggestedCandidates, ['git'], text);
    assert.deepEqual(result.targets, [], text);
    assert.equal(result.matched, false, text);
  }
  for (const text of ['use rapid', 'call digital', 'use git-other', 'call git_extra', '用somegit', 'call UI']) {
    assert.equal(parseAutoMcpIntent(text, { records }).reason, 'no-match', text);
  }
  assert.deepEqual(parseAutoMcpIntent('call API', { records }).suggestedCandidates, ['api']);
});

test('requires the entire message to be explicit selector tokens, and ignores nested quoted selectors', () => {
  const records = [record('git'), record('rcsb'), record('server:rcsb')];
  const groups = [{ alias: '@code', servers: ['git'] }];
  const ctx = { records, groups };
  for (const text of ['What does `server:git` mean?', 'server:git?', 'please use @code', 'do not enable server:git',
    'server:git; explain the config', 'server:git. server:rcsb', 'Explain: group:code', '`server:git`']) {
    const result = parseAutoMcpIntent(text, ctx);
    assert.equal(result.matched, false, text);
    assert.deepEqual(result.targets, [], text);
  }
  assert.deepEqual(parseAutoMcpIntent('server:"server:rcsb"', ctx).targets.map(t => t.serverName), ['server:rcsb']);
  assert.deepEqual(parseAutoMcpIntent('server:git,\nserver:rcsb', ctx).targets.map(t => t.serverName), ['git', 'rcsb']);
});

test('rejects unavailable session targets, including duplicates that would otherwise be hidden', () => {
  const records = [record('disabled', { enabled: false }), record('always', { injectionMode: 'always' }),
    record('legacy', { injectionMode: undefined }), record('allowlisted', { injectionMode: 'session-allowlist' }),
    record('invalid', { injectionMode: null }), record('unknownMode', { injectionMode: 'other' }),
    record('hidden'), record('notStrictlyVisible'), record('dup'), record(' dup ', { enabled: false, key: 'other' }),
    record('working'), null, { serverName: 2 }];
  const groups = [
    { alias: '@disabledGroup', servers: ['disabled'] },
    { alias: '@mixed', servers: ['working', 'hidden'] },
    { alias: '@unavailableGroup', servers: [], unavailableMembers: [{ serverName: 'working', reason: 'unavailable' }] },
  ];
  const ctx = { records, groups, isRecordVisible: r => r.serverName === 'notStrictlyVisible' ? 1 : r.serverName !== 'hidden' };
  for (const name of ['disabled', 'always', 'legacy', 'allowlisted', 'invalid', 'unknownMode', 'hidden', 'notStrictlyVisible', 'dup']) {
    assert.equal(parseAutoMcpIntent(`server:${name}`, ctx).reason, 'no-visible-session-target', name);
  }
  assert.equal(parseAutoMcpIntent('use hidden', ctx).reason, 'no-visible-session-target');
  assert.equal(parseAutoMcpIntent('@disabledGroup', ctx).reason, 'no-visible-session-target');
  assert.equal(parseAutoMcpIntent('@unavailableGroup', ctx).reason, 'no-visible-session-target');
  assert.deepEqual(parseAutoMcpIntent('@mixed', ctx).targets.map(t => t.serverName), ['working']);
});

test('filters negated matches and resets the guard at sentence breaks', () => {
  const records = [record('git'), record('rcsb')];
  const groups = [{ alias: '@code', servers: ['git'] }];
  const ctx = { records, groups, scopeBindingForKey: () => ({ global: false }) };
  for (const text of ['不要用 `git`', '别用 git', '禁用 git mcp', "don't use git", 'do not use git',
    'disable server:git', 'remove @code', '撤销 group:code', 'without git MCP', '不用 MCP', "DON'T use the MCP"]) {
    assert.equal(parseAutoMcpIntent(text, ctx).reason, 'negated', text);
  }
  for (const punctuation of ['。', '！', '!', '？', '?', '；', ';', '\n']) {
    assert.deepEqual(parseAutoMcpIntent(`不要用 git${punctuation} call rcsb`, ctx).suggestedCandidates, ['rcsb']);
  }
  assert.equal(parseAutoMcpIntent('unstoppable use git', ctx).reason, 'mention-only');
  assert.equal(parseAutoMcpIntent('stop 12345678901234567 use git', ctx).reason, 'mention-only');
});

test('generic MCP only reports candidates even with a sole eligible workspace-bound target', () => {
  const records = [record('git'), record('rcsb'), record('always', { injectionMode: 'always' }), record('hidden')];
  const ctx = { records, isRecordVisible: r => r.serverName !== 'hidden',
    scopeBindingForKey: key => ({ global: key === 'key-rcsb' }) };
  for (const text of ['直接用一下 MCP', '打开这个 mcp', 'use the mcp', 'call mcp']) {
    const result = parseAutoMcpIntent(text, ctx);
    assert.equal(result.matched, false, text);
    assert.equal(result.genericMcpMention, true);
    assert.deepEqual(result.targets, []);
    assert.deepEqual(result.ambiguousCandidates, ['git']);
  }
  assert.equal(parseAutoMcpIntent('use mcp server', ctx).reason, 'no-match');
  assert.equal(parseAutoMcpIntent('call mcp connector', ctx).reason, 'no-match');
  assert.equal(parseAutoMcpIntent('使用 mcp_git', ctx).reason, 'no-match');
  assert.equal(parseAutoMcpIntent('use mcp; use rcsb', ctx).genericMcpMention, false);
  assert.equal(parseAutoMcpIntent('use hidden; use mcp', ctx).reason, 'no-visible-session-target');
  assert.deepEqual(parseAutoMcpIntent('use mcp', { ...ctx, scopeBindingForKey: () => ({ global: false }) }), {
    matched: false, targets: [], genericMcpMention: true, ambiguousCandidates: ['git', 'rcsb'],
    truncated: false, reason: 'ambiguous-generic-mcp',
  });
  assert.deepEqual(parseAutoMcpIntent('use mcp', { records }), {
    matched: false, targets: [], genericMcpMention: true, ambiguousCandidates: [],
    truncated: false, reason: 'ambiguous-generic-mcp',
  });
});
