import type {
  AbortControllerCtor,
  AbortControllerLike,
  AbortSignalLike,
  CaptureOptions,
  CleanPropertyMap,
  Clock,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  GlobalRuntimeEnv,
  IngestBatch,
  IngestEvent,
  JsonValue,
  PropertyMap,
  QueuedEventEntry,
  RatataConfig,
  RatataSdkError,
  ReloadFeatureFlagsOptions,
  ReplayController,
  ReplaySessionContext,
  ReplayStartOptions,
  ReplayStatus,
  ResetOptions,
  Rng,
  SendBatchOptions,
  StorageAdapter,
  Transport,
  TransportBatchResult,
} from '@ratata/core'

export type {
  AbortControllerCtor,
  AbortControllerLike,
  AbortSignalLike,
  CaptureOptions,
  CleanPropertyMap,
  Clock,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  GlobalRuntimeEnv,
  IngestBatch,
  IngestEvent,
  JsonValue,
  PropertyMap,
  QueuedEventEntry,
  RatataConfig,
  RatataSdkError,
  ReloadFeatureFlagsOptions,
  ReplayController,
  ReplaySessionContext,
  ReplayStartOptions,
  ReplayStatus,
  ResetOptions,
  Rng,
  SendBatchOptions,
  StorageAdapter,
  Transport,
  TransportBatchResult,
}

export type BrowserOrientation =
  | 'portrait'
  | 'landscape_left'
  | 'portrait_upside_down'
  | 'landscape_right'

export interface BrowserContextSource {
  readonly hasDocument: boolean
  readonly href?: string
  readonly pathname?: string
  readonly host?: string
  readonly referrer?: string
  readonly innerWidth?: number
  readonly innerHeight?: number
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly userAgent?: string
}

export interface BrowserViewportSnapshot {
  readonly width: number
  readonly height: number
  readonly densityX100: number
  readonly orientation: BrowserOrientation
}

export type StorageTier = 'indexeddb' | 'localstorage' | 'memory'

export type StorageErrorReason =
  | 'quota'
  | 'security'
  | 'unavailable'
  | 'timeout'
  | 'missing'
  | 'unknown'

export interface StorageDemotionEvent {
  readonly from: StorageTier
  readonly to: StorageTier
  readonly reason: StorageErrorReason
}

export interface AsyncKeyValueBackend {
  open(): Promise<void>
  getAll(): Promise<ReadonlyArray<readonly [string, string]>>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
  close(): void
}

export interface SyncStorageLike {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface KeepaliveBudgetLike {
  readonly pendingBytes: number
  readonly limitBytes: number
  tryReserve(bytes: number): (() => void) | null
}

export type SendBeaconLike = (url: string, data: Blob | string | Uint8Array) => boolean

export type BinaryFetchInitLike = {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string | Uint8Array
  readonly keepalive?: boolean
  readonly signal?: AbortSignalLike
}

export type BinaryFetchLike = (
  url: string,
  init: BinaryFetchInitLike,
) => Promise<FetchResponseLike>

export interface UnloadFlushOptions {
  readonly isFinal: boolean
}

export interface UnloadReplaySource {
  flushSyncForUnload(options: {
    readonly isFinal: boolean
    readonly maxBytes: number
  }): ReadonlyArray<Uint8Array>
}

export interface UnloadFlushReport {
  readonly analytics: number
  readonly events: number
  readonly dropped: number
  readonly kept: number
  readonly replay: number
}

export interface LifecycleEventTarget {
  addEventListener(type: string, listener: (ev?: unknown) => void): void
  removeEventListener(type: string, listener: (ev?: unknown) => void): void
}

export interface DocumentLifecycleTarget extends LifecycleEventTarget {
  readonly visibilityState?: string
}

export interface BrowserRuntimeEnv extends GlobalRuntimeEnv {
  readonly window?: LifecycleEventTarget &
    GlobalRuntimeEnv & {
    readonly innerWidth?: number
    readonly innerHeight?: number
    readonly devicePixelRatio?: number
    readonly location?: { readonly href?: string; readonly pathname?: string; readonly host?: string }
    readonly screen?: {
      readonly width?: number
      readonly height?: number
      readonly orientation?: { readonly type?: string }
    }
    readonly indexedDB?: IDBFactory
    readonly localStorage?: SyncStorageLike
  }
  readonly document?: DocumentLifecycleTarget & { readonly referrer?: string }
  readonly navigator?: {
    readonly userAgent?: string
    readonly onLine?: boolean
    readonly locks?: Pick<LockManager, 'request'>
    readonly sendBeacon?: SendBeaconLike
  }
  readonly location?: { readonly href?: string; readonly pathname?: string; readonly host?: string }
  readonly screen?: {
    readonly width?: number
    readonly height?: number
    readonly orientation?: { readonly type?: string }
  }
  readonly indexedDB?: IDBFactory
  readonly localStorage?: SyncStorageLike
  readonly sendBeacon?: SendBeaconLike
}

export interface WebReplayMaskInputOptions {
  color: boolean
  date: boolean
  'datetime-local': boolean
  email: boolean
  month: boolean
  number: boolean
  range: boolean
  search: boolean
  tel: boolean
  text: boolean
  time: boolean
  url: boolean
  week: boolean
  textarea: boolean
  select: boolean
  password: boolean
}

export interface WebReplayStartOptions extends ReplayStartOptions {
  readonly maskInputOptions?: Partial<WebReplayMaskInputOptions>
  readonly blockSelector?: string
  readonly maskTextSelector?: string
  readonly maskInputFn?: (text: string, element?: unknown) => string
  readonly maskTextFn?: (text: string, element?: unknown) => string
  readonly checkoutEveryNms?: number
  readonly checkoutEveryNth?: number
  readonly flushIntervalMs?: number
  readonly maxChunkUncompressedBytes?: number
  readonly maxEventsPerChunk?: number
}

export interface WebReplayHandle extends ReplayController, UnloadReplaySource {
  flush(): Promise<void>
  setOnline(online: boolean): void
  shutdown(): Promise<void>
}

export interface WebReplayCreateDeps {
  readonly context?: ReplaySessionContext
  readonly options?: WebReplayStartOptions
  readonly apiKey?: string
  readonly persistence?: 'storage' | 'memory'
  readonly storagePrefix?: string
  readonly storage?: StorageAdapter
  readonly clock?: Clock
  readonly rng?: Rng
  readonly fetchFn?: BinaryFetchLike
  readonly budget?: KeepaliveBudgetLike
  readonly keepaliveBudget?: KeepaliveBudgetLike
  readonly env?: BrowserRuntimeEnv
  readonly browserEnv?: BrowserRuntimeEnv
  readonly viewportProvider?: () => BrowserViewportSnapshot
  readonly onError?: (error: RatataSdkError) => void
  readonly online?: boolean
}

export interface WebReplayModule {
  createWebReplayController(deps: WebReplayCreateDeps): WebReplayHandle
}

export type WebReplayLoader = () => Promise<WebReplayModule>

export interface WebResetOptions extends ResetOptions {
  readonly stopReplay?: boolean
}

export interface RatataWebConfig extends RatataConfig {
  readonly capturePageview?: boolean
  readonly capturePageleave?: boolean
  readonly keepalive?: boolean
  readonly idbOpenTimeoutMs?: number
  readonly replayLoader?: WebReplayLoader
  readonly browserEnv?: BrowserRuntimeEnv
  readonly keepaliveBudget?: KeepaliveBudgetLike
}
