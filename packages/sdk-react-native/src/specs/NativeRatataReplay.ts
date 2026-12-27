export const RATATA_REPLAY_MODULE_NAME = 'RatataReplay' as const

export type UnsafeObject = Readonly<Record<string, unknown>>

export type NativeReplayCaptureMode = 'mobile_wireframe' | 'mobile_wireframe_tiles'
export type NativeReplayCompression = 'deflate_raw' | 'zstd' | 'gzip' | 'none'
export type NativeReplayPlatform = 'rn_android' | 'rn_ios' | 'android' | 'ios'
export type NativeReplayState = 'idle' | 'active' | 'paused' | 'stopped' | 'error' | 'unavailable'
export type NativeReplayUploadMode = 'js' | 'native'
export type NativeNavType = 'push' | 'pop' | 'replace' | 'tab' | 'modal' | 'deep_link'

export interface NativeStartCaptureConfig extends UnsafeObject {
  readonly sessionId: string
  readonly windowId: string
  readonly apiKey: string
  readonly host: string
  readonly initialChunkSeq: number
  readonly captureMode: NativeReplayCaptureMode
  readonly compression: NativeReplayCompression
  readonly maskAllTextInputs: boolean
  readonly maskAllText: boolean
  readonly maskAllImages: boolean
  readonly piiScrubber: boolean
  readonly flushIntervalMs: number
  readonly maxNodesPerFrame: number
  readonly maxTreeDepth: number
  readonly maxWalkBudgetMs: number
  readonly throttleMs: number
  readonly maxSpoolBytes: number
  readonly sdkVersion: string
  readonly uploadMode?: NativeReplayUploadMode
}

export interface NativeSessionContext extends UnsafeObject {
  readonly sessionId: string
  readonly windowId: string
  readonly distinctId: string
  readonly apiKey: string
  readonly host: string
  readonly initialChunkSeq: number
  readonly identityEpoch: number
}

export interface NativeMaskRules extends UnsafeObject {
  readonly maskAllTextInputs: boolean
  readonly maskAllText: boolean
  readonly maskAllImages: boolean
  readonly piiScrubber: boolean
  readonly maskNativeIdPrefix: string
  readonly unmaskNativeIdPrefix: string
}

export interface NativeReplayStatusSnapshot {
  readonly available: boolean
  readonly state: NativeReplayState
  readonly active: boolean
  readonly paused: boolean
  readonly reason?: string
  readonly sessionId?: string | null
  readonly windowId?: string | null
  readonly captureMode: NativeReplayCaptureMode
  readonly platform: NativeReplayPlatform
  readonly circuitBreakerTripped: boolean
  readonly consecutiveErrors: number
  readonly bufferedRecords: number
  readonly spooledChunks: number
  readonly spooledBytes: number
  readonly lowRamMode: boolean
  readonly framesDropped: number
}

export interface NativeSpooledChunk {
  readonly chunkId: string
  readonly sessionId: string
  readonly windowId: string
  readonly chunkSeq: number
  readonly byteLength: number
  readonly hasFullSnapshot: boolean
  readonly isFinal: boolean
  readonly payloadBase64?: string
  readonly payloadBytes?: Uint8Array
}

export interface NativeReplayErrorEvent {
  readonly code: string
  readonly message: string
  readonly fatal: boolean
  readonly consecutiveErrors: number
}

export interface NativeEventSubscriptionLike {
  remove(): void
}

export interface NativeReplaySpec {
  isAvailable(): boolean
  getStatus(): NativeReplayStatusSnapshot | Promise<NativeReplayStatusSnapshot>
  startCapture(config: NativeStartCaptureConfig): Promise<boolean>
  stopCapture(isFinal: boolean): Promise<boolean>
  pauseCapture(reason: string): Promise<void>
  resumeCapture(): Promise<void>
  setSessionContext(ctx: NativeSessionContext): Promise<void>
  setMaskRules(rules: NativeMaskRules): Promise<void>
  flushChunks(isFinal: boolean): Promise<number>
  drainSpool(maxChunks: number): Promise<ReadonlyArray<NativeSpooledChunk>>
  ackSpoolChunk(chunkId: string): Promise<boolean>
  recordNavigation(route: string, prevRoute: string, navType: string): void | Promise<void>
  recordCustomMarker(eventUuid: string, eventName: string): void | Promise<void>
  addListener(
    eventName: string,
    listener?: (payload: unknown) => void,
  ): void | NativeEventSubscriptionLike
  removeListeners(count: number): void
}

export type Spec = NativeReplaySpec
