import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// Use the selected Host's preflight and bundle loader with a disposable profile.
// No plugin code, credentials or user profile are needed to reproduce #352.
const anchor = process.env.DSH_HOST_INTEGRATION_ANCHOR;
const hostVersion = process.env.DSH_SESSION_HOST_VERSION;
test('DSH MCP client and connector agree on serverName boundaries for both transports', {
  skip: !anchor || !hostVersion,
}, async () => {
  const { serverRefSchema } = await import('../lib/schema.js');
  const require = createRequire(anchor);
  assert.equal(require('@deepseek-ai/dsh-mcp-client/package.json').version, hostVersion);
  const { Config } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-mcp-client')).href);
  for (const options of [{ transport: 'stdio', command: 'fixture' },
    { transport: 'streamable-http', url: 'https://example.test/mcp' }]) {
    for (const serverName of ['x', 'A_-0'.repeat(8), '', 's'.repeat(33), 's'.repeat(55), 'invalid.name']) {
      const input = { ...options, serverName };
      const accepted = serverRefSchema.safeParse({ ...input, serverKey: 'main' }).success;
      if (accepted) assert.equal(Config(input).serverName, serverName);
      else assert.throws(() => Config(input));
    }
  }
});

test('DSH composes the connector bundle without a version exemption', {
  skip: !anchor || !hostVersion,
}, async (t) => {
  const require = createRequire(anchor);
  const { evaluatePluginCompatibility, loadProfileDirectory } =
    await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  assert.equal(require('@deepseek-ai/dsh-app-boot/package.json').version, hostVersion);
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const version of ['0.1.1-rc.2', '0.2.2-rc.5', '0.2.3-alpha.3', '0.3.0-alpha.1',
    '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.3.1-alpha.1', '0.3.1',
    '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1',
    '0.4.0-alpha.4', '0.4.0-beta.1', '0.4.0-rc.2', '0.4.0', '0.4.1-alpha.1', '0.4.1', '0.4.99']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version);
  }
  for (const version of ['0.3.0-alpha.0', '0.3.0-alpha.2', '0.3.0-beta.1',
    '0.4.0-0', '0.4.0-alpha.0', '0.5.0-0', '0.5.0-alpha.1', '0.5.0-rc.1', '0.5.0', '0.5.1', '1.0.0']) {
    const issue = evaluatePluginCompatibility(manifest, {}, version);
    assert.deepEqual(Object.keys(issue.requirements), ['@deepseek-ai/dsh-mcp-client'], version);
  }

  const dir = await mkdtemp(join(tmpdir(), 'connector-profile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundle = join(dir, 'node_modules', manifest.name);
  await mkdir(bundle, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test', private: true, dependencies: { [manifest.name]: manifest.version },
    dsh: { profile: { bundles: [manifest.name] } },
  }));
  for (const file of ['package.json', 'cordis.patch.yml']) {
    await copyFile(new URL('../' + file, import.meta.url), join(bundle, file));
  }
  const profile = loadProfileDirectory('dsh', dir, require.resolve('@deepseek-ai/dsh/package.json'));
  assert.deepEqual(profile.skippedBundles, []);
  assert.deepEqual(profile.layers.map(layer => layer.packageName), [manifest.name]);
  assert.ok(profile.layers[0].patches.some(patch =>
    patch.insert?.some(entry => entry.id === 'mcp-connector' && entry.name === manifest.name)));
});
