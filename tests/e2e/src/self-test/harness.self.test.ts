import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import * as fzstd from 'fzstd';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main as runCliMain, parseCliArgs } from '../cli.js';
import {
  E2EAssertionError,
  assertCloseTo,
  assertInRange,
  assertJsonShape,
  assertLatencyUnder,
  assertMonotonicNonDecreasing,
  assertMonotonicNonIncreasing,
  assertNoBase64ImagesInJson,
  assertStatus,
  assertZeroLeakBytes,
} from '../harness/assertions.js';
import { CookieJar, RatataHttpClient } from '../harness/http-client.js';
import { CliConfigError, runSuite } from '../harness/runner.js';
import {
  SdkContractViolationError,
  SdkPackageNotBuiltError,
  assertSdkPublicContract,
  createBrowserEnvMock,
  createReactNativeEnvMock,
  inspectRatataMaskProps,
  loadWorkspacePackage,
} from '../harness/sdk-bridge.js';
import {
  LogRingBuffer,
  SUTUnavailableError,
  connectExternalServer,
  getE2ERoot,
  runServerSubcommand,
  spawnRatataServer,
} from '../harness/server.js';
import { validateRegistry } from '../registry.js';
import type { E2ETestCase, ManagedServerHandle } from '../tiers/types.js';

const execFileAsync = promisify(execFile);

function makeSampleTest(
  overrides: Partial<E2ETestCase> & { readonly id: string; readonly run: E2ETestCase['run'] },
): E2ETestCase {
  return {
    id: overrides.id,
    name: overrides.name ?? `Test ${overrides.id}`,
    description: overrides.description ?? `Description for ${overrides.id}`,
    tier: overrides.tier ?? 1,
    featureArea: overrides.featureArea ?? 'FA-01',
    featureAreas: overrides.featureAreas,
    projectFeatures: overrides.projectFeatures ?? [6],
    requirements: overrides.requirements ?? { requiresServer: false },
    timeoutMs: overrides.timeoutMs,
    tags: overrides.tags,
    run: overrides.run,
  };
}

describe('CLI Argument Parsing & Subprocess Exit Codes', () => {
  it('parses defaults and all supported flags accurately', () => {
    const defaults = parseCliArgs([]);
    expect(defaults.help).toBe(false);
    expect(defaults.list).toBe(false);
    expect(defaults.options.tier).toBe('all');
    expect(defaults.options.timeoutMs).toBe(30_000);
    expect(defaults.options.timeoutExplicit).toBe(false);
    expect(defaults.options.failFast).toBe(false);
    expect(defaults.options.json).toBe(false);

    const parsed = parseCliArgs([
      '--tier=4',
      '--filter',
      'FA-09',
      '--list',
      '--json',
      '--fail-fast',
      '--timeout',
      '5000',
      '--binary=/tmp/fake-bin',
      '--base-url',
      'http://127.0.0.1:8080',
    ]);
    expect(parsed.list).toBe(true);
    expect(parsed.options.tier).toBe(4);
    expect(parsed.options.filterRaw).toBe('FA-09');
    expect(parsed.options.filterRegex?.test('fa-09')).toBe(true);
    expect(parsed.options.json).toBe(true);
    expect(parsed.options.failFast).toBe(true);
    expect(parsed.options.timeoutMs).toBe(5_000);
    expect(parsed.options.timeoutExplicit).toBe(true);
    expect(parsed.options.binaryPath).toBe('/tmp/fake-bin');
    expect(parsed.options.baseUrl).toBe('http://127.0.0.1:8080');
  });

  it('rejects invalid flags, tiers, regexes, timeouts, and base URLs with exit code 2', async () => {
    const invalidInvocations: string[][] = [
      ['--bogus-flag'],
      ['--tier', '5'],
      ['--tier', 'invalid'],
      ['--filter', '[unclosed'],
      ['--timeout', '0'],
      ['--timeout', 'abc'],
      ['--base-url', 'ftp://example.com'],
      ['--binary'],
    ];

    for (const argv of invalidInvocations) {
      let stderr = '';
      const code = await runCliMain(argv, {
        stdoutWrite: () => undefined,
        stderrWrite: (s) => {
          stderr += s;
        },
      });
      expect(code, `Expected exit 2 for ${argv.join(' ')}`).toBe(2);
      expect(stderr.length).toBeGreaterThan(0);
    }
  });

  it('supports --list and --list --json with exit 0 even with 0 tests, while live run with 0 tests exits 2', async () => {
    let listOut = '';
    const listCode = await runCliMain(['--list', '--json'], {
      tests: [],
      stdoutWrite: (s) => {
        listOut += s;
      },
      stderrWrite: () => undefined,
    });
    expect(listCode).toBe(0);
    const listJson = JSON.parse(listOut) as { schemaVersion: number; total: number; tests: unknown[] };
    expect(listJson.schemaVersion).toBe(1);
    expect(listJson.total).toBe(0);
    expect(listJson.tests).toEqual([]);

    let errOut = '';
    const liveCode = await runCliMain([], {
      tests: [],
      stdoutWrite: () => undefined,
      stderrWrite: (s) => {
        errOut += s;
      },
    });
    expect(liveCode).toBe(2);
    expect(errOut).toContain('NO_TESTS_SELECTED');
  });

  it('returns real subprocess exit codes 0 (--list --json) and 2 (--tier 99) via tsx', async () => {
    const e2eRoot = getE2ERoot();
    const tsxBin = path.join(e2eRoot, 'node_modules', '.bin', 'tsx');
    const cliPath = path.join(e2eRoot, 'src', 'cli.ts');

    const okRes = await execFileAsync(tsxBin, [cliPath, '--list', '--json'], {
      cwd: e2eRoot,
      timeout: 15_000,
    });
    const parsed = JSON.parse(okRes.stdout) as { schemaVersion: number; total: number };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.total).toBeGreaterThanOrEqual(0);

    let failedExitCode: number | undefined;
    try {
      await execFileAsync(tsxBin, [cliPath, '--tier', '99'], {
        cwd: e2eRoot,
        timeout: 15_000,
      });
    } catch (err) {
      failedExitCode = (err as { code?: number }).code;
    }
    expect(failedExitCode).toBe(2);
  });
});

describe('Server Lifecycle Manager (server.ts) with Real Fake Executable', () => {
  let tmpBinDir: string;
  let fakeServerBin: string;
  let stubbornServerBin: string;
  let crashingServerBin: string;

  beforeAll(async () => {
    tmpBinDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ratata-fake-bin-'));

    fakeServerBin = path.join(tmpBinDir, 'fake-ratata-server');
    const fakeScript = `#!/usr/bin/env node
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

const subcommand = process.argv[2] || 'serve';
const dataDir = process.env.RATATA_DATA_DIR || '';

if (subcommand === 'backup-now') {
  console.log(JSON.stringify({ subcommand, args: process.argv.slice(3), dataDir }));
  process.exit(0);
}

const bind = process.env.RATATA_BIND || '127.0.0.1:0';
const [host, portStr] = bind.split(':');
const port = Number.parseInt(portStr, 10);

fs.writeFileSync(path.join(dataDir, 'boot-marker.txt'), 'booted');
console.log('fake-server booting on ' + bind);
console.error('fake-server stderr diagnostic line');

const srv = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/debug-env') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      dataDir: process.env.RATATA_DATA_DIR,
      adminEmail: process.env.RATATA_ADMIN_EMAIL,
      leakedVar: process.env.RATATA_LEAKED_VAR ?? null,
      s3Endpoint: process.env.RATATA_S3_ENDPOINT ?? null,
    }));
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});

srv.listen(port, host);
process.on('SIGTERM', () => {
  srv.close(() => process.exit(0));
});
`;
    await fsp.writeFile(fakeServerBin, fakeScript, { mode: 0o755 });

    stubbornServerBin = path.join(tmpBinDir, 'stubborn-ratata-server');
    const stubbornScript = `#!/usr/bin/env node
import * as http from 'node:http';
const [host, portStr] = (process.env.RATATA_BIND || '127.0.0.1:0').split(':');
const srv = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ status: 'ok' }));
});
srv.listen(Number.parseInt(portStr, 10), host);
process.on('SIGTERM', () => {
  // Deliberately ignore SIGTERM to test SIGKILL fallback
});
`;
    await fsp.writeFile(stubbornServerBin, stubbornScript, { mode: 0o755 });

    crashingServerBin = path.join(tmpBinDir, 'crashing-ratata-server');
    const crashScript = `#!/usr/bin/env node
console.error('FATAL_BOOT_BOOM: simulated startup failure');
process.exit(17);
`;
    await fsp.writeFile(crashingServerBin, crashScript, { mode: 0o755 });
  });

  afterAll(async () => {
    await fsp.rm(tmpBinDir, { recursive: true, force: true });
  });

  it('spawns fake server, strips host RATATA_* env, captures logs, and cleans temp dataDir on stop', async () => {
    process.env['RATATA_LEAKED_VAR'] = 'SHOULD_NOT_LEAK';
    let handle: ManagedServerHandle | undefined;
    try {
      handle = await spawnRatataServer({
        binaryPath: fakeServerBin,
        s3Config: {
          endpoint: 'http://127.0.0.1:19999',
          bucket: 'bkt',
          accessKey: 'ak',
          secretKey: 'sk',
        },
      });
      const dataDir = handle.dataDir ?? '';
      expect(fs.existsSync(path.join(dataDir, 'boot-marker.txt'))).toBe(true);

      const res = await fetch(`${handle.baseUrl}/debug-env`);
      const envData = (await res.json()) as Record<string, string | null>;
      expect(envData['leakedVar']).toBeNull();
      expect(envData['adminEmail']).toBe('admin@ratata.test');
      expect(envData['s3Endpoint']).toBe('http://127.0.0.1:19999');

      const logs = handle.getLogs();
      expect(logs.stdout.some((l) => l.includes('fake-server booting'))).toBe(true);
      expect(logs.stderr.some((l) => l.includes('stderr diagnostic line'))).toBe(true);

      // connectExternalServer succeeds against live server
      const external = await connectExternalServer(handle.baseUrl);
      expect(external.isExternal).toBe(true);
      await external.stop();

      await handle.stop();
      expect(fs.existsSync(dataDir)).toBe(false);
    } finally {
      delete process.env['RATATA_LEAKED_VAR'];
      if (handle !== undefined) {
        await handle.stop();
      }
    }
  });

  it('preserves dataDir when keepDataDir=true and executes runServerSubcommand cleanly', async () => {
    const handle = await spawnRatataServer({
      binaryPath: fakeServerBin,
      keepDataDir: true,
    });
    const dataDir = handle.dataDir ?? '';
    try {
      await handle.stop();
      expect(fs.existsSync(path.join(dataDir, 'boot-marker.txt'))).toBe(true);

      const subRes = await runServerSubcommand('backup-now', ['--verbose'], {
        binaryPath: fakeServerBin,
        dataDir,
      });
      expect(subRes.exitCode).toBe(0);
      const parsed = JSON.parse(subRes.stdout) as { subcommand: string; args: string[]; dataDir: string };
      expect(parsed.subcommand).toBe('backup-now');
      expect(parsed.args).toEqual(['--verbose']);
      expect(parsed.dataDir).toBe(dataDir);
    } finally {
      await fsp.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('terminates SIGTERM-ignoring server via SIGKILL fallback without hanging', async () => {
    const handle = await spawnRatataServer({
      binaryPath: stubbornServerBin,
      gracefulStopTimeoutMs: 300,
    });
    const started = Date.now();
    await handle.stop();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('fails fast on early crashing server, missing binary, and unreachable external server', async () => {
    const started = Date.now();
    await expect(
      spawnRatataServer({ binaryPath: crashingServerBin, startupTimeoutMs: 10_000 }),
    ).rejects.toThrow(SUTUnavailableError);
    expect(Date.now() - started).toBeLessThan(3_000);

    await expect(
      spawnRatataServer({ binaryPath: path.join(tmpBinDir, 'does-not-exist') }),
    ).rejects.toMatchObject({ code: 'RATATA_BINARY_MISSING' });

    await expect(
      connectExternalServer('http://127.0.0.1:1', { startupTimeoutMs: 400 }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_SERVER_UNREACHABLE' });
  });

  it('cleans up spawned server PID and temp dataDir on SIGTERM under node --import tsx', async () => {
    const e2eRoot = getE2ERoot();
    const runnerScript = path.join(tmpBinDir, 'sigterm-child.mts');
    await fsp.writeFile(
      runnerScript,
      `import { spawnRatataServer } from ${JSON.stringify(path.join(e2eRoot, 'src', 'harness', 'server.ts'))};
const handle = await spawnRatataServer({ binaryPath: ${JSON.stringify(fakeServerBin)} });
process.stdout.write(JSON.stringify({ pid: handle.pid, dataDir: handle.dataDir }) + '\\n');
setInterval(() => {}, 10000);
`,
    );

    const child = spawn(process.execPath, ['--import', 'tsx', runnerScript], {
      cwd: e2eRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let spawnedInfo: { pid: number; dataDir: string } | undefined;
    try {
      spawnedInfo = await new Promise<{ pid: number; dataDir: string }>((resolve, reject) => {
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for child ready marker. stderr=${err}`));
        }, 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const nl = out.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(JSON.parse(out.slice(0, nl)) as { pid: number; dataDir: string });
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited prematurely (code=${String(code)}). stderr=${err}`));
        });
      });

      expect(spawnedInfo.pid).toBeGreaterThan(0);
      expect(fs.existsSync(spawnedInfo.dataDir)).toBe(true);

      const exitCode = await new Promise<number | null>((resolve) => {
        child.once('close', (code) => resolve(code));
        child.kill('SIGTERM');
      });

      expect(exitCode).toBe(143);
      // Verify fake server child PID is dead (ESRCH); bounded poll avoids Linux SIGKILL/reap race under parallel load
      const reapDeadline = Date.now() + 1_500;
      let childStillAlive = true;
      while (childStillAlive) {
        try {
          process.kill(spawnedInfo.pid, 0);
          childStillAlive = true;
        } catch (err) {
          const errCode = (err as NodeJS.ErrnoException).code;
          if (errCode === 'ESRCH') {
            childStillAlive = false;
            break;
          }
          throw err;
        }
        if (Date.now() >= reapDeadline) {
          break;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        });
      }
      expect(childStillAlive).toBe(false);
      // Verify temp dataDir was removed with zero leaks
      expect(fs.existsSync(spawnedInfo.dataDir)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      if (spawnedInfo !== undefined) {
        try {
          process.kill(spawnedInfo.pid, 'SIGKILL');
        } catch {
          // Already dead
        }
        await fsp.rm(spawnedInfo.dataDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });
});

describe('Runner Execution Semantics (runner.ts)', () => {
  it('strictly marks tests as error (exit 1, NEVER auto-passes) when SUT binary is missing', async () => {
    const tests: E2ETestCase[] = [
      makeSampleTest({
        id: 'T1-FA01-01',
        requirements: { requiresServer: true },
        run: async () => {
          // Should never be reached when server binary is missing
        },
      }),
    ];

    const summary = await runSuite(
      tests,
      {
        tier: 'all',
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 5_000,
        timeoutExplicit: false,
        binaryPath: '/nonexistent/path/to/ratata-server',
        json: false,
      },
      { stdoutWrite: () => undefined, stderrWrite: () => undefined },
    );

    expect(summary.passed).toBe(0);
    expect(summary.errored).toBe(1);
    expect(summary.results[0]?.status).toBe('error');
    expect(summary.results[0]?.error?.code).toBe('RATATA_BINARY_MISSING');

    const exitCode = await runCliMain(['--binary', '/nonexistent/path/to/ratata-server'], {
      tests,
      stdoutWrite: () => undefined,
      stderrWrite: () => undefined,
    });
    expect(exitCode).toBe(1);
  });

  it('handles pass, fail, error, timeout, LIFO cleanup, cleanup errors, and --fail-fast', async () => {
    const cleanupOrder: string[] = [];

    const tests: E2ETestCase[] = [
      makeSampleTest({
        id: 'T1-FA01-01',
        run: async (ctx) => {
          ctx.addCleanup(() => {
            cleanupOrder.push('first');
          });
          ctx.addCleanup(() => {
            cleanupOrder.push('second');
          });
        },
      }),
      makeSampleTest({
        id: 'T1-FA01-02',
        run: async (ctx) => {
          ctx.logDiagnostic('probe', 'deliberate_assertion_failure');
          throw new E2EAssertionError('CUSTOM_FAIL', 'Expected 200 got 500');
        },
      }),
      makeSampleTest({
        id: 'T1-FA01-03',
        timeoutMs: 150,
        run: async (ctx) => {
          ctx.addCleanup(() => {
            cleanupOrder.push('timeout-cleanup');
          });
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      }),
      makeSampleTest({
        id: 'T1-FA01-04',
        run: async (ctx) => {
          ctx.addCleanup(() => {
            throw new Error('dangling resource');
          });
        },
      }),
    ];

    const summary = await runSuite(
      tests,
      {
        tier: 'all',
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 5_000,
        timeoutExplicit: false,
        json: false,
      },
      { stdoutWrite: () => undefined, stderrWrite: () => undefined },
    );

    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.errored).toBe(2);
    expect(summary.results[1]?.diagnostics?.details?.['probe']).toBe('deliberate_assertion_failure');
    expect(summary.results[2]?.error?.code).toBe('TEST_TIMEOUT');
    expect(summary.results[3]?.error?.code).toBe('CLEANUP_FAILED');
    // LIFO order verified
    expect(cleanupOrder).toEqual(['second', 'first', 'timeout-cleanup']);

    // --fail-fast halts on first failure
    const ffSummary = await runSuite(
      tests,
      {
        tier: 'all',
        filterRegex: null,
        filterRaw: null,
        failFast: true,
        timeoutMs: 5_000,
        timeoutExplicit: false,
        json: false,
      },
      { stdoutWrite: () => undefined, stderrWrite: () => undefined },
    );
    expect(ffSummary.abortedEarly).toBe(true);
    expect(ffSummary.results).toHaveLength(2);
  });

  it('rejects duplicate test IDs in registry validation', () => {
    const dupA = makeSampleTest({ id: 'T1-DUP-01', run: async () => undefined });
    const dupB = makeSampleTest({ id: 'T1-DUP-01', run: async () => undefined });
    expect(() => validateRegistry([dupA, dupB])).toThrow(CliConfigError);
  });

  it('attaches cleanupErrors to diagnostics even when the test body also failed', async () => {
    const tests: E2ETestCase[] = [
      makeSampleTest({
        id: 'T1-FA01-99',
        run: async (ctx) => {
          ctx.addCleanup(() => {
            throw new Error('secondary cleanup boom');
          });
          throw new E2EAssertionError('PRIMARY_FAIL', 'primary assertion failure');
        },
      }),
    ];

    const summary = await runSuite(
      tests,
      {
        tier: 'all',
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 5_000,
        timeoutExplicit: false,
        json: false,
      },
      { stdoutWrite: () => undefined, stderrWrite: () => undefined },
    );

    expect(summary.failed).toBe(1);
    expect(summary.results[0]?.error?.code).toBe('PRIMARY_FAIL');
    expect(summary.results[0]?.diagnostics?.details?.['cleanupErrors']).toEqual([
      'secondary cleanup boom',
    ]);
  });
});

describe('HTTP Client (http-client.ts) Against Live Loopback Echo Server', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (url.pathname === '/api/auth/login') {
          res.setHeader(
            'Set-Cookie',
            'ratata_session=tok_abc123; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600',
          );
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === '/api/v1/rate-limited') {
          res.statusCode = 429;
          res.setHeader('Retry-After', '3');
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'backpressure' }));
          return;
        }

        const enc = req.headers['content-encoding'];
        let decodedBytes = raw;
        if (enc === 'gzip') {
          decodedBytes = zlib.gunzipSync(raw);
        } else if (enc === 'zstd') {
          const zNode = zlib.zstdDecompressSync(raw);
          const zFzstd = fzstd.decompress(raw);
          if (Buffer.compare(zNode, zFzstd) !== 0) {
            res.statusCode = 500;
            res.end('zstd mismatch');
            return;
          }
          decodedBytes = zNode;
        }

        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            method: req.method,
            pathname: url.pathname,
            query: Object.fromEntries(url.searchParams.entries()),
            headers: req.headers,
            decodedText: decodedBytes.toString('utf8'),
            rawLen: raw.length,
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('supports all 4 public key placements, gzip, zstd (verified with fzstd), text/plain, binary replay, CookieJar, and non-2xx responses', async () => {
    const client = new RatataHttpClient(baseUrl);

    // 1. Header, Bearer, Body, Query placements
    const rHeader = await client.capture<Record<string, unknown>>(
      { event: '$pageview' },
      { apiKey: 'rat_pk_h1', keyTransport: 'header' },
    );
    expect((rHeader.json?.['headers'] as Record<string, string>)['x-ratata-api-key']).toBe('rat_pk_h1');

    const rBearer = await client.capture<Record<string, unknown>>(
      { event: '$pageview' },
      { apiKey: 'rat_pk_b2', keyTransport: 'bearer' },
    );
    expect((rBearer.json?.['headers'] as Record<string, string>)['authorization']).toBe('Bearer rat_pk_b2');

    const rBody = await client.capture<Record<string, unknown>>(
      { event: '$pageview' },
      { apiKey: 'rat_pk_body3', keyTransport: 'body' },
    );
    expect(JSON.parse(String(rBody.json?.['decodedText']))).toMatchObject({ api_key: 'rat_pk_body3' });

    const rQuery = await client.capture<Record<string, unknown>>(
      { event: '$pageview' },
      { apiKey: 'rat_pk_q4', keyTransport: 'query', contentType: 'text/plain' },
    );
    expect((rQuery.json?.['query'] as Record<string, string>)['api_key']).toBe('rat_pk_q4');
    expect((rQuery.json?.['headers'] as Record<string, string>)['content-type']).toContain('text/plain');

    // 2. gzip and zstd compression
    const rGzip = await client.batch<Record<string, unknown>>(
      { batch: [{ event: 'e_gzip' }] },
      { apiKey: 'rat_pk_gz', encoding: 'gzip' },
    );
    expect(JSON.parse(String(rGzip.json?.['decodedText']))).toMatchObject({ batch: [{ event: 'e_gzip' }] });

    const rZstd = await client.batch<Record<string, unknown>>(
      { batch: [{ event: 'e_zstd' }] },
      { apiKey: 'rat_pk_zstd', encoding: 'zstd' },
    );
    expect(JSON.parse(String(rZstd.json?.['decodedText']))).toMatchObject({ batch: [{ event: 'e_zstd' }] });

    // 3. Binary replay ingest
    const rReplay = await client.ingestReplay<Record<string, unknown>>(
      new Uint8Array([0x52, 0x54, 0x52, 0x50]),
      { apiKey: 'rat_pk_rep', idempotencyKey: 's1:w1:0' },
    );
    expect((rReplay.json?.['headers'] as Record<string, string>)['content-type']).toBe(
      'application/vnd.ratata.rtrp+bin',
    );
    expect((rReplay.json?.['headers'] as Record<string, string>)['idempotency-key']).toBe('s1:w1:0');
    expect(rReplay.json?.['rawLen']).toBe(4);

    // 4. CookieJar capture & replay
    const loginRes = await client.authLogin('admin@ratata.test', 'secret');
    expect(loginRes.setCookies[0]?.httpOnly).toBe(true);
    expect(loginRes.setCookies[0]?.sameSite).toBe('Lax');

    const adminRes = await client.listProjects<Record<string, unknown>>({ type: 'cookie' });
    expect((adminRes.json?.['headers'] as Record<string, string>)['cookie']).toBe(
      'ratata_session=tok_abc123',
    );

    // 5. Non-2xx returned cleanly without throwing
    const rateLimited = await client.request('POST', '/api/v1/rate-limited');
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get('retry-after')).toBe('3');
  });

  it('deletes cookies expired via RFC 6265 Expires and honors Max-Age precedence', () => {
    const jar = new CookieJar();
    const hSet = new Headers();
    hSet.append('Set-Cookie', 'ratata_session=active_tok; HttpOnly; Path=/; SameSite=Lax');
    jar.captureFromHeaders(hSet);
    expect(jar.get('ratata_session')?.value).toBe('active_tok');

    // RFC 6265 Expires in the past (no Max-Age) MUST delete the cookie
    const hExpire = new Headers();
    hExpire.append(
      'Set-Cookie',
      'ratata_session=; HttpOnly; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    );
    jar.captureFromHeaders(hExpire);
    expect(jar.get('ratata_session')).toBeUndefined();
    expect(jar.toCookieHeader()).toBe('');

    // Max-Age positive takes precedence over past Expires per RFC 6265 § 5.3
    const hMaxAgeWins = new Headers();
    hMaxAgeWins.append(
      'Set-Cookie',
      'ratata_session=kept; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    );
    jar.captureFromHeaders(hMaxAgeWins);
    expect(jar.get('ratata_session')?.value).toBe('kept');

    // Max-Age=0 takes precedence over future Expires
    const hZeroWins = new Headers();
    hZeroWins.append(
      'Set-Cookie',
      'ratata_session=gone; Max-Age=0; Expires=Wed, 01 Jan 2099 00:00:00 GMT',
    );
    jar.captureFromHeaders(hZeroWins);
    expect(jar.get('ratata_session')).toBeUndefined();
  });

  it('enforces opts.apiKey precedence in body transport, exposes authMe(), and calls canonical /analytics/{funnels,retention} routes', async () => {
    const client = new RatataHttpClient(baseUrl);

    // Explicit opts.apiKey overrides stale payload.api_key
    const bodyOverride = await client.capture<Record<string, unknown>>(
      { api_key: 'stale_key', event: '$pageview' },
      { apiKey: 'rat_pk_explicit', keyTransport: 'body' },
    );
    expect(JSON.parse(String(bodyOverride.json?.['decodedText']))).toMatchObject({
      api_key: 'rat_pk_explicit',
    });

    const meRes = await client.authMe<Record<string, unknown>>({
      type: 'bearer',
      token: 'rat_sk_test',
    });
    expect(meRes.json?.['pathname']).toBe('/api/auth/me');

    const funnelRes = await client.queryFunnels<Record<string, unknown>>(
      'p1',
      { steps: [] },
      { type: 'bearer', token: 'rat_sk_test' },
      { timeoutMs: 5_000 },
    );
    expect(funnelRes.json?.['pathname']).toBe('/api/admin/projects/p1/analytics/funnels');

    const retentionRes = await client.queryRetention<Record<string, unknown>>(
      'p1',
      { target_event: 'signup' },
      { type: 'bearer', token: 'rat_sk_test' },
      { timeoutMs: 5_000 },
    );
    expect(retentionRes.json?.['pathname']).toBe('/api/admin/projects/p1/analytics/retention');

    const syncRes = await client.triggerWarehouseSync<Record<string, unknown>>(
      'p1',
      'src1',
      { type: 'bearer', token: 'rat_sk_test' },
      {},
      { timeoutMs: 10_000 },
    );
    expect(syncRes.json?.['pathname']).toBe('/api/admin/projects/p1/warehouse/sources/src1/sync');

    const backupRes = await client.runBackup<Record<string, unknown>>(
      { type: 'bearer', token: 'rat_sk_test' },
      { timeoutMs: 10_000 },
    );
    expect(backupRes.json?.['pathname']).toBe('/api/admin/backups/run');
  });
});

describe('Assertions Library (assertions.ts)', () => {
  it('validates pass and fail branches for HTTP, numeric, SLA, monotonicity, and privacy assertions', () => {
    const fakeRes = {
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      rawBody: new Uint8Array(),
      text: '{"a":1,"b":"ok"}',
      json: { a: 1, b: 'ok' },
      durationMs: 42,
      setCookies: [],
    };
    assertStatus(fakeRes, 200);
    expect(() => assertStatus(fakeRes, 202)).toThrow(E2EAssertionError);

    assertJsonShape({ a: 1, b: 2, extra: true }, ['a', 'b']);
    expect(() => assertJsonShape({ a: 1 }, ['a', 'b'])).toThrow(E2EAssertionError);

    assertCloseTo(0.9501, 0.95, 0.001);
    expect(() => assertCloseTo(Number.NaN, 1, 0.1)).toThrow(E2EAssertionError);
    expect(() => assertCloseTo(0.9, 0.95, 0.01)).toThrow(E2EAssertionError);

    assertInRange(50, 0, 100);
    expect(() => assertInRange(101, 0, 100)).toThrow(E2EAssertionError);

    assertLatencyUnder(120, 300);
    expect(() => assertLatencyUnder(350, 300)).toThrow(E2EAssertionError);

    assertMonotonicNonIncreasing([100, 60, 60, 20]);
    expect(() => assertMonotonicNonIncreasing([100, 60, 70])).toThrow(E2EAssertionError);

    const secret = 'SuperSecret!42';
    assertZeroLeakBytes(Buffer.from('completely clean buffer', 'utf8'), [secret]);
    expect(() => assertZeroLeakBytes(Buffer.from(`x ${secret} y`, 'utf8'), [secret])).toThrow(
      E2EAssertionError,
    );
    expect(() =>
      assertZeroLeakBytes(Buffer.from(`x ${secret.toLowerCase()} y`, 'utf8'), [secret]),
    ).toThrow(E2EAssertionError);
    expect(() => assertZeroLeakBytes(Buffer.from(secret, 'utf16le'), [secret])).toThrow(
      E2EAssertionError,
    );
    expect(() =>
      assertZeroLeakBytes(Buffer.from(encodeURIComponent(secret), 'utf8'), [secret]),
    ).toThrow(E2EAssertionError);
    expect(() =>
      assertZeroLeakBytes(
        Buffer.from(Buffer.from(secret, 'utf8').toString('base64'), 'utf8'),
        [secret],
      ),
    ).toThrow(E2EAssertionError);
    expect(() => assertZeroLeakBytes(Buffer.from('abc', 'utf8'), [''])).toThrow(E2EAssertionError);

    assertNoBase64ImagesInJson('{"event":"$pageview","ok":true}');
    expect(() =>
      assertNoBase64ImagesInJson('{"img":"data:image/webp;base64,UklGRh4AAABXRUJQ"}'),
    ).toThrow(E2EAssertionError);
  });

  it('rejects 1-element NaN and Infinity arrays in monotonicity assertions', () => {
    expect(() => assertMonotonicNonDecreasing([Number.NaN])).toThrow(E2EAssertionError);
    expect(() => assertMonotonicNonDecreasing([Number.POSITIVE_INFINITY])).toThrow(
      E2EAssertionError,
    );
    expect(() => assertMonotonicNonIncreasing([Number.NaN])).toThrow(E2EAssertionError);
    expect(() => assertMonotonicNonIncreasing([Number.NEGATIVE_INFINITY])).toThrow(
      E2EAssertionError,
    );
    // Valid 1-element finite arrays still pass
    expect(() => assertMonotonicNonDecreasing([42])).not.toThrow();
    expect(() => assertMonotonicNonIncreasing([42])).not.toThrow();
  });
});

describe('SDK Bridge (sdk-bridge.ts) Fail-Loud & Browser/RN Environment Mocks', () => {
  it('fails loudly with SdkPackageNotBuiltError when package is absent and validates 15-method contract', async () => {
    const emptyDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ratata-empty-repo-'));
    try {
      await expect(
        loadWorkspacePackage('sdk-core', { repoRoot: emptyDir }),
      ).rejects.toThrow(SdkPackageNotBuiltError);
    } finally {
      await fsp.rm(emptyDir, { recursive: true, force: true });
    }

    expect(() => assertSdkPublicContract('sdk-web', { init: () => undefined })).toThrow(
      SdkContractViolationError,
    );

    const completeSdk = {
      init: () => undefined,
      capture: () => undefined,
      screen: () => undefined,
      identify: () => undefined,
      setPersonProperties: () => undefined,
      group: () => undefined,
      register: () => undefined,
      reset: () => undefined,
      flush: async () => undefined,
      getFeatureFlag: () => true,
      getFeatureFlagPayload: () => undefined,
      isFeatureEnabled: () => true,
      onFeatureFlags: () => () => undefined,
      startReplay: () => undefined,
      stopReplay: () => undefined,
    };
    expect(() => assertSdkPublicContract('sdk-core', completeSdk)).not.toThrow();
  });

  it('exercises BrowserEnvMock QuotaExceededError, offline fetch, and live-forwarding 64 KiB sendBeacon', async () => {
    const receivedBodies: string[] = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBodies.push(Buffer.concat(chunks).toString('utf8'));
        res.statusCode = 202;
        res.end('{"accepted":1}');
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;

    const env = createBrowserEnvMock({ localStorageQuotaBytes: 32, beaconQuotaBytes: 65_536 });
    const restore = env.install();
    try {
      env.localStorage.setItem('k1', 'short');
      expect(() => env.localStorage.setItem('k2', 'x'.repeat(64))).toThrow(/quota/i);

      expect(globalThis.navigator).toBe(env.navigator);
      const ok1 = env.navigator.sendBeacon(`http://127.0.0.1:${port}/api/v1/batch`, '{"ok":1}');
      expect(ok1).toBe(true);
      await env.drainBeacons();
      expect(receivedBodies).toEqual(['{"ok":1}']);

      // Exceeding 64 KiB beacon quota returns false synchronously
      const oversized = env.navigator.sendBeacon(
        `http://127.0.0.1:${port}/api/v1/batch`,
        'a'.repeat(70_000),
      );
      expect(oversized).toBe(false);

      // Offline fails fetch cleanly
      env.setOnline(false);
      expect(env.navigator.onLine).toBe(false);
      await expect(fetch(`http://127.0.0.1:${port}/api/v1/batch`)).rejects.toThrow(/offline/i);
    } finally {
      restore();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('exercises ReactNativeEnvMock Expo Go fallback, AppState transitions, and RatataMask props', () => {
    const rn = createReactNativeEnvMock({ nativeModuleAvailable: false });
    expect(rn.nativeModules.RatataReplay).toBeUndefined();
    expect(rn.turboModuleRegistry.get('RatataReplay')).toBeNull();

    const transitions: string[] = [];
    const sub = rn.appState.addEventListener('change', (s) => transitions.push(s));
    rn.setAppState('background');
    rn.setAppState('active');
    sub.remove();
    expect(transitions).toEqual(['background', 'active']);

    const validMask = inspectRatataMaskProps({
      props: { collapsable: false, nativeID: '__ratata_mask__:card', accessibilityLabel: 'Card' },
    });
    expect(validMask.isValid).toBe(true);

    const badMask = inspectRatataMaskProps({
      props: { collapsable: true, nativeID: 'plain', accessibilityLabel: '__ratata_mask__:bad' },
    });
    expect(badMask.isValid).toBe(false);
    expect(badMask.reasons.length).toBe(3);
  });

  it('populates Blob sendBeacon bodyBytes/bodyText offline and when forwarding is disabled, and preserves split UTF-8 in LogRingBuffer', async () => {
    const env = createBrowserEnvMock({ forwardBeaconsToLiveServer: false });
    const blob = new Blob(['{"event":"offline_blob"}'], { type: 'text/plain' });
    expect(env.navigator.sendBeacon('http://127.0.0.1:9/api/v1/batch', blob)).toBe(true);
    await env.drainBeacons();
    expect(env.beaconCalls[0]?.bodyText).toBe('{"event":"offline_blob"}');
    expect(env.beaconCalls[0]?.bodyBytes.byteLength).toBe(24);
    expect(env.beaconCalls[0]?.forwardedStatus).toBeNull();

    const offlineEnv = createBrowserEnvMock({ forwardBeaconsToLiveServer: true });
    offlineEnv.setOnline(false);
    const blob2 = new Blob(['{"event":"net_down"}'], { type: 'text/plain' });
    expect(offlineEnv.navigator.sendBeacon('http://127.0.0.1:9/api/v1/batch', blob2)).toBe(true);
    await offlineEnv.drainBeacons();
    expect(offlineEnv.beaconCalls[0]?.bodyText).toBe('{"event":"net_down"}');
    expect(offlineEnv.beaconCalls[0]?.forwardedStatus).toBeNull();

    // LogRingBuffer split multi-byte UTF-8 integrity check
    const ring = new LogRingBuffer(10, 4096);
    const fullUtf8 = Buffer.from('status: 🚀 Café ✓\n', 'utf8');
    const splitAt = fullUtf8.indexOf(Buffer.from('🚀', 'utf8')) + 2;
    ring.pushChunk(fullUtf8.subarray(0, splitAt));
    ring.pushChunk(fullUtf8.subarray(splitAt));
    ring.flush();
    expect(ring.getLines()).toEqual(['status: 🚀 Café ✓']);
  });
});
