import { record } from '@rrweb/record'
import type {
  BinaryFetchLike,
  BrowserViewportSnapshot,
  Clock,
  Rng,
  StorageAdapter,
  SyncStorageLike,
  WebReplayCreateDeps,
  WebReplayHandle,
} from '../types.js'
import { clampU32 } from './chunker.js'
import {
  WebReplayController,
  type ReplayChunkSeqStore,
  type RrwebRecorderAdapter,
} from './controller.js'
import { ReplayIngestTransport } from './transport.js'

export {
  buildWebRtrpHeader,
  clampU16,
  clampU32,
  compressWithCompressionStream,
  DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_EVENTS_PER_CHUNK,
  encodeEventsWithSplittingAsync,
  encodeEventsWithSplittingSync,
  encodeRtrpEnvelopeWithGzip,
  encodeWebChunkAsync,
  encodeWebChunkSync,
  serializeEventsToNdjsonLines,
  WEB_REPLAY_SDK_VER,
  WebReplayChunker,
  type AsyncEncodeOptions,
  type CompressionStreamCtor,
  type DrainChunkMeta,
  type EncodedWebChunk,
  type WebChunkMeta,
  type WebReplayChunkerOptions,
} from './chunker.js'
export {
  DEFAULT_REPLAY_FLUSH_INTERVAL_MS,
  WebReplayController,
  type ReplayChunkSeqStore,
  type RrwebRecorderAdapter,
  type WebReplayControllerOptions,
} from './controller.js'
export {
  ALL_MASKED_INPUT_OPTIONS,
  buildRrwebRecordOptions,
  createSanitizeState,
  DEFAULT_BLOCK_CLASS,
  DEFAULT_BLOCK_SELECTOR,
  DEFAULT_CHECKOUT_EVERY_NMS,
  DEFAULT_CHECKOUT_EVERY_NTH,
  DEFAULT_MASK_TEXT_CLASS,
  DEFAULT_MASK_TEXT_SELECTOR,
  defaultMaskInputFn,
  defaultMaskTextFn,
  isLiveMaskedInput,
  MASKED_PLACEHOLDER,
  mergeSelectors,
  resolveSanitizePolicy,
  sanitizeLoneSurrogates,
  sanitizeRrwebEvent,
  shouldMaskInputType,
  type BuiltRrwebRecordOptions,
  type LiveNodeMatcher,
  type RrwebEventLike,
  type RrwebNodeLike,
  type SanitizePolicy,
  type SanitizeState,
} from './masking.js'
export {
  computeReplayRetryDelayMs,
  DEFAULT_MAX_QUEUED_BYTES,
  DEFAULT_MAX_QUEUED_CHUNKS,
  DEFAULT_REPLAY_MAX_RETRY_AFTER_MS,
  DEFAULT_REPLAY_REQUEST_TIMEOUT_MS,
  parseReplayRetryAfterMs,
  ReplayIngestTransport,
  RTRP_CONTENT_TYPE,
  type ReplayIngestTransportOptions,
} from './transport.js'

export function readBrowserViewport(
  env: WebReplayCreateDeps['browserEnv'] = globalThis as unknown as WebReplayCreateDeps['browserEnv'],
): BrowserViewportSnapshot {
  const win = env!.window
  const w = typeof win?.innerWidth === 'number' && Number.isFinite(win.innerWidth) ? win.innerWidth : 0
  const h = typeof win?.innerHeight === 'number' && Number.isFinite(win.innerHeight) ? win.innerHeight : 0
  const dpr =
    typeof win?.devicePixelRatio === 'number' && Number.isFinite(win.devicePixelRatio) && win.devicePixelRatio > 0
      ? win.devicePixelRatio
      : 1
  const ot = (env!.screen ?? win?.screen)?.orientation?.type
  const orientation =
    ot === 'portrait-primary'
      ? 'portrait'
      : ot === 'landscape-primary'
        ? 'landscape_left'
        : ot === 'landscape-secondary'
          ? 'landscape_right'
          : ot === 'portrait-secondary'
            ? 'portrait_upside_down'
            : w > h
              ? 'landscape_left'
              : 'portrait'
  return {
    width: Math.max(0, Math.round(w)),
    height: Math.max(0, Math.round(h)),
    densityX100: Math.max(1, Math.round(dpr * 100)),
    orientation,
  }
}

export interface RrwebRecordFn {
  (options: Record<string, unknown>): (() => void) | undefined
  takeFullSnapshot(isCheckout?: boolean): void
  readonly mirror?: { readonly getNode: (id: number) => unknown }
}

export function createRrwebRecorderAdapter(
  recordFn: RrwebRecordFn = record as unknown as RrwebRecordFn,
): RrwebRecorderAdapter {
  return {
    start(options) {
      return recordFn(options as unknown as Record<string, unknown>)
    },
    takeFullSnapshot(isCheckout?: boolean) {
      recordFn.takeFullSnapshot(isCheckout)
    },
    getNode(id: number) {
      return recordFn.mirror?.getNode(id)
    },
  }
}

function resolveReplayFetch(
  deps: WebReplayCreateDeps,
  env: WebReplayCreateDeps['browserEnv'],
): BinaryFetchLike | undefined {
  if (deps.fetchFn) return deps.fetchFn
  const win = env?.window as { readonly fetch?: unknown } | undefined
  const raw = (env?.fetch ?? win?.fetch) as ((...args: unknown[]) => unknown) | undefined
  if (typeof raw === 'function') {
    const receiver =
      win?.fetch === (raw as unknown)
        ? win
        : (raw as unknown) === (globalThis as { readonly fetch?: unknown }).fetch
          ? globalThis
          : env
    return raw.bind(receiver) as unknown as BinaryFetchLike
  }
  return typeof globalThis.fetch === 'function'
    ? (globalThis.fetch.bind(globalThis) as unknown as BinaryFetchLike)
    : undefined
}

function resolveReplayClock(env: WebReplayCreateDeps['browserEnv']): Clock {
  const src = (env ?? globalThis) as {
    readonly Date?: { now(): number }
    readonly setTimeout?: (fn: () => void, ms: number) => unknown
    readonly clearTimeout?: (handle: unknown) => void
    readonly window?: {
      readonly setTimeout?: (fn: () => void, ms: number) => unknown
      readonly clearTimeout?: (handle: unknown) => void
    }
  }
  const g = globalThis as Record<string, unknown>
  const bind = (k: 'setTimeout' | 'clearTimeout') => {
    const f = src[k] ?? src.window?.[k]
    return f?.bind(src.window?.[k] === f ? src.window : f === g[k] ? g : src)
  }
  return {
    now: () => (src.Date ?? Date).now(),
    setTimeout: (fn, delayMs) => (bind('setTimeout') as ((fn: () => void, ms: number) => unknown) | undefined)?.(fn, delayMs),
    clearTimeout: (handle) => {
      ;(bind('clearTimeout') as ((h: unknown) => void) | undefined)?.(handle)
    },
  }
}

function resolveReplayRng(env: WebReplayCreateDeps['browserEnv']): Pick<Rng, 'nextFloat'> {
  const src = (env ?? globalThis) as {
    readonly Math?: { random(): number }
  }
  return {
    nextFloat: () => (src.Math ?? Math).random(),
  }
}

export const MAX_PERSISTED_REPLAY_SEQ_ENTRIES = 16
const CLIENT_SEQ_MAPS = new WeakMap<object, Map<string, number>>()

function resolveLocalStorage(env: WebReplayCreateDeps['browserEnv']): SyncStorageLike | undefined {
  const src = env ?? (globalThis as unknown as NonNullable<WebReplayCreateDeps['browserEnv']>)
  try {
    const ls = src.localStorage ?? (src.window as { readonly localStorage?: SyncStorageLike }).localStorage
    if (
      typeof (ls as SyncStorageLike).getItem === 'function' &&
      typeof (ls as SyncStorageLike).setItem === 'function'
    ) {
      return ls
    }
  } catch {
    // ignore SecurityError / throwing localStorage getter
  }
  return undefined
}

function readRawSync(
  backend: Pick<StorageAdapter, 'getItem'> | undefined,
  storageKey: string,
): string | undefined {
  let out: string | undefined
  try {
    const val = backend!.getItem(storageKey)
    if (typeof val === 'string') out = val
    else void Promise.resolve(val).catch(() => {})
  } catch {
    // ignore absent or throwing storage
  }
  return out
}

function setBoundedSeq(map: Map<string, number>, key: string, seq: number): number {
  const merged = Math.max(map.get(key) ?? 0, seq)
  map.delete(key)
  map.set(key, merged)
  if (map.size > MAX_PERSISTED_REPLAY_SEQ_ENTRIES) {
    map.delete(map.keys().next().value!)
  }
  return merged
}

function parsePersistedSeqEntries(raw: string | undefined): Map<string, number> {
  const out = new Map<string, number>()
  try {
    const parsed: unknown = JSON.parse(raw!)
    for (const item of parsed as Iterable<unknown>) {
      if (Array.isArray(item) && typeof item[0] === 'string') {
        const seq = clampU32(item[1] as number)
        if (seq > 0) setBoundedSeq(out, item[0], seq)
      }
    }
  } catch {
    // ignore absent or corrupt JSON
  }
  return out
}

function persistSeqEntry(
  backend: Pick<StorageAdapter, 'getItem' | 'setItem'> | undefined,
  storageKey: string,
  entryKey: string,
  nextSeq: number,
): void {
  try {
    const map = parsePersistedSeqEntries(readRawSync(backend, storageKey))
    setBoundedSeq(map, entryKey, nextSeq)
    void Promise.resolve(
      backend!.setItem(storageKey, JSON.stringify([...map.entries()])),
    ).catch(() => {})
  } catch {
    // ignore absent, full, or hostile storage
  }
}

function createReplayChunkSeqStore(
  deps: WebReplayCreateDeps,
  env: WebReplayCreateDeps['browserEnv'],
): ReplayChunkSeqStore {
  let mem = CLIENT_SEQ_MAPS.get(deps)
  if (!mem) {
    mem = new Map<string, number>()
    CLIENT_SEQ_MAPS.set(deps, mem)
  }
  const persist = deps.persistence !== 'memory'
  const adapter = persist ? deps.storage : undefined
  const ls = persist && (!adapter || 'tier' in adapter) ? resolveLocalStorage(env) : undefined
  const storageKeyFor = (apiKey: string): string =>
    `${deps.storagePrefix ?? 'ratata'}:${deps.apiKey || apiKey}:replay_seq`

  return {
    getNextSeq(sessionId, windowId, apiKey) {
      const entryKey = `${sessionId}:${windowId}`
      const sk = storageKeyFor(apiKey)
      return Math.max(
        mem.get(entryKey) ?? 0,
        parsePersistedSeqEntries(readRawSync(adapter, sk)).get(entryKey) ?? 0,
        parsePersistedSeqEntries(readRawSync(ls, sk)).get(entryKey) ?? 0,
      )
    },
    advanceSeq(sessionId, windowId, nextSeq, apiKey) {
      const entryKey = `${sessionId}:${windowId}`
      const merged = setBoundedSeq(mem, entryKey, nextSeq)
      const sk = storageKeyFor(apiKey)
      persistSeqEntry(adapter, sk, entryKey, merged)
      persistSeqEntry(ls, sk, entryKey, merged)
    },
  }
}

export function createWebReplayController(deps: WebReplayCreateDeps): WebReplayHandle {
  const env = deps.browserEnv ?? deps.env
  const clock = deps.clock ?? resolveReplayClock(env)
  const rng = deps.rng ?? resolveReplayRng(env)
  const fetchFn = resolveReplayFetch(deps, env)

  const transport = new ReplayIngestTransport({
    fetchFn,
    clock,
    rng,
    online: deps.online,
    onError: deps.onError,
  })

  return new WebReplayController({
    recorder: createRrwebRecorderAdapter(),
    transport,
    clock,
    viewportProvider: deps.viewportProvider ?? (() => readBrowserViewport(env)),
    chunkSeqStore: createReplayChunkSeqStore(deps, env),
    onError: deps.onError,
  })
}
