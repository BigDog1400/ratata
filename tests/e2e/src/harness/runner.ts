import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  FEATURE_AREA_IDS,
  type E2ETestCase,
  type FeatureAreaId,
  type IsolatedServerOverrides,
  type ManagedServerHandle,
  type McpStdioFactoryOptions,
  type ProvisionedProject,
  type ResolvedRunnerConfig,
  type ServerS3EnvConfig,
  type SuiteSummary,
  type TestArtifactDiagnostic,
  type TestContext,
  type TestRunResult,
  type TestStatus,
  type TierBreakdown,
  type TierNumber,
} from '../tiers/types.js';
import { E2EAssertionError } from './assertions.js';
import * as docker256mModule from './docker-256m.js';
import { RatataHttpClient } from './http-client.js';
import {
  McpHttpClient,
  createRatataMcpStdioClient,
  type McpHttpClientOptions,
  type McpStdioClient,
} from './mcp-client.js';
import { startPgDocker, type PgDockerInstance } from './pg-docker.js';
import { startS3Mock, type S3MockServer } from './s3-mock.js';
import * as sdkBridgeModule from './sdk-bridge.js';
import {
  SUTUnavailableError,
  connectExternalServer,
  getE2ERoot,
  getRepoRoot,
  resolveServerBinary,
  runServerSubcommand,
  spawnRatataServer,
} from './server.js';

export class CliConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CliConfigError';
    this.code = code;
  }
}

export class TestTimeoutError extends Error {
  readonly code = 'TEST_TIMEOUT';

  constructor(testId: string, timeoutMs: number) {
    super(`Test "${testId}" exceeded timeout of ${timeoutMs} ms`);
    this.name = 'TestTimeoutError';
  }
}

export class CleanupError extends Error {
  readonly code = 'CLEANUP_FAILED';

  constructor(message: string) {
    super(message);
    this.name = 'CleanupError';
  }
}

export interface RunnerOptions {
  readonly tier: TierNumber | 'all';
  readonly filterRegex: RegExp | null;
  readonly filterRaw: string | null;
  readonly failFast: boolean;
  readonly timeoutMs: number;
  readonly timeoutExplicit: boolean;
  readonly binaryPath?: string;
  readonly baseUrl?: string;
  readonly json: boolean;
  readonly adminEmail?: string;
  readonly adminPassword?: string;
}

export interface RunnerDeps {
  readonly spawnServer: typeof spawnRatataServer;
  readonly connectExternal: typeof connectExternalServer;
  readonly startS3Mock: typeof startS3Mock;
  readonly startPostgres: typeof startPgDocker;
  readonly runSubcommand: typeof runServerSubcommand;
  readonly resolveBinary: typeof resolveServerBinary;
  readonly stdoutWrite: (chunk: string) => void;
  readonly stderrWrite: (chunk: string) => void;
}

const DEFAULT_DEPS: RunnerDeps = {
  spawnServer: spawnRatataServer,
  connectExternal: connectExternalServer,
  startS3Mock,
  startPostgres: startPgDocker,
  runSubcommand: runServerSubcommand,
  resolveBinary: resolveServerBinary,
  stdoutWrite: (chunk: string) => {
    process.stdout.write(chunk);
  },
  stderrWrite: (chunk: string) => {
    process.stderr.write(chunk);
  },
};

export function selectTests(
  tests: readonly E2ETestCase[],
  filters: { readonly tier: TierNumber | 'all'; readonly filterRegex: RegExp | null },
): E2ETestCase[] {
  const seenIds = new Set<string>();
  for (const t of tests) {
    if (seenIds.has(t.id)) {
      throw new CliConfigError('DUPLICATE_TEST_ID', `Duplicate E2E test ID registered: "${t.id}"`);
    }
    seenIds.add(t.id);
  }

  const filtered = tests.filter((t) => {
    if (filters.tier !== 'all' && t.tier !== filters.tier) {
      return false;
    }
    if (filters.filterRegex !== null) {
      const haystacks: string[] = [
        t.id,
        t.name,
        t.featureArea,
        ...(t.featureAreas ?? []),
        ...(t.tags ?? []),
      ];
      return haystacks.some((h) => filters.filterRegex?.test(h) ?? false);
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.featureArea !== b.featureArea) {
      return a.featureArea < b.featureArea ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return filtered;
}

function createEmptyTierBreakdown(): {
  total: number;
  passed: number;
  failed: number;
  errored: number;
} {
  return { total: 0, passed: 0, failed: 0, errored: 0 };
}

function buildServerS3Config(s3: S3MockServer, bucket = 'ratata-e2e'): ServerS3EnvConfig {
  return {
    endpoint: s3.endpoint,
    bucket,
    accessKey: s3.accessKeyId,
    secretKey: s3.secretAccessKey,
  };
}

function extractStringField(
  obj: unknown,
  candidateKeys: readonly string[],
): string | undefined {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    return undefined;
  }
  const rec = obj as Record<string, unknown>;
  for (const key of candidateKeys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return undefined;
}

function classifyError(err: unknown): {
  readonly status: TestStatus;
  readonly code: string;
  readonly message: string;
  readonly stack?: string;
} {
  if (err instanceof E2EAssertionError) {
    return {
      status: 'fail',
      code: err.code,
      message: err.message,
      stack: err.stack,
    };
  }
  if (err instanceof SUTUnavailableError) {
    return {
      status: 'error',
      code: err.code,
      message: err.message,
      stack: err.stack,
    };
  }
  if (err instanceof TestTimeoutError) {
    return {
      status: 'error',
      code: err.code,
      message: err.message,
      stack: err.stack,
    };
  }
  if (err instanceof CleanupError) {
    return {
      status: 'error',
      code: err.code,
      message: err.message,
      stack: err.stack,
    };
  }
  if (err instanceof Error) {
    const customCode =
      'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : err.name || 'UNHANDLED_ERROR';
    return {
      status: 'error',
      code: customCode,
      message: err.message,
      stack: err.stack,
    };
  }
  return {
    status: 'error',
    code: 'UNHANDLED_ERROR',
    message: String(err),
  };
}

async function provisionProjectViaAdminApi(
  http: RatataHttpClient,
  server: ManagedServerHandle,
  projectName: string,
): Promise<ProvisionedProject> {
  const loginRes = await http.authLogin(server.adminEmail, server.adminPassword);
  if (loginRes.status < 200 || loginRes.status >= 300) {
    throw new E2EAssertionError(
      'PROJECT_PROVISION_LOGIN_FAILED',
      `Admin login failed during createProject (HTTP ${loginRes.status}): ${loginRes.text.slice(0, 300)}`,
    );
  }

  const adminCookie = http.cookieJar.toCookieHeader();
  if (adminCookie === '') {
    throw new E2EAssertionError(
      'PROJECT_PROVISION_COOKIE_MISSING',
      'Admin login succeeded without setting a session cookie',
    );
  }

  const auth = { type: 'cookie' as const, cookieHeader: adminCookie };
  const projRes = await http.createProject({ name: projectName }, auth);
  if (projRes.status < 200 || projRes.status >= 300) {
    throw new E2EAssertionError(
      'PROJECT_PROVISION_CREATE_FAILED',
      `Failed creating project "${projectName}" (HTTP ${projRes.status}): ${projRes.text.slice(0, 300)}`,
    );
  }

  const projectId = extractStringField(projRes.json, ['id', 'project_id']);
  if (projectId === undefined) {
    throw new E2EAssertionError(
      'PROJECT_PROVISION_ID_MISSING',
      `Create project response missing id/project_id: ${projRes.text.slice(0, 300)}`,
    );
  }

  const createScopedKey = async (
    kind: 'public' | 'secret' | 'mcp',
    expectedPrefix: string,
  ): Promise<string> => {
    const keyRes = await http.createKey(
      projectId,
      { name: `${projectName}-${kind}`, kind, type: kind, scope: kind },
      auth,
    );
    if (keyRes.status < 200 || keyRes.status >= 300) {
      throw new E2EAssertionError(
        'PROJECT_PROVISION_KEY_FAILED',
        `Failed creating ${kind} key for project ${projectId} (HTTP ${keyRes.status}): ${keyRes.text.slice(0, 300)}`,
      );
    }
    const rawKey = extractStringField(keyRes.json, ['key', 'raw_key', 'token', 'api_key', 'secret']);
    if (rawKey === undefined || !rawKey.startsWith(expectedPrefix)) {
      throw new E2EAssertionError(
        'PROJECT_PROVISION_KEY_INVALID',
        `Created ${kind} key did not start with "${expectedPrefix}": ${keyRes.text.slice(0, 300)}`,
      );
    }
    return rawKey;
  };

  const publicKey = await createScopedKey('public', 'rat_pk_');
  const secretKey = await createScopedKey('secret', 'rat_sk_');
  const mcpKey = await createScopedKey('mcp', 'rat_mcp_');

  return {
    projectId,
    name: projectName,
    publicKey,
    secretKey,
    mcpKey,
    adminCookie,
  };
}

export async function runSuite(
  allTests: readonly E2ETestCase[],
  options: RunnerOptions,
  partialDeps: Partial<RunnerDeps> = {},
): Promise<SuiteSummary> {
  const deps: RunnerDeps = { ...DEFAULT_DEPS, ...partialDeps };
  const selected = selectTests(allTests, {
    tier: options.tier,
    filterRegex: options.filterRegex,
  });

  if (selected.length === 0) {
    throw new CliConfigError(
      'NO_TESTS_SELECTED',
      `Zero E2E tests matched tier=${String(options.tier)}${options.filterRaw !== null ? ` filter=${options.filterRaw}` : ''}`,
    );
  }

  const defaultAdminEmail = options.adminEmail ?? 'admin@ratata.test';
  const defaultAdminPassword = options.adminPassword ?? 'RatataE2E!Pass123';
  const resolvedConfig: ResolvedRunnerConfig = {
    repoRoot: getRepoRoot(),
    e2eRoot: getE2ERoot(),
    binaryPath: options.binaryPath,
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
    defaultAdminEmail,
    defaultAdminPassword,
  };

  const suiteStartMs = performance.now();
  const startedAt = new Date().toISOString();

  const progressWrite = options.json ? deps.stderrWrite : deps.stdoutWrite;

  // Shared suite-level resources
  let sharedS3Mock: S3MockServer | undefined;
  let sharedServer: ManagedServerHandle | undefined;
  let sharedServerError: Error | undefined;
  let sharedPg: PgDockerInstance | undefined;
  let sharedPgError: Error | undefined;

  const needsSharedServer = selected.some(
    (t) => t.requirements.requiresServer !== false && t.requirements.isolatedServer !== true,
  );

  if (needsSharedServer) {
    try {
      if (options.baseUrl !== undefined) {
        sharedServer = await deps.connectExternal(options.baseUrl, {
          adminEmail: defaultAdminEmail,
          adminPassword: defaultAdminPassword,
        });
      } else {
        sharedS3Mock = await deps.startS3Mock({ initialBuckets: ['ratata-e2e'] });
        const s3Config = buildServerS3Config(sharedS3Mock, 'ratata-e2e');
        sharedServer = await deps.spawnServer({
          binaryPath: options.binaryPath,
          adminEmail: defaultAdminEmail,
          adminPassword: defaultAdminPassword,
          s3Config,
        });
      }
    } catch (err) {
      sharedServerError = err instanceof Error ? err : new Error(String(err));
      if (sharedS3Mock !== undefined) {
        await sharedS3Mock.close().catch(() => undefined);
        sharedS3Mock = undefined;
      }
    }
  }

  const results: TestRunResult[] = [];
  let abortedEarly = false;

  try {
    for (const test of selected) {
      const testStartPerf = performance.now();
      const testStartedAt = new Date().toISOString();
      const allAreas: readonly FeatureAreaId[] =
        test.featureAreas !== undefined && test.featureAreas.length > 0
          ? test.featureAreas
          : [test.featureArea];

      const requiresServer = test.requirements.requiresServer !== false;
      const isIsolated = test.requirements.isolatedServer === true;

      const cleanups: Array<() => Promise<void> | void> = [];
      const customDiagnostics: Record<string, unknown> = {};
      let activeServer: ManagedServerHandle | undefined;
      let activeS3: S3MockServer | undefined;
      let activeHttp: RatataHttpClient | undefined;
      let testError: unknown;

      const effectiveTimeoutMs = options.timeoutExplicit
        ? options.timeoutMs
        : (test.timeoutMs ?? options.timeoutMs);

      const controller = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      try {
        // 1. Acquire server & S3 mock according to test requirements
        if (requiresServer) {
          if (isIsolated) {
            if (options.baseUrl !== undefined && options.binaryPath === undefined) {
              // Isolated tests need a local binary; try resolving binary first
              deps.resolveBinary(options.binaryPath);
            }
            if (test.requirements.requiresS3Mock) {
              activeS3 = await deps.startS3Mock({ initialBuckets: ['ratata-e2e'] });
              const s3Ref = activeS3;
              cleanups.push(() => s3Ref.close());
            }
            activeServer = await deps.spawnServer({
              binaryPath: options.binaryPath,
              adminEmail: defaultAdminEmail,
              adminPassword: defaultAdminPassword,
              s3Config: activeS3 !== undefined ? buildServerS3Config(activeS3) : undefined,
            });
            const srvRef = activeServer;
            cleanups.push(() => srvRef.stop());
          } else {
            if (sharedServerError !== undefined || sharedServer === undefined) {
              throw (
                sharedServerError ??
                new SUTUnavailableError('SERVER_BOOT_FAILED', 'Shared ratata-server is unavailable')
              );
            }
            activeServer = sharedServer;
            activeS3 = sharedS3Mock;
          }
        } else if (test.requirements.requiresS3Mock) {
          activeS3 = await deps.startS3Mock({ initialBuckets: ['ratata-e2e'] });
          const s3Ref = activeS3;
          cleanups.push(() => s3Ref.close());
        }

        // 2. Lazily provision shared PostgreSQL container when requested
        if (test.requirements.requiresPostgres) {
          if (sharedPg === undefined && sharedPgError === undefined) {
            try {
              sharedPg = await deps.startPostgres({ seedDefaultSchema: true });
            } catch (err) {
              sharedPgError = new SUTUnavailableError(
                'INFRA_UNAVAILABLE',
                `Failed starting PostgreSQL Docker container: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          if (sharedPgError !== undefined || sharedPg === undefined) {
            throw (
              sharedPgError ??
              new SUTUnavailableError('INFRA_UNAVAILABLE', 'PostgreSQL Docker container unavailable')
            );
          }
        }

        // 3. Build per-test HTTP client & TestContext
        activeHttp = new RatataHttpClient(
          activeServer?.baseUrl ?? 'http://127.0.0.1:0',
          {
            defaultTimeoutMs: Math.min(effectiveTimeoutMs, 30_000),
            signal: controller.signal,
          },
        );

        const getActiveServerOrThrow = (): ManagedServerHandle => {
          if (activeServer === undefined) {
            throw new SUTUnavailableError(
              'SERVER_BOOT_FAILED',
              `Test "${test.id}" declared requiresServer: false and has no active server handle`,
            );
          }
          return activeServer;
        };

        const ctx: TestContext = {
          test,
          signal: controller.signal,
          config: resolvedConfig,
          get server(): ManagedServerHandle {
            return getActiveServerOrThrow();
          },
          http: activeHttp,
          s3Mock: activeS3,
          pg: test.requirements.requiresPostgres ? sharedPg : undefined,
          docker256m: docker256mModule,
          sdkBridge: sdkBridgeModule,
          mcpHttp(mcpOpts?: Partial<McpHttpClientOptions>): McpHttpClient {
            const endpoint =
              mcpOpts?.endpoint ?? `${getActiveServerOrThrow().baseUrl}/mcp`;
            const client = new McpHttpClient({
              ...mcpOpts,
              endpoint,
            });
            cleanups.push(() => client.close());
            return client;
          },
          mcpStdio(mcpOpts: McpStdioFactoryOptions): McpStdioClient {
            const srv = activeServer;
            const dataDir = mcpOpts.dataDir ?? srv?.dataDir;
            if (dataDir === undefined) {
              throw new SUTUnavailableError(
                'ISOLATED_SERVER_REQUIRES_BINARY',
                'mcpStdio requires a local server dataDir (or explicit dataDir option)',
              );
            }
            const binaryPath = deps.resolveBinary(mcpOpts.binaryPath ?? options.binaryPath);
            const client = createRatataMcpStdioClient({
              binaryPath,
              dataDir,
              projectId: mcpOpts.projectId,
              extraArgs: mcpOpts.extraArgs,
              env: mcpOpts.env,
              timeoutMs: mcpOpts.timeoutMs,
            });
            cleanups.push(() => client.close());
            return client;
          },
          createProject(name?: string): Promise<ProvisionedProject> {
            const srv = getActiveServerOrThrow();
            const projName = name ?? `${test.id.toLowerCase()}-${Date.now()}`;
            return provisionProjectViaAdminApi(activeHttp as RatataHttpClient, srv, projName);
          },
          async spawnIsolatedServer(
            overrides?: IsolatedServerOverrides,
          ): Promise<ManagedServerHandle> {
            const srv = await deps.spawnServer({
              binaryPath: options.binaryPath,
              adminEmail: defaultAdminEmail,
              adminPassword: defaultAdminPassword,
              ...overrides,
            });
            cleanups.push(() => srv.stop());
            return srv;
          },
          runServerCli(subcommand, args, cliOpts) {
            const dataDir = cliOpts?.dataDir ?? getActiveServerOrThrow().dataDir;
            if (dataDir === undefined) {
              throw new SUTUnavailableError(
                'ISOLATED_SERVER_REQUIRES_BINARY',
                `runServerCli("${subcommand}") requires a local server dataDir`,
              );
            }
            return deps.runSubcommand(subcommand, args ?? [], {
              binaryPath: options.binaryPath,
              dataDir,
              encryptionKey: cliOpts?.encryptionKey ?? activeServer?.encryptionKey,
              s3Config: cliOpts?.s3Config ?? activeServer?.s3Config,
              envOverrides: cliOpts?.envOverrides,
              timeoutMs: cliOpts?.timeoutMs,
            });
          },
          async createTempDir(prefix = 'ratata-e2e-tmp-'): Promise<string> {
            const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
            cleanups.push(async () => {
              await fsp.rm(dir, { recursive: true, force: true });
            });
            return dir;
          },
          addCleanup(fn) {
            cleanups.push(fn);
          },
          logDiagnostic(key, value) {
            customDiagnostics[key] = value;
          },
        };

        // 4. Execute test raced against per-test timeout
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            const err = new TestTimeoutError(test.id, effectiveTimeoutMs);
            controller.abort(err);
            reject(err);
          }, effectiveTimeoutMs);
        });

        await Promise.race([test.run(ctx), timeoutPromise]);
      } catch (err) {
        testError = err;
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }

        // Guaranteed LIFO cleanup even on failure or timeout
        const cleanupErrors: string[] = [];
        for (let i = cleanups.length - 1; i >= 0; i--) {
          const fn = cleanups[i];
          if (fn === undefined) continue;
          try {
            await fn();
          } catch (cleanupErr) {
            cleanupErrors.push(
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            );
          }
        }
        if (cleanupErrors.length > 0) {
          customDiagnostics['cleanupErrors'] = cleanupErrors;
        }
        if (testError === undefined && cleanupErrors.length > 0) {
          testError = new CleanupError(
            `Test "${test.id}" passed but ${cleanupErrors.length} cleanup hook(s) failed: ${cleanupErrors.join('; ')}`,
          );
        }
      }

      const durationMs = performance.now() - testStartPerf;
      const testFinishedAt = new Date().toISOString();

      let result: TestRunResult;
      if (testError === undefined) {
        result = {
          id: test.id,
          name: test.name,
          tier: test.tier,
          featureArea: test.featureArea,
          featureAreas: allAreas,
          status: 'pass',
          durationMs,
          startedAt: testStartedAt,
          finishedAt: testFinishedAt,
        };
      } else {
        const classified = classifyError(testError);
        const logs = activeServer?.getLogs();
        const diagnostics: TestArtifactDiagnostic = {
          serverStderrTail: logs?.stderr.slice(-40),
          serverStdoutTail: logs?.stdout.slice(-20),
          lastHttpExchange: activeHttp?.getLastExchange(),
          details: Object.keys(customDiagnostics).length > 0 ? customDiagnostics : undefined,
        };
        result = {
          id: test.id,
          name: test.name,
          tier: test.tier,
          featureArea: test.featureArea,
          featureAreas: allAreas,
          status: classified.status,
          durationMs,
          startedAt: testStartedAt,
          finishedAt: testFinishedAt,
          error: {
            code: classified.code,
            message: classified.message,
            stack: classified.stack,
          },
          diagnostics,
        };
      }

      results.push(result);
      const badge = result.status === 'pass' ? 'PASS' : result.status === 'fail' ? 'FAIL' : 'ERR ';
      progressWrite(
        `[${badge}] ${result.id} (${result.durationMs.toFixed(0)}ms) ${result.name}${result.error !== undefined ? ` — ${result.error.code}: ${result.error.message.split('\n')[0] ?? ''}` : ''}\n`,
      );

      if (options.failFast && result.status !== 'pass') {
        abortedEarly = true;
        break;
      }
    }
  } finally {
    if (sharedPg !== undefined) {
      await sharedPg.stop().catch(() => undefined);
    }
    if (sharedServer !== undefined) {
      await sharedServer.stop().catch(() => undefined);
    }
    if (sharedS3Mock !== undefined) {
      await sharedS3Mock.close().catch(() => undefined);
    }
  }

  const byTierMutable: Record<TierNumber, { total: number; passed: number; failed: number; errored: number }> = {
    1: createEmptyTierBreakdown(),
    2: createEmptyTierBreakdown(),
    3: createEmptyTierBreakdown(),
    4: createEmptyTierBreakdown(),
  };
  const byAreaMutable: Partial<
    Record<FeatureAreaId, { total: number; passed: number; failed: number; errored: number }>
  > = {};

  let passed = 0;
  let failed = 0;
  let errored = 0;

  for (const r of results) {
    const tBucket = byTierMutable[r.tier];
    tBucket.total += 1;
    if (r.status === 'pass') {
      passed += 1;
      tBucket.passed += 1;
    } else if (r.status === 'fail') {
      failed += 1;
      tBucket.failed += 1;
    } else {
      errored += 1;
      tBucket.errored += 1;
    }

    let faBucket = byAreaMutable[r.featureArea];
    if (faBucket === undefined) {
      faBucket = createEmptyTierBreakdown();
      byAreaMutable[r.featureArea] = faBucket;
    }
    faBucket.total += 1;
    if (r.status === 'pass') faBucket.passed += 1;
    else if (r.status === 'fail') faBucket.failed += 1;
    else faBucket.errored += 1;
  }

  const finishedAt = new Date().toISOString();
  const durationMs = performance.now() - suiteStartMs;

  return {
    schemaVersion: 1,
    startedAt,
    finishedAt,
    durationMs,
    filters: {
      tier: options.tier,
      filterRegex: options.filterRaw,
      failFast: options.failFast,
      timeoutMs: options.timeoutMs,
    },
    totalRegistered: allTests.length,
    selected: selected.length,
    passed,
    failed,
    errored,
    abortedEarly,
    byTier: byTierMutable as Readonly<Record<TierNumber, TierBreakdown>>,
    byFeatureArea: byAreaMutable as Readonly<Partial<Record<FeatureAreaId, TierBreakdown>>>,
    results,
  };
}

export function formatHumanSummary(summary: SuiteSummary): string {
  const lines: string[] = [
    '',
    '=== Ratata E2E Suite Summary ===',
    `Selected: ${summary.selected} / Registered: ${summary.totalRegistered}`,
    `Passed: ${summary.passed} | Failed: ${summary.failed} | Errored: ${summary.errored}${summary.abortedEarly ? ' (aborted early via --fail-fast)' : ''}`,
    `Duration: ${summary.durationMs.toFixed(0)} ms`,
    '',
    'By Tier:',
  ];
  for (const tier of [1, 2, 3, 4] as const) {
    const b = summary.byTier[tier];
    if (b.total > 0) {
      lines.push(
        `  Tier ${tier}: total=${b.total}, passed=${b.passed}, failed=${b.failed}, errored=${b.errored}`,
      );
    }
  }
  const areas = FEATURE_AREA_IDS.filter((id) => summary.byFeatureArea[id] !== undefined);
  if (areas.length > 0) {
    lines.push('', 'By Feature Area:');
    for (const id of areas) {
      const b = summary.byFeatureArea[id];
      if (b !== undefined) {
        lines.push(
          `  ${id}: total=${b.total}, passed=${b.passed}, failed=${b.failed}, errored=${b.errored}`,
        );
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function formatHumanList(tests: readonly E2ETestCase[]): string {
  const byTier: Record<TierNumber, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const t of tests) {
    byTier[t.tier] += 1;
  }
  const lines: string[] = [
    `Ratata E2E Tests (${tests.length} matching | T1=${byTier[1]} T2=${byTier[2]} T3=${byTier[3]} T4=${byTier[4]})`,
  ];
  if (tests.length === 0) {
    lines.push('  (no E2E tests registered for current selection)');
  } else {
    for (const t of tests) {
      lines.push(`  [T${t.tier}][${t.featureArea}] ${t.id} — ${t.name}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
