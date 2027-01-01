export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export interface JsonObject {
  readonly [key: string]: JsonValue
}
export type JsonArray = ReadonlyArray<JsonValue>

/** Event, person, or group property map (undefined entries are omitted on serialization). */
export type PropertyMap = Record<string, JsonValue | undefined>
export type CleanPropertyMap = Record<string, JsonValue>

/** Feature flag value matching crates/ratata-core FlagValue (untagged bool | string). */
export type FlagValue = boolean | string

/** Single event item inside POST /api/v1/batch (docs/protocol.md §2.2). */
export interface IngestEvent {
  readonly uuid: string
  readonly event: string
  readonly distinct_id: string
  readonly timestamp: string
  readonly seq: number
  readonly properties: CleanPropertyMap
}

/** Envelope for POST /api/v1/batch (docs/protocol.md §2.2). */
export interface IngestBatch {
  readonly api_key: string
  readonly sent_at: string
  readonly batch: ReadonlyArray<IngestEvent>
}

/** Response for POST /api/v1/batch (HTTP 202 Accepted). */
export interface IngestResponse {
  readonly accepted: number
  readonly deduplicated: number
  readonly warnings: ReadonlyArray<string>
}

/** Request for POST /api/v1/flags/evaluate (docs/protocol.md §3.1). */
export interface FlagsEvaluateRequest {
  readonly api_key: string
  readonly distinct_id: string
  readonly anon_distinct_id?: string
  readonly groups: Readonly<Record<string, string>>
  readonly person_properties: CleanPropertyMap
  readonly group_properties: Readonly<Record<string, CleanPropertyMap>>
  readonly only_evaluate_flags?: ReadonlyArray<string>
}

/** Response for POST /api/v1/flags/evaluate (docs/protocol.md §3.1). */
export interface FlagsEvaluateResponse {
  readonly flags: Readonly<Record<string, FlagValue>>
  readonly payloads: Readonly<Record<string, JsonValue>>
  readonly errors_while_computing_flags: boolean
  readonly request_id: string
}

export type RatataErrorCode =
  | 'not_initialized'
  | 'invalid_event_name'
  | 'invalid_screen_name'
  | 'illegal_distinct_id'
  | 'reidentify_without_reset'
  | 'invalid_group'
  | 'max_group_types_exceeded'
  | 'event_too_large'
  | 'queue_evicted'
  | 'permanent_drop'
  | 'retry_exhausted_paused'
  | 'storage_error'
  | 'flag_fetch_failed'
  | 'listener_error'
  | 'replay_error'
  | 'replay_flush_failed'

export interface RatataSdkError {
  readonly code: RatataErrorCode
  readonly message: string
  readonly status?: number
  readonly cause?: unknown
}

export interface Clock {
  now(): number
  setTimeout(fn: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface Rng {
  /** Uniform float in [0, 1). */
  nextFloat(): number
  /** Fill target Uint8Array with random bytes. */
  fillBytes(target: Uint8Array): void
}

export interface AbortSignalLike {
  readonly aborted: boolean
}

export interface AbortControllerLike {
  readonly signal: AbortSignalLike
  abort(): void
}

export interface AbortControllerCtor {
  new (): AbortControllerLike
}

export interface FetchHeadersLike {
  get(name: string): string | null
  forEach?(callback: (value: string, key: string) => void): void
}

export interface FetchResponseLike {
  readonly ok: boolean
  readonly status: number
  readonly headers?: FetchHeadersLike
  json(): Promise<unknown>
}

export interface FetchInitLike {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string
  readonly signal?: AbortSignalLike
  readonly keepalive?: boolean
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>

export interface GlobalRuntimeEnv {
  readonly Date?: { now(): number }
  readonly setTimeout?: (fn: () => void, delayMs: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
  readonly crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array }
  readonly Math?: { random(): number }
  readonly fetch?: FetchLike
  readonly AbortController?: AbortControllerCtor
}

export interface StorageAdapter {
  getItem(key: string): string | null | Promise<string | null>
  setItem(key: string, value: string): void | Promise<void>
  removeItem(key: string): void | Promise<void>
  clear?(): void | Promise<void>
  ready?(): Promise<void>
  /** Shared stores persist individual events so one writer cannot replace another writer's queue. */
  readonly eventStore?: {
    load(): ReadonlyArray<IngestEvent>
    refresh(): Promise<ReadonlyArray<IngestEvent> | undefined>
    withLock?(drain: () => Promise<void>): Promise<void>
    put(event: IngestEvent): void
    remove(uuid: string): void
  }
}

export interface StorageKeys {
  readonly stateKey: string
  readonly queueKey: string
}

export interface QueuedEventEntry {
  readonly entryId: number
  readonly event: IngestEvent
  readonly byteSize: number
}

export interface SendBatchOptions {
  readonly keepalive?: boolean
}

export interface TransportBatchResult {
  readonly ok: boolean
  readonly status?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly retryAfterMs?: number
  readonly body?: IngestResponse
  readonly error?: unknown
}

export interface TransportFlagsResult {
  readonly ok: boolean
  readonly status?: number
  readonly body?: FlagsEvaluateResponse
  readonly error?: unknown
}

export interface Transport {
  sendBatch(batch: IngestBatch, options?: SendBatchOptions): Promise<TransportBatchResult>
  evaluateFlags(request: FlagsEvaluateRequest): Promise<TransportFlagsResult>
}

export type ReplayLifecycleState =
  | 'idle'
  | 'starting'
  | 'active'
  | 'paused'
  | 'stopped'
  | 'unavailable'
  | 'error'

export interface ReplayStatus {
  readonly state: ReplayLifecycleState
  readonly active: boolean
  readonly reason?: string
  readonly sessionId?: string
  readonly windowId?: string
}

export interface ReplaySessionContext {
  readonly apiKey: string
  readonly host: string
  readonly sessionId: string
  readonly windowId: string
  readonly distinctId: string
  readonly identityEpoch: number
}

export interface ReplayStartOptions {
  readonly maskAllInputs?: boolean
  readonly maskAllText?: boolean
  readonly maskAllImages?: boolean
  readonly captureMode?: 'web_rrweb_ndjson' | 'mobile_wireframe' | 'mobile_wireframe_tiles'
  readonly [key: string]: unknown
}

export interface ReplayController {
  start(context: ReplaySessionContext, options?: ReplayStartOptions): void | Promise<void>
  stop(): void | Promise<void>
  isActive(): boolean
  getStatus(): ReplayStatus
  flushBeforeIdentityReset(previousContext: ReplaySessionContext): void | Promise<void>
  updateSessionContext?(context: ReplaySessionContext): void
}

export interface CaptureOptions {
  readonly timestamp?: Date | number | string
  readonly uuid?: string
  readonly sendInstantly?: boolean
  readonly $set?: PropertyMap
  readonly $set_once?: PropertyMap
  readonly groups?: Readonly<Record<string, string>>
}

export interface FeatureFlagOptions {
  /** Override config.sendFeatureFlagEvents (default true). */
  readonly sendEvent?: boolean
  /** Fallback boolean returned by isFeatureEnabled when the flag is absent or not yet loaded. */
  readonly defaultValue?: boolean
}

export interface ReloadFeatureFlagsOptions {
  readonly onlyEvaluateFlags?: ReadonlyArray<string>
}

export interface FeatureFlagsCallbackContext {
  readonly errorsLoading: boolean
  readonly requestId?: string
}

export type FeatureFlagsCallback = (
  flags: ReadonlyArray<string>,
  variants: Readonly<Record<string, FlagValue>>,
  context: FeatureFlagsCallbackContext,
) => void

export interface ResetOptions {
  /** Rotate $device_id too (default false). */
  readonly resetDeviceId?: boolean
  /** Trigger flag reload for the new anonymous user (default true when preloadFeatureFlags is true). */
  readonly reloadFlags?: boolean
}

export interface FlushOptions {
  /** Bypass exponential backoff timer and retry pause (still respects online === false). */
  readonly ignoreBackoff?: boolean
}

export interface BootstrapConfig {
  readonly distinctId?: string
  readonly isIdentified?: boolean
  readonly featureFlags?: Readonly<Record<string, FlagValue>>
  readonly featureFlagPayloads?: Readonly<Record<string, JsonValue>>
}

export interface RatataConfig {
  readonly host?: string
  readonly flushAt?: number
  readonly flushIntervalMs?: number
  readonly maxBatchSize?: number
  readonly maxBatchBytes?: number
  readonly maxQueueEvents?: number
  /** Alias for `maxQueueEvents` (`maxQueueEvents` takes precedence when both are set). */
  readonly maxQueueSize?: number
  readonly maxQueueBytes?: number
  readonly sessionIdleTimeoutMs?: number
  readonly sessionMaxDurationMs?: number
  readonly retryBaseDelayMs?: number
  readonly retryMaxDelayMs?: number
  readonly maxRetryAfterMs?: number
  readonly retryMaxAttempts?: number
  readonly retryJitterRatio?: number
  readonly requestTimeoutMs?: number
  readonly flagReloadDebounceMs?: number
  readonly preloadFeatureFlags?: boolean
  readonly sendFeatureFlagEvents?: boolean
  readonly persistence?: 'storage' | 'memory'
  readonly storage?: StorageAdapter
  readonly storagePrefix?: string
  readonly transport?: Transport
  readonly replayController?: ReplayController
  readonly contextProvider?: () => PropertyMap
  readonly clock?: Clock
  readonly rng?: Rng
  readonly runtimeEnv?: GlobalRuntimeEnv
  readonly bootstrap?: BootstrapConfig
  readonly defaultProperties?: PropertyMap
  readonly sdkName?: string
  readonly sdkVersion?: string
  readonly online?: boolean
  readonly onError?: (error: RatataSdkError) => void
}
