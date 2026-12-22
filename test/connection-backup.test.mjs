import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REDACTED_LOCAL_VALUE,
  REDACTED_VALUE,
  exportRedactedConnections,
  mergeConnectionUpdate,
  sessionReselectionNotice,
  snapshotPublicSummary,
  unresolvedRedactions,
} from '../lib/connection-backup.js';
import { normalizeJsonImport } from '../lib/connectors/json-connector.js';
import { buildManualRecord } from '../lib/connectors/manual-connector.js';
import { connectionRecordSchema, connectionSnapshotSchema, normalizeConnectionRecord } from '../lib/schema.js';
import { SnapshotStore, defineConnectorDomain } from '../lib/stores.js';

function record(overrides = {}) {
  return {
    key: 'custom-demo',
    connectorId: '__custom__',
    kind: 'manual',
    name: 'Demo',
    transport: 'streamable-http',
    url: 'https://example.com/mcp',
    serverName: 'demo',
    headers: {},
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test('脱敏导出不包含凭据、OAuth Grant、stdio 参数或本地路径', () => {
  const records = [
    record({
      key: 'http',
      name: '/Users/qcc/private/demo',
      url: 'https://user:password@example.com/mcp?token=url-secret#fragment',
      headers: { 'X-Static-Secret': 'header-secret' },
      auth: { mode: 'bearer', bearerToken: 'bearer-secret' },
    }),
    record({
      key: 'stdio',
      transport: 'stdio',
      url: undefined,
      command: '/Users/qcc/bin/private-mcp',
      args: ['--token', 'argument-secret'],
      env: { VENDOR_TOKEN: 'env-secret' },
      cwd: '/Users/qcc/private/worktree',
      serverName: 'stdio-demo',
      headers: {},
    }),
    record({
      key: 'oauth',
      connectorId: 'oauth-demo',
      auth: { mode: 'oauth', grantKey: 'grant:secret-account:secret-key' },
      serverKey: 'company',
      serverName: 'oauth-company',
    }),
  ];

  const exported = exportRedactedConnections(records, { exportedAt: 0 });
  const text = JSON.stringify(exported);
  for (const secret of [
    'password', 'url-secret', 'header-secret', 'bearer-secret', 'argument-secret',
    'env-secret', '/Users/qcc', 'grant:secret-account:secret-key',
  ]) assert.doesNotMatch(text, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(exported.connections.length, 2);
  assert.equal(exported.oauthConnections.length, 1);
  assert.equal(exported.connections[0].url, REDACTED_VALUE);
  assert.equal(exported.connections[1].command, REDACTED_LOCAL_VALUE);
});

test('脱敏导出可回填凭据后再次导入，未回填时整体拒绝', () => {
  const exported = exportRedactedConnections([
    record({ auth: { mode: 'api-key', apiKeyHeader: 'X-Api-Key', apiKeyValue: 'original-secret' } }),
  ]);
  assert.throws(() => normalizeJsonImport(exported), /脱敏导出仍有 1 个待补值/);

  exported.connections[0].apiKeyValue = 'replacement-secret';
  const { records } = normalizeJsonImport(exported);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].auth, {
    mode: 'api-key',
    apiKeyHeader: 'X-Api-Key',
    apiKeyValue: 'replacement-secret',
  });
});

test('脱敏导出保留局域网 HTTP 的显式授权标记', () => {
  const exported = exportRedactedConnections([
    record({ url: 'http://192.168.31.138:8188/mcp', allowInsecurePrivateNetwork: true }),
  ]);
  assert.equal(exported.connections[0].allowInsecurePrivateNetwork, true);
  const { records } = normalizeJsonImport(exported);
  assert.equal(records[0].allowInsecurePrivateNetwork, true);
  assert.equal(records[0].url, 'http://192.168.31.138:8188/mcp');
});

test('脱敏导出保留不含凭据的工具注入模式', () => {
  const exported = exportRedactedConnections([record({ injectionMode: 'session' })]);
  assert.equal(exported.connections[0].injectionMode, 'session');
  const { records } = normalizeJsonImport(exported);
  assert.equal(records[0].injectionMode, 'session');
});

const restricted = {
  injectionMode: 'session-allowlist',
  sessionAllowlist: { sessionIds: ['Local-Only-A', 'local-only-a'] },
};

test('受保护的连接和快照保留精确 ID，摘要不含名单，损坏的配置拒绝解析', () => {
  const connection = record(restricted);
  const snapshot = {
    key: 'snapshot-1', createdAt: 1, updatedAt: 1, reason: 'set-injection-mode',
    targetKeys: [connection.key], absentKeys: [], records: [connection],
  };
  const saved = connectionSnapshotSchema.parse(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(saved.records[0], connection);
  const restored = normalizeConnectionRecord(saved.records[0]);
  assert.equal(restored.injectionMode, 'session-allowlist');
  assert.deepEqual(restored.sessionAllowlist, restricted.sessionAllowlist);
  assert.doesNotMatch(JSON.stringify(snapshotPublicSummary(saved)), /sessionIds|local-only/i);
  assert.ok(connectionRecordSchema.safeParse(record({ ...restricted, sessionAllowlist: { sessionIds: [] } })).success);
  for (const sessionAllowlist of [undefined, null, {}, { sessionIds: 1 }, { sessionIds: ['A', 12] },
    { sessionIds: [''] }, { sessionIds: [' A'] }, { sessionIds: ['A\nB'] },
    { sessionIds: ['A'], inheritToSubagents: true }]) {
    const invalid = { ...connection, sessionAllowlist };
    assert.equal(connectionRecordSchema.safeParse(invalid).success, false);
    assert.equal(connectionSnapshotSchema.safeParse({ ...snapshot, records: [invalid] }).success, false);
  }
  for (const injectionMode of [undefined, 'session', 'always', 'unknown']) {
    assert.throws(() => normalizeConnectionRecord({ ...connection, injectionMode }));
  }
});

test('脱敏导出 HTTP、stdio 和 OAuth 引用保留受限模式，导入空名单并提示重新选择', () => {
  const exported = exportRedactedConnections([
    record(restricted),
    record({ ...restricted, key: 'local', transport: 'stdio', serverName: 'local', command: 'node' }),
    record({ ...restricted, key: 'market', serverName: 'market', auth: { mode: 'oauth', grantKey: 'grant-secret' } }),
  ]);
  assert.doesNotMatch(JSON.stringify(exported), /sessionIds|sessionAllowlist|local-only|grant-secret/i);
  assert.match(exported.instructions, /重新选择会话/);
  for (const entry of [...exported.connections, ...exported.oauthConnections]) {
    assert.equal(entry.injectionMode, 'session-allowlist');
  }
  const { records, skipped } = normalizeJsonImport(exported);
  assert.equal(records.length, 2);
  assert.match(skipped[0], /重新授权/);
  for (const entry of records) {
    assert.equal(entry.injectionMode, 'session-allowlist');
    assert.deepEqual(entry.sessionAllowlist, { sessionIds: [] });
  }
  assert.match(sessionReselectionNotice(records), /空名单/);
  assert.equal(sessionReselectionNotice([record()]), '');
});

test('外部 JSON 与手动参数不能授予本机会话权限，覆盖和重新授权不能解除限制', () => {
  const existing = record(restricted);
  for (const endpoint of [{ url: existing.url }, { transport: 'stdio', command: 'node' }]) {
    const input = { ...endpoint, name: 'Demo', ...restricted };
    for (const rebuilt of [
      buildManualRecord(input),
      normalizeJsonImport({ mcpServers: { demo: input } }).records[0],
      normalizeJsonImport({ connections: [input] }).records[0],
    ]) {
      assert.equal(rebuilt.injectionMode, 'session-allowlist');
      assert.deepEqual(rebuilt.sessionAllowlist, { sessionIds: [] });
      assert.deepEqual(mergeConnectionUpdate(existing, rebuilt).sessionAllowlist, { sessionIds: [] });
    }
  }
  for (const update of [{ auth: { mode: 'oauth', grantKey: 'replacement' } },
    { injectionMode: 'always' }, { injectionMode: 'session' }, buildManualRecord({ name: 'Demo', url: existing.url })]) {
    const merged = mergeConnectionUpdate(existing, update);
    assert.equal(merged.injectionMode, 'session-allowlist');
    assert.deepEqual(merged.sessionAllowlist, restricted.sessionAllowlist);
  }
  const revoked = { ...existing, sessionAllowlist: { sessionIds: [] } };
  assert.deepEqual(mergeConnectionUpdate(revoked, existing).sessionAllowlist, revoked.sessionAllowlist);
  assert.equal(mergeConnectionUpdate(record({ injectionMode: 'session' }), existing).injectionMode, 'session');
});

test('未知模式与缺失模式的孤立名单不能在导入、跳过的 OAuth 引用或导出中退化为始终注入', () => {
  for (const policy of [
    ...[null, '', false, 0, {}, 'future'].map(injectionMode => ({ injectionMode })),
    { sessionAllowlist: restricted.sessionAllowlist },
    { injectionMode: 'always', sessionAllowlist: restricted.sessionAllowlist },
  ]) {
    assert.throws(() => exportRedactedConnections([record(policy)]));
    assert.throws(() => buildManualRecord(record(policy)));
    assert.throws(() => normalizeJsonImport({ mcpServers: { valid: record(), bad: policy } }));
    assert.throws(() => normalizeJsonImport({ connections: [record(), policy] }));
    assert.throws(() => normalizeJsonImport({ connections: [record()], oauthConnections: [policy] }));
  }
});

test('快照公开摘要只暴露恢复范围与 OAuth 可恢复性', () => {
  const snapshot = {
    key: 'snapshot-1',
    createdAt: 1,
    reason: 'disconnect',
    targetKeys: ['oauth'],
    absentKeys: [],
    records: [record({ key: 'oauth', auth: { mode: 'oauth', grantKey: 'grant-secret' } })],
  };
  const unavailable = snapshotPublicSummary(snapshot, new Map());
  assert.equal(unavailable.restorable, false);
  assert.equal(unavailable.requiresReauthorization, true);
  assert.doesNotMatch(JSON.stringify(unavailable), /grant-secret/);

  const available = snapshotPublicSummary(snapshot, new Map([['grant-secret', { needsReauth: false }]]));
  assert.equal(available.restorable, true);
  assert.deepEqual(unresolvedRedactions({ a: REDACTED_VALUE, b: [REDACTED_LOCAL_VALUE] }), ['$.a', '$.b[0]']);
});

test('快照表保持 storage domain v1 兼容并只保留最新 20 个', async () => {
  const spec = defineConnectorDomain();
  assert.equal(spec.version, 1);
  assert.ok(spec.tables.snapshots);
  assert.ok(spec.tables.governance, '治理表与现有 storage domain 保持 v1 兼容');
  assert.ok(spec.tables.connection_scopes, '连接作用域表与现有 storage domain 保持 v1 兼容');
  assert.ok(spec.tables.tool_catalog, '最后成功工具目录与现有 storage domain 保持 v1 兼容');

  const records = new Map();
  const table = {
    async get(key) { return records.get(key); },
    async put(key, value) { records.set(key, value); },
    async delete(key) { return records.delete(key); },
    entries() { return records.entries(); },
  };
  const store = new SnapshotStore({ tables: new Map([['snapshots', table]]) });
  for (let index = 0; index < 21; index += 1) {
    await store.put({ key: `snapshot-${index}`, createdAt: index, updatedAt: index, reason: 'test', targetKeys: [], records: [], absentKeys: [] });
  }
  await store.trim(20);
  assert.equal(records.size, 20);
  assert.equal(records.has('snapshot-0'), false);
  assert.equal(records.has('snapshot-20'), true);
});
