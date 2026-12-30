import test from 'node:test';
import assert from 'node:assert/strict';

import { runModelLazyWakeAction } from '../lib/model-lazy-wake.js';

function makeFixture(overrides = {}) {
  const record = {
    key: 'json-repomix',
    name: 'repomix',
    serverName: 'repomix',
    enabled: true,
    injectionMode: 'session',
    processMode: 'on-demand',
    ...overrides.record,
  };
  let status = { dormant: true, state: 'deferred' };
  let wakeCalls = 0;
  let activateCalls = 0;
  let revision = 0;
  const cached = overrides.cached ?? ['mcp__repomix__file_system_read_directory'];
  const allowed = overrides.allowed ?? new Set(cached);
  const visible = overrides.visible ?? true;
  const ready = overrides.ready ?? true;
  const extraRecords = overrides.extraRecords ?? [];

  const deps = {
    agent: { id: 'sub-1' },
    getScope: () => ({
      workspaceId: 'ws-a',
      records: visible ? [record] : [],
      visibleKeys: visible ? new Set([record.key]) : new Set(),
    }),
    sessionInjection: {
      status: () => ({ revision }),
      activate: (_agent, input) => {
        activateCalls += 1;
        revision += 1;
        return { activated: [...input.publicNames], partial: false, revision };
      },
    },
    ensureWoken: async (rec, opts) => {
      wakeCalls += 1;
      if (overrides.wakeResult) return overrides.wakeResult;
      assert.equal(rec.key, record.key);
      assert.ok(opts.publicNames.length > 0);
      status = { dormant: false, state: 'mounted' };
      return { ok: true };
    },
    getAllRecords: () => [record, ...extraRecords],
    isRecordVisible: () => visible,
    isToolAllowed: (name) => allowed.has(name),
    sessionRecordReady: () => ready,
    cachedToolsForRecord: () => ({ tools: cached.map((publicName) => ({ publicName })) }),
    getLifecycleStatus: () => status,
    checkLazyActivationBlock: () => (status.dormant ? { reason: 'connection-deferred' } : null),
    now: () => 1_000,
  };

  return {
    record,
    deps,
    wakeCalls: () => wakeCalls,
    activateCalls: () => activateCalls,
    setStatus: (next) => { status = next; },
  };
}

test('preview-activate handles deferred session connection with willWake=true', async () => {
  const fx = makeFixture();
  const res = await runModelLazyWakeAction({
    ...fx.deps,
    action: 'preview-activate',
    input: {
      connectionKey: 'json-repomix',
      publicNames: ['mcp__repomix__file_system_read_directory'],
      ttlMinutes: 15,
    },
  });
  assert.equal(res.handled, true);
  assert.equal(res.detail.willWake, true);
  assert.equal(res.detail.requiresConfirmation, true);
  assert.equal(res.detail.baseRevision, 0);
  assert.equal(res.detail.ttlMinutes, 15);
  assert.equal(res.detail.expiresAt, 1_000 + 15 * 60_000);
  assert.equal(fx.wakeCalls(), 0);
});

test('activate refuses to wake without confirmed=true', async () => {
  const fx = makeFixture();
  await assert.rejects(
    () => runModelLazyWakeAction({
      ...fx.deps,
      action: 'activate',
      input: {
        connectionKey: 'json-repomix',
        publicNames: ['mcp__repomix__file_system_read_directory'],
        expectedRevision: 0,
        confirmed: false,
      },
    }),
    /激活必须来自用户明确确认/,
  );
  assert.equal(fx.wakeCalls(), 0);
  assert.equal(fx.activateCalls(), 0);
});

test('activate wakes dormant connection once and activates exact tools on confirmed=true', async () => {
  const fx = makeFixture();
  const res = await runModelLazyWakeAction({
    ...fx.deps,
    action: 'activate',
    input: {
      connectionKey: 'json-repomix',
      publicNames: ['mcp__repomix__file_system_read_directory'],
      expectedRevision: 0,
      confirmed: true,
    },
  });
  assert.equal(res.handled, true);
  assert.equal(res.errorMessage, undefined);
  assert.equal(fx.wakeCalls(), 1);
  assert.equal(fx.activateCalls(), 1);
  assert.deepEqual(res.detail.activated, ['mcp__repomix__file_system_read_directory']);
});

test('activate refuses wrong expectedRevision before waking', async () => {
  const fx = makeFixture();
  await assert.rejects(
    () => runModelLazyWakeAction({
      ...fx.deps,
      action: 'activate',
      input: {
        connectionKey: 'json-repomix',
        publicNames: ['mcp__repomix__file_system_read_directory'],
        expectedRevision: 9,
        confirmed: true,
      },
    }),
    /revision=0/,
  );
  assert.equal(fx.wakeCalls(), 0);
});

test('refuses invisible workspace, non-session mode, stdio-unconfirmed, governance deny, and server name conflict', async () => {
  for (const [label, opts] of [
    ['invisible', { visible: false }],
    ['not-ready', { ready: false }],
    ['always-mode', { record: { injectionMode: 'always' } }],
    ['governance-deny', { allowed: new Set() }],
    ['name-conflict', { extraRecords: [{ key: 'other', serverName: 'repomix', enabled: true, injectionMode: 'session' }] }],
  ]) {
    const fx = makeFixture(opts);
    await assert.rejects(
      () => runModelLazyWakeAction({
        ...fx.deps,
        action: 'activate',
        input: {
          connectionKey: 'json-repomix',
          publicNames: ['mcp__repomix__file_system_read_directory'],
          expectedRevision: 0,
          confirmed: true,
        },
      }),
      `${label} must reject`,
    );
    assert.equal(fx.wakeCalls(), 0, `${label} must not wake`);
  }
});

test('returns errorMessage when wake fails and does not call activate', async () => {
  const fx = makeFixture({ wakeResult: { ok: false, reason: 'spawn-boom' } });
  const res = await runModelLazyWakeAction({
    ...fx.deps,
    action: 'activate',
    input: {
      connectionKey: 'json-repomix',
      publicNames: ['mcp__repomix__file_system_read_directory'],
      expectedRevision: 0,
      confirmed: true,
    },
  });
  assert.equal(res.handled, true);
  assert.match(res.errorMessage, /spawn-boom/);
  assert.equal(fx.wakeCalls(), 1);
  assert.equal(fx.activateCalls(), 0);
});

test('leaves already-mounted connections to legacy path (handled=false)', async () => {
  const fx = makeFixture();
  fx.setStatus({ dormant: false, state: 'mounted' });
  const res = await runModelLazyWakeAction({
    ...fx.deps,
    action: 'activate',
    input: {
      connectionKey: 'json-repomix',
      publicNames: ['mcp__repomix__file_system_read_directory'],
      expectedRevision: 0,
      confirmed: true,
    },
  });
  assert.equal(res.handled, false);
  assert.equal(fx.wakeCalls(), 0);
});

test('rejects whitespace-padded or non-string tool names before preview or wake', async () => {
  const fx = makeFixture();
  for (const badNames of [
    ['mcp__repomix__file_system_read_directory', ' mcp__repomix__extra '],
    ['mcp__repomix__file_system_read_directory', 123],
    ['   '],
  ]) {
    await assert.rejects(() => runModelLazyWakeAction({
      ...fx.deps,
      action: 'preview-activate',
      input: { connectionKey: 'json-repomix', publicNames: badNames },
    }));
    await assert.rejects(() => runModelLazyWakeAction({
      ...fx.deps,
      action: 'activate',
      input: { connectionKey: 'json-repomix', publicNames: badNames, expectedRevision: 0, confirmed: true },
    }));
  }
  assert.equal(fx.wakeCalls(), 0);
  assert.equal(fx.activateCalls(), 0);
});

test('refuses preview and wake when Host session capability is unavailable', async () => {
  const fx = makeFixture();
  fx.deps.sessionInjection.status = () => ({
    revision: 0,
    capabilities: { unavailableReason: '缺少 Agent 会话服务' },
  });
  await assert.rejects(
    () => runModelLazyWakeAction({
      ...fx.deps,
      action: 'preview-activate',
      input: {
        connectionKey: 'json-repomix',
        publicNames: ['mcp__repomix__file_system_read_directory'],
      },
    }),
    /缺少 Agent 会话服务/,
  );
  await assert.rejects(
    () => runModelLazyWakeAction({
      ...fx.deps,
      action: 'activate',
      input: {
        connectionKey: 'json-repomix',
        publicNames: ['mcp__repomix__file_system_read_directory'],
        expectedRevision: 0,
        confirmed: true,
      },
    }),
    /缺少 Agent 会话服务/,
  );
  assert.equal(fx.wakeCalls(), 0);
  assert.equal(fx.activateCalls(), 0);
});


test('turn-idle mode previews idleMinutes and rejects explicit ttlMinutes before waking', async () => {
  const fx = makeFixture();
  const preview = await runModelLazyWakeAction({
    ...fx.deps,
    action: 'preview-activate',
    idleMinutes: 45,
    input: {
      connectionKey: 'json-repomix',
      publicNames: ['mcp__repomix__file_system_read_directory'],
    },
  });
  assert.equal(preview.handled, true);
  assert.equal(preview.detail.expiryMode, 'turn-idle');
  assert.equal(preview.detail.idleMinutes, 45);
  assert.equal(preview.detail.expiresAt, null);
  assert.equal('ttlMinutes' in preview.detail, false);
  assert.equal(preview.detail.willWake, true);

  await assert.rejects(
    () => runModelLazyWakeAction({
      ...fx.deps,
      action: 'activate',
      idleMinutes: 45,
      input: {
        connectionKey: 'json-repomix',
        publicNames: ['mcp__repomix__file_system_read_directory'],
        ttlMinutes: 30,
        expectedRevision: 0,
        confirmed: true,
      },
    }),
    /轮末空闲模式/,
  );
  assert.equal(fx.wakeCalls(), 0);
  assert.equal(fx.activateCalls(), 0);
});
