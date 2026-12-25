/**
 * 公网出站核心回归：
 *   - 地址分类与 URL 字面量判定（IPv4/IPv6/mapped/特殊用途段）；
 *   - 代理路由判定与「无法验证代理则拒绝」分支（不会回退直连）；
 *   - 真正建连时 lookup 返回的已校验地址被 socket 使用（HTTP + TLS 原域名证书校验）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync } from 'node:fs';

import {
  classifyPublicV4,
  classifyPublicV6,
  assertPublicInstallUrl,
  assertPublicServerUrl,
  assertPublicPeerAddress,
  assertResolvedPublicAddress,
} from '../lib/util.js';
import {
  createConstrainedFetch,
  proxyRouteFor,
  EGRESS_ERROR_CODES,
  setPublicEgressTestHooks,
} from '../lib/public-egress.js';
import { validateConnectionRecord } from '../lib/mcp-validation.js';

const TRUST_ENV_PROXY = 'DSH_MCP_CONNECTOR_TRUST_ENV_PROXY';
const trusted = (env) => ({ [TRUST_ENV_PROXY]: '1', ...env });

function errorCodeInChain(error, code) {
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    if (current.code === code) return true;
    current = current.cause;
  }
  return false;
}

async function listen(server, host) {
  await new Promise((resolve) => server.listen(0, host, resolve));
  return server.address().port;
}

/** 本机 CONNECT 测试代理（可选 HTTPS）：只按请求目标（已校验 IP）连接，不代替目标侧做 DNS。 */
async function startConnectProxy(t, { auth, reject, httpsOptions } = {}) {
  const hits = [];
  const sockets = new Set();
  const handler = (req, res) => { res.writeHead(405); res.end(); };
  const server = httpsOptions ? https.createServer(httpsOptions, handler) : http.createServer(handler);
  server.on('connect', (req, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    const hit = { authority: req.url, host: req.headers.host, authorization: req.headers['proxy-authorization'], openedAt: Date.now(), closedAt: undefined };
    hits.push(hit);
    clientSocket.on('close', () => { hit.closedAt = Date.now(); });
    if (auth && req.headers['proxy-authorization'] !== auth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
      return;
    }
    const rejection = reject?.({ authority: req.url, host: req.headers.host, attempt: hits.length });
    if (rejection === 'reset') {
      clientSocket.destroy();
      return;
    }
    if (Number.isInteger(rejection)) {
      clientSocket.end(`HTTP/1.1 ${rejection} Rejected\r\n\r\n`);
      return;
    }
    const index = req.url.lastIndexOf(':');
    const host = req.url.slice(0, index).replace(/^\[|\]$/g, '');
    const port = Number(req.url.slice(index + 1));
    const upstream = net.connect({ host, port });
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });
  const port = await listen(server, '127.0.0.1');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `${httpsOptions ? 'https' : 'http'}://127.0.0.1:${port}`, port, hits };
}

test('公网地址分类拒绝回环、私网、链路本地、元数据、保留/文档/组播与 IPv4-mapped 特殊地址', () => {
  assert.equal(classifyPublicV4('1.1.1.1').ok, true);
  assert.equal(classifyPublicV4('93.184.216.34').ok, true);
  for (const address of [
    '127.0.0.2', '0.1.2.3', '10.0.0.1', '172.16.0.1', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '192.0.0.1', '192.0.2.1',
    '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255',
  ]) {
    assert.equal(classifyPublicV4(address).ok, false, address);
  }
  assert.equal(classifyPublicV6('2606:4700:4700::1111').ok, true);
  assert.equal(classifyPublicV6('2001:4860:4860::8888').ok, true);
  for (const address of [
    '::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1',
    '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:a9fe:a9a',
    '64:ff9b::a00:1', '2002:a00:1::',
  ]) {
    assert.equal(classifyPublicV6(address).ok, false, address);
  }
  assert.equal(classifyPublicV6('::ffff:8.8.8.8').ok, true);
  assert.equal(assertPublicPeerAddress('8.8.8.8').address, '8.8.8.8');
  assert.throws(() => assertPublicPeerAddress('127.0.0.2'), (error) => error.code === EGRESS_ERROR_CODES.ADDRESS_NOT_PUBLIC);
  for (const url of [
    'https://127.0.0.1/mcp', 'https://127.0.0.2/mcp', 'http://localhost/mcp',
    'https://[::1]/mcp', 'https://[::ffff:10.0.0.1]/mcp',
    'https://169.254.169.254/latest', 'https://10.0.0.1/mcp',
    'https://metadata.google.internal/',
  ]) {
    assert.throws(() => assertPublicServerUrl(url), (error) => error.code === EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC, url);
  }
  assert.equal(assertPublicServerUrl('https://93.184.216.34/mcp').hostname, '93.184.216.34');
});

test('自建连接的 CGNAT 例外不影响市场端点和远程定义下载', () => {
  for (const host of ['100.96.1.2', '[::ffff:100.96.1.2]']) {
    const url = `https://${host}/mcp`;
    assert.throws(() => assertPublicServerUrl(url), { code: EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC });
    assert.throws(() => assertPublicInstallUrl(url), { code: EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC });
  }
});

test('预解析校验要求全部 DNS 结果都是公网地址，解析失败也拒绝', async () => {
  const target = 'https://lookup.example.test/mcp';
  await assert.rejects(
    assertResolvedPublicAddress(target, { lookup: async () => [{ address: '10.0.0.1', family: 4 }] }),
    (error) => error.code === EGRESS_ERROR_CODES.ADDRESS_NOT_PUBLIC,
  );
  await assert.rejects(
    assertResolvedPublicAddress(target, {
      lookup: async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }],
    }),
    (error) => error.code === EGRESS_ERROR_CODES.ADDRESS_NOT_PUBLIC,
    '多地址中混入内网地址必须整体拒绝',
  );
  assert.deepEqual(
    await assertResolvedPublicAddress(target, {
      lookup: async () => [{ address: '1.1.1.1', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }],
    }),
    [{ address: '1.1.1.1' }, { address: '2606:4700:4700::1111' }],
  );
  await assert.rejects(
    assertResolvedPublicAddress(target, { lookup: async () => { throw Object.assign(new Error('no dns'), { code: 'ENOTFOUND' }); } }),
    (error) => error.code === 'EGRESS_DNS_FAILED',
  );
});

test('按每次请求的协议判定代理路径，NO_PROXY 与原 undici 语义一致', () => {
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', {}), { direct: true });
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', { HTTPS_PROXY: 'http://proxy:1' }), { direct: false, variable: 'HTTPS_PROXY' });
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', { HTTP_PROXY: 'http://proxy:1' }), { direct: false, variable: 'HTTP_PROXY' });
  assert.deepEqual(proxyRouteFor('http://a.example.test/x', { HTTP_PROXY: 'http://proxy:1' }), { direct: false, variable: 'HTTP_PROXY' });
  assert.deepEqual(proxyRouteFor('http://a.example.test/x', { HTTPS_PROXY: 'http://proxy:1' }), { direct: true });
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', { ALL_PROXY: 'socks5://proxy:1' }), { direct: false, variable: 'ALL_PROXY' });
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', {
    http_proxy: 'http://lower:1', HTTP_PROXY: 'http://upper:1',
  }), { direct: false, variable: 'http_proxy' });
  // 与小写优先的 ?? 语义一致：小写空串遮蔽大写，不回落。
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', {
    https_proxy: '', HTTPS_PROXY: 'http://upper:1', http_proxy: '', HTTP_PROXY: '',
  }), { direct: true });
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', {
    HTTPS_PROXY: 'http://proxy:1', NO_PROXY: 'a.example.test',
  }), { direct: true });
  assert.deepEqual(proxyRouteFor('https://a.example.test:8443/x', {
    HTTPS_PROXY: 'http://proxy:1', NO_PROXY: 'a.example.test:8443',
  }), { direct: true });
  assert.deepEqual(proxyRouteFor('https://a.example.test:8443/x', {
    HTTPS_PROXY: 'http://proxy:1', NO_PROXY: 'a.example.test:443',
  }), { direct: false, variable: 'HTTPS_PROXY' });
  assert.deepEqual(proxyRouteFor('https://sub.example.test/x', {
    HTTPS_PROXY: 'http://proxy:1', NO_PROXY: '*.example.test',
  }), { direct: true });
  assert.deepEqual(proxyRouteFor('https://a.example.test/x', {
    HTTPS_PROXY: 'http://proxy:1', NO_PROXY: '*',
  }), { direct: true });
});

test('不支持的代理路径（如 SOCKS、非法地址）拒绝请求：不调用 fetch、不绕过代理、给出原因', async () => {
  let lookupCalls = 0;
  let fetchCalls = 0;
  const fetchImpl = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: 'socks5://127.0.0.1:9' }),
    resolveAddresses: async () => { lookupCalls += 1; return [{ address: '1.1.1.1', family: 4 }]; },
    fetchImpl: async () => { fetchCalls += 1; return new Response('should-not-happen'); },
  });
  await assert.rejects(
    () => fetchImpl('https://blocked.example.test/mcp', { method: 'POST', body: 'x' }),
    (error) => error.code === EGRESS_ERROR_CODES.PROXY_UNVERIFIED
      && /代理/.test(error.message) && /不会绕过代理改走直连/.test(error.message),
  );
  assert.equal(fetchCalls, 0, '被拒绝的代理请求不得落到任何 fetch');
  assert.equal(lookupCalls, 0, '代理路径在本地解析之前就被拒绝');

  for (const [env, host] of [
    [trusted({ HTTPS_PROXY: 'socks5://127.0.0.1:9' }), 'blocked.example.test'],
    [trusted({ HTTP_PROXY: 'socks5://127.0.0.1:9' }), 'blocked.example.test'],
    [trusted({ ALL_PROXY: 'socks5://127.0.0.1:9' }), 'blocked.example.test'],
    [trusted({ HTTPS_PROXY: 'socks5://127.0.0.1:9', NO_PROXY: 'other.example.test' }), 'blocked.example.test'],
    [trusted({ HTTPS_PROXY: 'not a valid proxy url' }), 'blocked.example.test'],
  ]) {
    const fn = createConstrainedFetch({ env, fetchImpl: async () => { fetchCalls += 1; return new Response('x'); } });
    await assert.rejects(() => fn(`https://${host}/mcp`), (error) => error.code === EGRESS_ERROR_CODES.PROXY_UNVERIFIED);
  }
  assert.equal(fetchCalls, 0);
});

test('代理信任开关：默认拒绝，仅精确值 1 开启；切换代理与关闭后恢复拒绝，NO_PROXY 直连不受影响', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  let targetHits = 0;
  const server = https.createServer({ cert, key }, (req, res) => { targetHits += 1; res.writeHead(200); res.end('optin-ok'); });
  const port = await listen(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const proxyA = await startConnectProxy(t);
  const proxyB = await startConnectProxy(t);
  const env = { HTTPS_PROXY: proxyA.url };
  const via = createConstrainedFetch({
    env,
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
  });
  const url = `https://catalog.example.test:${port}/optin`;
  for (const value of [undefined, '0', 'true', '', ' 1 ']) {
    if (value === undefined) delete env[TRUST_ENV_PROXY];
    else env[TRUST_ENV_PROXY] = value;
    await assert.rejects(
      () => via(url, { signal: AbortSignal.timeout(1000) }),
      (error) => error.code === EGRESS_ERROR_CODES.PROXY_UNVERIFIED,
      `无效或未设置信任值不应开启代理：${JSON.stringify(value)}`,
    );
    assert.equal(proxyA.hits.length, 0);
  }
  env[TRUST_ENV_PROXY] = '1';
  let response = await via(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'optin-ok');
  assert.equal(proxyA.hits.length, 1);
  assert.equal(targetHits, 1);

  env.HTTPS_PROXY = proxyB.url;
  response = await via(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'optin-ok');
  assert.equal(proxyA.hits.length, 1, '切换后的代理不应继续走旧代理');
  assert.equal(proxyB.hits.length, 1, '信任适用于运行环境后续选出的代理');
  assert.equal(targetHits, 2);

  delete env[TRUST_ENV_PROXY];
  env.NO_PROXY = 'catalog.example.test';
  response = await via(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'optin-ok');
  assert.equal(proxyA.hits.length, 1);
  assert.equal(proxyB.hits.length, 1);
  assert.equal(targetHits, 3, 'NO_PROXY 命中时直连不受信任开关影响');

  delete env.NO_PROXY;
  await assert.rejects(
    () => via(url, { signal: AbortSignal.timeout(1000) }),
    (error) => error.code === EGRESS_ERROR_CODES.PROXY_UNVERIFIED,
    '关闭信任后恢复默认拒绝',
  );
  assert.equal(targetHits, 3);
});

test('NO_PROXY 直连请求使用受约束 dispatcher；字面量非公网目标与解析到非公网的目标都被拒绝', async () => {
  let seenUrl;
  let seenInit;
  const allowed = createConstrainedFetch({
    env: { HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'direct.example.test' },
    resolveAddresses: async () => [{ address: '1.1.1.1', family: 4 }],
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response('ok');
    },
  });
  assert.equal(await (await allowed('https://direct.example.test/mcp')).text(), 'ok');
  assert.equal(seenUrl, 'https://direct.example.test/mcp');
  assert.equal(typeof seenInit.dispatcher?.dispatch, 'function', '必须传入约束 Agent 的 dispatcher');

  let literalFetches = 0;
  const literal = createConstrainedFetch({
    env: {},
    fetchImpl: async () => { literalFetches += 1; return new Response('should-not-happen'); },
  });
  await assert.rejects(
    () => literal('https://127.0.0.1/mcp'),
    (error) => error.code === EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC,
  );
  assert.equal(literalFetches, 0, '字面量回环在进入 fetch 前拒绝');

  let resolvedCalls = 0;
  const privateDns = createConstrainedFetch({
    env: {},
    resolveAddresses: async () => {
      resolvedCalls += 1;
      return [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }];
    },
  });
  await assert.rejects(
    () => privateDns('https://mixed.example.test/mcp', { signal: AbortSignal.timeout(3000) }),
    (error) => errorCodeInChain(error, EGRESS_ERROR_CODES.ADDRESS_NOT_PUBLIC),
  );
  assert.equal(resolvedCalls, 1, 'lookup 在真正建连时被调用');
});

test('真实 HTTP 建连使用 lookup 校验后返回的已校验 IP，而不是再次解析域名', async (t) => {
  const nativeFetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('受限请求不能混用 Node 内置 fetch 和依赖包的 Agent');
  });
  const server = http.createServer((req, res) => res.end(`pinned-ip:${req.socket.localAddress}`));
  await new Promise((resolve) => server.listen(0, '127.0.0.2', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  let lookups = 0;
  const fetchImpl = createConstrainedFetch({
    env: {},
    requireHttps: false,
    resolveAddresses: async (hostname) => {
      assert.equal(hostname, 'pinned.example.test');
      lookups += 1;
      return [{ address: '127.0.0.2', family: 4 }];
    },
    // 仅本测试放行 loopback，验证的是「socket 使用 lookup 返回的地址」这一链路。
    validateAddress: (address) => ({ address }),
  });
  // pinned.example.test 在真实 DNS 中不存在；若连接层另行解析会直接失败。
  const response = await fetchImpl(`http://pinned.example.test:${port}/probe`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^pinned-ip:127\.0\.0\.2/);
  assert.equal(lookups, 1, '一次建连只解析一次');
  assert.equal(nativeFetch.mock.callCount(), 0);
});

test('TLS 使用原域名做 SNI 与证书校验，同时 socket 连到 lookup 返回的已校验 IP', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  const server = https.createServer({ cert, key }, (req, res) => res.end(`tls-ok:${req.socket.remoteAddress}`));
  const port = await listen(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const options = {
    env: {},
    resolveAddresses: async (hostname) => {
      assert.equal(hostname, 'catalog.example.test');
      return [{ address: '127.0.0.1', family: 4 }];
    },
    validateAddress: (address) => ({ address }),
  };
  const trusted = createConstrainedFetch({
    ...options,
    connectOptions: { ca: cert },
  });
  const response = await trusted(`https://catalog.example.test:${port}/secure`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^tls-ok:/);

  // 不信任该证书时必须失败：证书校验没有被 lookup 覆盖掉。
  const untrusted = createConstrainedFetch(options);
  await assert.rejects(
    () => untrusted(`https://catalog.example.test:${port}/secure`, { signal: AbortSignal.timeout(5000) }),
    (error) => /CERT|certificate|self.signed|SELF_SIGNED/i.test(`${error.code ?? ''} ${error.message ?? ''} ${error.cause?.code ?? ''} ${error.cause?.message ?? ''}`),
  );
});

test('代理路径：本地解析并校验目标，只让代理连接固定 IP，TLS 仍校验原域名', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  const seen = [];
  const server = https.createServer({ cert, key }, (req, res) => {
    seen.push({ host: req.headers.host, servername: req.socket.servername });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, servername: req.socket.servername }));
  });
  const port = await listen(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const proxy = await startConnectProxy(t);
  let lookups = 0;
  const proxied = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: proxy.url }),
    resolveAddresses: async (hostname) => {
      assert.equal(hostname, 'catalog.example.test');
      lookups += 1;
      return [{ address: '127.0.0.1', family: 4 }];
    },
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
  });
  const response = await proxied(`https://catalog.example.test:${port}/via-proxy`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, servername: 'catalog.example.test' });
  assert.equal(lookups, 1, '目标域名只在本地解析并校验一次');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, `catalog.example.test:${port}`, '目标收到的 Host 仍是原域名');
  assert.equal(seen[0].servername, 'catalog.example.test', 'TLS SNI 仍是原域名');
  assert.equal(proxy.hits.length, 1);
  assert.equal(proxy.hits[0].authority, `127.0.0.1:${port}`, 'CONNECT 只能指向本地校验后的 IP');
  assert.equal(proxy.hits[0].host, `127.0.0.1:${port}`, 'CONNECT Host 也不能让代理重新解析域名');

  // 代理路径不能绕开证书校验：不信任 fixture 证书时必须失败，且请求到不了目标。
  const untrusted = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: proxy.url }),
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
    validateAddress: (address) => ({ address }),
  });
  await assert.rejects(
    () => untrusted(`https://catalog.example.test:${port}/via-proxy`, { signal: AbortSignal.timeout(5000) }),
    (error) => /CERT|certificate|self.signed|SELF_SIGNED/i.test(`${error.code ?? ''} ${error.message ?? ''} ${error.cause?.code ?? ''} ${error.cause?.message ?? ''}`),
  );
  assert.equal(seen.length, 1, 'TLS 证书不受信任时请求不能到达目标');
});

test('代理路径仍执行公网约束：目标解析到内网地址时拒绝且完全不连接代理', async (t) => {
  const proxy = await startConnectProxy(t);
  let lookups = 0;
  const mixed = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: proxy.url }),
    resolveAddresses: async () => {
      lookups += 1;
      return [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }];
    },
  });
  await assert.rejects(
    () => mixed('https://mixed.example.test/mcp', { signal: AbortSignal.timeout(3000) }),
    (error) => errorCodeInChain(error, EGRESS_ERROR_CODES.ADDRESS_NOT_PUBLIC),
    '多地址中混入内网地址必须整体拒绝，不能只取公网那个',
  );
  assert.equal(lookups, 1);
  assert.equal(proxy.hits.length, 0, '校验失败前不得连接代理');

  const literal = createConstrainedFetch({ env: trusted({ HTTPS_PROXY: proxy.url }) });
  await assert.rejects(
    () => literal('https://127.0.0.1/mcp', { signal: AbortSignal.timeout(3000) }),
    (error) => error.code === EGRESS_ERROR_CODES.TARGET_NOT_PUBLIC,
  );
  assert.equal(proxy.hits.length, 0);
  assert.equal(lookups, 1, '字面量私网地址在解析前就拒绝');
});

test('代理认证只发给代理；407/认证失败不会回退直连', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  let targetHits = 0;
  const server = https.createServer({ cert, key }, (req, res) => { targetHits += 1; res.end('auth-ok'); });
  const port = await listen(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const expectedAuth = `Basic ${Buffer.from('user:p@ss').toString('base64')}`;
  const proxy = await startConnectProxy(t, { auth: expectedAuth });
  const options = {
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
  };
  const via = createConstrainedFetch({
    ...options,
    env: trusted({ HTTPS_PROXY: `http://user:${encodeURIComponent('p@ss')}@127.0.0.1:${proxy.port}` }),
  });
  const response = await via(`https://catalog.example.test:${port}/auth`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'auth-ok');
  assert.equal(proxy.hits.length, 1);
  assert.equal(proxy.hits[0].authorization, expectedAuth, '代理认证来自代理 URL 自身');
  assert.equal(targetHits, 1);

  const wrong = createConstrainedFetch({
    ...options,
    env: trusted({ HTTPS_PROXY: `http://user:wrong@127.0.0.1:${proxy.port}` }),
  });
  await assert.rejects(
    () => wrong(`https://catalog.example.test:${port}/wrong`, { signal: AbortSignal.timeout(5000) }),
    (error) => {
      for (let current = error, depth = 0; current && depth < 8; depth += 1) {
        if (current.code === 'ERR_PROXY_CONNECT' || /407/.test(String(current.message))) return true;
        current = current.cause;
      }
      return false;
    },
  );
  assert.equal(targetHits, 1, '代理认证失败不得绕过代理直连目标');
  assert.equal(proxy.hits.length, 2);
});

test('HTTP 目标经代理隧道同样固定已校验 IP（仅 requireHttps=false 时）', async (t) => {
  let seenHost;
  const server = http.createServer((req, res) => { seenHost = req.headers.host; res.end('plain-ok'); });
  const port = await listen(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const proxy = await startConnectProxy(t);
  const via = createConstrainedFetch({
    env: trusted({ HTTP_PROXY: proxy.url }),
    requireHttps: false,
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
    validateAddress: (address) => ({ address }),
  });
  const response = await via(`http://plain.example.test:${port}/x`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'plain-ok');
  assert.equal(seenHost, `plain.example.test:${port}`);
  assert.equal(proxy.hits[0].authority, `127.0.0.1:${port}`);
});

test('代理 CONNECT 阶段 reset 时快速失败，不触发 Undici 紧密重连风暴', async (t) => {
  const proxy = await startConnectProxy(t, { reject: () => 'reset' });
  let lookups = 0;
  const via = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: proxy.url }),
    resolveAddresses: async () => { lookups += 1; return [{ address: '127.0.0.1', family: 4 }]; },
    validateAddress: (address) => ({ address }),
  });
  const started = Date.now();
  await assert.rejects(
    () => via('https://reset.example.test/mcp', { signal: AbortSignal.timeout(2000) }),
    (error) => errorCodeInChain(error, 'ERR_PROXY_CONNECT'),
  );
  const elapsed = Date.now() - started;
  assert.equal(lookups, 1);
  assert.equal(proxy.hits.length, 1, '单地址只允许一次 CONNECT');
  assert.ok(elapsed < 1500, `reset 应立即失败，不应拖到超时（实际 ${elapsed}ms）`);
});

test('代理路径按顺序尝试全部已校验地址：网络错误或 502 回退，全部失败次数不超过地址数', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  let seen = 0;
  const server = https.createServer({ cert, key }, (req, res) => { seen += 1; res.end('fallback-ok'); });
  const port = await listen(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  for (const [label, rejection] of [['reset', 'reset'], ['502', 502]]) {
    const proxy = await startConnectProxy(t, {
      reject: ({ authority }) => authority.startsWith('127.0.0.2:') ? rejection : undefined,
    });
    const via = createConstrainedFetch({
      env: trusted({ HTTPS_PROXY: proxy.url }),
      resolveAddresses: async () => [{ address: '127.0.0.2', family: 4 }, { address: '127.0.0.1', family: 4 }],
      validateAddress: (address) => ({ address }),
      connectOptions: { ca: cert },
    });
    const response = await via(`https://catalog.example.test:${port}/fallback`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, label);
    assert.equal(await response.text(), 'fallback-ok');
    assert.deepEqual(proxy.hits.map((hit) => hit.authority), [`127.0.0.2:${port}`, `127.0.0.1:${port}`], label);
  }
  assert.equal(seen, 2);

  const allFail = await startConnectProxy(t, { reject: () => 'reset' });
  const failing = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: allFail.url }),
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }, { address: '127.0.0.2', family: 4 }],
    validateAddress: (address) => ({ address }),
  });
  await assert.rejects(
    () => failing('https://allfail.example.test/mcp', { signal: AbortSignal.timeout(2000) }),
    (error) => errorCodeInChain(error, 'ERR_PROXY_CONNECT'),
  );
  assert.equal(allFail.hits.length, 2, '全部失败时只尝试每个已校验地址一次');
  assert.deepEqual(allFail.hits.map((hit) => hit.authority), ['127.0.0.1:443', '127.0.0.2:443']);
});

test('代理认证或策略拒绝（407/403）立即失败，不尝试后续地址', async (t) => {
  for (const status of [407, 403]) {
    const proxy = await startConnectProxy(t, { reject: () => status });
    const via = createConstrainedFetch({
      env: trusted({ HTTPS_PROXY: proxy.url }),
      resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }, { address: '127.0.0.2', family: 4 }],
      validateAddress: (address) => ({ address }),
    });
    await assert.rejects(
      () => via('https://authfail.example.test/mcp', { signal: AbortSignal.timeout(2000) }),
      (error) => {
        for (let current = error, depth = 0; current && depth < 8; depth += 1) {
          if (current.code === 'ERR_PROXY_CONNECT' && current.statusCode === status) return true;
          current = current.cause;
        }
        return false;
      },
    );
    assert.equal(proxy.hits.length, 1, `HTTP ${status} 不应尝试第二个地址`);
  }
});

test('代理 URL 凭据非法百分号编码按代理配置错误拒绝，不泄漏原始 URIError', async () => {
  let lookups = 0;
  const via = createConstrainedFetch({
    env: trusted({ HTTPS_PROXY: 'http://user:%E0%A4%A@127.0.0.1:9' }),
    resolveAddresses: async () => { lookups += 1; return [{ address: '1.1.1.1', family: 4 }]; },
  });
  await assert.rejects(
    () => via('https://badproxy.example.test/mcp'),
    (error) => error.code === EGRESS_ERROR_CODES.PROXY_UNVERIFIED && /代理/.test(error.message) && error.cause instanceof URIError,
  );
  assert.equal(lookups, 0);
});

async function assertHandshakeCancelSuite(t, { label, httpsOptions, cert, key, proxyConnectOptions }) {
  const hanging = net.createServer(() => {});
  const pending = new Set();
  hanging.on('connection', (socket) => { pending.add(socket); socket.on('close', () => pending.delete(socket)); });
  const targetPort = await listen(hanging, '127.0.0.1');
  const goodServer = https.createServer({ cert, key }, (req, res) => res.end('still-alive'));
  const goodPort = await listen(goodServer, '127.0.0.1');
  t.after(async () => {
    for (const socket of pending) socket.destroy();
    await new Promise((resolve) => hanging.close(resolve));
    goodServer.closeAllConnections?.();
    await new Promise((resolve) => goodServer.close(resolve));
  });
  for (const trigger of ['timeout', 'abort']) {
    const proxy = await startConnectProxy(t, { httpsOptions });
    const via = createConstrainedFetch({
      env: trusted({ HTTPS_PROXY: proxy.url }),
      resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
      validateAddress: (address) => ({ address }),
      connectOptions: { ca: cert },
      ...(proxyConnectOptions ? { proxyConnectOptions } : {}),
    });
    const controller = new AbortController();
    const signal = trigger === 'timeout' ? AbortSignal.timeout(350) : controller.signal;
    const timer = trigger === 'abort' ? setTimeout(() => controller.abort(new Error('manual handshake cancel')), 250) : undefined;
    const started = Date.now();
    let caught;
    try {
      await via(`https://hang.example.test:${targetPort}/mcp`, { signal });
    } catch (error) {
      caught = error;
    }
    clearTimeout(timer);
    assert.ok(caught, `${label}/${trigger} 应失败`);
    assert.doesNotMatch(`${caught?.code ?? ''} ${caught?.message ?? ''}`, /ERR_INVALID_HANDLE_TYPE|invalid handle/i);
    const rejectedAt = Date.now();
    assert.ok(rejectedAt - started < 1500, `${label}/${trigger} 请求应及时失败（实际 ${rejectedAt - started}ms）`);
    const deadline = Date.now() + 1000;
    while (proxy.hits[0] && proxy.hits[0].closedAt === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(proxy.hits.length, 1);
    assert.ok(proxy.hits[0].closedAt !== undefined, `${label}/${trigger} 代理端连接应在取消后关闭`);
    assert.ok(proxy.hits[0].closedAt - rejectedAt < 500, `${label}/${trigger} 代理端连接关闭过慢（${proxy.hits[0].closedAt - rejectedAt}ms）`);
    const ok = await via(`https://catalog.example.test:${goodPort}/alive`, { signal: AbortSignal.timeout(5000) });
    assert.equal(ok.status, 200, `${label}/${trigger} 取消后进程仍应能继续请求`);
    assert.equal(await ok.text(), 'still-alive');
    assert.equal(proxy.hits.length, 2, `${label}/${trigger} 后续正常请求应经同一代理`);
  }
}

test('HTTP 代理：TLS 握手超时或主动取消时及时关闭隧道、进程可继续请求', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  await assertHandshakeCancelSuite(t, { label: 'http', httpsOptions: undefined, cert, key });
});

test('HTTPS 代理：TLS 握手超时或主动取消时不崩溃、及时关闭隧道且进程可继续请求', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  await assertHandshakeCancelSuite(t, { label: 'https', httpsOptions: { cert, key }, cert, key, proxyConnectOptions: { ca: cert } });
});

test('validateConnectionRecord 经 HTTPS 代理握手超时：返回 timeout、代理端关闭且后续校验可用', async (t) => {
  const fixture = new URL('./fixtures/catalog-proxy/', import.meta.url);
  const cert = readFileSync(new URL('cert.pem', fixture));
  const key = readFileSync(new URL('key.pem', fixture));
  const hanging = net.createServer(() => {});
  const pending = new Set();
  hanging.on('connection', (socket) => { pending.add(socket); socket.on('close', () => pending.delete(socket)); });
  const targetPort = await listen(hanging, '127.0.0.1');
  const goodServer = https.createServer({ cert, key }, (req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const message = JSON.parse(raw || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'ok', version: '1' } } }));
    });
  });
  const goodPort = await listen(goodServer, '127.0.0.1');
  t.after(async () => {
    for (const socket of pending) socket.destroy();
    await new Promise((resolve) => hanging.close(resolve));
    goodServer.closeAllConnections?.();
    await new Promise((resolve) => goodServer.close(resolve));
  });
  const proxy = await startConnectProxy(t, { httpsOptions: { cert, key } });
  setPublicEgressTestHooks({
    env: trusted({ HTTPS_PROXY: proxy.url }),
    resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
    validateAddress: (address) => ({ address }),
    connectOptions: { ca: cert },
    proxyConnectOptions: { ca: cert },
  });
  t.after(() => setPublicEgressTestHooks(null));
  const record = {
    key: 'https-proxy-timeout', connectorId: 'https-proxy-timeout', serverKey: 'main', serverName: 'https-proxy-timeout',
    transport: 'streamable-http', url: `https://hang.example.test:${targetPort}/mcp`,
    sourceTrust: 'remote', enabled: true, createdAt: 1, updatedAt: 1,
  };
  const started = Date.now();
  const result = await validateConnectionRecord(record, { timeoutMs: 350 });
  const rejectedAt = Date.now();
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'timeout');
  assert.match(result.message, /超时/);
  assert.ok(rejectedAt - started < 1500, `校验应及时返回（实际 ${rejectedAt - started}ms）`);
  const deadline = Date.now() + 1000;
  while (proxy.hits[0] && proxy.hits[0].closedAt === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(proxy.hits.length, 1);
  assert.ok(proxy.hits[0].closedAt !== undefined, 'HTTPS 代理端应及时观察到关闭');
  assert.ok(proxy.hits[0].closedAt - rejectedAt < 500);
  const good = await validateConnectionRecord({ ...record, key: 'https-proxy-ok', url: `https://catalog.example.test:${goodPort}/mcp` }, { timeoutMs: 5000 });
  assert.equal(good.ok, true, good.message);
  assert.equal(good.kind, 'connected');
  assert.equal(proxy.hits.length, 2);
});
