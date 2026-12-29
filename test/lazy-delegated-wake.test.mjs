import test from 'node:test';
import assert from 'node:assert/strict';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { validateOwnerProofMap } from '../lib/delegation-contract.js';

const NAME = 'mcp__server-a__read_item';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRecord(overrides = {}) {
  return {
    key: 'server-a',
    serverName: 'server-a',
    transport: 'streamable-http',
    url: 'https://example.invalid/mcp',
    enabled: true,
    injectionMode: 'session',
    governance: 'allow',
    processMode: 'on-demand',
    recordVersion: 'record-1',
    ...overrides,
  };
}

function ownerProof(host, publicName, overrides = {}) {
  return {
    connectionKey: host.record.key,
    publicName,
    generation: host.generation,
    proofMode: 'verified-owner',
    registrationIdentity: 'registration:' + publicName,
    ...overrides,
  };
}

function makeHarness({ record = {}, extraRecords = [], names = [NAME] } = {}) {
  const rec = makeRecord(record);
  const records = [rec, ...extraRecords];
  const host = {
    record: rec,
    records,
    agent: { id: 'agent-child' },
    requestedNames: [...names],
    registered: new Map(),
    proofs: new Map(),
    ticketCurrent: true,
    now: 1_000,
    deadlineAt: 10_000,
    wakeTicketId: 'wake-ticket-1',
    generation: 1,
    recordVersion: 'record-1',
    provisionCalls: [],
    provisionEntered: null,
    provisionGate: null,
    autoRegister: true,
    provisionOutcome: { status: 'mounted' },
    onProvision: null,
    readToolsOverride: null,
    ctrl: null,
  };

  host.registerTool = (publicName, { generation = host.generation, provenance, proofOverride } = {}) => {
    const prefix = 'mcp__' + host.record.serverName + '__';
    const shortName = publicName.startsWith(prefix) ? publicName.slice(prefix.length) : publicName;
    host.registered.set(publicName, { name: shortName, publicName });
    if (proofOverride !== undefined) {
      host.proofs.set(publicName, proofOverride);
      return;
    }
    const proof = ownerProof(host, publicName, { generation });
    if (provenance) proof.wakeProvenance = provenance;
    host.proofs.set(publicName, proof);
  };

  host.removeTool = (publicName) => {
    host.registered.delete(publicName);
    host.proofs.delete(publicName);
  };

  host.armProvision = () => {
    host.provisionEntered = deferred();
    host.provisionGate = deferred();
    return { entered: host.provisionEntered, gate: host.provisionGate };
  };

  host.attempt = (overrides = {}) => ({
    wakeTicketId: host.wakeTicketId,
    expectedWakeGeneration: host.generation,
    deadlineAt: host.deadlineAt,
    isCurrentTicket: () => host.ticketCurrent,
    verifyRegistrationOwner: (publicName) => {
      const value = host.proofs.get(publicName);
      if (value instanceof Error) throw value;
      return value ?? null;
    },
    recordVersion: host.recordVersion,
    ...overrides,
  });

  host.ctrl = createLazySpawnController({
    enableProcessMode: true,
    allowNameOnlyRegistration: true,
    getLatestRecord: (key) => host.records.find((row) => row.key === key) ?? null,
    getAllRecords: () => host.records,
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    isStdioConfirmed: () => true,
    now: () => host.now,
    readRegisteredTools: (recordArg) => {
      if (host.readToolsOverride) return host.readToolsOverride(recordArg, host);
      return { supported: true, tools: [...host.registered.values()] };
    },
    provisionRecord: async (recordArg, provisionOptions) => {
      host.provisionCalls.push({ ...provisionOptions });
      host.provisionEntered?.resolve();
      if (host.provisionGate) await host.provisionGate.promise;
      if (host.onProvision) {
        await host.onProvision({ record: recordArg, options: provisionOptions, host });
      } else if (host.autoRegister) {
        const wakeTicketId = provisionOptions.wakeTicketId;
        const delegatedProvision = provisionOptions.expectedWakeGeneration !== undefined;
        if (delegatedProvision) {
          assert.equal(typeof wakeTicketId, 'string');
          assert.ok(wakeTicketId.length > 0, 'delegated provisionRecord must receive wakeTicketId');
        }
        const generation = provisionOptions.expectedWakeGeneration ?? provisionOptions.generation;
        for (const publicName of host.requestedNames) {
          if (!host.registered.has(publicName)) {
            host.registerTool(publicName, {
              generation,
              // Provenance comes from the ticket id the controller actually
              // passed to provisionRecord, never from a harness closure.
              provenance: delegatedProvision ? { wakeTicketId, generation } : undefined,
            });
          }
        }
      }
      return typeof host.provisionOutcome === 'function'
        ? host.provisionOutcome({ record: recordArg, options: provisionOptions, host })
        : host.provisionOutcome;
    },
    logger: { warn: () => {} },
  });
  host.dispose = () => host.ctrl.dispose();
  return host;
}

function runDelegated(host, { attempt = {}, options = {} } = {}) {
  return host.ctrl.wakeDelegated(host.record, {
    agent: host.agent,
    publicNames: host.requestedNames,
    trustedAttempt: host.attempt(attempt),
    grantMode: 'cold-pending',
    ...options,
  });
}

function assertFail(result, stage, code) {
  assert.equal(result.ok, false);
  assert.equal(result.stage, stage);
  assert.equal(result.code, code);
  assert.equal(result.ownerProof, null);
  if (result.mountUnsettled === true) {
    assert.deepEqual(Object.keys(result).sort(), ['code', 'mountUnsettled', 'ok', 'ownerProof', 'stage']);
  } else {
    assert.deepEqual(Object.keys(result).sort(), ['code', 'ok', 'ownerProof', 'stage']);
  }
}

function assertReadiness(host, result, grantMode) {
  const proof = result.readinessProof;
  assert.ok(proof && typeof proof === 'object');
  assert.equal(proof.ok, true);
  assert.equal(proof.kind, 'delegated-readiness');
  assert.equal(proof.grantMode, grantMode);
  assert.equal(proof.wakeTicketId, result.wakeTicketId);
  assert.equal(proof.expectedWakeGeneration, result.generation);
  assert.equal(proof.connectionKey, host.record.key);
  assert.equal(proof.verifiedGeneration, result.generation);
  assert.deepEqual([...proof.publicNames], host.requestedNames);
  assert.equal(Object.isFrozen(proof), true);
  assert.equal(Object.isFrozen(proof.proofByName), true);
  const expected = {
    publicNames: host.requestedNames,
    connectionKey: host.record.key,
    generation: result.generation,
  };
  if (grantMode === 'cold-pending') {
    expected.cold = true;
    expected.wakeTicketId = result.wakeTicketId;
    expected.expectedWakeGeneration = result.generation;
  }
  const check = validateOwnerProofMap(proof.proofByName, expected);
  assert.equal(check.ok, true, check.reason ?? 'readiness proof rejected by the contract');
}

test('POS-COLD: cold delegated wake provisions with the trusted generation and returns verified owner proof', async (t) => {
  const h = makeHarness();
  t.after(() => h.dispose());
  assert.equal(h.ctrl.flags.allowNameOnlyRegistration, true);
  const statusBefore = h.ctrl.statusOf(h.record.key);

  const result = await runDelegated(h);

  assert.equal(result.ok, true);
  assert.equal(result.stage, 'verified');
  assert.equal(result.cold, true);
  assert.equal(result.provisioned, true);
  assert.equal(result.generation, 1);
  assert.equal(result.wakeTicketId, 'wake-ticket-1');
  assert.equal(result.grantMode, 'cold-pending');
  assert.equal(h.provisionCalls.length, 1);
  assert.equal(h.provisionCalls[0].generation, 1);
  assert.equal(h.provisionCalls[0].expectedWakeGeneration, 1);
  assert.equal(h.provisionCalls[0].wakeTicketId, 'wake-ticket-1');
  assert.equal(h.provisionCalls[0].deadlineAt, 10_000);
  assert.ok(h.provisionCalls[0].signal instanceof AbortSignal);
  assert.equal(h.provisionCalls[0].startupRequestTimeoutMs, 9_000);
  assert.equal(result.ownerProof[NAME].connectionKey, 'server-a');
  assert.equal(result.ownerProof[NAME].publicName, NAME);
  assert.equal(result.ownerProof[NAME].generation, 1);
  assert.equal(result.ownerProof[NAME].proofMode, 'verified-owner');
  assert.equal(result.ownerProof[NAME].registrationIdentity, 'registration:' + NAME);
  assert.equal(result.ownerProof[NAME].wakeTicketId, 'wake-ticket-1');
  assert.equal(result.ownerProof[NAME].expectedWakeGeneration, 1);
  assert.equal(result.ownerProof[NAME].provenanceVerified, true);
  assert.equal('wakeProvenance' in result.ownerProof[NAME], false);
  assertReadiness(h, result, 'cold-pending');
  // No local generation or lifecycle entry is invented by the delegated path.
  assert.deepEqual(h.ctrl.statusOf(h.record.key), statusBefore);
});

test('POS-COLD: provision provenance is recorded from the wakeTicketId passed to provisionRecord', async (t) => {
  const h = makeHarness();
  t.after(() => h.dispose());
  // The harness closure still holds the default id; the trusted attempt names
  // a different one. Only a controller that passes wakeTicketId through to
  // provisionRecord (and verifies that same id) can succeed here.
  assert.equal(h.wakeTicketId, 'wake-ticket-1');
  const result = await runDelegated(h, { attempt: { wakeTicketId: 'wake-ticket-2' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.wakeTicketId, 'wake-ticket-2');
  assert.equal(h.provisionCalls.length, 1);
  assert.equal(h.provisionCalls[0].wakeTicketId, 'wake-ticket-2');
  assert.equal(result.ownerProof[NAME].wakeTicketId, 'wake-ticket-2');
  assert.equal(result.ownerProof[NAME].expectedWakeGeneration, 1);
  assert.equal(result.ownerProof[NAME].provenanceVerified, true);
  assertReadiness(h, result, 'cold-pending');
});

test('POS-WARM: already registered tools verify without provisioning, with or without a local entry', async (t) => {
  const h = makeHarness();
  t.after(() => h.dispose());
  h.registerTool(NAME, { generation: 1 });

  const first = await runDelegated(h, { options: { grantMode: 'warm' } });
  assert.equal(first.ok, true);
  assert.equal(first.cold, false);
  assert.equal(first.provisioned, false);
  assert.equal(first.stage, 'verified');
  assert.equal(first.grantMode, 'warm');
  assert.equal(first.generation, 1);
  assert.equal(first.ownerProof[NAME].generation, 1);
  assert.equal('wakeProvenance' in first.ownerProof[NAME], false);
  assert.equal('wakeTicketId' in first.ownerProof[NAME], false);
  assertReadiness(h, first, 'warm');
  assert.equal(h.provisionCalls.length, 0);

  // The plugin-local generation is not a Host security generation: a local
  // entry generation of 42 neither enables nor blocks a proof-bound warm wake.
  h.ctrl.noteProvisionOutcome(h.record, { status: 'mounted', generation: 42 });
  assert.equal(h.ctrl.statusOf(h.record.key).generation, 42);
  const second = await runDelegated(h, { options: { grantMode: 'warm' } });
  assert.equal(second.ok, true);
  assert.equal(second.cold, false);
  assert.equal(second.provisioned, false);
  assertReadiness(h, second, 'warm');
  assert.equal(h.provisionCalls.length, 0);
  assert.equal(h.ctrl.statusOf(h.record.key).generation, 42);
});

test('NEG-OWNER-MISSING: null, throwing, or incomplete owner proof fails closed', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, { proofOverride: null });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-missing');
    assert.equal(h.provisionCalls.length, 1);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, { proofOverride: new Error('owner reader exploded') });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-unavailable');
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      proofOverride: ownerProof(h, NAME, { registrationIdentity: '' }),
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-invalid');
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const result = await h.ctrl.wakeDelegated(h.record, {
      agent: h.agent,
      publicNames: [NAME],
      trustedAttempt: h.attempt({ verifyRegistrationOwner: undefined }),
    });
    assertFail(result, 'admission', 'owner-proof-unavailable');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('NEG-OWNER-WRONG: owner proof for another connection or public name is rejected', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      proofOverride: ownerProof(h, NAME, { connectionKey: 'server-b' }),
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-mismatch');
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      proofOverride: ownerProof(h, NAME, { publicName: 'mcp__server-a__other_tool' }),
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-mismatch');
  }
});

test('NEG-GENERATION-MISSING: missing or invalid proof generations fail closed', async (t) => {
  const invalidGenerations = [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1'];
  for (const generation of invalidGenerations) {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      proofOverride: ownerProof(h, NAME, { generation }),
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'generation-missing');
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const result = await runDelegated(h, { attempt: { expectedWakeGeneration: -1 } });
    assertFail(result, 'admission', 'invalid-wake-generation');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('NEG-GENERATION-WRONG: a proof bound to a different Host generation fails closed', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      generation: 2,
      provenance: { wakeTicketId: 'wake-ticket-1', generation: 2 },
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'generation-mismatch');
  }
  {
    // A pre-existing tool registered under another generation is rejected at
    // the warm check and must not be replaced by provisioning.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, {
      generation: 2,
      provenance: { wakeTicketId: 'wake-other', generation: 2 },
    });
    const result = await runDelegated(h, { attempt: { expectedWakeGeneration: 1, wakeTicketId: 'wake-ticket-1' } });
    assertFail(result, 'verification', 'generation-mismatch');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('NEG-NAME-ONLY: name-only proofs are rejected even when the controller allows name-only registration', async (t) => {
  assert.equal(makeHarness().ctrl.flags.allowNameOnlyRegistration, true);

  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      proofOverride: ownerProof(h, NAME, { proofMode: 'name-only-unverified' }),
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-not-verified');
    assert.equal(h.provisionCalls.length, 1);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, {
      proofOverride: ownerProof(h, NAME, { proofMode: 'name-only-unverified' }),
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'owner-proof-not-verified');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('REGRESSION: ordinary wake() still accepts name-only verification while wakeDelegated() does not', async (t) => {
  const h = makeHarness();
  t.after(() => h.dispose());
  const ordinary = await h.ctrl.wake(h.record, {
    agent: h.agent,
    publicNames: [NAME],
    explicit: true,
    requireTargetVerification: true,
  });
  assert.equal(ordinary.ok, true);
  assert.equal(ordinary.verification.verified, true);
  assert.equal(ordinary.verification.bindingConfidence, 'name-only-unverified');
  assert.equal(ordinary.verification.authorizedForActivation, false);

  const h2 = makeHarness();
  t.after(() => h2.dispose());
  assert.equal(h2.ctrl.flags.allowNameOnlyRegistration, true);
  h2.onProvision = () => {
    h2.registerTool(NAME, {
      proofOverride: ownerProof(h2, NAME, { proofMode: 'name-only-unverified' }),
    });
  };
  const delegated = await runDelegated(h2);
  assertFail(delegated, 'verification', 'owner-proof-not-verified');
});

test('NEG-NAME-COLLISION: duplicate registrations for a requested public name fail closed', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const tool = { name: 'read_item', publicName: NAME };
    h.readToolsOverride = () => ({ supported: true, tools: [tool, { ...tool }] });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'name-collision');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.autoRegister = false;
    const { entered, gate } = h.armProvision();
    h.readToolsOverride = () => ({ supported: true, tools: [] });
    const pending = runDelegated(h);
    await entered.promise;
    const tool = { name: 'read_item', publicName: NAME };
    h.readToolsOverride = () => ({ supported: true, tools: [tool, { ...tool }] });
    gate.resolve();
    const result = await pending;
    assertFail(result, 'verification', 'name-collision');
    assert.equal(h.provisionCalls.length, 1);
  }
});

test('NEG-PREFIX-COLLISION: foreign names, duplicate serverName, and overlapping prefixes fail closed', async (t) => {
  {
    const h = makeHarness({ names: ['mcp__server-b__read_item'] });
    t.after(() => h.dispose());
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'prefix-collision');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness({
      extraRecords: [makeRecord({ key: 'server-a-dup', serverName: 'server-a' })],
    });
    t.after(() => h.dispose());
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'prefix-collision');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness({
      extraRecords: [makeRecord({ key: 'server-a__team', serverName: 'server-a__team' })],
      names: ['mcp__server-a__team__read_item'],
    });
    t.after(() => h.dispose());
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'prefix-collision');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('RACE-LATE-ARRIVAL: loader-applied states and post-deadline registrations are never promoted', async (t) => {
  {
    // A pre-existing loader-applied entry is never warmed or promoted even
    // when the tools are already visible.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, { generation: 1 });
    h.ctrl.noteProvisionOutcome(h.record, { status: 'loader-applied' });
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'late-arrival');
    assert.equal(h.ctrl.statusOf(h.record.key).state, 'loader-applied');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    // The provisioning attempt itself reports loader-applied: fail immediately.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.autoRegister = false;
    h.provisionOutcome = { status: 'loader-applied', reason: 'tools-not-registered-yet' };
    const result = await runDelegated(h);
    assertFail(result, 'wake', 'late-arrival');
    assert.equal(h.provisionCalls.length, 1);
    assert.equal(h.ctrl.statusOf(h.record.key).state, 'unknown');
  }
  {
    // Another actor flips the entry to loader-applied while we wait for the
    // provisioning result; even a mounted outcome must not win.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.autoRegister = false;
    const { entered, gate } = h.armProvision();
    const pending = runDelegated(h);
    await entered.promise;
    h.ctrl.noteProvisionOutcome(h.record, { status: 'loader-applied' });
    h.registerTool(NAME, {
      generation: 1,
      provenance: { wakeTicketId: 'wake-ticket-1', generation: 1 },
    });
    gate.resolve();
    const result = await pending;
    assertFail(result, 'wake', 'late-arrival');
  }
  {
    // Deterministic deadline expiry (AbortSignal + injected clock, no sleep).
    // Tools registered after the timeout are discarded and a fresh call with
    // the same (now stale) ticket fails on ticket currency before warm checks.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.autoRegister = false;
    const { entered, gate } = h.armProvision();
    const controller = new AbortController();
    const pending = runDelegated(h, { options: { signal: controller.signal } });
    await entered.promise;
    h.now = h.deadlineAt;
    controller.abort();
    const timedOut = await pending;
    assertFail(timedOut, 'wake', 'wake-timeout');

    h.registerTool(NAME, {
      generation: 1,
      provenance: { wakeTicketId: 'wake-ticket-1', generation: 1 },
    });
    gate.resolve();
    h.ticketCurrent = false;
    h.now = 1_000;
    const later = await runDelegated(h);
    assertFail(later, 'preflight', 'wake-ticket-not-current');
    assert.equal(h.provisionCalls.length, 1);
    assert.equal(h.ctrl.statusOf(h.record.key).state, 'unknown');
  }
});

test('RACE-OTHER-WAKE-GEN: a registration claimed by another wake generation is rejected before or during provisioning', async (t) => {
  {
    // Pre-existing tool from another generation (warm check).
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, {
      generation: 2,
      provenance: { wakeTicketId: 'wake-other', generation: 2 },
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'generation-mismatch');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    // Another request registers a different generation while we are waiting;
    // the attempt has not timed out yet but must still fail closed.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.autoRegister = false;
    const { entered, gate } = h.armProvision();
    const pending = runDelegated(h);
    await entered.promise;
    h.now = 2_000;
    h.registerTool(NAME, {
      generation: 2,
      provenance: { wakeTicketId: 'wake-other', generation: 2 },
    });
    gate.resolve();
    const result = await pending;
    assertFail(result, 'verification', 'generation-mismatch');
    assert.equal(h.provisionCalls.length, 1);
  }
  {
    // Same generation, but provenance names a different wake ticket.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.autoRegister = false;
    const { entered, gate } = h.armProvision();
    const pending = runDelegated(h);
    await entered.promise;
    h.registerTool(NAME, {
      generation: 1,
      provenance: { wakeTicketId: 'wake-other', generation: 1 },
    });
    gate.resolve();
    const result = await pending;
    assertFail(result, 'verification', 'registration-provenance-mismatch');
  }
  {
    // Same ticket id but provenance generation does not match.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => h.registerTool(NAME, {
      generation: 1,
      provenance: { wakeTicketId: 'wake-ticket-1', generation: 2 },
    });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'registration-provenance-mismatch');
  }
});

test('RACE-FLIGHT-NO-JOIN: an in-flight wake or another delegated wake is never joined or superseded', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const { entered, gate } = h.armProvision();
    const ordinary = h.ctrl.wake(h.record, {
      agent: h.agent,
      publicNames: [NAME],
      explicit: true,
      timeoutMs: 1_000,
    });
    await entered.promise;
    const delegated = await runDelegated(h);
    assertFail(delegated, 'preflight', 'wake-in-progress');
    assert.equal(h.provisionCalls.length, 1);
    gate.resolve();
    const ordinaryResult = await ordinary;
    assert.equal(ordinaryResult.ok, true);
    assert.equal(h.provisionCalls.length, 1);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const { entered, gate } = h.armProvision();
    const first = runDelegated(h);
    await entered.promise;
    const second = await runDelegated(h);
    assertFail(second, 'preflight', 'wake-in-progress');
    assert.equal(h.provisionCalls.length, 1);
    gate.resolve();
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
  }
});

test('ticket currency and deadline are checked before any provisioning', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.ticketCurrent = false;
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'wake-ticket-not-current');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.now = h.deadlineAt;
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'wake-ticket-expired');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const result = await runDelegated(h, {
      attempt: {
        isCurrentTicket: () => {
          throw new Error('ticket store unavailable');
        },
      },
    });
    assertFail(result, 'preflight', 'wake-ticket-check-failed');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('COLD-PENDING-NOT-DOWNGRADED: present registrations never turn a cold-pending grant into warm', async (t) => {
  {
    // Pre-existing registration at the expected generation but registered by
    // another wake ticket: must be rejected, not downgraded to warm.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.ctrl.markDeferred(h.record, 'deferred-for-delegated-wake');
    h.registerTool(NAME, {
      generation: 1,
      provenance: { wakeTicketId: 'other', generation: 1 },
    });
    const result = await runDelegated(h, {
      attempt: { wakeTicketId: 'this', expectedWakeGeneration: 1 },
    });
    assertFail(result, 'verification', 'registration-provenance-mismatch');
    assert.equal(h.provisionCalls.length, 0);
    assert.equal(h.ctrl.statusOf(h.record.key).state, 'deferred');
  }
  {
    // Same ticket and generation with verified provenance: accepted as cold,
    // never reclassified as warm, and nothing is provisioned.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, {
      generation: 1,
      provenance: { wakeTicketId: 'wake-ticket-1', generation: 1 },
    });
    const result = await runDelegated(h);
    assert.equal(result.ok, true);
    assert.equal(result.cold, true);
    assert.equal(result.provisioned, false);
    assert.equal(result.grantMode, 'cold-pending');
    assert.equal(h.provisionCalls.length, 0);
    assert.equal(result.ownerProof[NAME].wakeTicketId, 'wake-ticket-1');
    assert.equal(result.ownerProof[NAME].expectedWakeGeneration, 1);
    assert.equal(result.ownerProof[NAME].provenanceVerified, true);
    assertReadiness(h, result, 'cold-pending');
  }
  {
    // Present without provenance in a cold-pending grant: rejected.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, { generation: 1 });
    const result = await runDelegated(h);
    assertFail(result, 'verification', 'registration-provenance-missing');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('CANCELLED-BEFORE-PROVISION: an aborted signal never schedules provisionRecord', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const controller = new AbortController();
    controller.abort();
    const result = await runDelegated(h, { options: { signal: controller.signal } });
    assertFail(result, 'wake', 'wake-cancelled');
    assert.equal(h.provisionCalls.length, 0);
    assert.equal(h.ctrl.statusOf(h.record.key).state, 'unknown');
  }
  {
    // Aborted after the call started but before the provision microtask ran.
    const h = makeHarness();
    t.after(() => h.dispose());
    const controller = new AbortController();
    const pending = runDelegated(h, { options: { signal: controller.signal } });
    controller.abort();
    const result = await pending;
    assertFail(result, 'wake', 'wake-cancelled');
    assert.equal(h.provisionCalls.length, 0);
  }
});

test('UNSETTLED-MOUNT: cancel keeps the transition gate held until the mount settles', async (t) => {
  const h = makeHarness();
  t.after(() => h.dispose());
  h.autoRegister = false;
  const { entered, gate } = h.armProvision();
  const controller = new AbortController();
  const pending = runDelegated(h, { options: { signal: controller.signal } });
  await entered.promise;
  controller.abort();
  const cancelled = await pending;
  assertFail(cancelled, 'wake', 'wake-cancelled');
  assert.equal(cancelled.mountUnsettled, true);
  assert.equal(h.provisionCalls.length, 1);

  // The mount is still running, so the connection stays locked.
  const blocked = await runDelegated(h);
  assertFail(blocked, 'preflight', 'wake-in-progress');
  assert.equal(h.provisionCalls.length, 1);

  h.registerTool(NAME, {
    generation: 1,
    provenance: { wakeTicketId: 'wake-ticket-1', generation: 1 },
  });
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  // Once the mount settles, the gate is released; the produced registration
  // is accepted under the still-cold-pending grant without a second provision.
  const after = await runDelegated(h);
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.cold, true);
  assert.equal(after.provisioned, false);
  assert.equal(after.grantMode, 'cold-pending');
  assert.equal(h.provisionCalls.length, 1);
  assertReadiness(h, after, 'cold-pending');
});

test('RECORD-STRICT: missing recordVersion and inherited sessionAllowlist fail closed', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    delete h.record.recordVersion;
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'record-version-missing');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.record.recordVersion = '';
    const result = await runDelegated(h);
    assertFail(result, 'preflight', 'record-version-missing');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    // `sessionAllowlist` exists on the prototype with value undefined: the
    // strict contract rejects any own or inherited occurrence of the key.
    const h = makeHarness();
    t.after(() => h.dispose());
    const hostile = Object.create({ sessionAllowlist: undefined });
    Object.assign(hostile, h.record);
    h.record = hostile;
    h.records[0] = hostile;
    const result = await runDelegated(h);
    assertFail(result, 'admission', 'mode-incompatible');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness({ record: { governance: 'deny' } });
    t.after(() => h.dispose());
    const result = await runDelegated(h);
    assertFail(result, 'admission', 'governance-denied');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    // Live record loses recordVersion after the mount: rejected post-wake and
    // the request version is never reused.
    const h = makeHarness();
    t.after(() => h.dispose());
    h.onProvision = () => {
      h.registerTool(NAME, {
        generation: 1,
        provenance: { wakeTicketId: 'wake-ticket-1', generation: 1 },
      });
      delete h.record.recordVersion;
    };
    const result = await runDelegated(h);
    assertFail(result, 'post-wake', 'record-version-missing');
    assert.equal(h.provisionCalls.length, 1);
  }
});

test('GRANT-MODE: grantMode is explicit or derived from the grant, never inferred', async (t) => {
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const result = await h.ctrl.wakeDelegated(h.record, {
      agent: h.agent,
      publicNames: [NAME],
      trustedAttempt: h.attempt(),
      grant: { generation: null },
    });
    assert.equal(result.ok, true);
    assert.equal(result.grantMode, 'cold-pending');
    assert.equal(h.provisionCalls.length, 1);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    h.registerTool(NAME, { generation: 1 });
    const result = await h.ctrl.wakeDelegated(h.record, {
      agent: h.agent,
      publicNames: [NAME],
      trustedAttempt: h.attempt(),
      grant: { generation: 1 },
    });
    assert.equal(result.ok, true);
    assert.equal(result.grantMode, 'warm');
    assert.equal(result.cold, false);
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const result = await h.ctrl.wakeDelegated(h.record, {
      agent: h.agent,
      publicNames: [NAME],
      trustedAttempt: h.attempt(),
      grant: { generation: null },
      grantMode: 'warm',
    });
    assertFail(result, 'admission', 'grant-mode-mismatch');
    assert.equal(h.provisionCalls.length, 0);
  }
  {
    const h = makeHarness();
    t.after(() => h.dispose());
    const result = await h.ctrl.wakeDelegated(h.record, {
      agent: h.agent,
      publicNames: [NAME],
      trustedAttempt: h.attempt(),
    });
    assertFail(result, 'admission', 'invalid-grant-mode');
    assert.equal(h.provisionCalls.length, 0);
  }
});
