import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import type {
  IsolatedServerOverrides,
  ManagedServerHandle,
  ServerS3EnvConfig,
  SubcommandResult,
} from '../tiers/types.js';
import { registerSyncCleanup } from './signal-cleanup.js';

export type SutErrorCode =
  | 'RATATA_BINARY_MISSING'
  | 'SERVER_BOOT_FAILED'
  | 'EXTERNAL_SERVER_UNREACHABLE'
  | 'ISOLATED_SERVER_REQUIRES_BINARY'
  | 'INFRA_UNAVAILABLE';

export class SUTUnavailableError extends Error {
  readonly code: SutErrorCode;
  readonly stderrTail?: readonly string[];

  constructor(code: SutErrorCode, message: string, stderrTail?: readonly string[]) {
    super(message);
    this.name = 'SUTUnavailableError';
    this.code = code;
    this.stderrTail = stderrTail;
  }
}

export class LogRingBuffer {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly lines: string[] = [];
  private readonly decoder = new StringDecoder('utf8');
  private totalBytes = 0;
  private remainder = '';

  constructor(maxLines = 200, maxBytes = 65_536) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
  }

  pushChunk(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (text === '') {
      return;
    }
    const combined = this.remainder + text;
    const parts = combined.split(/\r?\n/);
    this.remainder = parts.pop() ?? '';
    for (const line of parts) {
      this.appendLine(line);
    }
  }

  flush(): void {
    const tail = this.decoder.end();
    if (tail !== '') {
      this.pushChunk(tail);
    }
  }

  private appendLine(line: string): void {
    this.lines.push(line);
    this.totalBytes += Buffer.byteLength(line, 'utf8') + 1;
    while (this.lines.length > this.maxLines || (this.totalBytes > this.maxBytes && this.lines.length > 1)) {
      const removed = this.lines.shift();
      if (removed !== undefined) {
        this.totalBytes -= Buffer.byteLength(removed, 'utf8') + 1;
      }
    }
  }

  getLines(): readonly string[] {
    if (this.remainder !== '') {
      return [...this.lines, this.remainder];
    }
    return [...this.lines];
  }
}

export function getE2ERoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

export function getRepoRoot(): string {
  return path.resolve(getE2ERoot(), '../..');
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveServerBinary(explicitPath?: string): string {
  const configured = explicitPath ?? process.env['RATATA_E2E_BINARY'];
  if (configured !== undefined && configured.trim() !== '') {
    const resolved = path.resolve(configured);
    if (!isExecutableFile(resolved)) {
      throw new SUTUnavailableError(
        'RATATA_BINARY_MISSING',
        `Configured ratata-server binary is missing or not executable: ${resolved}`,
      );
    }
    return resolved;
  }

  const repoRoot = getRepoRoot();
  const releasePath = path.join(repoRoot, 'target', 'release', 'ratata-server');
  if (isExecutableFile(releasePath)) {
    return releasePath;
  }
  const debugPath = path.join(repoRoot, 'target', 'debug', 'ratata-server');
  if (isExecutableFile(debugPath)) {
    return debugPath;
  }

  throw new SUTUnavailableError(
    'RATATA_BINARY_MISSING',
    `ratata-server binary not found at ${releasePath} or ${debugPath}. Build it with \`cargo build --release -p ratata-server\` or pass --binary / --base-url.`,
  );
}

export function allocateFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (err) => {
      reject(err);
    });
    server.listen(0, host, () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close(() => {
          reject(new Error('Failed to determine allocated ephemeral TCP port'));
        });
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr !== undefined && closeErr !== null) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

const SAFE_OS_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'RUST_BACKTRACE',
  'RUST_LOG',
] as const;

export interface SanitizedServerEnvInput {
  readonly bind?: string;
  readonly dataDir: string;
  readonly encryptionKey: string;
  readonly adminEmail?: string;
  readonly adminPassword?: string;
  readonly skipAdminBootstrap?: boolean;
  readonly s3Config?: ServerS3EnvConfig;
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
}

export function buildSanitizedServerEnv(input: SanitizedServerEnvInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_OS_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }

  if (input.bind !== undefined) {
    env['RATATA_BIND'] = input.bind;
  }
  env['RATATA_DATA_DIR'] = input.dataDir;
  env['RATATA_ENCRYPTION_KEY'] = input.encryptionKey;

  if (!input.skipAdminBootstrap) {
    if (input.adminEmail !== undefined) {
      env['RATATA_ADMIN_EMAIL'] = input.adminEmail;
    }
    if (input.adminPassword !== undefined) {
      env['RATATA_ADMIN_PASSWORD'] = input.adminPassword;
    }
  }

  if (input.s3Config !== undefined) {
    env['RATATA_S3_ENDPOINT'] = input.s3Config.endpoint;
    env['RATATA_S3_BUCKET'] = input.s3Config.bucket;
    env['RATATA_S3_ACCESS_KEY'] = input.s3Config.accessKey;
    env['RATATA_S3_SECRET_KEY'] = input.s3Config.secretKey;
  }

  if (input.envOverrides !== undefined) {
    for (const [k, v] of Object.entries(input.envOverrides)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  return env;
}

interface TrackedProcess {
  readonly child: ChildProcess;
  readonly dataDir: string;
  readonly keepDataDir: boolean;
}

const activeServerProcesses = new Set<TrackedProcess>();
let exitCleanupRegistered = false;

export function cleanupAllSpawnedServersSync(): void {
  for (const entry of activeServerProcesses) {
    try {
      if (entry.child.exitCode === null && entry.child.signalCode === null) {
        entry.child.kill('SIGKILL');
      }
    } catch {
      // Ignore already-exited child errors
    }
    if (!entry.keepDataDir) {
      try {
        fs.rmSync(entry.dataDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup on abrupt exit
      }
    }
  }
  activeServerProcesses.clear();
}

function ensureExitCleanupHooks(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  registerSyncCleanup(cleanupAllSpawnedServersSync);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealthz(
  baseUrl: string,
  child: ChildProcess,
  stderrBuf: LogRingBuffer,
  timeoutMs: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly addrInUse: boolean; readonly reason: string }> {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;

  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  };
  const onError = (err: Error): void => {
    exited = true;
    spawnError = err;
  };

  child.once('exit', onExit);
  child.once('error', onError);

  try {
    let pollDelayMs = 50;
    while (Date.now() < deadline) {
      if (exited) {
        const stderrText = stderrBuf.getLines().join('\n');
        const addrInUse =
          /address already in use|EADDRINUSE/i.test(stderrText) ||
          (spawnError !== undefined && /EADDRINUSE/i.test(spawnError.message));
        const reason =
          spawnError !== undefined
            ? `Failed to spawn ratata-server: ${spawnError.message}`
            : `ratata-server exited early (code=${String(exitCode)}, signal=${String(exitSignal)})`;
        return { ok: false, addrInUse, reason };
      }

      try {
        const res = await fetch(`${baseUrl}/healthz`, {
          signal: AbortSignal.timeout(Math.min(1_000, Math.max(100, deadline - Date.now()))),
        });
        if (res.status === 200) {
          const text = await res.text();
          try {
            const parsed = JSON.parse(text) as { status?: unknown };
            if (parsed.status === 'ok') {
              return { ok: true };
            }
          } catch {
            // Keep polling until JSON {"status":"ok"} is returned
          }
        }
      } catch {
        // Connection refused / reset while booting
      }

      await sleep(Math.min(pollDelayMs, Math.max(10, deadline - Date.now())));
      pollDelayMs = Math.min(200, pollDelayMs + 25);
    }

    return {
      ok: false,
      addrInUse: false,
      reason: `Timed out after ${timeoutMs} ms waiting for ${baseUrl}/healthz`,
    };
  } finally {
    child.off('exit', onExit);
    child.off('error', onError);
  }
}

async function terminateChild(child: ChildProcess, gracefulTimeoutMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });

  const raceWithTimeout = async (ms: number): Promise<'exited' | 'timeout'> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exitPromise.then(() => 'exited' as const),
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

  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }

  const gracefulRace = await raceWithTimeout(gracefulTimeoutMs);
  if (gracefulRace === 'exited') {
    return;
  }

  try {
    child.kill('SIGKILL');
  } catch {
    return;
  }

  await raceWithTimeout(2_000);
}

export interface SpawnRatataServerOptions extends IsolatedServerOverrides {
  readonly binaryPath?: string;
  readonly host?: string;
  readonly gracefulStopTimeoutMs?: number;
}

export async function spawnRatataServer(
  options: SpawnRatataServerOptions = {},
): Promise<ManagedServerHandle> {
  ensureExitCleanupHooks();

  const binaryPath = resolveServerBinary(options.binaryPath);
  const host = options.host ?? '127.0.0.1';
  const adminEmail = options.adminEmail ?? 'admin@ratata.test';
  const adminPassword = options.adminPassword ?? 'RatataE2E!Pass123';
  const encryptionKey = options.encryptionKey ?? randomBytes(32).toString('hex');
  const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
  const gracefulStopTimeoutMs = options.gracefulStopTimeoutMs ?? 5_000;

  const createdDataDir = options.dataDir === undefined;
  const dataDir =
    options.dataDir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'ratata-e2e-')));
  const defaultKeepDataDir = options.keepDataDir ?? !createdDataDir;

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const port = await allocateFreePort(host);
    const baseUrl = `http://${host}:${port}`;
    const env = buildSanitizedServerEnv({
      bind: `${host}:${port}`,
      dataDir,
      encryptionKey,
      adminEmail,
      adminPassword,
      skipAdminBootstrap: options.skipAdminBootstrap,
      s3Config: options.s3Config,
      envOverrides: options.envOverrides,
    });

    const stdoutBuf = new LogRingBuffer(200, 65_536);
    const stderrBuf = new LogRingBuffer(200, 65_536);

    const child = spawn(binaryPath, ['serve'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.pushChunk(chunk));
    child.stdout?.on('end', () => stdoutBuf.flush());
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.pushChunk(chunk));
    child.stderr?.on('end', () => stderrBuf.flush());

    const tracked: TrackedProcess = {
      child,
      dataDir,
      keepDataDir: defaultKeepDataDir,
    };
    activeServerProcesses.add(tracked);

    const health = await waitForHealthz(baseUrl, child, stderrBuf, startupTimeoutMs);
    if (health.ok) {
      let stopPromise: Promise<void> | undefined;

      const handle: ManagedServerHandle = {
        baseUrl,
        dataDir,
        isExternal: false,
        adminEmail,
        adminPassword,
        encryptionKey,
        s3Config: options.s3Config,
        pid: child.pid,
        getLogs() {
          return {
            stdout: stdoutBuf.getLines(),
            stderr: stderrBuf.getLines(),
          };
        },
        stop(stopOpts) {
          if (stopPromise !== undefined) {
            return stopPromise;
          }
          stopPromise = (async () => {
            await terminateChild(child, gracefulStopTimeoutMs);
            activeServerProcesses.delete(tracked);
            const keepDir = stopOpts?.keepDataDir ?? defaultKeepDataDir;
            if (!keepDir) {
              await fsp.rm(dataDir, { recursive: true, force: true });
            }
          })();
          return stopPromise;
        },
      };

      return handle;
    }

    await terminateChild(child, 1_000);
    activeServerProcesses.delete(tracked);

    if (health.addrInUse && attempt < maxAttempts) {
      continue;
    }

    if (!defaultKeepDataDir) {
      await fsp.rm(dataDir, { recursive: true, force: true });
    }
    const stderrTail = stderrBuf.getLines().slice(-40);
    throw new SUTUnavailableError(
      'SERVER_BOOT_FAILED',
      `${health.reason}\nStderr tail:\n${stderrTail.join('\n')}`,
      stderrTail,
    );
  }

  if (!defaultKeepDataDir) {
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
  throw new SUTUnavailableError(
    'SERVER_BOOT_FAILED',
    `Failed to start ratata-server after ${maxAttempts} port allocation attempts`,
  );
}

export interface ConnectExternalServerOptions {
  readonly adminEmail?: string;
  readonly adminPassword?: string;
  readonly startupTimeoutMs?: number;
  readonly s3Config?: ServerS3EnvConfig;
}

export async function connectExternalServer(
  rawBaseUrl: string,
  options: ConnectExternalServerOptions = {},
): Promise<ManagedServerHandle> {
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const timeoutMs = options.startupTimeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  let lastError = 'No response received';

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(Math.min(1_500, Math.max(100, deadline - Date.now()))),
      });
      if (res.status === 200) {
        const text = await res.text();
        const parsed = JSON.parse(text) as { status?: unknown };
        if (parsed.status === 'ok') {
          return {
            baseUrl,
            dataDir: undefined,
            isExternal: true,
            adminEmail: options.adminEmail ?? 'admin@ratata.test',
            adminPassword: options.adminPassword ?? 'RatataE2E!Pass123',
            encryptionKey: '',
            s3Config: options.s3Config,
            pid: undefined,
            getLogs() {
              return { stdout: [], stderr: [] };
            },
            async stop() {
              // External server lifecycle is owned by the caller
            },
          };
        }
        lastError = `Unexpected /healthz JSON body: ${text.slice(0, 200)}`;
      } else {
        lastError = `HTTP ${res.status} from ${baseUrl}/healthz`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(Math.min(150, Math.max(10, deadline - Date.now())));
  }

  throw new SUTUnavailableError(
    'EXTERNAL_SERVER_UNREACHABLE',
    `External ratata-server at ${baseUrl} failed /healthz check within ${timeoutMs} ms: ${lastError}`,
  );
}

export interface RunServerSubcommandOptions {
  readonly binaryPath?: string;
  readonly dataDir: string;
  readonly encryptionKey?: string;
  readonly s3Config?: ServerS3EnvConfig;
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

const MAX_SUBCOMMAND_OUTPUT_BYTES = 1_048_576;

export async function runServerSubcommand(
  subcommand: string,
  args: readonly string[] = [],
  options: RunServerSubcommandOptions,
): Promise<SubcommandResult> {
  const binaryPath = resolveServerBinary(options.binaryPath);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const encryptionKey = options.encryptionKey ?? randomBytes(32).toString('hex');

  const env = buildSanitizedServerEnv({
    dataDir: options.dataDir,
    encryptionKey,
    skipAdminBootstrap: true,
    s3Config: options.s3Config,
    envOverrides: options.envOverrides,
  });

  const started = performance.now();
  const child = spawn(binaryPath, [subcommand, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdoutBytes < MAX_SUBCOMMAND_OUTPUT_BYTES) {
      const remaining = MAX_SUBCOMMAND_OUTPUT_BYTES - stdoutBytes;
      stdoutChunks.push(chunk.subarray(0, remaining));
      stdoutBytes += Math.min(chunk.length, remaining);
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBytes < MAX_SUBCOMMAND_OUTPUT_BYTES) {
      const remaining = MAX_SUBCOMMAND_OUTPUT_BYTES - stderrBytes;
      stderrChunks.push(chunk.subarray(0, remaining));
      stderrBytes += Math.min(chunk.length, remaining);
    }
  });

  return new Promise<SubcommandResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateChild(child, 1_500);
    }, timeoutMs);

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(
        new SUTUnavailableError(
          'SERVER_BOOT_FAILED',
          `Failed executing \`ratata-server ${subcommand}\`: ${err.message}`,
        ),
      );
    });

    child.once('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const durationMs = performance.now() - started;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        reject(
          new Error(
            `Subcommand \`ratata-server ${subcommand}\` timed out after ${timeoutMs} ms.\nStderr: ${stderr.slice(-500)}`,
          ),
        );
        return;
      }
      resolve({
        exitCode: code ?? (signal !== null ? 128 : 1),
        signal,
        stdout,
        stderr,
        durationMs,
      });
    });
  });
}
