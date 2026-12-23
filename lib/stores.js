/**
 * 存储域封装：connections / grants / catalog / snapshots /
 * governance / connection_scopes / tool_catalog 独立分表。
 * OAuth grant 同步写入本机受限权限 journal，防止多 Host 的整文件
 * last-write-wins 覆盖新轮换 Token；凭证不进入 loader 配置树或日志。
 */
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { connectionStatisticSchema } from './connection-statistics.js';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { connectionRecordSchema, connectionScopeDocumentSchema, connectionSnapshotSchema, governancePolicySchema, grantRecordSchema, catalogRecordSchema, toolCatalogRecordSchema } from './schema.js';
import { DEFAULT_ACCOUNT } from './constants.js';
import { shortHash } from './util.js';
import { GrantJournal } from './grant-journal.js';

export function defineConnectorDomain() {
  return defineDomain({
    name: 'mcp_connector',
    version: 1,
    tables: {
      // DomainFacility validates every row at open. Keep raw values here and
      // validate per key on load and write. Never downgrade a malformed list.
      connections: domainTable(z.unknown()),
      // A second Host can open this domain between two writes of one change.
      // Persist only the affected identities, never credentials or session IDs.
      session_changes: domainTable(z.array(z.object({
        key: z.string().min(1), serverName: z.string().min(1),
      })).min(1)),
      grants: domainTable(grantRecordSchema),
      catalog: domainTable(catalogRecordSchema),
      // JSON backend 对同版本缺失表按空表打开；保持 version=1 可兼容既有用户数据。
      snapshots: domainTable(z.unknown()),
      governance: domainTable(governancePolicySchema),
      connection_scopes: domainTable(connectionScopeDocumentSchema),
      tool_catalog: domainTable(toolCatalogRecordSchema),
      connection_statistics: domainTable(connectionStatisticSchema),
    },
  });
}

/** 最近成功工具目录；仅保存安全裁剪后的能力元数据，不含调用数据或凭据。 */
export class ToolCatalogStore {
  constructor(domain) {
    this.table = domain.tables.get('tool_catalog');
    if (!this.table) throw new Error('mcp-connector: domain table "tool_catalog" not found');
  }

  async get(key) {
    return this.table.get(key);
  }

  async put(record) {
    const next = { ...record, updatedAt: Date.now() };
    await this.table.put(record.key, next);
    return next;
  }

  async delete(key) {
    return this.table.delete(key);
  }

  async entries() {
    return [...this.table.entries()];
  }
}

/** 连接实例表 */
export class ConnectionStore {
  constructor(domain) {
    this.table = domain.tables.get('connections');
    if (!this.table) throw new Error('mcp-connector: domain table "connections" not found');
  }

  async get(key) {
    return this.table.get(key);
  }

  async put(record) {
    const next = connectionRecordSchema.parse({ ...record, updatedAt: Date.now() });
    await this.table.put(record.key, next);
    return next;
  }

  async delete(key) {
    return this.table.delete(key);
  }

  async entries() {
    const out = [];
    for (const [key, value] of this.table.entries()) out.push([key, value]);
    return out;
  }
}

/** OAuth 授权表（通用多 issuer / 多账号） */
export class GrantStore {
  constructor(domain, { journalDir, journal, logger } = {}) {
    this.table = domain.tables.get('grants');
    if (!this.table) throw new Error('mcp-connector: domain table "grants" not found');
    this.journal = journal ?? new GrantJournal({ rootDir: journalDir, logger });
    this.pending = new Map();
  }

  keyFor(account, issuer, clientId, scope) {
    return `grant:${account}:${shortHash(`${issuer}|${clientId}|${scope}`)}`;
  }

  async get(key, options) {
    const legacy = await this.table.get(key);
    const journal = await this.journal.get(key, options);
    if (!legacy) return journal;
    if (!journal) return legacy;
    return journal.updatedAt >= legacy.updatedAt ? journal : legacy;
  }

  async put(grant) {
    const next = { ...grant, updatedAt: Date.now() };
    // Journal 先落盘：即使 DSH JSON domain 被另一进程的旧内存整文件覆盖，
    // 下次刷新仍能从独立记录取回最新的轮换 Token。
    await this.journal.put(next);
    await this.table.put(grant.key, next);
    return next;
  }

  // Under the refresh lock, mirror an already published journal row without
  // advancing its timestamp or rewriting the independent credential journal.
  async syncTable(grant) {
    const cached = await this.table.get(grant.key);
    if (!isDeepStrictEqual(cached, grant)) await this.table.put(grant.key, grant);
  }

  async delete(key) {
    const results = await Promise.allSettled([
      this.journal.delete(key),
      this.table.delete(key),
    ]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (await this.get(key, { strict: true })) throw new Error('OAuth grant still present after deletion');
    return results.some(result => result.value);
  }

  async entries() {
    const merged = new Map();
    for (const [key, value] of this.table.entries()) merged.set(key, value);
    for (const [key, value] of await this.journal.entries()) {
      const current = merged.get(key);
      if (!current || value.updatedAt >= current.updatedAt) merged.set(key, value);
    }
    return [...merged.entries()];
  }

  async withRefreshLock(key, task, options) {
    // A memory-only profile has no file lock. Serialize its grant mutations
    // too, without blocking independent credentials or subsequent retries.
    const previous = this.pending.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => this.journal.withLock(key, task, options));
    this.pending.set(key, pending);
    try { return await pending; }
    finally { if (this.pending.get(key) === pending) this.pending.delete(key); }
  }
}

/** 目录缓存 / 本地覆盖表 */
export class CatalogStore {
  constructor(domain) {
    this.table = domain.tables.get('catalog');
    if (!this.table) throw new Error('mcp-connector: domain table "catalog" not found');
  }

  async getRemote() {
    return this.table.get('remote');
  }

  async putRemote({ catalogUrl, etag, connectors }) {
    const record = { key: 'remote', updatedAt: Date.now(), catalogUrl, etag: etag ?? undefined, connectors };
    await this.table.put('remote', record);
    return record;
  }

  async getOverrides() {
    return this.table.get('overrides');
  }

  async getDynamic() {
    return this.table.get('dynamic');
  }

  async putDynamic(connectors) {
    const record = { key: 'dynamic', updatedAt: Date.now(), connectors };
    await this.table.put('dynamic', record);
    return record;
  }

  async putOverrides(connectors) {
    const record = { key: 'overrides', updatedAt: Date.now(), connectors };
    await this.table.put('overrides', record);
    return record;
  }

  /**
   * stdio 启动确认台账（**本机数据**，只存在本地目录表，不来自远端、不进导出）。
   *
   * 复审 P1-3：URL 卡片确认后、首次连接前重启会丢确认（此前只写内存台账）。
   * 持久化后，重启时按同一口径复算指纹即可继续连接；配置变化则自然判 stale。
   */
  async getStdioConfirmation() {
    return this.table.get('stdio_confirmation');
  }

  async putStdioConfirmation(entries) {
    const record = { key: 'stdio_confirmation', updatedAt: Date.now(), entries };
    await this.table.put('stdio_confirmation', record);
    return record;
  }
}

/** 连接配置快照表（包含本机凭据，绝不通过公开 API 原样返回）。 */
export class SnapshotStore {
  constructor(domain, logger) {
    this.logger = logger;
    this.table = domain.tables.get('snapshots');
    if (!this.table) throw new Error('mcp-connector: domain table "snapshots" not found');
  }

  read(key, value) {
    if (value === undefined) return undefined;
    const parsed = connectionSnapshotSchema.safeParse(value);
    if (parsed.success && parsed.data.key === key) {
      const { targetKeys, records, absentKeys } = parsed.data;
      const targets = new Set(targetKeys);
      const rows = [...records.map(record => record.key), ...absentKeys];
      if (targets.size === targetKeys.length && rows.length === targets.size
          && rows.every(item => targets.delete(item))) return parsed.data;
    }
    this.logger?.warn?.('Invalid connection snapshot. Kept on disk and excluded from restore.');
    return undefined;
  }

  async get(key) {
    return this.read(key, await this.table.get(key));
  }

  async put(snapshot) {
    const next = connectionSnapshotSchema.parse({ ...snapshot, updatedAt: Date.now() });
    await this.table.put(snapshot.key, next);
    return next;
  }

  async delete(key) {
    return this.table.delete(key);
  }

  async entries() {
    const valid = [];
    for (const [key, value] of this.table.entries()) {
      const snapshot = this.read(key, value);
      if (snapshot) valid.push([key, snapshot]);
    }
    return valid;
  }

  async trim(limit = 20) {
    const entries = await this.entries();
    entries.sort((a, b) => b[1].createdAt - a[1].createdAt || b[0].localeCompare(a[0]));
    for (const [key] of entries.slice(Math.max(0, limit))) await this.delete(key);
  }
}

/** 连接 / Server / Tool 三层治理策略；策略本身不含凭据。 */
export class GovernanceStore {
  constructor(domain) {
    this.table = domain.tables.get('governance');
    if (!this.table) throw new Error('mcp-connector: domain table "governance" not found');
  }

  async get() {
    return this.table.get('active');
  }

  async put(document) {
    const next = { ...document, key: 'active', updatedAt: document.updatedAt || Date.now() };
    await this.table.put('active', next);
    return next;
  }
}

/** 连接作用域绑定；只含 connection key / Workspace id，不含凭据。 */
export class ConnectionScopeStore {
  constructor(domain) {
    this.table = domain.tables.get('connection_scopes');
    if (!this.table) throw new Error('mcp-connector: domain table "connection_scopes" not found');
  }

  async get() {
    return this.table.get('active');
  }

  async put(document) {
    const next = { ...document, key: 'active', updatedAt: document.updatedAt || Date.now() };
    await this.table.put('active', next);
    return next;
  }
}

export { DEFAULT_ACCOUNT };
