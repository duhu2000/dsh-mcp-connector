// Run only as an IPC child against the test's isolated storage directory.
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import { protectSessionStorage } from '../../lib/session-storage.js';

const [root, backend] = process.argv.slice(2);
async function open() {
  if (backend === 'dsh') {
    const { defineConnectorDomain } = await import('../../lib/stores.js');
    const require = createRequire(process.env.DSH_HOST_INTEGRATION_ANCHOR);
    const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
    const { JsonStorageBackend } = await load('dsh-storage-json');
    const { DomainFacility } = await load('dsh-storage-domain');
    const json = new JsonStorageBackend(root);
    const facility = new DomainFacility({ emit() {}, logger: console, storage: { backend: { get: () => json } } },
      { backend: 'json', routes: {} });
    return facility.open(defineConnectorDomain());
  }
  const path = join(root, 'mcp_connector.json');
  const governance = new Map();
  return { unit: { path }, tables: new Map([
    ['connections', new Map()],
    ['governance', {
      entries: () => governance.entries(),
      async put(key, value) {
        governance.set(key, value);
        await fs.writeFile(path, JSON.stringify({ unit: { name: 'mcp_connector', version: 1 },
          tables: { governance: Object.fromEntries(governance) } }));
      },
    }],
  ]) };
}

const domain = await open();
const table = domain.tables.get('governance');
const put = table.put.bind(table);
table.put = async (...args) => {
  const resume = once(process, 'message');
  process.send('holding');
  await resume;
  return put(...args);
};
const guarded = protectSessionStorage(domain, message => message);
const start = once(process, 'message');
process.send('ready');
const [revision] = await start;
try {
  await guarded.tables.get('governance').put('active', {
    key: 'active', version: 1, updatedAt: 1, revision, history: [],
    rules: [{ id: 'connection:reports', scope: 'connection', connectorId: 'reports', effect: 'deny' }],
  });
  process.send('saved');
} catch (error) {
  process.send(error.message);
} finally {
  await domain.close?.();
  process.disconnect();
}
