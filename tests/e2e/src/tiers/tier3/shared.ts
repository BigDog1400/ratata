import { randomBytes } from 'node:crypto';
import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertJsonShape,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import type { HttpResponse } from '../../harness/http-client.js';
import {
  McpHttpError,
  McpJsonRpcError,
  type McpClient,
  type McpToolCallResult,
  type McpToolDefinition,
} from '../../harness/mcp-client.js';
import type { WorkspacePackageKey } from '../../harness/sdk-bridge.js';
import {
  asRecord,
  extractArray,
  extractNumber,
  extractOptionalBoolean,
  extractOptionalNumber,
  extractSqlSchemaTables,
  extractString,
  ingestBatch,
  type BootstrappedProject,
  type BuiltEvent,
} from '../helpers.js';
import type { TestContext } from '../types.js';

export const REQUIRED_MCP_TOOLS = [
  'list_tables_and_schema',
  'run_readonly_sql',
  'get_analytics_overview',
  'run_funnel_query',
  'list_feature_flags',
  'get_experiment_results',
  'list_sessions',
  'get_server_health',
] as const;

export interface FlagEvalResponse {
  readonly flags: Record<string, unknown>;
  readonly payloads: Record<string, unknown>;
  readonly errors_while_computing_flags: boolean;
  readonly request_id: string;
}

export function assertFlagEvalResponse(resJson: unknown, context: string): FlagEvalResponse {
  const body = assertJsonShape(
    resJson,
    ['flags', 'payloads', 'errors_while_computing_flags', 'request_id'],
    context,
  );
  const flags = asRecord(body['flags'], `${context}.flags`);
  const payloads = asRecord(body['payloads'], `${context}.payloads`);
  const errs = body['errors_while_computing_flags'];
  const requestId = body['request_id'];
  assert(
    typeof errs === 'boolean',
    `[${context}] errors_while_computing_flags must be boolean, got ${typeof errs}`,
  );
  assert(
    typeof requestId === 'string' && requestId.trim().length > 0,
    `[${context}] request_id must be non-empty string`,
  );
  return {
    flags,
    payloads,
    errors_while_computing_flags: errs,
    request_id: requestId,
  };
}

export interface ParsedFunnelStep {
  readonly count: number;
  readonly conversionRate?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export function extractFunnelSteps(json: unknown, context: string): readonly ParsedFunnelStep[] {
  const root = asRecord(json, context);
  const rawSteps = extractArray(root, ['steps', 'results', 'data'], `${context}.steps`);
  return rawSteps.map((step, idx) => {
    const rec = asRecord(step, `${context}.steps[${idx}]`);
    const count = extractNumber(
      rec,
      ['count', 'users', 'persons'],
      `${context}.steps[${idx}].count`,
    );
    const conversionRate = extractOptionalNumber(rec, [
      'conversion_rate',
      'rate',
      'overall_conversion_rate',
      'step_conversion_rate',
    ]);
    return { count, conversionRate, raw: rec };
  });
}

export function extractFunnelStepCounts(json: unknown, context: string): number[] {
  return extractFunnelSteps(json, context).map((s) => s.count);
}

export interface DailyTrendPoint {
  readonly date: string;
  readonly count: number;
  readonly uniqueUsers?: number;
}

export function extractDailyTrendSeries(
  body: Record<string, unknown>,
  context: string,
): readonly DailyTrendPoint[] {
  const candidates = extractArray(body, ['series', 'data', 'points', 'buckets', 'results'], context);
  const first = candidates[0];
  if (
    first !== undefined &&
    typeof first === 'object' &&
    first !== null &&
    !Array.isArray(first) &&
    Array.isArray((first as Record<string, unknown>)['data']) &&
    Array.isArray((first as Record<string, unknown>)['labels'])
  ) {
    const seriesObj = first as Record<string, unknown>;
    const dataArr = seriesObj['data'] as readonly unknown[];
    const labelsArr = seriesObj['labels'] as readonly unknown[];
    assertEqual(dataArr.length, labelsArr.length, `${context} series data/labels length`);
    return dataArr.map((val, idx) => {
      const label = String(labelsArr[idx] ?? '').slice(0, 10);
      assert(typeof val === 'number' && Number.isFinite(val), `${context} data[${idx}] finite`);
      return { date: label, count: val };
    });
  }

  return candidates.map((entry, idx) => {
    const rec = asRecord(entry, `${context}[${idx}]`);
    const rawDate = extractString(
      rec,
      ['date', 'day', 'bucket', 'period', 'timestamp', 'label'],
      `${context}[${idx}].date`,
    );
    const date = rawDate.slice(0, 10);
    const count = extractNumber(
      rec,
      ['count', 'value', 'total', 'events'],
      `${context}[${idx}].count`,
    );
    const uniqueUsers = extractOptionalNumber(rec, [
      'unique_users',
      'unique_actors',
      'dau',
      'persons',
      'unique',
    ]);
    return { date, count, uniqueUsers };
  });
}

export interface ParsedVariantArm {
  readonly key: string;
  readonly exposures: number;
  readonly conversions?: number;
  readonly conversionRate?: number;
  readonly mean?: number;
  readonly pValue?: number;
  readonly adjustedPValue?: number;
  readonly absLift?: number;
  readonly relLift?: number;
  readonly ciLow?: number;
  readonly ciHigh?: number;
  readonly probBeatControl?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface ParsedExperimentResults {
  readonly arms: ReadonlyMap<string, ParsedVariantArm>;
  readonly srmDetected?: boolean;
  readonly srmPValue?: number;
  readonly omnibusPValue?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

function parseVariantArm(
  rawItem: unknown,
  fallbackKey: string | undefined,
  context: string,
): ParsedVariantArm {
  const rec = asRecord(rawItem, context);
  const key = fallbackKey ?? extractString(rec, ['key', 'variant', 'name'], `${context}.key`);
  const exposures = extractNumber(
    rec,
    ['exposures', 'sample_size', 'count', 'n'],
    `${context}.exposures`,
  );
  const conversions = extractOptionalNumber(rec, ['conversions', 'successes']);
  const conversionRate = extractOptionalNumber(rec, ['conversion_rate', 'rate']);
  const mean = extractOptionalNumber(rec, ['mean', 'average']);
  const pValue = extractOptionalNumber(rec, ['p_value', 'raw_p_value']);
  const adjustedPValue = extractOptionalNumber(rec, [
    'adjusted_p_value',
    'holm_p_value',
    'p_value_adjusted',
    'holm_bonferroni_p_value',
  ]);
  const absLift = extractOptionalNumber(rec, ['absolute_lift', 'lift', 'diff', 'mean_diff']);
  const relLift = extractOptionalNumber(rec, ['relative_lift', 'rel_lift']);

  let ciLow = extractOptionalNumber(rec, [
    'ci_low',
    'ci_lower',
    'ci_95_low',
    'confidence_interval_low',
  ]);
  let ciHigh = extractOptionalNumber(rec, [
    'ci_high',
    'ci_upper',
    'ci_95_high',
    'confidence_interval_high',
  ]);
  const ciArr = rec['confidence_interval'] ?? rec['ci_95'] ?? rec['ci'];
  if ((ciLow === undefined || ciHigh === undefined) && Array.isArray(ciArr) && ciArr.length === 2) {
    if (typeof ciArr[0] === 'number' && Number.isFinite(ciArr[0])) ciLow = ciArr[0];
    if (typeof ciArr[1] === 'number' && Number.isFinite(ciArr[1])) ciHigh = ciArr[1];
  } else if (
    (ciLow === undefined || ciHigh === undefined) &&
    ciArr !== null &&
    typeof ciArr === 'object' &&
    !Array.isArray(ciArr)
  ) {
    const ciObj = ciArr as Record<string, unknown>;
    ciLow = ciLow ?? extractOptionalNumber(ciObj, ['low', 'lower', 'min']);
    ciHigh = ciHigh ?? extractOptionalNumber(ciObj, ['high', 'upper', 'max']);
  }

  const probBeatControl = extractOptionalNumber(rec, [
    'probability_to_beat_control',
    'bayesian_prob_beat_control',
    'prob_beat_control',
    'chance_to_beat_control',
    'win_probability',
  ]);

  return {
    key,
    exposures,
    conversions,
    conversionRate,
    mean,
    pValue,
    adjustedPValue,
    absLift,
    relLift,
    ciLow,
    ciHigh,
    probBeatControl,
    raw: rec,
  };
}

export function parseExperimentResults(json: unknown, context: string): ParsedExperimentResults {
  const root = asRecord(json, context);
  const nested =
    root['results'] !== null &&
    typeof root['results'] === 'object' &&
    !Array.isArray(root['results']) &&
    ('variants' in (root['results'] as Record<string, unknown>) ||
      'arms' in (root['results'] as Record<string, unknown>))
      ? (root['results'] as Record<string, unknown>)
      : root;

  const arms = new Map<string, ParsedVariantArm>();
  const variantsVal = nested['variants'] ?? nested['arms'] ?? nested['results'];

  if (Array.isArray(variantsVal)) {
    for (let i = 0; i < variantsVal.length; i++) {
      const arm = parseVariantArm(variantsVal[i], undefined, `${context}.variants[${i}]`);
      arms.set(arm.key, arm);
    }
  } else if (variantsVal !== null && typeof variantsVal === 'object') {
    for (const [armKey, armVal] of Object.entries(variantsVal as Record<string, unknown>)) {
      const arm = parseVariantArm(armVal, armKey, `${context}.variants.${armKey}`);
      arms.set(armKey, arm);
    }
  }

  if (arms.size === 0) {
    throw new E2EAssertionError(
      'EXPERIMENT_RESULTS_EMPTY',
      `[${context}] Experiment results response contained zero variant arms`,
      { actual: root },
    );
  }

  const srmContainer = nested['srm'] ?? root['srm'];
  const srmObj =
    srmContainer !== null && typeof srmContainer === 'object' && !Array.isArray(srmContainer)
      ? (srmContainer as Record<string, unknown>)
      : undefined;
  const srmDetected =
    (srmObj !== undefined
      ? extractOptionalBoolean(srmObj, ['detected', 'is_srm', 'triggered'])
      : undefined) ??
    extractOptionalBoolean(nested, ['srm_detected', 'has_srm']) ??
    extractOptionalBoolean(root, ['srm_detected', 'has_srm']);
  const srmPValue =
    (srmObj !== undefined ? extractOptionalNumber(srmObj, ['p_value', 'p']) : undefined) ??
    extractOptionalNumber(nested, ['srm_p_value', 'p_srm']) ??
    extractOptionalNumber(root, ['srm_p_value', 'p_srm']);

  const omnibusContainer = nested['omnibus'] ?? root['omnibus'];
  const omnibusObj =
    omnibusContainer !== null &&
    typeof omnibusContainer === 'object' &&
    !Array.isArray(omnibusContainer)
      ? (omnibusContainer as Record<string, unknown>)
      : undefined;
  const omnibusPValue =
    (omnibusObj !== undefined ? extractOptionalNumber(omnibusObj, ['p_value', 'p']) : undefined) ??
    extractOptionalNumber(nested, ['omnibus_p_value', 'chi_square_p_value']) ??
    extractOptionalNumber(root, ['omnibus_p_value', 'chi_square_p_value']);

  return { arms, srmDetected, srmPValue, omnibusPValue, raw: root };
}

export function extractCreatedExperimentId(json: unknown, context: string): string {
  const root = asRecord(json, context);
  const candidate =
    root['experiment'] !== null &&
    typeof root['experiment'] === 'object' &&
    !Array.isArray(root['experiment'])
      ? (root['experiment'] as Record<string, unknown>)
      : root;
  return extractString(candidate, ['id', 'experiment_id'], `${context}.id`, {
    allowNumericId: true,
  });
}

export interface McpExperimentArmSummary {
  readonly key: string;
  readonly exposures: number;
  readonly conversions: number;
}

export function parseMcpExperimentArms(
  json: unknown,
  context: string,
): ReadonlyMap<string, McpExperimentArmSummary> {
  const parsed = parseExperimentResults(json, context);
  const out = new Map<string, McpExperimentArmSummary>();
  for (const [key, arm] of parsed.arms.entries()) {
    assertDefined(
      arm.conversions,
      `[${context}] MCP experiment arm "${key}" must expose numeric conversions`,
    );
    out.set(key, { key, exposures: arm.exposures, conversions: arm.conversions });
  }
  return out;
}

export interface EventsViewColumnInfo {
  readonly tsCol: 'ts_ms' | 'timestamp' | 'ts';
  readonly utcDateExpr: string;
  readonly columns: readonly string[];
}

export async function detectEventsViewColumns(
  ctx: TestContext,
  proj: BootstrappedProject,
): Promise<EventsViewColumnInfo> {
  const schemaRes = await ctx.http.getSqlSchema(proj.projectId, proj.adminAuth);
  assertStatus(schemaRes, 200, 'detectEventsViewColumns GET /sql/schema');
  const tables = extractSqlSchemaTables(schemaRes.json, 'detectEventsViewColumns');
  const eventsView = tables.find((t) => t.name.toLowerCase() === 'events_v');
  assertDefined(eventsView, 'SQL schema must expose canonical events_v view');

  const lowerCols = new Set(eventsView.columns.map((c) => c.toLowerCase()));
  assert(lowerCols.has('event_name'), 'events_v must expose event_name column');
  assert(lowerCols.has('person_id'), 'events_v must expose person_id column');
  assert(lowerCols.has('props_json'), 'events_v must expose props_json column');

  if (lowerCols.has('ts_ms')) {
    return {
      tsCol: 'ts_ms',
      utcDateExpr: "date(ts_ms / 1000, 'unixepoch')",
      columns: eventsView.columns,
    };
  }
  if (lowerCols.has('timestamp')) {
    return {
      tsCol: 'timestamp',
      utcDateExpr: 'substr(timestamp, 1, 10)',
      columns: eventsView.columns,
    };
  }
  if (lowerCols.has('ts')) {
    return {
      tsCol: 'ts',
      utcDateExpr: "date(ts / 1000, 'unixepoch')",
      columns: eventsView.columns,
    };
  }

  throw new E2EAssertionError(
    'EVENTS_V_TS_COL_MISSING',
    `events_v did not expose a recognized timestamp column (ts_ms, timestamp, or ts); found: [${eventsView.columns.join(', ')}]`,
    { actual: eventsView.columns },
  );
}

export function extractSourceId(json: unknown, context: string): string {
  const root = asRecord(json, context);
  const target =
    root['source'] !== null &&
    typeof root['source'] === 'object' &&
    !Array.isArray(root['source'])
      ? (root['source'] as Record<string, unknown>)
      : root;
  return extractString(target, ['id', 'source_id'], `${context}.id`, { allowNumericId: true });
}

export function extractTableName(entry: unknown, context: string): string {
  if (typeof entry === 'string' && entry.trim() !== '') {
    return entry;
  }
  const rec = asRecord(entry, context);
  return extractString(
    rec,
    ['table_name', 'sqlite_table', 'name', 'table'],
    `${context}.table_name`,
  );
}

export async function ingestInChunks(
  ctx: TestContext,
  proj: BootstrappedProject,
  events: readonly BuiltEvent[],
  context: string,
  chunkSize = 250,
): Promise<void> {
  for (let i = 0; i < events.length; i += chunkSize) {
    const slice = events.slice(i, i + chunkSize);
    const { ack } = await ingestBatch(ctx, proj, slice, {
      context: `${context} chunk ${Math.floor(i / chunkSize) + 1}`,
    });
    assertEqual(ack.accepted, slice.length, `${context} chunk accepted count`);
  }
}

export function makeHighEntropySafeAscii(length: number): string {
  const alphabet: number[] = [];
  for (let c = 0x21; c <= 0x7e; c++) {
    if (c !== 0x22 && c !== 0x5c) {
      alphabet.push(c);
    }
  }
  const rnd = randomBytes(length);
  const out = Buffer.allocUnsafe(length);
  const alphaLen = alphabet.length;
  for (let i = 0; i < length; i++) {
    const byte = rnd[i] ?? 0;
    out[i] = alphabet[byte % alphaLen] ?? 0x23;
  }
  return out.toString('ascii');
}

export interface RatataSdkInstance {
  init(apiKey: string, config?: Readonly<Record<string, unknown>>): unknown;
  capture(event: string, properties?: Readonly<Record<string, unknown>>, options?: unknown): unknown;
  screen(name: string, properties?: Readonly<Record<string, unknown>>, options?: unknown): unknown;
  identify(
    distinctId: string,
    setProps?: Readonly<Record<string, unknown>>,
    setOnceProps?: Readonly<Record<string, unknown>>,
  ): unknown;
  setPersonProperties(
    setProps?: Readonly<Record<string, unknown>>,
    setOnceProps?: Readonly<Record<string, unknown>>,
  ): unknown;
  group(
    groupType: string,
    groupKey: string,
    groupProperties?: Readonly<Record<string, unknown>>,
  ): unknown;
  register(properties: Readonly<Record<string, unknown>>): unknown;
  registerOnce?(properties: Readonly<Record<string, unknown>>): unknown;
  unregister?(key: string): unknown;
  reset(options?: unknown): unknown;
  flush(): Promise<void>;
  getFeatureFlag(key: string, options?: unknown): unknown;
  getFeatureFlagPayload(key: string, defaultValue?: unknown): unknown;
  isFeatureEnabled(key: string, options?: unknown): unknown;
  onFeatureFlags(callback: (flags: Record<string, unknown>) => void): () => void;
  reloadFeatureFlags?(): Promise<unknown> | void;
  startReplay(options?: unknown): unknown;
  stopReplay(): unknown;
  isReplayActive?(): boolean;
  getReplayStatus?(): unknown;
  getDistinctId?(): string;
  shutdown?(): Promise<void> | void;
}

type SdkConstructor = new (apiKey?: string, config?: Readonly<Record<string, unknown>>) => unknown;
type SdkFactory = (apiKey?: string, config?: Readonly<Record<string, unknown>>) => unknown;

export function instantiateSdkClient(
  ctx: TestContext,
  pkgKey: WorkspacePackageKey,
  mod: Record<string, unknown>,
  apiKey: string,
  extraConfig: Readonly<Record<string, unknown>> = {},
): RatataSdkInstance {
  const fullConfig: Record<string, unknown> = {
    host: ctx.server.baseUrl,
    apiHost: ctx.server.baseUrl,
    api_host: ctx.server.baseUrl,
    flushAt: 20,
    flushIntervalMs: 60_000,
    ...extraConfig,
  };

  let rawClient: unknown;

  const ctorNames = [
    'RatataClient',
    'RatataCore',
    'RatataWeb',
    'RatataReactNative',
    'Ratata',
  ] as const;
  for (const name of ctorNames) {
    const candidate = mod[name];
    if (typeof candidate === 'function') {
      try {
        rawClient = new (candidate as SdkConstructor)();
        break;
      } catch {
        rawClient = new (candidate as SdkConstructor)(apiKey, fullConfig);
        break;
      }
    }
  }

  if (rawClient === undefined) {
    for (const factoryName of ['createRatataClient', 'createClient'] as const) {
      const candidate = mod[factoryName];
      if (typeof candidate === 'function') {
        rawClient = (candidate as SdkFactory)(apiKey, fullConfig);
        break;
      }
    }
  }

  if (rawClient === undefined) {
    const singleton = mod['ratata'] ?? mod['default'];
    if (singleton !== null && typeof singleton === 'object') {
      rawClient = singleton;
    } else if (typeof singleton === 'function') {
      rawClient = new (singleton as SdkConstructor)();
    }
  }

  if (rawClient === undefined) {
    throw new E2EAssertionError(
      'SDK_INSTANTIATION_FAILED',
      `Could not instantiate SDK client from "${pkgKey}" exports: [${Object.keys(mod).join(', ')}]`,
    );
  }

  ctx.sdkBridge.assertSdkPublicContract(pkgKey, rawClient);
  const client = rawClient as RatataSdkInstance;
  client.init(apiKey, fullConfig);

  ctx.addCleanup(async () => {
    await Promise.resolve(client.stopReplay());
    if (typeof client.shutdown === 'function') {
      await Promise.resolve(client.shutdown());
    }
  });

  return client;
}

export function indexTools(tools: readonly McpToolDefinition[]): Map<string, McpToolDefinition> {
  return new Map(tools.map((t) => [t.name, t]));
}

export async function assertMcpToolCallRejected(
  client: McpClient,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  label: string,
  forbiddenSecrets?: readonly string[],
): Promise<void> {
  let result: McpToolCallResult;
  try {
    result = await client.callTool(toolName, args);
  } catch (err) {
    if (err instanceof McpJsonRpcError) {
      assert(
        Number.isInteger(err.rpcError.code) && err.rpcError.code < 0,
        `[${label}] Expected negative integer JSON-RPC error code, got ${String(err.rpcError.code)}`,
      );
      if (forbiddenSecrets !== undefined && forbiddenSecrets.length > 0) {
        assertZeroLeakBytes(
          Buffer.from(JSON.stringify(err.rpcError), 'utf8'),
          forbiddenSecrets,
          `${label} rpcError`,
        );
      }
      return;
    }
    if (err instanceof McpHttpError) {
      if (err.status !== 400 && err.status !== 403 && err.status !== 422) {
        throw new E2EAssertionError(
          'MCP_UNEXPECTED_HTTP_ERROR',
          `[${label}] MCP tool call failed with unexpected HTTP ${err.status}: ${err.body.slice(0, 300)}`,
          { actual: err.status },
        );
      }
      if (forbiddenSecrets !== undefined && forbiddenSecrets.length > 0) {
        assertZeroLeakBytes(Buffer.from(err.body, 'utf8'), forbiddenSecrets, `${label} httpError`);
      }
      return;
    }
    throw err;
  }

  if (result.isError !== true) {
    throw new E2EAssertionError(
      'MCP_TOOL_SHOULD_HAVE_FAILED',
      `[${label}] Expected MCP tool "${toolName}" to return isError=true or JSON-RPC error, but it succeeded: ${JSON.stringify(result).slice(0, 300)}`,
      { actual: result },
    );
  }
  const text = result.content
    .map((c) => c.text ?? '')
    .join(' ')
    .trim();
  assert(text.length > 0, `[${label}] MCP isError=true result must include diagnostic text`);
  if (forbiddenSecrets !== undefined && forbiddenSecrets.length > 0) {
    assertZeroLeakBytes(
      Buffer.from(JSON.stringify(result), 'utf8'),
      forbiddenSecrets,
      `${label} toolResult`,
    );
  }
}

const NON_FINITE_TOKEN_RE = /^[+-]?(?:nan|inf|infinity)$/i;

function walkFiniteJson(value: unknown, context: string, path: string): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new E2EAssertionError(
        'NON_FINITE_NUMBER',
        `[${context}] Non-finite number at ${path}: ${String(value)}`,
        { actual: value },
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (NON_FINITE_TOKEN_RE.test(value.trim())) {
      throw new E2EAssertionError(
        'NON_FINITE_STRING',
        `[${context}] Non-finite numeric string at ${path}: "${value}"`,
        { actual: value },
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      walkFiniteJson(value[i], context, `${path}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkFiniteJson(v, context, `${path}.${k}`);
    }
  }
}

export function assertNoNaNOrInfinity(res: HttpResponse, context: string): void {
  assert(
    res.json !== undefined,
    `[${context}] Expected valid RFC 8259 JSON body (no bare NaN/Infinity), got: ${res.text.slice(0, 300)}`,
  );
  walkFiniteJson(res.json, context, '$');
}

export function extractCreatedKey(
  json: unknown,
  context: string,
): { readonly id: string; readonly key: string } {
  const root = asRecord(json, context);
  const candidate =
    root['key'] !== null &&
    typeof root['key'] === 'object' &&
    !Array.isArray(root['key'])
      ? (root['key'] as Record<string, unknown>)
      : root['api_key'] !== null &&
          typeof root['api_key'] === 'object' &&
          !Array.isArray(root['api_key'])
        ? (root['api_key'] as Record<string, unknown>)
        : root;
  const id = extractString(candidate, ['id', 'key_id'], `${context}.id`, { allowNumericId: true });
  const key = extractString(
    candidate,
    ['key', 'raw_key', 'api_key', 'token', 'secret'],
    `${context}.raw_key`,
  );
  return { id, key };
}
