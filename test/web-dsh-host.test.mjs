import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { injectWebRoutes } from '../lib/web.js';

// Resolve an isolated DSH install's program files only. Credentials stay in memory.
const anchor = process.env.DSH_WEB_TEST_ANCHOR;
const legacyAnchor = process.env.DSH_WEB_LEGACY_TEST_ANCHOR;

function response() {
  return {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
}

async function mountHost(t, anchor, { bindIp, trustedHosts }) {
  const require = createRequire(anchor);
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  const { Context } = await load('@deepseek-ai/cordis');
  const hostConnection = await load('@deepseek-ai/dsh-client-connection');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());

  const routes = new Map();
  ctx.provide('webServer', {
    host: bindIp, port: 0, protocol: 'http:',
    register(route) {
      assert.ok(!routes.has(route.path));
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  });
  ctx.provide('webStartup', { trustedHosts });
  const credentials = new Map();
  ctx.provide('credentials', {
    async readRecord(key) { return credentials.get(key); },
    async modifyRecord(key, modify) {
      const record = await modify(credentials.get(key));
      if (record) credentials.set(key, record);
      return credentials.get(key);
    },
  });
  const fiber = ctx.plugin(hostConnection, { trustedHosts });
  await fiber.await();
  const connection = ctx.get('connection');
  const separateAuth = typeof connection.authenticatedUrl !== 'function';
  if (process.env.DSH_EXPECT_SEPARATE_AUTH) assert.equal(String(separateAuth), process.env.DSH_EXPECT_SEPARATE_AUTH);
  if (separateAuth) {
    const token = await load('@deepseek-ai/dsh-host-authentication-token');
    await ctx.plugin(token, {}).await();
  }

  let dispatches = 0;
  let subscriptions = 0;
  injectWebRoutes(ctx, { versionStatus() { dispatches++; return { detail: { installedVersion: 'test' } }; } }, {
    eventHub: { subscribe(_req, res) { subscriptions++; res.writeHead(200); res.end(); return true; } },
  });
  await new Promise((resolve) => setImmediate(resolve));

  async function browserCookie(host) {
    const base = `http://${host}/`;
    const res = response();
    const request = href => {
      const launch = new URL(href);
      return { method: 'GET', url: launch.pathname + launch.search, headers: { host } };
    };
    if (separateAuth) {
      // Newer hosts contribute the launch URL and exchange it through WebServer.
      const entries = [];
      ctx.emit('webserver/entry-url', base, entries);
      assert.equal(entries.length, 1);
      await ctx.waterfall('webserver/request', request(entries[0].url), res, async () => assert.fail('No login handler'));
    } else {
      await connection.authorizeIndex(request(connection.authenticatedUrl(base)), res);
    }
    assert.equal(res.status, 303);
    const cookie = res.headers['set-cookie']?.split(';', 1)[0];
    assert.ok(cookie);
    return cookie;
  }

  const endpoints = [
    ['/mcp-connector/ui', 'GET', '/mcp-connector/ui/'],
    ['/mcp-connector/api', 'POST', '/mcp-connector/api'],
    ['/mcp-connector/events', 'GET', '/mcp-connector/events'],
  ];
  async function statuses(host, headers = {}) {
    const results = [];
    for (const [path, method, url] of endpoints) {
      const res = response();
      await routes.get(path)({
        method, url, headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', ...headers },
        async *[Symbol.asyncIterator]() { yield Buffer.from('{"method":"versionStatus"}'); },
      }, res);
      results.push(res.status);
    }
    return results;
  }

  return { connection, browserCookie, statuses, dispatches: () => dispatches, subscriptions: () => subscriptions };
}

test('DSH Connection admits signed browser sessions on the bind IP and configured hosts', { skip: !anchor }, async (t) => {
  const bindIp = '192.0.2.10';
  const { browserCookie, statuses, dispatches, subscriptions } = await mountHost(t, anchor, {
    bindIp, trustedHosts: ['trusted.example', 'pinned.example:6731'],
  });
  const host = `${bindIp}:6731`;
  const otherPort = `${bindIp}:48152`;
  const cookie = await browserCookie(host);
  assert.deepEqual(await statuses(host), [401, 401, 401]);
  assert.deepEqual(await statuses(host, { cookie: `${cookie}invalid` }), [401, 401, 401]);
  assert.deepEqual(await statuses(otherPort, { cookie }), [401, 401, 401]);
  assert.deepEqual(await statuses(host, { cookie, origin: `http://${otherPort}` }), [403, 403, 403]);
  assert.deepEqual(await statuses(host, { cookie, origin: 'null' }), [403, 403, 403]);
  assert.deepEqual(await statuses(host, { cookie, 'sec-fetch-site': 'cross-site' }), [403, 403, 403]);
  assert.deepEqual(await statuses('unlisted.example:6731'), [403, 403, 403]);
  assert.deepEqual(await statuses('pinned.example:48152'), [403, 403, 403]);
  assert.equal(dispatches(), 0);
  assert.equal(subscriptions(), 0);

  for (const authority of [host, otherPort, 'trusted.example:48152', 'pinned.example:6731', '127.0.0.1:6731']) {
    assert.deepEqual(await statuses(authority, { cookie: await browserCookie(authority) }), [200, 200, 200]);
  }
  assert.equal(dispatches(), 5);
  assert.equal(subscriptions(), 5);
});

test('older DSH webStartup authenticates all Connector routes before Connection.admit existed', { skip: !legacyAnchor }, async (t) => {
  const host = '127.0.0.1:6731';
  const { connection, browserCookie, statuses, dispatches, subscriptions } = await mountHost(t, legacyAnchor, {
    bindIp: '127.0.0.1', trustedHosts: ['pinned.example:6731'],
  });
  assert.equal(typeof connection.admit, 'undefined');
  assert.equal(typeof connection.requestRejection, 'function');

  const cookie = await browserCookie(host);
  assert.deepEqual(await statuses(host, { cookie }), [200, 200, 200]);
  assert.deepEqual(await statuses(host), [401, 401, 401]);
  assert.deepEqual(await statuses(host, { cookie: `${cookie}invalid` }), [401, 401, 401]);
  assert.deepEqual(await statuses(host, { cookie, origin: 'http://127.0.0.1:48152' }), [403, 403, 403]);
  assert.deepEqual(await statuses(host, { cookie, 'sec-fetch-site': 'cross-site' }), [403, 403, 403]);
  assert.deepEqual(await statuses('pinned.example:48152'), [403, 403, 403]);
  assert.deepEqual(await statuses('pinned.example:6731', { cookie: await browserCookie('pinned.example:6731') }), [200, 200, 200]);
  assert.equal(dispatches(), 2);
  assert.equal(subscriptions(), 2);
});
