import type { ByteRangeSpec } from './types.js'

export type QueryParamValue = string | number | boolean | undefined
export type QueryParamsRecord = Readonly<Record<string, QueryParamValue>>

export interface HeaderLookup {
  get(name: string): string | null
}

export const MAX_ERROR_BODY_CHARS = 512

export interface ApiErrorOptions {
  readonly status: number
  readonly code: string
  readonly message: string
  readonly retryAfterSecs?: number
  readonly retryAfterDateMs?: number
  readonly contentRange?: string
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly retryAfterSecs: number | undefined
  readonly retryAfterDateMs: number | undefined
  readonly contentRange: string | undefined

  constructor(options: ApiErrorOptions) {
    super(options.message)
    this.name = 'ApiError'
    this.status = options.status
    this.code = options.code
    this.retryAfterSecs = options.retryAfterSecs
    this.retryAfterDateMs = options.retryAfterDateMs
    this.contentRange = options.contentRange
  }
}

export type ParsedContentRange =
  | {
      readonly kind: 'range'
      readonly start: number
      readonly end: number
      readonly total: number | null
    }
  | {
      readonly kind: 'unsatisfied'
      readonly total: number
    }

export function encodePathSegment(segment: string | number): string {
  const raw = String(segment)
  if (raw.length === 0 || raw === '.' || raw === '..') {
    throw new RangeError(`Invalid path segment '${raw}'`)
  }
  return encodeURIComponent(raw)
}

export function buildQueryString(params?: QueryParamsRecord): string {
  if (params === undefined) {
    return ''
  }
  const keys = Object.keys(params).sort()
  const parts: string[] = []
  for (const key of keys) {
    const value = params[key]
    if (value === undefined) {
      continue
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`
}

export function joinApiUrl(baseUrl: string, path: string, query?: QueryParamsRecord): string {
  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${trimmedBase}${normalizedPath}${buildQueryString(query)}`
}

export function buildByteRangeHeader(range: ByteRangeSpec): string {
  if (range.suffix !== undefined) {
    if (!Number.isSafeInteger(range.suffix) || range.suffix <= 0) {
      throw new RangeError('suffix byte range must be a positive safe integer')
    }
    return `bytes=-${range.suffix}`
  }
  if (!Number.isSafeInteger(range.start) || range.start < 0) {
    throw new RangeError('byte range start must be a non-negative safe integer')
  }
  if (range.end !== undefined) {
    if (!Number.isSafeInteger(range.end) || range.end < range.start) {
      throw new RangeError('byte range end must be a safe integer >= start')
    }
    return `bytes=${range.start}-${range.end}`
  }
  return `bytes=${range.start}-`
}

function parseNonNegSafeInt(raw: string): number | undefined {
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

export function parseContentRangeHeader(header: string | null): ParsedContentRange | null {
  if (header === null) {
    return null
  }
  const trimmed = header.trim()
  const match = /^bytes\s+(?:(\d+)-(\d+)\/(\d+|\*)|\*\/(\d+))$/i.exec(trimmed)
  if (match === null) {
    return null
  }
  const unsatisfiedTotal = match[4]
  if (unsatisfiedTotal !== undefined) {
    const total = parseNonNegSafeInt(unsatisfiedTotal)
    return total === undefined ? null : { kind: 'unsatisfied', total }
  }
  const start = parseNonNegSafeInt(match[1]!)
  const end = parseNonNegSafeInt(match[2]!)
  const totalRaw = match[3]!
  if (start === undefined || end === undefined || end < start) {
    return null
  }
  if (totalRaw === '*') {
    return { kind: 'range', start, end, total: null }
  }
  const total = parseNonNegSafeInt(totalRaw)
  if (total === undefined || end >= total) {
    return null
  }
  return { kind: 'range', start, end, total }
}

const HTTP_MONTHS: readonly string[] = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: (\d)|(\d{2})) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/

function daysInUtcMonth(year: number, monthIdx: number): number {
  if (monthIdx === 1) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
  }
  return monthIdx === 3 || monthIdx === 5 || monthIdx === 8 || monthIdx === 10 ? 30 : 31
}

function buildValidatedHttpDateMs(
  year: number,
  monthName: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  const monthIdx = HTTP_MONTHS.indexOf(monthName)
  if (
    day < 1 ||
    day > daysInUtcMonth(year, monthIdx) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined
  }
  return Date.UTC(year, monthIdx, day, hour, minute, second)
}

export function parseRetryAfterDateMs(header: string | null): number | undefined {
  if (header === null) {
    return undefined
  }
  const trimmed = header.trim()
  const imf = IMF_FIXDATE_RE.exec(trimmed)
  if (imf !== null) {
    return buildValidatedHttpDateMs(
      Number(imf[3]),
      imf[2]!,
      Number(imf[1]),
      Number(imf[4]),
      Number(imf[5]),
      Number(imf[6]),
    )
  }
  const rfc850 = RFC850_DATE_RE.exec(trimmed)
  if (rfc850 !== null) {
    const year2 = Number(rfc850[3])
    const year = year2 >= 70 ? 1900 + year2 : 2000 + year2
    return buildValidatedHttpDateMs(
      year,
      rfc850[2]!,
      Number(rfc850[1]),
      Number(rfc850[4]),
      Number(rfc850[5]),
      Number(rfc850[6]),
    )
  }
  const asctime = ASCTIME_DATE_RE.exec(trimmed)
  if (asctime !== null) {
    return buildValidatedHttpDateMs(
      Number(asctime[7]),
      asctime[1]!,
      Number(asctime[2] ?? asctime[3]),
      Number(asctime[4]),
      Number(asctime[5]),
      Number(asctime[6]),
    )
  }
  return undefined
}

export function parseRetryAfterHeader(
  header: string | null,
  nowMs?: number,
): number | undefined {
  if (header === null) {
    return undefined
  }
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) {
    return parseNonNegSafeInt(trimmed)
  }
  if (nowMs === undefined || !Number.isFinite(nowMs)) {
    return undefined
  }
  const dateMs = parseRetryAfterDateMs(trimmed)
  const deltaSecs = Math.max(0, Math.ceil(((dateMs ?? Number.NaN) - nowMs) / 1000))
  return Number.isSafeInteger(deltaSecs) ? deltaSecs : undefined
}

function defaultErrorCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'bad_request'
    case 401:
      return 'unauthorized'
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 408:
      return 'request_timeout'
    case 409:
      return 'conflict'
    case 413:
      return 'payload_too_large'
    case 415:
      return 'unsupported_media_type'
    case 416:
      return 'range_not_satisfiable'
    case 429:
      return 'rate_limited'
    case 504:
      return 'gateway_timeout'
    default:
      return 'http_error'
  }
}

export function parseApiErrorResponse(
  status: number,
  statusText: string,
  bodyText: string,
  headers: HeaderLookup,
  nowMs?: number,
): ApiError {
  const rawRetryAfter = headers.get('retry-after')
  const retryAfterDateMs = parseRetryAfterDateMs(rawRetryAfter)
  const retryAfterSecs = parseRetryAfterHeader(rawRetryAfter, nowMs)
  const rawContentRange = headers.get('content-range')
  const contentRange =
    rawContentRange !== null && rawContentRange.trim().length > 0
      ? rawContentRange.trim()
      : undefined

  let code = defaultErrorCodeForStatus(status)
  let message = statusText.trim().length > 0 ? statusText.trim() : `HTTP ${status}`
  let bodyMessage: string | undefined

  const trimmedBody = bodyText.trim()
  if (trimmedBody.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmedBody)
      if (typeof parsed === 'string') {
        const trimmedStr = parsed.trim()
        if (trimmedStr.length > 0) {
          bodyMessage = trimmedStr
        }
      } else if (Array.isArray(parsed)) {
        const parts: string[] = []
        for (const item of parsed) {
          if (typeof item === 'string') {
            const trimmedItem = item.trim()
            if (trimmedItem.length > 0) {
              parts.push(trimmedItem)
            }
          }
        }
        if (parts.length > 0) {
          bodyMessage = parts.join('; ')
        }
      } else if (parsed !== null && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>
        if (typeof record['code'] === 'string' && record['code'].trim().length > 0) {
          code = record['code'].trim()
        }
        if (typeof record['error'] === 'string' && record['error'].trim().length > 0) {
          bodyMessage = record['error'].trim()
        }
      }
    } catch {
      bodyMessage = trimmedBody
    }
  }

  if (bodyMessage !== undefined) {
    message =
      bodyMessage.length > MAX_ERROR_BODY_CHARS
        ? `${bodyMessage.slice(0, MAX_ERROR_BODY_CHARS)}...`
        : bodyMessage
  }

  return new ApiError({
    status,
    code,
    message,
    retryAfterSecs,
    retryAfterDateMs,
    contentRange,
  })
}
