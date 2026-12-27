import type {
  BrowserViewportSnapshot,
  Clock,
  RatataSdkError,
  ReplaySessionContext,
  ReplayStatus,
  WebReplayHandle,
  WebReplayStartOptions,
} from '../types.js'
import {
  type AsyncEncodeOptions,
  clampU32,
  type DrainChunkMeta,
  type EncodedWebChunk,
  WebReplayChunker,
} from './chunker.js'
import {
  type BuiltRrwebRecordOptions,
  buildRrwebRecordOptions,
  createSanitizeState,
  isLiveMaskedInput,
  type LiveNodeMatcher,
  resolveSanitizePolicy,
  type RrwebEventLike,
  type SanitizePolicy,
  type SanitizeState,
  sanitizeRrwebEvent,
  shouldMaskInputType,
} from './masking.js'
import type { ReplayIngestTransport } from './transport.js'

interface TypeMutationRecordLike {
  readonly target: unknown
  readonly oldValue: string | null
}

interface TypeMutationObserverLike {
  observe(
    target: unknown,
    options: {
      readonly subtree: true
      readonly attributes: true
      readonly attributeFilter: readonly string[]
      readonly attributeOldValue: true
    },
  ): void
  takeRecords?(): ReadonlyArray<TypeMutationRecordLike>
  disconnect(): void
}

export const DEFAULT_REPLAY_FLUSH_INTERVAL_MS = 10_000

export interface RrwebRecorderAdapter {
  start(options: BuiltRrwebRecordOptions): (() => void) | undefined
  takeFullSnapshot(isCheckout?: boolean): void
  getNode?(id: number): unknown
}

function matchLiveNode(node: unknown, selector: string): boolean {
  let matched = false
  if (node && typeof node === 'object') {
    const n = node as {
      readonly closest?: (s: string) => unknown
      readonly parentElement?: { readonly closest?: (s: string) => unknown } | null
    }
    const el = typeof n.closest === 'function' ? n : n.parentElement
    try {
      matched = (el as { readonly closest: (s: string) => unknown }).closest(selector) != null
    } catch {
      // ignore non-element nodes, invalid selectors, or detached node errors
    }
  }
  return matched
}

export interface ReplayChunkSeqStore {
  getNextSeq(sessionId: string, windowId: string, apiKey: string): number
  advanceSeq(sessionId: string, windowId: string, nextSeq: number, apiKey: string): void
}

export interface WebReplayControllerOptions {
  readonly context?: ReplaySessionContext
  readonly recorder: RrwebRecorderAdapter
  readonly transport: ReplayIngestTransport
  readonly clock: Clock
  readonly viewportProvider: () => BrowserViewportSnapshot
  readonly asyncEncodeOptions?: AsyncEncodeOptions
  readonly chunkSeqStore?: ReplayChunkSeqStore
  readonly onChunkEncoded?: (chunk: EncodedWebChunk) => void
  readonly onError?: (error: RatataSdkError) => void
}

export class WebReplayController implements WebReplayHandle {
  #context?: ReplaySessionContext
  #recorder: RrwebRecorderAdapter
  #transport: ReplayIngestTransport
  #clock: Clock
  #viewportProvider: () => BrowserViewportSnapshot
  #asyncEncodeOptions?: AsyncEncodeOptions
  #chunkSeqStore?: ReplayChunkSeqStore
  #seqBySession = new Map<string, number>()
  #onChunkEncoded?: (chunk: EncodedWebChunk) => void
  #onError?: (error: RatataSdkError) => void
  #policy!: SanitizePolicy
  #sanitizeState!: SanitizeState
  #stickyMaskedNodes!: WeakSet<object>
  #observedTypeRoots!: WeakSet<object>
  #typeObserver?: TypeMutationObserverLike
  #restoreAttachShadow?: () => void
  #liveMatcher?: LiveNodeMatcher
  #chunker?: WebReplayChunker
  #stopRecorder?: () => void
  #flushTimer: unknown
  #flushIntervalMs = DEFAULT_REPLAY_FLUSH_INTERVAL_MS
  #status: ReplayStatus = { state: 'idle', active: false }
  #flushChain: Promise<void> = Promise.resolve()
  #pausedForReset!: boolean
  #asyncInFlight = 0

  constructor(options: WebReplayControllerOptions) {
    this.#context = options.context
    this.#recorder = options.recorder
    this.#transport = options.transport
    this.#clock = options.clock
    this.#viewportProvider = options.viewportProvider
    this.#asyncEncodeOptions = options.asyncEncodeOptions
    this.#chunkSeqStore = options.chunkSeqStore
    this.#onChunkEncoded = options.onChunkEncoded
    this.#onError = options.onError
  }

  start(context: ReplaySessionContext, options?: WebReplayStartOptions): void {
    this.#context = context
    this.#transport.setEndpoint(context.apiKey, context.host)
    if (this.#status.active) return

    this.#pausedForReset = false
    this.#policy = resolveSanitizePolicy(options)
    this.#sanitizeState = createSanitizeState()
    this.#stickyMaskedNodes = new WeakSet<object>()
    this.#observedTypeRoots = new WeakSet<object>()
    const rawInterval = options?.flushIntervalMs
    this.#flushIntervalMs =
      typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 0
        ? Math.floor(rawInterval)
        : DEFAULT_REPLAY_FLUSH_INTERVAL_MS

    this.#chunker = new WebReplayChunker({
      sessionId: context.sessionId,
      windowId: context.windowId,
      initialChunkSeq: this.#readNextSeq(context.sessionId, context.windowId, context.apiKey),
      maxChunkUncompressedBytes: options?.maxChunkUncompressedBytes,
      maxEventsPerChunk: options?.maxEventsPerChunk,
    })

    const recOptions = buildRrwebRecordOptions(
      options,
      (rawEvent, isCheckout) => this.#onEmit(rawEvent, Boolean(isCheckout)),
      (cause) => {
        this.#onError?.({ code: 'replay_error', message: 'rrweb_record_error', cause })
      },
    )

    const getNode = this.#recorder.getNode
    this.#liveMatcher = getNode
      ? {
          isBlocked: (id) => matchLiveNode(getNode.call(this.#recorder, id), recOptions.blockSelector),
          isMasked: (id) =>
            matchLiveNode(getNode.call(this.#recorder, id), recOptions.maskTextSelector),
          isMaskedInput: (id) => {
            this.#flushTypeObserver()
            const node = getNode.call(this.#recorder, id)
            if (!node) return true
            if (this.#stickyMaskedNodes.has(node as object)) {
              this.#sanitizeState.maskedInputIds.add(id)
              return true
            }
            const masked = isLiveMaskedInput(node, this.#policy)
            if (masked && (node as { readonly isConnected?: unknown }).isConnected !== false) {
              this.#sanitizeState.maskedInputIds.add(id)
            }
            return masked
          },
        }
      : undefined

    this.#observeInputTypes()
    try {
      this.#stopRecorder = this.#recorder.start(recOptions)
    } catch (err) {
      this.#disconnectTypeObserver()
      throw err
    }
    this.#status = {
      state: 'active',
      active: true,
      sessionId: context.sessionId,
      windowId: context.windowId,
    }
    this.#schedulePeriodicFlush()
  }

  async stop(): Promise<void> {
    this.#clearFlushTimer()
    const stopFn = this.#stopRecorder
    this.#stopRecorder = undefined
    try {
      stopFn?.()
    } finally {
      this.#disconnectTypeObserver()
    }
    this.#status = { state: 'stopped', active: false }

    await this.#flushChain
    if (this.#chunker) {
      this.#enqueueChunks(this.#chunker.drainSync(this.#drainMeta(true), undefined, this.#onDrop))
    }
    await this.#transport.flush(true)
  }

  isActive(): boolean {
    return this.#status.active
  }

  getStatus(): ReplayStatus {
    return this.#status
  }

  flushBeforeIdentityReset(_previousContext: ReplaySessionContext): void | Promise<void> {
    const chunker = this.#chunker
    if (!chunker) return
    this.#pausedForReset = true
    if (this.#asyncInFlight > 0) {
      return this.#enqueueAsyncDrain(true)
    }
    this.#enqueueChunks(chunker.drainSync(this.#drainMeta(true), undefined, this.#onDrop))
  }

  updateSessionContext(context: ReplaySessionContext): void {
    const prev = this.#context
    const rotated =
      !prev || context.sessionId !== prev.sessionId || context.windowId !== prev.windowId
    this.#context = context
    this.#pausedForReset = false
    if (!rotated) return

    if (this.#chunker) {
      if (this.#asyncInFlight > 0) {
        void this.#enqueueAsyncDrain(true)
      } else {
        this.#enqueueChunks(
          this.#chunker.drainSync(this.#drainMeta(true), undefined, this.#onDrop),
        )
      }
      this.#chunker.rotateSession(
        context.sessionId,
        context.windowId,
        this.#readNextSeq(context.sessionId, context.windowId, context.apiKey),
      )
      this.#sanitizeState.maskedIds.clear()
      this.#sanitizeState.inputIds.clear()
      this.#sanitizeState.maskedSelectIds.clear()
      this.#sanitizeState.childrenByParent.clear()
      this.#sanitizeState.parentByChild.clear()
    }
    if (this.#status.active) {
      this.#status = {
        state: 'active',
        active: true,
        sessionId: context.sessionId,
        windowId: context.windowId,
      }
      this.#recorder.takeFullSnapshot(true)
    }
  }

  flush(): Promise<void> {
    return this.#enqueueAsyncDrain(false).then(() => this.#transport.flush(true))
  }

  flushSyncForUnload(options: {
    readonly isFinal: boolean
    readonly maxBytes: number
  }): ReadonlyArray<Uint8Array> {
    if (!this.#chunker) return []
    const chunks = this.#chunker.drainSync(
      this.#drainMeta(options.isFinal),
      options.maxBytes,
      this.#onDrop,
    )
    for (const c of chunks) this.#recordChunk(c)
    return chunks.map((c) => c.bytes)
  }

  setOnline(online: boolean): void {
    this.#transport.setOnline(online)
  }

  async shutdown(): Promise<void> {
    await this.stop()
    this.#transport.dispose()
  }

  #onEmit(rawEvent: RrwebEventLike, isCheckout: boolean): void {
    if (this.#pausedForReset) return
    this.#flushTypeObserver()
    this.#observeAddedShadowRoots(rawEvent)
    const clean = sanitizeRrwebEvent(rawEvent, this.#policy, this.#sanitizeState, this.#liveMatcher)
    const chunker = this.#chunker!
    if (chunker.shouldFlushBefore(isCheckout, clean.type)) {
      if (this.#asyncInFlight > 0) {
        void this.#enqueueAsyncDrain(false)
      } else {
        this.#enqueueChunks(chunker.drainSync(this.#drainMeta(false), undefined, this.#onDrop))
      }
    }
    if (chunker.push(clean)) {
      void this.#enqueueAsyncDrain(false)
    }
  }

  #drainMeta(isFinal: boolean): DrainChunkMeta {
    const vp = this.#viewportProvider()
    return {
      isFinal,
      viewportW: vp.width,
      viewportH: vp.height,
      densityX100: vp.densityX100,
      orientation: vp.orientation,
    }
  }

  #onDrop = (_ev: RrwebEventLike, reason: string): void => {
    this.#onError?.({ code: 'replay_error', message: reason })
  }

  #readNextSeq(sessionId: string, windowId: string, apiKey: string): number {
    const key = `${sessionId}:${windowId}`
    const local = this.#seqBySession.get(key) ?? 0
    const ext = this.#chunkSeqStore?.getNextSeq(sessionId, windowId, apiKey) ?? 0
    return Math.max(local, clampU32(ext))
  }

  #advanceSeq(sessionId: string, windowId: string, nextSeq: number, apiKey: string): void {
    const key = `${sessionId}:${windowId}`
    const next = Math.max(this.#seqBySession.get(key) ?? 0, clampU32(nextSeq))
    this.#seqBySession.set(key, next)
    this.#chunkSeqStore?.advanceSeq(sessionId, windowId, next, apiKey)
  }

  #recordChunk(chunk: EncodedWebChunk): void {
    this.#advanceSeq(chunk.sessionId, chunk.windowId, chunk.chunkSeq + 1, this.#context!.apiKey)
    this.#onChunkEncoded?.(chunk)
  }

  #enqueueChunks(chunks: ReadonlyArray<EncodedWebChunk>): void {
    for (const c of chunks) {
      this.#recordChunk(c)
      this.#transport.enqueue(c)
    }
  }

  #enqueueAsyncDrain(isFinal: boolean): Promise<void> {
    if (!this.#chunker) return this.#flushChain
    const drainPromise = this.#chunker.drainAsync(
      this.#drainMeta(isFinal),
      this.#asyncEncodeOptions,
      this.#onDrop,
    )
    this.#asyncInFlight += 1
    const next = Promise.all([this.#flushChain, drainPromise])
      .then(([, chunks]) => {
        this.#enqueueChunks(chunks)
      })
      .catch((cause) => {
        this.#onError?.({ code: 'replay_error', message: 'replay_encode_failed', cause })
      })
      .finally(() => {
        this.#asyncInFlight -= 1
      })
    this.#flushChain = next
    return next
  }

  #schedulePeriodicFlush(): void {
    if (this.#flushIntervalMs <= 0) return
    const tick = (): void => {
      this.#flushTimer = this.#clock.setTimeout(() => {
        void this.#enqueueAsyncDrain(false)
        tick()
      }, this.#flushIntervalMs)
    }
    tick()
  }

  #clearFlushTimer(): void {
    this.#clock.clearTimeout(this.#flushTimer)
    this.#flushTimer = undefined
  }

  #recordTypeMutations(records: ReadonlyArray<TypeMutationRecordLike>): void {
    for (const rec of records) {
      const el = rec.target as {
        readonly tagName?: unknown
        readonly getAttribute?: (name: string) => string | null
      } | null
      if (!el || typeof el.tagName !== 'string' || el.tagName.toLowerCase() !== 'input') continue
      const oldType = typeof rec.oldValue === 'string' ? rec.oldValue.toLowerCase() : 'text'
      const rawNew = el.getAttribute?.('type')
      const newType = typeof rawNew === 'string' ? rawNew.toLowerCase() : 'text'
      if (shouldMaskInputType(oldType, this.#policy) || shouldMaskInputType(newType, this.#policy)) {
        this.#stickyMaskedNodes.add(el)
      }
    }
  }

  #flushTypeObserver(): void {
    try {
      this.#recordTypeMutations(
        (
          this.#typeObserver as { readonly takeRecords: () => ReadonlyArray<TypeMutationRecordLike> }
        ).takeRecords(),
      )
    } catch {
      // ignore absent or hostile MutationObserver takeRecords errors
    }
  }

  #observeTypeRoot(root: unknown): void {
    const obs = this.#typeObserver
    if (!obs || !root || typeof root !== 'object' || this.#observedTypeRoots.has(root)) return
    try {
      obs.observe(root, {
        subtree: true,
        attributes: true,
        attributeFilter: ['type'],
        attributeOldValue: true,
      })
      this.#observedTypeRoots.add(root)
    } catch {
      return
    }
    try {
      for (const el of (
        root as { readonly querySelectorAll: (s: string) => Iterable<unknown> }
      ).querySelectorAll('*')) {
        this.#observeTypeRoot((el as { readonly shadowRoot?: unknown } | null)?.shadowRoot)
      }
    } catch {
      // ignore missing, non-iterable, or throwing querySelectorAll on mock roots
    }
  }

  #observeAddedShadowRoots(event: RrwebEventLike): void {
    const getNode = this.#recorder.getNode
    if (!getNode || event.type !== 3 || !event.data || typeof event.data !== 'object') return
    const data = event.data as { readonly source?: unknown; readonly adds?: unknown }
    if (data.source !== 0 || !Array.isArray(data.adds)) return
    for (const rawAdd of data.adds) {
      const node = (
        rawAdd as { readonly node?: { readonly id?: unknown; readonly isShadowHost?: unknown } } | null
      )?.node
      if (node?.isShadowHost === true && typeof node.id === 'number') {
        const host = getNode.call(this.#recorder, node.id) as
          | { readonly shadowRoot?: unknown }
          | null
          | undefined
        this.#observeTypeRoot(host?.shadowRoot)
      }
    }
  }

  #observeInputTypes(): void {
    try {
      const g = globalThis as {
        readonly MutationObserver?: new (
          cb: (records: ReadonlyArray<TypeMutationRecordLike>) => void,
        ) => TypeMutationObserverLike
        readonly document?: unknown
        readonly Element: {
          readonly prototype: {
            attachShadow?: (init: unknown) => unknown
          }
        }
      }
      if (typeof g.MutationObserver !== 'function' || !g.document) return
      this.#typeObserver = new g.MutationObserver((records) => {
        this.#recordTypeMutations(records)
      })
      this.#observeTypeRoot(g.document)
      const proto = g.Element.prototype
      const origAttach = proto.attachShadow
      if (typeof origAttach === 'function') {
        const observeRoot = (root: unknown): void => this.#observeTypeRoot(root)
        const wrapped = function (this: unknown, init: unknown): unknown {
          const sr = origAttach.call(this, init)
          observeRoot(sr)
          return sr
        }
        proto.attachShadow = wrapped
        this.#restoreAttachShadow = () => {
          if (proto.attachShadow === wrapped) proto.attachShadow = origAttach
        }
      }
    } catch {
      // ignore hostile MutationObserver, non-Node document, or frozen Element.prototype
    }
  }

  #disconnectTypeObserver(): void {
    const obs = this.#typeObserver
    this.#typeObserver = undefined
    const restore = this.#restoreAttachShadow
    this.#restoreAttachShadow = undefined
    try {
      ;(obs as TypeMutationObserverLike).disconnect()
    } catch {
      // ignore absent observer or disconnect errors
    }
    try {
      ;(restore as () => void)()
    } catch {
      // ignore absent restore or frozen Element.prototype errors
    }
  }
}
