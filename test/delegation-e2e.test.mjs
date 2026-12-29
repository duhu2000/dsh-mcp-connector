import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELEGATION_GRANT_MODES,
  DELEGATION_STATES,
} from '../lib/delegation-contract.js';
import { createSessionGrantCore } from '../lib/session-grant-core.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createDelegationDiagnostics } from '../lib/delegation-diagnostics.js';

const CONN_KEY = 'server-a';
const READ_TOOL = 'mcp__server-a__read_item';
const SIBLING_TOOL = 'mcp__server-a__list_items';
const OWNER_ID = 'owner-1';
const WORKSPACE_ID = 'workspace-a';
const PARENT_SESSION_ID = 'parent-session-1';
const CHILD_SESSION_ID = 'child-session-1';
const PARENT_TASK_ID = 'task-1';
const PARENT_INSTANCE_ID = 'parent-instance-1';
const CHILD_INSTANCE_ID = 'child-instance-1';
const RECORD_VERSION = 'record-v1';
const HOST_EPOCH = 'host-epoch-1';
const PLUGIN_EPOCH = 'plugin-epoch-1';
const REGISTRATION_IDENTITY_FOR = (name) => `reg:${name}`;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Thin fake Host world that wires the REAL exported Phase 1 modules together
 * (no string generation shims, no synthesized readiness proofs, no bypassing core).
 */
function createE2EWorld(t, options = {}) {
  let clock = options.clock ?? 1_000_000;
  let txSeq = 0;
  let grantSeq = 0;
  let wakeSeq = 0;

  const toolNames = options.toolNames ?? [READ_TOOL, SIBLING_TOOL];
  const record = {
    key: CONN_KEY,
    name: 'server-a',
    serverName: 'server-a',
    description: 'e2e test server',
    transport: 'streamable-http',
    url: 'https://example.invalid/mcp',
    enabled: true,
    injectionMode: 'session',
    governance: 'allow',
    processMode: options.processMode ?? 'on-demand',
    recordVersion: RECORD_VERSION,
  };
  const records = [record];

  const host = {
    revision: 0,
    generation: options.generation ?? 1,
    hostEpoch: HOST_EPOCH,
    pluginEpoch: PLUGIN_EPOCH,
    taskLive: true,
    parentAgentInstanceId: PARENT_INSTANCE_ID,
    childAgentInstanceId: CHILD_INSTANCE_ID,
    workspaceId: WORKSPACE_ID,
    registered: new Map(),
    proofs: new Map(),
    consumedGrants: new Set(),
    revokedGrants: new Set(),
    stagedLeases: new Map(),
    boundGenerations: [],
    revokes: [],
    provisionCalls: [],
    ticketCurrent: true,
    onProvision: null,
    syncMaskOverride: null,
    consumePause: null,
    revokeGrantOverride: null,
    readOnly: true,
    governance: 'allow',
  };

  function registerWithProvenance(publicName, {
    generation = host.generation,
    wakeTicketId = null,
    expectedWakeGeneration = null,
    cold = false,
  } = {}) {
    const prefix = `mcp__${record.serverName}__`;
    const shortName = publicName.startsWith(prefix) ? publicName.slice(prefix.length) : publicName;
    host.registered.set(publicName, { name: shortName, publicName });
    const proof = {
      connectionKey: CONN_KEY,
      publicName,
      proofMode: 'verified-owner',
      generation,
      registrationIdentity: REGISTRATION_IDENTITY_FOR(publicName),
    };
    if (cold) {
      proof.wakeTicketId = wakeTicketId;
      proof.expectedWakeGeneration = expectedWakeGeneration;
      proof.provenanceVerified = true;
    }
    host.proofs.set(publicName, proof);
  }

  function makeAgent(id, instanceId, workspaceId = WORKSPACE_ID) {
    const layers = [];
    return {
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
              const idx = layers.indexOf(layer);
              if (idx >= 0) layers.splice(idx, 1);
            };
          },
        },
      },
    };
  }

  const lead = makeAgent(PARENT_SESSION_ID, PARENT_INSTANCE_ID);
  const child = makeAgent(CHILD_SESSION_ID, CHILD_INSTANCE_ID);
  const agents = [lead, child];
  const guards = new Set();

  const ctx = {
    tools: {
      definitions: () => [...host.registered.keys()].map((name) => ({ name })),
      guard(fn) {
        guards.add(fn);
        return () => guards.delete(fn);
      },
      restrict() {},
    },
  };

  const lazy = createLazySpawnController({
    enableProcessMode: true,
    allowNameOnlyRegistration: false,
    getLatestRecord: (key) => records.find((r) => r.key === key) ?? null,
    getAllRecords: () => records,
    getScopeBinding: () => ({ global: true, projects: [] }),
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    isAccessBlocked: () => null,
    isStdioConfirmed: () => true,
    now: () => clock,
    readRegisteredTools: () => ({
      supported: true,
      tools: [...host.registered.values()],
    }),
    provisionRecord: async (rec, provisionOpts) => {
      // Consume the real wakeTicketId and expectedWakeGeneration passed in options
      // (never read from a test closure holding the expected ticket).
      host.provisionCalls.push({
        key: rec.key,
        wakeTicketId: provisionOpts?.wakeTicketId,
        expectedWakeGeneration: provisionOpts?.expectedWakeGeneration,
      });
      if (host.onProvision) {
        await host.onProvision(rec, provisionOpts, host);
      } else {
        for (const name of toolNames) {
          registerWithProvenance(name, {
            generation: provisionOpts.expectedWakeGeneration,
            wakeTicketId: provisionOpts.wakeTicketId,
            expectedWakeGeneration: provisionOpts.expectedWakeGeneration,
            cold: true,
          });
        }
      }
      return { status: 'mounted' };
    },
  });

  const tx = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent.workspaceId,
    now: () => clock,
    checkLazyActivationBlock: (rec, names) => lazy.checkActivationBlock(rec, names),
  });
  tx.mountAgents({
    agents: { list: () => [...agents] },
    on() { return () => {}; },
  });

  const diagnostics = createDelegationDiagnostics({
    verifyOwnerChannel: (channel) => {
      if (
        channel
        && channel.token === 'trusted-owner-token'
        && channel.channel === 'owner-ui'
        && channel.isChildChannel !== true
      ) {
        return { ok: true, ownerPrincipalId: OWNER_ID };
      }
      return { ok: false };
    },
  });

  const capabilities = {
    trustedDelegation: true,
    getRegistrationOwner: (publicName) => host.proofs.get(publicName) ?? null,
  };

  const core = createSessionGrantCore({
    policy: 'delegated',
    now: () => clock,
    capabilities,
  });

  t.after(() => {
    tx.dispose();
    lazy.dispose();
  });

  function denied(agent) {
    const out = new Set();
    for (const layer of agent.layers) {
      for (const name of layer.deny) out.add(name);
    }
    return out;
  }

  function nextIds() {
    txSeq += 1;
    grantSeq += 1;
    wakeSeq += 1;
    return {
      txId: `tx-${txSeq}`,
      grantId: `grant-${grantSeq}`,
      wakeTicketId: `wake-ticket-${wakeSeq}`,
    };
  }

  function makeGrant({
    grantId,
    grantMode,
    generation,
    publicNames = [READ_TOOL],
    maxUses = 1,
    ttlMs = 60_000,
    expectedRevision = host.revision,
  }) {
    return {
      grantId,
      ownerPrincipalId: OWNER_ID,
      workspaceId: WORKSPACE_ID,
      parentSessionId: PARENT_SESSION_ID,
      parentTaskId: PARENT_TASK_ID,
      childSessionId: CHILD_SESSION_ID,
      parentAgentInstanceId: PARENT_INSTANCE_ID,
      childAgentInstanceId: CHILD_INSTANCE_ID,
      connectionKey: CONN_KEY,
      publicNames: [...publicNames],
      issuedAt: clock,
      expiresAt: clock + ttlMs,
      recordVersion: RECORD_VERSION,
      expectedRevision,
      generation,
      grantMode,
      maxUses,
      delegatable: false,
      replayable: false,
      issuer: 'host-user-ui',
    };
  }

  function buildBaseline(grant, { wakeReadiness = null, includeObserved = true } = {}) {
    const isWarm = grant.grantMode === DELEGATION_GRANT_MODES.WARM;
    const proofByName = {};
    if (wakeReadiness) {
      Object.assign(proofByName, wakeReadiness.proofByName);
    } else if (isWarm) {
      for (const name of grant.publicNames) {
        const p = host.proofs.get(name);
        if (p) proofByName[name] = { ...p };
      }
    }
    const snapshot = {
      ownerPrincipalId: OWNER_ID,
      workspaceId: host.workspaceId,
      parentSessionId: PARENT_SESSION_ID,
      parentTaskId: PARENT_TASK_ID,
      childSessionId: CHILD_SESSION_ID,
      parentAgentInstanceId: host.parentAgentInstanceId,
      childAgentInstanceId: host.childAgentInstanceId,
      connectionKey: CONN_KEY,
      recordVersion: record.recordVersion,
      expectedRevision: tx.status(child).revision ?? 0,
      generation: isWarm
        ? grant.generation
        : (wakeReadiness ? wakeReadiness.verifiedGeneration : null),
      hostEpoch: host.hostEpoch,
      pluginEpoch: host.pluginEpoch,
      revoked: host.revokedGrants.has(grant.grantId),
      taskLive: host.taskLive,
      uses: 0,
    };
    if (isWarm || wakeReadiness) {
      snapshot.registrationIdentity = REGISTRATION_IDENTITY_FOR(grant.publicNames[0]);
    }
    const baseline = {
      provenance: {
        trusted: true,
        source: 'host-user-ui',
        channel: 'host-user-ui',
        prompt: false,
        toolResult: false,
      },
      caller: { role: 'host', identitySource: 'host', modelSelected: false },
      grantAuthoritative: true,
      grant,
      snapshot,
      membership: { workspaceId: host.workspaceId, member: true },
      record: { ...record },
      policy: {
        governance: host.governance === 'allow',
        readOnly: host.readOnly,
        stdioAllowed: true,
      },
      now: clock,
    };
    if (Object.keys(proofByName).length > 0) baseline.proofByName = proofByName;
    if (wakeReadiness && !isWarm) baseline.verifiedGeneration = wakeReadiness.verifiedGeneration;
    if (includeObserved) baseline.observedPublicNames = [...host.registered.keys()];
    return baseline;
  }

  function makeHostTx(txId, grant) {
    const hostTx = {
      txId,
      isGrantRevoked: (gid) => host.revokedGrants.has(gid),
      isTaskLive: () => host.taskLive,
      getCurrentRevision: () => host.revision,
      currentGeneration: () => host.generation,
      currentHostEpoch: () => host.hostEpoch,
      currentPluginEpoch: () => host.pluginEpoch,
      getCurrentWorkspaceId: () => host.workspaceId,
      getCurrentParentAgentInstanceId: () => host.parentAgentInstanceId,
      getCurrentChildAgentInstanceId: () => host.childAgentInstanceId,
      getSelectedRegistrationIdentity: (publicName) => host.proofs.get(publicName)?.registrationIdentity ?? null,
      isReadOnlyAllowed: () => host.readOnly,
      isGovernanceAllowed: () => host.governance === 'allow',
      runInCas: async (attempt) => {
        const inner = await attempt({
          txId,
          childAgentInstanceId: child.instanceId,
          revision: host.revision,
          generation: host.generation,
          consumeGrant: async (payload) => {
            if (host.consumePause) await host.consumePause(payload);
            if (host.consumedGrants.has(payload.grantId) || host.revokedGrants.has(payload.grantId)) {
              return { ok: false, code: 'grant-consumed' };
            }
            host.consumedGrants.add(payload.grantId);
            return {
              ok: true,
              txId: payload.txId,
              grantId: payload.grantId,
              childAgentInstanceId: payload.childAgentInstanceId,
            };
          },
          bindGeneration: async (gen) => {
            host.boundGenerations.push(gen);
            return gen;
          },
          stageLease: async (payload) => {
            host.revision += 1;
            host.stagedLeases.set(payload.leaseId, payload);
            return {
              ok: true,
              txId: payload.txId,
              leaseId: payload.leaseId,
              grantId: payload.grantId,
              childAgentInstanceId: payload.childAgentInstanceId,
              generation: payload.generation,
              mutationRevision: host.revision,
            };
          },
        });
        return {
          ok: true,
          txId,
          grantId: grant.grantId,
          childAgentInstanceId: child.instanceId,
          mutationRevision: inner.mutationRevision,
          generation: inner.generation,
        };
      },
      syncMask: async (payload) => {
        if (host.syncMaskOverride) return host.syncMaskOverride(payload);
        return {
          ok: true,
          txId: payload.txId,
          childAgentInstanceId: payload.childAgentInstanceId,
          mutationRevision: payload.mutationRevision,
          grantId: payload.grantId,
          leaseId: payload.leaseId,
          nextInferenceBoundary: true,
        };
      },
      revokeGrant: async (payload) => {
        host.revokes.push(payload);
        if (host.revokeGrantOverride) return host.revokeGrantOverride(payload);
        host.revokedGrants.add(payload.grantId);
        return {
          ok: true,
          txId: payload.txId,
          grantId: payload.grantId,
          childAgentInstanceId: payload.childAgentInstanceId,
        };
      },
    };
    return hostTx;
  }

  /**
   * Run the FULL core -> wakeDelegated -> commitDelegated pipeline.
   */
  async function runDelegatedPipeline({
    grantMode,
    generation,
    publicNames = [READ_TOOL],
    maxUses = 1,
    ttlMs = 60_000,
    expectedRevision = host.revision,
    mutateBeforeCommit = null,
    overrideHostTx = null,
  }) {
    const ids = nextIds();
    const grant = makeGrant({
      grantId: ids.grantId,
      grantMode,
      generation,
      publicNames,
      maxUses,
      ttlMs,
      expectedRevision,
    });
    const hostTx = overrideHostTx ?? makeHostTx(ids.txId, grant);
    let wakeResult = null;

    const adapter = {
      capture: () => buildBaseline(grant, {
        includeObserved: grantMode === DELEGATION_GRANT_MODES.WARM,
      }),
      planWake: () => (grantMode === DELEGATION_GRANT_MODES.COLD_PENDING
        ? 'wake'
        : 'skip'),
      wake: async () => {
        wakeResult = await lazy.wakeDelegated(record, {
          agent: child,
          publicNames: grant.publicNames,
          grant,
          grantMode: grant.grantMode,
          trustedAttempt: {
            wakeTicketId: ids.wakeTicketId,
            expectedWakeGeneration: host.generation,
            deadlineAt: grant.expiresAt,
            isCurrentTicket: () => host.ticketCurrent,
            verifyRegistrationOwner: (publicName) => host.proofs.get(publicName) ?? null,
            recordVersion: grant.recordVersion,
          },
        });
        return wakeResult;
      },
      recheck: () => buildBaseline(grant, {
        wakeReadiness: wakeResult?.readinessProof ?? null,
        includeObserved: true,
      }),
      commit: async (checkedBaseline, recheckUnderCas) => {
        if (mutateBeforeCommit) mutateBeforeCommit(host);
        const readinessProof = wakeResult?.readinessProof ?? {
          ok: true,
          kind: 'delegated-readiness',
          grantMode: DELEGATION_GRANT_MODES.WARM,
          connectionKey: CONN_KEY,
          publicNames: [...grant.publicNames],
          proofByName: Object.fromEntries(
            grant.publicNames.map((n) => [n, { ...host.proofs.get(n) }]),
          ),
          verifiedGeneration: grant.generation,
          deadlineAt: grant.expiresAt,
        };
        const checkedForTx = {
          txId: ids.txId,
          grantId: grant.grantId,
          agent: child,
          childAgent: child,
          ownerPrincipalId: grant.ownerPrincipalId,
          workspaceId: grant.workspaceId,
          parentSessionId: grant.parentSessionId,
          parentTaskId: grant.parentTaskId,
          parentAgentInstanceId: grant.parentAgentInstanceId,
          childSessionId: grant.childSessionId,
          childAgentInstanceId: grant.childAgentInstanceId,
          connectionKey: grant.connectionKey,
          publicNames: [...grant.publicNames],
          registrationIdentity: REGISTRATION_IDENTITY_FOR(grant.publicNames[0]),
          issuedAt: grant.issuedAt,
          expiresAt: grant.expiresAt,
          maxUses: grant.maxUses,
          recordVersion: grant.recordVersion,
          expectedRevision: grant.expectedRevision,
          generation: grant.generation,
          verifiedGeneration: readinessProof.verifiedGeneration,
          delegatable: grant.delegatable,
          replayable: grant.replayable,
          issuer: grant.issuer,
          hostEpoch: host.hostEpoch,
          pluginEpoch: host.pluginEpoch,
          readinessProof,
          recheckUnderCas: () => recheckUnderCas(buildBaseline(grant, {
            wakeReadiness: wakeResult?.readinessProof ?? null,
            includeObserved: true,
          })),
        };
        return tx.commitDelegated(checkedForTx, hostTx);
      },
    };

    const result = await core.runGrant({ kind: 'delegated' }, adapter);
    return { result, wakeResult, grant, ids, hostTx };
  }

  return {
    host,
    record,
    lead,
    child,
    lazy,
    tx,
    core,
    diagnostics,
    denied,
    registerWithProvenance,
    runDelegatedPipeline,
    advanceClock: (ms) => { clock += ms; },
    now: () => clock,
  };
}

test('E2E 1: cold happy path (core -> wakeDelegated -> commitDelegated -> authorizeDelegatedDispatch)', async (t) => {
  const world = createE2EWorld(t, { generation: 5 });
  world.lazy.markDeferred(world.record);

  const { result, wakeResult, grant, ids } = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.COLD_PENDING,
    generation: null,
    publicNames: [READ_TOOL],
    maxUses: 1,
  });

  assert.equal(wakeResult.ok, true);
  assert.equal(wakeResult.cold, true);
  assert.equal(wakeResult.provisioned, true);
  assert.equal(wakeResult.grantMode, DELEGATION_GRANT_MODES.COLD_PENDING);
  assert.equal(world.host.provisionCalls.length, 1);
  assert.equal(world.host.provisionCalls[0].wakeTicketId, ids.wakeTicketId);
  assert.equal(world.host.provisionCalls[0].expectedWakeGeneration, 5);
  assert.deepEqual(world.host.boundGenerations, [5]);

  assert.equal(result.ok, true);
  assert.equal(result.state, DELEGATION_STATES.ACTIVATED);
  assert.equal(result.generation, 5);
  assert.equal(result.mutationRevision, 1);

  // Active status reflects the exact delegated lease.
  const activeStatus = world.tx.delegatedStatus(world.child);
  assert.equal(activeStatus.activeCount, 1);
  assert.equal(activeStatus.active[0].grantId, grant.grantId);

  // Exact isolation: sibling tool remains denied.
  assert.equal(world.denied(world.child).has(SIBLING_TOOL), true);
  assert.equal(world.denied(world.child).has(READ_TOOL), false);

  // Helper representing authoritative Host dispatch metadata.
  const dispatchMeta = (callId, tool = READ_TOOL) => ({
    callId,
    parentAgentInstanceId: PARENT_INSTANCE_ID,
    registrationIdentity: REGISTRATION_IDENTITY_FOR(tool),
  });

  // First dispatch succeeds and consumes the single use.
  const d1 = world.tx.authorizeDelegatedDispatch(world.child, READ_TOOL, dispatchMeta('call-1'));
  assert.equal(d1.ok, true);

  // Replay with same callId is rejected (single-use lease is already exhausted,
  // so remainingUses check fires before callId dedupe and still denies).
  const replay = world.tx.authorizeDelegatedDispatch(world.child, READ_TOOL, dispatchMeta('call-1'));
  assert.equal(replay.ok, false);
  assert.equal(replay.allowed, false);
  assert.ok(['call-replay', 'uses-exhausted'].includes(replay.code), `unexpected code: ${replay.code}`);

  // Second distinct callId is rejected because maxUses=1 is exhausted.
  const d2 = world.tx.authorizeDelegatedDispatch(world.child, READ_TOOL, dispatchMeta('call-2'));
  assert.equal(d2.ok, false);
  assert.equal(d2.code, 'uses-exhausted');

  // Status now reflects exhausted lease as inactive.
  const afterStatus = world.tx.delegatedStatus(world.child);
  assert.equal(afterStatus.activeCount, 0);
});

test('E2E 2: warm happy path enforces exact tool isolation', async (t) => {
  const world = createE2EWorld(t, { generation: 3, processMode: 'persistent' });
  world.registerWithProvenance(READ_TOOL, { generation: 3, cold: false });
  world.registerWithProvenance(SIBLING_TOOL, { generation: 3, cold: false });

  const { result } = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 3,
    publicNames: [READ_TOOL],
    maxUses: 2,
  });

  assert.equal(result.ok, true);
  assert.equal(result.state, DELEGATION_STATES.ACTIVATED);
  assert.equal(result.generation, 3);
  assert.equal(world.host.provisionCalls.length, 0);

  assert.equal(world.tx.authorizeDelegatedDispatch(world.child, READ_TOOL, {
    callId: 'w-1',
    parentAgentInstanceId: PARENT_INSTANCE_ID,
    registrationIdentity: REGISTRATION_IDENTITY_FOR(READ_TOOL),
  }).ok, true);
  // Replay on a lease with remaining quota MUST fail specifically with call-replay.
  const warmReplay = world.tx.authorizeDelegatedDispatch(world.child, READ_TOOL, {
    callId: 'w-1',
    parentAgentInstanceId: PARENT_INSTANCE_ID,
    registrationIdentity: REGISTRATION_IDENTITY_FOR(READ_TOOL),
  });
  assert.equal(warmReplay.ok, false);
  assert.equal(warmReplay.code, 'call-replay');
  assert.equal(world.tx.authorizeDelegatedDispatch(world.child, SIBLING_TOOL, {
    callId: 'w-2',
    parentAgentInstanceId: PARENT_INSTANCE_ID,
    registrationIdentity: REGISTRATION_IDENTITY_FOR(SIBLING_TOOL),
  }).ok, false);
});

test('E2E 3: cold pre-existing registration with same generation but wrong wakeTicketId is rejected', async (t) => {
  const world = createE2EWorld(t, { generation: 4 });
  world.lazy.markDeferred(world.record);
  world.registerWithProvenance(READ_TOOL, {
    generation: 4,
    wakeTicketId: 'other-ticket',
    expectedWakeGeneration: 4,
    cold: true,
  });

  const { result, wakeResult } = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.COLD_PENDING,
    generation: null,
    publicNames: [READ_TOOL],
  });

  assert.equal(wakeResult.ok, false);
  assert.equal(result.ok, false);
  assert.equal(world.host.provisionCalls.length, 0);
  assert.equal(world.host.stagedLeases.size, 0);
  assert.equal(world.tx.delegatedStatus(world.child).activeCount, 0);
});

test('E2E 4: cold wake leaves legacy checkActivationBlock deferred while strict delegated proof commits', async (t) => {
  const world = createE2EWorld(t, { generation: 7 });
  world.lazy.markDeferred(world.record);

  const { result, wakeResult } = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.COLD_PENDING,
    generation: null,
    publicNames: [READ_TOOL],
  });

  assert.equal(wakeResult.ok, true);
  assert.equal(result.ok, true);
  assert.equal(result.state, DELEGATION_STATES.ACTIVATED);

  // Manual guard still sees the deferred entry.
  const block = world.lazy.checkActivationBlock(world.record, [READ_TOOL]);
  assert.equal(block?.reason, 'connection-deferred');

  // Manual activate must still be blocked by legacy guard.
  assert.throws(
    () => world.tx.activate(world.child, {
      confirmed: true,
      expectedRevision: world.tx.status(world.child).revision,
      connectionKey: CONN_KEY,
      publicNames: [READ_TOOL],
      ttlMinutes: 10,
    }),
    /休眠|deferred|尚未|连接|不允许|blocked|无法/i,
  );
});

test('E2E 5: mask sync failure triggers 5-step rollback and keeps independent winner active without manual grant', async (t) => {
  const world = createE2EWorld(t, { generation: 2, processMode: 'persistent' });
  world.registerWithProvenance(READ_TOOL, { generation: 2, cold: false });
  world.registerWithProvenance(SIBLING_TOOL, { generation: 2, cold: false });

  // Commit independent winner B first (no manual activation anywhere).
  const winB = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 2,
    publicNames: [READ_TOOL],
    maxUses: 2,
  });
  assert.equal(winB.result.ok, true);
  assert.equal(world.denied(world.child).has(READ_TOOL), false);

  // Also verify missing binding identity fields in bare { ok: true } fail closed.
  world.host.syncMaskOverride = async () => ({ ok: true });
  const bareSync = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 2,
    publicNames: [READ_TOOL],
    maxUses: 1,
  });
  assert.equal(bareSync.result.ok, false);
  assert.equal(bareSync.result.code, 'sync-unverified');
  assert.equal(bareSync.result.rollbackConfirmed, true);
  world.host.syncMaskOverride = async (payload) => ({
    txId: payload.txId,
    childAgentInstanceId: payload.childAgentInstanceId,
    mutationRevision: payload.mutationRevision,
  });

  const failA = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 2,
    publicNames: [READ_TOOL],
    maxUses: 1,
  });

  assert.equal(failA.result.ok, false);
  assert.equal(failA.result.code, 'sync-unverified');
  assert.equal(failA.result.rollbackConfirmed, true);
  assert.equal(world.host.revokedGrants.has(failA.grant.grantId), true);
  assert.equal(world.host.revokedGrants.has(winB.grant.grantId), false);

  // Independent winner B stays active and unmasked after confirmed rollback.
  assert.equal(world.denied(world.child).has(READ_TOOL), false);
  const dB = world.tx.authorizeDelegatedDispatch(world.child, READ_TOOL, {
    callId: 'winner-b-call',
    parentAgentInstanceId: PARENT_INSTANCE_ID,
    registrationIdentity: REGISTRATION_IDENTITY_FOR(READ_TOOL),
  });
  assert.equal(dB.ok, true);
});

test('E2E 6: concurrent manual activate during delegated commit cannot share a revision', async (t) => {
  const world = createE2EWorld(t, { generation: 2, processMode: 'persistent' });
  world.registerWithProvenance(READ_TOOL, { generation: 2, cold: false });
  world.registerWithProvenance(SIBLING_TOOL, { generation: 2, cold: false });

  const enteredConsume = deferred();
  const releaseConsume = deferred();
  world.host.consumePause = async () => {
    enteredConsume.resolve();
    await releaseConsume.promise;
  };

  const delegatedPromise = world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 2,
    publicNames: [READ_TOOL],
    expectedRevision: 0,
  });

  await enteredConsume.promise;
  const manualOutcome = world.tx.activate(world.child, {
    confirmed: true,
    expectedRevision: 0,
    connectionKey: CONN_KEY,
    publicNames: [SIBLING_TOOL],
    ttlMinutes: 10,
  });
  releaseConsume.resolve();

  const delegatedOutcome = await delegatedPromise;
  assert.equal(delegatedOutcome.result.ok, false);
  assert.equal(manualOutcome.revision, 1);
  // Delegated transaction rolled back/conflicted instead of sharing revision 1.
  assert.equal(world.tx.delegatedStatus(world.child).activeCount, 0);
});

test('E2E 7: owner-only diagnostics require trusted verifier and isolate child channel with same principalId', async (t) => {
  const world = createE2EWorld(t, { generation: 2, processMode: 'persistent' });
  world.registerWithProvenance(READ_TOOL, { generation: 2, cold: false });

  world.host.syncMaskOverride = async () => ({ ok: false });
  const fail = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 2,
    publicNames: [READ_TOOL],
  });
  assert.equal(fail.result.ok, false);
  assert.equal(fail.result.code, 'sync-unverified');

  const ref = 'diag-ref-1';
  const recorded = world.diagnostics.record({
    opaqueRef: ref,
    ownerPrincipalId: OWNER_ID,
    code: 'sync-unverified',
  });
  assert.equal(recorded.ok, true);

  // Authorized owner channel gets exact mapped detail.
  const ownerRead = world.diagnostics.readOwnerDiagnostic({
    authenticated: true,
    channel: 'owner-ui',
    isChildChannel: false,
    principalId: OWNER_ID,
    token: 'trusted-owner-token',
  }, ref);
  assert.deepEqual(ownerRead, {
    ok: true,
    detail: {
      phase: 'rollback',
      code: 'sync-unverified',
      visibleToChild: false,
    },
  });

  // Child channel with identical principalId is denied.
  const childRead = world.diagnostics.readOwnerDiagnostic({
    authenticated: true,
    channel: 'owner-ui',
    isChildChannel: true,
    principalId: OWNER_ID,
    token: 'trusted-owner-token',
  }, ref);
  assert.deepEqual(childRead, { ok: false, code: 'unavailable' });

  // Unverified diagnostics store without trusted verifier fails closed.
  const unverified = createDelegationDiagnostics();
  unverified.record({ opaqueRef: ref, ownerPrincipalId: OWNER_ID, code: 'sync-unverified' });
  assert.deepEqual(unverified.readOwnerDiagnostic({
    authenticated: true,
    channel: 'owner-ui',
    isChildChannel: false,
    principalId: OWNER_ID,
  }, ref), { ok: false, code: 'unavailable' });
});

test('E2E 8: parentAgentInstanceId swap with same parentSessionId is rejected before commit', async (t) => {
  const world = createE2EWorld(t, { generation: 2, processMode: 'persistent' });
  world.registerWithProvenance(READ_TOOL, { generation: 2, cold: false });

  const { result } = await world.runDelegatedPipeline({
    grantMode: DELEGATION_GRANT_MODES.WARM,
    generation: 2,
    publicNames: [READ_TOOL],
    mutateBeforeCommit: (host) => {
      host.parentAgentInstanceId = 'parent-instance-REPLACED';
    },
  });

  assert.equal(result.ok, false);
  assert.equal(world.host.stagedLeases.size, 0);
  assert.equal(world.tx.delegatedStatus(world.child).activeCount, 0);
});
