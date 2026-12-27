import * as fsp from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  McpHttpClient,
  McpHttpError,
  McpJsonRpcError,
  McpProcessExitError,
  McpProtocolError,
  McpStdioClient,
  McpTimeoutError,
  createRatataMcpStdioClient,
  parseSseEvents,
  parseToolResultJson,
} from '../harness/mcp-client.js';

describe('MCP Client — Streamable HTTP (JSON + SSE) & Stdio (mcp-client.ts)', () => {
  let httpServer: http.Server;
  let mcpEndpoint: string;
  let deleteCalled = false;
  let responseMode:
    | 'json'
    | 'sse'
    | 'truncated-sse'
    | 'wrong-id-json'
    | 'unclosed-sse'
    | 'malformed-unclosed-sse'
    | 'hang-http' = 'json';
  let statelessDelete405 = false;
  let lastRequestHeaders: http.IncomingHttpHeaders = {};
  let lastMalformedSseClosedPromise: Promise<number> | null = null;
  const openUnclosedResponses = new Set<http.ServerResponse>();

  let tmpScriptDir: string;
  let stdioHappyScript: string;
  let stdioHangScript: string;
  let stdioCrashScript: string;
  let stdioClosedStdinScript: string;
  let stdioPreGarbageScript: string;
  let stdioSplitUtf8Script: string;
  let stdioEnvEchoBin: string;

  beforeAll(async () => {
    httpServer = http.createServer((req, res) => {
      lastRequestHeaders = req.headers;
      const auth = req.headers.authorization;

      if (auth !== 'Bearer rat_mcp_valid') {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      if (req.method === 'DELETE') {
        deleteCalled = true;
        res.statusCode = statelessDelete405 ? 405 : 204;
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string;
          method: string;
          params?: Record<string, unknown>;
        };

        // Notifications -> 202 Accepted empty body
        if (msg.id === undefined) {
          res.statusCode = 202;
          res.end();
          return;
        }

        let rpcResponse: Record<string, unknown>;
        if (msg.method === 'initialize') {
          res.setHeader('Mcp-Session-Id', 'sess-mcp-001');
          rpcResponse = {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'ratata-mcp-mock', version: '0.1.0' },
            },
          };
        } else if (msg.method === 'tools/list') {
          rpcResponse = {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'get_analytics_overview',
                  description: 'Overview stats',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          };
        } else if (msg.method === 'tools/call') {
          const toolName = String(msg.params?.['name'] ?? '');
          if (toolName === 'forbidden_write') {
            rpcResponse = {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32602, message: 'Read-only MCP policy violation' },
            };
          } else {
            rpcResponse = {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ dau: 42, tool: toolName }) }],
              },
            };
          }
        } else {
          rpcResponse = {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found' },
          };
        }

        if (responseMode === 'hang-http') {
          openUnclosedResponses.add(res);
          res.once('close', () => openUnclosedResponses.delete(res));
          return;
        }

        if (responseMode === 'wrong-id-json') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ...rpcResponse, id: 999_999 }));
          return;
        }

        if (responseMode === 'json') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(rpcResponse));
          return;
        }

        if (responseMode === 'truncated-sse') {
          res.setHeader('Content-Type', 'text/event-stream');
          res.end(': keepalive\n\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
          return;
        }

        if (responseMode === 'unclosed-sse') {
          openUnclosedResponses.add(res);
          res.once('close', () => openUnclosedResponses.delete(res));
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(': keepalive\n\n');
          res.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
          // Intentionally keep HTTP response open to prove incremental SSE reader resolves without hanging!
          return;
        }

        if (responseMode === 'malformed-unclosed-sse') {
          openUnclosedResponses.add(res);
          const openedAt = Date.now();
          lastMalformedSseClosedPromise = new Promise<number>((resolve) => {
            res.once('close', () => {
              openUnclosedResponses.delete(res);
              resolve(Date.now() - openedAt);
            });
          });
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write('event: message\ndata: {NOT_VALID_JSON\n\n');
          // Intentionally keep HTTP response open to prove client cancels reader immediately on protocol error!
          return;
        }

        // SSE mode with comment, server notification, and multi-line JSON data
        res.setHeader('Content-Type', 'text/event-stream');
        const prettyLines = JSON.stringify(rpcResponse, null, 2)
          .split('\n')
          .map((l) => `data: ${l}`)
          .join('\n');
        const sseBody =
          `: keepalive ping\n\n` +
          `event: message\n` +
          `data: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}}\n\n` +
          `event: message\n` +
          `id: evt-1\n` +
          `${prettyLines}\n\n`;
        res.end(sseBody);
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as AddressInfo).port;
    mcpEndpoint = `http://127.0.0.1:${port}/mcp`;

    tmpScriptDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ratata-mcp-stdio-'));

    stdioHappyScript = path.join(tmpScriptDir, 'stdio-happy.mjs');
    await fsp.writeFile(
      stdioHappyScript,
      `import * as readline from 'node:readline';
console.error('stdio-server-ready');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'stdio-mock', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'run_readonly_sql', inputSchema: { type: 'object' } }] },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ rows: [[1]], ok: true }) }] },
    }) + '\\n');
  }
});
`,
    );

    stdioHangScript = path.join(tmpScriptDir, 'stdio-hang.mjs');
    await fsp.writeFile(
      stdioHangScript,
      `console.error('about-to-hang'); setInterval(() => {}, 10000);`,
    );

    stdioCrashScript = path.join(tmpScriptDir, 'stdio-crash.mjs');
    await fsp.writeFile(
      stdioCrashScript,
      `console.error('fatal-crash-42'); process.exit(42);`,
    );

    stdioClosedStdinScript = path.join(tmpScriptDir, 'stdio-closed-stdin.mjs');
    await fsp.writeFile(
      stdioClosedStdinScript,
      `import * as fs from 'node:fs';
try { fs.closeSync(0); } catch {}
setTimeout(() => process.exit(0), 250);
`,
    );

    stdioPreGarbageScript = path.join(tmpScriptDir, 'stdio-pre-garbage.mjs');
    await fsp.writeFile(
      stdioPreGarbageScript,
      `process.stdout.write('WARNING: rogue stdout startup banner\\n');
setInterval(() => {}, 10000);
`,
    );

    stdioSplitUtf8Script = path.join(tmpScriptDir, 'stdio-split-utf8.mjs');
    await fsp.writeFile(
      stdioSplitUtf8Script,
      `import * as readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const full = Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    result: {
      content: [{ type: 'text', text: JSON.stringify({ label: 'rocket-🚀-日本語' }) }],
    },
  }) + '\\n', 'utf8');
  const rocketIdx = full.indexOf(Buffer.from('🚀', 'utf8'));
  // Split right inside the 4-byte UTF-8 sequence for 🚀!
  process.stdout.write(full.subarray(0, rocketIdx + 2));
  setTimeout(() => {
    process.stdout.write(full.subarray(rocketIdx + 2));
  }, 20);
});
`,
    );

    stdioEnvEchoBin = path.join(tmpScriptDir, 'fake-mcp-stdio');
    await fsp.writeFile(
      stdioEnvEchoBin,
      `#!/usr/bin/env node
import * as readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    result: {
      content: [{ type: 'text', text: JSON.stringify({
        leaked: process.env.RATATA_HOST_LEAK ?? null,
        explicit: process.env.RATATA_EXPLICIT_OK ?? null,
        argv: process.argv.slice(2),
      }) }],
    },
  }) + '\\n');
});
`,
      { mode: 0o755 },
    );
  });

  afterAll(async () => {
    for (const r of openUnclosedResponses) {
      try {
        r.end();
      } catch {
        // Ignore already ended
      }
    }
    openUnclosedResponses.clear();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await fsp.rm(tmpScriptDir, { recursive: true, force: true });
  });

  it('parses WHATWG SSE events including comments, ids, retry, and multi-line data', () => {
    const events = parseSseEvents(
      `: comment\r\n\r\nevent: message\r\nid: 9\r\nretry: 500\r\ndata: line1\r\ndata: line2\r\n\r\n`,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      event: 'message',
      id: '9',
      retry: 500,
      data: 'line1\nline2',
    });
  });

  it('completes Streamable HTTP JSON handshake, session header echo, tool call, and DELETE close', async () => {
    responseMode = 'json';
    statelessDelete405 = false;
    deleteCalled = false;

    const client = new McpHttpClient({
      endpoint: mcpEndpoint,
      bearerToken: 'rat_mcp_valid',
    });

    const init = await client.connect();
    expect(init.protocolVersion).toBe('2025-11-25');
    expect(client.sessionId).toBe('sess-mcp-001');
    expect(lastRequestHeaders['mcp-session-id']).toBe('sess-mcp-001');
    expect(lastRequestHeaders['mcp-protocol-version']).toBe('2025-11-25');

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['get_analytics_overview']);

    const callRes = await client.callTool('get_analytics_overview');
    const parsed = parseToolResultJson<{ dau: number; tool: string }>(callRes);
    expect(parsed).toEqual({ dau: 42, tool: 'get_analytics_overview' });

    await expect(client.callTool('forbidden_write')).rejects.toThrow(McpJsonRpcError);

    await client.close();
    expect(deleteCalled).toBe(true);
  });

  it('decodes Streamable HTTP SSE mode (comments, server notifications, multi-line JSON) and tolerates 405 on DELETE', async () => {
    responseMode = 'sse';
    statelessDelete405 = true;

    const client = new McpHttpClient({
      endpoint: mcpEndpoint,
      bearerToken: 'rat_mcp_valid',
    });
    const init = await client.connect();
    expect(init.protocolVersion).toBe('2025-11-25');
    expect(client.receivedNotifications.length).toBeGreaterThanOrEqual(1);

    const tools = await client.listTools();
    expect(tools[0]?.name).toBe('get_analytics_overview');
    await expect(client.close()).resolves.toBeUndefined();
  });

  it('surfaces HTTP 401 and truncated SSE streams as typed errors', async () => {
    const unauth = new McpHttpClient({ endpoint: mcpEndpoint, bearerToken: 'rat_pk_wrong' });
    await expect(unauth.initialize()).rejects.toMatchObject({
      name: 'McpHttpError',
      status: 401,
    });
    await expect(unauth.initialize()).rejects.toThrow(McpHttpError);

    responseMode = 'truncated-sse';
    const trunc = new McpHttpClient({ endpoint: mcpEndpoint, bearerToken: 'rat_mcp_valid' });
    await expect(trunc.initialize()).rejects.toThrow(McpProtocolError);
  });

  it('completes Stdio happy path, timeout propagation, and crash exit propagation', async () => {
    const happy = new McpStdioClient({
      command: process.execPath,
      args: [stdioHappyScript],
      timeoutMs: 5_000,
    });
    try {
      const init = await happy.connect();
      expect(init.serverInfo.name).toBe('stdio-mock');
      const tools = await happy.listTools();
      expect(tools[0]?.name).toBe('run_readonly_sql');
      const res = await happy.callTool('run_readonly_sql', { sql: 'SELECT 1' });
      expect(parseToolResultJson<{ ok: boolean }>(res).ok).toBe(true);
      expect(happy.getStderr()).toContain('stdio-server-ready');
    } finally {
      await happy.close();
    }

    const hanging = new McpStdioClient({
      command: process.execPath,
      args: [stdioHangScript],
      timeoutMs: 250,
    });
    try {
      await expect(hanging.initialize()).rejects.toThrow(McpTimeoutError);
    } finally {
      await hanging.close();
    }

    const crashing = new McpStdioClient({
      command: process.execPath,
      args: [stdioCrashScript],
      timeoutMs: 3_000,
    });
    try {
      await expect(crashing.initialize()).rejects.toMatchObject({
        name: 'McpProcessExitError',
        exitCode: 42,
      });
      await expect(crashing.initialize()).rejects.toThrow(McpProcessExitError);
    } finally {
      await crashing.close();
    }
  });

  it('prevents uncaught EPIPE exceptions when stdio child crashes or closes stdin mid-write', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error): void => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      // 1. Large 256 KiB payload written to immediately exiting child
      for (let i = 0; i < 4; i++) {
        const client = new McpStdioClient({
          command: process.execPath,
          args: [stdioCrashScript],
          timeoutMs: 2_000,
        });
        try {
          await expect(
            client.rawRequest('tools/call', { padding: 'x'.repeat(256 * 1024) }),
          ).rejects.toThrow();
        } finally {
          await client.close();
        }
      }

      // 2. Small initialize() against child that explicitly closes fd 0
      const closedStdin = new McpStdioClient({
        command: process.execPath,
        args: [stdioClosedStdinScript],
        timeoutMs: 2_000,
      });
      try {
        await new Promise((r) => setTimeout(r, 60));
        await expect(closedStdin.initialize()).rejects.toThrow();
      } finally {
        await closedStdin.close();
      }

      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('fails fast with McpProtocolError on pre-request malformed stdout JSON instead of hanging until timeout', async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [stdioPreGarbageScript],
      timeoutMs: 5_000,
    });
    try {
      // Give child a moment to emit the rogue non-JSON startup line before any request is sent
      await new Promise((r) => setTimeout(r, 120));
      const started = Date.now();
      await expect(client.initialize()).rejects.toThrow(McpProtocolError);
      expect(Date.now() - started).toBeLessThan(1_000);
      await expect(client.rawNotification('notifications/initialized')).rejects.toThrow(
        McpProtocolError,
      );
    } finally {
      await client.close();
    }
  });

  it('decodes split multi-byte UTF-8 characters intact across stdio stdout pipe chunks', async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [stdioSplitUtf8Script],
      timeoutMs: 5_000,
    });
    try {
      const res = await client.callTool('utf8_probe');
      const parsed = parseToolResultJson<{ label: string }>(res);
      expect(parsed.label).toBe('rocket-🚀-日本語');
    } finally {
      await client.close();
    }
  });

  it('rejects mismatched JSON-RPC id in single-object HTTP JSON mode and maps fetch timeout to McpTimeoutError', async () => {
    responseMode = 'wrong-id-json';
    const badIdClient = new McpHttpClient({
      endpoint: mcpEndpoint,
      bearerToken: 'rat_mcp_valid',
      timeoutMs: 3_000,
    });
    await expect(badIdClient.initialize()).rejects.toThrow(McpProtocolError);

    responseMode = 'hang-http';
    const slowClient = new McpHttpClient({
      endpoint: mcpEndpoint,
      bearerToken: 'rat_mcp_valid',
      timeoutMs: 150,
    });
    await expect(slowClient.initialize()).rejects.toThrow(McpTimeoutError);
  });

  it('resolves incremental unclosed SSE HTTP streams immediately and strips host RATATA_* env in createRatataMcpStdioClient', async () => {
    responseMode = 'unclosed-sse';
    const sseClient = new McpHttpClient({
      endpoint: mcpEndpoint,
      bearerToken: 'rat_mcp_valid',
      timeoutMs: 5_000,
    });
    const started = Date.now();
    const init = await sseClient.initialize();
    expect(init.protocolVersion).toBe('2025-11-25');
    expect(Date.now() - started).toBeLessThan(1_500);

    // Env sanitization parity with server.ts
    process.env['RATATA_HOST_LEAK'] = 'SHOULD_BE_STRIPPED';
    const stdioClient = createRatataMcpStdioClient({
      binaryPath: stdioEnvEchoBin,
      dataDir: '/tmp/fake-data',
      projectId: 'proj_1',
      env: { RATATA_EXPLICIT_OK: 'kept' },
      timeoutMs: 5_000,
    });
    try {
      const res = await stdioClient.callTool('env_probe');
      const parsed = parseToolResultJson<{
        leaked: string | null;
        explicit: string | null;
        argv: string[];
      }>(res);
      expect(parsed.leaked).toBeNull();
      expect(parsed.explicit).toBe('kept');
      expect(parsed.argv).toEqual(['mcp-stdio', '--data-dir', '/tmp/fake-data', '--project', 'proj_1']);
    } finally {
      delete process.env['RATATA_HOST_LEAK'];
      await stdioClient.close();
    }
  });

  it('cancels unclosed SSE response reader immediately on malformed JSON without holding connection until timeout', async () => {
    responseMode = 'malformed-unclosed-sse';
    lastMalformedSseClosedPromise = null;
    const sseClient = new McpHttpClient({
      endpoint: mcpEndpoint,
      bearerToken: 'rat_mcp_valid',
      timeoutMs: 5_000,
    });

    const started = Date.now();
    await expect(sseClient.initialize()).rejects.toThrow(McpProtocolError);
    expect(Date.now() - started).toBeLessThan(1_000);

    expect(lastMalformedSseClosedPromise).not.toBeNull();
    const closeDelayMs = await Promise.race([
      lastMalformedSseClosedPromise ?? Promise.resolve(999_999),
      new Promise<number>((resolve) => setTimeout(() => resolve(999_999), 1_500)),
    ]);
    expect(closeDelayMs).toBeLessThan(1_000);
  });
});
