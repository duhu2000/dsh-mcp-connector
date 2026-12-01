import { spawn } from 'node:child_process';
import { MCP_PROTOCOL_VERSION } from './constants.js';
import { buildEntryConfig } from './mcp-provision.js';

const MAX_OUTPUT = 2 * 1024 * 1024;

// Use the same startup guard as the Host. Closing its stdin tears down the
// temporary server tree without creating a Loader entry or discovering tools.
export async function probeImportedStdio(record, timeoutMs) {
  const deadline = Math.max(100, Math.min(2_147_480_000, Math.trunc(timeoutMs) || 15_000));
  const config = buildEntryConfig(record, new Map(), { startupRequestTimeoutMs: deadline });
  return new Promise((resolve) => {
    let result;
    let cleanup;
    let buffer = '';
    let bytes = 0;
    const child = spawn(config.command, config.args, {
      cwd: config.cwd,
      env: { ...process.env, ...config.env },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => finish('timeout'), deadline);

    function finish(kind) {
      if (result) return;
      result = kind;
      clearTimeout(timer);
      child.stdin.end();
      cleanup = setTimeout(() => child.kill(), 3000);
    }

    child.once('error', () => finish('startup'));
    child.stdin.on('error', () => finish('startup'));
    child.once('close', () => {
      clearTimeout(timer);
      clearTimeout(cleanup);
      resolve(result ?? 'startup');
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (result) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_OUTPUT) { finish('protocol'); return; }
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.id !== 1 || message.method) continue;
        const valid = message.jsonrpc === '2.0' && !message.error
          && typeof message.result?.protocolVersion === 'string'
          && message.result?.capabilities && message.result?.serverInfo;
        finish(valid ? 'connected' : 'protocol');
        return;
      }
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'dsh-mcp-connector', version: '1.0' } },
    })}\n`);
  });
}
