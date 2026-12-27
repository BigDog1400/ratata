import type * as docker256mModule from '../harness/docker-256m.js';
import type { RatataHttpClient } from '../harness/http-client.js';
import type {
  McpHttpClient,
  McpHttpClientOptions,
  McpStdioClient,
} from '../harness/mcp-client.js';
import type { PgDockerInstance } from '../harness/pg-docker.js';
import type { S3MockServer } from '../harness/s3-mock.js';
import type * as sdkBridgeModule from '../harness/sdk-bridge.js';

export type TierNumber = 1 | 2 | 3 | 4;

export const FEATURE_AREA_IDS = [
  'FA-01',
  'FA-02',
  'FA-03',
  'FA-04',
  'FA-05',
  'FA-06',
  'FA-07',
  'FA-08',
  'FA-09',
  'FA-10',
  'FA-11',
  'FA-12',
  'FA-13',
] as const;

export type FeatureAreaId = (typeof FEATURE_AREA_IDS)[number];

export interface FeatureAreaMetadata {
  readonly id: FeatureAreaId;
  readonly name: string;
  readonly projectFeatures: readonly number[];
  readonly tier1Min: number;
  readonly tier2Min: number;
}

export const FEATURE_AREA_META: Readonly<Record<FeatureAreaId, FeatureAreaMetadata>> = {
  'FA-01': {
    id: 'FA-01',
    name: 'Event Ingestion, Batching, Compression & Idempotency',
    projectFeatures: [4, 5, 6],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-02': {
    id: 'FA-02',
    name: 'Identity Resolution, Persons, Aliases & Session Lifecycle',
    projectFeatures: [7],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-03': {
    id: 'FA-03',
    name: 'B2B Multi-Tenant Groups & Group Identification',
    projectFeatures: [7],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-04': {
    id: 'FA-04',
    name: 'Product Analytics Queries & Explorer',
    projectFeatures: [8, 12],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-05': {
    id: 'FA-05',
    name: 'Feature Flags Evaluation, Targeting, Payloads & Management',
    projectFeatures: [4, 9],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-06': {
    id: 'FA-06',
    name: 'A/B Experiments, Exposure Tracking & Statistical Significance',
    projectFeatures: [4, 9],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-07': {
    id: 'FA-07',
    name: 'External PostgreSQL Data Warehouse Read-Only Sync',
    projectFeatures: [10],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-08': {
    id: 'FA-08',
    name: 'Client SDKs (Core, Web, React Native / Expo) Offline-First & Expo Go Fallback',
    projectFeatures: [2, 13, 14, 21],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-09': {
    id: 'FA-09',
    name: 'Session Replay (RTRP v1 Codec, Ingest, .rpack Compaction, Range-GET & Privacy Masking)',
    projectFeatures: [3, 15, 16, 21, 22, 23, 25],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-10': {
    id: 'FA-10',
    name: 'Read-Only SQL Console (Datasette-Hardened Security & Introspection)',
    projectFeatures: [17],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-11': {
    id: 'FA-11',
    name: 'MCP Server (Streamable HTTP /mcp & mcp-stdio Agent Access)',
    projectFeatures: [18],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-12': {
    id: 'FA-12',
    name: 'Auth Key Separation & Embedded TanStack Dashboard SPA',
    projectFeatures: [11, 24, 25, 26],
    tier1Min: 5,
    tier2Min: 5,
  },
  'FA-13': {
    id: 'FA-13',
    name: 'Operations, Backups/Restore, Retention Pruning, Health/Cost Telemetry & 256 MB Docker Limit',
    projectFeatures: [1, 5, 12, 19, 20, 26],
    tier1Min: 5,
    tier2Min: 5,
  },
};

export interface TestRequirements {
  /** Needs a live ratata-server (spawned locally or external --base-url). Defaults to true when omitted. */
  readonly requiresServer?: boolean;
  /** Needs Docker daemon & ratata:e2e image for 256MB cgroup verification. */
  readonly requiresDocker?: boolean;
  /** Needs Docker postgres:16-alpine container for external read-only PG sync. */
  readonly requiresPostgres?: boolean;
  /** Needs built-in S3/Tigris mock endpoint configured via RATATA_S3_*. */
  readonly requiresS3Mock?: boolean;
  /** Needs compiled workspace SDK packages (packages/sdk-core, sdk-web, sdk-react-native, replay-protocol). */
  readonly requiresSdkBuild?: boolean;
  /** Needs embedded dashboard SPA built into ratata-server (apps/dashboard/dist). */
  readonly requiresDashboardDist?: boolean;
  /** Needs a dedicated fresh ratata-server process + data dir (e.g., setup bootstrap, backup/restore, restart). */
  readonly isolatedServer?: boolean;
}

export interface ServerS3EnvConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKey: string;
  readonly secretKey: string;
}

export interface ManagedServerHandle {
  readonly baseUrl: string;
  readonly dataDir: string | undefined;
  readonly isExternal: boolean;
  readonly adminEmail: string;
  readonly adminPassword: string;
  readonly encryptionKey: string;
  readonly s3Config: ServerS3EnvConfig | undefined;
  readonly pid: number | undefined;
  getLogs(): { readonly stdout: readonly string[]; readonly stderr: readonly string[] };
  stop(options?: { readonly keepDataDir?: boolean }): Promise<void>;
}

export interface SubcommandResult {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface IsolatedServerOverrides {
  readonly dataDir?: string;
  readonly keepDataDir?: boolean;
  readonly skipAdminBootstrap?: boolean;
  readonly adminEmail?: string;
  readonly adminPassword?: string;
  readonly encryptionKey?: string;
  readonly s3Config?: ServerS3EnvConfig;
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  readonly startupTimeoutMs?: number;
}

export interface ProvisionedProject {
  readonly projectId: string;
  readonly name: string;
  readonly publicKey: string;
  readonly secretKey: string;
  readonly mcpKey: string;
  readonly adminCookie: string;
}

export interface ResolvedRunnerConfig {
  readonly repoRoot: string;
  readonly e2eRoot: string;
  readonly binaryPath: string | undefined;
  readonly baseUrl: string | undefined;
  readonly timeoutMs: number;
  readonly defaultAdminEmail: string;
  readonly defaultAdminPassword: string;
}

export interface McpStdioFactoryOptions {
  readonly projectId: string;
  readonly dataDir?: string;
  readonly binaryPath?: string;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

export interface TestContext {
  readonly test: E2ETestCase;
  readonly signal: AbortSignal;
  readonly config: ResolvedRunnerConfig;
  /** Active server handle (shared suite server or isolated server). Throws SUTUnavailableError if requiresServer === false. */
  readonly server: ManagedServerHandle;
  /** Fresh per-test RatataHttpClient (isolated CookieJar) bound to active server.baseUrl. */
  readonly http: RatataHttpClient;
  /** Built-in S3/Tigris mock server wired to active server when available/requested. */
  readonly s3Mock?: S3MockServer;
  /** Ephemeral postgres:16-alpine container provisioned when test.requirements.requiresPostgres is true. */
  readonly pg?: PgDockerInstance;
  /** Docker 256 MB strict memory container helpers. */
  readonly docker256m: typeof docker256mModule;
  /** Creates a Streamable HTTP MCP client bound to active server `/mcp` (auto-closed in LIFO teardown). */
  mcpHttp(opts?: Partial<McpHttpClientOptions>): McpHttpClient;
  /** Creates a Stdio MCP client spawning `ratata-server mcp-stdio` (auto-closed in LIFO teardown). */
  mcpStdio(opts: McpStdioFactoryOptions): McpStdioClient;
  /** Opaque-box workspace SDK package loader & Browser/RN environment mocks. */
  readonly sdkBridge: typeof sdkBridgeModule;

  /** Logs in as admin, creates an isolated project, and provisions rat_pk_*, rat_sk_*, rat_mcp_* keys. */
  createProject(name?: string): Promise<ProvisionedProject>;
  /** Spawns a fresh isolated ratata-server process; auto-registered on per-test LIFO cleanup stack. */
  spawnIsolatedServer(overrides?: IsolatedServerOverrides): Promise<ManagedServerHandle>;
  /** Runs one-shot ratata-server CLI subcommand (backup-now, restore, etc.). */
  runServerCli(
    subcommand: string,
    args?: readonly string[],
    options?: {
      readonly dataDir?: string;
      readonly encryptionKey?: string;
      readonly s3Config?: ServerS3EnvConfig;
      readonly envOverrides?: Readonly<Record<string, string | undefined>>;
      readonly timeoutMs?: number;
    },
  ): Promise<SubcommandResult>;
  /** Creates a temporary directory automatically removed in per-test teardown. */
  createTempDir(prefix?: string): Promise<string>;
  /** Registers a LIFO cleanup callback guaranteed to run in finally (even on failure/timeout). */
  addCleanup(fn: () => Promise<void> | void): void;
  /** Attaches structured diagnostic metadata reported on failure. */
  logDiagnostic(key: string, value: unknown): void;
}

export interface E2ETestCase {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tier: TierNumber;
  readonly featureArea: FeatureAreaId;
  readonly featureAreas?: readonly FeatureAreaId[];
  readonly projectFeatures: readonly number[];
  readonly requirements: TestRequirements;
  readonly timeoutMs?: number;
  readonly tags?: readonly string[];
  readonly run: (ctx: TestContext) => Promise<void>;
}

export type TestStatus = 'pass' | 'fail' | 'error';

export interface HttpExchangeDiagnostic {
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly responseSnippet?: string;
}

export interface TestArtifactDiagnostic {
  readonly serverStderrTail?: readonly string[];
  readonly serverStdoutTail?: readonly string[];
  readonly lastHttpExchange?: HttpExchangeDiagnostic;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface TestRunResult {
  readonly id: string;
  readonly name: string;
  readonly tier: TierNumber;
  readonly featureArea: FeatureAreaId;
  readonly featureAreas: readonly FeatureAreaId[];
  readonly status: TestStatus;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly stack?: string;
  };
  readonly diagnostics?: TestArtifactDiagnostic;
}

export interface TierBreakdown {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
}

export interface SuiteSummary {
  readonly schemaVersion: 1;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly filters: {
    readonly tier: TierNumber | 'all';
    readonly filterRegex: string | null;
    readonly failFast: boolean;
    readonly timeoutMs: number;
  };
  readonly totalRegistered: number;
  readonly selected: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly abortedEarly: boolean;
  readonly byTier: Readonly<Record<TierNumber, TierBreakdown>>;
  readonly byFeatureArea: Readonly<Partial<Record<FeatureAreaId, TierBreakdown>>>;
  readonly results: readonly TestRunResult[];
}
