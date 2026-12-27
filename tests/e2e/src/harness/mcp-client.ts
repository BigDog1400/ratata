import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { registerSyncCleanup } from './signal-cleanup.js';

export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25';

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse<T = unknown> {
  readonly jsonrpc: '2.0';
  readonly id: number | string | null;
  readonly result?: T;
  readonly error?: JsonRpcErrorObject;
}

export interface McpClientInfo {
  readonly name: string;
  readonly version: string;
}

export interface McpInitializeResult {
  readonly protocolVersion: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly instructions?: string;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: Readonly<Record<string, unknown>>;
}

export interface McpToolContentItem {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
  readonly [key: string]: unknown;
}

export interface McpToolCallResult {
  readonly content: readonly McpToolContentItem[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface SseEvent {
  readonly event?: string;
  readonly id?: string;
  readonly retry?: number;
  readonly data: string;
}

export interface McpClient {
  readonly transport: 'http' | 'stdio';
  readonly protocolVersion: string | null;
  readonly receivedNotifications: readonly JsonRpcNotification[];

  initialize(
    clientInfo?: McpClientInfo,
    requestedProtocolVersion?: string,
  ): Promise<McpInitializeResult>;
  sendInitializedNotification(): Promise<void>;
  connect(
    clientInfo?: McpClientInfo,
    requestedProtocolVersion?: string,
  ): Promise<McpInitializeResult>;
  listTools(cursor?: string): Promise<McpToolDefinition[]>;
  callTool(name: string, args?: Readonly<Record<string, unknown>>): Promise<McpToolCallResult>;
  rawRequest<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<JsonRpcResponse<T>>;
  rawNotification(method: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  close(): Promise<void>;
}

export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpError';
  }
}

export class McpHttpError extends McpError {
  readonly status: number;
  readonly statusText: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    message: string,
    status: number,
    statusText: string,
    body: string,
    headers: Readonly<Record<string, string>>,
  ) {
    super(message);
    this.name = 'McpHttpError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.headers = headers;
  }
}

export class McpJsonRpcError extends McpError {
  readonly rpcError: JsonRpcErrorObject;
  readonly method: string;

  constructor(rpcError: JsonRpcErrorObject, method: string) {
    super(`MCP JSON-RPC error on "${method}" (code=${rpcError.code}): ${rpcError.message}`);
    this.name = 'McpJsonRpcError';
    this.rpcError = rpcError;
    this.method = method;
  }
}

export class McpProtocolError extends McpError {
  constructor(message: string) {
    super(message);
    this.name = 'McpProtocolError';
  }
}

export class McpTimeoutError extends McpError {
  readonly stderr?: string;

  constructor(message: string, stderr?: string) {
    super(message);
    this.name = 'McpTimeoutError';
    this.stderr = stderr;
  }
}

export class McpProcessExitError extends McpError {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(
    message: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ) {
    super(message);
    this.name = 'McpProcessExitError';
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderr = stderr;
  }
}

function parseSingleSseBlock(block: string): SseEvent | undefined {
  if (block === '') return undefined;
  const lines = block.split('\n');
  let eventName: string | undefined;
  let id: string | undefined;
  let retry: number | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line === '' || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'event') {
      eventName = value;
    } else if (field === 'id') {
      id = value;
    } else if (field === 'retry') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed)) {
        retry = parsed;
      }
    }
  }

  if (dataLines.length === 0) {
    return undefined;
  }
  return {
    event: eventName,
    id,
    retry,
    data: dataLines.join('\n'),
  };
}

export function parseSseEvents(rawText: string): SseEvent[] {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split('\n\n');
  const events: SseEvent[] = [];

  for (const block of blocks) {
    const parsed = parseSingleSseBlock(block);
    if (parsed !== undefined) {
      events.push(parsed);
    }
  }

  return events;
}

function isTimeoutAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function isJsonRpcNotification(msg: unknown): msg is JsonRpcNotification {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    (msg as Record<string, unknown>)['jsonrpc'] === '2.0' &&
    typeof (msg as Record<string, unknown>)['method'] === 'string' &&
    !('id' in (msg as Record<string, unknown>))
  );
}

function isJsonRpcResponse(msg: unknown): msg is JsonRpcResponse {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    (msg as Record<string, unknown>)['jsonrpc'] === '2.0' &&
    'id' in (msg as Record<string, unknown>)
  );
}

// =============================================================================
// Streamable HTTP MCP Client (POST/GET/DELETE /mcp, JSON + SSE)
// =============================================================================

export interface McpHttpClientOptions {
  readonly endpoint: string;
  readonly bearerToken?: string;
  readonly protocolVersion?: string;
  readonly timeoutMs?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface McpHttpResponseMeta {
  readonly status: number;
  readonly contentType: string;
  readonly sessionId: string | null;
  readonly headers: Readonly<Record<string, string>>;
}

export class McpHttpClient implements McpClient {
  readonly transport = 'http' as const;
  private readonly endpoint: string;
  private readonly bearerToken?: string;
  private readonly defaultProtocolVersion: string;
  private readonly timeoutMs: number;
  private readonly extraHeaders?: Readonly<Record<string, string>>;
  private readonly notifications: JsonRpcNotification[] = [];

  private nextId = 1;
  private currentSessionId: string | null = null;
  private negotiatedProtocolVersion: string | null = null;
  private lastResponseMeta: McpHttpResponseMeta | null = null;
  private closed = false;

  constructor(options: McpHttpClientOptions) {
    this.endpoint = options.endpoint;
    this.bearerToken = options.bearerToken;
    this.defaultProtocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.extraHeaders = options.extraHeaders;
  }

  get protocolVersion(): string | null {
    return this.negotiatedProtocolVersion;
  }

  get sessionId(): string | null {
    return this.currentSessionId;
  }

  get receivedNotifications(): readonly JsonRpcNotification[] {
    return this.notifications;
  }

  getLastResponseMeta(): McpHttpResponseMeta | null {
    return this.lastResponseMeta;
  }

  private buildHeaders(
    overrideHeaders?: Readonly<Record<string, string>>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.bearerToken !== undefined) {
      headers['Authorization'] = `Bearer ${this.bearerToken}`;
    }
    if (this.currentSessionId !== null) {
      headers['Mcp-Session-Id'] = this.currentSessionId;
    }
    if (this.negotiatedProtocolVersion !== null) {
      headers['MCP-Protocol-Version'] = this.negotiatedProtocolVersion;
    }
    if (this.extraHeaders !== undefined) {
      Object.assign(headers, this.extraHeaders);
    }
    if (overrideHeaders !== undefined) {
      Object.assign(headers, overrideHeaders);
    }
    return headers;
  }

  async rawHttpPost(
    rawBody: string,
    overrideHeaders?: Readonly<Record<string, string>>,
  ): Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: this.buildHeaders(overrideHeaders),
      body: rawBody,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = await res.text();
    const hdrs = headersToRecord(res.headers);
    const sid = res.headers.get('mcp-session-id');
    if (sid !== null && sid !== '') {
      this.currentSessionId = sid;
    }
    this.lastResponseMeta = {
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      sessionId: sid,
      headers: hdrs,
    };
    return { status: res.status, headers: hdrs, body };
  }

  async openGetSseStream(opts?: {
    readonly lastEventId?: string;
    readonly signal?: AbortSignal;
  }): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    if (this.bearerToken !== undefined) {
      headers['Authorization'] = `Bearer ${this.bearerToken}`;
    }
    if (this.currentSessionId !== null) {
      headers['Mcp-Session-Id'] = this.currentSessionId;
    }
    if (this.negotiatedProtocolVersion !== null) {
      headers['MCP-Protocol-Version'] = this.negotiatedProtocolVersion;
    }
    if (opts?.lastEventId !== undefined) {
      headers['Last-Event-ID'] = opts.lastEventId;
    }
    return fetch(this.endpoint, {
      method: 'GET',
      headers,
      signal: opts?.signal ?? AbortSignal.timeout(this.timeoutMs),
    });
  }

  async rawRequest<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<JsonRpcResponse<T>> {
    const id = this.nextId++;
    const payload: JsonRpcRequest =
      params !== undefined
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', id, method };

    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isTimeoutAbortError(err)) {
        throw new McpTimeoutError(
          `MCP HTTP request "${method}" (id=${id}) timed out after ${this.timeoutMs} ms`,
        );
      }
      throw err;
    }

    const hdrs = headersToRecord(res.headers);
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const sid = res.headers.get('mcp-session-id');
    if (sid !== null && sid !== '') {
      this.currentSessionId = sid;
    }
    this.lastResponseMeta = {
      status: res.status,
      contentType,
      sessionId: sid,
      headers: hdrs,
    };

    if (!res.ok) {
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        if (isTimeoutAbortError(err)) {
          throw new McpTimeoutError(
            `MCP HTTP error body read for "${method}" timed out after ${this.timeoutMs} ms`,
          );
        }
        throw err;
      }
      throw new McpHttpError(
        `MCP HTTP ${res.status} ${res.statusText} on "${method}": ${text.slice(0, 400)}`,
        res.status,
        res.statusText,
        text,
        hdrs,
      );
    }

    if (contentType.includes('application/json')) {
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        if (isTimeoutAbortError(err)) {
          throw new McpTimeoutError(
            `MCP HTTP JSON body read for "${method}" timed out after ${this.timeoutMs} ms`,
          );
        }
        throw err;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new McpProtocolError(`MCP HTTP JSON parse error on "${method}": ${text.slice(0, 200)}`);
      }

      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isJsonRpcNotification(item)) {
            this.notifications.push(item);
          } else if (
            isJsonRpcResponse(item) &&
            (item.id === id || (item.id === null && item.error !== undefined))
          ) {
            return item as JsonRpcResponse<T>;
          }
        }
        throw new McpProtocolError(`MCP JSON batch response missing matching id=${id}`);
      }

      if (!isJsonRpcResponse(parsed)) {
        throw new McpProtocolError(`Invalid JSON-RPC 2.0 response on "${method}"`);
      }
      if (parsed.id !== id && !(parsed.id === null && parsed.error !== undefined)) {
        throw new McpProtocolError(
          `MCP JSON-RPC response id mismatch on "${method}": expected id=${id}, got id=${String(parsed.id)}`,
        );
      }
      return parsed as JsonRpcResponse<T>;
    }

    if (contentType.includes('text/event-stream')) {
      return this.readMatchingSseResponse<T>(res, id, method);
    }

    await res.body?.cancel().catch(() => undefined);
    throw new McpProtocolError(
      `Unsupported MCP HTTP Content-Type "${contentType}" on "${method}"`,
    );
  }

  private processSseEventBlock<T>(
    block: string,
    expectedId: number,
  ): JsonRpcResponse<T> | undefined {
    const ev = parseSingleSseBlock(block);
    if (ev === undefined) {
      return undefined;
    }
    const trimmed = ev.data.trim();
    if (trimmed === '') {
      return undefined;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      throw new McpProtocolError(`Invalid JSON inside SSE event data: ${trimmed.slice(0, 200)}`);
    }
    if (isJsonRpcNotification(msg)) {
      this.notifications.push(msg);
      return undefined;
    }
    if (
      isJsonRpcResponse(msg) &&
      (msg.id === expectedId || (msg.id === null && msg.error !== undefined))
    ) {
      return msg as JsonRpcResponse<T>;
    }
    return undefined;
  }

  private async readMatchingSseResponse<T>(
    res: Response,
    expectedId: number,
    method: string,
  ): Promise<JsonRpcResponse<T>> {
    if (res.body === null) {
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        if (isTimeoutAbortError(err)) {
          throw new McpTimeoutError(
            `MCP HTTP SSE read for "${method}" timed out after ${this.timeoutMs} ms`,
          );
        }
        throw err;
      }
      const sseEvents = parseSseEvents(text);
      for (const ev of sseEvents) {
        const trimmed = ev.data.trim();
        if (trimmed === '') continue;
        let msg: unknown;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          throw new McpProtocolError(`Invalid JSON inside SSE event data: ${trimmed.slice(0, 200)}`);
        }
        if (isJsonRpcNotification(msg)) {
          this.notifications.push(msg);
        } else if (
          isJsonRpcResponse(msg) &&
          (msg.id === expectedId || (msg.id === null && msg.error !== undefined))
        ) {
          return msg as JsonRpcResponse<T>;
        }
      }
      throw new McpProtocolError(
        `MCP SSE stream ended without a JSON-RPC response matching id=${expectedId}`,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let trailingCr = false;
    let streamFinished = false;

    const appendNormalized = (chunkText: string): void => {
      let text = chunkText;
      if (trailingCr) {
        trailingCr = false;
        if (text.startsWith('\n')) {
          text = text.slice(1);
        }
        buffer += '\n';
      }
      if (text.endsWith('\r')) {
        trailingCr = true;
        text = text.slice(0, -1);
      }
      buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    };

    try {
      while (true) {
        let step: Awaited<ReturnType<typeof reader.read>>;
        try {
          step = await reader.read();
        } catch (err) {
          if (isTimeoutAbortError(err)) {
            throw new McpTimeoutError(
              `MCP HTTP SSE stream for "${method}" (id=${expectedId}) timed out after ${this.timeoutMs} ms`,
            );
          }
          throw err;
        }

        if (step.done) {
          streamFinished = true;
        }

        if (step.value !== undefined) {
          appendNormalized(decoder.decode(step.value, { stream: !step.done }));
        } else if (step.done) {
          appendNormalized(decoder.decode());
        }

        let sepIdx: number;
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          const matched = this.processSseEventBlock<T>(block, expectedId);
          if (matched !== undefined) {
            streamFinished = true;
            await reader.cancel().catch(() => undefined);
            return matched;
          }
        }

        if (step.done) {
          if (trailingCr) {
            buffer += '\n';
            trailingCr = false;
          }
          if (buffer.trim() !== '') {
            const matched = this.processSseEventBlock<T>(buffer, expectedId);
            if (matched !== undefined) {
              return matched;
            }
          }
          break;
        }
      }
    } finally {
      if (!streamFinished) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }

    throw new McpProtocolError(
      `MCP SSE stream ended without a JSON-RPC response matching id=${expectedId}`,
    );
  }

  async rawNotification(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const payload: JsonRpcNotification =
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };

    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isTimeoutAbortError(err)) {
        throw new McpTimeoutError(
          `MCP HTTP notification "${method}" timed out after ${this.timeoutMs} ms`,
        );
      }
      throw err;
    }

    const hdrs = headersToRecord(res.headers);
    const sid = res.headers.get('mcp-session-id');
    if (sid !== null && sid !== '') {
      this.currentSessionId = sid;
    }
    this.lastResponseMeta = {
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      sessionId: sid,
      headers: hdrs,
    };

    let body: string;
    try {
      body = await res.text();
    } catch (err) {
      if (isTimeoutAbortError(err)) {
        throw new McpTimeoutError(
          `MCP HTTP notification "${method}" body read timed out after ${this.timeoutMs} ms`,
        );
      }
      throw err;
    }
    if (res.status !== 200 && res.status !== 202 && res.status !== 204) {
      throw new McpHttpError(
        `MCP HTTP notification "${method}" failed with status ${res.status}: ${body.slice(0, 400)}`,
        res.status,
        res.statusText,
        body,
        hdrs,
      );
    }
  }

  async initialize(
    clientInfo: McpClientInfo = { name: 'ratata-e2e', version: '1.0.0' },
    requestedProtocolVersion?: string,
  ): Promise<McpInitializeResult> {
    const resp = await this.rawRequest<McpInitializeResult>('initialize', {
      protocolVersion: requestedProtocolVersion ?? this.defaultProtocolVersion,
      capabilities: {},
      clientInfo,
    });
    if (resp.error !== undefined) {
      throw new McpJsonRpcError(resp.error, 'initialize');
    }
    if (resp.result === undefined) {
      throw new McpProtocolError('MCP initialize response missing result');
    }
    this.negotiatedProtocolVersion = resp.result.protocolVersion;
    return resp.result;
  }

  async sendInitializedNotification(): Promise<void> {
    await this.rawNotification('notifications/initialized');
  }

  async connect(
    clientInfo?: McpClientInfo,
    requestedProtocolVersion?: string,
  ): Promise<McpInitializeResult> {
    const init = await this.initialize(clientInfo, requestedProtocolVersion);
    await this.sendInitializedNotification();
    return init;
  }

  async listTools(cursor?: string): Promise<McpToolDefinition[]> {
    const resp = await this.rawRequest<{ readonly tools: McpToolDefinition[] }>(
      'tools/list',
      cursor !== undefined ? { cursor } : {},
    );
    if (resp.error !== undefined) {
      throw new McpJsonRpcError(resp.error, 'tools/list');
    }
    if (resp.result === undefined || !Array.isArray(resp.result.tools)) {
      throw new McpProtocolError('MCP tools/list response missing tools array');
    }
    return resp.result.tools;
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>> = {},
  ): Promise<McpToolCallResult> {
    const resp = await this.rawRequest<McpToolCallResult>('tools/call', {
      name,
      arguments: args,
    });
    if (resp.error !== undefined) {
      throw new McpJsonRpcError(resp.error, `tools/call:${name}`);
    }
    if (resp.result === undefined) {
      throw new McpProtocolError(`MCP tools/call "${name}" response missing result`);
    }
    return resp.result;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.currentSessionId === null) {
      return;
    }
    const headers: Record<string, string> = {
      'Mcp-Session-Id': this.currentSessionId,
    };
    if (this.bearerToken !== undefined) {
      headers['Authorization'] = `Bearer ${this.bearerToken}`;
    }
    if (this.negotiatedProtocolVersion !== null) {
      headers['MCP-Protocol-Version'] = this.negotiatedProtocolVersion;
    }
    try {
      const res = await fetch(this.endpoint, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(Math.min(5_000, this.timeoutMs)),
      });
      await res.text();
      // Stateless servers return 405 Method Not Allowed; expired sessions return 404.
      if (!res.ok && res.status !== 404 && res.status !== 405) {
        throw new McpHttpError(
          `Unexpected HTTP ${res.status} on DELETE /mcp`,
          res.status,
          res.statusText,
          '',
          headersToRecord(res.headers),
        );
      }
    } catch (err) {
      if (err instanceof McpHttpError) {
        throw err;
      }
      // Best-effort session close on shutdown
    }
  }
}

// =============================================================================
// Stdio MCP Client (ratata-server mcp-stdio --data-dir <dir> --project <id>)
// =============================================================================

export interface McpStdioClientOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stripRatataEnv?: boolean;
  readonly protocolVersion?: string;
  readonly timeoutMs?: number;
}

const activeStdioChildren = new Set<ChildProcess>();
let stdioExitHookRegistered = false;

export function cleanupAllMcpStdioSync(): void {
  for (const child of activeStdioChildren) {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // Ignore already exited
    }
  }
  activeStdioChildren.clear();
}

function ensureStdioExitHook(): void {
  if (stdioExitHookRegistered) {
    return;
  }
  stdioExitHookRegistered = true;
  registerSyncCleanup(cleanupAllMcpStdioSync);
}

interface PendingStdioCall {
  readonly method: string;
  readonly resolve: (resp: JsonRpcResponse) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_STDERR_BYTES = 65_536;

export class McpStdioClient implements McpClient {
  readonly transport = 'stdio' as const;
  private readonly child: ChildProcess;
  private readonly defaultProtocolVersion: string;
  private readonly timeoutMs: number;
  private readonly notifications: JsonRpcNotification[] = [];
  private readonly pending = new Map<number | string, PendingStdioCall>();
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');

  private nextId = 1;
  private negotiatedProtocolVersion: string | null = null;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private exited = false;
  private exitError: McpProcessExitError | null = null;
  private protocolError: McpProtocolError | null = null;
  private closed = false;

  constructor(options: McpStdioClientOptions) {
    ensureStdioExitHook();
    this.defaultProtocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
    this.timeoutMs = options.timeoutMs ?? 15_000;

    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    if (options.stripRatataEnv) {
      for (const key of Object.keys(mergedEnv)) {
        if (key.startsWith('RATATA_')) {
          delete mergedEnv[key];
        }
      }
    }
    if (options.env !== undefined) {
      for (const [k, v] of Object.entries(options.env)) {
        if (v === undefined) {
          delete mergedEnv[k];
        } else {
          mergedEnv[k] = v;
        }
      }
    }

    this.child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeStdioChildren.add(this.child);

    // Prevent uncaught EPIPE exception crashing the Node runner when child exits/closes stdin mid-write
    this.child.stdin?.on('error', () => {
      // Surfaced via stdin.write callback and child exit listener
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.appendStderrText(this.stderrDecoder.write(chunk));
    });
    this.child.stderr?.on('end', () => {
      const tail = this.stderrDecoder.end();
      if (tail !== '') {
        this.appendStderrText(tail);
      }
    });

    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.handleStdoutChunk(this.stdoutDecoder.write(chunk));
    });
    this.child.stdout?.on('end', () => {
      const tail = this.stdoutDecoder.end();
      if (tail !== '') {
        this.handleStdoutChunk(tail);
      }
    });

    this.child.once('error', (err) => {
      this.exited = true;
      activeStdioChildren.delete(this.child);
      const exitErr = new McpProcessExitError(
        `MCP stdio child error: ${err.message}`,
        null,
        null,
        this.stderrBuffer,
      );
      this.exitError = exitErr;
      this.rejectAllPending(exitErr);
    });

    this.child.once('exit', (code, signal) => {
      this.exited = true;
      activeStdioChildren.delete(this.child);
      const exitErr = new McpProcessExitError(
        `MCP stdio child exited unexpectedly (code=${String(code)}, signal=${String(signal)}). Stderr: ${this.stderrBuffer.slice(-500)}`,
        code,
        signal,
        this.stderrBuffer,
      );
      this.exitError = exitErr;
      this.rejectAllPending(exitErr);
    });
  }

  get protocolVersion(): string | null {
    return this.negotiatedProtocolVersion;
  }

  get receivedNotifications(): readonly JsonRpcNotification[] {
    return this.notifications;
  }

  getStderr(): string {
    return this.stderrBuffer;
  }

  private appendStderrText(text: string): void {
    this.stderrBuffer += text;
    if (this.stderrBuffer.length > MAX_STDERR_BYTES) {
      this.stderrBuffer = this.stderrBuffer.slice(this.stderrBuffer.length - MAX_STDERR_BYTES);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private handleStdoutChunk(text: string): void {
    this.stdoutBuffer += text;
    let newlineIdx: number;
    while ((newlineIdx = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      if (rawLine.trim() === '') {
        continue;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        const protoErr = new McpProtocolError(
          `Invalid JSON line on MCP stdio stdout: "${rawLine.slice(0, 200)}". Stderr: ${this.stderrBuffer.slice(-300)}`,
        );
        if (this.protocolError === null) {
          this.protocolError = protoErr;
        }
        this.rejectAllPending(protoErr);
        return;
      }

      if (isJsonRpcNotification(msg)) {
        this.notifications.push(msg);
      } else if (isJsonRpcResponse(msg) && msg.id !== null) {
        const entry = this.pending.get(msg.id);
        if (entry !== undefined) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      }
    }
  }

  rawRequest<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<JsonRpcResponse<T>> {
    if (this.closed) {
      return Promise.reject(new McpError('MCP stdio client is already closed'));
    }
    if (this.protocolError !== null) {
      return Promise.reject(this.protocolError);
    }
    if (this.exited) {
      return Promise.reject(
        this.exitError ?? new McpProcessExitError('MCP stdio child already exited', null, null, this.stderrBuffer),
      );
    }
    const stdin = this.child.stdin;
    if (stdin === null || stdin.destroyed) {
      return Promise.reject(new McpError('MCP stdio stdin is unavailable'));
    }

    const id = this.nextId++;
    const req: JsonRpcRequest =
      params !== undefined
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', id, method };

    return new Promise<JsonRpcResponse<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new McpTimeoutError(
            `MCP stdio request "${method}" (id=${id}) timed out after ${this.timeoutMs} ms. Stderr: ${this.stderrBuffer.slice(-500)}`,
            this.stderrBuffer,
          ),
        );
      }, this.timeoutMs);

      this.pending.set(id, {
        method,
        resolve: (resp) => resolve(resp as JsonRpcResponse<T>),
        reject,
        timer,
      });

      stdin.write(`${JSON.stringify(req)}\n`, 'utf8', (err) => {
        if (err !== null && err !== undefined) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new McpError(`Failed writing to MCP stdio stdin: ${err.message}`));
        }
      });
    });
  }

  async rawNotification(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (this.protocolError !== null) {
      throw this.protocolError;
    }
    if (this.closed || this.exited) {
      throw this.exitError ?? new McpError('MCP stdio child is not running');
    }
    const stdin = this.child.stdin;
    if (stdin === null || stdin.destroyed) {
      throw new McpError('MCP stdio stdin is unavailable');
    }
    const notif: JsonRpcNotification =
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };

    await new Promise<void>((resolve, reject) => {
      stdin.write(`${JSON.stringify(notif)}\n`, 'utf8', (err) => {
        if (err !== null && err !== undefined) {
          reject(new McpError(`Failed writing notification "${method}": ${err.message}`));
        } else {
          resolve();
        }
      });
    });
  }

  async initialize(
    clientInfo: McpClientInfo = { name: 'ratata-e2e', version: '1.0.0' },
    requestedProtocolVersion?: string,
  ): Promise<McpInitializeResult> {
    const resp = await this.rawRequest<McpInitializeResult>('initialize', {
      protocolVersion: requestedProtocolVersion ?? this.defaultProtocolVersion,
      capabilities: {},
      clientInfo,
    });
    if (resp.error !== undefined) {
      throw new McpJsonRpcError(resp.error, 'initialize');
    }
    if (resp.result === undefined) {
      throw new McpProtocolError('MCP stdio initialize response missing result');
    }
    this.negotiatedProtocolVersion = resp.result.protocolVersion;
    return resp.result;
  }

  async sendInitializedNotification(): Promise<void> {
    await this.rawNotification('notifications/initialized');
  }

  async connect(
    clientInfo?: McpClientInfo,
    requestedProtocolVersion?: string,
  ): Promise<McpInitializeResult> {
    const init = await this.initialize(clientInfo, requestedProtocolVersion);
    await this.sendInitializedNotification();
    return init;
  }

  async listTools(cursor?: string): Promise<McpToolDefinition[]> {
    const resp = await this.rawRequest<{ readonly tools: McpToolDefinition[] }>(
      'tools/list',
      cursor !== undefined ? { cursor } : {},
    );
    if (resp.error !== undefined) {
      throw new McpJsonRpcError(resp.error, 'tools/list');
    }
    if (resp.result === undefined || !Array.isArray(resp.result.tools)) {
      throw new McpProtocolError('MCP stdio tools/list response missing tools array');
    }
    return resp.result.tools;
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>> = {},
  ): Promise<McpToolCallResult> {
    const resp = await this.rawRequest<McpToolCallResult>('tools/call', {
      name,
      arguments: args,
    });
    if (resp.error !== undefined) {
      throw new McpJsonRpcError(resp.error, `tools/call:${name}`);
    }
    if (resp.result === undefined) {
      throw new McpProtocolError(`MCP stdio tools/call "${name}" response missing result`);
    }
    return resp.result;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rejectAllPending(new McpError('MCP stdio client closed'));

    if (this.exited || this.child.exitCode !== null || this.child.signalCode !== null) {
      activeStdioChildren.delete(this.child);
      return;
    }

    const waitExit = new Promise<void>((resolve) => {
      this.child.once('exit', () => resolve());
    });

    try {
      this.child.stdin?.end();
    } catch {
      // Ignore broken pipe
    }

    const raceExitWithTimeout = async (ms: number): Promise<'exited' | 'timeout'> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          waitExit.then(() => 'exited' as const),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), ms);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    };

    const graceful = await raceExitWithTimeout(1_500);
    if (graceful !== 'exited') {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      const term = await raceExitWithTimeout(1_500);
      if (term !== 'exited') {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        await raceExitWithTimeout(1_000);
      }
    }

    activeStdioChildren.delete(this.child);
  }
}

export function createRatataMcpStdioClient(opts: {
  readonly binaryPath: string;
  readonly dataDir: string;
  readonly projectId: string;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}): McpStdioClient {
  return new McpStdioClient({
    command: opts.binaryPath,
    args: [
      'mcp-stdio',
      '--data-dir',
      opts.dataDir,
      '--project',
      opts.projectId,
      ...(opts.extraArgs ?? []),
    ],
    stripRatataEnv: true,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  });
}

// =============================================================================
// Shared Tool Result Parsing Helpers
// =============================================================================

export function extractToolResultText(result: McpToolCallResult): string {
  const parts: string[] = [];
  for (const item of result.content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

export function parseToolResultJson<T = unknown>(result: McpToolCallResult): T {
  if (result.isError) {
    throw new McpError(`MCP tool returned isError=true: ${extractToolResultText(result)}`);
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent as T;
  }
  const text = extractToolResultText(result).trim();
  if (text === '') {
    throw new McpProtocolError('MCP tool result contained neither structuredContent nor text');
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new McpProtocolError(`MCP tool result text is not valid JSON: ${text.slice(0, 200)}`);
  }
}
