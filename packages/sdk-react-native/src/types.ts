import type {
  AbortControllerCtor,
  AbortControllerLike,
  AbortSignalLike,
  BootstrapConfig,
  CaptureOptions,
  CleanPropertyMap,
  Clock,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FeatureFlagsCallbackContext,
  FetchHeadersLike,
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  FlagsEvaluateRequest,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  GlobalRuntimeEnv,
  IngestBatch,
  IngestEvent,
  IngestResponse,
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  PropertyMap,
  QueuedEventEntry,
  RatataConfig,
  RatataErrorCode,
  RatataSdkError,
  ReloadFeatureFlagsOptions,
  ReplayController,
  ReplayLifecycleState,
  ReplaySessionContext,
  ReplayStartOptions,
  ReplayStatus,
  ResetOptions,
  Rng,
  SendBatchOptions,
  StorageAdapter,
  StorageKeys,
  Transport,
  TransportBatchResult,
  TransportFlagsResult,
} from '@ratata/core'
import type {
  NativeEventSubscriptionLike,
  NativeMaskRules,
  NativeNavType,
  NativeReplayCaptureMode,
  NativeReplayCompression,
  NativeReplayErrorEvent,
  NativeReplayPlatform,
  NativeReplaySpec,
  NativeReplayState,
  NativeReplayStatusSnapshot,
  NativeReplayUploadMode,
  NativeSessionContext,
  NativeSpooledChunk,
  NativeStartCaptureConfig,
  UnsafeObject,
} from './specs/NativeRatataReplay.js'

export type {
  AbortControllerCtor,
  AbortControllerLike,
  AbortSignalLike,
  BootstrapConfig,
  CaptureOptions,
  CleanPropertyMap,
  Clock,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FeatureFlagsCallbackContext,
  FetchHeadersLike,
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  FlagsEvaluateRequest,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  GlobalRuntimeEnv,
  IngestBatch,
  IngestEvent,
  IngestResponse,
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  NativeEventSubscriptionLike,
  NativeMaskRules,
  NativeNavType,
  NativeReplayCaptureMode,
  NativeReplayCompression,
  NativeReplayErrorEvent,
  NativeReplayPlatform,
  NativeReplaySpec,
  NativeReplayState,
  NativeReplayStatusSnapshot,
  NativeReplayUploadMode,
  NativeSessionContext,
  NativeSpooledChunk,
  NativeStartCaptureConfig,
  PropertyMap,
  QueuedEventEntry,
  RatataConfig,
  RatataErrorCode,
  RatataSdkError,
  ReloadFeatureFlagsOptions,
  ReplayController,
  ReplayLifecycleState,
  ReplaySessionContext,
  ReplayStartOptions,
  ReplayStatus,
  ResetOptions,
  Rng,
  SendBatchOptions,
  StorageAdapter,
  StorageKeys,
  Transport,
  TransportBatchResult,
  TransportFlagsResult,
  UnsafeObject,
}

export type ReactNativeStorageTier = 'mmkv' | 'expo-file-system' | 'async-storage' | 'memory'

export type NativeReplayBackend =
  | 'explicit'
  | 'expo_module'
  | 'turbo_module'
  | 'legacy_native_module'
  | 'none'

export interface ReactNativeReplayStatus extends ReplayStatus {
  readonly available: boolean
  readonly backend: NativeReplayBackend
  readonly paused?: boolean
  readonly captureMode?: NativeReplayCaptureMode
  readonly platform?: NativeReplayPlatform
  readonly circuitBreakerTripped?: boolean
  readonly consecutiveErrors?: number
  readonly bufferedRecords?: number
  readonly spooledChunks?: number
  readonly spooledBytes?: number
  readonly lowRamMode?: boolean
  readonly framesDropped?: number
}

export interface BinaryFetchInitLike {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: Uint8Array
  readonly signal?: AbortSignalLike
}

export type BinaryFetchLike = (
  url: string,
  init: BinaryFetchInitLike,
) => Promise<FetchResponseLike>

export interface MmkvLike {
  getString(key: string): string | undefined
  set(key: string, value: string): void
  delete?(key: string): void
  remove?(key: string): void
  getAllKeys?(): ReadonlyArray<string>
}

export interface ExpoFileInfoLike {
  readonly exists: boolean
  readonly isDirectory?: boolean
}

export interface ExpoFileSystemLike {
  readonly documentDirectory?: string | null
  readonly cacheDirectory?: string | null
  getInfoAsync?(uri: string): Promise<ExpoFileInfoLike>
  makeDirectoryAsync(uri: string, options?: { readonly intermediates?: boolean }): Promise<void>
  readAsStringAsync(uri: string): Promise<string>
  writeAsStringAsync(uri: string, contents: string): Promise<void>
  moveAsync(options: { readonly from: string; readonly to: string }): Promise<void>
  deleteAsync(uri: string, options?: { readonly idempotent?: boolean }): Promise<void>
  readDirectoryAsync?(uri: string): Promise<ReadonlyArray<string>>
}

export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
  getAllKeys?(): Promise<ReadonlyArray<string>>
  multiGet?(
    keys: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<readonly [string, string | null]>>
}

export type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension'

export type UnsubscribeLike = NativeEventSubscriptionLike | (() => void)

export interface AppStateLike {
  readonly currentState?: AppStateStatus
  addEventListener(
    type: 'change',
    listener: (nextState: AppStateStatus) => void,
  ): UnsubscribeLike
}

export interface NetInfoStateLike {
  readonly isConnected?: boolean | null
  readonly isInternetReachable?: boolean | null
  readonly type?: string
}

export interface NetInfoLike {
  fetch?(): Promise<NetInfoStateLike>
  addEventListener(listener: (state: NetInfoStateLike) => void): UnsubscribeLike
}

export interface ExpoNetworkLike {
  getNetworkStateAsync?(): Promise<NetInfoStateLike>
  addNetworkStateListener?(listener: (state: NetInfoStateLike) => void): UnsubscribeLike
}

export interface PlatformLike {
  readonly OS?: string
  readonly Version?: string | number
  readonly isPad?: boolean
  readonly isTV?: boolean
  readonly constants?: Readonly<Record<string, unknown>>
}

export interface DimensionsWindowLike {
  readonly width?: number
  readonly height?: number
  readonly scale?: number
  readonly fontScale?: number
}

export interface DimensionsLike {
  get(dim: 'window' | 'screen'): DimensionsWindowLike | undefined
}

export interface NativeEventEmitterLike {
  addListener(eventName: string, listener: (payload: unknown) => void): UnsubscribeLike
}

export interface NativeEventEmitterCtor {
  new (nativeModule: unknown): NativeEventEmitterLike
}

export interface ExpoConstantsLike {
  readonly executionEnvironment?: string
  readonly appOwnership?: string | null
  readonly nativeAppVersion?: string | null
  readonly nativeBuildVersion?: string | null
  readonly deviceName?: string | null
  readonly expoConfig?: {
    readonly name?: string
    readonly version?: string
    readonly slug?: string
    readonly ios?: { readonly buildNumber?: string; readonly bundleIdentifier?: string }
    readonly android?: { readonly versionCode?: number; readonly package?: string }
  }
}

export interface ReactContextLike<T> {
  readonly Provider: unknown
  readonly _currentValue?: T
}

export interface ReactElementDescriptor {
  readonly $$typeof: symbol
  readonly type: unknown
  readonly key: string | null
  readonly props: Readonly<Record<string, unknown>>
}

export interface ReactRuntimeLike {
  createElement(
    type: unknown,
    props: Readonly<Record<string, unknown>> | null,
    ...children: ReadonlyArray<unknown>
  ): ReactElementDescriptor
  createContext<T>(defaultValue: T): ReactContextLike<T>
  useContext<T>(context: ReactContextLike<T>): T
  useState<T>(initial: T | (() => T)): readonly [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: ReadonlyArray<unknown>): void
  readonly useLayoutEffect?: (
    effect: () => void | (() => void),
    deps?: ReadonlyArray<unknown>,
  ) => void
  useRef<T>(initial: T): { current: T }
}

export interface ReactNativeModuleLike {
  readonly View?: unknown
  readonly Platform?: PlatformLike
  readonly Dimensions?: DimensionsLike
  readonly AppState?: AppStateLike
  readonly TurboModuleRegistry?: { readonly get: (name: string) => unknown }
  readonly NativeModules?: Readonly<Record<string, unknown>>
  readonly NativeEventEmitter?: NativeEventEmitterCtor
}

export interface ReactNativeRuntimeEnv extends GlobalRuntimeEnv {
  readonly react?: ReactRuntimeLike
  readonly reactNative?: ReactNativeModuleLike
  readonly Platform?: PlatformLike
  readonly Dimensions?: DimensionsLike
  readonly AppState?: AppStateLike
  readonly TurboModuleRegistry?: { readonly get: (name: string) => unknown }
  readonly NativeModules?: Readonly<Record<string, unknown>>
  readonly NativeEventEmitter?: NativeEventEmitterCtor
  readonly expo?: {
    readonly modules?: Readonly<Record<string, unknown>>
    readonly constants?: ExpoConstantsLike
  }
  readonly expoModules?: Readonly<Record<string, unknown>>
  readonly expoConstants?: ExpoConstantsLike
  readonly netInfo?: NetInfoLike
  readonly expoNetwork?: ExpoNetworkLike
  readonly mmkv?: MmkvLike
  readonly expoFileSystem?: ExpoFileSystemLike
  readonly asyncStorage?: AsyncStorageLike
  readonly nativeReplayBridge?: NativeReplaySpec
  readonly binaryFetch?: BinaryFetchLike
  readonly __turboModuleProxy?: (name: string) => unknown
  readonly appVersion?: string
  readonly appBuild?: string
  readonly appName?: string
  readonly appNamespace?: string
  readonly deviceModel?: string
  readonly deviceManufacturer?: string
  readonly deviceType?: string
  readonly locale?: string
}

export interface MobileReplayStartOptions extends ReplayStartOptions {
  readonly captureMode?: NativeReplayCaptureMode
  readonly compression?: NativeReplayCompression
  readonly maskAllTextInputs?: boolean
  readonly maskAllText?: boolean
  readonly maskAllImages?: boolean
  readonly piiScrubber?: boolean
  readonly flushIntervalMs?: number
  readonly maxNodesPerFrame?: number
  readonly maxTreeDepth?: number
  readonly maxWalkBudgetMs?: number
  readonly throttleMs?: number
  readonly maxSpoolBytes?: number
  readonly uploadMode?: NativeReplayUploadMode
}

export interface RatataReactNativeConfig extends RatataConfig {
  readonly rnEnv?: ReactNativeRuntimeEnv
  readonly mmkv?: MmkvLike
  readonly expoFileSystem?: ExpoFileSystemLike
  readonly asyncStorage?: AsyncStorageLike
  readonly storageDebounceMs?: number
  readonly appState?: AppStateLike
  readonly netInfo?: NetInfoLike
  readonly expoNetwork?: ExpoNetworkLike
  readonly nativeReplayBridge?: NativeReplaySpec
  readonly binaryFetch?: BinaryFetchLike
  readonly captureApplicationLifecycleEvents?: boolean
  readonly flushOnBackground?: boolean
  readonly pauseReplayOnBackground?: boolean
  readonly appVersion?: string
  readonly appBuild?: string
  readonly appName?: string
  readonly appNamespace?: string
  readonly replayFlushIntervalMs?: number
  readonly replayMaxQueuedChunks?: number
  readonly replayMaxQueuedBytes?: number
  readonly replayRequestTimeoutMs?: number
  readonly replayRetryBaseDelayMs?: number
  readonly replayRetryMaxDelayMs?: number
  readonly replayRetryMaxAttempts?: number
  readonly replayRetryJitterRatio?: number
  readonly replayMaxRetryAfterMs?: number
}

export interface RatataResetOptions extends ResetOptions {
  readonly stopReplay?: boolean
}

export type KnownMaskReason =
  | 'unspecified'
  | 'password_input'
  | 'sensitive_input'
  | 'text_input_default'
  | 'explicit_mask'
  | 'flag_secure'
  | 'web_view_or_media'
  | 'all_text_policy'
  | 'all_images_policy'
  | 'pii_scrubber'
  | 'fail_closed_error'

export interface RatataMaskProps {
  readonly reason?: KnownMaskReason | string
  readonly nativeID?: string
  readonly collapsable?: boolean
  readonly children?: unknown
  readonly [key: string]: unknown
}

export interface RatataUnmaskProps {
  readonly nativeID?: string
  readonly collapsable?: boolean
  readonly children?: unknown
  readonly [key: string]: unknown
}

export interface ParsedRatataNativeId {
  readonly action: 'mask' | 'unmask'
  readonly reason: string
  readonly userNativeId?: string
}

export interface NavigationRouteLike {
  readonly name: string
  readonly params?: PropertyMap
}

export interface NavigationRefLike {
  getCurrentRoute(): NavigationRouteLike | undefined
  addListener(type: 'state', listener: () => void): UnsubscribeLike
}

export interface NavigationTrackerOptions {
  readonly includeParams?: boolean
  readonly allowedParams?: ReadonlyArray<string>
  readonly transformRoute?: (route: string) => string
}

export interface NavigationTracker {
  trackScreen(rawRoute: string, params?: PropertyMap, navType?: NativeNavType): boolean
  attachNavigationRef(navRef: NavigationRefLike): () => void
  getCurrentRoute(): string | undefined
  reset(): void
}

export interface RatataPluginOptions {
  readonly replayEnabled?: boolean
  readonly captureMode?: NativeReplayCaptureMode
  readonly maskAllTextInputs?: boolean
  readonly maskAllText?: boolean
  readonly maskAllImages?: boolean
  readonly androidMinSdkVersion?: number
  readonly iosDeploymentTarget?: string
  readonly iosPodPath?: string
}

export interface NormalizedRatataPluginOptions {
  readonly replayEnabled: boolean
  readonly captureMode: NativeReplayCaptureMode
  readonly maskAllTextInputs: boolean
  readonly maskAllText: boolean
  readonly maskAllImages: boolean
  readonly androidMinSdkVersion: number
  readonly iosDeploymentTarget: string
  readonly iosPodPath: string
}

export interface AndroidManifestMetaDataItem {
  readonly $: {
    readonly 'android:name': string
    readonly 'android:value': string
  }
}

export interface AndroidManifestApplicationLike {
  readonly 'meta-data'?: ReadonlyArray<AndroidManifestMetaDataItem>
  readonly [key: string]: unknown
}

export interface AndroidManifestLike {
  readonly manifest?: {
    readonly application?: ReadonlyArray<AndroidManifestApplicationLike>
    readonly [key: string]: unknown
  }
  readonly [key: string]: unknown
}

export interface ModResultsContainer<T> {
  readonly modResults: T
  readonly [key: string]: unknown
}

export type ExpoModFunction<T> = (
  config: ModResultsContainer<T>,
) => ModResultsContainer<T> | Promise<ModResultsContainer<T>>

export interface ExpoConfigLike {
  readonly name?: string
  readonly slug?: string
  readonly ios?: {
    readonly infoPlist?: Readonly<Record<string, unknown>>
    readonly [key: string]: unknown
  }
  readonly android?: Readonly<Record<string, unknown>>
  readonly mods?: {
    readonly android?: {
      readonly manifest?: ExpoModFunction<AndroidManifestLike>
      readonly appBuildGradle?: ExpoModFunction<{ readonly contents: string; readonly [k: string]: unknown }>
      readonly proguardRules?: ExpoModFunction<{ readonly contents: string; readonly [k: string]: unknown }>
      readonly [key: string]: unknown
    }
    readonly ios?: {
      readonly infoPlist?: ExpoModFunction<Record<string, unknown>>
      readonly podfile?: ExpoModFunction<{ readonly contents: string; readonly [k: string]: unknown }>
      readonly [key: string]: unknown
    }
    readonly [key: string]: unknown
  }
  readonly [key: string]: unknown
}
