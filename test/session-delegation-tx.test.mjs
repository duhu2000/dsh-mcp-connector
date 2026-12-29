import test from 'node:test';
import assert from 'node:assert/strict';

import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createDelegatedReadinessProof } from '../lib/delegation-contract.js';

const CONN_KEY = 'server-a';
const READ_TOOL = 'mcp__server-a__read_item';
const EXTRA_TOOL = 'mcp__server-a__read_item_extra';
const PARENT_INSTANCE = 'lead-instance-1';
const registrationIdentityFor = (name) => `registration:${name}`;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function createWorld(t, options = {}) {
  let clock = options.clock ?? 1_000_000;
  let txSequence = 0;
  let grantSequence = 0;
  const toolNames = [READ_TOOL, EXTRA_TOOL];
  const records = [{
    key: CONN_KEY,
    name: 'server-a',
    serverName: 'server-a',
    description: 'deterministic test server',
    injectionMode: 'session',
    enabled: true,
    recordVersion: 'record-1',
  }];

  const host = {
    ledger: {
      revision: 0,
      generations: new Map([[CONN_KEY, options.generation ?? 1]]),
      hostEpoch: options.hostEpoch ?? 'host-1',
      pluginEpoch: options.pluginEpoch ?? 'plugin-1',
      consumedGrants: new Set(),
      revokedGrants: new Set(),
      leases: new Map(),
      revokes: [],
      bindCalls: [],
      casCalls: [],
      taskLive: true,
      pauseBeforeCas: new Map(),
      consumePause: new Map(),
      syncPlans: new Map(),
      unknownCas: new Set(),
      revokeGrantOverride: null,
      agentsListThrow: 0,
    },
    now: () => clock,
  };

  const guards = new Set();
  const agents = [];
  const agentCtx = {
    agents: {
      list: () => {
        if (host.ledger.agentsListThrow > 0) {
          host.ledger.agentsListThrow -= 1;
          throw new Error('agents.list failed');
        }
        return [...agents];
      },
    },
    on() { return () => {}; },
  };
  const ctx = {
    tools: {
      definitions: () => toolNames.map((name) => ({ name })),
      guard(fn) {
        guards.add(fn);
        return () => guards.delete(fn);
      },
      restrict() {},
    },
  };

  const controller = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent.workspaceId,
    now: () => clock,
  });
  t.after(() => controller.dispose());

  function makeAgent(id, instanceId, workspaceId = 'workspace-a') {
    const layers = [];
    const agent = {
      id,
      instanceId,
      workspaceId,
      layers,
      ctx: {
        tools: {
          restrict({ deny }) {
            const layer = { deny: [...deny], disposed: false };
            layers.push(layer);
            return () => {
              if (layer.disposed) return;
              layer.disposed = true;
              const index = layers.indexOf(layer);
              if (index >= 0) layers.splice(index, 1);
            };
          },
        },
      },
    };
    agents.push(agent);
    return agent;
  }

  const named = {};
  for (const [key, id, instanceId] of options.agents ?? [['lead', 'lead', 'lead-instance-1'], ['child1', 'child-1', 'child-instance-1'], ['child2', 'child-2', 'child-instance-2']]) {
    named[key] = makeAgent(id, instanceId);
  }
  controller.mountAgents(agentCtx);

  function denied(agent) {
    const result = new Set();
    for (const layer of agent.layers) for (const name of layer.deny) result.add(name);
    return result;
  }

  function execute(agent, name) {
    for (const guard of guards) {
      const outcome = guard({ agent, name });
      if (typeof outcome === 'string' && outcome) return outcome;
    }
    return null;
  }

  function dispatchMeta(overrides = {}) {
    return {
      callId: 'call-default',
      taskLive: true,
      parentAgentInstanceId: PARENT_INSTANCE,
      registrationIdentity: registrationIdentityFor(READ_TOOL),
      generation: host.ledger.generations.get(CONN_KEY) ?? 1,
      hostEpoch: host.ledger.hostEpoch,
      pluginEpoch: host.ledger.pluginEpoch,
      workspaceId: 'workspace-a',
      recordVersion: 'record-1',
      ...overrides,
    };
  }

  function makeChecked(agent, overrides = {}) {
    const { ttlMs = 60_000, proofByName, readinessProof, ...rest } = overrides;
    txSequence += 1;
    grantSequence += 1;
    const publicNames = rest.publicNames ?? [READ_TOOL];
    const generation = rest.generation !== undefined
      ? rest.generation
      : (host.ledger.generations.get(CONN_KEY) ?? 1);
    const cold = generation === null;
    const verified = cold ? (rest.verifiedGeneration ?? rest.boundGeneration) : generation;
    let resolvedReadiness = readinessProof;
    if (resolvedReadiness === undefined && proofByName === undefined
        && Number.isSafeInteger(verified) && verified >= 0) {
      const names = [...publicNames].sort();
      const map = {};
      for (const publicName of names) {
        const entry = {
          connectionKey: CONN_KEY,
          generation: verified,
          publicName,
          proofMode: 'verified-owner',
          registrationIdentity: registrationIdentityFor(READ_TOOL),
        };
        if (cold) {
          Object.assign(entry, {
            wakeTicketId: 'wake-ticket-1',
            expectedWakeGeneration: verified,
            provenanceVerified: true,
          });
        }
        map[publicName] = entry;
      }
      const created = createDelegatedReadinessProof({
        wakeTicketId: 'wake-ticket-1',
        expectedWakeGeneration: verified,
        connectionKey: CONN_KEY,
        publicNames: names,
        proofByName: map,
        verifiedGeneration: verified,
        grantMode: cold ? 'cold-pending' : 'warm',
        deadlineAt: clock + ttlMs,
      });
      if (created.ok) resolvedReadiness = created;
    }
    return {
      txId: `tx-${txSequence}`,
      grantId: `grant-${grantSequence}`,
      ownerPrincipalId: 'owner-1',
      workspaceId: 'workspace-a',
      parentSessionId: 'session-parent',
      parentTaskId: 'task-1',
      parentAgentInstanceId: PARENT_INSTANCE,
      childSessionId: 'session-child',
      childAgentInstanceId: agent.instanceId,
      connectionKey: CONN_KEY,
      publicNames,
      registrationIdentity: registrationIdentityFor(READ_TOOL),
      issuedAt: clock,
      expiresAt: clock + ttlMs,
      maxUses: 1,
      recordVersion: 'record-1',
      expectedRevision: controller.status(agent).revision,
      generation,
      hostEpoch: host.ledger.hostEpoch,
      pluginEpoch: host.ledger.pluginEpoch,
      delegatable: false,
      replayable: false,
      issuer: 'host-user-ui',
      agent,
      ...(resolvedReadiness !== undefined ? { readinessProof: resolvedReadiness } : {}),
      ...rest,
    };
  }

  function hostTx(txId) {
    return {
      txId,
      async runInCas(attempt, envelope) {
        host.ledger.casCalls.push(txId);
        const pause = host.ledger.pauseBeforeCas.get(txId);
        if (pause) {
          host.ledger.pauseBeforeCas.delete(txId);
          if (pause.entered) pause.entered.resolve();
          await pause.release.promise;
        }
        const attemptGrants = [];
        let attemptLease = null;
        const tx = {
          txId: envelope?.txId ?? txId,
          revision: host.ledger.revision,
          childAgentInstanceId: envelope?.childAgentInstanceId,
          generation: host.ledger.generations.get(CONN_KEY) ?? 0,
          async consumeGrant(payload) {
            const consumeGate = host.ledger.consumePause.get(txId);
            if (consumeGate) {
              host.ledger.consumePause.delete(txId);
              if (consumeGate.entered) consumeGate.entered.resolve();
              await consumeGate.release.promise;
            }
            if (host.ledger.revokedGrants.has(payload.grantId)) {
              throw Object.assign(new Error('grant revoked by host'), { code: 'grant-revoked' });
            }
            if (host.ledger.consumedGrants.has(payload.grantId)) {
              throw Object.assign(new Error('grant already consumed'), { code: 'grant-already-consumed' });
            }
            host.ledger.consumedGrants.add(payload.grantId);
            attemptGrants.push(payload.grantId);
            return {
              ok: true,
              txId: payload.txId,
              grantId: payload.grantId,
              childAgentInstanceId: payload.childAgentInstanceId,
            };
          },
          async bindGeneration(generation) {
            host.ledger.bindCalls.push(generation);
            return generation;
          },
          async stageLease(payload) {
            if (host.ledger.revision !== tx.revision) {
              throw Object.assign(new Error('revision changed'), { code: 'cas-conflict', conflict: true });
            }
            host.ledger.revision = tx.revision + 1;
        host.ledger.leases.set(payload.txId, payload);
        attemptLease = payload.txId;
        return {
          ok: true,
          txId: payload.txId,
          leaseId: payload.leaseId,
          grantId: payload.grantId,
          childAgentInstanceId: payload.childAgentInstanceId,
          mutationRevision: host.ledger.revision,
          generation: tx.generation,
        };
      },
        };
        let result;
        try {
          result = await attempt(tx, envelope);
        } catch (error) {
          // Abort only this attempt's host-side effects. A concurrent winner stays committed.
          for (const grant of attemptGrants) host.ledger.consumedGrants.delete(grant);
          if (attemptLease !== null) host.ledger.leases.delete(attemptLease);
          throw error;
        }
        if (host.ledger.unknownCas.has(txId)) {
          // The Host committed, but the acknowledgement was lost: status is unknown.
          host.ledger.unknownCas.delete(txId);
          throw new Error('host connection lost before commit acknowledgement');
        }
        return result;
      },
      async syncMask(payload) {
        const plan = host.ledger.syncPlans.get(payload.txId);
        if (plan?.started) plan.started.resolve(payload);
        if (plan?.wait) await plan.wait.promise;
        if (plan?.afterWait) return plan.afterWait(payload);
        return {
          ok: true,
          txId: payload.txId,
          childAgentInstanceId: payload.childAgentInstanceId,
          mutationRevision: payload.mutationRevision,
          grantId: payload.grantId,
          leaseId: payload.leaseId,
        };
      },
      revokeGrant(payload) {
        host.ledger.revokes.push({ ...payload });
        if (host.ledger.revokeGrantOverride) {
          const override = host.ledger.revokeGrantOverride(payload);
          if (override !== undefined) return Promise.resolve(override);
        }
        host.ledger.revokedGrants.add(payload.grantId);
        return Promise.resolve({
          ok: true,
          txId: payload.txId,
          grantId: payload.grantId,
          childAgentInstanceId: payload.childAgentInstanceId,
        });
      },
      isTaskLive() { return host.ledger.taskLive; },
      isGrantRevoked({ grantId }) { return host.ledger.revokedGrants.has(grantId); },
      currentGeneration(connectionKey) { return host.ledger.generations.get(connectionKey); },
      currentHostEpoch() { return host.ledger.hostEpoch; },
      currentPluginEpoch() { return host.ledger.pluginEpoch; },
    };
  }

  async function commit(agent, overrides = {}) {
    const checked = makeChecked(agent, overrides);
    const tx = hostTx(checked.txId);
    const result = await controller.commitDelegated(checked, tx);
    return { checked, tx, result };
  }

  function alignHostRevision(agent) {
    host.ledger.revision = controller.status(agent).revision;
  }

  function advance(ms) {
    clock += ms;
    return clock;
  }

  return {
    controller,
    host,
    agents: named,
    makeAgent,
    now: () => clock,
    advance,
    denied,
    execute,
    dispatchMeta,
    makeChecked,
    hostTx,
    commit,
    alignHostRevision,
    records,
  };
}

test('POS-EXACT-ISOLATION: delegated lease is exact to agent, publicName, and connection', async (t) => {
  const w = createWorld(t);
  const { lead, child1, child2 } = w.agents;

  assert.ok(w.execute(child1, READ_TOOL));
  assert.ok(w.denied(child1).has(READ_TOOL));
  assert.ok(w.execute(child2, READ_TOOL));

  const { checked, result } = await w.commit(child1, { maxUses: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'committed');
  assert.equal(result.committed, true);
  assert.equal(result.blocked, false);
  assert.equal(result.partial, false);
  assert.equal(result.maskSynchronized, true);
  assert.equal(result.nextInferenceBoundary, true);
  assert.deepEqual(result.publicNames, [READ_TOOL]);
  assert.equal(result.maxUses, 2);
  assert.equal(result.remainingUses, 2);
  assert.equal(result.generation, 1);
  assert.equal(result.connectionKey, CONN_KEY);
  assert.equal(result.txId, checked.txId);
  assert.equal(result.grantId, checked.grantId);

  const staged = w.host.ledger.leases.get(checked.txId);
  assert.deepEqual(staged.publicNames, [READ_TOOL]);
  assert.equal(staged.childAgentInstanceId, child1.instanceId);
  assert.equal(staged.connectionKey, CONN_KEY);
  assert.equal(staged.workspaceId, 'workspace-a');
  assert.equal(staged.maxUses, 2);
  assert.equal(staged.recordVersion, 'record-1');

  // Only the exact recipient sees the exact delegated tool.
  assert.equal(w.execute(child1, READ_TOOL), null);
  assert.equal(w.denied(child1).has(READ_TOOL), false);
  assert.ok(w.denied(child1).has(EXTRA_TOOL));
  assert.ok(w.execute(child1, EXTRA_TOOL));
  assert.ok(w.execute(child2, READ_TOOL));
  assert.ok(w.denied(child2).has(READ_TOOL));
  assert.ok(w.execute(lead, READ_TOOL));
  assert.ok(w.denied(lead).has(READ_TOOL));

  const status1 = w.controller.delegatedStatus(child1);
  assert.equal(status1.active.length, 1);
  assert.equal(status1.active[0].publicName, READ_TOOL);
  assert.equal(status1.active[0].source, 'delegated');
  assert.equal(status1.active[0].leaseId, result.leaseId);
  assert.equal(status1.active[0].txId, checked.txId);
  assert.equal(status1.active[0].maxUses, 2);
  assert.equal(status1.active[0].remainingUses, 2);
  assert.deepEqual(status1.pending, []);
  assert.deepEqual(status1.blocked, []);
  assert.equal(w.controller.delegatedStatus(child2).active.length, 0);
  assert.equal(w.controller.delegatedStatus(lead).active.length, 0);

  assert.equal(w.controller.authorizeDelegatedDispatch(child1, READ_TOOL, w.dispatchMeta({ callId: 'iso-1' })).ok, true);
  assert.equal(w.controller.authorizeDelegatedDispatch(child1, EXTRA_TOOL, w.dispatchMeta({ callId: 'iso-2' })).code, 'no-active-delegation');
  assert.equal(w.controller.authorizeDelegatedDispatch(child2, READ_TOOL, w.dispatchMeta({ callId: 'iso-3' })).code, 'no-active-delegation');
  assert.equal(w.controller.authorizeDelegatedDispatch(lead, READ_TOOL, w.dispatchMeta({ callId: 'iso-4' })).code, 'no-active-delegation');

  const mismatch = w.makeChecked(child1, { childAgentInstanceId: child2.instanceId });
  const casCallsBefore = w.host.ledger.casCalls.length;
  const mismatchResult = await w.controller.commitDelegated(mismatch, w.hostTx(mismatch.txId));
  assert.equal(mismatchResult.ok, false);
  assert.equal(mismatchResult.code, 'instance-mismatch');
  assert.equal(w.host.ledger.casCalls.length, casCallsBefore);

  assert.equal(w.controller.countActiveSessionsForConnection(CONN_KEY), 1);
  assert.equal(w.controller.inspect(READ_TOOL, child1).active, false);
  assert.equal(w.controller.inspect(READ_TOOL, child1).delegatedActive, true);
  assert.equal(w.controller.inspect(EXTRA_TOOL, child1).delegatedActive, false);
  assert.equal(w.controller.inspect(READ_TOOL, child2).delegatedActive, false);
});

test('POS-ONE-USE: single-use delegated grant allows exactly one dispatch and exhaustion never refills', async (t) => {
  const w = createWorld(t, { generation: 3 });
  const child = w.agents.child1;

  const checked = w.makeChecked(child, { maxUses: 1 });
  assert.equal(checked.generation, 3);
  const tx = w.hostTx(checked.txId);
  const result = await w.controller.commitDelegated(checked, tx);
  assert.equal(result.ok, true);
  assert.equal(result.maxUses, 1);
  assert.equal(result.remainingUses, 1);

  const meta = w.dispatchMeta({ callId: 'call-1' });
  const first = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta });
  assert.equal(first.ok, true);
  assert.equal(first.allowed, true);
  assert.equal(first.code, 'allowed');
  assert.equal(first.remainingUses, 0);
  assert.equal(first.maxUses, 1);
  assert.equal(first.leaseId, result.leaseId);
  assert.equal(first.txId, checked.txId);
  assert.equal(first.grantId, checked.grantId);
  assert.equal(first.connectionKey, CONN_KEY);
  assert.equal(first.nextInferenceBoundary, true);

  const second = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta, callId: 'call-2' });
  assert.equal(second.ok, false);
  assert.equal(second.allowed, false);
  assert.equal(second.code, 'uses-exhausted');
  const third = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta, callId: 'call-3' });
  assert.equal(third.code, 'uses-exhausted');

  const status = w.controller.delegatedStatus(child);
  assert.equal(status.active.length, 0);
  assert.ok(w.execute(child, READ_TOOL));
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.equal(w.controller.countActiveSessionsForConnection(CONN_KEY), 0);
});

test('POS cold generation: a cold-verified grant binds the generation once, atomically', async (t) => {
  const w = createWorld(t, { generation: 3 });
  const child = w.agents.child1;

  const { checked, result } = await w.commit(child, { generation: null, verifiedGeneration: 3, maxUses: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.generation, 3);
  assert.deepEqual(w.host.ledger.bindCalls, [3]);
  const staged = w.host.ledger.leases.get(checked.txId);
  assert.equal(staged.generation, 3);

  const missing = w.makeChecked(child, { generation: null });
  const missingResult = await w.controller.commitDelegated(missing, w.hostTx(missing.txId));
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, 'generation-missing');
  assert.deepEqual(w.host.ledger.bindCalls, [3]);

  const dispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'cold-1' }));
  assert.equal(dispatch.ok, true);
  assert.equal(dispatch.generation, 3);
  assert.equal(dispatch.remainingUses, 0);
});

test('NEG-REPLAY: tx, grant, and call-id replays are rejected without side effects', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  const { checked, result } = await w.commit(child, { maxUses: 2 });
  assert.equal(result.ok, true);
  const revisionAfterCommit = w.controller.status(child).revision;
  assert.equal(revisionAfterCommit, 1);

  const replayTx = w.makeChecked(child, {
    txId: checked.txId,
    grantId: 'grant-fresh-for-replayed-tx',
    expectedRevision: revisionAfterCommit,
  });
  const replayTxResult = await w.controller.commitDelegated(replayTx, w.hostTx(replayTx.txId));
  assert.equal(replayTxResult.ok, false);
  assert.equal(replayTxResult.code, 'tx-replay');

  const reusedGrant = w.makeChecked(child, {
    grantId: checked.grantId,
    expectedRevision: revisionAfterCommit,
  });
  const reusedGrantResult = await w.controller.commitDelegated(reusedGrant, w.hostTx(reusedGrant.txId));
  assert.equal(reusedGrantResult.ok, false);
  assert.equal(reusedGrantResult.code, 'grant-consumed');
  assert.equal(w.host.ledger.leases.size, 1);
  assert.equal(w.host.ledger.consumedGrants.size, 1);

  // Host-side revocation before consumption aborts the CAS attempt atomically.
  w.host.ledger.revokedGrants.add('grant-revoked-early');
  const revokedEarly = w.makeChecked(child, {
    grantId: 'grant-revoked-early',
    expectedRevision: revisionAfterCommit,
  });
  const revokedEarlyResult = await w.controller.commitDelegated(revokedEarly, w.hostTx(revokedEarly.txId));
  assert.equal(revokedEarlyResult.ok, false);
  assert.equal(revokedEarlyResult.code, 'grant-revoked');
  assert.equal(w.host.ledger.leases.size, 1);
  assert.equal(w.host.ledger.consumedGrants.has('grant-revoked-early'), false);

  // Same call-id cannot be replayed against remaining quota.
  const meta = w.dispatchMeta({ callId: 'call-1' });
  const first = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta });
  assert.equal(first.ok, true);
  assert.equal(first.remainingUses, 1);
  const replayCall = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta });
  assert.equal(replayCall.ok, false);
  assert.equal(replayCall.code, 'call-replay');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  const second = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta, callId: 'call-2' });
  assert.equal(second.ok, true);
  assert.equal(second.remainingUses, 0);

  const afterExhaustion = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, { ...meta, callId: 'call-1' });
  assert.equal(afterExhaustion.ok, false);
  assert.ok(['call-replay', 'uses-exhausted'].includes(afterExhaustion.code));
});

test('RACE-REVISION: stale concurrent commit loses CAS and staged lease stays invisible', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const meta = w.dispatchMeta({ callId: 'race-staged' });

  const enteredA = deferred();
  const releaseA = deferred();
  w.host.ledger.pauseBeforeCas.set('tx-race-a', { entered: enteredA, release: releaseA });
  const checkedA = w.makeChecked(child, {
    txId: 'tx-race-a',
    grantId: 'grant-race-a',
    expectedRevision: 0,
    maxUses: 1,
  });
  const pendingA = w.controller.commitDelegated(checkedA, w.hostTx('tx-race-a'));
  await enteredA.promise;

  // While A is parked before the Host CAS: staged lease gives no visibility or dispatch.
  assert.ok(w.execute(child, READ_TOOL));
  assert.ok(w.denied(child).has(READ_TOOL));
  const stagedDispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, meta);
  assert.equal(stagedDispatch.ok, false);
  assert.equal(stagedDispatch.code, 'sync-pending');
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.delegatedStatus(child).pending.length, 1);

  const checkedB = w.makeChecked(child, {
    txId: 'tx-race-b',
    grantId: 'grant-race-b',
    expectedRevision: 0,
    maxUses: 2,
  });
  const resultB = await w.controller.commitDelegated(checkedB, w.hostTx('tx-race-b'));
  assert.equal(resultB.ok, true);

  releaseA.resolve();
  const resultA = await pendingA;
  assert.equal(resultA.ok, false);
  assert.equal(resultA.code, 'cas-conflict');
  assert.equal(resultA.conflict, true);
  assert.equal(resultA.committed, false);
  assert.equal(resultA.blocked, false);
  assert.deepEqual(resultA.actions, []);

  // B remains the single committed winner at Host and in the controller projection.
  assert.equal(w.host.ledger.leases.size, 1);
  assert.equal(w.host.ledger.leases.has('tx-race-b'), true);
  assert.equal(w.host.ledger.consumedGrants.has('grant-race-a'), false);
  assert.equal(w.host.ledger.consumedGrants.has('grant-race-b'), true);
  const status = w.controller.delegatedStatus(child);
  assert.equal(status.pending.length, 0);
  assert.equal(status.active.length, 1);
  assert.equal(status.active[0].leaseId, resultB.leaseId);

  assert.equal(w.execute(child, READ_TOOL), null);
  const dispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'race-win' }));
  assert.equal(dispatch.ok, true);
  assert.equal(dispatch.leaseId, resultB.leaseId);
});

test('RACE-MASK-ROLLBACK: sync failure rolls back only the failed tx, keeping concurrent winner and manual activation', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  // Independent, same-name manual activation with its own TTL.
  const manual = w.controller.activate(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 1,
    confirmed: true,
    expectedRevision: 0,
  });
  assert.equal(manual.ok, true);
  const manualExpiresAt = manual.active.find((entry) => entry.publicName === READ_TOOL).expiresAt;
  assert.equal(manualExpiresAt, w.now() + 60_000);
  w.host.ledger.revision = w.controller.status(child).revision;
  assert.equal(w.host.ledger.revision, 1);

  // Concurrent winner B commits successfully.
  const winner = await w.commit(child, { maxUses: 3 });
  assert.equal(winner.result.ok, true);
  assert.equal(winner.result.mutationRevision, 2);

  // A commits at Host CAS, then its mask sync gates.
  const startedA = deferred();
  const waitA = deferred();
  w.host.ledger.syncPlans.set('tx-rollback-a', {
    started: startedA,
    wait: waitA,
    afterWait: () => { throw new Error('host mask sync failed'); },
  });
  const checkedA = w.makeChecked(child, {
    txId: 'tx-rollback-a',
    grantId: 'grant-rollback-a',
    expectedRevision: 2,
    maxUses: 1,
  });
  const pendingA = w.controller.commitDelegated(checkedA, w.hostTx('tx-rollback-a'));
  await startedA.promise;

  // A's Host CAS effects exist, but A is pending-sync: not active, not visible as delegated.
  assert.equal(w.host.ledger.leases.has('tx-rollback-a'), true);
  assert.equal(w.host.ledger.consumedGrants.has('grant-rollback-a'), true);
  const midStatus = w.controller.delegatedStatus(child);
  assert.equal(midStatus.pending.some((entry) => entry.txId === 'tx-rollback-a'), true);
  assert.equal(midStatus.active.some((entry) => entry.txId === 'tx-rollback-a'), false);
  const midManual = w.controller.status(child).active.find((entry) => entry.publicName === READ_TOOL);
  assert.equal(midManual.expiresAt, manualExpiresAt);
  assert.equal(midManual.source, 'user-confirmed');

  // Winner B is still dispatchable mid-flight.
  const midDispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'mid-1' }));
  assert.equal(midDispatch.ok, true);
  assert.equal(midDispatch.leaseId, winner.result.leaseId);
  assert.equal(midDispatch.remainingUses, 2);

  waitA.resolve();
  const resultA = await pendingA;
  assert.equal(resultA.ok, false);
  assert.equal(resultA.code, 'sync-unverified');
  assert.equal(resultA.partial, true);
  assert.equal(resultA.blocked, true);
  assert.equal(resultA.committed, false);
  assert.equal(resultA.rollbackConfirmed, true);
  assert.equal(resultA.txId, 'tx-rollback-a');
  assert.equal(resultA.reason, 'mask-sync-unverified');
  assert.deepEqual(resultA.actions, [
    { action: 'block-execution', ok: true },
    { action: 'revoke-added-activation', ok: true, removed: true },
    { action: 'revoke-delegation-grant', ok: true },
    { action: 'retain-or-tighten-deny-mask', ok: true },
    { action: 'return-error-status', ok: true, code: 'sync-unverified' },
  ]);

  // Only A's grant is revoked; the concurrent winner's grant is untouched.
  assert.equal(w.host.ledger.revokedGrants.has('grant-rollback-a'), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === 'tx-rollback-a' && entry.reason === 'sync-unverified'), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === winner.checked.txId), false);
  assert.equal(w.host.ledger.revokedGrants.has(winner.checked.grantId), false);

  // Manual activation keeps its original TTL/source.
  const manualAfter = w.controller.status(child).active.find((entry) => entry.publicName === READ_TOOL);
  assert.equal(manualAfter.expiresAt, manualExpiresAt);
  assert.equal(manualAfter.source, 'user-confirmed');

  // Winner remains active, visible, and dispatchable; A is gone from the projection.
  const statusAfter = w.controller.delegatedStatus(child);
  assert.equal(statusAfter.pending.length, 0);
  assert.deepEqual(statusAfter.active.map((entry) => entry.txId), [winner.checked.txId]);
  assert.equal(w.execute(child, READ_TOOL), null);
  assert.ok(w.denied(child).has(EXTRA_TOOL));
  assert.equal(w.denied(child).has(READ_TOOL), false);
  const afterDispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'after-1' }));
  assert.equal(afterDispatch.ok, true);
  assert.equal(afterDispatch.leaseId, winner.result.leaseId);
  assert.equal(afterDispatch.remainingUses, 1);

  // Failed A can never be redeemed again, by grant or tx.
  const reuseA = w.makeChecked(child, {
    grantId: 'grant-rollback-a',
    expectedRevision: w.controller.status(child).revision,
  });
  const reuseResult = await w.controller.commitDelegated(reuseA, w.hostTx(reuseA.txId));
  assert.equal(reuseResult.ok, false);
  assert.equal(reuseResult.code, 'grant-consumed');
  const replayA = w.makeChecked(child, {
    txId: 'tx-rollback-a',
    expectedRevision: w.controller.status(child).revision,
  });
  const replayResult = await w.controller.commitDelegated(replayA, w.hostTx(replayA.txId));
  assert.equal(replayResult.ok, false);
  assert.equal(replayResult.code, 'tx-replay');

  // Revoking the winner must not disturb the independent manual activation.
  const revokedWinner = await w.controller.invalidateDelegated('revoke', { txId: winner.checked.txId });
  assert.equal(revokedWinner.invalidated, 1);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.execute(child, READ_TOOL), null);
  assert.equal(w.denied(child).has(READ_TOOL), false);
  const manualFinal = w.controller.status(child).active.find((entry) => entry.publicName === READ_TOOL);
  assert.equal(manualFinal.expiresAt, manualExpiresAt);
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'no-lease' })).code, 'no-active-delegation');
});

test('RACE-MASK-ROLLBACK: unconfirmed rollback stays blocked and cannot use same-name manual activation', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  const manual = w.controller.activate(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 1,
    confirmed: true,
    expectedRevision: 0,
  });
  assert.equal(manual.ok, true);
  w.host.ledger.revision = w.controller.status(child).revision;

  w.host.ledger.syncPlans.set('tx-unconfirmed', {
    afterWait: () => { throw new Error('sync failed'); },
  });
  w.host.ledger.revokeGrantOverride = (payload) => (payload.txId === 'tx-unconfirmed' ? { ok: false } : undefined);
  const checked = w.makeChecked(child, {
    txId: 'tx-unconfirmed',
    grantId: 'grant-unconfirmed',
    expectedRevision: 1,
  });
  const result = await w.controller.commitDelegated(checked, w.hostTx('tx-unconfirmed'));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.partial, true);
  assert.equal(result.blocked, true);
  assert.equal(result.rollbackConfirmed, false);
  const actions = Object.fromEntries(result.actions.map((entry) => [entry.action, entry]));
  assert.equal(actions['block-execution'].ok, true);
  assert.equal(actions['revoke-added-activation'].ok, true);
  assert.equal(actions['revoke-delegation-grant'].ok, false);
  assert.equal(actions['retain-or-tighten-deny-mask'].ok, true);
  assert.equal(actions['return-error-status'].ok, true);
  assert.equal(result.actions.length, 5);

  const blocked = w.controller.delegatedStatus(child).blocked;
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].txId, 'tx-unconfirmed');
  assert.equal(blocked[0].rollbackConfirmed, false);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);

  // Delegated dispatch refuses even though the same-name manual activation is still valid.
  const dispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'unconf-1' }));
  assert.equal(dispatch.ok, false);
  assert.equal(dispatch.code, 'execution-blocked');

  // The manual activation itself is a separate user-confirmed path and remains usable.
  assert.equal(w.execute(child, READ_TOOL), null);
  assert.ok(w.denied(child).has(EXTRA_TOOL));
});

test('RACE-MASK-ROLLBACK: unknown host commit status forces the five-step rollback, never silent success', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  w.host.ledger.unknownCas.add('tx-unknown');
  const checked = w.makeChecked(child, {
    txId: 'tx-unknown',
    grantId: 'grant-unknown',
    expectedRevision: 0,
  });
  const result = await w.controller.commitDelegated(checked, w.hostTx('tx-unknown'));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.partial, true);
  assert.equal(result.blocked, true);
  assert.equal(result.rollbackConfirmed, true);
  assert.equal(result.reason, 'cas-unverified');
  assert.deepEqual(result.actions.map((entry) => entry.action), [
    'block-execution',
    'revoke-added-activation',
    'revoke-delegation-grant',
    'retain-or-tighten-deny-mask',
    'return-error-status',
  ]);
  assert.ok(result.actions.every((entry) => entry.ok === true));

  // Host-side staged lease and grant are revoked; nothing becomes visible or dispatchable.
  assert.equal(w.host.ledger.revokedGrants.has('grant-unknown'), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === 'tx-unknown' && entry.reason === 'sync-unverified'), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.delegatedStatus(child).pending.length, 0);
  assert.ok(w.execute(child, READ_TOOL));
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'unknown-1' })).ok, false);

  const replay = w.makeChecked(child, { txId: 'tx-unknown', grantId: 'grant-unknown-2' });
  const replayResult = await w.controller.commitDelegated(replay, w.hostTx(replay.txId));
  assert.equal(replayResult.ok, false);
  assert.equal(replayResult.code, 'tx-replay');
  const reuse = w.makeChecked(child, { grantId: 'grant-unknown' });
  const reuseResult = await w.controller.commitDelegated(reuse, w.hostTx(reuse.txId));
  assert.equal(reuseResult.ok, false);
  assert.equal(reuseResult.code, 'grant-consumed');
});

test('RACE-REVOKE: revocation invalidates active leases, makes grants non-redeemable, and rolls back late sync', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  const first = await w.commit(child, { maxUses: 2 });
  assert.equal(first.result.ok, true);
  const consumed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'rev-1' }));
  assert.equal(consumed.ok, true);
  assert.equal(consumed.remainingUses, 1);

  const revoked = await w.controller.invalidateDelegated('revoke', { txId: first.checked.txId });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.reason, 'revoke');
  assert.equal(revoked.invalidated, 1);
  assert.deepEqual(revoked.txIds, [first.checked.txId]);
  assert.equal(w.host.ledger.revokedGrants.has(first.checked.grantId), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === first.checked.txId && entry.reason === 'revoke'), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));
  const afterRevoke = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'rev-2' }));
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.code, 'no-active-delegation');

  const reuse = w.makeChecked(child, {
    grantId: first.checked.grantId,
    expectedRevision: w.controller.status(child).revision,
  });
  const reuseResult = await w.controller.commitDelegated(reuse, w.hostTx(reuse.txId));
  assert.equal(reuseResult.ok, false);
  assert.equal(reuseResult.code, 'grant-consumed');

  await assert.rejects(() => w.controller.invalidateDelegated('bogus-reason'), /不支持的委派失效原因/);

  // Revocation while the mask sync is still in flight: late confirmation must roll back.
  const started = deferred();
  const wait = deferred();
  w.host.ledger.syncPlans.set('tx-late-revoke', {
    started,
    wait,
    afterWait: (payload) => ({
      ok: true,
      txId: payload.txId,
      childAgentInstanceId: payload.childAgentInstanceId,
      mutationRevision: payload.mutationRevision,
      grantId: payload.grantId,
      leaseId: payload.leaseId,
    }),
  });
  w.alignHostRevision(child);
  const checkedLate = w.makeChecked(child, {
    txId: 'tx-late-revoke',
    grantId: 'grant-late-revoke',
    expectedRevision: w.controller.status(child).revision,
  });
  const pending = w.controller.commitDelegated(checkedLate, w.hostTx('tx-late-revoke'));
  await started.promise;

  const inFlight = await w.controller.invalidateDelegated('revoke', { txId: 'tx-late-revoke' });
  assert.equal(inFlight.invalidated, 1);
  assert.ok(w.execute(child, READ_TOOL));
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'rev-3' })).ok, false);

  wait.resolve();
  const lateResult = await pending;
  assert.equal(lateResult.ok, false);
  assert.equal(lateResult.code, 'sync-unverified');
  assert.equal(lateResult.blocked, true);
  assert.equal(lateResult.partial, true);
  assert.equal(lateResult.reason, 'invalidated-during-sync');
  assert.equal(lateResult.rollbackConfirmed, true);
  assert.deepEqual(lateResult.actions.map((entry) => entry.action), [
    'block-execution',
    'revoke-added-activation',
    'revoke-delegation-grant',
    'retain-or-tighten-deny-mask',
    'return-error-status',
  ]);
  assert.equal(w.host.ledger.revokedGrants.has('grant-late-revoke'), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === 'tx-late-revoke' && entry.reason === 'sync-unverified'), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.delegatedStatus(child).pending.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'rev-4' })).ok, false);
});

test('RACE-TTL-BETWEEN-CALLS: expiry between calls denies dispatch without consuming quota', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const startedAt = w.now();
  const { checked, result } = await w.commit(child, { ttlMs: 10_000, maxUses: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.expiresAt, startedAt + 10_000);

  const first = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'ttl-1' }));
  assert.equal(first.ok, true);
  assert.equal(first.remainingUses, 1);

  w.advance(9_999);
  const failed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'ttl-fail', taskLive: false }));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'task-ended');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  w.advance(1);
  const expired = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'ttl-2' }));
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'ttl-expired');
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);

  const revoked = await w.controller.invalidateDelegated('ttl-expiry', { txId: checked.txId });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.invalidated, 1);
  assert.equal(w.host.ledger.revokedGrants.has(checked.grantId), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.grantId === checked.grantId && entry.reason === 'ttl-expiry'), true);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));

  // Timer/refresh path: an expired lease is purged from the projection and mask restored.
  w.alignHostRevision(child);
  const second = await w.commit(child, { ttlMs: 5_000, maxUses: 1 });
  assert.equal(second.result.ok, true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 1);
  w.advance(5_000);
  w.controller.refresh();
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));
  assert.equal(w.controller.countActiveSessionsForConnection(CONN_KEY), 0);
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'ttl-3' })).code, 'no-active-delegation');
});

test('RACE-TASK-END: ended parent task denies dispatch without consuming use, and task-end invalidation revokes', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  const first = await w.commit(child, { maxUses: 2 });
  assert.equal(first.result.ok, true);
  const allowed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'task-1' }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.remainingUses, 1);

  w.host.ledger.taskLive = false;
  const deniedByHost = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'task-2' }));
  assert.equal(deniedByHost.ok, false);
  assert.equal(deniedByHost.code, 'task-ended');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  w.host.ledger.taskLive = true;
  const deniedByMeta = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'task-3', taskLive: false }));
  assert.equal(deniedByMeta.ok, false);
  assert.equal(deniedByMeta.code, 'task-ended');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  const invalidated = await w.controller.invalidateDelegated('task-end', { parentTaskId: 'task-1' });
  assert.equal(invalidated.invalidated, 1);
  assert.equal(w.host.ledger.revokedGrants.has(first.checked.grantId), true);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.grantId === first.checked.grantId && entry.reason === 'task-end'), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.execute(child, READ_TOOL));
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'task-4' })).code, 'no-active-delegation');
});

test('RACE-GENERATION-CHANGE: changed generation denies old lease, invalidates, and rejects stale-generation commit', async (t) => {
  const w = createWorld(t, { generation: 1 });
  const child = w.agents.child1;

  const first = await w.commit(child, { maxUses: 2 });
  assert.equal(first.result.ok, true);
  assert.equal(first.result.generation, 1);
  const allowed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'gen-1' }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.remainingUses, 1);

  w.host.ledger.generations.set(CONN_KEY, 2);
  const denied = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'gen-2' }));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'generation-change');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  // Changing back proves the denied call did not consume quota.
  w.host.ledger.generations.set(CONN_KEY, 1);
  const allowedAgain = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'gen-3' }));
  assert.equal(allowedAgain.ok, true);
  assert.equal(allowedAgain.remainingUses, 0);

  w.host.ledger.generations.set(CONN_KEY, 2);
  const invalidated = await w.controller.invalidateDelegated('generation-change', { connectionKey: CONN_KEY });
  assert.equal(invalidated.invalidated, 1);
  assert.equal(w.host.ledger.revokedGrants.has(first.checked.grantId), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));

  // A stale-generation grant cannot be committed even when the revision matches.
  w.alignHostRevision(child);
  const stale = w.makeChecked(child, {
    generation: 1,
    expectedRevision: w.controller.status(child).revision,
  });
  const staleResult = await w.controller.commitDelegated(stale, w.hostTx(stale.txId));
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, 'generation-mismatch');
  assert.equal(w.host.ledger.leases.size, 1);
  assert.equal(w.host.ledger.consumedGrants.has(stale.grantId), false);

  w.alignHostRevision(child);
  const fresh = await w.commit(child, { maxUses: 1 });
  assert.equal(fresh.result.ok, true);
  assert.equal(fresh.result.generation, 2);
  assert.equal(w.controller.delegatedStatus(child).active[0].txId, fresh.checked.txId);
});

test('RACE-HOST-RESTART: changed host epoch denies old lease, invalidates, and stale-epoch commit rolls back', async (t) => {
  const w = createWorld(t, { hostEpoch: 'host-1' });
  const child = w.agents.child1;

  const first = await w.commit(child, { maxUses: 2 });
  assert.equal(first.result.ok, true);
  const allowed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'host-1a' }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.remainingUses, 1);

  w.host.ledger.hostEpoch = 'host-2';
  const denied = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'host-2' }));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'host-restart');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  const invalidated = await w.controller.invalidateDelegated('host-restart', { txId: first.checked.txId });
  assert.equal(invalidated.invalidated, 1);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === first.checked.txId && entry.reason === 'host-restart'), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));

  // Stale-epoch commit: Host CAS + sync nominally succeed, but the post-check sees the new epoch and rolls back.
  w.alignHostRevision(child);
  const stale = w.makeChecked(child, {
    hostEpoch: 'host-1',
    expectedRevision: w.controller.status(child).revision,
  });
  const staleResult = await w.controller.commitDelegated(stale, w.hostTx(stale.txId));
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, 'sync-unverified');
  assert.equal(staleResult.blocked, true);
  assert.equal(staleResult.rollbackConfirmed, true);
  assert.equal(staleResult.reason, 'host-restart');
  assert.equal(w.host.ledger.revokedGrants.has(stale.grantId), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));

  w.alignHostRevision(child);
  const fresh = await w.commit(child, { maxUses: 1 });
  assert.equal(fresh.result.ok, true);
  assert.equal(fresh.result.hostEpoch ?? null, null); // result has no hostEpoch field
  assert.equal(w.controller.delegatedStatus(child).active[0].txId, fresh.checked.txId);
});

test('RACE-PLUGIN-RESTART: plugin epoch change denies and invalidates leases; dispose revokes host grants', async (t) => {
  const w = createWorld(t, { pluginEpoch: 'plugin-a' });
  const child = w.agents.child1;

  const first = await w.commit(child, { maxUses: 2 });
  assert.equal(first.result.ok, true);
  const allowed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'plug-1' }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.remainingUses, 1);

  w.host.ledger.pluginEpoch = 'plugin-b';
  const denied = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'plug-2' }));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'plugin-restart');
  assert.equal(w.controller.delegatedStatus(child).active[0].remainingUses, 1);

  const invalidated = await w.controller.invalidateDelegated('plugin-restart', { publicName: READ_TOOL });
  assert.equal(invalidated.invalidated, 1);
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === first.checked.txId && entry.reason === 'plugin-restart'), true);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));

  w.alignHostRevision(child);
  const fresh = await w.commit(child, { maxUses: 1 });
  assert.equal(fresh.result.ok, true);

  w.controller.dispose();
  await flushMicrotasks();
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === fresh.checked.txId && entry.reason === 'plugin-restart'), true);
  assert.equal(w.host.ledger.revokedGrants.has(fresh.checked.grantId), true);
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'plug-3' })).code, 'host-unavailable');
});

test('REGRESSION: manual activate, status, guard, and deactivate keep their original behavior', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;

  assert.throws(() => w.controller.activate(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 1,
    expectedRevision: 0,
  }), /激活必须来自用户明确确认/);

  const preview = w.controller.previewActivation(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 2,
  });
  assert.equal(preview.connectionKey, CONN_KEY);
  assert.equal(preview.ttlMinutes, 2);
  assert.equal(preview.requiresConfirmation, true);
  assert.equal(preview.expiresAt, w.now() + 120_000);
  assert.equal(w.controller.status(child).revision, 0);

  assert.throws(() => w.controller.activate(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 1,
    confirmed: true,
    expectedRevision: 3,
  }), /会话工具状态已变化/);
  assert.equal(w.controller.status(child).activeCount, 0);

  const activated = w.controller.activate(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 5,
    confirmed: true,
    expectedRevision: 0,
  });
  assert.equal(activated.ok, true);
  assert.equal(activated.changed, true);
  assert.equal(activated.committed, true);
  assert.equal(activated.mutationRevision, 1);
  assert.deepEqual(activated.activated, [READ_TOOL]);
  assert.equal(activated.nextInferenceBoundary, true);
  assert.equal(activated.maskPending, false);
  assert.equal(activated.activeCount, 1);
  assert.equal(activated.active[0].publicName, READ_TOOL);
  assert.equal(activated.active[0].source, 'user-confirmed');
  assert.equal(activated.active[0].expiresAt, w.now() + 300_000);
  assert.equal(w.controller.status(child).revision, 1);
  assert.equal(w.execute(child, READ_TOOL), null);
  assert.ok(w.denied(child).has(EXTRA_TOOL));
  assert.equal(w.denied(child).has(READ_TOOL), false);
  assert.equal(w.controller.delegatedStatus(child).activeCount, 0);
  assert.equal(w.controller.inspect(READ_TOOL, child).active, true);
  assert.equal(w.controller.inspect(READ_TOOL, child).delegatedActive, false);

  assert.throws(() => w.controller.deactivate(child, {
    publicNames: [READ_TOOL],
    expectedRevision: 0,
  }), /会话工具状态已变化/);

  const deactivated = w.controller.deactivate(child, {
    publicNames: [READ_TOOL],
    connectionKey: CONN_KEY,
    expectedRevision: 1,
  });
  assert.equal(deactivated.ok, true);
  assert.equal(deactivated.changed, true);
  assert.equal(deactivated.committed, true);
  assert.equal(deactivated.mutationRevision, 2);
  assert.equal(deactivated.activeCount, 0);
  assert.equal(w.controller.status(child).revision, 2);
  assert.ok(w.execute(child, READ_TOOL));
  assert.ok(w.denied(child).has(READ_TOOL));

  const noop = w.controller.deactivate(child, {
    publicNames: [READ_TOOL],
    connectionKey: CONN_KEY,
    expectedRevision: 2,
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.mutationRevision, null);
  assert.equal(noop.ok, true);

  // Delegated path still works alongside a manual history.
  w.alignHostRevision(child);
  const delegated = await w.commit(child, { maxUses: 1 });
  assert.equal(delegated.result.ok, true);
  assert.equal(w.execute(child, READ_TOOL), null);
  assert.equal(w.controller.inspect(READ_TOOL, child).delegatedActive, true);
});

test('B3-CAS-NO-CALLBACK: runInCas returning a bare receipt without executing attempt is rejected and rolled back', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const checked = w.makeChecked(child, { txId: 'tx-no-callback', grantId: 'grant-no-callback', expectedRevision: 0 });
  const tx = w.hostTx('tx-no-callback');
  tx.runInCas = async () => ({ mutationRevision: 1, generation: 1 });
  const result = await w.controller.commitDelegated(checked, tx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.committed, false);
  assert.equal(result.blocked, true);
  assert.equal(result.partial, true);
  assert.equal(result.rollbackConfirmed, true);
  assert.equal(result.actions.length, 5);
  assert.ok(w.host.ledger.revokes.some((entry) => entry.txId === 'tx-no-callback' && entry.reason === 'sync-unverified'));
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.delegatedStatus(child).pending.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'no-callback-1' })).ok, false);
});

test('B3-SYNC-ECHO: syncMask echoing the request without ok:true is not a positive receipt', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  w.host.ledger.syncPlans.set('tx-echo', {
    afterWait: (payload) => ({
      txId: payload.txId,
      childAgentInstanceId: payload.childAgentInstanceId,
      mutationRevision: payload.mutationRevision,
    }),
  });
  const checked = w.makeChecked(child, { txId: 'tx-echo', grantId: 'grant-echo', expectedRevision: 0 });
  const result = await w.controller.commitDelegated(checked, w.hostTx('tx-echo'));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.blocked, true);
  assert.equal(result.partial, true);
  assert.equal(result.rollbackConfirmed, true);
  assert.equal(result.reason, 'mask-sync-unverified');
  assert.deepEqual(result.actions.map((entry) => entry.action), [
    'block-execution',
    'revoke-added-activation',
    'revoke-delegation-grant',
    'retain-or-tighten-deny-mask',
    'return-error-status',
  ]);
  assert.ok(result.actions.every((entry) => entry.ok === true));
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.delegatedStatus(child).pending.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));
});

test('B5-STRICT-REVOKE: boolean false, bare undefined, mismatched txId, and {ok:false} never confirm rollback', async (t) => {
  const variants = [
    { name: 'boolean-false', result: () => false },
    { name: 'bare-undefined', result: () => undefined },
    {
      name: 'mismatched-tx',
      result: (payload) => ({
        ok: true,
        txId: 'tx-other',
        grantId: payload.grantId,
        childAgentInstanceId: payload.childAgentInstanceId,
      }),
    },
    { name: 'ok-false', result: () => ({ ok: false }) },
  ];
  for (const variant of variants) {
    const w = createWorld(t);
    const child = w.agents.child1;
    w.host.ledger.syncPlans.set('tx-revoke-strict', {
      afterWait: () => { throw new Error('sync failed'); },
    });
    const checked = w.makeChecked(child, { txId: 'tx-revoke-strict', grantId: 'grant-revoke-strict', expectedRevision: 0 });
    const tx = w.hostTx('tx-revoke-strict');
    tx.revokeGrant = async (payload) => {
      w.host.ledger.revokes.push({ ...payload, variant: variant.name });
      return variant.result(payload);
    };
    const result = await w.controller.commitDelegated(checked, tx);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'sync-unverified');
    const actions = Object.fromEntries(result.actions.map((entry) => [entry.action, entry]));
    assert.equal(actions['block-execution'].ok, true);
    assert.equal(actions['revoke-added-activation'].ok, true);
    assert.equal(actions['revoke-delegation-grant'].ok, false);
    assert.equal(result.rollbackConfirmed, false);
    const status = w.controller.delegatedStatus(child);
    assert.equal(status.active.length, 0);
    assert.equal(status.blocked.length, 1);
    assert.equal(status.blocked[0].rollbackConfirmed, false);
    const dispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'strict-1' }));
    assert.equal(dispatch.ok, false);
    assert.equal(dispatch.code, 'execution-blocked');
  }
});

test('B5-POST-COMMIT-THROW: agents.list failure after syncMask becomes a five-step rollback', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  w.host.ledger.syncPlans.set('tx-list-fail', {
    afterWait: (payload) => {
      w.host.ledger.agentsListThrow = 1;
      return {
        ok: true,
        txId: payload.txId,
        childAgentInstanceId: payload.childAgentInstanceId,
        mutationRevision: payload.mutationRevision,
        grantId: payload.grantId,
        leaseId: payload.leaseId,
      };
    },
  });
  const checked = w.makeChecked(child, { txId: 'tx-list-fail', grantId: 'grant-list-fail', expectedRevision: 0 });
  const result = await w.controller.commitDelegated(checked, w.hostTx('tx-list-fail'));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.partial, true);
  assert.equal(result.blocked, true);
  assert.equal(result.rollbackConfirmed, true);
  assert.equal(result.reason, 'post-commit-unverified');
  assert.equal(result.actions.length, 5);
  assert.ok(result.actions.every((entry) => entry.ok === true));
  assert.ok(w.host.ledger.revokes.some((entry) => entry.txId === 'tx-list-fail' && entry.reason === 'sync-unverified'));
  assert.equal(w.controller.delegatedStatus(child).pending.length, 0);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.delegatedStatus(child).blocked[0].rollbackConfirmed, true);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));
});

test('B4-CONCURRENT-MANUAL: manual activate during consumeGrant never shares the same revision', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const entered = deferred();
  const release = deferred();
  w.host.ledger.consumePause.set('tx-manual-race', { entered, release });
  const checked = w.makeChecked(child, { txId: 'tx-manual-race', grantId: 'grant-manual-race', expectedRevision: 0 });
  const pending = w.controller.commitDelegated(checked, w.hostTx('tx-manual-race'));
  await entered.promise;

  const manual = w.controller.activate(child, {
    connectionKey: CONN_KEY,
    publicNames: [READ_TOOL],
    ttlMinutes: 1,
    confirmed: true,
    expectedRevision: 0,
  });
  assert.equal(manual.ok, true);
  assert.equal(manual.mutationRevision, 1);
  assert.equal(w.controller.status(child).revision, 1);

  release.resolve();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'cas-conflict');
  assert.equal(result.conflict, true);
  assert.equal(result.committed, false);
  assert.equal(w.host.ledger.leases.has('tx-manual-race'), false);
  assert.equal(w.host.ledger.consumedGrants.has('grant-manual-race'), false);
  assert.equal(w.host.ledger.revision, 0);
  assert.equal(w.controller.status(child).revision, 1);
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.equal(w.controller.status(child).activeCount, 1);
  assert.equal(w.execute(child, READ_TOOL), null);
});

test('B6-CONFIRMED-ROLLBACK: independent same-name winner without manual activation stays visible', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const winner = await w.commit(child, { maxUses: 2 });
  assert.equal(winner.result.ok, true);

  w.host.ledger.syncPlans.set('tx-rollback-winner', {
    afterWait: () => { throw new Error('host mask sync failed'); },
  });
  const checkedA = w.makeChecked(child, {
    txId: 'tx-rollback-winner',
    grantId: 'grant-rollback-winner',
    expectedRevision: 1,
    maxUses: 1,
  });
  const resultA = await w.controller.commitDelegated(checkedA, w.hostTx('tx-rollback-winner'));
  assert.equal(resultA.ok, false);
  assert.equal(resultA.code, 'sync-unverified');
  assert.equal(resultA.rollbackConfirmed, true);
  assert.equal(resultA.reason, 'mask-sync-unverified');
  assert.ok(resultA.actions.every((entry) => entry.ok === true));

  // Winner B remains active with no manual activation to carry the deny mask.
  assert.equal(w.controller.status(child).activeCount, 0);
  assert.equal(w.denied(child).has(READ_TOOL), false);
  assert.equal(w.execute(child, READ_TOOL), null);
  const statusAfter = w.controller.delegatedStatus(child);
  assert.equal(statusAfter.active.length, 1);
  assert.equal(statusAfter.active[0].leaseId, winner.result.leaseId);
  assert.equal(statusAfter.pending.length, 0);
  assert.equal(statusAfter.blocked.length, 1);
  assert.equal(statusAfter.blocked[0].txId, 'tx-rollback-winner');
  assert.equal(statusAfter.blocked[0].rollbackConfirmed, true);
  const dispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'winner-after' }));
  assert.equal(dispatch.ok, true);
  assert.equal(dispatch.leaseId, winner.result.leaseId);
  assert.equal(dispatch.remainingUses, 1);
});

test('B7-AUTHORITATIVE-CLOCK-AND-BINDINGS: callMeta.now is ignored and missing authority facts deny dispatch', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const committed = await w.commit(child, { ttlMs: 10_000, maxUses: 2 });
  assert.equal(committed.result.ok, true);
  const allowed = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'bind-ok' }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.leaseId, committed.result.leaseId);
  assert.equal(allowed.remainingUses, 1);
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'bind-no-parent', parentAgentInstanceId: undefined,
  })).code, 'instance-mismatch');
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'bind-wrong-parent', parentAgentInstanceId: 'other-parent-instance',
  })).code, 'instance-mismatch');
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'bind-no-reg', registrationIdentity: undefined,
  })).code, 'owner-proof-unavailable');
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'bind-wrong-reg', registrationIdentity: 'registration:other-tool',
  })).code, 'owner-proof-unavailable');
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'bind-wrong-child', childAgentInstanceId: 'other-child-instance',
  })).code, 'instance-mismatch');
  w.host.ledger.revokedGrants.add(committed.checked.grantId);
  assert.equal(w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'bind-revoked',
  })).code, 'grant-revoked');
  // A caller-supplied callMeta.now cannot revive an expired lease: only the
  // controller's injected authoritative clock decides.
  w.advance(10_000);
  const backdated = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({
    callId: 'clock-backdated',
    now: w.now() - 5_000,
  }));
  assert.equal(backdated.ok, false);
  assert.equal(backdated.code, 'ttl-expired');
});

test('NB3/NB4: per-lease status, request-level callId dedupe, strict record, and forgetConnection revoke', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const single = await w.commit(child, { maxUses: 1 });
  assert.equal(single.result.ok, true);
  const used = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'one-shot' }));
  assert.equal(used.ok, true);
  w.alignHostRevision(child);
  const live = await w.commit(child, { maxUses: 2 });
  assert.equal(live.result.ok, true);
  const status = w.controller.delegatedStatus(child);
  assert.deepEqual(status.active.map((entry) => entry.leaseId), [live.result.leaseId]);
  assert.equal(status.activeCount, 1);

  // One request callId cannot be replayed under another publicName or lease.
  const multi = await w.commit(child, { publicNames: [READ_TOOL, EXTRA_TOOL], maxUses: 3 });
  assert.equal(multi.result.ok, true);
  const shared = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'req-shared' }));
  assert.equal(shared.ok, true);
  assert.equal(shared.leaseId, live.result.leaseId);
  const crossName = w.controller.authorizeDelegatedDispatch(child, EXTRA_TOOL, w.dispatchMeta({ callId: 'req-shared' }));
  assert.equal(crossName.ok, false);
  assert.equal(crossName.code, 'call-replay');
  w.alignHostRevision(child);
  const fresh = await w.commit(child, { maxUses: 2 });
  assert.equal(fresh.result.ok, true);
  const crossLease = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: 'req-shared' }));
  assert.equal(crossLease.ok, false);
  assert.equal(crossLease.code, 'call-replay');

  // forgetConnection invalidates and revokes delegated grants on the Host.
  w.controller.forgetConnection(CONN_KEY);
  await flushMicrotasks();
  assert.equal(w.controller.delegatedStatus(child).active.length, 0);
  assert.ok(w.denied(child).has(READ_TOOL));
  assert.ok(w.execute(child, READ_TOOL));
  assert.equal(w.host.ledger.revokes.some((entry) => entry.txId === fresh.checked.txId && entry.reason === 'revoke'), true);
  assert.equal(w.host.ledger.revokedGrants.has(fresh.checked.grantId), true);
  assert.equal(w.controller.countActiveSessionsForConnection(CONN_KEY), 0);

  // Strict delegated record: an own/undefined sessionAllowlist is rejected,
  // and a read-only policy denies dispatch.
  const w2 = createWorld(t);
  const c2 = w2.agents.child1;
  w2.records[0].sessionAllowlist = undefined;
  const bad = await w2.commit(c2, { maxUses: 1 });
  assert.equal(bad.result.ok, false);
  assert.equal(bad.result.code, 'mode-incompatible');
  delete w2.records[0].sessionAllowlist;
  const ro = await w2.commit(c2, { maxUses: 1 });
  assert.equal(ro.result.ok, true);
  w2.records[0].readOnly = false;
  const deniedReadOnly = w2.controller.authorizeDelegatedDispatch(c2, READ_TOOL, w2.dispatchMeta({ callId: 'ro-1' }));
  assert.equal(deniedReadOnly.ok, false);
  assert.equal(deniedReadOnly.code, 'governance-denied');
});

test('P1-REVOKE-NON-FALSE: isGrantRevoked must explicitly return false (rejects Promises and non-booleans)', async (t) => {
  for (const [label, fn] of [
    ['async-true', async () => true],
    ['async-false', async () => false],
    ['undefined', () => undefined],
    ['null', () => null],
  ]) {
    const w = createWorld(t);
    const child = w.agents.child1;
    const checked = w.makeChecked(child, { maxUses: 1 });
    const tx = w.hostTx(checked.txId);
    tx.isGrantRevoked = fn;
    const committed = await w.controller.commitDelegated(checked, tx);
    assert.equal(committed.result ?? committed.ok, true, `${label} commit should succeed`);
    const dispatch = w.controller.authorizeDelegatedDispatch(child, READ_TOOL, w.dispatchMeta({ callId: `rev-${label}` }));
    assert.equal(dispatch.ok, false, `${label} must be denied`);
    assert.equal(dispatch.code, 'grant-revoked', `${label} code`);
  }
});

test('P1-CAS-RECEIPT-IMMUTABLE: mutating runInCas callback return cannot spoof mutationRevision', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const checked = w.makeChecked(child, { maxUses: 1 });
  const tx = w.hostTx(checked.txId);
  const originalRunInCas = tx.runInCas;
  tx.runInCas = async (attempt, envelope) => {
    const returned = await originalRunInCas(attempt, envelope);
    returned.mutationRevision = 42;
    return returned;
  };
  const result = await w.controller.commitDelegated(checked, tx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.rollbackConfirmed, true);
  assert.equal(w.host.ledger.revokedGrants.has(checked.grantId), true);
  assert.equal(w.controller.delegatedStatus(child).activeCount, 0);
});

test('P1-CAS-OUTER-GETTER-THROW: throwing ok getter on CAS receipt triggers 5-step rollback', async (t) => {
  const w = createWorld(t);
  const child = w.agents.child1;
  const checked = w.makeChecked(child, { maxUses: 1 });
  const tx = w.hostTx(checked.txId);
  const originalRunInCas = tx.runInCas;
  tx.runInCas = async (attempt, envelope) => {
    await originalRunInCas(attempt, envelope);
    return Object.defineProperty({}, 'ok', {
      enumerable: true,
      get() { throw new Error('unreadable'); },
    });
  };
  const result = await w.controller.commitDelegated(checked, tx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sync-unverified');
  assert.equal(result.rollbackConfirmed, true);
  assert.equal(w.host.ledger.revokedGrants.has(checked.grantId), true);
  assert.equal(w.host.ledger.revokes.length, 1);
  assert.equal(w.controller.delegatedStatus(child).activeCount, 0);
});

test('P1-RECEIPT-REQUIRED-FIELDS: bare { ok: true } missing binding ids fails closed for syncMask/consumeGrant/stageLease', async (t) => {
  // syncMask returning bare { ok: true }
  {
    const w = createWorld(t);
    const child = w.agents.child1;
    const checked = w.makeChecked(child, { maxUses: 1 });
    const tx = w.hostTx(checked.txId);
    tx.syncMask = async () => ({ ok: true });
    const result = await w.controller.commitDelegated(checked, tx);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'sync-unverified');
    assert.equal(result.rollbackConfirmed, true);
    assert.equal(w.host.ledger.revokedGrants.has(checked.grantId), true);
  }
  // consumeGrant returning bare { ok: true }
  {
    const w = createWorld(t);
    const child = w.agents.child1;
    const checked = w.makeChecked(child, { maxUses: 1 });
    const tx = w.hostTx(checked.txId);
    const originalRunInCas = tx.runInCas;
    tx.runInCas = (attempt, envelope) => originalRunInCas(
      (innerTx, env) => attempt({ ...innerTx, consumeGrant: async () => ({ ok: true }) }, env),
      envelope,
    );
    const result = await w.controller.commitDelegated(checked, tx);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'sync-unverified');
  }
  // stageLease returning bare { ok: true }
  {
    const w = createWorld(t);
    const child = w.agents.child1;
    const checked = w.makeChecked(child, { maxUses: 1 });
    const tx = w.hostTx(checked.txId);
    const originalRunInCas = tx.runInCas;
    tx.runInCas = (attempt, envelope) => originalRunInCas(
      (innerTx, env) => attempt({ ...innerTx, stageLease: async () => ({ ok: true }) }, env),
      envelope,
    );
    const result = await w.controller.commitDelegated(checked, tx);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'sync-unverified');
  }
});
