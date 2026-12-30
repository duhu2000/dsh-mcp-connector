import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Use the selected Host's preflight and bundle loader with a disposable profile.
// Resolve the same plugin the tests import, without a user profile.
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
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  if (process.env.DSH_CONNECTOR_ROOT) assert.equal(root, await realpath(process.env.DSH_CONNECTOR_ROOT));
  assert.equal(evaluatePluginCompatibility(manifest, {}, hostVersion), undefined);
  // An older published package is checked on the selected host only.
  if (process.env.DSH_CONNECTOR_KIND !== 'npm') {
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
  }
  const dir = await mkdtemp(join(tmpdir(), 'connector-profile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundle = join(dir, 'node_modules', manifest.name);
  if (process.env.DSH_CONNECTOR_ROOT) {
    await mkdir(join(dir, 'node_modules'));
    await symlink(root, bundle, 'junction');
  } else {
    // Existing CI checks the manifest and patch without importing the plugin.
    await mkdir(bundle, { recursive: true });
    for (const file of ['package.json', 'cordis.patch.yml']) await copyFile(join(root, file), join(bundle, file));
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test', private: true, dependencies: { [manifest.name]: manifest.version },
    dsh: { profile: { bundles: [manifest.name] } },
  }));
  const profile = loadProfileDirectory('dsh', dir, require.resolve('@deepseek-ai/dsh/package.json'));
  assert.deepEqual(profile.skippedBundles, []);
  assert.deepEqual(profile.layers.map(layer => layer.packageName), [manifest.name]);
  if (process.env.DSH_CONNECTOR_ROOT) {
    assert.equal(await realpath(profile.layers[0].packageDir), root);
    const entry = createRequire(join(dir, 'package.json')).resolve(manifest.name);
    assert.equal(await realpath(entry), join(root, 'lib', 'index.js'));
    assert.equal(typeof (await import(pathToFileURL(entry).href)).apply, 'function');
  }
  assert.ok(profile.layers[0].patches.some(patch =>
    patch.insert?.some(entry => entry.id === 'mcp-connector' && entry.name === manifest.name)));
});
