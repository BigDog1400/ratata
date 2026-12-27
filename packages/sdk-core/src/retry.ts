export const DEFAULT_MAX_RETRY_AFTER_MS = 300_000

export type RetryClassification =
  | { readonly kind: 'success'; readonly status: number }
  | { readonly kind: 'halve_batch'; readonly status: 413 }
  | {
      readonly kind: 'retryable'
      readonly status?: number
      readonly retryAfterMs?: number
      readonly reason: string
    }
  | { readonly kind: 'permanent_drop'; readonly status: number; readonly reason: string }

export interface RetryDelayParams {
  readonly attempt: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
  readonly rngFloat: number
  readonly retryAfterMs?: number
}

export const MAX_TIMER_MS = 2_147_483_647

export function normalizeDelayMs(value: number | undefined, fallback: number): number {
  const v = value ?? fallback
  return Number.isFinite(v) && v >= 0 ? Math.min(MAX_TIMER_MS, Math.floor(v)) : fallback
}

const DELTA_SECONDS_RE = /^\d+$/
const HTTP_DATE_RE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d\d) ([A-Z][a-z]{2}) (\d{4})|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (\d\d)-([A-Z][a-z]{2})-(\d\d)) (\d\d:\d\d:\d\d) GMT$|^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) (\d\d| \d) (\d\d:\d\d:\d\d) (\d{4})$/

function parseHttpDateMs(s: string, nowMs: number): number | undefined {
  if (!Number.isFinite(nowMs)) return undefined
  const m = HTTP_DATE_RE.exec(s)
  if (!m) return undefined
  const [d, mo, y, t] = m[1]
    ? [+m[1], m[2]!, +m[3]!, m[7]!]
    : m[4]
      ? [
          +m[4],
          m[5]!,
          +m[6]! + Math.floor((new Date(nowMs).getUTCFullYear() - +m[6]! + 50) / 100) * 100,
          m[7]!,
        ]
      : [+m[9]!, m[8]!, +m[11]!, m[10]!]
  const ms = Date.parse(`${d} ${mo} ${y} ${t} GMT`)
  const check = new Date(ms)
  return check.getUTCFullYear() === y &&
    check.getUTCDate() === d &&
    check.toISOString().slice(11, 19) === t
    ? ms - nowMs
    : undefined
}

/**
 * Parses RFC 9110 Retry-After (delta-seconds or HTTP-date) clamped to [0, maxRetryAfterMs].
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs: number,
  maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS,
): number | undefined {
  if (header === null || header === undefined) return undefined
  const cap = normalizeDelayMs(maxRetryAfterMs, DEFAULT_MAX_RETRY_AFTER_MS)
  const trimmed = header.trim()
  const ms = DELTA_SECONDS_RE.test(trimmed)
    ? Number(trimmed) * 1_000
    : parseHttpDateMs(trimmed, nowMs)
  return ms === undefined ? undefined : Math.min(cap, Math.max(0, ms))
}

export type StatusCoreResult =
  | readonly [0]
  | readonly [1]
  | readonly [2, number | undefined]
  | readonly [3, string]

export function classifyStatusCore(
  status: number | undefined,
  batchLength: number,
  retryAfterHeader?: string | null,
  nowMs = 0,
  maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS,
): StatusCoreResult {
  if (status === undefined) return [2, undefined]
  if (status >= 200 && status <= 299) return [0]
  if (status === 413) return batchLength > 1 ? [1] : [3, 'single_event_payload_too_large']
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return [2, parseRetryAfterMs(retryAfterHeader, nowMs, maxRetryAfterMs)]
  }
  return [3, 'non_retryable_status']
}

/**
 * Total deterministic partition of HTTP status outcomes for batch ingestion.
 */
export function classifyHttpStatus(
  status: number | undefined,
  batchLength: number,
  retryAfterHeader?: string | null,
  nowMs = 0,
  maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS,
): RetryClassification {
  const r = classifyStatusCore(status, batchLength, retryAfterHeader, nowMs, maxRetryAfterMs)
  if (r[0] === 0) return { kind: 'success', status: status! }
  if (r[0] === 1) return { kind: 'halve_batch', status: 413 }
  if (r[0] === 3) return { kind: 'permanent_drop', status: status!, reason: r[1] }
  if (status === undefined) return { kind: 'retryable', reason: 'network_error' }
  const reason =
    status === 429 ? 'rate_limited' : status === 408 ? 'request_timeout' : 'server_error'
  return r[1] !== undefined
    ? { kind: 'retryable', status, retryAfterMs: r[1], reason }
    : { kind: 'retryable', status, reason }
}

export function calcRetryDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
  rngFloat: number,
  retryAfterMs?: number,
): number {
  if (Number.isFinite(retryAfterMs)) return normalizeDelayMs(retryAfterMs, 0)
  const base = normalizeDelayMs(baseDelayMs, 1_000)
  const max = normalizeDelayMs(maxDelayMs, 60_000)
  const expDelay = Math.min(max, base * 2 ** Math.min(30, Math.max(0, attempt - 1)))
  const ratio = Number.isFinite(jitterRatio) ? Math.min(1, Math.max(0, jitterRatio)) : 0.25
  return Math.round(expDelay * (1 - ratio + rngFloat * ratio))
}

/**
 * Computes retry delay honoring server Retry-After or capped exponential backoff with jitter.
 */
export function computeRetryDelayMs(params: RetryDelayParams): number {
  return calcRetryDelay(
    params.attempt,
    params.baseDelayMs,
    params.maxDelayMs,
    params.jitterRatio,
    params.rngFloat,
    params.retryAfterMs,
  )
}
