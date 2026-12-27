import { inspect, isDeepStrictEqual } from 'node:util';
import type { HttpResponse } from './http-client.js';

export class E2EAssertionError extends Error {
  readonly code: string;
  readonly expected?: unknown;
  readonly actual?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: string,
    message: string,
    opts?: {
      readonly expected?: unknown;
      readonly actual?: unknown;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(message);
    this.name = 'E2EAssertionError';
    this.code = code;
    this.expected = opts?.expected;
    this.actual = opts?.actual;
    this.details = opts?.details;
  }
}

function formatSnippet(text: string, maxLen = 500): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen)}… (${text.length} chars total)`;
}

function formatVal(val: unknown): string {
  return inspect(val, { depth: 4, maxStringLength: 200, compact: true });
}

export function assert(
  condition: unknown,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): asserts condition {
  if (!condition) {
    throw new E2EAssertionError('ASSERTION_FAILED', message, { details });
  }
}

export function assertEqual<T>(actual: T, expected: T, message?: string): void {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new E2EAssertionError(
      'ASSERT_EQUAL_FAILED',
      message
        ? `${message}: expected ${formatVal(expected)}, got ${formatVal(actual)}`
        : `Expected ${formatVal(expected)}, got ${formatVal(actual)}`,
      { expected, actual },
    );
  }
}

export function assertNotEqual<T>(actual: T, unexpected: T, message?: string): void {
  if (isDeepStrictEqual(actual, unexpected)) {
    throw new E2EAssertionError(
      'ASSERT_NOT_EQUAL_FAILED',
      message
        ? `${message}: value must not equal ${formatVal(unexpected)}`
        : `Expected value not to equal ${formatVal(unexpected)}`,
      { expected: `not ${formatVal(unexpected)}`, actual },
    );
  }
}

export function assertDefined<T>(
  value: T | null | undefined,
  message?: string,
): asserts value is T {
  if (value === null || value === undefined) {
    throw new E2EAssertionError(
      'ASSERT_DEFINED_FAILED',
      message ?? `Expected value to be defined and non-null, got ${String(value)}`,
      { actual: value },
    );
  }
}

export function assertMatch(actual: string, pattern: RegExp, message?: string): void {
  if (!pattern.test(actual)) {
    throw new E2EAssertionError(
      'ASSERT_MATCH_FAILED',
      message
        ? `${message}: "${formatSnippet(actual, 200)}" did not match ${pattern.toString()}`
        : `Expected "${formatSnippet(actual, 200)}" to match ${pattern.toString()}`,
      { expected: pattern.toString(), actual },
    );
  }
}

export function assertIncludes<T>(
  haystack: readonly T[] | string,
  needle: T | string,
  message?: string,
): void {
  const found =
    typeof haystack === 'string'
      ? typeof needle === 'string' && haystack.includes(needle)
      : haystack.some((item) => isDeepStrictEqual(item, needle));
  if (!found) {
    throw new E2EAssertionError(
      'ASSERT_INCLUDES_FAILED',
      message
        ? `${message}: expected ${formatVal(haystack)} to include ${formatVal(needle)}`
        : `Expected ${formatVal(haystack)} to include ${formatVal(needle)}`,
      { expected: needle, actual: haystack },
    );
  }
}

export async function assertRejects(
  fn: () => Promise<unknown>,
  expectedPattern?: RegExp | string,
  message?: string,
): Promise<Error> {
  let rejected = false;
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    rejected = true;
    caught = err;
  }
  if (!rejected) {
    throw new E2EAssertionError(
      'ASSERT_REJECTS_FAILED',
      message ?? 'Expected async function to reject, but it resolved',
    );
  }
  const errorObj = caught instanceof Error ? caught : new Error(String(caught));
  if (expectedPattern !== undefined) {
    const matched =
      typeof expectedPattern === 'string'
        ? errorObj.message.includes(expectedPattern)
        : expectedPattern.test(errorObj.message);
    if (!matched) {
      throw new E2EAssertionError(
        'ASSERT_REJECTS_MISMATCH',
        message
          ? `${message}: rejected error "${errorObj.message}" did not match ${String(expectedPattern)}`
          : `Rejected error "${errorObj.message}" did not match ${String(expectedPattern)}`,
        { expected: String(expectedPattern), actual: errorObj.message },
      );
    }
  }
  return errorObj;
}

export function assertStatus(
  res: HttpResponse,
  expected: number | readonly number[],
  context?: string,
): void {
  const allowed = typeof expected === 'number' ? [expected] : expected;
  if (!allowed.includes(res.status)) {
    const prefix = context ? `[${context}] ` : '';
    throw new E2EAssertionError(
      'HTTP_STATUS_MISMATCH',
      `${prefix}Expected HTTP status ${allowed.join(' or ')}, got ${res.status}. Body: ${formatSnippet(res.text)}`,
      {
        expected: allowed,
        actual: res.status,
        details: { durationMs: res.durationMs, responseSnippet: formatSnippet(res.text) },
      },
    );
  }
}

export function assertHeaderPresent(
  res: HttpResponse,
  headerName: string,
  context?: string,
): string {
  const value = res.headers.get(headerName);
  if (value === null || value.trim() === '') {
    const prefix = context ? `[${context}] ` : '';
    throw new E2EAssertionError(
      'HTTP_HEADER_MISSING',
      `${prefix}Expected HTTP header "${headerName}" to be present and non-empty`,
      { expected: headerName, actual: value },
    );
  }
  return value;
}

export function assertHeader(
  res: HttpResponse,
  headerName: string,
  expected: string | RegExp,
  context?: string,
): void {
  const value = assertHeaderPresent(res, headerName, context);
  const matched =
    typeof expected === 'string'
      ? value.toLowerCase() === expected.toLowerCase()
      : expected.test(value);
  if (!matched) {
    const prefix = context ? `[${context}] ` : '';
    throw new E2EAssertionError(
      'HTTP_HEADER_MISMATCH',
      `${prefix}Header "${headerName}" expected ${String(expected)}, got "${value}"`,
      { expected: String(expected), actual: value },
    );
  }
}

export function assertContentType(
  res: HttpResponse,
  expectedPrefix: string,
  context?: string,
): void {
  const value = assertHeaderPresent(res, 'content-type', context);
  const normalized = value.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!normalized.startsWith(expectedPrefix.toLowerCase())) {
    const prefix = context ? `[${context}] ` : '';
    throw new E2EAssertionError(
      'HTTP_CONTENT_TYPE_MISMATCH',
      `${prefix}Expected Content-Type starting with "${expectedPrefix}", got "${value}"`,
      { expected: expectedPrefix, actual: value },
    );
  }
}

export function assertJsonObject(
  res: HttpResponse,
  context?: string,
): Record<string, unknown> {
  const val = res.json;
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    const prefix = context ? `[${context}] ` : '';
    throw new E2EAssertionError(
      'JSON_OBJECT_EXPECTED',
      `${prefix}Expected JSON object response body, got ${formatSnippet(res.text)}`,
      { actual: val },
    );
  }
  return val as Record<string, unknown>;
}

export function assertJsonShape(
  value: unknown,
  requiredKeys: readonly string[],
  context?: string,
): Record<string, unknown> {
  const prefix = context ? `[${context}] ` : '';
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new E2EAssertionError(
      'JSON_SHAPE_NOT_OBJECT',
      `${prefix}Expected plain JSON object for shape validation, got ${formatVal(value)}`,
      { expected: requiredKeys, actual: value },
    );
  }
  const obj = value as Record<string, unknown>;
  const missing = requiredKeys.filter((key) => !(key in obj) || obj[key] === undefined);
  if (missing.length > 0) {
    throw new E2EAssertionError(
      'JSON_SHAPE_MISSING_KEYS',
      `${prefix}Missing required JSON keys: ${missing.join(', ')}. Present keys: ${Object.keys(obj).join(', ')}`,
      { expected: requiredKeys, actual: Object.keys(obj), details: { missing } },
    );
  }
  return obj;
}

export function assertCloseTo(
  actual: number,
  expected: number,
  tolerance: number,
  message?: string,
): void {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new E2EAssertionError(
      'ASSERT_CLOSE_TO_NON_FINITE',
      message
        ? `${message}: non-finite or negative tolerance (actual=${actual}, expected=${expected}, tolerance=${tolerance})`
        : `Non-finite value or invalid tolerance: actual=${actual}, expected=${expected}, tolerance=${tolerance}`,
      { expected, actual, details: { tolerance } },
    );
  }
  const diff = Math.abs(actual - expected);
  if (diff > tolerance) {
    throw new E2EAssertionError(
      'ASSERT_CLOSE_TO_FAILED',
      message
        ? `${message}: expected ${expected} ± ${tolerance}, got ${actual} (diff=${diff})`
        : `Expected ${actual} to be within ±${tolerance} of ${expected} (diff=${diff})`,
      { expected, actual, details: { tolerance, diff } },
    );
  }
}

export function assertInRange(
  actual: number,
  min: number,
  max: number,
  message?: string,
): void {
  if (!Number.isFinite(actual) || actual < min || actual > max) {
    throw new E2EAssertionError(
      'ASSERT_IN_RANGE_FAILED',
      message
        ? `${message}: expected value in [${min}, ${max}], got ${actual}`
        : `Expected ${actual} to be within [${min}, ${max}]`,
      { expected: [min, max], actual },
    );
  }
}

export function assertLatencyUnder(
  durationMs: number,
  budgetMs: number,
  label?: string,
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > budgetMs) {
    const tag = label ? `[${label}] ` : '';
    throw new E2EAssertionError(
      'SLA_LATENCY_EXCEEDED',
      `${tag}Latency ${durationMs.toFixed(1)} ms exceeded SLA budget of ${budgetMs} ms`,
      { expected: `<= ${budgetMs} ms`, actual: durationMs },
    );
  }
}

export function assertMonotonicNonDecreasing(
  values: readonly number[],
  label?: string,
): void {
  const tag = label ? `[${label}] ` : '';
  if (values.length > 0 && !Number.isFinite(values[0])) {
    throw new E2EAssertionError(
      'MONOTONIC_NON_DECREASING_FAILED',
      `${tag}Sequence contains non-finite value at index 0: ${String(values[0])}`,
      { actual: values, details: { index: 0, value: values[0] } },
    );
  }
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1];
    const curr = values[i];
    if (prev === undefined || curr === undefined || !Number.isFinite(prev) || !Number.isFinite(curr) || curr < prev) {
      throw new E2EAssertionError(
        'MONOTONIC_NON_DECREASING_FAILED',
        `${tag}Sequence decreased at index ${i}: ${String(prev)} -> ${String(curr)}`,
        { actual: values, details: { index: i, prev, curr } },
      );
    }
  }
}

export function assertMonotonicNonIncreasing(
  values: readonly number[],
  label?: string,
): void {
  const tag = label ? `[${label}] ` : '';
  if (values.length > 0 && !Number.isFinite(values[0])) {
    throw new E2EAssertionError(
      'MONOTONIC_NON_INCREASING_FAILED',
      `${tag}Sequence contains non-finite value at index 0: ${String(values[0])}`,
      { actual: values, details: { index: 0, value: values[0] } },
    );
  }
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1];
    const curr = values[i];
    if (prev === undefined || curr === undefined || !Number.isFinite(prev) || !Number.isFinite(curr) || curr > prev) {
      throw new E2EAssertionError(
        'MONOTONIC_NON_INCREASING_FAILED',
        `${tag}Sequence increased at index ${i}: ${String(prev)} -> ${String(curr)}`,
        { actual: values, details: { index: i, prev, curr } },
      );
    }
  }
}

interface SecretVariant {
  readonly encoding: string;
  readonly bytes: Buffer;
}

function buildSecretVariants(secret: string): readonly SecretVariant[] {
  const utf8 = Buffer.from(secret, 'utf8');
  const lower = Buffer.from(secret.toLowerCase(), 'utf8');
  const utf16le = Buffer.from(secret, 'utf16le');
  const urlEncoded = Buffer.from(encodeURIComponent(secret), 'utf8');
  const base64Full = Buffer.from(utf8.toString('base64'), 'utf8');
  const variants: SecretVariant[] = [
    { encoding: 'utf8', bytes: utf8 },
    { encoding: 'utf8-lower', bytes: lower },
    { encoding: 'utf16le', bytes: utf16le },
    { encoding: 'url-encoded', bytes: urlEncoded },
    { encoding: 'base64', bytes: base64Full },
  ];

  const base64Trimmed = utf8.toString('base64').replace(/=+$/, '');
  if (secret.length >= 6 && base64Trimmed.length !== base64Full.length) {
    variants.push({
      encoding: 'base64-unpadded',
      bytes: Buffer.from(base64Trimmed, 'utf8'),
    });
  }
  return variants;
}

export function assertZeroLeakBytes(
  buffer: Uint8Array,
  forbiddenSecrets: readonly string[],
  label?: string,
): void {
  if (forbiddenSecrets.length === 0) {
    throw new E2EAssertionError(
      'INVALID_PRIVACY_CANARY',
      'assertZeroLeakBytes requires at least one non-empty secret canary',
    );
  }
  const haystack = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const tag = label ? `[${label}] ` : '';

  for (const secret of forbiddenSecrets) {
    if (secret.length === 0) {
      throw new E2EAssertionError(
        'INVALID_PRIVACY_CANARY',
        `${tag}forbiddenSecrets must not contain empty strings`,
      );
    }
    const variants = buildSecretVariants(secret);
    for (const variant of variants) {
      if (variant.bytes.length === 0) {
        continue;
      }
      const offset = haystack.indexOf(variant.bytes);
      if (offset !== -1) {
        throw new E2EAssertionError(
          'PRIVACY_LEAK_DETECTED',
          `${tag}Detected leaked secret (${variant.encoding}) at byte offset ${offset}`,
          {
            details: {
              label: label ?? 'payload',
              encoding: variant.encoding,
              byteOffset: offset,
              secretLength: secret.length,
            },
          },
        );
      }
    }
  }
}

const DATA_IMAGE_BASE64_RE = /data:image\/(png|jpeg|jpg|webp|gif);base64,/i;
const JSON_BASE64_BLOB_RE = /"base64"\s*:\s*"[A-Za-z0-9+/=]{128,}"/;

export function assertNoBase64ImagesInJson(
  payload: Uint8Array | string,
  label?: string,
): void {
  const text =
    typeof payload === 'string'
      ? payload
      : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
  const tag = label ? `[${label}] ` : '';

  const dataUriMatch = DATA_IMAGE_BASE64_RE.exec(text);
  if (dataUriMatch !== null) {
    throw new E2EAssertionError(
      'BASE64_IMAGE_IN_JSON_DETECTED',
      `${tag}Detected embedded data:image/*;base64 payload at offset ${dataUriMatch.index}`,
      { details: { offset: dataUriMatch.index, match: dataUriMatch[0] } },
    );
  }

  const blobMatch = JSON_BASE64_BLOB_RE.exec(text);
  if (blobMatch !== null) {
    throw new E2EAssertionError(
      'BASE64_IMAGE_IN_JSON_DETECTED',
      `${tag}Detected large JSON "base64" blob at offset ${blobMatch.index}`,
      { details: { offset: blobMatch.index } },
    );
  }
}
