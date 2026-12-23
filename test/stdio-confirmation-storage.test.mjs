/**
 * 第四轮复审新增回归：stdio 确认台账写入 catalog 表后，必须通过 storage-domain
 * 的持久化 schema 校验并在真实 DomainFacility 重开时成功加载。
 *
 * 背景：此前 putStdioConfirmation 写入 { key, updatedAt, entries }，而
 * catalogRecordSchema 只接受带 connectors 的记录；写入当场不校验，下一次启动
 * storage-domain.open() 会抛 invalid-record，导致整个插件加载失败。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { CatalogStore, defineConnectorDomain } from '../lib/stores.js';
import { catalogRecordSchema } from '../lib/schema.js';

function makeTable() {
  const map = new Map();
  return {
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    async delete(key) { return map.delete(key); },
    entries() { return [...map.entries()][Symbol.iterator](); },
  };
}

test('stdio 确认台账记录通过 catalogRecordSchema 校验，且不破坏目录缓存记录约束', async () => {
  const store = new CatalogStore({ tables: new Map([['catalog', makeTable()]]) });
  const rec = await store.putStdioConfirmation({
    'card-x': {
      servers: ['s1'],
      fingerprints: { s1: 'abc123' },
      overrides: { s1: { argsAppend: ['--foo'] } },
    },
  });
  assert.equal(catalogRecordSchema.safeParse(rec).success, true, '台账记录必须满足 storage-domain schema');
  assert.equal(catalogRecordSchema.safeParse({
    key: 'remote', updatedAt: Date.now(), catalogUrl: 'https://catalog.example.com/c.json', connectors: [],
  }).success, true);
  assert.equal(catalogRecordSchema.safeParse({
    key: 'remote', updatedAt: Date.now(),
  }).success, false, '目录缓存缺少 connectors 仍必须被拒绝');
  assert.equal(catalogRecordSchema.safeParse({
    key: 'stdio_confirmation', updatedAt: Date.now(), entries: { bad: { servers: 'not-array' } },
  }).success, false, '台账 entries 结构非法必须被拒绝');
});

test('真实 storage-domain 重开：含 stdio_confirmation 记录的 catalog 表可正常打开', async () => {
  const store = new CatalogStore({ tables: new Map([['catalog', makeTable()]]) });
  const rec = await store.putStdioConfirmation({
    'card-x': { servers: ['s1'], fingerprints: { s1: 'abc123' }, overrides: { s1: { argsAppend: ['--foo'] } } },
  });
  const tables = Object.fromEntries([
    'connections', 'grants', 'catalog', 'snapshots', 'governance',
    'connection_scopes', 'tool_catalog', 'connection_statistics',
  ].map((name) => [name, {}]));
  tables.catalog = { stdio_confirmation: rec };
  const unit = {
    async loadAll() { return { tables, global: null }; },
    async close() {},
  };
  const ctx = {
    logger: { error() {}, warn() {} },
    storage: { backend: { get() { return { kv: { async open() { return unit; } } }; } } },
  };
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} });
  const domain = await facility.open(defineConnectorDomain());
  try {
    const reopened = await domain.tables.get('catalog').get('stdio_confirmation');
    assert.deepEqual(reopened, rec, '重开后台账记录应完整保留');
  } finally {
    await domain.close?.();
  }
});
