import * as path from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { E2ETestCase, TierNumber } from './tiers/types.js';
import { cleanupAllDocker256mContainersSync } from './harness/docker-256m.js';
import { cleanupAllMcpStdioSync } from './harness/mcp-client.js';
import { cleanupAllPgContainersSync } from './harness/pg-docker.js';
import {
  CliConfigError,
  formatHumanList,
  formatHumanSummary,
  runSuite,
  selectTests,
  type RunnerDeps,
  type RunnerOptions,
} from './harness/runner.js';
import { cleanupAllSpawnedServersSync } from './harness/server.js';
import { registerSyncCleanup } from './harness/signal-cleanup.js';
import { getAllTests, validateRegistry } from './registry.js';

export interface ParsedCliArgs {
  readonly help: boolean;
  readonly list: boolean;
  readonly options: RunnerOptions;
}

const brokenStreams = new WeakSet<Writable>();
const guardedStreams = new WeakSet<Writable>();

function isBenignPipeError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET';
}

function isStreamUnwritable(stream: Writable): boolean {
  return (
    brokenStreams.has(stream) ||
    stream.destroyed ||
    stream.writableEnded ||
    stream.errored !== null ||
    !stream.writable
  );
}

/**
 * Installs an idempotent broken-pipe guard on a Writable stream (such as process.stdout/stderr).
 * Absorbs EPIPE / ERR_STREAM_DESTROYED / ECONNRESET when downstream closes early (e.g., `| head`),
 * records the stream as broken so flushStream() never stalls on a dead 'drain', and preserves
 * fail-loud behavior for unexpected I/O errors (e.g., ENOSPC / EIO).
 */
export function installBrokenPipeGuard(stream: Writable): void {
  if (guardedStreams.has(stream)) {
    return;
  }
  guardedStreams.add(stream);
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (isBenignPipeError(err)) {
      brokenStreams.add(stream);
      return;
    }
    throw err;
  });
}

/**
 * Drains all buffered bytes on a Writable stream (including >64 KiB Linux pipe buffers)
 * before calling process.exit(code). Handles backpressure ('drain' when writableNeedDrain &&
 * writableLength > 0), trailing write barriers (write('', cb)), already-broken streams, and
 * mid-flush EPIPE/close without hanging or altering the caller's exit code.
 */
export function flushStream(stream: Writable): Promise<void> {
  return new Promise<void>((resolve) => {
    if (isStreamUnwritable(stream)) {
      resolve();
      return;
    }

    let settled = false;

    const onClose = (): void => {
      finish(false);
    };

    const onError = (err: NodeJS.ErrnoException): void => {
      if (isBenignPipeError(err)) {
        brokenStreams.add(stream);
      }
      finish(false);
    };

    const finish = (deferErrorDetach: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      stream.off('close', onClose);
      stream.off('drain', onDrain);
      if (deferErrorDetach) {
        process.nextTick(() => {
          stream.off('error', onError);
        });
      } else {
        stream.off('error', onError);
      }
      resolve();
    };

    const writeBarrier = (): void => {
      if (isStreamUnwritable(stream)) {
        finish(false);
        return;
      }
      try {
        stream.write('', (err?: Error | null) => {
          if (err !== null && err !== undefined && isBenignPipeError(err)) {
            brokenStreams.add(stream);
            finish(true);
            return;
          }
          finish(false);
        });
      } catch (err) {
        if (isBenignPipeError(err)) {
          brokenStreams.add(stream);
        }
        finish(false);
      }
    };

    const onDrain = (): void => {
      writeBarrier();
    };

    stream.once('error', onError);
    stream.once('close', onClose);

    if (stream.writableNeedDrain && stream.writableLength > 0) {
      stream.once('drain', onDrain);
    } else {
      writeBarrier();
    }
  });
}

export const CLI_USAGE = `Usage: npm run e2e -- [options]

Options:
  --tier <1|2|3|4|all>   Filter by tier (default: all)
  --filter <regex>       Case-insensitive regex over id, name, featureArea, tags
  --list                 List matching tests and exit 0 (no SUT spawned)
  --json                 Emit machine-readable JSON to stdout
  --fail-fast            Stop immediately on first failure/error
  --timeout <ms>         Per-test timeout in ms (>= 100, default: 30000)
  --binary <path>        Path to ratata-server executable
  --base-url <url>       Attach to already-running ratata-server (http/https)
  -h, --help             Show this help message and exit 0

Exit Codes:
  0  All selected tests passed, or --list / --help succeeded
  1  One or more tests failed/errored (including missing SUT binary/infra)
  2  Invalid CLI usage, duplicate test IDs, or zero tests selected for live run
`;

function parseTierValue(raw: string): TierNumber | 'all' {
  if (raw === 'all') return 'all';
  if (raw === '1') return 1;
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  if (raw === '4') return 4;
  throw new CliConfigError(
    'INVALID_TIER',
    `Invalid --tier value "${raw}". Expected one of: 1, 2, 3, 4, all.`,
  );
}

function parseTimeoutValue(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliConfigError(
      'INVALID_TIMEOUT',
      `Invalid --timeout value "${raw}". Expected positive integer >= 100.`,
    );
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < 100) {
    throw new CliConfigError(
      'INVALID_TIMEOUT',
      `Invalid --timeout value "${raw}". Must be >= 100 ms.`,
    );
  }
  return num;
}

function parseBaseUrlValue(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliConfigError('INVALID_BASE_URL', `Invalid --base-url "${raw}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliConfigError(
      'INVALID_BASE_URL',
      `--base-url protocol must be http: or https:, got "${parsed.protocol}"`,
    );
  }
  return raw;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let help = false;
  let list = false;
  let tier: TierNumber | 'all' = 'all';
  let filterRaw: string | null = null;
  let filterRegex: RegExp | null = null;
  let failFast = false;
  let timeoutMs = 30_000;
  let timeoutExplicit = false;
  let binaryPath: string | undefined;
  let baseUrl: string | undefined;
  let json = false;

  const readFlagValue = (flag: string, inlineVal: string | undefined, idx: number): { value: string; nextIdx: number } => {
    if (inlineVal !== undefined) {
      if (inlineVal === '') {
        throw new CliConfigError('MISSING_FLAG_VALUE', `Missing value for ${flag}`);
      }
      return { value: inlineVal, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new CliConfigError('MISSING_FLAG_VALUE', `Missing value for ${flag}`);
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token === '--') {
      continue;
    }
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }
    if (token === '--list') {
      list = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--fail-fast') {
      failFast = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (flag === '--tier') {
      const { value, nextIdx } = readFlagValue(flag, inlineVal, i);
      i = nextIdx;
      tier = parseTierValue(value);
      continue;
    }
    if (flag === '--filter') {
      const { value, nextIdx } = readFlagValue(flag, inlineVal, i);
      i = nextIdx;
      filterRaw = value;
      try {
        filterRegex = new RegExp(value, 'i');
      } catch (err) {
        throw new CliConfigError(
          'INVALID_FILTER_REGEX',
          `Invalid --filter regex "${value}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }
    if (flag === '--timeout') {
      const { value, nextIdx } = readFlagValue(flag, inlineVal, i);
      i = nextIdx;
      timeoutMs = parseTimeoutValue(value);
      timeoutExplicit = true;
      continue;
    }
    if (flag === '--binary') {
      const { value, nextIdx } = readFlagValue(flag, inlineVal, i);
      i = nextIdx;
      if (value.trim() === '') {
        throw new CliConfigError('INVALID_BINARY_PATH', '--binary path must not be empty');
      }
      binaryPath = value;
      continue;
    }
    if (flag === '--base-url') {
      const { value, nextIdx } = readFlagValue(flag, inlineVal, i);
      i = nextIdx;
      baseUrl = parseBaseUrlValue(value);
      continue;
    }

    throw new CliConfigError('UNKNOWN_FLAG', `Unknown CLI argument: "${token}"`);
  }

  return {
    help,
    list,
    options: {
      tier,
      filterRegex,
      filterRaw,
      failFast,
      timeoutMs,
      timeoutExplicit,
      binaryPath,
      baseUrl,
      json,
    },
  };
}

export interface MainOverrides {
  readonly tests?: readonly E2ETestCase[];
  readonly deps?: Partial<RunnerDeps>;
  readonly stdoutWrite?: (chunk: string) => void;
  readonly stderrWrite?: (chunk: string) => void;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  overrides: MainOverrides = {},
): Promise<number> {
  const stdoutWrite =
    overrides.stdoutWrite ??
    ((s: string): void => {
      if (!isStreamUnwritable(process.stdout)) {
        process.stdout.write(s);
      }
    });
  const stderrWrite =
    overrides.stderrWrite ??
    ((s: string): void => {
      if (!isStreamUnwritable(process.stderr)) {
        process.stderr.write(s);
      }
    });

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliConfigError) {
      stderrWrite(`Error [${err.code}]: ${err.message}\n\n${CLI_USAGE}`);
      return 2;
    }
    stderrWrite(`Unexpected CLI error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.help) {
    stdoutWrite(CLI_USAGE);
    return 0;
  }

  let allTests: readonly E2ETestCase[];
  try {
    allTests = overrides.tests !== undefined ? overrides.tests : getAllTests();
    validateRegistry(allTests);
  } catch (err) {
    if (err instanceof CliConfigError) {
      stderrWrite(`Registry Error [${err.code}]: ${err.message}\n`);
      return 2;
    }
    stderrWrite(`Unexpected Registry Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.list) {
    const selected = selectTests(allTests, {
      tier: parsed.options.tier,
      filterRegex: parsed.options.filterRegex,
    });
    if (parsed.options.json) {
      const byTier: Record<TierNumber, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
      for (const t of selected) {
        byTier[t.tier] += 1;
      }
      const payload = {
        schemaVersion: 1,
        total: selected.length,
        totalRegistered: allTests.length,
        byTier,
        tests: selected.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          tier: t.tier,
          featureArea: t.featureArea,
          featureAreas: t.featureAreas ?? [t.featureArea],
          projectFeatures: t.projectFeatures,
          requirements: t.requirements,
          tags: t.tags ?? [],
        })),
      };
      stdoutWrite(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stdoutWrite(formatHumanList(selected));
    }
    return 0;
  }

  try {
    const summary = await runSuite(allTests, parsed.options, {
      ...overrides.deps,
      stdoutWrite,
      stderrWrite,
    });
    if (parsed.options.json) {
      stdoutWrite(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      stdoutWrite(formatHumanSummary(summary));
    }
    return summary.failed === 0 && summary.errored === 0 && summary.passed === summary.selected
      ? 0
      : 1;
  } catch (err) {
    if (err instanceof CliConfigError) {
      stderrWrite(`Config Error [${err.code}]: ${err.message}\n`);
      return 2;
    }
    stderrWrite(`Fatal Runner Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  installBrokenPipeGuard(process.stdout);
  installBrokenPipeGuard(process.stderr);
  registerSyncCleanup(cleanupAllSpawnedServersSync);
  registerSyncCleanup(cleanupAllPgContainersSync);
  registerSyncCleanup(cleanupAllDocker256mContainersSync);
  registerSyncCleanup(cleanupAllMcpStdioSync);
  void (async () => {
    let exitCode: number;
    try {
      exitCode = await main(process.argv.slice(2));
    } catch (err) {
      if (!isStreamUnwritable(process.stderr)) {
        process.stderr.write(
          `Fatal CLI Error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      exitCode = 1;
    }
    await Promise.all([
      flushStream(process.stdout),
      flushStream(process.stderr),
    ]);
    process.exit(exitCode);
  })();
}
