import type {
  AbortControllerCtor,
  AbortControllerLike,
  AbortSignalLike,
  BinaryFetchLike,
  Clock,
  FetchResponseLike,
  KeepaliveBudgetLike,
  RatataSdkError,
  Rng,
} from '../types.js'
import type { EncodedWebChunk } from './chunker.js'

export const RTRP_CONTENT_TYPE = 'application/vnd.ratata.rtrp+bin'
export const DEFAULT_MAX_QUEUED_CHUNKS = 20
export const DEFAULT_MAX_QUEUED_BYTES = 2_097_152
export const DEFAULT_REPLAY_MAX_RETRY_AFTER_MS = 300_000
export const DEFAULT_REPLAY_REQUEST_TIMEOUT_MS = 15_000

export interface ReplayIngestTransportOptions {
  readonly apiKey?: string
  readonly host?: string
  readonly fetchFn?: BinaryFetchLike
  readonly clock: Clock
  readonly rng: Rng | Pick<Rng, 'nextFloat'>
  readonly keepaliveBudget?: KeepaliveBudgetLike
  readonly maxQueuedChunks?: number
  readonly maxQueuedBytes?: number
  readonly retryBaseDelayMs?: number
  readonly retryMaxDelayMs?: number
  readonly maxRetryAfterMs?: number
  readonly retryMaxAttempts?: number
  readonly retryJitterRatio?: number
  readonly requestTimeoutMs?: number
  readonly abortControllerCtor?: AbortControllerCtor | null
  readonly online?: boolean
  readonly onError?: (error: RatataSdkError) => void
}

function isSuccessStatus(status: number | undefined): boolean {
  return status !== undefined && status >= 200 && status <= 299
}

function isRetryableStatus(status: number | undefined): boolean {
  return (
    status === undefined ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  )
}

export function parseReplayRetryAfterMs(
  header: string | null | undefined,
  nowMs: number,
  maxRetryAfterMs: number = DEFAULT_REPLAY_MAX_RETRY_AFTER_MS,
): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  const cap =
    Number.isFinite(maxRetryAfterMs) && maxRetryAfterMs >= 0
      ? Math.floor(maxRetryAfterMs)
      : DEFAULT_REPLAY_MAX_RETRY_AFTER_MS
  if (/^\d+$/.test(trimmed)) {
    return Math.min(cap, Math.max(0, Number(trimmed) * 1_000))
  }
  const parsedMs = Date.parse(trimmed)
  if (!Number.isFinite(parsedMs) || !Number.isFinite(nowMs)) return undefined
  return Math.min(cap, Math.max(0, parsedMs - nowMs))
}

export function computeReplayRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
  rngFloat: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    return Math.max(0, Math.floor(retryAfterMs))
  }
  const base = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? Math.floor(baseDelayMs) : 1_000
  const max = Number.isFinite(maxDelayMs) && maxDelayMs >= 0 ? Math.floor(maxDelayMs) : 30_000
  const exp = Math.min(max, base * 2 ** Math.min(30, Math.max(0, attempt - 1)))
  const ratio = Number.isFinite(jitterRatio) ? Math.min(1, Math.max(0, jitterRatio)) : 0.25
  return Math.round(exp * (1 - ratio + rngFloat * ratio))
}

function buildReplayIngestUrl(host: string): string {
  const [rawBase, ...rest] = host.split('#')[0]!.split('?')
  const base = rawBase!.replace(/\/+$/, '')
  return rest.length
    ? `${base}/api/v1/replay/ingest?${rest.join('?')}`
    : `${base}/api/v1/replay/ingest`
}

export class ReplayIngestTransport {
  #apiKey: string
  #url: string
  #fetchFn?: BinaryFetchLike
  #clock: Clock
  #rng: Rng | Pick<Rng, 'nextFloat'>
  #maxChunks: number
  #maxBytes: number
  #baseDelayMs: number
  #maxDelayMs: number
  #maxRetryAfterMs: number
  #maxAttempts: number
  #jitterRatio: number
  #requestTimeoutMs: number
  #abortControllerCtor?: AbortControllerCtor
  #online: boolean
  #onError?: (error: RatataSdkError) => void
  #queue: EncodedWebChunk[] = []
  #queuedBytes = 0
  #inFlight: Promise<void> | null = null
  #failures = 0
  #retryPaused = false
  #forceRetry!: boolean
  #again!: boolean
  #nextRetryAt = 0
  #timer: unknown
  #reqTimer: unknown
  #activeAbort?: AbortControllerLike
  #disposed = false

  constructor(options: ReplayIngestTransportOptions) {
    this.#apiKey = options.apiKey ?? ''
    this.#url = buildReplayIngestUrl(options.host ?? '')
    this.#fetchFn = options.fetchFn
    this.#clock = options.clock
    this.#rng = options.rng
    this.#maxChunks = options.maxQueuedChunks ?? DEFAULT_MAX_QUEUED_CHUNKS
    this.#maxBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES
    this.#baseDelayMs = options.retryBaseDelayMs ?? 1_000
    this.#maxDelayMs = options.retryMaxDelayMs ?? 30_000
    this.#maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_REPLAY_MAX_RETRY_AFTER_MS
    this.#maxAttempts = options.retryMaxAttempts ?? 5
    this.#jitterRatio = options.retryJitterRatio ?? 0.25
    const rawTimeout = options.requestTimeoutMs
    this.#requestTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 0
        ? Math.floor(rawTimeout)
        : DEFAULT_REPLAY_REQUEST_TIMEOUT_MS
    this.#abortControllerCtor =
      options.abortControllerCtor === null
        ? undefined
        : (options.abortControllerCtor ??
          (typeof globalThis.AbortController === 'function'
            ? (globalThis.AbortController as unknown as AbortControllerCtor)
            : undefined))
    this.#online = options.online ?? true
    this.#onError = options.onError
  }

  setEndpoint(apiKey: string, host: string): void {
    this.#apiKey = apiKey
    this.#url = buildReplayIngestUrl(host)
  }

  get queuedChunks(): number {
    return this.#queue.length
  }

  get queuedBytes(): number {
    return this.#queuedBytes
  }

  get isRetryPaused(): boolean {
    return this.#retryPaused
  }

  enqueue(chunk: EncodedWebChunk): boolean {
    if (this.#disposed) return false
    const size = chunk.bytes.byteLength
    if (size > this.#maxBytes) {
      this.#onError?.({ code: 'replay_error', message: 'replay_chunk_exceeds_queue_cap' })
      return false
    }
    this.#queue.push(chunk)
    this.#queuedBytes += size
    while (this.#queue.length > this.#maxChunks || this.#queuedBytes > this.#maxBytes) {
      this.#queuedBytes -= this.#queue.shift()!.bytes.byteLength
    }
    if (this.#online && !this.#retryPaused) {
      void this.flush()
    }
    return true
  }

  flush(ignoreBackoff = false): Promise<void> {
    if (ignoreBackoff) {
      this.#retryPaused = false
      this.#failures = 0
      this.#nextRetryAt = 0
      this.#clearTimer()
    }
    if (this.#inFlight !== null) {
      this.#again = true
      if (ignoreBackoff) this.#forceRetry = true
      return this.#inFlight
    }
    let done!: () => void
    const run = new Promise<void>((resolve) => {
      done = resolve
    })
    this.#inFlight = run
    void (async () => {
      try {
        for (;;) {
          this.#again = false
          this.#forceRetry = false
          await this.#drain()
          if (!this.#again) return
        }
      } finally {
        this.#inFlight = null
        done()
      }
    })()
    return run
  }

  setOnline(online: boolean): void {
    this.#online = online
    if (!online) {
      this.#forceRetry = false
      this.#clearTimer()
      return
    }
    void this.flush(true)
  }

  dispose(): void {
    this.#disposed = true
    this.#clearTimer()
    this.#clearReqTimeout()
    this.#activeAbort?.abort()
    this.#activeAbort = undefined
  }

  async #drain(): Promise<void> {
    while (!this.#disposed && this.#online && this.#queue.length > 0) {
      if (this.#retryPaused) return
      if (this.#nextRetryAt - this.#clock.now() > 0) return

      const chunk = this.#queue[0]!
      const result = await this.#sendOne(chunk)
      if (this.#disposed) return

      if (isSuccessStatus(result.status)) {
        this.#dropHead(chunk)
        this.#failures = 0
        this.#nextRetryAt = 0
        this.#forceRetry = false
      } else if (!isRetryableStatus(result.status)) {
        this.#dropHead(chunk)
        this.#failures = 0
        this.#nextRetryAt = 0
        this.#forceRetry = false
        this.#onError?.({
          code: 'replay_error',
          message: 'replay_chunk_dropped',
          status: result.status,
        })
      } else {
        this.#again = false
        if (this.#forceRetry) {
          this.#forceRetry = false
          continue
        }
        this.#failures += 1
        if (this.#failures >= this.#maxAttempts) {
          this.#retryPaused = true
          this.#onError?.({
            code: 'replay_error',
            message: 'replay_retry_paused',
            status: result.status,
          })
          return
        }
        const nowAfter = this.#clock.now()
        const retryAfterMs = parseReplayRetryAfterMs(
          result.retryAfter,
          nowAfter,
          this.#maxRetryAfterMs,
        )
        const delayMs = computeReplayRetryDelayMs(
          this.#failures,
          this.#baseDelayMs,
          this.#maxDelayMs,
          this.#jitterRatio,
          this.#rng.nextFloat(),
          retryAfterMs,
        )
        this.#nextRetryAt = nowAfter + delayMs
        if (this.#online) this.#scheduleRetry(delayMs)
        return
      }
    }
  }

  async #sendOne(
    chunk: EncodedWebChunk,
  ): Promise<{ readonly status?: number; readonly retryAfter?: string | null }> {
    const fetchFn = this.#fetchFn
    if (!fetchFn) return {}
    const AbortCtor = this.#abortControllerCtor
    const controller = AbortCtor ? new AbortCtor() : undefined
    this.#activeAbort = controller
    const init: {
      method: string
      headers: Record<string, string>
      body: Uint8Array
      signal?: AbortSignalLike
    } = {
      method: 'POST',
      headers: {
        'Content-Type': RTRP_CONTENT_TYPE,
        'X-Ratata-Api-Key': this.#apiKey,
        'Idempotency-Key': `${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}`,
      },
      body: chunk.bytes,
    }
    if (controller) init.signal = controller.signal

    try {
      const req = fetchFn(this.#url, init)
      const res =
        this.#requestTimeoutMs > 0
          ? await new Promise<FetchResponseLike>((resolve, reject) => {
              this.#reqTimer = this.#clock.setTimeout(() => {
                controller?.abort()
                reject(new Error('timeout'))
              }, this.#requestTimeoutMs)
              req.then(resolve, reject)
            })
          : await req
      return {
        status: res.status,
        retryAfter: res.headers?.get('retry-after'),
      }
    } catch {
      return {}
    } finally {
      this.#clearReqTimeout()
      this.#activeAbort = undefined
    }
  }

  #dropHead(chunk: EncodedWebChunk): void {
    if (this.#queue[0] === chunk) {
      this.#queue.shift()
      this.#queuedBytes -= chunk.bytes.byteLength
    }
  }

  #scheduleRetry(delayMs: number): void {
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined
      this.#nextRetryAt = 0
      void this.flush()
    }, delayMs)
  }

  #clearTimer(): void {
    this.#clock.clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #clearReqTimeout(): void {
    this.#clock.clearTimeout(this.#reqTimer)
    this.#reqTimer = undefined
  }
}
