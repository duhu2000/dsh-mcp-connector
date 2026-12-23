/**
 * 真实 DSH Host 0.3.0-rc.4 集成回归（需 DSH_HOST_INTEGRATION_ANCHOR）：
 * 使用已安装 Host 的 storage-json + storage-domain 重开包含 stdio 确认台账的域。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CatalogStore, defineConnectorDomain } from '../lib/stores.js';

const anchor = process.env.DSH_HOST_INTEGRATION_ANCHOR;
let host;
if (anchor) {
  const require = createRequire(anchor);
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  host = {
    DomainFacility: (await load('@deepseek-ai/dsh-storage-domain')).DomainFacility,
    JsonStorageBackend: (await load('@deepseek-ai/dsh-storage-json')).JsonStorageBackend,
  };
}

test('installed Host 0.3: storage-json + storage-domain 重开保留 stdio 确认台账', { skip: !host, timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-ledger-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = async () => {
    const backend = new host.JsonStorageBackend(root);
    const facility = new host.DomainFacility(
      { storage: { backend: { get: () => backend } }, logger: { error() {}, warn() {}, info() {} } },
      { backend: 'json', routes: {} },
    );
    const domain = await facility.open(defineConnectorDomain());
    return { backend, domain };
  };

  const first = await open();
  let stored;
  try {
    const store = new CatalogStore(first.domain);
    stored = await store.putStdioConfirmation({
      'card-host': {
        servers: ['s1'],
        fingerprints: { s1: 'fp-host-123' },
        overrides: { s1: { argsAppend: ['--x'], env: { HOST_TOKEN: 'synthetic-value' } } },
      },
    });
  } finally {
    await first.domain.close();
    await first.backend.close();
  }

  const reopened = await open();
  try {
    const record = await new CatalogStore(reopened.domain).getStdioConfirmation();
    assert.deepEqual(record, stored, '真实 Host storage-json 重开后确认台账必须完整保留');
  } finally {
    await reopened.domain.close();
    await reopened.backend.close();
  }
});
