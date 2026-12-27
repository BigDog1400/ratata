import { SDK_VERSION, resolveMobilePlatform } from './context.js'
import { RATATA_MASK_NATIVE_ID_PREFIX, RATATA_UNMASK_NATIVE_ID_PREFIX } from './mask.js'
import {
  discoverNativeReplayModule,
  resolveChunkPayloadBytes,
  subscribeNativeReplayEvents,
  validateRtrpEnvelopeQuick,
} from './replay-bridge.js'
import type { MobileReplayTransport } from './replay-transport.js'
import type {
  MobileReplayStartOptions,
  NativeMaskRules,
  NativeNavType,
  NativeReplayBackend,
  NativeReplayErrorEvent,
  NativeReplaySpec,
  NativeReplayStatusSnapshot,
  NativeSpooledChunk,
  NativeStartCaptureConfig,
  RatataSdkError,
  ReactNativeReplayStatus,
  ReactNativeRuntimeEnv,
  ReplayController,
  ReplaySessionContext,
  StorageAdapter,
} from './types.js'

export const MAX_SEQ_LRU_ENTRIES = 16
export const DEFAULT_DRAIN_BATCH_SIZE = 16
export const MAX_DISCARD_DRAIN_ROUNDS = 16
export const DEFAULT_NATIVE_FLUSH_INTERVAL_MS = 10_000
export const DEFAULT_NATIVE_MAX_NODES = 512
export const DEFAULT_NATIVE_MAX_DEPTH = 32
export const DEFAULT_NATIVE_MAX_WALK_BUDGET_MS = 4
export const DEFAULT_NATIVE_THROTTLE_MS = 250
export const DEFAULT_NATIVE_MAX_SPOOL_BYTES = 4_194_304

const MAX_U32 = 0xffff_ffff
const NATIVE_FAILED = Symbol('native_failed')

function clampU32(value: number): number {
  return Number.isFinite(value) ? Math.min(MAX_U32, Math.max(0, Math.floor(value))) : 0
}

function normalizeNativeIdPrefix(prefix: string | undefined, fallback: string): string {
  return prefix?.replace(/:+$/, '') || fallback
}

export interface MobileReplayControllerOptions {
  readonly transport: MobileReplayTransport
  readonly env?: ReactNativeRuntimeEnv
  readonly explicitBridge?: NativeReplaySpec
  readonly storage?: StorageAdapter
  readonly seqStorageKey?: string
  readonly seqLru?: Map<string, number>
  readonly defaultFlushIntervalMs?: number
  readonly onError?: (error: RatataSdkError) => void
}

export class MobileReplayController implements ReplayController {
  #transport: MobileReplayTransport
  #env?: ReactNativeRuntimeEnv
  #module?: NativeReplaySpec
  #backend: NativeReplayBackend
  #storage?: StorageAdapter
  #seqStorageKey?: string
  #defaultFlushIntervalMs: number
  #onError?: (error: RatataSdkError) => void
  #seqLru: Map<string, number>
  #seqHydrated = false
  #seqHydrationPromise?: Promise<void>
  #lifecycleChain: Promise<void> = Promise.resolve()
  #context?: ReplaySessionContext
  #unsubscribeEvents?: () => void
  #autoPaused!: boolean
  #nativeUpload = false
  #disposed = false
  #transportDisposed = false
  #fatalSeq = 0
  #status: ReactNativeReplayStatus

  constructor(options: MobileReplayControllerOptions) {
    this.#transport = options.transport
    this.#env = options.env
    this.#storage = options.storage
    this.#seqStorageKey = options.seqStorageKey
    this.#seqLru = options.seqLru ?? new Map<string, number>()
    this.#defaultFlushIntervalMs = options.defaultFlushIntervalMs ?? DEFAULT_NATIVE_FLUSH_INTERVAL_MS
    this.#onError = options.onError

    const discovered = discoverNativeReplayModule(options.env, options.explicitBridge)
    this.#module = discovered.module
    this.#backend = discovered.backend
    this.#status = discovered.available
      ? {
          available: true,
          backend: discovered.backend,
          state: 'idle',
          active: false,
          paused: false,
          platform: resolveMobilePlatform(options.env),
        }
      : {
          available: false,
          backend: 'none',
          state: 'unavailable',
          active: false,
          reason: discovered.reason,
        }
  }

  async start(context: ReplaySessionContext, options?: MobileReplayStartOptions): Promise<void> {
    this.#context = context
    this.#transport.setEndpoint(context.apiKey, context.host)
    if (!this.#module) return
    await this.#enqueueLifecycle(async () => {
      if (this.#disposed || this.#status.active) return

      await this.#hydrateSeqStore()
      if (this.#disposed) return
      const startCtx = this.#context!
      this.#attachEvents()

      const platform = resolveMobilePlatform(this.#env)
      const sdkVersion = `${platform === 'rn_ios' ? 'rn-ios' : 'rn-android'}-${SDK_VERSION}`
      const initialChunkSeq = this.#getNextSeq(startCtx.sessionId, startCtx.windowId)
      const nativeConfig: NativeStartCaptureConfig = {
        sessionId: startCtx.sessionId,
        windowId: startCtx.windowId,
        apiKey: startCtx.apiKey,
        host: startCtx.host,
        initialChunkSeq,
        captureMode: options?.captureMode ?? 'mobile_wireframe',
        compression: options?.compression ?? 'deflate_raw',
        maskAllTextInputs: options?.maskAllTextInputs ?? options?.maskAllInputs ?? true,
        maskAllText: options?.maskAllText ?? false,
        maskAllImages: options?.maskAllImages ?? false,
        piiScrubber: options?.piiScrubber ?? true,
        flushIntervalMs: options?.flushIntervalMs ?? this.#defaultFlushIntervalMs,
        maxNodesPerFrame: options?.maxNodesPerFrame ?? DEFAULT_NATIVE_MAX_NODES,
        maxTreeDepth: options?.maxTreeDepth ?? DEFAULT_NATIVE_MAX_DEPTH,
        maxWalkBudgetMs: options?.maxWalkBudgetMs ?? DEFAULT_NATIVE_MAX_WALK_BUDGET_MS,
        throttleMs: options?.throttleMs ?? DEFAULT_NATIVE_THROTTLE_MS,
        maxSpoolBytes: options?.maxSpoolBytes ?? DEFAULT_NATIVE_MAX_SPOOL_BYTES,
        sdkVersion,
        ...(options?.uploadMode !== undefined ? { uploadMode: options.uploadMode } : {}),
      }

      const fatalSeqBefore = this.#fatalSeq
      const started = await this.#invokeNative(
        () => this.#module!.startCapture(nativeConfig),
        'start_capture_failed',
      )
      if (started === NATIVE_FAILED) {
        this.#detachEvents()
        this.#status = {
          ...this.#status,
          state: 'error',
          paused: false,
          reason: 'start_capture_failed',
        }
        return
      }
      if (!started) {
        if (!this.#disposed) {
          await this.#syncStatusFromNative()
        }
        if (this.#disposed || (!this.#status.active && this.#status.state !== 'paused')) {
          this.#detachEvents()
        }
        return
      }
      if (this.#fatalSeq !== fatalSeqBefore) return
      this.#autoPaused = false
      this.#nativeUpload = options?.uploadMode === 'native'
      const liveCtx = this.#context!
      this.#status = {
        ...this.#status,
        state: 'active',
        active: true,
        paused: false,
        reason: undefined,
        circuitBreakerTripped: false,
        consecutiveErrors: 0,
        sessionId: liveCtx.sessionId,
        windowId: liveCtx.windowId,
        captureMode: nativeConfig.captureMode,
      }
      if (this.#disposed) return
      if (liveCtx !== startCtx) {
        await this.#sendSessionContext(liveCtx)
      }
      await this.#drainNativeSpool()
    })
  }

  async stop(): Promise<void> {
    await this.#enqueueLifecycle(() => this.#stopIfRunning())
  }

  async pause(reason = 'manual'): Promise<void> {
    await this.#enqueueLifecycle(async () => {
      this.#autoPaused = false
      await this.#pauseInternal(reason)
    })
  }

  async resume(): Promise<void> {
    await this.#enqueueLifecycle(async () => {
      this.#autoPaused = false
      await this.#resumeInternal()
    })
  }

  async pauseForBackground(): Promise<void> {
    await this.#enqueueLifecycle(async () => {
      if (await this.#pauseInternal('background')) {
        this.#autoPaused = true
      }
    })
  }

  async resumeFromBackground(): Promise<void> {
    await this.#enqueueLifecycle(async () => {
      if (!this.#autoPaused) return
      this.#autoPaused = false
      await this.#resumeInternal()
    })
  }

  async flush(): Promise<void> {
    await this.#flushInternal(false)
  }

  isActive(): boolean {
    return this.#status.active
  }

  getStatus(): ReactNativeReplayStatus {
    return this.#status
  }

  async flushBeforeIdentityReset(_previousContext: ReplaySessionContext): Promise<void> {
    await this.#flushInternal(true)
  }

  updateSessionContext(context: ReplaySessionContext): void {
    this.#context = context
    this.#transport.setEndpoint(context.apiKey, context.host)
    if (!this.#module || this.#disposed) return
    if (this.#status.active || this.#status.state === 'paused') {
      this.#status = {
        ...this.#status,
        sessionId: context.sessionId,
        windowId: context.windowId,
      }
    }
    const sendContext = (): void => {
      if (this.#disposed || this.#context !== context) return
      void this.#sendSessionContext(context)
    }
    if (this.#seqHydrated || !this.#storage || !this.#seqStorageKey) {
      sendContext()
    } else {
      void this.#hydrateSeqStore().then(sendContext)
    }
  }

  setOnline(online: boolean): void {
    this.#transport.setOnline(online)
  }

  recordNavigation(route: string, prevRoute: string, navType: NativeNavType = 'push'): void {
    if (!this.#module || this.#disposed || !this.#status.active) return
    void this.#invokeNative(() => this.#module!.recordNavigation(route, prevRoute, navType))
  }

  recordCustomMarker(eventUuid: string, eventName: string): void {
    if (!this.#module || this.#disposed || !this.#status.active) return
    void this.#invokeNative(() => this.#module!.recordCustomMarker(eventUuid, eventName))
  }

  async setMaskRules(rules: Partial<NativeMaskRules>): Promise<void> {
    if (!this.#module || this.#disposed) return
    await this.#invokeNative(
      () =>
        this.#module!.setMaskRules({
          maskAllTextInputs: rules.maskAllTextInputs ?? true,
          maskAllText: rules.maskAllText ?? false,
          maskAllImages: rules.maskAllImages ?? false,
          piiScrubber: rules.piiScrubber ?? true,
          maskNativeIdPrefix: normalizeNativeIdPrefix(
            rules.maskNativeIdPrefix,
            RATATA_MASK_NATIVE_ID_PREFIX,
          ),
          unmaskNativeIdPrefix: normalizeNativeIdPrefix(
            rules.unmaskNativeIdPrefix,
            RATATA_UNMASK_NATIVE_ID_PREFIX,
          ),
        }),
      'set_mask_rules_failed',
    )
  }

  ackNativeSpoolChunk(chunkId: string): void {
    if (!this.#module) return
    void this.#invokeNative(() => this.#module!.ackSpoolChunk(chunkId), 'ack_spool_chunk_failed')
  }

  async shutdown(options?: { readonly discardSpool?: boolean }): Promise<void> {
    this.#disposed = true
    const discard = options?.discardSpool === true
    try {
      await this.#enqueueLifecycle(() => this.#stopIfRunning(discard))
    } finally {
      this.#transportDisposed = true
      this.#transport.dispose()
    }
  }

  #attachEvents(): void {
    if (this.#unsubscribeEvents) return
    this.#unsubscribeEvents = subscribeNativeReplayEvents(
      this.#module!,
      {
        onChunk: (chunk) => this.#ingestNativeChunk(chunk),
        onStatusChange: (snapshot) => this.#applyNativeStatus(snapshot),
        onError: (err) => this.#handleNativeError(err),
      },
      this.#env,
      this.#backend,
    )
  }

  #detachEvents(): void {
    this.#unsubscribeEvents?.()
    this.#unsubscribeEvents = undefined
  }

  #enqueueLifecycle(fn: () => Promise<void>): Promise<void> {
    const next = this.#lifecycleChain.then(fn)
    this.#lifecycleChain = next.catch(() => {})
    return next
  }

  #reportError(message: string, cause?: unknown): void {
    if (this.#transportDisposed) return
    try {
      void Promise.resolve(
        this.#onError?.(
          cause !== undefined
            ? { code: 'replay_error', message, cause }
            : { code: 'replay_error', message },
        ),
      ).catch(() => {})
    } catch {
      // ignore user onError failure
    }
  }

  async #invokeNative<T>(
    fn: () => T | Promise<T>,
    errorMessage?: string,
  ): Promise<T | typeof NATIVE_FAILED> {
    try {
      return await fn()
    } catch (cause) {
      if (errorMessage) this.#reportError(errorMessage, cause)
      return NATIVE_FAILED
    }
  }

  async #sendSessionContext(context: ReplaySessionContext): Promise<void> {
    const initialChunkSeq = this.#getNextSeq(context.sessionId, context.windowId)
    await this.#invokeNative(
      () =>
        this.#module!.setSessionContext({
          sessionId: context.sessionId,
          windowId: context.windowId,
          distinctId: context.distinctId,
          apiKey: context.apiKey,
          host: context.host,
          initialChunkSeq,
          identityEpoch: context.identityEpoch,
        }),
      'set_session_context_failed',
    )
  }

  async #flushInternal(isFinal: boolean): Promise<void> {
    if (!this.#module || this.#disposed) return
    await this.#invokeNative(() => this.#module!.flushChunks(isFinal), 'flush_chunks_failed')
    if (this.#disposed) return
    await this.#drainNativeSpool()
    if (this.#disposed) return
    await this.#transport.flush(true)
  }

  async #pauseInternal(reason: string): Promise<boolean | undefined> {
    if (this.#disposed || !this.#status.active) return
    const res = await this.#invokeNative(
      () => this.#module!.pauseCapture(reason),
      'pause_capture_failed',
    )
    if (res === NATIVE_FAILED || this.#disposed) return
    await this.#drainNativeSpool()
    if (this.#status.state === 'error') return
    this.#status = {
      ...this.#status,
      state: 'paused',
      active: false,
      paused: true,
      reason,
    }
    return true
  }

  async #resumeInternal(): Promise<void> {
    if (this.#disposed || this.#status.state !== 'paused' || this.#status.circuitBreakerTripped) {
      return
    }
    const res = await this.#invokeNative(
      () => this.#module!.resumeCapture(),
      'resume_capture_failed',
    )
    if (res === NATIVE_FAILED || this.getStatus().state === 'error') return
    this.#status = {
      ...this.#status,
      state: 'active',
      active: true,
      paused: false,
      reason: undefined,
    }
  }

  async #stopIfRunning(discard = false): Promise<void> {
    if (this.#status.active || this.#status.state === 'paused') {
      await this.#stopInternal(discard)
    } else {
      this.#detachEvents()
      if (discard) await this.#discardNativeSpool()
    }
  }

  async #stopInternal(discard = false): Promise<void> {
    try {
      if (discard) this.#detachEvents()
      await this.#invokeNative(() => this.#module!.stopCapture(!discard), 'stop_capture_failed')
      if (discard) {
        await this.#discardNativeSpool()
      } else {
        await this.#drainNativeSpool(true)
        await this.#transport.flush(true)
      }
    } finally {
      this.#detachEvents()
      this.#status = {
        ...this.#status,
        state: this.#status.state === 'error' ? 'error' : 'stopped',
        active: false,
        paused: false,
      }
    }
  }

  async #discardNativeSpool(): Promise<void> {
    if (!this.#module) return
    const seen = new Set<string>()
    for (let round = 0; round < MAX_DISCARD_DRAIN_ROUNDS; round++) {
      const chunks = await this.#invokeNative(
        () => this.#module!.drainSpool(DEFAULT_DRAIN_BATCH_SIZE),
        'drain_spool_failed',
      )
      if (!Array.isArray(chunks)) break
      let progressed = false
      for (const chunk of chunks) {
        const id = chunk?.chunkId
        if (typeof id !== 'string' || !id || seen.has(id)) continue
        seen.add(id)
        progressed = true
        await this.#invokeNative(() => this.#module!.ackSpoolChunk(id), 'ack_spool_chunk_failed')
      }
      if (!progressed) break
    }
  }

  #ingestNativeChunk(chunk: NativeSpooledChunk): void {
    if (this.#nativeUpload || !chunk || typeof chunk !== 'object') return
    const bytes = resolveChunkPayloadBytes(chunk)
    if (!bytes) {
      this.#reportError('invalid_native_chunk_payload')
      this.ackNativeSpoolChunk(chunk.chunkId)
      return
    }
    const validation = validateRtrpEnvelopeQuick(bytes)
    if (!validation.ok) {
      this.#reportError(validation.error)
      this.ackNativeSpoolChunk(chunk.chunkId)
      return
    }
    this.#advanceSeq(chunk.sessionId, chunk.windowId, chunk.chunkSeq + 1)
    this.#transport.enqueue({
      chunkId: chunk.chunkId,
      sessionId: chunk.sessionId,
      windowId: chunk.windowId,
      chunkSeq: chunk.chunkSeq,
      bytes,
    })
  }

  async #drainNativeSpool(allowWhenDisposed = false): Promise<void> {
    if (this.#nativeUpload) return
    await this.#hydrateSeqStore()
    if (!allowWhenDisposed && this.#disposed) return
    const chunks = await this.#invokeNative(
      () => this.#module!.drainSpool(DEFAULT_DRAIN_BATCH_SIZE),
      'drain_spool_failed',
    )
    if (!Array.isArray(chunks) || (!allowWhenDisposed && this.#disposed)) return
    for (const chunk of chunks) {
      this.#ingestNativeChunk(chunk)
    }
  }

  async #syncStatusFromNative(): Promise<void> {
    const snap = await this.#invokeNative(() => this.#module!.getStatus(), 'get_status_failed')
    this.#applyNativeStatus(snap)
  }

  #applyNativeStatus(snapshot: NativeReplayStatusSnapshot | typeof NATIVE_FAILED): void {
    if (!snapshot || typeof snapshot !== 'object') return
    this.#status = {
      available: snapshot.available,
      backend: this.#backend,
      state: snapshot.state,
      active: snapshot.active,
      paused: snapshot.paused,
      reason: snapshot.reason,
      sessionId: snapshot.sessionId ?? this.#context!.sessionId,
      windowId: snapshot.windowId ?? this.#context!.windowId,
      captureMode: snapshot.captureMode,
      platform: snapshot.platform,
      circuitBreakerTripped: snapshot.circuitBreakerTripped,
      consecutiveErrors: snapshot.consecutiveErrors,
      bufferedRecords: snapshot.bufferedRecords,
      spooledChunks: snapshot.spooledChunks,
      spooledBytes: snapshot.spooledBytes,
      lowRamMode: snapshot.lowRamMode,
      framesDropped: snapshot.framesDropped,
    }
  }

  #handleNativeError(err: NativeReplayErrorEvent): void {
    if (!err || typeof err !== 'object') return
    this.#reportError(err.code || err.message, err)
    if (err.fatal) {
      this.#fatalSeq += 1
      this.#status = {
        ...this.#status,
        state: 'error',
        active: false,
        paused: false,
        reason: err.code || err.message,
        circuitBreakerTripped: true,
        consecutiveErrors: err.consecutiveErrors,
      }
    }
  }

  #getNextSeq(sessionId: string, windowId: string): number {
    const key = `${sessionId}:${windowId}`
    const existing = this.#seqLru.get(key)
    if (existing !== undefined) {
      this.#seqLru.delete(key)
      this.#seqLru.set(key, existing)
      return existing
    }
    return 0
  }

  #advanceSeq(sessionId: string, windowId: string, nextSeq: number): void {
    const key = `${sessionId}:${windowId}`
    const prev = this.#seqLru.get(key) ?? 0
    const updated = Math.max(prev, clampU32(nextSeq))
    this.#seqLru.delete(key)
    this.#seqLru.set(key, updated)
    while (this.#seqLru.size > MAX_SEQ_LRU_ENTRIES) {
      const oldest = this.#seqLru.keys().next().value!
      this.#seqLru.delete(oldest)
    }
    this.#persistSeqStore()
  }

  async #hydrateSeqStore(): Promise<void> {
    if (!this.#storage || !this.#seqStorageKey) return
    if (!this.#seqHydrationPromise) {
      this.#seqHydrationPromise = this.#runSeqHydration()
    }
    await this.#seqHydrationPromise
  }

  async #runSeqHydration(): Promise<void> {
    let parsed: unknown
    try {
      await this.#storage!.ready?.()
      const raw = await Promise.resolve(this.#storage!.getItem(this.#seqStorageKey!))
      parsed = JSON.parse(raw as string)
    } catch {
      // ignore storage/parse failure
    }
    this.#seqHydrated = true
    if (!Array.isArray(parsed)) return
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'number'
      ) {
        const val = clampU32(entry[1])
        const prev = this.#seqLru.get(entry[0]) ?? 0
        this.#seqLru.delete(entry[0])
        this.#seqLru.set(entry[0], Math.max(prev, val))
      }
    }
    while (this.#seqLru.size > MAX_SEQ_LRU_ENTRIES) {
      const oldest = this.#seqLru.keys().next().value!
      this.#seqLru.delete(oldest)
    }
  }

  #persistSeqStore(): void {
    if (!this.#storage || !this.#seqStorageKey) return
    try {
      const serialized = JSON.stringify([...this.#seqLru.entries()])
      void Promise.resolve(this.#storage.setItem(this.#seqStorageKey, serialized)).catch(() => {})
    } catch {
      // ignore storage failure
    }
  }
}
