import { RatataClient, resolveClock, resolveRng } from '@ratata/core'
import {
  extractReactNativeContext,
  SDK_NAME,
  SDK_VERSION,
  stripReservedCallerProperties,
  type ReactNativeContextOverrides,
} from './context.js'
import {
  attachReactNativeLifecycle,
  resolveAppLifecycleEvent,
  type AppVersionSnapshot,
} from './lifecycle.js'
import { MobileReplayController } from './replay-controller.js'
import { MobileReplayTransport } from './replay-transport.js'
import { resolveReactNativeEnv, safeReadProp } from './runtime.js'
import {
  createReactNativeStorageChain,
  type ResilientMobileStorageHandle,
} from './storage-chain.js'
import type {
  BinaryFetchLike,
  CaptureOptions,
  FlushOptions,
  IngestEvent,
  MobileReplayStartOptions,
  NativeMaskRules,
  NativeNavType,
  PropertyMap,
  RatataReactNativeConfig,
  RatataResetOptions,
  ReactNativeReplayStatus,
  ReactNativeStorageTier,
  ReplayController,
  StorageAdapter,
} from './types.js'

export const DEFAULT_RN_MAX_QUEUE_EVENTS = 1_000
export const DEFAULT_RN_MAX_QUEUE_BYTES = 2_097_152

function parseAppVersionSnapshot(raw: string | null | undefined): AppVersionSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw as string)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    return {
      version: typeof obj['version'] === 'string' ? obj['version'] : undefined,
      build: typeof obj['build'] === 'string' ? obj['build'] : undefined,
    }
  } catch {
    return null
  }
}

export class RatataReactNativeClient extends RatataClient {
  #initGen = 0
  #replayStartGen = 0
  #storageHandle?: ResilientMobileStorageHandle
  #closingStorage?: ResilientMobileStorageHandle
  #detachLifecycle?: () => void
  #mobileReplay?: MobileReplayController
  #makeMobileReplay?: (online?: boolean) => MobileReplayController
  #stoppingReplay: Promise<unknown> = Promise.resolve()
  #isBackgrounded!: boolean
  #pauseReplayOnBackground!: boolean
  #lifecycleReady?: Promise<void>

  constructor(apiKey?: string, config?: RatataReactNativeConfig) {
    super()
    if (apiKey !== undefined) this.init(apiKey, config)
  }

  override init(apiKey: string, config?: RatataReactNativeConfig): this {
    const key = apiKey.trim()
    if (!key) throw new RangeError('apiKey must be non-empty')

    const c = config ?? {}
    const env = resolveReactNativeEnv(c.rnEnv)
    const ctxOverrides: ReactNativeContextOverrides = {
      sdkName: c.sdkName ?? SDK_NAME,
      sdkVersion: c.sdkVersion ?? SDK_VERSION,
      appVersion: c.appVersion,
      appBuild: c.appBuild,
      appName: c.appName,
      appNamespace: c.appNamespace,
    }
    const initialCtx = extractReactNativeContext(env, ctxOverrides)

    const gen = ++this.#initGen
    this.#cleanupResources()

    const clock = c.clock ?? resolveClock(env)
    const rng = c.rng ?? resolveRng(env)
    const prefix = c.storagePrefix ?? 'ratata'
    const namespace = `${prefix}:${key}`

    let storage: StorageAdapter | undefined = c.storage
    if (!storage && c.persistence !== 'memory') {
      const handle = createReactNativeStorageChain({
        namespace,
        mmkv: c.mmkv ?? env.mmkv,
        expoFileSystem: c.expoFileSystem ?? env.expoFileSystem,
        asyncStorage: c.asyncStorage ?? env.asyncStorage,
        clock,
        debounceMs: c.storageDebounceMs,
      })
      this.#storageHandle = handle
      storage = handle
    }

    let replayController = c.replayController
    if (!replayController) {
      const binaryFetch: BinaryFetchLike | undefined =
        c.binaryFetch ??
        env.binaryFetch ??
        (env.fetch as unknown as BinaryFetchLike | undefined)
      const replaySeqLru = new Map<string, number>()
      this.#makeMobileReplay = (online?: boolean): MobileReplayController => {
        let mobileController: MobileReplayController | undefined
        const replayTransport = new MobileReplayTransport({
          apiKey: key,
          host: c.host,
          fetchFn: binaryFetch,
          clock,
          rng,
          maxQueuedChunks: c.replayMaxQueuedChunks,
          maxQueuedBytes: c.replayMaxQueuedBytes,
          retryBaseDelayMs: c.replayRetryBaseDelayMs,
          retryMaxDelayMs: c.replayRetryMaxDelayMs,
          maxRetryAfterMs: c.replayMaxRetryAfterMs,
          retryMaxAttempts: c.replayRetryMaxAttempts,
          retryJitterRatio: c.replayRetryJitterRatio,
          requestTimeoutMs: c.replayRequestTimeoutMs,
          abortControllerCtor: env.AbortController ?? null,
          online,
          onAckChunk: (chunkId) => mobileController!.ackNativeSpoolChunk(chunkId),
          onError: c.onError,
        })
        mobileController = new MobileReplayController({
          transport: replayTransport,
          env,
          explicitBridge: c.nativeReplayBridge ?? env.nativeReplayBridge,
          storage,
          seqStorageKey: `${namespace}:replay_seq`,
          seqLru: replaySeqLru,
          defaultFlushIntervalMs: c.replayFlushIntervalMs,
          onError: c.onError,
        })
        return mobileController
      }
      this.#mobileReplay = this.#makeMobileReplay(c.online)
      replayController = this.#mobileReplay
    }

    super.init(key, {
      ...c,
      storage,
      replayController,
      clock,
      rng,
      runtimeEnv: {
        fetch: env.fetch,
        AbortController: env.AbortController,
      },
      contextProvider: () => ({
        ...extractReactNativeContext(env, ctxOverrides),
        ...c.contextProvider?.(),
      }),
    })

    const currentVersion: AppVersionSnapshot = {
      version:
        typeof initialCtx['$app_version'] === 'string' ? initialCtx['$app_version'] : undefined,
      build: typeof initialCtx['$app_build'] === 'string' ? initialCtx['$app_build'] : undefined,
    }
    const captureLifecycle = c.captureApplicationLifecycleEvents === true
    const flushOnBackground = c.flushOnBackground !== false
    this.#pauseReplayOnBackground = c.pauseReplayOnBackground !== false

    const appState = c.appState ?? env.AppState
    this.#isBackgrounded = safeReadProp(appState, 'currentState') === 'background'
    const netInfo = c.netInfo ?? env.netInfo
    const expoNetwork = c.expoNetwork ?? env.expoNetwork
    this.#detachLifecycle = attachReactNativeLifecycle({
      appState,
      netInfo,
      expoNetwork,
      onBackground: () => {
        this.#isBackgrounded = true
        if (captureLifecycle) {
          this.capture('Application Backgrounded')
        }
        if (this.#pauseReplayOnBackground) {
          void this.#mobileReplay?.pauseForBackground().catch(() => {})
        }
        if (flushOnBackground) {
          void this.flush({ ignoreBackoff: true }).catch(() => {})
        }
      },
      onForeground: (fromBackground) => {
        this.#isBackgrounded = false
        if (captureLifecycle) {
          this.capture('Application Opened', {
            from_background: fromBackground,
            version: currentVersion.version,
            build: currentVersion.build,
          })
        }
        void this.#mobileReplay?.resumeFromBackground().catch(() => {})
      },
      onOnlineChange: (online) => {
        this.setOnline(online)
      },
    })

    if (captureLifecycle) {
      const metaKey = `${namespace}:app_meta`
      this.#lifecycleReady = super.ready().then(async () => {
        if (gen !== this.#initGen) return
        let raw: string | null | undefined
        try {
          raw = await (storage as StorageAdapter).getItem(metaKey)
        } catch {
          // ignore missing or failing storage read
        }
        if (gen !== this.#initGen) return
        const persisted = parseAppVersionSnapshot(raw)
        const transition = resolveAppLifecycleEvent(persisted, currentVersion)
        if (transition) {
          this.capture(transition.event, transition.properties)
        }
        if (gen !== this.#initGen) return
        try {
          await (storage as StorageAdapter).setItem(metaKey, JSON.stringify(currentVersion))
        } catch {
          // ignore missing or failing storage write
        }
        if (gen !== this.#initGen) return
        this.capture('Application Opened', {
          from_background: false,
          version: currentVersion.version,
          build: currentVersion.build,
        })
      })
    }

    return this
  }

  override ready(): Promise<void> {
    return this.#lifecycleReady ?? super.ready()
  }

  override capture(
    event: string,
    properties?: PropertyMap,
    options?: CaptureOptions,
  ): IngestEvent | undefined {
    return super.capture(event, stripReservedCallerProperties(properties), options)
  }

  override screen(
    name: string,
    properties?: PropertyMap,
    options?: CaptureOptions,
  ): IngestEvent | undefined {
    return super.screen(name, stripReservedCallerProperties(properties), options)
  }

  override async flush(options?: FlushOptions): Promise<void> {
    const replay = this.#mobileReplay
    const storage = this.#storageHandle
    await super.flush(options)
    if (storage && this.#storageHandle === storage) {
      await storage.flushPersistence()
    }
    if (replay && this.#mobileReplay === replay && !this.hasOptedOut()) {
      await replay.flush()
    }
  }

  override async reset(options?: boolean | RatataResetOptions): Promise<void> {
    const gen = this.#initGen
    const storage = this.#storageHandle
    const shouldStopReplay =
      typeof options === 'object' && options !== null && options.stopReplay === true
    if (shouldStopReplay) {
      await this.stopReplay()
      if (gen !== this.#initGen) return
    }
    await super.reset(options)
    if (storage && this.#storageHandle === storage) {
      await storage.flushPersistence()
    }
  }

  override async startReplay(options?: MobileReplayStartOptions): Promise<void> {
    const gen = this.#initGen
    const startGen = this.#replayStartGen
    await this.#stoppingReplay
    await this.ready()
    if (gen !== this.#initGen || startGen !== this.#replayStartGen) return
    await super.startReplay(options)
    if (gen !== this.#initGen || startGen !== this.#replayStartGen) return
    if (this.#pauseReplayOnBackground && this.#isBackgrounded) {
      await this.#mobileReplay?.pauseForBackground()
    }
  }

  override async stopReplay(): Promise<void> {
    this.#replayStartGen += 1
    await this.#stoppingReplay
    await super.stopReplay()
  }

  override optOut(): void {
    this.#replayStartGen += 1
    const old = this.#mobileReplay
    if (old && !this.hasOptedOut()) {
      old.setOnline(false)
      const fresh = this.#makeMobileReplay!()
      this.#mobileReplay = fresh
      super.setReplayController(fresh)
      this.#trackStopping(old.shutdown({ discardSpool: true }))
    }
    super.optOut()
  }

  override setReplayController(controller: ReplayController | undefined): void {
    if (this.#mobileReplay) {
      const oldReplay = this.#mobileReplay
      this.#mobileReplay = undefined
      this.#makeMobileReplay = undefined
      this.#trackStopping(oldReplay.shutdown())
    }
    super.setReplayController(controller)
  }

  override getReplayStatus(): ReactNativeReplayStatus {
    if (this.#mobileReplay) {
      return this.#mobileReplay.getStatus()
    }
    if (!this.isInitialized()) {
      return {
        available: false,
        backend: 'none',
        state: 'unavailable',
        active: false,
        reason: 'not_initialized',
      }
    }
    const base = super.getReplayStatus()
    const available = base.state !== 'unavailable'
    return {
      ...base,
      available,
      backend: available ? 'explicit' : 'none',
    }
  }

  override async shutdown(options?: { readonly flush?: boolean }): Promise<void> {
    ++this.#initGen
    this.#detachLifecycle?.()
    this.#detachLifecycle = undefined
    this.#lifecycleReady = undefined
    const replay = this.#mobileReplay
    const stopping = this.#stoppingReplay
    this.#mobileReplay = undefined
    this.#makeMobileReplay = undefined
    super.setReplayController(undefined)
    const storage = this.#storageHandle
    this.#storageHandle = undefined
    if (storage) {
      this.#closingStorage = storage
    }
    const coreShutdown = super.shutdown(options)
    try {
      await stopping
      if (replay) {
        await replay.shutdown()
      }
    } finally {
      try {
        await coreShutdown
      } finally {
        if (storage) {
          await storage.flushPersistence()
        }
      }
    }
  }

  getStorageTier(): ReactNativeStorageTier {
    return this.#storageHandle?.tier ?? 'memory'
  }

  flushPersistence(): Promise<void> {
    return this.#storageHandle?.flushPersistence() ?? Promise.resolve()
  }

  async pauseReplay(reason = 'manual'): Promise<void> {
    await this.#mobileReplay?.pause(reason)
  }

  async resumeReplay(): Promise<void> {
    await this.#mobileReplay?.resume()
  }

  recordReplayNavigation(route: string, prevRoute = '', navType: NativeNavType = 'push'): void {
    this.#mobileReplay?.recordNavigation(route, prevRoute, navType)
  }

  recordReplayCustomMarker(eventUuid: string, eventName: string): void {
    this.#mobileReplay?.recordCustomMarker(eventUuid, eventName)
  }

  async setReplayMaskRules(rules: Partial<NativeMaskRules>): Promise<void> {
    await this.#mobileReplay?.setMaskRules(rules)
  }

  #trackStopping(p: Promise<void>): void {
    this.#stoppingReplay = Promise.all([this.#stoppingReplay, p.catch(() => {})])
  }

  #cleanupResources(): void {
    this.#detachLifecycle?.()
    this.#detachLifecycle = undefined
    this.#lifecycleReady = undefined
    this.#makeMobileReplay = undefined
    if (this.#mobileReplay) {
      const oldReplay = this.#mobileReplay
      this.#mobileReplay = undefined
      this.#trackStopping(oldReplay.shutdown())
    }
    if (this.#closingStorage) {
      this.#closingStorage.close()
      this.#closingStorage = undefined
    }
    if (this.#storageHandle) {
      this.#storageHandle.close()
      this.#storageHandle = undefined
    }
  }
}

export function createRatataReactNativeClient(
  apiKey?: string,
  config?: RatataReactNativeConfig,
): RatataReactNativeClient {
  return new RatataReactNativeClient(apiKey, config)
}
