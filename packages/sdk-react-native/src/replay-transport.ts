import {
  classifyHttpStatus,
  computeRetryDelayMs,
  DEFAULT_MAX_RETRY_AFTER_MS,
  normalizeHost,
} from '@ratata/core'
import type {
  AbortControllerCtor,
  AbortControllerLike,
  AbortSignalLike,
  BinaryFetchLike,
  Clock,
  FetchResponseLike,
  RatataSdkError,
  Rng,
} from './types.js'

export const RTRP_CONTENT_TYPE = 'application/vnd.ratata.rtrp+bin'
export const DEFAULT_MOBILE_REPLAY_MAX_QUEUED_CHUNKS = 24
export const DEFAULT_MOBILE_REPLAY_MAX_QUEUED_BYTES = 4_194_304
export const DEFAULT_MOBILE_REPLAY_REQUEST_TIMEOUT_MS = 15_000

export interface MobileReplayChunkItem {
  readonly chunkId: string
  readonly sessionId: string
  readonly windowId: string
  readonly chunkSeq: number
  readonly bytes: Uint8Array
}

export interface MobileReplayTransportOptions {
  readonly apiKey?: string
  readonly host?: string
  readonly fetchFn?: BinaryFetchLike
  readonly clock: Clock
  readonly rng: Pick<Rng, 'nextFloat'>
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
  readonly onAckChunk?: (chunkId: string) => void
  readonly onError?: (error: RatataSdkError) => void
}

function buildReplayIngestUrl(host: string): string {
  const normalized = normalizeHost(host || 'http://localhost:8080')
  return `${normalized}/api/v1/replay/ingest`
}

export class MobileReplayTransport {
  #apiKey: string
  #url: string
  #fetchFn?: BinaryFetchLike
  #clock: Clock
  #rng: Pick<Rng, 'nextFloat'>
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
  #onAckChunk?: (chunkId: string) => void
  #onError?: (error: RatataSdkError) => void
  #queue: MobileReplayChunkItem[] = []
  #queuedIds = new Set<string>()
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

  constructor(options: MobileReplayTransportOptions) {
    this.#apiKey = options.apiKey ?? ''
    this.#url = buildReplayIngestUrl(options.host ?? '')
    this.#fetchFn = options.fetchFn
    this.#clock = options.clock
    this.#rng = options.rng
    this.#maxChunks = options.maxQueuedChunks ?? DEFAULT_MOBILE_REPLAY_MAX_QUEUED_CHUNKS
    this.#maxBytes = options.maxQueuedBytes ?? DEFAULT_MOBILE_REPLAY_MAX_QUEUED_BYTES
    this.#baseDelayMs = options.retryBaseDelayMs ?? 1_000
    this.#maxDelayMs = options.retryMaxDelayMs ?? 30_000
    this.#maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
    this.#maxAttempts = options.retryMaxAttempts ?? 5
    this.#jitterRatio = options.retryJitterRatio ?? 0.25
    const rawTimeout = options.requestTimeoutMs
    this.#requestTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 0
        ? Math.floor(rawTimeout)
        : DEFAULT_MOBILE_REPLAY_REQUEST_TIMEOUT_MS
    const globalAbort = (globalThis as { readonly AbortController?: AbortControllerCtor })
      .AbortController
    this.#abortControllerCtor =
      options.abortControllerCtor === null
        ? undefined
        : (options.abortControllerCtor ??
          (typeof globalAbort === 'function' ? globalAbort : undefined))
    this.#online = options.online ?? true
    this.#onAckChunk = options.onAckChunk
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

  enqueue(chunk: MobileReplayChunkItem): boolean {
    if (this.#disposed || this.#queuedIds.has(chunk.chunkId)) return false
    const size = chunk.bytes.byteLength
    if (size > this.#maxBytes) {
      this.#safeError({ code: 'replay_error', message: 'replay_chunk_exceeds_queue_cap' })
      return false
    }
    this.#queue.push(chunk)
    this.#queuedIds.add(chunk.chunkId)
    this.#queuedBytes += size
    while (this.#queue.length > this.#maxChunks || this.#queuedBytes > this.#maxBytes) {
      const evicted = this.#queue.shift()!
      this.#queuedIds.delete(evicted.chunkId)
      this.#queuedBytes -= evicted.bytes.byteLength
    }
    void this.flush().catch(() => {})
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
    let fail!: (err: unknown) => void
    const run = new Promise<void>((resolve, reject) => {
      done = resolve
      fail = reject
    })
    this.#inFlight = run
    this.#runDrainLoop().then(done, fail)
    return run
  }

  async #runDrainLoop(): Promise<void> {
    try {
      do {
        this.#again = false
        this.#forceRetry = false
        await this.#drain()
      } while (this.#again)
    } finally {
      this.#inFlight = null
    }
  }

  setOnline(online: boolean): void {
    this.#online = online
    if (!online) {
      this.#forceRetry = false
      this.#clearTimer()
      return
    }
    void this.flush(true).catch(() => {})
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

      const nowAfter = this.#clock.now()
      const outcome = classifyHttpStatus(
        result.status,
        1,
        result.retryAfter,
        nowAfter,
        this.#maxRetryAfterMs,
      )

      if (outcome.kind === 'success') {
        this.#dropHead(chunk)
        this.#failures = 0
        this.#nextRetryAt = 0
        this.#forceRetry = false
        this.#safeAck(chunk.chunkId)
      } else if (outcome.kind === 'permanent_drop') {
        this.#dropHead(chunk)
        this.#failures = 0
        this.#nextRetryAt = 0
        this.#forceRetry = false
        this.#safeAck(chunk.chunkId)
        this.#safeError({
          code: 'replay_error',
          message: 'replay_chunk_dropped',
          status: outcome.status,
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
          this.#safeError({
            code: 'replay_error',
            message: 'replay_retry_paused',
            status: result.status,
          })
          return
        }
        const retryAfterMs = outcome.kind === 'retryable' ? outcome.retryAfterMs : undefined
        const delayMs = computeRetryDelayMs({
          attempt: this.#failures,
          baseDelayMs: this.#baseDelayMs,
          maxDelayMs: this.#maxDelayMs,
          jitterRatio: this.#jitterRatio,
          rngFloat: this.#rng.nextFloat(),
          retryAfterMs,
        })
        this.#nextRetryAt = nowAfter + delayMs
        if (this.#online) this.#scheduleRetry(delayMs)
        return
      }
    }
  }

  async #sendOne(
    chunk: MobileReplayChunkItem,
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

  #dropHead(chunk: MobileReplayChunkItem): void {
    if (this.#queue[0] === chunk) {
      this.#queue.shift()
      this.#queuedIds.delete(chunk.chunkId)
      this.#queuedBytes -= chunk.bytes.byteLength
    }
  }

  #scheduleRetry(delayMs: number): void {
    this.#clearTimer()
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined
      this.#nextRetryAt = 0
      void this.flush().catch(() => {})
    }, delayMs)
  }

  #safeAck(chunkId: string): void {
    try {
      void Promise.resolve(this.#onAckChunk?.(chunkId)).catch(() => {})
    } catch {
      // ignore callback failure
    }
  }

  #safeError(error: RatataSdkError): void {
    try {
      void Promise.resolve(this.#onError?.(error)).catch(() => {})
    } catch {
      // ignore callback failure
    }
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
