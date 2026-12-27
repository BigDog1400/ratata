import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  classifyHttpStatus,
  computeRetryDelayMs,
  DEFAULT_MAX_RETRY_AFTER_MS,
  MAX_TIMER_MS,
  normalizeDelayMs,
  parseRetryAfterMs,
} from '../src/retry.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

interface RetryHistory {
  readonly status: number | null
  readonly batchLength: number
  readonly retryAfterHeader: string | null
  readonly omitRetryAfter: boolean
  readonly nowMs: number
  readonly maxRetryAfterMs: number | null
  readonly attempt: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
  readonly rngFloat: number
  readonly overrideRetryAfterMs: number | null
}

const retryHistoryArb: fc.Arbitrary<RetryHistory> = fc.record({
  status: fc.oneof(
    fc.constant(null),
    fc.constantFrom(199, 200, 202, 299, 300, 400, 401, 408, 413, 429, 499, 500, 502, 503, 599, 600),
  ),
  batchLength: fc.integer({ min: 1, max: 10 }),
  retryAfterHeader: fc.oneof(
    fc.constant(null),
    fc.constantFrom(
      '',
      '   ',
      '0',
      '5',
      ' 45 ',
      '600',
      'Mon, 21 Dec 2026 04:01:00 GMT',
      'Mon, 21 Dec 2026 03:59:00 GMT',
      'Mon, 21 Dec 2026 05:00:00 GMT',
      'Monday, 21-Dec-26 04:01:00 GMT',
      'Mon Dec 21 04:01:00 2026',
      'Mon Dec  6 04:01:00 2026',
      'Mon, 32 Dec 2026 04:01:00 GMT',
      'Sat, 31 Feb 2026 04:00:00 GMT',
      'Saturday, 31-Feb-26 04:00:00 GMT',
      'Sat Feb 31 04:00:00 2026',
      'Sun, 29 Feb 2026 04:00:00 GMT',
      'Thu, 31 Apr 2026 04:00:00 GMT',
      'Fri, 20 Feb 2026 24:00:00 GMT',
      'Fri, 20 Feb 2026 23:59:60 GMT',
      'Wednesday, 21-Dec-50 04:00:00 GMT',
      '-5',
      '+5',
      '5.5',
      'garbage 1',
      'foo 2099',
      '2026-12-21T04:01:00Z',
      'Mon, 21 Dec 2026 04:01:00 UTC',
      'not-a-date',
    ),
  ),
  omitRetryAfter: fc.boolean(),
  nowMs: fc.constant(Date.parse('Mon, 21 Dec 2026 04:00:00 GMT')),
  maxRetryAfterMs: fc.oneof(fc.constant(null), fc.constantFrom(60_000, 300_000)),
  attempt: fc.integer({ min: 0, max: 35 }),
  baseDelayMs: fc.constantFrom(500, 1_000),
  maxDelayMs: fc.constantFrom(10_000, 60_000),
  jitterRatio: fc.constantFrom(-0.5, -0.2, 0, 0.25, 0.5, 1, 1.5),
  rngFloat: fc.constantFrom(0, 0.25, 0.5, 0.999),
  overrideRetryAfterMs: fc.oneof(
    fc.constant(null),
    fc.constantFrom(0, 2_500, -500, 5_000_000_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
})

oracleProperty({
  id: 'http-status-retry-after-and-backoff',
  owns: ['src/retry.ts'],
  law: {
    statement:
      'classifyHttpStatus partitions all HTTP statuses into success (200..299), halve_batch (413 len>1), retryable (network/408/429/500..599 with RFC 9110 Retry-After), and permanent_drop; computeRetryDelayMs honors Retry-After or capped exponential backoff with clamped jitter.',
    authority: 'RFC 9110 §10.2.3 & docs/protocol.md §2.2',
    limits: 'Tests integer delta-seconds, HTTP-date strings, and all HTTP status range boundaries.',
  },
  histories: {
    arbitrary: retryHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'network-err',
      'success-200',
      'success-299',
      'halve-413',
      'drop-413-single',
      'retry-408',
      'retry-429-delta',
      'retry-500-date',
      'retry-599',
      'drop-199',
      'drop-300',
      'drop-400',
      'drop-600',
      'backoff-cap-and-jitter',
    ],
    constructed: [
      {
        name: 'network-and-backoff-override',
        enters: ['network-err', 'backoff-cap-and-jitter'],
        build: () => ({
          status: null,
          batchLength: 3,
          retryAfterHeader: null,
          omitRetryAfter: true,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: null,
          attempt: 35,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0.25,
          rngFloat: 0.5,
          overrideRetryAfterMs: null,
        }),
      },
      {
        name: 'success-boundaries-200-and-299',
        enters: ['success-200', 'success-299'],
        build: () => ({
          status: 200,
          batchLength: 1,
          retryAfterHeader: '',
          omitRetryAfter: false,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: 300_000,
          attempt: 0,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: -0.5,
          rngFloat: 0.5,
          overrideRetryAfterMs: 2_500,
        }),
      },
      {
        name: '413-halve-multi',
        enters: ['halve-413'],
        build: () => ({
          status: 413,
          batchLength: 2,
          retryAfterHeader: '   ',
          omitRetryAfter: false,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: 60_000,
          attempt: 1,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          overrideRetryAfterMs: null,
        }),
      },
      {
        name: '413-drop-single',
        enters: ['drop-413-single'],
        build: () => ({
          status: 413,
          batchLength: 1,
          retryAfterHeader: null,
          omitRetryAfter: false,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: 60_000,
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 1.5,
          rngFloat: 0.5,
          overrideRetryAfterMs: null,
        }),
      },
      {
        name: '429-delta-seconds-and-408',
        enters: ['retry-429-delta', 'retry-408'],
        build: () => ({
          status: 429,
          batchLength: 5,
          retryAfterHeader: ' 45 ',
          omitRetryAfter: false,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: 300_000,
          attempt: 3,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 1,
          rngFloat: 0.25,
          overrideRetryAfterMs: null,
        }),
      },
      {
        name: '500-http-date-and-599',
        enters: ['retry-500-date', 'retry-599'],
        build: () => ({
          status: 500,
          batchLength: 5,
          retryAfterHeader: 'Mon, 21 Dec 2026 04:01:00 GMT',
          omitRetryAfter: false,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: 300_000,
          attempt: 4,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0.25,
          rngFloat: 0,
          overrideRetryAfterMs: null,
        }),
      },
      {
        name: 'drop-boundary-statuses',
        enters: ['drop-199', 'drop-300', 'drop-400', 'drop-600'],
        build: () => ({
          status: 400,
          batchLength: 4,
          retryAfterHeader: 'Mon, 21 Dec 2026 03:59:00 GMT',
          omitRetryAfter: false,
          nowMs: Date.parse('Mon, 21 Dec 2026 04:00:00 GMT'),
          maxRetryAfterMs: 60_000,
          attempt: 1,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0.5,
          rngFloat: 0.999,
          overrideRetryAfterMs: null,
        }),
      },
    ],
  },
  model: (h) => {
    const cap = h.maxRetryAfterMs ?? 300_000
    const MONTHS: Record<string, number> = {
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
    const parseRef = (hdr: string | null | undefined, now: number, c: number): number | undefined => {
      if (hdr === null || hdr === undefined) return undefined
      const t = hdr.trim()
      if (t.length === 0) return undefined
      if (/^[0-9]+$/.test(t)) return Math.min(c, Number(t) * 1000)
      let y = 0
      let m = -1
      let d = 0
      let hh = 0
      let mm = 0
      let ss = 0
      const imf =
        /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
          t,
        )
      const rfc850 =
        /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
          t,
        )
      const asc =
        /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{2}| \d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(
          t,
        )
      if (imf) {
        d = Number(imf[1])
        m = MONTHS[imf[2]!]!
        y = Number(imf[3])
        hh = Number(imf[4])
        mm = Number(imf[5])
        ss = Number(imf[6])
      } else if (rfc850) {
        d = Number(rfc850[1])
        m = MONTHS[rfc850[2]!]!
        const nowYear = new Date(now).getUTCFullYear()
        y = Math.floor(nowYear / 100) * 100 + Number(rfc850[3])
        if (y - nowYear > 50) y -= 100
        else if (nowYear - y >= 50) y += 100
        hh = Number(rfc850[4])
        mm = Number(rfc850[5])
        ss = Number(rfc850[6])
      } else if (asc) {
        m = MONTHS[asc[1]!]!
        d = Number(asc[2]!.trim())
        hh = Number(asc[3])
        mm = Number(asc[4])
        ss = Number(asc[5])
        y = Number(asc[6])
      } else {
        return undefined
      }
      if (hh > 23 || mm > 59 || ss > 59) return undefined
      const p = Date.UTC(y, m, d, hh, mm, ss)
      const chk = new Date(p)
      if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== m || chk.getUTCDate() !== d) {
        return undefined
      }
      return Math.min(c, Math.max(0, p - now))
    }
    const hdrArg = h.omitRetryAfter ? undefined : h.retryAfterHeader
    const parsed = parseRef(hdrArg, h.nowMs, cap)

    const classifyRef = (st: number | undefined, len: number): Record<string, unknown> => {
      if (st === undefined) return { kind: 'retryable', reason: 'network_error' }
      if (st >= 200 && st <= 299) return { kind: 'success', status: st }
      if (st === 413) {
        return len > 1
          ? { kind: 'halve_batch', status: 413 }
          : { kind: 'permanent_drop', status: 413, reason: 'single_event_payload_too_large' }
      }
      if (st === 408 || st === 429 || (st >= 500 && st <= 599)) {
        const ra = parseRef(hdrArg, h.nowMs, cap)
        const reason = st === 429 ? 'rate_limited' : st === 408 ? 'request_timeout' : 'server_error'
        return ra !== undefined
          ? { kind: 'retryable', status: st, retryAfterMs: ra, reason }
          : { kind: 'retryable', status: st, reason }
      }
      return { kind: 'permanent_drop', status: st, reason: 'non_retryable_status' }
    }

    let delay: number
    if (h.overrideRetryAfterMs !== null && Number.isFinite(h.overrideRetryAfterMs)) {
      delay =
        h.overrideRetryAfterMs >= 0
          ? Math.min(2_147_483_647, Math.floor(h.overrideRetryAfterMs))
          : 0
    } else {
      const exp = Math.min(30, Math.max(0, h.attempt - 1))
      const raw = Math.min(h.maxDelayMs, h.baseDelayMs * Math.pow(2, exp))
      const jr = Math.min(1, Math.max(0, h.jitterRatio))
      delay = Math.round(raw * (1 - jr + h.rngFloat * jr))
    }

    return {
      defaultCap: 300_000,
      parsed: parsed ?? null,
      classification: classifyRef(h.status ?? undefined, h.batchLength),
      delay,
      boundaries: {
        s199: 'permanent_drop',
        s299: 'success',
        s300: 'permanent_drop',
        s408: 'request_timeout',
        s599: 'server_error',
        s600: 'permanent_drop',
        pastDate: 0,
        cappedDelta: 300_000,
        invalidDate: null,
        rfc850Date: 60_000,
        asctimeDate: 60_000,
        asctimeSingleDay: 0,
        badCalendarDate: null,
        negDelta: null,
        plusDelta: null,
        decDelta: null,
        garbageYear: null,
        garbageNum: null,
        isoRejected: null,
        calendarValidationOk: true,
        rfc850PivotOk: true,
        normalizersAndBoundsOk: true,
      },
    }
  },
  driver: (h, observe) => {
    try {
      const hdrArg = h.omitRetryAfter ? undefined : h.retryAfterHeader
      const parsed =
        h.maxRetryAfterMs === null
          ? parseRetryAfterMs(hdrArg, h.nowMs)
          : parseRetryAfterMs(hdrArg, h.nowMs, h.maxRetryAfterMs)
      const classification =
        h.maxRetryAfterMs === null
          ? classifyHttpStatus(h.status ?? undefined, h.batchLength, hdrArg, h.nowMs)
          : classifyHttpStatus(
              h.status ?? undefined,
              h.batchLength,
              hdrArg,
              h.nowMs,
              h.maxRetryAfterMs,
            )
      const delay = computeRetryDelayMs({
        attempt: h.attempt,
        baseDelayMs: h.baseDelayMs,
        maxDelayMs: h.maxDelayMs,
        jitterRatio: h.jitterRatio,
        rngFloat: h.rngFloat,
        ...(h.overrideRetryAfterMs !== null ? { retryAfterMs: h.overrideRetryAfterMs } : {}),
      })

      if (h.status === null) observe('reach', 'network-err')
      if (h.status === 200) observe('reach', 'success-200')
      if (h.status === 413 && h.batchLength > 1) observe('reach', 'halve-413')
      if (h.status === 413 && h.batchLength === 1) observe('reach', 'drop-413-single')
      if (h.status === 429 && parsed !== undefined) observe('reach', 'retry-429-delta')
      if (h.status === 500 && parsed !== undefined) observe('reach', 'retry-500-date')
      if (h.status === 400) observe('reach', 'drop-400')
      if (h.attempt >= 31 && h.overrideRetryAfterMs === null) observe('reach', 'backoff-cap-and-jitter')

      const s199 = classifyHttpStatus(199, 2).kind
      const s299 = classifyHttpStatus(299, 2).kind
      const s300 = classifyHttpStatus(300, 2).kind
      const s408 = classifyHttpStatus(408, 2)
      const s599 = classifyHttpStatus(599, 2)
      const s600 = classifyHttpStatus(600, 2).kind
      const pastDate = parseRetryAfterMs('Mon, 21 Dec 2026 03:59:00 GMT', h.nowMs)
      const cappedDelta = parseRetryAfterMs('999', h.nowMs)
      const invalidDate = parseRetryAfterMs('not-a-date', h.nowMs)
      const rfc850Date = parseRetryAfterMs('Monday, 21-Dec-26 04:01:00 GMT', h.nowMs)
      const asctimeDate = parseRetryAfterMs('Mon Dec 21 04:01:00 2026', h.nowMs)
      const asctimeSingleDay = parseRetryAfterMs('Mon Dec  6 04:01:00 2026', h.nowMs)
      const badCalendarDate = parseRetryAfterMs('Mon, 32 Dec 2026 04:01:00 GMT', h.nowMs)
      const negDelta = parseRetryAfterMs('-5', h.nowMs)
      const plusDelta = parseRetryAfterMs('+5', h.nowMs)
      const decDelta = parseRetryAfterMs('5.5', h.nowMs)
      const garbageYear = parseRetryAfterMs('foo 2099', h.nowMs)
      const garbageNum = parseRetryAfterMs('garbage 1', h.nowMs)
      const isoRejected = parseRetryAfterMs('2026-12-21T04:01:00Z', h.nowMs)

      // Strict RFC 9110 §5.6.7 calendar & time validation across all 3 formats + leap-year & year<100 checks
      const nowFeb2024 = Date.UTC(2024, 1, 29, 3, 59, 0)
      const nowFeb2026 = Date.UTC(2026, 1, 20, 4, 0, 0)
      const calendarValidationOk =
        parseRetryAfterMs('Sat, 31 Feb 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Saturday, 31-Feb-26 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Sat Feb 31 04:00:00 2026', nowFeb2026) === undefined &&
        parseRetryAfterMs('Sun, 29 Feb 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Sunday, 29-Feb-26 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Sun Feb 29 04:00:00 2026', nowFeb2026) === undefined &&
        parseRetryAfterMs('Thu, 29 Feb 2024 04:00:00 GMT', nowFeb2024) === 60_000 &&
        parseRetryAfterMs('Thu, 31 Apr 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Tue, 31 Jun 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Wed, 31 Sep 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Mon, 31 Nov 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Sun, 00 Jan 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Mon, 21 Dec 0050 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Mon, 21 Foo 2026 04:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Fri, 20 Feb 2026 24:00:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Fri, 20 Feb 2026 04:60:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Fri, 20 Feb 2026 04:00:60 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Fri, 20 Feb 2026 23:60:00 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Fri, 20 Feb 2026 23:59:60 GMT', nowFeb2026) === undefined &&
        parseRetryAfterMs('Thu, 01 Jan 2026 04:01:00 GMT', Date.UTC(2026, 0, 1, 4, 0, 0)) === 60_000 &&
        parseRetryAfterMs('Fri, 20 Feb 2026 23:59:59 GMT', Date.UTC(2026, 1, 20, 23, 59, 0)) === 59_000

      // RFC 9110 §5.6.7 sliding 50-year RFC 850 year pivot boundaries (2026 & 2090)
      const now2090 = Date.UTC(2090, 11, 21, 4, 0, 0)
      const rfc850PivotOk =
        parseRetryAfterMs('Wednesday, 21-Dec-50 04:00:00 GMT', h.nowMs) === 300_000 &&
        parseRetryAfterMs('Monday, 21-Dec-76 04:00:00 GMT', h.nowMs) === 300_000 &&
        parseRetryAfterMs('Tuesday, 21-Dec-77 04:00:00 GMT', h.nowMs) === 0 &&
        parseRetryAfterMs('Monday, 21-Dec-40 04:00:00 GMT', now2090) === 300_000 &&
        parseRetryAfterMs('Tuesday, 21-Dec-41 04:00:00 GMT', now2090) === 0

      // Finite 32-bit safe normalizers + non-finite fallback behavior on parseRetryAfterMs / computeRetryDelayMs
      const normalizersAndBoundsOk =
        MAX_TIMER_MS === 2_147_483_647 &&
        normalizeDelayMs(undefined, 1_000) === 1_000 &&
        normalizeDelayMs(0, 1_000) === 0 &&
        normalizeDelayMs(-1, 1_000) === 1_000 &&
        normalizeDelayMs(Number.NaN, 1_000) === 1_000 &&
        normalizeDelayMs(Number.POSITIVE_INFINITY, 1_000) === 1_000 &&
        normalizeDelayMs(5_000_000_000, 1_000) === 2_147_483_647 &&
        normalizeDelayMs(12.7, 1_000) === 12 &&
        normalizeDelayMs(Number.POSITIVE_INFINITY, 0) === 0 &&
        parseRetryAfterMs('999', h.nowMs, Number.NaN) === 300_000 &&
        parseRetryAfterMs('999', h.nowMs, Number.POSITIVE_INFINITY) === 300_000 &&
        parseRetryAfterMs('999', h.nowMs, -1) === 300_000 &&
        computeRetryDelayMs({
          attempt: 1,
          baseDelayMs: Number.NaN,
          maxDelayMs: Number.POSITIVE_INFINITY,
          jitterRatio: Number.NaN,
          rngFloat: 0.5,
        }) === 875 &&
        computeRetryDelayMs({
          attempt: 1,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: Number.POSITIVE_INFINITY,
          rngFloat: 0.5,
        }) === 875 &&
        computeRetryDelayMs({
          attempt: 10,
          baseDelayMs: 1_000,
          maxDelayMs: Number.NaN,
          jitterRatio: 0,
          rngFloat: 0,
        }) === 60_000 &&
        // I3-BUG-06: non-finite nowMs on HTTP-date returns undefined; non-finite/negative/overflowing retryAfterMs bounded safely
        parseRetryAfterMs('Thu, 20 Feb 2026 04:01:00 GMT', Number.NaN, 300_000) === undefined &&
        parseRetryAfterMs('Thu, 20 Feb 2026 04:01:00 GMT', Number.POSITIVE_INFINITY, 300_000) === undefined &&
        parseRetryAfterMs('Thu, 20 Feb 2026 04:01:00 GMT', Number.NEGATIVE_INFINITY, 300_000) === undefined &&
        parseRetryAfterMs('30', Number.NaN, 300_000) === 30_000 &&
        computeRetryDelayMs({
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          retryAfterMs: Number.NaN,
        }) === 2_000 &&
        computeRetryDelayMs({
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          retryAfterMs: Number.POSITIVE_INFINITY,
        }) === 2_000 &&
        computeRetryDelayMs({
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          retryAfterMs: Number.NEGATIVE_INFINITY,
        }) === 2_000 &&
        computeRetryDelayMs({
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          retryAfterMs: -500,
        }) === 0 &&
        computeRetryDelayMs({
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          retryAfterMs: 5_000_000_000,
        }) === 2_147_483_647 &&
        computeRetryDelayMs({
          attempt: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          jitterRatio: 0,
          rngFloat: 0,
          retryAfterMs: 12.7,
        }) === 12

      if (s199 === 'permanent_drop') observe('reach', 'drop-199')
      if (s299 === 'success') observe('reach', 'success-299')
      if (s300 === 'permanent_drop') observe('reach', 'drop-300')
      if (s408.kind === 'retryable') observe('reach', 'retry-408')
      if (s599.kind === 'retryable') observe('reach', 'retry-599')
      if (s600 === 'permanent_drop') observe('reach', 'drop-600')

      observe('result', {
        defaultCap: DEFAULT_MAX_RETRY_AFTER_MS,
        parsed: parsed ?? null,
        classification,
        delay,
        boundaries: {
          s199,
          s299,
          s300,
          s408: s408.kind === 'retryable' ? s408.reason : '',
          s599: s599.kind === 'retryable' ? s599.reason : '',
          s600,
          pastDate: pastDate ?? -1,
          cappedDelta: cappedDelta ?? -1,
          invalidDate: invalidDate ?? null,
          rfc850Date: rfc850Date ?? null,
          asctimeDate: asctimeDate ?? null,
          asctimeSingleDay: asctimeSingleDay ?? null,
          badCalendarDate: badCalendarDate ?? null,
          negDelta: negDelta ?? null,
          plusDelta: plusDelta ?? null,
          decDelta: decDelta ?? null,
          garbageYear: garbageYear ?? null,
          garbageNum: garbageNum ?? null,
          isoRejected: isoRejected ?? null,
          calendarValidationOk,
          rfc850PivotOk,
          normalizersAndBoundsOk,
        },
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'retry classification and backoff', crash, undefined) ?? pass
    }
    return differs('result', 'retry classification and backoff', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects wrong 413 halving',
      law: 'retry classification and backoff',
      history: { constructed: '413-halve-multi' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  classification: { kind: 'permanent_drop', status: 413, reason: 'wrong' },
                },
              }
            : o,
        ),
    },
  ],
})
