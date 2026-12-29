import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIAGNOSTIC_REASON_CODES, createDelegationDiagnostics } from '../lib/delegation-diagnostics.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const contract = JSON.parse(readFileSync(
  resolve(root, 'docs/specs/trusted-subagent-mcp-delegation.contract.json'), 'utf8',
));

const ownerChannel = Object.freeze({
  channel: 'owner-ui', authenticated: true, isChildChannel: false, principalId: 'owner-a',
});
const childChannel = Object.freeze({
  channel: 'child', authenticated: true, isChildChannel: true, principalId: 'owner-a', sessionId: 'child-1',
});
const unavailable = { ok: false, code: 'unavailable' };

test('DIAGNOSTIC_REASON_CODES matches contract diagnosticReasonCodes one-to-one (7 owner-only codes)', () => {
  assert.ok(Array.isArray(DIAGNOSTIC_REASON_CODES));
  assert.ok(Object.isFrozen(DIAGNOSTIC_REASON_CODES));
  const contractEntries = contract.diagnosticReasonCodes;
  assert.equal(contractEntries.length, 7);
  assert.equal(DIAGNOSTIC_REASON_CODES.length, 7);
  assert.deepEqual(DIAGNOSTIC_REASON_CODES, contractEntries);
  assert.equal(new Set(DIAGNOSTIC_REASON_CODES.map(({ code }) => code)).size, 7);
  for (const entry of DIAGNOSTIC_REASON_CODES) {
    assert.ok(Object.isFrozen(entry));
    assert.equal(entry.audience, 'owner-only');
    assert.equal(entry.visibleToChild, false);
    assert.match(entry.code, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.match(entry.phase, /^(admission|revalidation|wake|registration|commit|rollback|dispatch)$/);
  }
});

test('all seven codes are readable via the authenticated owner channel with exact redacted detail', () => {
  const diagnostics = createDelegationDiagnostics();
  for (const [index, entry] of DIAGNOSTIC_REASON_CODES.entries()) {
    const opaqueRef = `diag-ref-${index}`;
    assert.deepEqual(diagnostics.record({
      opaqueRef,
      ownerPrincipalId: 'owner-a',
      phase: entry.phase,
      code: entry.code,
      visibleToChild: false,
    }), { ok: true });
    const result = diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef);
    assert.deepEqual(result, {
      ok: true,
      detail: { phase: entry.phase, code: entry.code, visibleToChild: false },
    });
    assert.deepEqual(Object.keys(result), ['ok', 'detail']);
    assert.deepEqual(Object.keys(result.detail), ['phase', 'code', 'visibleToChild']);
  }
  // phase may be omitted; it is derived from the allowlisted code.
  assert.deepEqual(diagnostics.record({
    opaqueRef: 'diag-ref-derived', ownerPrincipalId: 'owner-a', code: 'dormant-not-woken',
  }), { ok: true });
  assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, 'diag-ref-derived'), {
    ok: true,
    detail: { phase: 'wake', code: 'dormant-not-woken', visibleToChild: false },
  });
});

test('child and non-owner channels are denied even for the same principalId', () => {
  const diagnostics = createDelegationDiagnostics();
  const opaqueRef = 'opaque-ref-child';
  diagnostics.record({
    opaqueRef, ownerPrincipalId: 'owner-a', phase: 'revalidation', code: 'record-missing', visibleToChild: false,
  });
  const deniedChannels = [
    childChannel,
    { channel: 'child', authenticated: true, principalId: 'owner-a' },
    { channel: 'child', authenticated: true, isChildChannel: true, principalId: 'owner-a' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: true, principalId: 'owner-a' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: true, principalId: 'owner-a', forged: 'owner-a' },
    { channel: 'child-ui', authenticated: true, isChildChannel: false, principalId: 'owner-a' },
    { channel: 'owner-ui', authenticated: false, principalId: 'owner-a' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: true, principalId: 'owner-a', sessionId: 'child-1' },
    { channel: 'owner-ui', principalId: 'owner-a' },
    { authenticated: true, isChildChannel: false, principalId: 'owner-a' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: false },
    { channel: 'owner-ui', authenticated: true, isChildChannel: false, principalId: '' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: false, principalId: '   ' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: false, principalId: 42 },
    { channel: 'owner-ui', authenticated: true, isChildChannel: false, principalId: new String('owner-a') },
    { channel: 'owner-ui', authenticated: 'true', isChildChannel: false, principalId: 'owner-a' },
    { channel: 'owner-ui', authenticated: true, isChildChannel: false, principalId: ['owner-a'] },
    null,
    undefined,
    'owner-ui',
    42,
    ['owner-ui', 'owner-a'],
  ];
  for (const channel of deniedChannels) {
    assert.deepEqual(diagnostics.readOwnerDiagnostic(channel, opaqueRef), unavailable);
  }
  // The same opaqueRef is still readable through the genuine owner channel.
  assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef), {
    ok: true,
    detail: { phase: 'revalidation', code: 'record-missing', visibleToChild: false },
  });
});

test('other owner, unknown ref and empty ref return the identical unavailable result (non-enumerable)', () => {
  const diagnostics = createDelegationDiagnostics();
  const opaqueRef = 'opaque-ref-unknown';
  diagnostics.record({
    opaqueRef, ownerPrincipalId: 'owner-a', phase: 'admission', code: 'mode-incompatible', visibleToChild: false,
  });
  const results = [
    diagnostics.readOwnerDiagnostic({ ...ownerChannel, principalId: 'owner-b' }, opaqueRef),
    diagnostics.readOwnerDiagnostic(ownerChannel, 'unknown-ref'),
    diagnostics.readOwnerDiagnostic(ownerChannel, ''),
    diagnostics.readOwnerDiagnostic(ownerChannel, '   '),
    diagnostics.readOwnerDiagnostic(ownerChannel, undefined),
    diagnostics.readOwnerDiagnostic(ownerChannel, null),
    diagnostics.readOwnerDiagnostic(ownerChannel, 42),
    diagnostics.readOwnerDiagnostic(ownerChannel, '__proto__'),
    diagnostics.readOwnerDiagnostic(ownerChannel, 'constructor'),
    diagnostics.readOwnerDiagnostic(ownerChannel, 'toString'),
  ];
  for (const result of results) {
    assert.deepEqual(result, unavailable);
    assert.deepEqual(Object.keys(result), ['ok', 'code']);
  }
  assert.equal(new Set(results.map((result) => JSON.stringify(result))).size, 1);
  assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef), {
    ok: true,
    detail: { phase: 'admission', code: 'mode-incompatible', visibleToChild: false },
  });
});

test('sensitive extra fields passed to record are dropped and never appear in output', () => {
  const diagnostics = createDelegationDiagnostics();
  const opaqueRef = 'opaque-ref-sensitive';
  const secrets = {
    connectionKey: 'secret-connection-key-value',
    cwd: 'C:\\secret-cwd-value',
    path: '/secret/path-value',
    serverName: 'secret-server-name-value',
    publicName: 'mcp__secret__public_name_value',
    rawError: 'rawError: project-b:record-2',
    stack: 'stack trace secret value',
    token: 'secret-token-value',
    proof: 'secret-proof-value',
    workspaceId: 'secret-workspace-value',
  };
  const entry = {
    opaqueRef,
    ownerPrincipalId: 'owner-a',
    phase: 'rollback',
    code: 'sync-unverified',
    visibleToChild: false,
    ...secrets,
    detail: { rawError: secrets.rawError, token: secrets.token },
    error: new Error('stack trace secret value'),
    expiresAt: 123456,
  };
  assert.deepEqual(diagnostics.record(entry), { ok: true });
  const result = diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef);
  assert.deepEqual(result, {
    ok: true,
    detail: { phase: 'rollback', code: 'sync-unverified', visibleToChild: false },
  });
  assert.deepEqual(Object.keys(result.detail), ['phase', 'code', 'visibleToChild']);
  const serializedResult = JSON.stringify(result);
  const serializedDiagnostics = JSON.stringify(diagnostics);
  for (const [field, value] of Object.entries(secrets)) {
    assert.equal(serializedResult.includes(value), false, `result leaked ${field}`);
    assert.equal(serializedResult.includes(field), false, `result leaked field ${field}`);
    assert.equal(serializedDiagnostics.includes(value), false, `enumerable state leaked ${field}`);
  }
  for (const field of ['connectionKey', 'cwd', 'path', 'serverName', 'publicName', 'rawError', 'stack', 'token', 'proof', 'error', 'expiresAt']) {
    assert.equal(serializedResult.includes(field), false, `result leaked field ${field}`);
  }
  // Extra fields are dropped without invoking their getters.
  assert.deepEqual(diagnostics.record({
    opaqueRef: 'opaque-ref-getter', ownerPrincipalId: 'owner-a', phase: 'wake', code: 'dormant-not-woken',
    get connectionKey() { throw new Error('must not read dropped field'); },
    get rawError() { throw new Error('must not read dropped field'); },
  }), { ok: true });
  assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, 'opaque-ref-getter'), {
    ok: true,
    detail: { phase: 'wake', code: 'dormant-not-woken', visibleToChild: false },
  });
});

test('non-allowlisted codes, mismatched phases and visibleToChild:true are rejected fail-closed', () => {
  const diagnostics = createDelegationDiagnostics();
  const rejected = [
    { opaqueRef: 'r1', ownerPrincipalId: 'owner-a', code: 'secret-code', phase: 'revalidation' },
    { opaqueRef: 'r2', ownerPrincipalId: 'owner-a', code: 'WORKSPACE-UNRESOLVED', phase: 'revalidation' },
    { opaqueRef: 'r3', ownerPrincipalId: 'owner-a', code: 'project-b:record-2', phase: 'revalidation' },
    { opaqueRef: 'r4', ownerPrincipalId: 'owner-a', code: '__proto__', phase: 'revalidation' },
    { opaqueRef: 'r5', ownerPrincipalId: 'owner-a', code: 'constructor', phase: 'revalidation' },
    { opaqueRef: 'r6', ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'admission' },
    { opaqueRef: 'r7', ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'unknown-phase' },
    { opaqueRef: 'r8', ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'revalidation', visibleToChild: true },
    { opaqueRef: 'r9', ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'revalidation', visibleToChild: 'false' },
    { opaqueRef: '', ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'revalidation' },
    { opaqueRef: '   ', ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'revalidation' },
    { opaqueRef: 'r10', ownerPrincipalId: '', code: 'record-missing', phase: 'revalidation' },
    { opaqueRef: 'r11', ownerPrincipalId: '   ', code: 'record-missing', phase: 'revalidation' },
    { opaqueRef: 'r12', code: 'record-missing', phase: 'revalidation' },
    { opaqueRef: 'r13', ownerPrincipalId: 'owner-a', code: 42, phase: 'revalidation' },
    { opaqueRef: 'r14', ownerPrincipalId: 'owner-a', phase: 'revalidation' },
    { opaqueRef: 42, ownerPrincipalId: 'owner-a', code: 'record-missing', phase: 'revalidation' },
    { get opaqueRef() { throw new Error('getter'); }, ownerPrincipalId: 'owner-a', code: 'record-missing' },
    null,
    undefined,
    'entry',
    42,
    ['entry'],
  ];
  for (const entry of rejected) {
    const outcome = diagnostics.record(entry);
    assert.deepEqual(outcome, unavailable);
    assert.deepEqual(Object.keys(outcome), ['ok', 'code']);
    assert.equal(JSON.stringify(outcome).includes('secret'), false);
  }
  for (const opaqueRef of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15']) {
    assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef), unavailable);
  }
});

test('optional verifyOwnerChannel can only further restrict owner access (fail-closed)', () => {
  const opaqueRef = 'opaque-ref-verify';
  const entry = {
    opaqueRef, ownerPrincipalId: 'owner-a', phase: 'admission', code: 'mode-incompatible', visibleToChild: false,
  };

  let seenChannel = null;
  const strict = createDelegationDiagnostics({
    verifyOwnerChannel: (channel) => { seenChannel = channel; return true; },
  });
  strict.record(entry);
  assert.deepEqual(strict.readOwnerDiagnostic(ownerChannel, opaqueRef), {
    ok: true,
    detail: { phase: 'admission', code: 'mode-incompatible', visibleToChild: false },
  });
  assert.equal(seenChannel, ownerChannel);

  const alwaysTrue = createDelegationDiagnostics({ verifyOwnerChannel: () => true });
  alwaysTrue.record(entry);
  // An injected verifier returning true must not bypass the built-in channel checks.
  assert.deepEqual(alwaysTrue.readOwnerDiagnostic(childChannel, opaqueRef), unavailable);
  assert.deepEqual(alwaysTrue.readOwnerDiagnostic({ ...ownerChannel, authenticated: false }, opaqueRef), unavailable);
  assert.deepEqual(alwaysTrue.readOwnerDiagnostic({ ...ownerChannel, isChildChannel: true }, opaqueRef), unavailable);

  const deny = createDelegationDiagnostics({ verifyOwnerChannel: () => false });
  deny.record(entry);
  assert.deepEqual(deny.readOwnerDiagnostic(ownerChannel, opaqueRef), unavailable);

  const truthy = createDelegationDiagnostics({ verifyOwnerChannel: () => 'yes' });
  truthy.record(entry);
  assert.deepEqual(truthy.readOwnerDiagnostic(ownerChannel, opaqueRef), unavailable);

  const throwing = createDelegationDiagnostics({
    verifyOwnerChannel: () => { throw new Error('verifier failure'); },
  });
  throwing.record(entry);
  assert.deepEqual(throwing.readOwnerDiagnostic(ownerChannel, opaqueRef), unavailable);

  const notAFunction = createDelegationDiagnostics({ verifyOwnerChannel: 'not-a-function' });
  notAFunction.record(entry);
  assert.deepEqual(notAFunction.readOwnerDiagnostic(ownerChannel, opaqueRef), unavailable);
});

test('module surface is closed, read-only, and reads return fresh snapshots', () => {
  const diagnostics = createDelegationDiagnostics();
  assert.deepEqual(Object.keys(diagnostics).sort(), ['readOwnerDiagnostic', 'record']);
  assert.ok(Object.isFrozen(diagnostics));

  const opaqueRef = 'opaque-ref-pure';
  diagnostics.record({
    opaqueRef, ownerPrincipalId: 'owner-a', phase: 'registration', code: 'owner-proof-unavailable', visibleToChild: false,
  });
  const first = diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef);
  first.detail.code = 'tampered';
  first.detail.visibleToChild = true;
  const second = diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef);
  assert.deepEqual(second, {
    ok: true,
    detail: { phase: 'registration', code: 'owner-proof-unavailable', visibleToChild: false },
  });
  assert.notEqual(first, second);
  assert.notEqual(first.detail, second.detail);

  // Denied read attempts do not alter or remove the stored record.
  assert.deepEqual(diagnostics.readOwnerDiagnostic({ ...ownerChannel, principalId: 'owner-b' }, opaqueRef), unavailable);
  assert.deepEqual(diagnostics.readOwnerDiagnostic(childChannel, opaqueRef), unavailable);
  assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, 'missing'), unavailable);
  assert.deepEqual(diagnostics.readOwnerDiagnostic(ownerChannel, opaqueRef), {
    ok: true,
    detail: { phase: 'registration', code: 'owner-proof-unavailable', visibleToChild: false },
  });
});
