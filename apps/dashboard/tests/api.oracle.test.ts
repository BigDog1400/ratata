/*
 * Contract — Ratata Server HTTP Query/Header Helpers & Typed API Client
 *
 * Owns:
 *   - src/api/query.ts
 *   - src/api/client.ts
 *
 * Laws verified:
 *   1. api-query-and-error-parsing: encodePathSegment, buildQueryString, joinApiUrl,
 *      buildByteRangeHeader, parseContentRangeHeader, parseRetryAfterHeader, and
 *      parseApiErrorResponse match an independent RFC 9110 + Ratata error-envelope model.
 *   2. api-client-wire-contract: Every RatataApiClient endpoint emits exact HTTP method, URL,
 *      credentials: 'include', Accept/Content-Type/Range headers, optional body/signal,
 *      binary 206 Content-Range extraction, JSON return value, and structured ApiError on non-OK.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { createRatataApiClient } from '../src/api/client.js'
import type { RatataApiClient } from '../src/api/client.js'
import {
  ApiError,
  buildByteRangeHeader,
  buildQueryString,
  encodePathSegment,
  joinApiUrl,
  parseApiErrorResponse,
  parseContentRangeHeader,
  parseRetryAfterDateMs,
  parseRetryAfterHeader,
} from '../src/api/query.js'
import type { ByteRangeSpec } from '../src/api/types.js'

const SPEC_MAX_ERROR_BODY_CHARS = 512

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function captureCall<T>(
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) }
  }
}

// ---------------------------------------------------------------------------
// Property 1: src/api/query.ts
// ---------------------------------------------------------------------------

interface QueryHelperHistory {
  readonly baseUrl: string
  readonly path: string
  readonly segment: string | number
  readonly hasParams: boolean
  readonly paramA: number | undefined
  readonly paramB: string | undefined
  readonly paramFlag: boolean | undefined
  readonly rangeKind: 'open' | 'closed' | 'suffix'
  readonly rangeStart: number
  readonly rangeEnd: number
  readonly rangeSuffix: number
  readonly contentRangeHeader: string | null
  readonly retryAfterHeader: string | null
  readonly nowMs: number | undefined
  readonly errorStatus: number
  readonly errorStatusText: string
  readonly errorBody: string
}

interface QueryHelperCase {
  readonly baseUrl: string
  readonly path: string
  readonly segment: string | number
  readonly params: Readonly<Record<string, string | number | boolean | undefined>> | undefined
  readonly rangeSpec: ByteRangeSpec
  readonly contentRangeHeader: string | null
  readonly retryAfterHeader: string | null
  readonly nowMs: number | undefined
  readonly errorStatus: number
  readonly errorStatusText: string
  readonly errorBody: string
}

const HTTP_DATE_2026 = 'Wed, 21 Oct 2026 07:28:00 GMT'
const HTTP_DATE_2026_MS = Date.parse(HTTP_DATE_2026)

const queryHelperHistoryArb: fc.Arbitrary<QueryHelperHistory> = fc.record({
  baseUrl: fc.constantFrom('', 'http://127.0.0.1:8080/', 'http://host', 'https://ratata.fly.dev///'),
  path: fc.constantFrom('/api/admin/projects', 'api/admin/projects', '/api/admin/health', '/healthz', '/x'),
  segment: fc.oneof(
    fc.integer({ min: 0, max: 9999 }),
    fc.constantFrom('', '.', '..', 'a..b', '.hidden', 'ok', 'flag_1', 'flag/a b', 'flag/with spaces?x=1', 'a+b%20c'),
  ),
  hasParams: fc.boolean(),
  paramA: fc.oneof(fc.constant(undefined), fc.integer({ min: 0, max: 100 })),
  paramB: fc.oneof(fc.constant(undefined), fc.string({ maxLength: 8 }), fc.constant('two')),
  paramFlag: fc.constantFrom(undefined, true, false),
  rangeKind: fc.constantFrom('open', 'closed', 'suffix'),
  rangeStart: fc.constantFrom(-1, 0, 5, 10, 1.5),
  rangeEnd: fc.constantFrom(5, 20, 99, 1.5),
  rangeSuffix: fc.constantFrom(-5, 0, 1, 64, 2.5),
  contentRangeHeader: fc.constantFrom(
    null,
    '',
    'bytes 0-9/100',
    'bytes 5-5/10',
    'bytes 0-99/100',
    'bytes 0-5/*',
    'BYTES 10-19/*',
    'bytes */100',
    'bytes */500',
    'bytes 20-10/100',
    'bytes 0-100/100',
    'bytes 99999999999999999999-5/10',
    'bytes 0-99999999999999999999/10',
    'bytes 0-99999999999999999999/999999999999999999999',
    'bytes */999999999999999999999',
    'items 0-5/10',
  ),
  retryAfterHeader: fc.constantFrom(
    null,
    '',
    '0',
    '15',
    '30',
    '  42  ',
    '-5',
    'bad',
    'abc',
    'foo 1',
    'retry 5',
    'error 429',
    'abc 2027',
    'retry 2099',
    '2026-10-21T07:28:00Z',
    'Wed, 99 Oct 2026 99:99:99 GMT',
    'Wed, 30 Feb 2026 07:28:00 GMT',
    '99999999999999999999',
    HTTP_DATE_2026,
    `  ${HTTP_DATE_2026}  `,
    'Sun, 06 Nov 1994 08:49:37 GMT',
    'Sunday, 06-Nov-94 08:49:37 GMT',
    'Wednesday, 21-Oct-26 07:28:00 GMT',
    'Sun Nov  6 08:49:37 1994',
    'Wed Oct 21 07:28:00 2026',
  ),
  nowMs: fc.constantFrom(
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -1e308,
    HTTP_DATE_2026_MS - 30_000,
    HTTP_DATE_2026_MS - 500,
    HTTP_DATE_2026_MS,
    HTTP_DATE_2026_MS + 10_000,
  ),
  errorStatus: fc.constantFrom(400, 401, 403, 404, 408, 409, 413, 415, 416, 429, 500, 502, 504),
  errorStatusText: fc.constantFrom(
    '',
    '  ',
    'Not Found',
    'Timeout',
    'Too Many Requests',
    'Bad Gateway',
    'Internal Server Error',
  ),
  errorBody: fc.constantFrom(
    '',
    '   ',
    '{"error":"slow down","code":"rate_limited"}',
    '{"error":"custom msg","code":"custom_code"}',
    '{"error":"  ","code":"  "}',
    '{"other":123}',
    '"upstream boom"',
    '"   "',
    '["err1", "err2"]',
    '["  ", 123, "err1", "err2"]',
    '["  ", 123, "only_msg"]',
    '[123, "  "]',
    '42',
    'null',
    'gateway timed out',
    'plain text failure',
    'x'.repeat(SPEC_MAX_ERROR_BODY_CHARS),
    `<html>${'e'.repeat(SPEC_MAX_ERROR_BODY_CHARS + 20)}</html>`,
  ),
})

function resolveQueryCase(h: QueryHelperHistory): QueryHelperCase {
  const params = h.hasParams
    ? { b: h.paramB, a: h.paramA, flag: h.paramFlag, skip: undefined }
    : undefined
  const rangeSpec: ByteRangeSpec =
    h.rangeKind === 'suffix'
      ? { suffix: h.rangeSuffix }
      : h.rangeKind === 'closed'
        ? { start: h.rangeStart, end: h.rangeEnd }
        : { start: h.rangeStart }
  return {
    baseUrl: h.baseUrl,
    path: h.path,
    segment: h.segment,
    params,
    rangeSpec,
    contentRangeHeader: h.contentRangeHeader,
    retryAfterHeader: h.retryAfterHeader,
    nowMs: h.nowMs,
    errorStatus: h.errorStatus,
    errorStatusText: h.errorStatusText,
    errorBody: h.errorBody,
  }
}

const REF_STATUS_CODES: Readonly<Record<number, string>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  408: 'request_timeout',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  416: 'range_not_satisfiable',
  429: 'rate_limited',
  504: 'gateway_timeout',
}

function refQueryModel(c: QueryHelperCase) {
  const rawSeg = String(c.segment)
  const encodedSeg: { ok: true; value: string } | { ok: false; isRangeError: boolean } =
    rawSeg.length === 0 || rawSeg === '.' || rawSeg === '..'
      ? { ok: false, isRangeError: true }
      : { ok: true, value: encodeURIComponent(rawSeg) }

  let qs = ''
  if (c.params !== undefined) {
    const entries = Object.keys(c.params)
      .sort()
      .filter((k) => c.params![k] !== undefined)
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(c.params![k]))}`)
    qs = entries.length > 0 ? `?${entries.join('&')}` : ''
  }
  const baseTrim = c.baseUrl.replace(/\/+$/, '')
  const pathNorm = c.path.startsWith('/') ? c.path : `/${c.path}`
  const url = `${baseTrim}${pathNorm}${qs}`

  let rangeHeader: { ok: true; value: string } | { ok: false }
  if (c.rangeSpec.suffix !== undefined) {
    if (Number.isSafeInteger(c.rangeSpec.suffix) && c.rangeSpec.suffix > 0) {
      rangeHeader = { ok: true, value: `bytes=-${c.rangeSpec.suffix}` }
    } else {
      rangeHeader = { ok: false }
    }
  } else if (
    Number.isSafeInteger(c.rangeSpec.start) &&
    c.rangeSpec.start >= 0 &&
    (c.rangeSpec.end === undefined ||
      (Number.isSafeInteger(c.rangeSpec.end) && c.rangeSpec.end >= c.rangeSpec.start))
  ) {
    rangeHeader = {
      ok: true,
      value:
        c.rangeSpec.end !== undefined
          ? `bytes=${c.rangeSpec.start}-${c.rangeSpec.end}`
          : `bytes=${c.rangeSpec.start}-`,
    }
  } else {
    rangeHeader = { ok: false }
  }

  let parsedCr: unknown = null
  if (c.contentRangeHeader !== null) {
    const m = /^bytes\s+(?:(\d+)-(\d+)\/(\d+|\*)|\*\/(\d+))$/i.exec(c.contentRangeHeader.trim())
    if (m !== null) {
      if (m[4] !== undefined) {
        const tot = Number(m[4])
        if (Number.isSafeInteger(tot)) parsedCr = { kind: 'unsatisfied', total: tot }
      } else {
        const st = Number(m[1])
        const en = Number(m[2])
        if (Number.isSafeInteger(st) && Number.isSafeInteger(en) && en >= st) {
          if (m[3] === '*') {
            parsedCr = { kind: 'range', start: st, end: en, total: null }
          } else {
            const tot = Number(m[3])
            if (Number.isSafeInteger(tot) && en < tot) {
              parsedCr = { kind: 'range', start: st, end: en, total: tot }
            }
          }
        }
      }
    }
  }

  const refMonthMap: Record<string, number> = {
    Jan: 0,
    Feb: 1,
    Mar: 2,
    Apr: 3,
    May: 4,
    Jun: 5,
    Jul: 6,
    Aug: 7,
    Sep: 8,
    Oct: 9,
    Nov: 10,
    Dec: 11,
  }
  const refParseRfc9110Date = (raw: string | null): number | undefined => {
    if (raw === null) return undefined
    const s = raw.trim()
    let year: number
    let monthName: string
    let day: number
    let hour: number
    let minute: number
    let second: number
    const imf =
      /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
        s,
      )
    const rfc850 =
      imf === null
        ? /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
            s,
          )
        : null
    const asctime =
      imf === null && rfc850 === null
        ? /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: (\d)|(\d{2})) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(
            s,
          )
        : null
    if (imf !== null) {
      day = Number(imf[1])
      monthName = imf[2]!
      year = Number(imf[3])
      hour = Number(imf[4])
      minute = Number(imf[5])
      second = Number(imf[6])
    } else if (rfc850 !== null) {
      day = Number(rfc850[1])
      monthName = rfc850[2]!
      const y2 = Number(rfc850[3])
      year = y2 >= 70 ? 1900 + y2 : 2000 + y2
      hour = Number(rfc850[4])
      minute = Number(rfc850[5])
      second = Number(rfc850[6])
    } else if (asctime !== null) {
      monthName = asctime[1]!
      day = Number(asctime[2] ?? asctime[3])
      hour = Number(asctime[4])
      minute = Number(asctime[5])
      second = Number(asctime[6])
      year = Number(asctime[7])
    } else {
      return undefined
    }
    const mIdx = refMonthMap[monthName]!
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    const dim = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mIdx]!
    if (day < 1 || day > dim || hour > 23 || minute > 59 || second > 59) return undefined
    return Date.UTC(year, mIdx, day, hour, minute, second)
  }

  const retryAfterDateMs = refParseRfc9110Date(c.retryAfterHeader)

  let retryAfter: number | undefined
  if (c.retryAfterHeader !== null) {
    const t = c.retryAfterHeader.trim()
    if (/^\d+$/.test(t)) {
      const n = Number(t)
      if (Number.isSafeInteger(n)) retryAfter = n
    } else if (
      c.nowMs !== undefined &&
      Number.isFinite(c.nowMs) &&
      retryAfterDateMs !== undefined
    ) {
      const delta = Math.max(0, Math.ceil((retryAfterDateMs - c.nowMs) / 1000))
      if (Number.isSafeInteger(delta)) retryAfter = delta
    }
  }

  let errCode = REF_STATUS_CODES[c.errorStatus] ?? 'http_error'
  let errMsg =
    c.errorStatusText.trim().length > 0 ? c.errorStatusText.trim() : `HTTP ${c.errorStatus}`
  let bodyMsg: string | undefined
  const bodyTrim = c.errorBody.trim()
  if (bodyTrim.length > 0) {
    try {
      const p: unknown = JSON.parse(bodyTrim)
      if (typeof p === 'string') {
        const s = p.trim()
        if (s.length > 0) bodyMsg = s
      } else if (Array.isArray(p)) {
        const parts = p
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
        if (parts.length > 0) bodyMsg = parts.join('; ')
      } else if (p !== null && typeof p === 'object') {
        const obj = p as Record<string, unknown>
        if (typeof obj['code'] === 'string' && obj['code'].trim().length > 0) {
          errCode = obj['code'].trim()
        }
        if (typeof obj['error'] === 'string' && obj['error'].trim().length > 0) {
          bodyMsg = obj['error'].trim()
        }
      }
    } catch {
      bodyMsg = bodyTrim
    }
  }
  if (bodyMsg !== undefined) {
    errMsg =
      bodyMsg.length > SPEC_MAX_ERROR_BODY_CHARS
        ? `${bodyMsg.slice(0, SPEC_MAX_ERROR_BODY_CHARS)}...`
        : bodyMsg
  }
  const errContentRange =
    c.contentRangeHeader !== null && c.contentRangeHeader.trim().length > 0
      ? c.contentRangeHeader.trim()
      : undefined

  return {
    ok: true as const,
    value: {
      encodedSeg,
      qs,
      url,
      rangeHeader,
      parsedCr,
      retryAfterDateMs,
      retryAfter,
      rfc9110DateGrammarStrict: true,
      err: {
        name: 'ApiError',
        status: c.errorStatus,
        code: errCode,
        message: errMsg,
        retryAfterSecs: retryAfter,
        retryAfterDateMs,
        contentRange: errContentRange,
      },
    },
  }
}

const CONSTRUCTED_QUERY_HISTORIES: readonly {
  readonly name: string
  readonly value: QueryHelperHistory
}[] = [
  {
    name: 'full-range-and-rate-limit',
    value: {
      baseUrl: 'http://127.0.0.1:8080/',
      path: 'api/admin/projects',
      segment: 'flag/a b',
      hasParams: true,
      paramA: 1,
      paramB: 'two',
      paramFlag: undefined,
      rangeKind: 'closed',
      rangeStart: 5,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: 'bytes 5-5/10',
      retryAfterHeader: '30',
      nowMs: undefined,
      errorStatus: 429,
      errorStatusText: 'Too Many Requests',
      errorBody: '{"error":"slow down","code":"rate_limited"}',
    },
  },
  {
    name: 'suffix-range-and-416',
    value: {
      baseUrl: '',
      path: '/api/admin/health',
      segment: 42,
      hasParams: false,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'suffix',
      rangeStart: 0,
      rangeEnd: 5,
      rangeSuffix: 64,
      contentRangeHeader: 'bytes */500',
      retryAfterHeader: null,
      nowMs: undefined,
      errorStatus: 416,
      errorStatusText: '',
      errorBody: '',
    },
  },
  {
    name: 'invalid-range-and-plain-body',
    value: {
      baseUrl: 'http://host',
      path: '/x',
      segment: '..',
      hasParams: true,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'closed',
      rangeStart: 10,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: 'bytes 99999999999999999999-5/10',
      retryAfterHeader: 'bad',
      nowMs: HTTP_DATE_2026_MS,
      errorStatus: 408,
      errorStatusText: 'Timeout',
      errorBody: 'gateway timed out',
    },
  },
  {
    name: 'end-overflow-content-range',
    value: {
      baseUrl: '',
      path: '/healthz',
      segment: '.',
      hasParams: false,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'open',
      rangeStart: 0,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: 'bytes 0-99999999999999999999/10',
      retryAfterHeader: '0',
      nowMs: undefined,
      errorStatus: 404,
      errorStatusText: '',
      errorBody: '',
    },
  },
  {
    name: 'http-date-retry-after-and-json-string-body',
    value: {
      baseUrl: '',
      path: '/healthz',
      segment: '',
      hasParams: false,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'open',
      rangeStart: 0,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: null,
      retryAfterHeader: HTTP_DATE_2026,
      nowMs: HTTP_DATE_2026_MS - 30_000,
      errorStatus: 429,
      errorStatusText: 'Too Many Requests',
      errorBody: '"upstream boom"',
    },
  },
  {
    name: 'http-date-past-and-json-array-body',
    value: {
      baseUrl: '',
      path: '/healthz',
      segment: 'a..b',
      hasParams: false,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'open',
      rangeStart: 0,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: null,
      retryAfterHeader: HTTP_DATE_2026,
      nowMs: HTTP_DATE_2026_MS + 10_000,
      errorStatus: 502,
      errorStatusText: 'Bad Gateway',
      errorBody: '["  ", 123, "err1", "err2"]',
    },
  },
  {
    name: 'long-html-error-capped-at-512',
    value: {
      baseUrl: '',
      path: '/healthz',
      segment: 'ok',
      hasParams: false,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'open',
      rangeStart: 0,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: null,
      retryAfterHeader: HTTP_DATE_2026,
      nowMs: undefined,
      errorStatus: 502,
      errorStatusText: 'Bad Gateway',
      errorBody: `<html>${'e'.repeat(SPEC_MAX_ERROR_BODY_CHARS + 20)}</html>`,
    },
  },
  {
    name: 'exact-512-char-error-not-truncated',
    value: {
      baseUrl: '',
      path: '/healthz',
      segment: 'ok',
      hasParams: false,
      paramA: undefined,
      paramB: undefined,
      paramFlag: undefined,
      rangeKind: 'open',
      rangeStart: 0,
      rangeEnd: 5,
      rangeSuffix: 1,
      contentRangeHeader: null,
      retryAfterHeader: HTTP_DATE_2026,
      nowMs: HTTP_DATE_2026_MS - 500,
      errorStatus: 500,
      errorStatusText: 'Internal Server Error',
      errorBody: 'x'.repeat(SPEC_MAX_ERROR_BODY_CHARS),
    },
  },
]

oracleProperty({
  id: 'api-query-and-error-parsing',
  owns: ['src/api/query.ts'],
  law: {
    statement:
      'URL/query building, dot-segment path rejection, RFC 9110 Range/Content-Range handling, delta-seconds & HTTP-date Retry-After parsing, and Ratata ApiError envelope/body parsing match an independent specification across all status codes and malformed inputs.',
    authority: 'crates/ratata-server/src/error.rs & routes/replays.rs + RFC 9110',
    limits: 'Single byte ranges per RFC 9110; pure injected nowMs for HTTP-date Retry-After delta calculation.',
  },
  histories: {
    arbitrary: queryHelperHistoryArb,
    runs: 120,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: CONSTRUCTED_QUERY_HISTORIES.map((entry) => {
      const c = resolveQueryCase(entry.value)
      const m = refQueryModel(c)
      return {
        name: entry.name,
        enters: [
          m.value.rangeHeader.ok ? 'valid-range' : 'invalid-range',
          c.errorBody.trim().length === 0
            ? 'empty-error'
            : c.errorBody.trim().startsWith('{')
              ? 'json-error'
              : 'plain-error',
        ],
        build: () => entry.value,
      }
    }),
    states: ['valid-range', 'invalid-range', 'json-error', 'plain-error', 'empty-error'],
  },
  resolve: resolveQueryCase,
  label: (h) => `${h.errorStatus}:${h.path}`,
  reached: (c) => {
    const m = refQueryModel(c)
    const out: string[] = [m.value.rangeHeader.ok ? 'valid-range' : 'invalid-range']
    if (c.errorBody.trim().length === 0) out.push('empty-error')
    else if (c.errorBody.trim().startsWith('{')) out.push('json-error')
    else out.push('plain-error')
    return out
  },
  model: (c) => refQueryModel(c),
  driver: (c, observe) => {
    const res = captureCall(() => {
      let encodedSeg: { ok: true; value: string } | { ok: false; isRangeError: boolean }
      try {
        encodedSeg = { ok: true, value: encodePathSegment(c.segment) }
      } catch (e) {
        encodedSeg = { ok: false, isRangeError: e instanceof RangeError }
      }
      let rangeHeader: { ok: true; value: string } | { ok: false }
      try {
        rangeHeader = { ok: true, value: buildByteRangeHeader(c.rangeSpec) }
      } catch {
        rangeHeader = { ok: false }
      }
      const headers = {
        get(name: string): string | null {
          const lower = name.toLowerCase()
          if (lower === 'retry-after') return c.retryAfterHeader
          if (lower === 'content-range') return c.contentRangeHeader
          return null
        },
      }
      const err = parseApiErrorResponse(
        c.errorStatus,
        c.errorStatusText,
        c.errorBody,
        headers,
        c.nowMs,
      )
      const rfc9110DateChecks: readonly [string, number | undefined][] = [
        ['Thu, 01 Jan 2026 00:00:00 GMT', Date.UTC(2026, 0, 1, 0, 0, 0)],
        ['Sat, 31 Jan 2026 23:59:59 GMT', Date.UTC(2026, 0, 31, 23, 59, 59)],
        ['Thu, 29 Feb 2024 12:30:45 GMT', Date.UTC(2024, 1, 29, 12, 30, 45)],
        ['Tue, 29 Feb 2000 00:00:00 GMT', Date.UTC(2000, 1, 29, 0, 0, 0)],
        ['Sat, 28 Feb 2026 00:00:00 GMT', Date.UTC(2026, 1, 28, 0, 0, 0)],
        ['Fri, 29 Feb 2025 00:00:00 GMT', undefined],
        ['Mon, 29 Feb 1900 00:00:00 GMT', undefined],
        ['Fri, 30 Feb 2024 00:00:00 GMT', undefined],
        ['Tue, 31 Mar 2026 00:00:00 GMT', Date.UTC(2026, 2, 31, 0, 0, 0)],
        ['Thu, 30 Apr 2026 00:00:00 GMT', Date.UTC(2026, 3, 30, 0, 0, 0)],
        ['Fri, 31 Apr 2026 00:00:00 GMT', undefined],
        ['Sun, 31 May 2026 00:00:00 GMT', Date.UTC(2026, 4, 31, 0, 0, 0)],
        ['Tue, 30 Jun 2026 00:00:00 GMT', Date.UTC(2026, 5, 30, 0, 0, 0)],
        ['Wed, 31 Jun 2026 00:00:00 GMT', undefined],
        ['Fri, 31 Jul 2026 00:00:00 GMT', Date.UTC(2026, 6, 31, 0, 0, 0)],
        ['Mon, 31 Aug 2026 00:00:00 GMT', Date.UTC(2026, 7, 31, 0, 0, 0)],
        ['Wed, 30 Sep 2026 00:00:00 GMT', Date.UTC(2026, 8, 30, 0, 0, 0)],
        ['Thu, 31 Sep 2026 00:00:00 GMT', undefined],
        ['Sat, 31 Oct 2026 00:00:00 GMT', Date.UTC(2026, 9, 31, 0, 0, 0)],
        ['Mon, 30 Nov 2026 00:00:00 GMT', Date.UTC(2026, 10, 30, 0, 0, 0)],
        ['Tue, 31 Nov 2026 00:00:00 GMT', undefined],
        ['Thu, 31 Dec 2026 23:59:59 GMT', Date.UTC(2026, 11, 31, 23, 59, 59)],
        ['Wed, 00 Oct 2026 07:28:00 GMT', undefined],
        ['Wed, 32 Oct 2026 07:28:00 GMT', undefined],
        ['Wed, 21 Oct 2026 24:00:00 GMT', undefined],
        ['Wed, 21 Oct 2026 07:60:00 GMT', undefined],
        ['Wed, 21 Oct 2026 07:28:60 GMT', undefined],
        ['Thursday, 01-Jan-70 00:00:00 GMT', Date.UTC(1970, 0, 1, 0, 0, 0)],
        ['Tuesday, 31-Dec-69 23:59:59 GMT', Date.UTC(2069, 11, 31, 23, 59, 59)],
        ['Sunday, 06-Nov-94 08:49:37 GMT', Date.UTC(1994, 10, 6, 8, 49, 37)],
        ['Sun Nov  6 08:49:37 1994', Date.UTC(1994, 10, 6, 8, 49, 37)],
        ['Wed Oct 21 07:28:00 2026', Date.UTC(2026, 9, 21, 7, 28, 0)],
        ['foo 1', undefined],
        ['retry 5', undefined],
        ['error 429', undefined],
        ['not a date 123', undefined],
        ['a-1', undefined],
        ['x 0', undefined],
        ['May 0', undefined],
        ['abc 2027', undefined],
        ['retry 2099', undefined],
        ['2026-10-21T07:28:00Z', undefined],
      ]
      const rfc9110DateGrammarStrict =
        rfc9110DateChecks.every(([raw, exp]) => parseRetryAfterDateMs(raw) === exp) &&
        parseRetryAfterHeader(HTTP_DATE_2026, -1e308) === undefined &&
        parseRetryAfterHeader(HTTP_DATE_2026, Number.POSITIVE_INFINITY) === undefined &&
        parseRetryAfterHeader('bad', 0) === undefined &&
        Object.is(parseRetryAfterHeader(HTTP_DATE_2026, HTTP_DATE_2026_MS + 500), 0)

      return {
        encodedSeg,
        qs: buildQueryString(c.params),
        url: joinApiUrl(c.baseUrl, c.path, c.params),
        rangeHeader,
        parsedCr: parseContentRangeHeader(c.contentRangeHeader),
        retryAfterDateMs: parseRetryAfterDateMs(c.retryAfterHeader),
        retryAfter: parseRetryAfterHeader(c.retryAfterHeader, c.nowMs),
        rfc9110DateGrammarStrict,
        err: {
          name: err.name,
          status: err.status,
          code: err.code,
          message: err.message,
          retryAfterSecs: err.retryAfterSecs,
          retryAfterDateMs: err.retryAfterDateMs,
          contentRange: err.contentRange,
        },
      }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'api-query-and-error-parsing', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'wrong-retry-after-parse',
      law: 'api-query-and-error-parsing',
      history: { constructed: 'full-range-and-rate-limit' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    retryAfter: undefined,
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: src/api/client.ts — All live ratata-server endpoints
// ---------------------------------------------------------------------------

interface ClientRouteCase {
  readonly id: string
  readonly expectedMethod: string
  readonly expectedUrl: string
  readonly expectedBody: string | null
  readonly expectBinary: boolean
  readonly expectRange?: string
  readonly expectSignal?: boolean
  readonly useDefaultClient?: boolean
  readonly clientNowMs?: number
  readonly simulateStatus?: number
  readonly simulateContentRange?: string
  readonly simulateRetryAfter?: string
  readonly simulateMalformedJson?: boolean
}

const ROUTE_INVOKERS: Readonly<
  Record<string, (client: RatataApiClient, signal: AbortSignal) => Promise<unknown>>
> = {
  'default-client-no-opts': (c) => c.getHealthz(),
  getHealthz: (c, signal) => c.getHealthz({ signal }),
  getAdminHealth: (c, signal) => c.getAdminHealth({ signal }),
  getAuthStatus: (c, signal) => c.getAuthStatus({ signal }),
  setupAdmin: (c, signal) => c.setupAdmin({ email: 'a@b.co', password: 'password123' }, { signal }),
  login: (c, signal) => c.login({ email: 'a@b.co', password: 'password123' }, { signal }),
  logout: (c, signal) => c.logout({ signal }),
  getMe: (c, signal) => c.getMe({ signal }),
  listProjects: (c, signal) => c.listProjects({ signal }),
  createProject: (c, signal) => c.createProject({ name: 'App' }, { signal }),
  listApiKeys: (c, signal) => c.listApiKeys(7, { include_revoked: true }, { signal }),
  createApiKey: (c, signal) =>
    c.createApiKey(7, { name: 'Ingest', key_type: 'public' }, { signal }),
  revokeApiKey: (c, signal) => c.revokeApiKey(7, 99, { signal }),
  getReportLibrary: (c, signal) => c.getReportLibrary(7, { signal }),
  changeReportLibrary: (c, signal) =>
    c.changeReportLibrary(7, { action: 'delete_report', id: 'r-1' }, { signal }),
  getOverview: (c, signal) => c.getOverview(7, { from: '-7d', top_events_limit: 5 }, { signal }),
  getTrends: (c, signal) => c.getTrends(7, { event: 'click', interval: 'day' }, { signal }),
  postTrends: (c, signal) => c.postTrends(7, { event: 'click', math: 'unique_users' }, { signal }),
  getAcquisition: (c, signal) =>
    c.getAcquisition(7, { dimension: 'utm_source', limit: 10 }, { signal }),
  queryFunnel: (c, signal) => c.queryFunnel(7, { steps: [{ event: 'a' }, { event: 'b' }] }, { signal }),
  queryRetention: (c, signal) => c.queryRetention(7, { target_event: 'signup' }, { signal }),
  listCohorts: (c, signal) => c.listCohorts(7, { signal }),
  createCohort: (c, signal) => c.createCohort(7, { name: 'Power Users' }, { signal }),
  deleteCohort: (c, signal) => c.deleteCohort(7, 12, { signal }),
  recomputeCohort: (c, signal) => c.recomputeCohort(7, 12, { signal }),
  listExperiments: (c, signal) => c.listExperiments(7, { signal }),
  createExperiment: (c, signal) =>
    c.createExperiment(7, { name: 'AB', feature_flag_key: 'ab', goal_event: 'buy' }, { signal }),
  getExperiment: (c, signal) => c.getExperiment(7, 5, { signal }),
  patchExperiment: (c, signal) =>
    c.patchExperiment(7, 5, { description: null, status: 'running' }, { signal }),
  deleteExperiment: (c, signal) => c.deleteExperiment(7, 5, { signal }),
  getExperimentResults: (c, signal) =>
    c.getExperimentResults(7, 5, { aggregation: 'avg_per_user' }, { signal }),
  listFlags: (c, signal) => c.listFlags(7, { include_deleted: true }, { signal }),
  createFlag: (c, signal) => c.createFlag(7, { key: 'dark_mode' }, { signal }),
  getFlag: (c, signal) => c.getFlag(7, 'dark/mode', { signal }),
  patchFlag: (c, signal) => c.patchFlag(7, 'dark_mode', { active: false, name: null }, { signal }),
  deleteFlag: (c, signal) => c.deleteFlag(7, 'dark_mode', { signal }),
  listEvents: (c, signal) => c.listEvents(7, { event: 'purchase', limit: 25 }, { signal }),
  listPersons: (c, signal) => c.listPersons(7, { search: 'ada', is_identified: true }, { signal }),
  getPersonDetail: (c, signal) => c.getPersonDetail(7, 42, { recent_events_limit: 20 }, { signal }),
  listGroups: (c, signal) => c.listGroups(7, { group_type: 'company', limit: 10 }, { signal }),
  listReplays: (c, signal) => c.listReplays(7, { platform: 'android', limit: 20 }, { signal }),
  getReplayMeta: (c, signal) => c.getReplayMeta(7, 'sid-1', { signal }),
  getReplayStream: (c) => c.getReplayStream(7, 'sid-1'),
  'getReplayStreamDetailed-range': (c, signal) =>
    c.getReplayStreamDetailed(7, 'sid-1', {
      window_id: 'win-2',
      range: { start: 0, end: 3 },
      signal,
    }),
  'getReplayStreamDetailed-blank-cr': (c) => c.getReplayStreamDetailed(7, 'sid-1'),
  'getReplayStreamDetailed-error': (c) => c.getReplayStreamDetailed(7, 'sid-1'),
  'binary-error-retry-after-http-date': (c) => c.getReplayStreamDetailed(7, 'sid-1'),
  getReplayEvents: (c, signal) => c.getReplayEvents(7, 'sid-1', { limit: 100 }, { signal }),
  runSqlQuery: (c, signal) => c.runSqlQuery(7, { sql: 'SELECT 1', limit: 10 }, { signal }),
  getSqlSchema: (c, signal) => c.getSqlSchema(7, { signal }),
  listWarehouseSources: (c, signal) => c.listWarehouseSources(7, { signal }),
  createWarehouseSource: (c, signal) =>
    c.createWarehouseSource(7, { name: 'pg', dsn: 'postgres://h/d' }, { signal }),
  getWarehouseSource: (c, signal) => c.getWarehouseSource(7, 3, { signal }),
  patchWarehouseSource: (c, signal) => c.patchWarehouseSource(7, 3, { enabled: false }, { signal }),
  'deleteWarehouseSource-keep': (c, signal) =>
    c.deleteWarehouseSource(7, 3, { drop_tables: false, signal }),
  'deleteWarehouseSource-default': (c) => c.deleteWarehouseSource(7, 3),
  triggerWarehouseSync: (c, signal) => c.triggerWarehouseSync(7, 3, { signal }),
  listWarehouseSyncRuns: (c, signal) => c.listWarehouseSyncRuns(7, 3, { limit: 5 }, { signal }),
  listWarehouseTables: (c, signal) => c.listWarehouseTables(7, { signal }),
  listBackups: (c, signal) => c.listBackups({ backup_type: 'core', limit: 10 }, { signal }),
  'runBackup-empty': (c) => c.runBackup(),
  'runBackup-with-body': (c, signal) => c.runBackup({ scope: 'core', force: true }, { signal }),
  'json-error-propagation': (c, signal) => c.listProjects({ signal }),
  'json-error-retry-after-http-date': (c, signal) => c.listProjects({ signal }),
  'malformed-200-json': (c, signal) => c.listProjects({ signal }),
}

const CLIENT_ROUTE_CASES: readonly ClientRouteCase[] = [
  { id: 'default-client-no-opts', expectedMethod: 'GET', expectedUrl: '/healthz', expectedBody: null, expectBinary: false, expectSignal: false, useDefaultClient: true },
  { id: 'getHealthz', expectedMethod: 'GET', expectedUrl: 'http://srv/healthz', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getAdminHealth', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/health', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getAuthStatus', expectedMethod: 'GET', expectedUrl: 'http://srv/api/auth/status', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'setupAdmin', expectedMethod: 'POST', expectedUrl: 'http://srv/api/auth/setup', expectedBody: '{"email":"a@b.co","password":"password123"}', expectBinary: false, expectSignal: true },
  { id: 'login', expectedMethod: 'POST', expectedUrl: 'http://srv/api/auth/login', expectedBody: '{"email":"a@b.co","password":"password123"}', expectBinary: false, expectSignal: true },
  { id: 'logout', expectedMethod: 'POST', expectedUrl: 'http://srv/api/auth/logout', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getMe', expectedMethod: 'GET', expectedUrl: 'http://srv/api/auth/me', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listProjects', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'createProject', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects', expectedBody: '{"name":"App"}', expectBinary: false, expectSignal: true },
  { id: 'listApiKeys', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/keys?include_revoked=true', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'createApiKey', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/keys', expectedBody: '{"name":"Ingest","key_type":"public"}', expectBinary: false, expectSignal: true },
  { id: 'revokeApiKey', expectedMethod: 'DELETE', expectedUrl: 'http://srv/api/admin/projects/7/keys/99', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getReportLibrary', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/report-library', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'changeReportLibrary', expectedMethod: 'PATCH', expectedUrl: 'http://srv/api/admin/projects/7/report-library', expectedBody: '{"action":"delete_report","id":"r-1"}', expectBinary: false, expectSignal: true },
  { id: 'getOverview', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/analytics/overview?from=-7d&top_events_limit=5', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getTrends', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/analytics/trends?event=click&interval=day', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'postTrends', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/analytics/trends', expectedBody: '{"event":"click","math":"unique_users"}', expectBinary: false, expectSignal: true },
  { id: 'getAcquisition', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/analytics/acquisition?dimension=utm_source&limit=10', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'queryFunnel', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/analytics/funnels', expectedBody: '{"steps":[{"event":"a"},{"event":"b"}]}', expectBinary: false, expectSignal: true },
  { id: 'queryRetention', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/analytics/retention', expectedBody: '{"target_event":"signup"}', expectBinary: false, expectSignal: true },
  { id: 'listCohorts', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/cohorts', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'createCohort', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/cohorts', expectedBody: '{"name":"Power Users"}', expectBinary: false, expectSignal: true },
  { id: 'deleteCohort', expectedMethod: 'DELETE', expectedUrl: 'http://srv/api/admin/projects/7/cohorts/12', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'recomputeCohort', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/cohorts/12/recompute', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listExperiments', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/experiments', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'createExperiment', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/experiments', expectedBody: '{"name":"AB","feature_flag_key":"ab","goal_event":"buy"}', expectBinary: false, expectSignal: true },
  { id: 'getExperiment', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/experiments/5', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'patchExperiment', expectedMethod: 'PATCH', expectedUrl: 'http://srv/api/admin/projects/7/experiments/5', expectedBody: '{"description":null,"status":"running"}', expectBinary: false, expectSignal: true },
  { id: 'deleteExperiment', expectedMethod: 'DELETE', expectedUrl: 'http://srv/api/admin/projects/7/experiments/5', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getExperimentResults', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/experiments/5/results?aggregation=avg_per_user', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listFlags', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/flags?include_deleted=true', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'createFlag', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/flags', expectedBody: '{"key":"dark_mode"}', expectBinary: false, expectSignal: true },
  { id: 'getFlag', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/flags/dark%2Fmode', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'patchFlag', expectedMethod: 'PATCH', expectedUrl: 'http://srv/api/admin/projects/7/flags/dark_mode', expectedBody: '{"active":false,"name":null}', expectBinary: false, expectSignal: true },
  { id: 'deleteFlag', expectedMethod: 'DELETE', expectedUrl: 'http://srv/api/admin/projects/7/flags/dark_mode', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listEvents', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/events?event=purchase&limit=25', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listPersons', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/persons?is_identified=true&search=ada', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getPersonDetail', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/persons/42?recent_events_limit=20', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listGroups', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/groups?group_type=company&limit=10', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listReplays', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays?limit=20&platform=android', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getReplayMeta', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/meta', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'getReplayStream', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/stream', expectedBody: null, expectBinary: true, expectSignal: false },
  { id: 'getReplayStreamDetailed-range', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/stream?window_id=win-2', expectedBody: null, expectBinary: true, expectRange: 'bytes=0-3', expectSignal: true, simulateStatus: 206, simulateContentRange: 'bytes 0-3/12' },
  { id: 'getReplayStreamDetailed-blank-cr', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/stream', expectedBody: null, expectBinary: true, expectSignal: false, simulateStatus: 200, simulateContentRange: '   ' },
  { id: 'getReplayStreamDetailed-error', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/stream', expectedBody: null, expectBinary: true, expectSignal: false, simulateStatus: 416, simulateContentRange: 'bytes */10' },
  { id: 'binary-error-retry-after-http-date', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/stream', expectedBody: null, expectBinary: true, expectSignal: false, simulateStatus: 429, simulateRetryAfter: HTTP_DATE_2026, clientNowMs: HTTP_DATE_2026_MS - 30_000 },
  { id: 'getReplayEvents', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/replays/sid-1/events?limit=100', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'runSqlQuery', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/sql/query', expectedBody: '{"sql":"SELECT 1","limit":10}', expectBinary: false, expectSignal: true },
  { id: 'getSqlSchema', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/sql/schema', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listWarehouseSources', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'createWarehouseSource', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources', expectedBody: '{"name":"pg","dsn":"postgres://h/d"}', expectBinary: false, expectSignal: true },
  { id: 'getWarehouseSource', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources/3', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'patchWarehouseSource', expectedMethod: 'PATCH', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources/3', expectedBody: '{"enabled":false}', expectBinary: false, expectSignal: true },
  { id: 'deleteWarehouseSource-keep', expectedMethod: 'DELETE', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources/3?drop_tables=false', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'deleteWarehouseSource-default', expectedMethod: 'DELETE', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources/3', expectedBody: null, expectBinary: false, expectSignal: false },
  { id: 'triggerWarehouseSync', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources/3/sync', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listWarehouseSyncRuns', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/sources/3/runs?limit=5', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listWarehouseTables', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects/7/warehouse/tables', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'listBackups', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/backups?backup_type=core&limit=10', expectedBody: null, expectBinary: false, expectSignal: true },
  { id: 'runBackup-empty', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/backups/run', expectedBody: null, expectBinary: false, expectSignal: false },
  { id: 'runBackup-with-body', expectedMethod: 'POST', expectedUrl: 'http://srv/api/admin/backups/run', expectedBody: '{"scope":"core","force":true}', expectBinary: false, expectSignal: true },
  { id: 'json-error-propagation', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects', expectedBody: null, expectBinary: false, expectSignal: true, simulateStatus: 401 },
  { id: 'json-error-retry-after-http-date', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects', expectedBody: null, expectBinary: false, expectSignal: true, simulateStatus: 429, simulateRetryAfter: HTTP_DATE_2026, clientNowMs: HTTP_DATE_2026_MS - 30_000 },
  { id: 'malformed-200-json', expectedMethod: 'GET', expectedUrl: 'http://srv/api/admin/projects', expectedBody: null, expectBinary: false, expectSignal: true, simulateStatus: 200, simulateMalformedJson: true },
]

oracleProperty({
  id: 'api-client-wire-contract',
  owns: ['src/api/client.ts'],
  law: {
    statement:
      'Every RatataApiClient method invokes globalThis.fetch with globalThis receiver when default, sends exact HTTP method, URL, credentials: include, Accept/Content-Type/Range headers, exact serialized JSON body (including explicit null clears), optional signal, decodes JSON or binary 200/206 payloads, and throws structured ApiError on non-OK status or malformed 200 JSON.',
    authority: 'crates/ratata-server/src/routes/*.rs',
    limits: 'Mocked fetch verifying wire contract for every live route.',
  },
  histories: {
    enumerated: CLIENT_ROUTE_CASES,
    states: ['json-ok', 'json-error', 'json-malformed', 'binary-200', 'binary-206', 'binary-error'],
  },
  label: (c) => c.id,
  reached: (c) => {
    if (c.simulateMalformedJson === true) return ['json-malformed']
    if (c.expectBinary) {
      if ((c.simulateStatus ?? 200) >= 400) return ['binary-error']
      return [c.simulateStatus === 206 ? 'binary-206' : 'binary-200']
    }
    return [(c.simulateStatus ?? 200) >= 400 ? 'json-error' : 'json-ok']
  },
  model: (c) => {
    const status = c.simulateStatus ?? 200
    const isErr = status >= 400
    const trimmedCr =
      c.simulateContentRange !== undefined && c.simulateContentRange.trim().length > 0
        ? c.simulateContentRange.trim()
        : undefined
    const retrySecs =
      c.simulateRetryAfter === HTTP_DATE_2026 && c.clientNowMs !== undefined ? 30 : undefined
    const retryDateMs =
      c.simulateRetryAfter === HTTP_DATE_2026 ? HTTP_DATE_2026_MS : undefined
    return {
      method: c.expectedMethod,
      url: c.expectedUrl,
      credentials: 'include',
      accept: c.expectBinary ? 'application/vnd.ratata.rtrp+bin' : 'application/json',
      hasContentType: c.expectedBody !== null,
      body: c.expectedBody,
      rangeHeader: c.expectRange ?? null,
      signalKeyPresent: c.expectSignal === true,
      hasSignal: c.expectSignal === true,
      outcome: c.simulateMalformedJson === true
        ? {
            ok: false,
            status: 200,
            code: 'invalid_json',
            message: 'Invalid JSON response (HTTP 200)',
            retryAfterSecs: undefined,
            retryAfterDateMs: undefined,
          }
        : isErr
          ? {
              ok: false,
              status,
              code: 'err_code',
              message: 'failed',
              retryAfterSecs: retrySecs,
              retryAfterDateMs: retryDateMs,
            }
          : c.expectBinary
            ? c.id === 'getReplayStream'
              ? { ok: true, kind: 'bytes', len: 4 }
              : {
                  ok: true,
                  kind: 'detailed',
                  status,
                  len: 4,
                  contentRange: trimmedCr,
                  totalBytes: trimmedCr === 'bytes 0-3/12' ? 12 : undefined,
                }
            : { ok: true, kind: 'json', data: { ok: true } },
    }
  },
  driver: async (c, observe) => {
    const controller = new AbortController()
    let captured: Record<string, unknown> = {}
    const status = c.simulateStatus ?? 200

    const mockFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      captured = {
        method: init?.method,
        url: String(input),
        credentials: init?.credentials ?? '',
        accept: headers['Accept'] ?? '',
        hasContentType: headers['Content-Type'] === 'application/json',
        body: typeof init?.body === 'string' ? init.body : null,
        rangeHeader: headers['Range'] ?? null,
        signalKeyPresent: init !== undefined && Object.prototype.hasOwnProperty.call(init, 'signal'),
        hasSignal: init?.signal === controller.signal,
      }
      const respHeaders = new Headers()
      if (c.simulateContentRange !== undefined) {
        respHeaders.set('content-range', c.simulateContentRange)
      }
      if (c.simulateRetryAfter !== undefined) {
        respHeaders.set('retry-after', c.simulateRetryAfter)
      }
      if (status >= 400) {
        return new Response(JSON.stringify({ error: 'failed', code: 'err_code' }), {
          status,
          headers: respHeaders,
        })
      }
      if (c.simulateMalformedJson === true) {
        return new Response('<html>not json</html>', {
          status,
          headers: respHeaders,
        })
      }
      if (c.expectBinary) {
        return new Response(new Uint8Array([82, 84, 82, 80]), {
          status,
          headers: respHeaders,
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status,
        headers: respHeaders,
      })
    }

    const strictGlobalFetch = function (
      this: unknown,
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ): ReturnType<typeof fetch> {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      return mockFetch(input, init)
    } as typeof fetch

    const prevGlobalFetch = globalThis.fetch
    let outcome: Record<string, unknown>
    try {
      let client: RatataApiClient
      if (c.useDefaultClient === true) {
        globalThis.fetch = strictGlobalFetch
        client = createRatataApiClient()
      } else {
        client = createRatataApiClient({
          baseUrl: 'http://srv',
          fetchImpl: mockFetch,
          ...(c.clientNowMs !== undefined ? { nowMs: () => c.clientNowMs! } : {}),
        })
      }
      const invoker = ROUTE_INVOKERS[c.id]!
      const res = await invoker(client, controller.signal)
      if (c.expectBinary) {
        if (res instanceof Uint8Array) {
          outcome = { ok: true, kind: 'bytes', len: res.byteLength }
        } else {
          const det = res as {
            bytes: Uint8Array
            status: number
            contentRange?: string
            totalBytes?: number
          }
          outcome = {
            ok: true,
            kind: 'detailed',
            status: det.status,
            len: det.bytes.byteLength,
            contentRange: det.contentRange,
            totalBytes: det.totalBytes,
          }
        }
      } else {
        outcome = { ok: true, kind: 'json', data: res }
      }
    } catch (err) {
      outcome =
        err instanceof ApiError
          ? {
              ok: false,
              status: err.status,
              code: err.code,
              message: err.message,
              retryAfterSecs: err.retryAfterSecs,
              retryAfterDateMs: err.retryAfterDateMs,
            }
          : {
              ok: false,
              status: -1,
              code: 'non_api_error',
              message: err instanceof Error ? err.message : String(err),
              retryAfterSecs: undefined,
              retryAfterDateMs: undefined,
            }
    } finally {
      globalThis.fetch = prevGlobalFetch
    }

    observe('wire', { ...captured, outcome })
  },
  check: (_c, trace, expected) =>
    differs('wire', 'api-client-wire-contract', getObs(trace, 'wire'), expected) ?? pass,
  calibrations: [
    {
      name: 'missing-credentials-include',
      law: 'api-client-wire-contract',
      history: { enumerated: 'getHealthz' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'wire'
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), credentials: 'omit' } }
            : obs,
        ),
    },
    {
      name: 'wrong-replay-range-header',
      law: 'api-client-wire-contract',
      history: { enumerated: 'getReplayStreamDetailed-range' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'wire'
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), rangeHeader: null } }
            : obs,
        ),
    },
  ],
})
