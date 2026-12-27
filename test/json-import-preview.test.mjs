import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewJsonEntries } from '../lib/connectors/json-import-preview.js';
import { createTranslator } from '../lib/i18n/index.js';

const options = { t: createTranslator('zh-CN') };
const http = { url: 'https://example.test/mcp' };
const stdio = { command: 'C:\\Program Files\\MCP Server\\server.exe' };
const map = (size, value = 'value') => Object.fromEntries(Array.from({ length: size }, (_, id) => [`Key_${id}`, value]));
const fixtures = {
  mcpServers: (sample) => JSON.stringify({ mcpServers: { demo: sample, valid: http } }),
  connections: (sample) => JSON.stringify({ connections: [{ name: 'demo', ...sample }, { name: 'valid', ...http }] }),
};

test('serverName errors identify the source field and leave other preview items selectable', () => {
  const long = 's'.repeat(33);
  const cases = [
    [{ mcpServers: { [long]: http, valid: http } }, 'mcpServers.' + long],
    [{ connections: [{ ...stdio, name: long }, { ...http, name: 'valid' }] }, 'connections[0].name'],
    [{ mcpServers: { demo: { ...stdio, serverName: long }, valid: http } }, 'mcpServers.demo.serverName'],
    [{ connections: [{ ...http, name: 'demo', serverName: long }, { ...http, name: 'valid' }] }, 'connections[0].serverName'],
  ];
  for (const [input, path] of cases) {
    const [bad, good] = previewJsonEntries(JSON.stringify(input), options);
    assert.equal(bad.record, undefined);
    assert.equal(bad.issues[0].path, path);
    assert.match(bad.issues[0].message, /serverName.*32/);
    assert.doesNotMatch(bad.issues[0].message, new RegExp(long));
    assert.equal(good.record.key, 'json-valid');
  }
});

for (const [format, input] of Object.entries(fixtures)) {
  test(`${format}: CGNAT HTTP requires explicit consent on the imported entry`, () => {
    const url = 'http://100.96.1.2/mcp';
    const [unconfirmed, valid] = previewJsonEntries(input({ url }), options);
    assert.match(unconfirmed.issues[0].message, /allowInsecurePrivateNetwork=true/);
    assert.ok(valid.record);
    const [approved, other] = previewJsonEntries(input({ url, allowInsecurePrivateNetwork: true }), options);
    assert.equal(approved.record.allowInsecurePrivateNetwork, true);
    assert.equal(other.record.allowInsecurePrivateNetwork, undefined);
  });

  test(`${format}: injection mode errors are localized to the entry, never echo the value`, () => {
    const [invalid, valid] = previewJsonEntries(input({ ...http, injectionMode: 'unrecognized-value' }), options);
    assert.equal(invalid.record, undefined);
    assert.match(invalid.issues[0].path, /\.injectionMode$/);
    assert.doesNotMatch(JSON.stringify(invalid.issues), /unrecognized-value/);
    assert.ok(valid.record);
    const [restricted] = previewJsonEntries(input({
      ...stdio, injectionMode: 'session-allowlist', sessionAllowlist: { sessionIds: ['forged'] },
    }), options);
    assert.equal(restricted.record.injectionMode, 'session-allowlist');
    assert.deepEqual(restricted.record.sessionAllowlist, { sessionIds: [] });
  });

  test(`B05 ${format}: eight limits at N−1, N, and N+1`, () => {
    const base = format === 'mcpServers' ? 'mcpServers.demo' : 'connections[0]';
    for (const [field, limit, make] of [
      ['args', 64, size => ({ ...stdio, args: Array(size).fill('abc') })],
      ['args[0]', 512, size => ({ ...stdio, args: ['😀' + 'a'.repeat(size - 2)] })],
      ['command', 512, size => ({ command: 'a'.repeat(size) })],
      ['url', 2048, size => ({ url: 'https://example.test/'.padEnd(size, 'a') })],
      ['env', 64, size => ({ ...stdio, env: map(size) })],
      ['env.Key_0', 4096, size => ({ ...stdio, env: map(1, 'a'.repeat(size)) })],
      ['headers', 64, size => ({ ...http, headers: map(size) })],
      ['headers.Key_0', 4096, size => ({ ...http, headers: map(1, 'a'.repeat(size)) })],
    ]) {
      for (const size of [limit - 1, limit, limit + 1]) {
        const [entry, valid] = previewJsonEntries(input(make(size)), options);
        const label = `${field} @ ${size}`;
        assert.ok(valid.record, label);
        assert.equal(Boolean(entry.record), size <= limit, label);
        assert.deepEqual(entry.issues.map(issue => issue.path), size > limit ? [`${base}.${field}`] : [], label);
      }
    }
  });

  test(`B05 ${format}: reserved positions, types, and command and argument fidelity`, () => {
    const base = format === 'mcpServers' ? 'mcpServers.demo' : 'connections[0]';
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const nested = JSON.parse(`{"${key}":"SYNTHETIC_VALUE"}`);
      for (const [location, entry] of [
        [`env.${key}`, { ...stdio, env: nested }],
        [`headers.${key}`, { ...http, headers: nested }],
        [`custom.detail[0].${key}`, { ...http, custom: { detail: [nested] } }],
      ]) {
        const [invalid, valid] = previewJsonEntries(input(entry), options);
        assert.deepEqual(invalid.issues.map(issue => issue.path), [`${base}.${location}`]);
        assert.doesNotMatch(JSON.stringify(invalid.issues), /SYNTHETIC_VALUE/);
        assert.equal(invalid.record, undefined);
        assert.ok(valid.record);
      }
    }
    assert.equal(previewJsonEntries(input({ ...stdio, args: 'abc' }), options)[0].issues[0].path, `${base}.args`);
    assert.equal(previewJsonEntries(input({ ...stdio, args: ['keep', 42] }), options)[0].issues[0].path, `${base}.args[1]`);
    const args = ['--workspace', 'Team notes', '', ' keep spaces '];
    const [entry] = previewJsonEntries(input({ ...stdio, args }), options);
    assert.equal(entry.record.command, stdio.command);
    assert.deepEqual(entry.record.args, args);
  });
}

test('a skipped OAuth reference with an unsupported mode blocks JSON preview', () => {
  const json = JSON.stringify({
    connections: [{ name: 'demo', ...http }],
    oauthConnections: [{ injectionMode: null }],
  });
  assert.throws(() => previewJsonEntries(json, options), /工具注入模式/);
});

test('B05 enforces the accepted httpHeaders alias before bearer extraction', () => {
  const input = fixtures.mcpServers;
  const auth = size => ({ ...http, httpHeaders: { Authorization: 'Bearer '.padEnd(size, 'x') } });
  assert.ok(previewJsonEntries(input(auth(4096)), options)[0].record.auth.bearerToken);
  assert.deepEqual(previewJsonEntries(input(auth(4097)), options)[0].issues.map(issue => issue.path), ['mcpServers.demo.httpHeaders.Authorization']);
  const malformed = previewJsonEntries(input({ ...http, url: 'secret invalid URL' }), options)[0];
  assert.equal(malformed.issues[0].path, 'mcpServers.demo.url');
  assert.doesNotMatch(malformed.issues[0].message, /secret/);
});
