import { randomBytes } from 'node:crypto';
import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertJsonObject,
  assertJsonShape,
  assertStatus,
} from '../harness/assertions.js';
import type { AdminAuth, HttpResponse, PublicRequestOptions } from '../harness/http-client.js';
import type { McpToolCallResult, McpToolDefinition } from '../harness/mcp-client.js';
import { generateUuidV7 } from '../harness/rtrp.js';
import type { ProvisionedProject, TestContext } from './types.js';

export { generateUuidV7 };

export const SQL_SECRET_TABLES = [
  'api_keys',
  'admin_users',
  'admin_sessions',
  'warehouse_sources',
] as const;

export interface BootstrappedProject extends ProvisionedProject {
  readonly adminAuth: AdminAuth;
  readonly cookieAuth: AdminAuth;
  readonly mcpAuth: AdminAuth;
}

export interface CaptureEventInput {
  readonly uuid?: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp?: string;
  readonly offset?: number | null;
  readonly seq?: number;
  readonly properties?: Readonly<Record<string, unknown>>;
}

export interface BuiltEvent extends Record<string, unknown> {
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly seq?: number;
  readonly offset?: number | null;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface IngestAck {
  readonly accepted: number;
  readonly deduplicated: number;
  readonly warnings: readonly string[];
}

export interface NormalizedEvent {
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly timestampMs: number;
  readonly seq?: number;
  readonly person_id?: string;
  readonly session_id?: string;
  readonly window_id?: string;
  readonly groups?: Readonly<Record<string, string>>;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface NormalizedPerson {
  readonly id: string;
  readonly distinct_ids: readonly string[];
  readonly is_identified: boolean;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly created_at?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface NormalizedGroup {
  readonly group_type: string;
  readonly group_key: string;
  readonly group_type_index?: number;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface NormalizedCohort {
  readonly id: string;
  readonly name: string;
  readonly is_static?: boolean;
  readonly count?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface PaginatedList<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly total?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface SqlSchemaTable {
  readonly name: string;
  readonly columns: readonly string[];
}

export interface SqlQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly unknown[];
  readonly truncated: boolean;
  readonly elapsed_ms: number;
}

export interface HealthTelemetry {
  readonly rssBytes: number;
  readonly coreDbBytes: number;
  readonly eventsDbBytes: number;
  readonly walBytes: number;
  readonly ingestEventsPerSec: number;
  readonly ingestQueueDepth: number;
  readonly queryLatencyP95Ms: number;
  readonly tigrisPutCount: number;
  readonly tigrisGetCount: number;
  readonly tigrisBytes: number;
  readonly backupStatus: unknown;
  readonly projectedMonthlyCostUsd: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

// -----------------------------------------------------------------------------
// Identity, Project Bootstrapping & Deterministic UTC Time Helpers
// -----------------------------------------------------------------------------

export function uniqueId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export async function bootstrapProject(
  ctx: TestContext,
  namePrefix?: string,
): Promise<BootstrappedProject> {
  const safePrefix = (namePrefix ?? ctx.test.id.toLowerCase()).replace(/[^a-zA-Z0-9_-]/g, '-');
  const name = `${safePrefix}-${randomBytes(4).toString('hex')}`;
  const proj = await ctx.createProject(name);
  ctx.logDiagnostic('projectId', proj.projectId);
  return {
    ...proj,
    adminAuth: { type: 'bearer', token: proj.secretKey },
    cookieAuth: { type: 'cookie', cookieHeader: proj.adminCookie },
    mcpAuth: { type: 'bearer', token: proj.mcpKey },
  };
}

export function isoOffsetMs(offsetMs: number, baseMs = Date.now()): string {
  return new Date(baseMs + offsetMs).toISOString();
}

export function isoUtcDate(daysAgo = 0, baseMs = Date.now()): string {
  const d = new Date(baseMs - daysAgo * 86_400_000);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function utcNoonMs(daysAgo: number, offsetSeconds = 0, baseMs = Date.now()): number {
  if (!Number.isInteger(daysAgo) || daysAgo < 1) {
    throw new E2EAssertionError(
      'INVALID_TIME_HELPER_ARG',
      `utcNoonMs requires integer daysAgo >= 1 to guarantee strictly past timestamps, got ${String(daysAgo)}`,
    );
  }
  const ref = new Date(baseMs);
  const todayMidnightMs = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  return todayMidnightMs - daysAgo * 86_400_000 + 12 * 3_600_000 + offsetSeconds * 1_000;
}

export function utcNoonIso(daysAgo: number, offsetSeconds = 0, baseMs = Date.now()): string {
  return new Date(utcNoonMs(daysAgo, offsetSeconds, baseMs)).toISOString();
}

/**
 * Returns an ISO timestamp guaranteed to fall inside today's UTC calendar day
 * AND at or before `baseMs` (strictly `< baseMs` whenever `baseMs > todayUtcMidnight`).
 * Compression is decided strictly from `elapsedMs = baseMs - todayUtcMidnight` (not per-call
 * `secondsAgo`) so chronological ordering is strictly monotonic across every second of the UTC day.
 */
export function recentPastIso(secondsAgo: number, baseMs = Date.now()): string {
  if (!Number.isFinite(secondsAgo) || secondsAgo < 0) {
    throw new E2EAssertionError(
      'INVALID_TIME_HELPER_ARG',
      `recentPastIso requires finite secondsAgo >= 0, got ${String(secondsAgo)}`,
    );
  }
  const ref = new Date(baseMs);
  const todayMidnightMs = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  const elapsedMs = Math.max(0, baseMs - todayMidnightMs);
  const maxTs = Math.max(todayMidnightMs, baseMs - Math.min(500, Math.floor(elapsedMs / 2)));
  const minTs = Math.min(todayMidnightMs + 100, maxTs);
  if (elapsedMs >= 120_600) {
    const requestedMs = baseMs - Math.round(secondsAgo * 1_000);
    return new Date(Math.max(minTs, Math.min(maxTs, requestedMs))).toISOString();
  }
  const availableSpanMs = Math.max(0, maxTs - minTs);
  const ratio = secondsAgo / (secondsAgo + 60);
  const scaled = Math.round(maxTs - availableSpanMs * ratio);
  return new Date(Math.max(minTs, Math.min(maxTs, scaled))).toISOString();
}

export function makeEvent(input: CaptureEventInput): BuiltEvent {
  const timestamp = input.timestamp ?? new Date().toISOString();
  const parsedMs = Date.parse(timestamp);
  const uuid = input.uuid ?? generateUuidV7(Number.isFinite(parsedMs) ? parsedMs : Date.now());
  const event: BuiltEvent = {
    uuid,
    event: input.event,
    distinct_id: input.distinct_id,
    timestamp,
    properties: input.properties ?? {},
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  };
  return event;
}

// -----------------------------------------------------------------------------
// Polling & Bounded Concurrency
// -----------------------------------------------------------------------------

function abortAwareSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Polling aborted'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Polling aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  opts: {
    readonly signal?: AbortSignal;
    readonly description: string;
    readonly timeoutMs?: number;
    readonly intervalMs?: number;
  },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  let lastVal: T | undefined;
  let lastError: unknown;

  while (true) {
    if (opts.signal?.aborted) {
      throw new Error(`Polling aborted while waiting for ${opts.description}`);
    }
    try {
      const value = await fn();
      lastVal = value;
      lastError = undefined;
      if (predicate(value)) {
        return value;
      }
    } catch (err) {
      if (opts.signal?.aborted) {
        throw new Error(`Polling aborted while waiting for ${opts.description}`, { cause: err });
      }
      lastError = err;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const lastDetail =
        lastError !== undefined
          ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
          : `last observed: ${safeJsonSnippet(lastVal)}`;
      throw new E2EAssertionError(
        'POLL_TIMEOUT',
        `Timed out after ${timeoutMs}ms waiting for ${opts.description} (${lastDetail})`,
        { actual: lastVal },
      );
    }
    await abortAwareSleep(Math.min(intervalMs, remaining), opts.signal);
  }
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (concurrency < 1 || !Number.isInteger(concurrency)) {
    throw new E2EAssertionError(
      'INVALID_CONCURRENCY',
      `mapConcurrent requires positive integer concurrency, got ${String(concurrency)}`,
    );
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      const item = items[idx];
      if (item === undefined && !(idx in items)) {
        return;
      }
      results[idx] = await fn(item as T, idx);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}

// -----------------------------------------------------------------------------
// Strict Non-Vacuous JSON Extractors
// -----------------------------------------------------------------------------

function safeJsonSnippet(val: unknown, maxLen = 400): string {
  try {
    const serialized = JSON.stringify(val);
    if (serialized === undefined) {
      return String(val);
    }
    return serialized.length <= maxLen
      ? serialized
      : `${serialized.slice(0, maxLen)}… (${serialized.length} chars)`;
  } catch {
    return String(val);
  }
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new E2EAssertionError(
      'JSON_OBJECT_EXPECTED',
      `[${context}] Expected plain JSON object, got ${safeJsonSnippet(value)}`,
      { actual: value },
    );
  }
  return value as Record<string, unknown>;
}

export function extractOptionalString(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  allowNumericId = false,
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val;
    }
    if (allowNumericId && typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return undefined;
}

export function extractString(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  context: string,
  opts?: { readonly allowNumericId?: boolean },
): string {
  const found = extractOptionalString(obj, keys, opts?.allowNumericId ?? false);
  if (found === undefined) {
    throw new E2EAssertionError(
      'MISSING_REQUIRED_FIELD',
      `[${context}] Expected non-empty string at one of [${keys.join(', ')}], got ${safeJsonSnippet(obj)}`,
      { expected: keys, actual: obj },
    );
  }
  return found;
}

export function extractOptionalNumber(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

export function extractNumber(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  context: string,
): number {
  const found = extractOptionalNumber(obj, keys);
  if (found === undefined) {
    throw new E2EAssertionError(
      'MISSING_REQUIRED_NUMBER',
      `[${context}] Expected finite number at one of [${keys.join(', ')}], got ${safeJsonSnippet(obj)}`,
      { expected: keys, actual: obj },
    );
  }
  return found;
}

export function extractOptionalBoolean(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') {
      return val;
    }
  }
  return undefined;
}

export function extractBoolean(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  context: string,
): boolean {
  const found = extractOptionalBoolean(obj, keys);
  if (found === undefined) {
    throw new E2EAssertionError(
      'MISSING_REQUIRED_BOOLEAN',
      `[${context}] Expected boolean at one of [${keys.join(', ')}], got ${safeJsonSnippet(obj)}`,
      { expected: keys, actual: obj },
    );
  }
  return found;
}

export function extractArray(
  objOrVal: unknown,
  keys: readonly string[],
  context: string,
): readonly unknown[] {
  if (Array.isArray(objOrVal)) {
    return objOrVal;
  }
  const obj = asRecord(objOrVal, context);
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) {
      return val;
    }
  }
  throw new E2EAssertionError(
    'JSON_ARRAY_EXPECTED',
    `[${context}] Expected array at one of [${keys.join(', ')}], got ${safeJsonSnippet(obj)}`,
    { expected: keys, actual: obj },
  );
}

export function extractCursor(obj: Readonly<Record<string, unknown>>): string | null {
  for (const key of ['next_cursor', 'cursor', 'nextCursor']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val;
    }
  }
  return null;
}

export function parseTimestampMs(value: unknown, context: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Distinguish epoch seconds vs epoch ms conservatively (all post-2001 ms > 1e12)
    return value < 1e11 ? value * 1_000 : value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  throw new E2EAssertionError(
    'INVALID_TIMESTAMP',
    `[${context}] Expected valid ISO-8601 string or epoch ms number, got ${safeJsonSnippet(value)}`,
    { actual: value },
  );
}

// -----------------------------------------------------------------------------
// Canonical Protocol Response Parsers
// -----------------------------------------------------------------------------

export function extractIngestAck(res: HttpResponse, context: string): IngestAck {
  assertStatus(res, 202, context);
  const body = assertJsonObject(res, context);
  const accepted = extractNumber(body, ['accepted'], `${context}.accepted`);
  const deduplicated = extractNumber(body, ['deduplicated'], `${context}.deduplicated`);
  assert(
    Number.isInteger(accepted) && accepted >= 0,
    `[${context}] accepted must be integer >= 0, got ${accepted}`,
  );
  assert(
    Number.isInteger(deduplicated) && deduplicated >= 0,
    `[${context}] deduplicated must be integer >= 0, got ${deduplicated}`,
  );

  let warnings: string[] = [];
  if (body['warnings'] !== undefined) {
    assert(
      Array.isArray(body['warnings']),
      `[${context}] warnings must be an array of strings`,
    );
    warnings = body['warnings'].map((item, idx) => {
      assert(
        typeof item === 'string',
        `[${context}] warnings[${idx}] must be a string, got ${typeof item}`,
      );
      return item;
    });
  }

  return { accepted, deduplicated, warnings };
}

export async function ingestBatch(
  ctx: TestContext,
  proj: BootstrappedProject,
  events: readonly BuiltEvent[],
  opts?: PublicRequestOptions & { readonly sentAt?: string; readonly context?: string },
): Promise<{ readonly res: HttpResponse; readonly ack: IngestAck }> {
  const sentAt = opts?.sentAt ?? new Date().toISOString();
  const res = await ctx.http.batch(
    { sent_at: sentAt, batch: [...events] },
    {
      apiKey: proj.publicKey,
      ...opts,
    },
  );
  const ack = extractIngestAck(res, opts?.context ?? 'POST /api/v1/batch');
  return { res, ack };
}

function normalizeStringRecord(val: unknown): Readonly<Record<string, string>> | undefined {
  if (val === null || val === undefined || typeof val !== 'object' || Array.isArray(val)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = String(v);
    }
  }
  return out;
}

function normalizeEventRow(rawItem: unknown, context: string): NormalizedEvent {
  const rec = asRecord(rawItem, context);
  const uuid = extractString(rec, ['uuid', 'id', 'event_uuid'], `${context}.uuid`);
  const event = extractString(rec, ['event', 'event_name'], `${context}.event`);
  const distinct_id = extractString(rec, ['distinct_id'], `${context}.distinct_id`);
  const tsVal = rec['timestamp'] ?? rec['ts_ms'] ?? rec['ts'];
  const timestampMs = parseTimestampMs(tsVal, `${context}.timestamp`);
  const seq = extractOptionalNumber(rec, ['seq']);
  const person_id = extractOptionalString(rec, ['person_id'], true);

  let properties: Record<string, unknown> = {};
  const rawProps = rec['properties'] ?? rec['props'];
  if (rawProps !== undefined && rawProps !== null) {
    if (typeof rawProps === 'string') {
      try {
        properties = asRecord(JSON.parse(rawProps), `${context}.properties`);
      } catch {
        throw new E2EAssertionError(
          'INVALID_EVENT_PROPERTIES',
          `[${context}] Failed to parse stringified properties JSON`,
        );
      }
    } else {
      properties = asRecord(rawProps, `${context}.properties`);
    }
  }

  const session_id =
    extractOptionalString(rec, ['session_id', '$session_id']) ??
    extractOptionalString(properties, ['$session_id', 'session_id']);
  const window_id =
    extractOptionalString(rec, ['window_id', '$window_id']) ??
    extractOptionalString(properties, ['$window_id', 'window_id']);
  const groups =
    normalizeStringRecord(rec['groups']) ?? normalizeStringRecord(properties['$groups']);

  return {
    uuid,
    event,
    distinct_id,
    timestampMs,
    seq,
    person_id,
    session_id,
    window_id,
    groups,
    properties,
    raw: rec,
  };
}

export function extractEventsPage(
  res: HttpResponse,
  context: string,
): PaginatedList<NormalizedEvent> {
  assertStatus(res, 200, context);
  const rawList = extractArray(res.json, ['events', 'items', 'results', 'data'], context);
  const bodyObj =
    res.json !== null && typeof res.json === 'object' && !Array.isArray(res.json)
      ? (res.json as Record<string, unknown>)
      : { items: rawList };
  const items = rawList.map((entry, idx) => normalizeEventRow(entry, `${context}[${idx}]`));
  return {
    items,
    nextCursor: extractCursor(bodyObj),
    total: extractOptionalNumber(bodyObj, ['total', 'count']),
    raw: bodyObj,
  };
}

function normalizePersonRow(rawItem: unknown, context: string): NormalizedPerson {
  const rec = asRecord(rawItem, context);
  const id = extractString(rec, ['id', 'person_id'], `${context}.id`, { allowNumericId: true });

  const rawDistinctIds = rec['distinct_ids'];
  const distinctIds: string[] = [];
  if (Array.isArray(rawDistinctIds)) {
    for (const d of rawDistinctIds) {
      if (typeof d === 'string' && d.length > 0) {
        distinctIds.push(d);
      } else if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
        const inner = extractOptionalString(d as Record<string, unknown>, ['distinct_id', 'id']);
        if (inner !== undefined) {
          distinctIds.push(inner);
        }
      }
    }
  } else {
    const singleDistinct = extractOptionalString(rec, ['distinct_id']);
    if (singleDistinct !== undefined) {
      distinctIds.push(singleDistinct);
    }
  }
  assert(
    distinctIds.length > 0,
    `[${context}] Person "${id}" must expose at least one distinct_id`,
  );

  const is_identified = extractBoolean(rec, ['is_identified'], `${context}.is_identified`);
  const propsRaw = rec['properties'] ?? rec['props'] ?? {};
  let properties: Record<string, unknown>;
  if (typeof propsRaw === 'string') {
    let parsedProps: unknown;
    try {
      parsedProps = JSON.parse(propsRaw);
    } catch {
      throw new E2EAssertionError(
        'INVALID_PERSON_PROPERTIES',
        `[${context}] Failed to parse stringified properties JSON`,
        { actual: propsRaw },
      );
    }
    properties = asRecord(parsedProps, `${context}.properties`);
  } else {
    properties = asRecord(propsRaw, `${context}.properties`);
  }
  const created_at = extractOptionalString(rec, ['created_at']);

  return {
    id,
    distinct_ids: distinctIds,
    is_identified,
    properties,
    created_at,
    raw: rec,
  };
}

export function extractPersonsPage(
  res: HttpResponse,
  context: string,
): PaginatedList<NormalizedPerson> {
  assertStatus(res, 200, context);
  const rawList = extractArray(res.json, ['persons', 'items', 'results', 'data'], context);
  const bodyObj =
    res.json !== null && typeof res.json === 'object' && !Array.isArray(res.json)
      ? (res.json as Record<string, unknown>)
      : { items: rawList };
  const items = rawList.map((entry, idx) => normalizePersonRow(entry, `${context}[${idx}]`));
  return {
    items,
    nextCursor: extractCursor(bodyObj),
    total: extractOptionalNumber(bodyObj, ['total', 'count']),
    raw: bodyObj,
  };
}

export function extractPersonDetail(res: HttpResponse, context: string): NormalizedPerson {
  assertStatus(res, 200, context);
  const body = assertJsonObject(res, context);
  const candidate =
    body['person'] !== undefined &&
    body['person'] !== null &&
    typeof body['person'] === 'object' &&
    !Array.isArray(body['person'])
      ? body['person']
      : body;
  return normalizePersonRow(candidate, context);
}

function normalizeGroupRow(rawItem: unknown, context: string): NormalizedGroup {
  const rec = asRecord(rawItem, context);
  const group_type = extractString(rec, ['group_type', 'type'], `${context}.group_type`);
  const group_key = extractString(rec, ['group_key', 'key'], `${context}.group_key`);
  const group_type_index = extractOptionalNumber(rec, ['group_type_index', 'type_index']);
  const propsRaw = rec['properties'] ?? rec['group_properties'] ?? rec['props'] ?? {};
  let properties: Record<string, unknown>;
  if (typeof propsRaw === 'string') {
    let parsedProps: unknown;
    try {
      parsedProps = JSON.parse(propsRaw);
    } catch {
      throw new E2EAssertionError(
        'INVALID_GROUP_PROPERTIES',
        `[${context}] Failed to parse stringified properties JSON`,
        { actual: propsRaw },
      );
    }
    properties = asRecord(parsedProps, `${context}.properties`);
  } else {
    properties = asRecord(propsRaw, `${context}.properties`);
  }

  return {
    group_type,
    group_key,
    group_type_index,
    properties,
    raw: rec,
  };
}

export function extractGroupsPage(
  res: HttpResponse,
  context: string,
): PaginatedList<NormalizedGroup> {
  assertStatus(res, 200, context);
  const rawList = extractArray(res.json, ['groups', 'items', 'results', 'data'], context);
  const bodyObj =
    res.json !== null && typeof res.json === 'object' && !Array.isArray(res.json)
      ? (res.json as Record<string, unknown>)
      : { items: rawList };
  const items = rawList.map((entry, idx) => normalizeGroupRow(entry, `${context}[${idx}]`));
  return {
    items,
    nextCursor: extractCursor(bodyObj),
    total: extractOptionalNumber(bodyObj, ['total', 'count']),
    raw: bodyObj,
  };
}

function normalizeCohortRow(rawItem: unknown, context: string): NormalizedCohort {
  const rec = asRecord(rawItem, context);
  const id = extractString(rec, ['id', 'cohort_id'], `${context}.id`, { allowNumericId: true });
  const name = extractString(rec, ['name'], `${context}.name`);
  const is_static = extractOptionalBoolean(rec, ['is_static']);
  const count = extractOptionalNumber(rec, ['count', 'member_count', 'person_count']);
  return { id, name, is_static, count, raw: rec };
}

export function extractCohort(res: HttpResponse, context: string): NormalizedCohort {
  assertStatus(res, [200, 201], context);
  const body = assertJsonObject(res, context);
  const candidate =
    body['cohort'] !== undefined &&
    body['cohort'] !== null &&
    typeof body['cohort'] === 'object' &&
    !Array.isArray(body['cohort'])
      ? body['cohort']
      : body;
  return normalizeCohortRow(candidate, context);
}

export function extractCohortsList(
  res: HttpResponse,
  context: string,
): readonly NormalizedCohort[] {
  assertStatus(res, 200, context);
  const rawList = extractArray(res.json, ['cohorts', 'items', 'results', 'data'], context);
  return rawList.map((entry, idx) => normalizeCohortRow(entry, `${context}[${idx}]`));
}

// -----------------------------------------------------------------------------
// Async WAL Persistence Wait Helpers
// -----------------------------------------------------------------------------

export async function waitForEventUuids(
  ctx: TestContext,
  proj: BootstrappedProject,
  expectedUuids: readonly string[],
  query?: Readonly<Record<string, string | number | boolean | undefined>>,
  opts?: { readonly timeoutMs?: number; readonly intervalMs?: number },
): Promise<{
  readonly byUuid: ReadonlyMap<string, NormalizedEvent>;
  readonly allEvents: readonly NormalizedEvent[];
}> {
  const expectedSet = new Set(expectedUuids);
  return pollUntil(
    async () => {
      const collected: NormalizedEvent[] = [];
      const seen = new Map<string, NormalizedEvent>();
      let cursor: string | undefined;
      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
          limit: Math.max(100, expectedUuids.length + 10),
          ...query,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const page = extractEventsPage(res, 'waitForEventUuids.listEvents');
        for (const ev of page.items) {
          collected.push(ev);
          seen.set(ev.uuid, ev);
        }
        if (page.nextCursor === null) {
          break;
        }
        cursor = page.nextCursor;
      }
      return { byUuid: seen, allEvents: collected };
    },
    ({ byUuid }) => {
      for (const uuid of expectedSet) {
        if (!byUuid.has(uuid)) {
          return false;
        }
      }
      return true;
    },
    {
      signal: ctx.signal,
      description: `${expectedUuids.length} ingested event UUID(s) to flush into SQLite WAL`,
      timeoutMs: opts?.timeoutMs ?? 6_000,
      intervalMs: opts?.intervalMs ?? 50,
    },
  );
}

export async function waitForPerson(
  ctx: TestContext,
  proj: BootstrappedProject,
  distinctId: string,
  predicate?: (person: NormalizedPerson) => boolean,
  opts?: { readonly timeoutMs?: number; readonly intervalMs?: number },
): Promise<NormalizedPerson> {
  const result = await pollUntil(
    async () => {
      let cursor: string | undefined;
      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        const res = await ctx.http.listPersons(proj.projectId, proj.adminAuth, {
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const page = extractPersonsPage(res, 'waitForPerson.listPersons');
        const match = page.items.find((p) => p.distinct_ids.includes(distinctId));
        if (match !== undefined) {
          return match;
        }
        if (page.nextCursor === null) {
          break;
        }
        cursor = page.nextCursor;
      }
      return undefined;
    },
    (person) => person !== undefined && (predicate === undefined || predicate(person)),
    {
      signal: ctx.signal,
      description: `person with distinct_id="${distinctId}"`,
      timeoutMs: opts?.timeoutMs ?? 6_000,
      intervalMs: opts?.intervalMs ?? 50,
    },
  );
  assertDefined(result, `Expected person with distinct_id="${distinctId}"`);
  return result;
}

export async function waitForGroup(
  ctx: TestContext,
  proj: BootstrappedProject,
  groupType: string,
  groupKey: string,
  predicate?: (group: NormalizedGroup) => boolean,
  opts?: { readonly timeoutMs?: number; readonly intervalMs?: number },
): Promise<NormalizedGroup> {
  const result = await pollUntil(
    async () => {
      let cursor: string | undefined;
      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        const res = await ctx.http.listGroups(proj.projectId, proj.adminAuth, {
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const page = extractGroupsPage(res, 'waitForGroup.listGroups');
        const match = page.items.find(
          (g) => g.group_type === groupType && g.group_key === groupKey,
        );
        if (match !== undefined) {
          return match;
        }
        if (page.nextCursor === null) {
          break;
        }
        cursor = page.nextCursor;
      }
      return undefined;
    },
    (group) => group !== undefined && (predicate === undefined || predicate(group)),
    {
      signal: ctx.signal,
      description: `group (${groupType}:${groupKey})`,
      timeoutMs: opts?.timeoutMs ?? 6_000,
      intervalMs: opts?.intervalMs ?? 50,
    },
  );
  assertDefined(result, `Expected group (${groupType}:${groupKey})`);
  return result;
}

// -----------------------------------------------------------------------------
// Analytics Rate Helper
// -----------------------------------------------------------------------------

export function assertConversionRateMatches(
  actual: number,
  expectedRatio: number,
  toleranceRatio: number,
  label: string,
): void {
  if (!Number.isFinite(actual)) {
    throw new E2EAssertionError(
      'CONVERSION_RATE_NON_FINITE',
      `[${label}] Expected finite conversion rate, got ${String(actual)}`,
      { expected: expectedRatio, actual },
    );
  }
  const matchesFraction = Math.abs(actual - expectedRatio) <= toleranceRatio;
  const matchesPercent =
    expectedRatio > 0 && Math.abs(actual - expectedRatio * 100) <= toleranceRatio * 100;
  if (!matchesFraction && !matchesPercent) {
    throw new E2EAssertionError(
      'CONVERSION_RATE_MISMATCH',
      `[${label}] Expected conversion rate ${expectedRatio.toFixed(4)} (or ${(expectedRatio * 100).toFixed(2)}%) ± ${toleranceRatio}, got ${actual}`,
      { expected: expectedRatio, actual },
    );
  }
}

// -----------------------------------------------------------------------------
// SQL Console, Health Telemetry & MCP Helpers (FA-10..FA-13 & Cross-Tier)
// -----------------------------------------------------------------------------

function normalizeColumnNames(rawCols: unknown, tableName: string, context: string): string[] {
  if (!Array.isArray(rawCols)) {
    throw new E2EAssertionError(
      'SQL_SCHEMA_INVALID',
      `[${context}] Table "${tableName}" has non-array columns: ${safeJsonSnippet(rawCols)}`,
    );
  }
  const cols: string[] = [];
  for (const col of rawCols) {
    if (typeof col === 'string' && col.trim() !== '') {
      cols.push(col);
    } else if (col !== null && typeof col === 'object' && !Array.isArray(col)) {
      const name = extractOptionalString(col as Record<string, unknown>, ['name', 'column', 'column_name']);
      if (name !== undefined) {
        cols.push(name);
      }
    }
  }
  return cols;
}

function normalizeTableEntry(entry: unknown, context: string): SqlSchemaTable {
  const rec = asRecord(entry, context);
  const name = extractString(rec, ['name', 'table_name', 'table'], `${context}.name`);
  const rawCols = rec['columns'] ?? rec['fields'];
  const columns = normalizeColumnNames(rawCols, name, context);
  return { name, columns };
}

export function extractSqlSchemaTables(json: unknown, context: string): readonly SqlSchemaTable[] {
  const tables: SqlSchemaTable[] = [];

  if (Array.isArray(json)) {
    for (let i = 0; i < json.length; i++) {
      tables.push(normalizeTableEntry(json[i], `${context}[${i}]`));
    }
  } else {
    const root = asRecord(json, context);
    const container =
      root['schema'] !== undefined &&
      root['schema'] !== null &&
      typeof root['schema'] === 'object' &&
      !Array.isArray(root['schema'])
        ? (root['schema'] as Record<string, unknown>)
        : root;

    const rawTables = container['tables'];
    if (Array.isArray(rawTables)) {
      for (let i = 0; i < rawTables.length; i++) {
        tables.push(normalizeTableEntry(rawTables[i], `${context}.tables[${i}]`));
      }
    } else if (rawTables !== null && typeof rawTables === 'object') {
      for (const [tableName, tableVal] of Object.entries(rawTables as Record<string, unknown>)) {
        if (Array.isArray(tableVal)) {
          tables.push({
            name: tableName,
            columns: normalizeColumnNames(tableVal, tableName, `${context}.tables.${tableName}`),
          });
        } else {
          const rec = asRecord(tableVal, `${context}.tables.${tableName}`);
          tables.push({
            name: tableName,
            columns: normalizeColumnNames(
              rec['columns'] ?? rec['fields'],
              tableName,
              `${context}.tables.${tableName}`,
            ),
          });
        }
      }
    }

    const rawViews = container['views'];
    if (Array.isArray(rawViews)) {
      for (let i = 0; i < rawViews.length; i++) {
        tables.push(normalizeTableEntry(rawViews[i], `${context}.views[${i}]`));
      }
    }
  }

  if (tables.length === 0) {
    throw new E2EAssertionError(
      'SQL_SCHEMA_INVALID',
      `[${context}] Extracted SQL schema contains zero tables/views: ${safeJsonSnippet(json)}`,
      { actual: json },
    );
  }
  return tables;
}

export function assertSqlQueryResponse(res: HttpResponse, context: string): SqlQueryResult {
  assertStatus(res, 200, context);
  const obj = assertJsonShape(res.json, ['columns', 'rows', 'truncated', 'elapsed_ms'], context);
  const rawCols = obj['columns'];
  assert(
    Array.isArray(rawCols) && rawCols.every((c) => typeof c === 'string'),
    `[${context}] columns must be string[], got ${safeJsonSnippet(rawCols)}`,
  );
  const rawRows = obj['rows'];
  assert(
    Array.isArray(rawRows),
    `[${context}] rows must be an array, got ${safeJsonSnippet(rawRows)}`,
  );
  const truncated = obj['truncated'];
  assert(
    typeof truncated === 'boolean',
    `[${context}] truncated must be boolean, got ${typeof truncated}`,
  );
  const elapsed_ms = obj['elapsed_ms'];
  assert(
    typeof elapsed_ms === 'number' && Number.isFinite(elapsed_ms) && elapsed_ms >= 0,
    `[${context}] elapsed_ms must be non-negative finite number, got ${String(elapsed_ms)}`,
  );

  return {
    columns: rawCols as string[],
    rows: rawRows as unknown[],
    truncated,
    elapsed_ms,
  };
}

export function getSqlCell(
  columns: readonly string[],
  row: unknown,
  colName: string,
  context: string,
): unknown {
  const targetLower = colName.toLowerCase();
  const colIdx = columns.findIndex((c) => c.toLowerCase() === targetLower);
  if (colIdx === -1) {
    throw new E2EAssertionError(
      'SQL_CELL_MISSING',
      `[${context}] Column "${colName}" not found in columns [${columns.join(', ')}]`,
      { expected: colName, actual: columns },
    );
  }

  if (Array.isArray(row)) {
    if (row.length !== columns.length) {
      throw new E2EAssertionError(
        'SQL_ROW_LENGTH_MISMATCH',
        `[${context}] Row length ${row.length} does not match columns length ${columns.length}`,
        { expected: columns.length, actual: row.length },
      );
    }
    return row[colIdx];
  }

  const rowObj = asRecord(row, `${context}.row`);
  for (const [k, v] of Object.entries(rowObj)) {
    if (k.toLowerCase() === targetLower) {
      return v;
    }
  }
  throw new E2EAssertionError(
    'SQL_CELL_MISSING',
    `[${context}] Key "${colName}" not found in row object ${safeJsonSnippet(rowObj)}`,
    { expected: colName, actual: Object.keys(rowObj) },
  );
}

function readNestedPath(obj: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function extractHealthNumber(
  root: Readonly<Record<string, unknown>>,
  paths: readonly (readonly string[])[],
  fieldLabel: string,
  context: string,
): number {
  for (const path of paths) {
    const val = readNestedPath(root, path);
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  throw new E2EAssertionError(
    'HEALTH_TELEMETRY_MISSING',
    `[${context}] Missing required numeric telemetry field "${fieldLabel}" (checked: ${paths.map((p) => p.join('.')).join(', ')}). Payload: ${safeJsonSnippet(root)}`,
    { expected: fieldLabel, actual: root },
  );
}

export function extractHealthTelemetry(json: unknown, context: string): HealthTelemetry {
  const root = asRecord(json, context);

  const rssBytes = extractHealthNumber(
    root,
    [
      ['memory', 'rss_bytes'],
      ['process', 'rss_bytes'],
      ['rss_bytes'],
      ['memory_rss_bytes'],
    ],
    'rssBytes',
    context,
  );

  const coreDbBytes = extractHealthNumber(
    root,
    [
      ['storage', 'core_db_bytes'],
      ['sqlite', 'core_db_bytes'],
      ['disk', 'core_db_bytes'],
      ['databases', 'core_bytes'],
      ['core_db_bytes'],
    ],
    'coreDbBytes',
    context,
  );

  const eventsDbBytes = extractHealthNumber(
    root,
    [
      ['storage', 'events_db_bytes'],
      ['sqlite', 'events_db_bytes'],
      ['disk', 'events_db_bytes'],
      ['databases', 'events_bytes'],
      ['events_db_bytes'],
    ],
    'eventsDbBytes',
    context,
  );

  let walBytes: number | undefined;
  for (const path of [
    ['storage', 'wal_bytes'],
    ['sqlite', 'wal_bytes'],
    ['disk', 'wal_bytes'],
    ['databases', 'wal_bytes'],
    ['wal_bytes'],
  ] as const) {
    const val = readNestedPath(root, path);
    if (typeof val === 'number' && Number.isFinite(val)) {
      walBytes = val;
      break;
    }
  }
  if (walBytes === undefined) {
    const coreWal = readNestedPath(root, ['storage', 'core_wal_bytes']) ?? root['core_wal_bytes'];
    const eventsWal =
      readNestedPath(root, ['storage', 'events_wal_bytes']) ?? root['events_wal_bytes'];
    if (
      typeof coreWal === 'number' &&
      Number.isFinite(coreWal) &&
      typeof eventsWal === 'number' &&
      Number.isFinite(eventsWal)
    ) {
      walBytes = coreWal + eventsWal;
    }
  }
  if (walBytes === undefined) {
    throw new E2EAssertionError(
      'HEALTH_TELEMETRY_MISSING',
      `[${context}] Missing required WAL size metric (wal_bytes or core_wal_bytes+events_wal_bytes)`,
      { actual: root },
    );
  }

  const ingestEventsPerSec = extractHealthNumber(
    root,
    [
      ['ingest', 'events_per_sec'],
      ['ingest', 'ev_per_sec'],
      ['ingest', 'rate_per_sec'],
      ['ingest_events_per_sec'],
      ['ingest_eps'],
    ],
    'ingestEventsPerSec',
    context,
  );

  const ingestQueueDepth = extractHealthNumber(
    root,
    [
      ['ingest', 'queue_depth'],
      ['ingest_queue_depth'],
    ],
    'ingestQueueDepth',
    context,
  );

  const queryLatencyP95Ms = extractHealthNumber(
    root,
    [
      ['query_latency', 'p95_ms'],
      ['query_latency_ms', 'p95'],
      ['queries', 'p95_ms'],
      ['latency', 'p95_ms'],
      ['query_p95_ms'],
    ],
    'queryLatencyP95Ms',
    context,
  );

  const hasP50OrP99 = [
    ['query_latency', 'p50_ms'],
    ['query_latency', 'p99_ms'],
    ['query_latency_ms', 'p50'],
    ['query_latency_ms', 'p99'],
    ['queries', 'p50_ms'],
    ['queries', 'p99_ms'],
    ['latency', 'p50_ms'],
    ['latency', 'p99_ms'],
    ['query_p50_ms'],
    ['query_p99_ms'],
  ].some((p) => {
    const v = readNestedPath(root, p);
    return typeof v === 'number' && Number.isFinite(v);
  });
  if (!hasP50OrP99) {
    throw new E2EAssertionError(
      'HEALTH_TELEMETRY_MISSING',
      `[${context}] Expected query latency p50 or p99 alongside p95_ms`,
      { actual: root },
    );
  }

  const tigrisPutCount = extractHealthNumber(
    root,
    [
      ['tigris', 'put_count'],
      ['tigris', 'puts'],
      ['s3', 'put_count'],
      ['s3', 'puts'],
      ['object_storage', 'put_count'],
      ['tigris_put_count'],
    ],
    'tigrisPutCount',
    context,
  );

  const tigrisGetCount = extractHealthNumber(
    root,
    [
      ['tigris', 'get_count'],
      ['tigris', 'gets'],
      ['s3', 'get_count'],
      ['s3', 'gets'],
      ['object_storage', 'get_count'],
      ['tigris_get_count'],
    ],
    'tigrisGetCount',
    context,
  );

  const tigrisBytes = extractHealthNumber(
    root,
    [
      ['tigris', 'storage_bytes'],
      ['tigris', 'bytes'],
      ['s3', 'storage_bytes'],
      ['s3', 'bytes'],
      ['object_storage', 'storage_bytes'],
      ['object_storage', 'bytes'],
      ['tigris_bytes'],
    ],
    'tigrisBytes',
    context,
  );

  const backupStatus = root['backup'] ?? root['backups'] ?? root['backup_status'];
  if (backupStatus === undefined || backupStatus === null) {
    throw new E2EAssertionError(
      'HEALTH_TELEMETRY_MISSING',
      `[${context}] Missing backup status domain (backup | backups | backup_status)`,
      { actual: root },
    );
  }

  const projectedMonthlyCostUsd = extractHealthNumber(
    root,
    [
      ['cost', 'projected_monthly_usd'],
      ['cost', 'total_monthly_usd'],
      ['cost', 'monthly_usd'],
      ['projected_monthly_cost_usd'],
      ['estimated_monthly_cost_usd'],
    ],
    'projectedMonthlyCostUsd',
    context,
  );

  return {
    rssBytes,
    coreDbBytes,
    eventsDbBytes,
    walBytes,
    ingestEventsPerSec,
    ingestQueueDepth,
    queryLatencyP95Ms,
    tigrisPutCount,
    tigrisGetCount,
    tigrisBytes,
    backupStatus,
    projectedMonthlyCostUsd,
    raw: root,
  };
}

export function buildMcpToolArgs(
  toolDef: McpToolDefinition | undefined,
  canonicalArgs: Readonly<Record<string, unknown>>,
  projectId: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...canonicalArgs };
  const schemaProps =
    toolDef?.inputSchema !== undefined &&
    toolDef.inputSchema['properties'] !== null &&
    typeof toolDef.inputSchema['properties'] === 'object' &&
    !Array.isArray(toolDef.inputSchema['properties'])
      ? (toolDef.inputSchema['properties'] as Record<string, unknown>)
      : undefined;

  if (schemaProps === undefined) {
    return out;
  }

  // Auto-inject project_id / projectId if schema declares it
  if ('project_id' in schemaProps && out['project_id'] === undefined) {
    out['project_id'] = projectId;
  } else if ('projectId' in schemaProps && out['projectId'] === undefined) {
    out['projectId'] = projectId;
  }

  // Adapt funnel `steps` schema: string[] vs { event: string }[]
  if ('steps' in schemaProps && Array.isArray(out['steps'])) {
    const stepsProp = schemaProps['steps'];
    if (stepsProp !== null && typeof stepsProp === 'object' && !Array.isArray(stepsProp)) {
      const itemsSchema = (stepsProp as Record<string, unknown>)['items'];
      if (itemsSchema !== null && typeof itemsSchema === 'object' && !Array.isArray(itemsSchema)) {
        const itemsType = (itemsSchema as Record<string, unknown>)['type'];
        if (itemsType === 'string') {
          out['steps'] = out['steps'].map((s) =>
            typeof s === 'string'
              ? s
              : typeof s === 'object' && s !== null && 'event' in s
                ? String((s as Record<string, unknown>)['event'])
                : String(s),
          );
        } else if (itemsType === 'object') {
          out['steps'] = out['steps'].map((s) =>
            typeof s === 'string' ? { event: s } : s,
          );
        }
      }
    }
  }

  // Adapt funnel conversion window key aliases
  const windowSec = out['window_seconds'];
  if (typeof windowSec === 'number') {
    if (!('window_seconds' in schemaProps)) {
      delete out['window_seconds'];
      if ('conversion_window_seconds' in schemaProps) {
        out['conversion_window_seconds'] = windowSec;
      } else if ('window_hours' in schemaProps) {
        out['window_hours'] = Math.max(1, Math.round(windowSec / 3600));
      } else if ('conversion_window_hours' in schemaProps) {
        out['conversion_window_hours'] = Math.max(1, Math.round(windowSec / 3600));
      }
    }
  }

  // Adapt experiment ID alias (`experiment_id` vs `id`)
  if (out['experiment_id'] !== undefined && !('experiment_id' in schemaProps) && 'id' in schemaProps) {
    out['id'] = out['experiment_id'];
    delete out['experiment_id'];
  }

  return out;
}

export function parseMcpToolJson(res: McpToolCallResult, context: string): unknown {
  if (res.isError === true) {
    const errText = res.content.map((c) => c.text ?? '').join(' ').trim();
    throw new E2EAssertionError(
      'MCP_TOOL_ERROR',
      `[${context}] MCP tool returned isError=true: ${errText || safeJsonSnippet(res)}`,
      { actual: res },
    );
  }
  if (res.structuredContent !== undefined) {
    return res.structuredContent;
  }
  const textItems = res.content
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string);
  if (textItems.length === 0) {
    throw new E2EAssertionError(
      'MCP_TOOL_EMPTY_CONTENT',
      `[${context}] MCP tool returned neither structuredContent nor text content`,
      { actual: res },
    );
  }
  const combined = textItems.join('\n').trim();
  try {
    return JSON.parse(combined) as unknown;
  } catch {
    throw new E2EAssertionError(
      'MCP_TOOL_INVALID_JSON',
      `[${context}] MCP tool text content is not valid JSON: ${combined.slice(0, 300)}`,
      { actual: combined },
    );
  }
}
