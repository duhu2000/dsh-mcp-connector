import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHostRegisteredTools, readHostToolNames, supportsHostToolNames } from '../lib/host-tool-names.js';

test('split Host registry reads visible registrations without reading schemas or treating all known names as visible', () => {
  const definition = { name: 'mcp__fixture__read' };
  const tools = {
    visible: () => new Map([
      ['mcp__fixture__read', definition],
      ['mcp__fixture__conflict', { definitions: [] }],
      ['unrelated', { name: 'unrelated' }],
    ]),
    names() { assert.fail('all known names may include tools unavailable in this scope'); },
    schemas() { assert.fail('visibility must not materialize schemas'); },
  };
  assert.equal(supportsHostToolNames(tools), true);
  assert.deepEqual(readHostToolNames(tools), ['mcp__fixture__conflict', 'mcp__fixture__read', 'unrelated']);
  assert.deepEqual(readHostRegisteredTools(tools, (name) => name.startsWith('mcp__fixture__')), [definition]);
  assert.throws(() => readHostToolNames({ ...tools, visible: () => [] }), /tools\.visible\(\).*不兼容/);
});

test('prefer public definitions; never touch parameters, execution or the legacy view', () => {
  const definition = { name: 'mcp__a__read' };
  for (const key of ['parameters', 'execute', 'output', 'description']) {
    Object.defineProperty(definition, key, { get() { throw new Error('deep materialization'); } });
  }
  const tools = {
    definitions: () => [definition, definition],
    view() { throw new Error('must prefer public API'); },
    schemas() { throw new Error('must never call schemas'); },
  };
  assert.ok(supportsHostToolNames(tools));
  assert.deepEqual(readHostToolNames(tools), ['mcp__a__read']);
});

test('legacy adapter reads Map keys only and rejects changed Host contracts', () => {
  const visible = new Map([['mcp__b__write', null], ['mcp__a__read', null]]);
  const view = { visible, knownNames: new Set(visible.keys()), restrictableNames: new Set(visible.keys()) };
  const tools = { view: () => view, schemas() { throw new Error('no fallback'); } };
  assert.deepEqual(readHostToolNames(tools), ['mcp__a__read', 'mcp__b__write']);
  assert.equal(visible.size, 2, 'Host data is never mutated');
  view.visible = [];
  assert.throws(() => readHostToolNames(tools), /不兼容/);
});

test('unsupported or malformed readers fail explicitly instead of reviving the schema loop', () => {
  let called = 0;
  const tools = { schemas() { called++; return []; } };
  assert.equal(supportsHostToolNames(tools), false);
  assert.throws(() => readHostToolNames(tools), /不支持/);
  assert.equal(called, 0);
  assert.throws(() => readHostToolNames({ definitions: () => null }), /不兼容/);
  assert.throws(() => readHostToolNames({ definitions: () => [{ name: 1 }] }), /不兼容/);
});

test('ambiguous visible candidates are reported as conflicts instead of missing', () => {
  const definition = { name: 'mcp__fixture__read' };
  const tools = {
    visible: () => new Map([
      ['mcp__fixture__read', definition],
      ['mcp__fixture__dupe', { name: 'other-tool', definitions: [] }],
    ]),
    names: () => [],
  };
  const conflicts = [];
  const registered = readHostRegisteredTools(tools, (name) => name.startsWith('mcp__fixture__'), {
    onConflict: (name) => conflicts.push(name),
  });
  assert.deepEqual(registered, [definition]);
  assert.deepEqual(conflicts, ['mcp__fixture__dupe']);
  // Display-only reads keep callable definitions and never throw on ambiguity.
  assert.deepEqual(readHostRegisteredTools(tools, (name) => name.startsWith('mcp__fixture__')), [definition]);
});
