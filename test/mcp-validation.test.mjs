import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyConnectionError, validateConnectionRecord } from '../lib/mcp-validation.js';
import { failureAction } from '../lib/diagnostics.js';

test('CLI 授权诊断优先于 Host 通用初始化错误，未知原因不猜测', () => {
  const wrapped = new Error('initial tool synchronization failed', {
    cause: new Error('[CLI_AUTH_REQUIRED] authenticated=false'),
  });
  assert.equal(classifyConnectionError(wrapped, { transport: 'stdio' }).kind, 'authorization-required');
  const unknown = classifyConnectionError(new Error('[CLI_AUTH_STATUS_INVALID] invalid'), { transport: 'stdio' });
  assert.equal(unknown.kind, 'authorization-unknown');
  const generic = classifyConnectionError(new Error('initial tool synchronization failed'), { transport: 'stdio' });
  assert.equal(generic.kind, 'startup');
  assert.match(generic.message, /未提供可识别的具体原因/);
  assert.doesNotMatch(generic.message, /MCP URL/);
});

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

function bearerRecord(url, token) {
  return {
    key: 'wind-stock',
    connectorId: 'wind-demo',
    kind: 'manual',
    name: 'Wind Demo',
    transport: 'streamable-http',
    url,
    serverName: 'wind-demo',
    headers: {},
    auth: { mode: 'bearer', bearerToken: token },
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test('initialize SSE response completes without waiting for a persistent stream to close (#218)', async () => {
  const { server, url } = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n');
    res.write('data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{}}}\n\n');
    // Valid initialize result, but keep the SSE stream open like a persistent server.
  });
  try {
    const result = await validateConnectionRecord(bearerRecord(url, 'test-only'), { timeoutMs: 300 });
    assert.equal(result.ok, true, JSON.stringify(result));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('SSE initialize handles fragmented multiline events and ignores other request ids (#218)', async () => {
  let cancelled = false;
  const chunks = [
    'data: {"jsonrpc":"2.0","id":2,"result":{}}\r\n\r',
    '\ndata: {"jsonrpc":"2.0",\r\ndata: "id":1,"result":{"serverInfo":{"name":"demo"}}}\r',
    '\n\r\n',
  ];
  const result = await validateConnectionRecord(bearerRecord('https://example.com/mcp', 'test-only'), {
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); },
      cancel() { cancelled = true; },
    }), { headers: { 'Content-Type': 'text/event-stream' } }),
  });
  assert.equal(result.ok, true);
  assert.equal(cancelled, true);
});

test('SSE initialize preserves authentication errors and rejects unrelated responses (#218)', async () => {
  for (const [payload, kind] of [
    [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'unauthorized' } }, 'auth'],
    [{ jsonrpc: '2.0', id: 2, result: { capabilities: {} } }, 'protocol'],
  ]) {
    const result = await validateConnectionRecord(bearerRecord('https://example.com/mcp', 'test-only'), {
      fetchImpl: async () => new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.kind, kind);
  }
});

test('MCP 连接校验通过 initialize 鉴权后才返回成功', async () => {
  let seenAuthorization;
  const { server, url } = await listen(async (req, res) => {
    seenAuthorization = req.headers.authorization;
    for await (const _chunk of req) {}
    if (seenAuthorization !== 'Bearer valid-key') {
      res.writeHead(401); res.end(); return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock', version: '1' } },
    }));
  });
  try {
    const result = await validateConnectionRecord(bearerRecord(url, 'valid-key'), { timeoutMs: 2000 });
    assert.equal(result.ok, true, result.message);
    assert.equal(seenAuthorization, 'Bearer valid-key');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP 连接校验将 401 分类为凭据错误', async () => {
  const { server, url } = await listen(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(401); res.end();
  });
  try {
    const result = await validateConnectionRecord(bearerRecord(url, 'wrong-key'), { timeoutMs: 2000 });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'auth');
    assert.match(result.message, /无效|权限/);
    assert.doesNotMatch(result.message, /wrong-key/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP 健康检查可使用 OAuth grant 组装鉴权头', async () => {
  let seenAuthorization;
  const { server, url } = await listen(async (req, res) => {
    seenAuthorization = req.headers.authorization;
    for await (const _chunk of req) {}
    res.writeHead(seenAuthorization === 'Bearer oauth-token' ? 200 : 401, { 'content-type': 'application/json' });
    res.end(seenAuthorization === 'Bearer oauth-token' ? JSON.stringify({
      jsonrpc: '2.0', id: 1,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'oauth', version: '1' } },
    }) : '');
  });
  try {
    const record = { ...bearerRecord(url, ''), auth: { mode: 'oauth', grantKey: 'grant-1' } };
    const result = await validateConnectionRecord(record, {
      timeoutMs: 2000,
      grants: new Map([['grant-1', { accessToken: 'oauth-token' }]]),
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(seenAuthorization, 'Bearer oauth-token');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('连接错误将 TLS reset 转为可操作的用户提示', () => {
  const cause = Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
  const error = new TypeError('fetch failed', { cause });
  const result = classifyConnectionError(error);
  assert.equal(result.kind, 'tls');
  assert.match(result.message, /专线|VPN|IP 白名单/);
});

test('连接错误将 DNS 解析失败转为可操作提示', () => {
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND nonexistent.invalid'), { code: 'ENOTFOUND' });
  const result = classifyConnectionError(new TypeError('fetch failed', { cause }));
  assert.equal(result.kind, 'dns');
  assert.match(result.message, /域名解析失败/);
});

test('代理连接/认证失败归类为代理问题，不误报为目标服务故障', () => {
  const auth = classifyConnectionError(new TypeError('fetch failed', {
    cause: Object.assign(new Error('Proxy CONNECT failed with HTTP 407'), { code: 'ERR_PROXY_CONNECT', statusCode: 407 }),
  }));
  assert.equal(auth.kind, 'proxy-policy');
  assert.equal(auth.code, 'ERR_PROXY_CONNECT');
  assert.match(auth.message, /代理/);
  assert.match(auth.message, /407/);

  const refused = classifyConnectionError(new TypeError('fetch failed', {
    cause: Object.assign(new Error('Proxy connection failed'), {
      code: 'ERR_PROXY_CONNECT',
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }),
    }),
  }));
  assert.equal(refused.kind, 'proxy-policy');
  assert.equal(refused.code, 'ERR_PROXY_CONNECT');
  assert.match(refused.message, /代理/);
  assert.doesNotMatch(refused.message, /目标服务拒绝连接/);

  const t = (message) => message;
  assert.match(failureAction(t, 'ERR_PROXY_CONNECT'), /代理/);
  assert.notEqual(failureAction(t, 'ERR_PROXY_CONNECT'), failureAction(t, 'network'));
});

test('stdio 启动错误区分命令缺失、退出码与启动超时', () => {
  const missing = classifyConnectionError(Object.assign(new Error('spawn uvx ENOENT'), { code: 'ENOENT' }), { transport: 'stdio' });
  assert.equal(missing.kind, 'process-not-found');
  assert.match(missing.message, /启动命令不存在/);

  const exited = classifyConnectionError(new Error('child process exited with code 7'), { transport: 'stdio' });
  assert.equal(exited.kind, 'process-exit');
  assert.equal(exited.exitCode, 7);
  assert.match(exited.message, /退出码 7/);

  const timeout = classifyConnectionError(Object.assign(new Error('startup timed out'), { code: 'ETIMEDOUT' }), { transport: 'stdio' });
  assert.equal(timeout.kind, 'timeout');
  assert.match(timeout.message, /启动或工具同步超时/);
});

test('stdio 健康检查交给 dsh-mcp-client 管理且不发 HTTP 请求', async () => {
  let fetched = false;
  const result = await validateConnectionRecord({
    ...bearerRecord(undefined, ''), transport: 'stdio', command: 'npx', args: ['server'], auth: undefined,
  }, { fetchImpl: async () => { fetched = true; throw new Error('不应调用'); } });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'managed');
  assert.equal(fetched, false);
});
