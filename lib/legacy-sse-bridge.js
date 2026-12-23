/** Bundled host adapter. URL and credentials are environment-only, never argv/logs. */
import { EnvHttpProxyAgent, fetch } from 'undici';
import { LegacySseSession } from './legacy-sse.js';
import { publicFetch } from './public-egress.js';

const dispatcher = new EnvHttpProxyAgent();
let session;
let stopping = false;
function egressCode(error) {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    if (typeof current.code === 'string' && current.code.startsWith('EGRESS_')) return current.code;
    current = current.cause;
  }
  return '';
}
function stop(failed = false, error) {
  if (stopping) return;
  stopping = true;
  session?.close();
  if (failed) {
    const code = egressCode(error);
    process.stderr.write(code
      ? `Legacy SSE connection blocked by egress policy (${code}); no automatic retry.\n`
      : 'Legacy SSE connection failed; no automatic retry. Check endpoint, credentials and network.\n');
  }
  void dispatcher.destroy().finally(() => process.exit(failed ? 1 : 0));
}
try {
  const config = JSON.parse(process.env.DSH_LEGACY_SSE_CONFIG ?? '{}');
  delete process.env.DSH_LEGACY_SSE_CONFIG;
  const localFetch = (url, options) => fetch(url, { ...options, dispatcher });
  session = new LegacySseSession(config.url, {
    headers: config.headers,
    // 远端来源：公网地址绑定 + 无法验证的代理直接拒绝；本机来源：保持原代理行为。
    fetchImpl: config.requirePublicEgress === true ? publicFetch : localFetch,
    onmessage: message => process.stdout.write(JSON.stringify(message) + '\n'),
    onerror: (error) => stop(true, error),
  });
} catch { stop(true); }

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) { stop(true); return; }
  let end;
  while ((end = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    try {
      const message = JSON.parse(line);
      if (message?.jsonrpc !== '2.0') throw new Error('Invalid JSON-RPC');
      // Do not wait for a reply: server requests, notifications and cancellation must flow both ways.
      void session.send(message).catch(() => stop(true));
    } catch { stop(true); return; }
  }
});
process.stdin.on('end', () => stop());
process.on('SIGTERM', () => stop());
process.on('SIGINT', () => stop());
