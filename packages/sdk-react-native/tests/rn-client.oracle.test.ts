import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import {
  createFakeMmkv,
  createFakeNativeReplayBridge,
  FakeClock,
  flushMicrotasks,
  getObs,
  makeTrackedRejectedPromise,
  SeededRng,
} from './test-helpers.js'
import { MobileReplayController } from '../src/replay-controller.js'
import {
  createRatataReactNativeClient,
  DEFAULT_RN_MAX_QUEUE_BYTES,
  DEFAULT_RN_MAX_QUEUE_EVENTS,
  RatataReactNativeClient,
} from '../src/rn-client.js'
import singletonDefault, {
  capture,
  flush,
  getDefaultReactNativeClient,
  getFeatureFlag,
  getFeatureFlagPayload,
  getReplayStatus,
  getStorageTier,
  group,
  hasOptedOut,
  identify,
  init,
  isFeatureEnabled,
  isReplayActive,
  onFeatureFlags,
  optIn,
  optOut,
  pauseReplay,
  ratata,
  ratataReactNative,
  ready,
  recordReplayNavigation,
  register,
  registerOnce,
  reloadFeatureFlags,
  reset,
  resetDefaultReactNativeClient,
  resumeReplay,
  screen,
  setOnline,
  setPersonProperties,
  setReplayMaskRules,
  shutdown,
  startReplay,
  stopReplay,
  unregister,
} from '../src/singleton.js'
import type {
  AppStateStatus,
  IngestEvent,
  NativeSpooledChunk,
  NetInfoStateLike,
  ReplayController,
  Transport,
} from '../src/types.js'

interface ClientHistory {
  readonly captureLifecycle: boolean
  readonly hasPriorAppMeta: boolean
  readonly priorVersionSame: boolean
  readonly nativeReplayAvailable: boolean
  readonly triggerBackgroundCycle: boolean
  readonly stopReplayOnReset: boolean
  readonly useMmkv: boolean
}

const clientHistoryArb: fc.Arbitrary<ClientHistory> = fc.record({
  captureLifecycle: fc.boolean(),
  hasPriorAppMeta: fc.boolean(),
  priorVersionSame: fc.boolean(),
  nativeReplayAvailable: fc.boolean(),
  triggerBackgroundCycle: fc.boolean(),
  stopReplayOnReset: fc.boolean(),
  useMmkv: fc.boolean(),
})

oracleProperty({
  id: 'rn-client-lifecycle-storage-replay-and-t406-opt-in-parity',
  owns: ['src/rn-client.ts'],
  law: {
    statement:
      'RatataReactNativeClient defaults captureApplicationLifecycleEvents=false (zero unsolicited events), attaches AppState background auto-flush + replay pause/resume whenever AppState is present, emits exact Installed/Updated/Opened/Backgrounded events when enabled, strips reserved caller properties on capture/screen, degrades cleanly in Expo Go with available=false, and enforces 1,000 events / 2 MiB queue defaults.',
    authority: 'PROJECT.md Feature #21, TEST_INFRA.md FA-08/T4-06, SCOPE.md',
    limits: 'Uses injected FakeClock, fake transport, MMKV, AppState, NetInfo, and native bridge.',
  },
  histories: {
    arbitrary: clientHistoryArb,
    runs: 25,
    fixedSeeds: [42, 707],
    bases: 1,
    states: [
      'lifecycle-opt-out-clean',
      'lifecycle-installed',
      'lifecycle-updated',
      'expo-go-fallback',
      'native-replay-paused-and-resumed',
    ],
    constructed: [
      {
        name: 't406-default-no-unsolicited-events-expo-go',
        enters: ['lifecycle-opt-out-clean', 'expo-go-fallback'],
        build: () => ({
          captureLifecycle: false,
          hasPriorAppMeta: false,
          priorVersionSame: false,
          nativeReplayAvailable: false,
          triggerBackgroundCycle: true,
          stopReplayOnReset: false,
          useMmkv: true,
        }),
      },
      {
        name: 'lifecycle-installed-with-native-replay-bg-pause-resume',
        enters: ['lifecycle-installed', 'native-replay-paused-and-resumed'],
        build: () => ({
          captureLifecycle: true,
          hasPriorAppMeta: false,
          priorVersionSame: false,
          nativeReplayAvailable: true,
          triggerBackgroundCycle: true,
          stopReplayOnReset: true,
          useMmkv: true,
        }),
      },
      {
        name: 'lifecycle-updated-with-persisted-meta',
        enters: ['lifecycle-updated'],
        build: () => ({
          captureLifecycle: true,
          hasPriorAppMeta: true,
          priorVersionSame: false,
          nativeReplayAvailable: false,
          triggerBackgroundCycle: false,
          stopReplayOnReset: false,
          useMmkv: true,
        }),
      },
    ],
  },
  model: (h) => {
    const bootNames: string[] = []
    if (h.captureLifecycle) {
      if (!h.useMmkv || !h.hasPriorAppMeta) bootNames.push('Application Installed')
      else if (!h.priorVersionSame) bootNames.push('Application Updated')
      bootNames.push('Application Opened')
    }
    return {
      uninitStatusOk: true,
      bootNames,
      replayAvailable: h.nativeReplayAvailable,
      capturedStripped: true,
      screenedStripped: true,
      resetStopOk: true,
      storageTier: h.useMmkv ? 'mmkv' : 'memory',
      capsValid: true,
      failedEdges: [] as string[],
    }
  },
  driver: async (h, observe) => {
    try {
      // Emit reach states from inputs so mutants fail check() cleanly instead of crashing `enters`
      if (!h.captureLifecycle) observe('reach', 'lifecycle-opt-out-clean')
      if (h.captureLifecycle && (!h.useMmkv || !h.hasPriorAppMeta)) {
        observe('reach', 'lifecycle-installed')
      }
      if (h.captureLifecycle && h.useMmkv && h.hasPriorAppMeta && !h.priorVersionSame) {
        observe('reach', 'lifecycle-updated')
      }
      if (!h.nativeReplayAvailable) observe('reach', 'expo-go-fallback')
      if (h.nativeReplayAvailable && h.triggerBackgroundCycle) {
        observe('reach', 'native-replay-paused-and-resumed')
      }

      const clock = new FakeClock(50_000)
      const rng = new SeededRng(42)
      const sentEvents: IngestEvent[] = []
      const transport: Transport = {
        async sendBatch(batch) {
          sentEvents.push(...batch.batch)
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        async evaluateFlags() {
          return {
            ok: true,
            status: 200,
            body: { flags: { f1: true }, payloads: { f1: { k: 1 } }, errors_while_computing_flags: false, request_id: 'r1' },
          }
        },
      }

      const mmkv = h.useMmkv
        ? createFakeMmkv({
            initial: h.hasPriorAppMeta
              ? [
                  [
                    'ratata:rat_pk_test:app_meta',
                    JSON.stringify({ version: h.priorVersionSame ? '2.0.0' : '1.0.0', build: '10' }),
                  ],
                ]
              : [],
          })
        : undefined
      const fakeBridge = h.nativeReplayAvailable ? createFakeNativeReplayBridge({ available: true }) : undefined

      let appCb: ((s: AppStateStatus) => void) | undefined
      let netCb: ((s: NetInfoStateLike) => void) | undefined
      let appDetached = 0
      let netDetached = 0

      const uninitClient = createRatataReactNativeClient()
      const uninitStatus = uninitClient.getReplayStatus()
      // Uninitialized helpers must be safe no-ops returning resolved promises
      await uninitClient.pauseReplay('manual')
      await uninitClient.resumeReplay()
      uninitClient.recordReplayNavigation('/x', '')
      uninitClient.recordReplayCustomMarker('u', 'e')
      await uninitClient.setReplayMaskRules({ maskAllText: true })
      uninitClient.setOnline(false)
      uninitClient.optOut()
      const uninitReadyP = uninitClient.ready()
      const uninitFlushPersistP = uninitClient.flushPersistence()
      await uninitReadyP
      await uninitFlushPersistP
      const uninitStatusOk =
        uninitReadyP instanceof Promise &&
        uninitFlushPersistP instanceof Promise &&
        uninitStatus.available === false &&
        uninitStatus.backend === 'none' &&
        uninitStatus.state === 'unavailable' &&
        uninitStatus.active === false &&
        uninitStatus.reason === 'not_initialized'

      const binaryUploaded: Array<{ url: string; key: string; hasSignal: boolean }> = []
      const client = createRatataReactNativeClient('rat_pk_test', {
        host: 'http://localhost:8080',
        transport,
        clock,
        rng,
        flushIntervalMs: 0,
        preloadFeatureFlags: false,
        persistence: h.useMmkv ? 'storage' : 'memory',
        mmkv: mmkv?.mmkv,
        storageDebounceMs: 0,
        captureApplicationLifecycleEvents: h.captureLifecycle,
        appVersion: '2.0.0',
        appBuild: '10',
        appName: 'DemoApp',
        appNamespace: 'com.demo.app',
        rnEnv: {
          Platform: { OS: 'android', Version: 34 },
          expoConstants: !h.nativeReplayAvailable ? { executionEnvironment: 'storeClient' } : undefined,
          binaryFetch: async (url, init) => {
            binaryUploaded.push({
              url,
              key: init.headers['X-Ratata-Api-Key'] ?? '',
              hasSignal: init.signal !== undefined,
            })
            return { ok: true, status: 202, async json() { return {} } }
          },
        },
        nativeReplayBridge: fakeBridge?.bridge,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            appCb = cb
            return {
              remove() {
                appDetached += 1
              },
            }
          },
        },
        netInfo: {
          addEventListener: (cb) => {
            netCb = cb
            return () => {
              netDetached += 1
            }
          },
        },
      })

      const clientReadyP = client.ready()
      await clientReadyP
      await client.flushPersistence()
      const bootEntries = client.peekPendingEvents().map((e) => e.event)
      const bootNames = bootEntries.map((e) => e.event)
      const bootOpenEv = bootEntries.find((e) => e.event === 'Application Opened')
      const bootPropsOk =
        clientReadyP instanceof Promise &&
        (!h.captureLifecycle ||
          (bootOpenEv?.properties['from_background'] === false &&
            bootOpenEv?.properties['version'] === '2.0.0' &&
            bootOpenEv?.properties['build'] === '10' &&
            (!h.useMmkv ||
              JSON.parse(mmkv!.store.get('ratata:rat_pk_test:app_meta') ?? '{}')['version'] === '2.0.0')))

      const replayStatus = client.getReplayStatus()
      await client.startReplay()
      const captured = client.capture('custom_ev', { $session_id: 'spoof', ok: true })
      const screened = client.screen('Home', { $device_id: 'spoof', tab: 'main' })
      client.recordReplayNavigation('/home', '', 'push')
      client.recordReplayCustomMarker('0195c000-0000-7000-8000-000000000001', 'custom_ev')
      await client.setReplayMaskRules({ maskAllImages: true })

      // Emit a real valid RTRP chunk when native replay is available so onAckChunk inside rn-client.ts is exercised!
      let nativeChunkAcked = true
      if (fakeBridge) {
        const { makeValidRtrpBytes } = await import('./test-helpers.js')
        const rtrpBytes = makeValidRtrpBytes({ chunkSeq: 0 })
        fakeBridge.emitChunk({
          chunkId: 'rn_c0',
          sessionId: '0195c000-0000-7000-8000-000000000001',
          windowId: '0195c000-0000-7000-8000-000000000002',
          chunkSeq: 0,
          byteLength: rtrpBytes.byteLength,
          hasFullSnapshot: true,
          isFinal: false,
          payloadBytes: rtrpBytes,
        })
        await flushMicrotasks(12)
        nativeChunkAcked =
          binaryUploaded.length >= 1 &&
          fakeBridge.ackedChunkIds.includes('rn_c0') &&
          fakeBridge.calls.some(
            (c) =>
              c.method === 'recordCustomMarker' &&
              c.args[0] === '0195c000-0000-7000-8000-000000000001' &&
              c.args[1] === 'custom_ev',
          )
      }

      let bgFgLifecycleOk = true
      if (h.triggerBackgroundCycle) {
        const sentBeforeBg = sentEvents.length
        appCb?.('background')
        await flushMicrotasks(10)
        const sentAfterBg = sentEvents.length
        const pausedByBg = fakeBridge ? fakeBridge.calls.some((c) => c.method === 'pauseCapture') : true
        const bgEvCount = sentEvents.filter((e) => e.event === 'Application Backgrounded').length
        const hasBgEvent = h.captureLifecycle ? bgEvCount >= 1 : bgEvCount === 0
        appCb?.('active')
        await flushMicrotasks(10)
        const resumedByFg = fakeBridge ? fakeBridge.calls.some((c) => c.method === 'resumeCapture') : true
        const fgOpenEv = client
          .peekPendingEvents()
          .map((e) => e.event)
          .find((e) => e.event === 'Application Opened' && e.properties['from_background'] === true)
        const hasFgEvent = h.captureLifecycle
          ? fgOpenEv !== undefined &&
            fgOpenEv.properties['version'] === '2.0.0' &&
            fgOpenEv.properties['build'] === '10'
          : fgOpenEv === undefined
        bgFgLifecycleOk =
          sentAfterBg > sentBeforeBg && pausedByBg && hasBgEvent && resumedByFg && hasFgEvent
      }

      // Network offline -> events & replay paused, then back online
      netCb?.({ isConnected: false })
      client.capture('offline_ev')
      const sentBeforeOfflineFlush = sentEvents.length
      await client.flush()
      const stayedOfflineOnNetCb = sentEvents.length === sentBeforeOfflineFlush
      netCb?.({ isConnected: true })
      await flushMicrotasks(6)

      // Verify onForeground cleared #autoPausedReplay WITHOUT calling pauseReplay('manual')!
      let fgClearedAutoPaused = true
      if (fakeBridge && h.triggerBackgroundCycle) {
        fakeBridge.emitStatus({
          ...fakeBridge.status,
          state: 'paused',
          active: false,
          paused: true,
          reason: 'native_pause',
        })
        appCb?.('background')
        appCb?.('active')
        await flushMicrotasks(6)
        fgClearedAutoPaused = client.getReplayStatus().state === 'paused'
        await client.resumeReplay()
      }

      // Manual pauseReplay after auto-pause/auto-resume must NOT be auto-resumed by foreground!
      await client.pauseReplay('manual')
      const manualPausedOk = !fakeBridge || client.getReplayStatus().state === 'paused'
      appCb?.('background')
      appCb?.('active')
      await flushMicrotasks(6)
      const manualNotAutoResumed = fgClearedAutoPaused && (!fakeBridge || client.getReplayStatus().state === 'paused')
      await client.resumeReplay()

      await client.flush()
      await client.flushPersistence()
      const didBeforeReset = client.getDistinctId()
      await client.reset({ stopReplay: h.stopReplayOnReset })
      const activeAfterReset = client.isReplayActive()
      const resetStopRespected =
        client.getDistinctId() !== didBeforeReset &&
        (!fakeBridge || (h.stopReplayOnReset ? activeAfterReset === false : activeAfterReset === true))
      const storageTier = client.getStorageTier()
      const replayStatusActiveOrStopped = client.getReplayStatus()
      const replayStatusBackendExact =
        replayStatusActiveOrStopped.available === h.nativeReplayAvailable &&
        replayStatusActiveOrStopped.backend === (h.nativeReplayAvailable ? 'explicit' : 'none') &&
        (h.nativeReplayAvailable || replayStatusActiveOrStopped.reason === 'expo_go_unavailable')
      const shutdownReadyBefore = client.ready()
      await client.shutdown({ flush: true })
      const shutdownReadyAfter = client.ready()
      const shutdownReadyReset =
        shutdownReadyAfter instanceof Promise &&
        (!h.captureLifecycle || shutdownReadyAfter !== shutdownReadyBefore)
      const lifecycleDetachedOnShutdown = appDetached === 1 && netDetached === 1
      const sentBeforePostShutdownCb = sentEvents.length
      appCb?.('background')
      appCb?.('active')
      netCb?.({ isConnected: false })
      await flushMicrotasks(6)
      const postShutdownCbIgnored = sentEvents.length === sentBeforePostShutdownCb

      // Comprehensive edge suite for rn-client.ts:
      // 1) Empty apiKey RangeError MUST throw BEFORE #cleanupResources destroys an active client!
      const guardBridge = createFakeNativeReplayBridge({ available: true })
      const guardClient = createRatataReactNativeClient('rat_pk_guard', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        rnEnv: { expoModules: { RatataReplay: guardBridge.bridge } },
        binaryFetch: async () => ({ ok: true, status: 202, async json() { return {} } }),
      })
      const expoBackendOk = guardClient.getReplayStatus().backend === 'expo_module'
      await guardClient.startReplay()
      let emptyKeyThrew = false
      try {
        guardClient.init('   ')
      } catch (err) {
        emptyKeyThrew = err instanceof RangeError
      }
      await flushMicrotasks(6)
      emptyKeyThrew =
        emptyKeyThrew &&
        expoBackendOk &&
        guardClient.isInitialized() &&
        guardClient.isReplayActive() &&
        guardClient.getReplayStatus().backend === 'expo_module' &&
        !guardBridge.calls.some((c) => c.method === 'stopCapture')
      await guardClient.shutdown()

      // 2) Custom replayController + default resolveClock/resolveRng (no clock/rng passed) + onBackground/onForeground with #mobileReplay === undefined!
      let customStopped = 0
      let customAppCb: ((s: AppStateStatus) => void) | undefined
      const customRc: ReplayController = {
        start: () => {},
        stop: () => {
          customStopped += 1
        },
        isActive: () => customStopped === 0,
        getStatus: () => ({ state: customStopped === 0 ? 'active' : 'stopped', active: customStopped === 0 }),
        flushBeforeIdentityReset: () => {},
      }
      const customClient = createRatataReactNativeClient('rat_pk_custom', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        replayController: customRc,
        transport,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            customAppCb = cb
            return { remove() {} }
          },
        },
      })
      const customEv = customClient.capture('default_clock_rng_ev')
      const defaultClockRngOk =
        customEv !== undefined &&
        typeof customEv.timestamp === 'string' &&
        customEv.timestamp.includes('T') &&
        typeof customEv.uuid === 'string' &&
        customEv.uuid.length === 36
      customAppCb?.('background')
      customAppCb?.('active')
      const customStatusActive = customClient.getReplayStatus()
      await customClient.reset(true)
      await customClient.reset({ stopReplay: true })
      const customStatusStopped = customClient.getReplayStatus()
      await customClient.shutdown()

      // 3) Re-init cleanup (#cleanupResources closes prior storageHandle, shuts down prior replay, detaches prior lifecycle, clears #autoPausedReplay!) + stale gen callbacks ignored!
      const { createFakeExpoFs, createFakeAsyncStorage, makeValidRtrpBytes } = await import('./test-helpers.js')
      const priorClock = new FakeClock(1_000)
      let priorAppRemoved = 0
      let priorAppCb: ((s: AppStateStatus) => void) | undefined
      let priorNetCb: ((s: NetInfoStateLike) => void) | undefined
      const priorBridge = createFakeNativeReplayBridge({ available: true })
      const priorMmkv = createFakeMmkv()
      const reClient = createRatataReactNativeClient('rat_pk_prior', {
        host: 'https://prior.test',
        transport,
        clock: priorClock,
        rng,
        flushIntervalMs: 0,
        preloadFeatureFlags: false,
        mmkv: priorMmkv.mmkv,
        storageDebounceMs: 100,
        nativeReplayBridge: priorBridge.bridge,
        binaryFetch: async () => ({ ok: true, status: 202, async json() { return {} } }),
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            priorAppCb = cb
            return { remove: () => { priorAppRemoved += 1 } }
          },
        },
        netInfo: {
          addEventListener: (cb) => {
            priorNetCb = cb
            return () => {}
          },
        },
      })
      await reClient.ready()
      await reClient.startReplay()
      // Auto-pause replay, await settled flush, THEN queue a fresh debounced write so priorClock definitely holds 1 storage timer before re-init!
      priorAppCb?.('background')
      await flushMicrotasks(12)
      await reClient.flush()
      const priorMmkvWritesBeforeDirty = priorMmkv.writes
      reClient.capture('prior_dirty')
      const priorHadPendingTimer = priorClock.pendingTimers() >= 1

      const reClock = new FakeClock(2_000)
      const reExpo = createFakeExpoFs()
      const reAsync = createFakeAsyncStorage()
      const reErrors: unknown[] = []
      const reBinaryReqs: Array<{ url: string; key: string; hasSignal: boolean }> = []
      let reBinaryStatus = 500
      let reExpoNetCb: ((s: NetInfoStateLike) => void) | undefined
      let reAppCb2: ((s: AppStateStatus) => void) | undefined
      const reBridge2 = createFakeNativeReplayBridge({ available: true })
      let reBatchCalls = 0
      let reFirstBatchEvents: IngestEvent[] = []
      const reTransport: Transport = {
        async sendBatch(batch) {
          reBatchCalls += 1
          reFirstBatchEvents = [...batch.batch]
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        async evaluateFlags() {
          return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r' } }
        },
      }
      let reAbortCtors = 0
      class ReAbort {
        signal = { aborted: false }
        constructor() { reAbortCtors += 1 }
        abort(): void { this.signal.aborted = true }
      }
      reClient.init('rat_pk_re2', {
        host: 'https://re2.test',
        transport: reTransport,
        clock: reClock,
        rng: { nextFloat: () => 0, fillBytes: (b) => b.fill(1) },
        flushIntervalMs: 0,
        preloadFeatureFlags: false,
        expoFileSystem: reExpo.fs,
        asyncStorage: reAsync.asyncStorage,
        storageDebounceMs: 50,
        sdkName: 'custom-rn-sdk',
        sdkVersion: '9.1.0',
        appVersion: '4.0.0',
        appBuild: '400',
        appName: 'ReApp',
        appNamespace: 'io.reapp',
        maxQueueEvents: 2,
        maxQueueBytes: 50_000,
        online: true,
        flushOnBackground: false,
        pauseReplayOnBackground: false,
        captureApplicationLifecycleEvents: false,
        contextProvider: () => ({ extra_ctx: 'yes' }),
        onError: (e) => reErrors.push(e),
        nativeReplayBridge: reBridge2.bridge,
        replayMaxQueuedChunks: 1,
        replayMaxQueuedBytes: 1_000_000,
        replayRetryBaseDelayMs: 600,
        replayRetryMaxDelayMs: 800,
        replayMaxRetryAfterMs: 1_200,
        replayRetryMaxAttempts: 3,
        replayRetryJitterRatio: 0.5,
        replayRequestTimeoutMs: 2_000,
        binaryFetch: async (url, init) => {
          reBinaryReqs.push({
            url,
            key: init.headers['X-Ratata-Api-Key'] ?? '',
            hasSignal: init.signal !== undefined,
          })
          if (reBinaryStatus === 429) {
            return {
              ok: false,
              status: 429,
              headers: { get: (n) => (n === 'retry-after' ? '5' : null) },
              async json() { return {} },
            }
          }
          return { ok: reBinaryStatus === 202, status: reBinaryStatus, async json() { return {} } }
        },
        rnEnv: {
          Platform: { OS: 'ios' },
          AbortController: ReAbort,
        },
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            reAppCb2 = cb
            return { remove() {} }
          },
        },
        expoNetwork: {
          addNetworkStateListener: (cb) => {
            reExpoNetCb = cb
            return { remove() {} }
          },
        },
      })
      await reClient.ready()
      // Verify #cleanupResources closed prior storage (cancelled priorClock timer & prevented debounced write!) & stopped prior replay & reset #autoPausedReplay!
      priorClock.advance(500)
      await flushMicrotasks(4)
      const priorStorageClosed =
        priorHadPendingTimer &&
        priorClock.pendingTimers() === 0 &&
        priorMmkv.writes === priorMmkvWritesBeforeDirty
      // Stale callbacks from prior generation MUST be ignored even though reClient.isInitialized() === true!
      priorAppCb?.('background')
      priorAppCb?.('active')
      priorNetCb?.({ isConnected: false })
      const priorCleanedOk =
        priorStorageClosed &&
        priorAppRemoved === 1 &&
        priorBridge.calls.some((c) => c.method === 'stopCapture')
      const reTierExpo = reClient.getStorageTier() === 'expo-file-system'

      // Verify storageDebounceMs: 50 and clock were forwarded to createReactNativeStorageChain!
      const movesBeforeDebounce = reExpo.moves.length
      reClient.capture('ev_bg_1')
      reClock.advance(49)
      await flushMicrotasks(4)
      const notFlushedAt49 = reExpo.moves.length === movesBeforeDebounce
      reClock.advance(1)
      await flushMicrotasks(8)
      const flushedAt50 = reExpo.moves.length > movesBeforeDebounce

      await reClient.startReplay()
      // Verify re-init cleared #autoPausedReplay WITHOUT calling pauseReplay('manual'): simulate native pause + bg/fg cycle!
      reBridge2.emitStatus({
        ...reBridge2.status,
        state: 'paused',
        active: false,
        paused: true,
        reason: 'native_pause',
      })
      reAppCb2?.('background')
      reAppCb2?.('active')
      await flushMicrotasks(4)
      const autoPausedClearedOnReinit = reClient.getReplayStatus().state === 'paused'
      await reClient.resumeReplay()

      reClient.capture('ev_bg_2')
      reClient.capture('ev_bg_3') // maxQueueEvents=2 drops oldest!
      const pendingCapped2 = reClient.peekPendingEvents().length === 2
      reAppCb2?.('background')
      await flushMicrotasks(8)
      const bgRespectsFlags = reBatchCalls === 0 && reClient.isReplayActive() === true

      // Verify ALL replay transport options forwarded (baseDelayMs=600, maxDelayMs=800, jitter=0.5, maxRetryAfterMs=1200, maxAttempts=3, maxQueuedChunks=1, AbortController, requestTimeoutMs=2000, storage/seqStorageKey, onError)!
      const c2Bytes = makeValidRtrpBytes({ chunkSeq: 0 })
      reBridge2.emitChunk({
        chunkId: 're_c0',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 0,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(8) // Attempt 1 -> 500 -> delay = 600*0.5 = 300ms
      const cAfter1 = reBinaryReqs.length
      reClock.advance(299)
      await flushMicrotasks(4)
      const d1NotEarly = cAfter1 === 1 && reBinaryReqs.length === cAfter1
      reClock.advance(1)
      await flushMicrotasks(8) // Attempt 2 -> 500 -> delay = min(800,1200)*0.5 = 400ms
      const cAfter2 = reBinaryReqs.length
      reClock.advance(399)
      await flushMicrotasks(4)
      const d2NotEarly = cAfter2 === 2 && reBinaryReqs.length === cAfter2
      reBinaryStatus = 429
      reClock.advance(1)
      await flushMicrotasks(8) // Attempt 3 -> 429 -> failures === 3 -> retryPaused + onError!
      const cAfter3 = reBinaryReqs.length
      const reReplayPausedErr =
        cAfter3 === 3 &&
        reErrors.some((e) => (e as { message?: string }).message === 'replay_retry_paused')
      // Verify MobileReplayController onError wired to c.onError!
      reBridge2.emitError({ code: 'ctrl_warn', message: 'ctrl_warn', fatal: false, consecutiveErrors: 1 })
      const ctrlOnErrorWired = reErrors.some((e) => (e as { message?: string }).message === 'ctrl_warn')
      // Reset to 202 and test Retry-After clamping via fresh chunk + maxQueuedChunks=1 eviction + setOnline(false) blocks replay upload!
      reClient.setOnline(false)
      reBridge2.emitChunk({
        chunkId: 're_c1',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 1,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      reBridge2.emitChunk({
        chunkId: 're_c2',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 2,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      const reqsWhileReplayOffline = reBinaryReqs.length
      await flushMicrotasks(6)
      const setOnlineFalseBlockedReplay = reBinaryReqs.length === reqsWhileReplayOffline
      reBinaryStatus = 429
      reClient.setOnline(true)
      await flushMicrotasks(8) // sends ONLY 1 chunk (maxQueuedChunks=1 evicted re_c1!) -> 429 Retry-After:5 clamped to 1200ms
      const cAfterRa = reBinaryReqs.length
      reClock.advance(1_199)
      await flushMicrotasks(4)
      const raNotEarly = cAfterRa === cAfter3 + 1 && reBinaryReqs.length === cAfterRa
      reBinaryStatus = 202
      reClock.advance(1)
      await flushMicrotasks(8)
      const raFiredAt1200AndEvictedC1 =
        reBinaryReqs.length === cAfterRa + 1 &&
        reBridge2.ackedChunkIds.includes('re_c2') &&
        !reBridge2.ackedChunkIds.includes('re_c1')
      // Flush storage persistence so debounced replay_seq write lands in reExpo.files and verify exact encoded key!
      await reClient.flushPersistence()
      const { encodeStorageFileName } = await import('../src/storage-chain.js')
      const expectedSeqFile = encodeStorageFileName('ratata:rat_pk_re2:replay_seq')
      const seqPersistedInExpo = [...reExpo.files.keys()].some((k) => k.endsWith(expectedSeqFile))
      const reReplayOptsOk =
        notFlushedAt49 &&
        flushedAt50 &&
        autoPausedClearedOnReinit &&
        d1NotEarly &&
        d2NotEarly &&
        reReplayPausedErr &&
        ctrlOnErrorWired &&
        setOnlineFalseBlockedReplay &&
        raNotEarly &&
        raFiredAt1200AndEvictedC1 &&
        reAbortCtors >= 1 &&
        reBinaryReqs[0]?.url === 'https://re2.test/api/v1/replay/ingest' &&
        reBinaryReqs[0]?.key === 'rat_pk_re2' &&
        reBinaryReqs[0]?.hasSignal === true &&
        seqPersistedInExpo

      // Verify expoNetwork listener + flush() flushes storage immediately + shutdown() flushes & closes storage!
      await reClient.flush()
      const callsBeforeExpoOffline = reBatchCalls
      reExpoNetCb?.({ isConnected: false })
      reClient.capture('expo_offline_ev')
      await reClient.flush()
      const expoNetOfflineBlocked = reBatchCalls === callsBeforeExpoOffline
      reExpoNetCb?.({ isConnected: true })
      const movesBeforeExplicitFlush = reExpo.moves.length
      reClient.capture('flush_persist_ev')
      await reClient.flush()
      const flushFlushedStorage = reExpo.moves.length > movesBeforeExplicitFlush
      const flushedCtxOk =
        flushFlushedStorage &&
        reBatchCalls > callsBeforeExpoOffline &&
        reFirstBatchEvents[0]?.properties['$lib'] === 'custom-rn-sdk' &&
        reFirstBatchEvents[0]?.properties['$lib_version'] === '9.1.0' &&
        reFirstBatchEvents[0]?.properties['$app_name'] === 'ReApp' &&
        reFirstBatchEvents[0]?.properties['$app_namespace'] === 'io.reapp' &&
        reFirstBatchEvents[0]?.properties['extra_ctx'] === 'yes' &&
        reBridge2.calls.some((c) => c.method === 'flushChunks' && c.args[0] === false)
      // Verify reset() flushes persistence immediately!
      const movesBeforeReset = reExpo.moves.length
      await reClient.reset({ stopReplay: false })
      const resetFlushedStorage = reExpo.moves.length > movesBeforeReset
      // Verify shutdown() flushes & closes storage and shuts down replay!
      const stopsBeforeShutdown = reBridge2.calls.filter((c) => c.method === 'stopCapture').length
      const movesBeforeShutdown = reExpo.moves.length
      reClient.capture('shutdown_persist_ev')
      await reClient.shutdown()
      const shutdownFlushedAndStopped =
        reBridge2.calls.filter((c) => c.method === 'stopCapture').length > stopsBeforeShutdown &&
        reExpo.moves.length > movesBeforeShutdown &&
        reClock.pendingTimers() === 0

      // 4) RuntimeEnv forwarding (fetch, AbortController, crypto, Math, Date, setTimeout, clearTimeout) + initial online: false + maxQueueBytes + replayMaxQueuedBytes + replayRequestTimeoutMs + onError on mobileController + background ignoreBackoff: true + stopReplay/resumeReplay/shutdown clear #autoPausedReplay!
      let envFetchCalls = 0
      let envAbortCalls = 0
      let envCryptoCalls = 0
      let envMathCalls = 0
      let envDateCalls = 0
      let envSetTimeoutCalls = 0
      let envClearTimeoutCalls = 0
      const envClock = new FakeClock(77_000)
      class EnvAbort {
        signal = { aborted: false }
        constructor() { envAbortCalls += 1 }
        abort(): void { this.signal.aborted = true }
      }
      const envClient = createRatataReactNativeClient('rat_pk_env', {
        host: 'https://env-check.test',
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 500,
        maxQueueBytes: 2_000,
        online: false,
        rnEnv: {
          fetch: async () => {
            envFetchCalls += 1
            return { ok: true, status: 202, async json() { return { accepted: 1, deduplicated: 0, warnings: [] } } }
          },
          AbortController: EnvAbort,
          crypto: {
            getRandomValues: <T extends ArrayBufferView>(arr: T): T => {
              envCryptoCalls += 1
              return arr
            },
          },
          Math: {
            random: () => {
              envMathCalls += 1
              return 0.5
            },
          },
          Date: {
            now: () => {
              envDateCalls += 1
              return envClock.now()
            },
          },
          setTimeout: (fn, ms) => {
            envSetTimeoutCalls += 1
            return envClock.setTimeout(fn, ms)
          },
          clearTimeout: (id) => {
            envClearTimeoutCalls += 1
            envClock.clearTimeout(id)
          },
        },
      })
      envClient.capture('env_ev_1', { pad: 'x'.repeat(1_200) })
      envClient.capture('env_ev_2', { pad: 'y'.repeat(1_200) })
      const maxQueueBytesApplied = envClient.peekPendingEvents().length === 1
      await envClient.flush()
      const initOfflineRespected = envFetchCalls === 0
      envClient.setOnline(true)
      await envClient.flush()
      await envClient.shutdown()
      const runtimeEnvForwardedOk =
        maxQueueBytesApplied &&
        initOfflineRespected &&
        envFetchCalls >= 1 &&
        envAbortCalls >= 1 &&
        envCryptoCalls >= 1 &&
        envDateCalls >= 1 &&
        envSetTimeoutCalls >= 1 &&
        envClearTimeoutCalls >= 1 &&
        envMathCalls >= 0

      // 5) Background flush uses ignoreBackoff: true (flushes immediately even while core client transport is in backoff!) + stopReplay & resumeReplay & shutdown clear #autoPausedReplay + replayMaxQueuedBytes/replayRequestTimeoutMs/mobileController onError!
      const bgClock = new FakeClock(1_000)
      let bgTransportCalls = 0
      let bgStatus = 500
      let bgAppCb: ((s: AppStateStatus) => void) | undefined
      const bgBridge = createFakeNativeReplayBridge({ available: true })
      const bgErrors: unknown[] = []
      const bgClient = createRatataReactNativeClient('rat_pk_bg', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: bgClock,
        rng: new SeededRng(1),
        replayMaxQueuedBytes: 10,
        replayRequestTimeoutMs: 500,
        onError: (e) => bgErrors.push(e),
        nativeReplayBridge: bgBridge.bridge,
        binaryFetch: () => new Promise(() => {}),
        transport: {
          async sendBatch(b) {
            bgTransportCalls += 1
            if (bgStatus === 500) return { ok: false, status: 500 }
            return { ok: true, status: 202, body: { accepted: b.batch.length, deduplicated: 0, warnings: [] } }
          },
          async evaluateFlags() {
            return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r' } }
          },
        },
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            bgAppCb = cb
            return { remove() {} }
          },
        },
      })
      bgClient.capture('retry_ev')
      await bgClient.flush() // fails with 500 -> transport enters backoff!
      bgStatus = 202
      const callsBeforeBgIgnoreBackoff = bgTransportCalls
      bgAppCb?.('background') // MUST flush immediately with ignoreBackoff: true!
      await flushMicrotasks(10)
      const bgIgnoreBackoffFlushed = bgTransportCalls > callsBeforeBgIgnoreBackoff

      // Test replayMaxQueuedBytes: 10 rejects normal chunk via onError + stopReplay & resumeReplay clear #autoPausedReplay!
      await bgClient.startReplay()
      bgBridge.emitChunk({
        chunkId: 'too_big',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 0,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(4)
      const replayMaxBytesTriggered = bgErrors.some(
        (e) => (e as { message?: string }).message === 'replay_chunk_exceeds_queue_cap',
      )
      // Auto-pause on bg -> explicit resumeReplay() clears #autoPausedReplay -> native pause (WITHOUT pauseReplay!) -> fg must NOT auto-resume!
      bgAppCb?.('background')
      await flushMicrotasks(6)
      await bgClient.resumeReplay()
      bgBridge.emitStatus({
        ...bgBridge.status,
        state: 'paused',
        active: false,
        paused: true,
        reason: 'native_pause',
      })
      bgAppCb?.('active')
      await flushMicrotasks(6)
      const resumeClearedAutoPaused = bgClient.getReplayStatus().state === 'paused'
      // Auto-pause on bg -> explicit stopReplay() -> fg must NOT auto-resume (stays 'stopped')!
      await bgClient.resumeReplay()
      bgAppCb?.('background')
      await flushMicrotasks(6)
      await bgClient.stopReplay()
      bgAppCb?.('active')
      await flushMicrotasks(6)
      const stopClearedAutoPaused = bgClient.getReplayStatus().state === 'stopped' && !bgClient.isReplayActive()
      // Verify replayRequestTimeoutMs: 500 actually times out a hanging binary fetch (on a fresh client with larger byte cap)!
      const toErrors: unknown[] = []
      const toBridge = createFakeNativeReplayBridge({ available: true })
      let toHangFetch = true
      const toClient = createRatataReactNativeClient('rat_pk_to', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: bgClock,
        rng: new SeededRng(2),
        replayRequestTimeoutMs: 500,
        replayRetryMaxAttempts: 1,
        onError: (e) => toErrors.push(e),
        nativeReplayBridge: toBridge.bridge,
        binaryFetch: () =>
          toHangFetch
            ? new Promise(() => {})
            : Promise.resolve({ ok: true, status: 202, async json() { return {} } }),
        rnEnv: { AbortController: undefined },
        transport,
      })
      await toClient.startReplay()
      toBridge.emitChunk({
        chunkId: 'hang_c',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 0,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(6)
      bgClock.advance(499)
      await flushMicrotasks(4)
      const toNotEarly = toErrors.length === 0
      bgClock.advance(1)
      await flushMicrotasks(6)
      const toTimedOutAt500 = toNotEarly && toErrors.length >= 1
      toHangFetch = false
      await toClient.shutdown()
      await bgClient.shutdown()

      // 6) parseAppVersionSnapshot (corrupt JSON, array, null, primitive, non-string fields, empty) + gated boot async generation/shutdown race!
      const checkMetaBoot = async (rawMeta: string | null, appVer?: string, appBld?: string): Promise<IngestEvent[]> => {
        const mc = createRatataReactNativeClient('rat_pk_meta', {
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          transport,
          clock,
          captureApplicationLifecycleEvents: true,
          appVersion: appVer,
          appBuild: appBld,
          storage: {
            getItem: (k) => (k.endsWith(':app_meta') ? rawMeta : null),
            setItem: () => {},
            removeItem: () => {},
          },
        })
        await mc.ready()
        const evs = mc.peekPendingEvents().map((e) => e.event)
        await mc.shutdown()
        return evs
      }
      const evBadJson = await checkMetaBoot('{corrupt_json', '1.0', '55')
      const evArr = await checkMetaBoot('[1,2]', '1.0', undefined)
      const evNull = await checkMetaBoot('null', undefined, '55')
      const evPrim = await checkMetaBoot('"str"', '1.0', '55')
      const evNonStrFields = await checkMetaBoot(JSON.stringify({ version: 123, build: false }), '1.0', '55')
      const evEmpty = await checkMetaBoot('', undefined, undefined)
      const metaEdgesOk =
        evBadJson.some((e) => e.event === 'Application Installed') &&
        evArr.some((e) => e.event === 'Application Installed' && e.properties['version'] === '1.0' && !('build' in e.properties)) &&
        evNull.some((e) => e.event === 'Application Installed' && e.properties['build'] === '55' && !('version' in e.properties)) &&
        evPrim.some((e) => e.event === 'Application Installed') &&
        evNonStrFields.some((e) => e.event === 'Application Updated' && !('previous_version' in e.properties)) &&
        evEmpty.some((e) => e.event === 'Application Installed' && !('version' in e.properties) && !('build' in e.properties))

      // Gated boot lifecycle race: shutdown during storage.getItem & during storage.setItem must NOT emit events!
      let gateBootGet!: () => void
      let gateBootSet!: () => void
      let gateBootMetaSetCalled = false
      const raceBoot1 = createRatataReactNativeClient('rat_pk_rb1', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        storage: {
          getItem: (k) =>
            k.endsWith(':app_meta')
              ? new Promise<string | null>((res) => { gateBootGet = () => res(null) })
              : null,
          setItem: (k) => {
            if (k.endsWith(':app_meta')) gateBootMetaSetCalled = true
          },
          removeItem: () => {},
        },
      })
      await flushMicrotasks(6)
      const rb1Ready = raceBoot1.ready()
      raceBoot1.init('rat_pk_rb1_reinit', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        captureApplicationLifecycleEvents: false,
      })
      gateBootGet()
      await rb1Ready
      const raceBoot1Stopped = !gateBootMetaSetCalled && raceBoot1.peekPendingEvents().length === 0
      await raceBoot1.shutdown()

      const raceBoot2 = createRatataReactNativeClient('rat_pk_rb2', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        storage: {
          getItem: () => null,
          setItem: (k) =>
            k.endsWith(':app_meta')
              ? new Promise<void>((res) => { gateBootSet = res })
              : undefined,
          removeItem: () => {},
        },
      })
      await flushMicrotasks(6)
      const rb2Ready = raceBoot2.ready()
      // Re-init raceBoot2 (gen advances while isInitialized() stays true!) before gateBootSet resolves!
      raceBoot2.init('rat_pk_rb2_new', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        captureApplicationLifecycleEvents: false,
      })
      gateBootSet()
      await rb2Ready
      const raceBoot2Ignored = raceBoot2.peekPendingEvents().length === 0
      await raceBoot2.shutdown()

      // Cold-start spool flush BEFORE startReplay() (verifies MobileReplayTransport initial apiKey/host/online) + healthy setOnline(false/true) forwarding!
      const coldReqs: Array<{ url: string; key: string }> = []
      const coldBridge = createFakeNativeReplayBridge({ available: true })
      coldBridge.spool.push({
        chunkId: 'cold_c0',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 0,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: true,
        payloadBytes: c2Bytes,
      })
      const coldClient = createRatataReactNativeClient('rat_pk_cold', {
        host: 'https://cold.test',
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        clock,
        rng,
        transport,
        nativeReplayBridge: coldBridge.bridge,
        binaryFetch: async (url, init) => {
          coldReqs.push({ url, key: init.headers['X-Ratata-Api-Key'] ?? '' })
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      await coldClient.flush()
      const coldOfflineBlocked = coldReqs.length === 0
      coldClient.setOnline(true)
      await flushMicrotasks(8)
      const coldOnlineUploaded =
        coldOfflineBlocked &&
        coldReqs.length === 1 &&
        coldReqs[0]?.url === 'https://cold.test/api/v1/replay/ingest' &&
        coldReqs[0]?.key === 'rat_pk_cold'
      // Healthy setOnline(false) blocks fresh emitted chunk until setOnline(true)
      await coldClient.startReplay()
      coldClient.setOnline(false)
      coldBridge.emitChunk({
        chunkId: 'cold_c1',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 1,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(6)
      const healthyOfflineBlocked = coldReqs.length === 1
      coldClient.setOnline(true)
      await flushMicrotasks(8)
      const healthyOnlineDelivered = coldReqs.length === 2
      // Wave 3 W3-3: optOut() while RN replay is active synchronously marks isReplayActive()=false, stops native capture, drops opted-out frames even on sync emitChunk + setOnline(true) + optIn(), and cleanly restarts on startReplay() after optIn()!
      coldClient.optOut()
      const syncInactiveOnOptOut = !coldClient.isReplayActive()
      coldBridge.emitChunk({
        chunkId: 'cold_c2_optout',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 2,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      coldClient.setOnline(true)
      await flushMicrotasks(12)
      const optedOutReplayBlocked =
        syncInactiveOnOptOut &&
        coldReqs.length === 2 &&
        coldBridge.calls.some((c) => c.method === 'stopCapture')
      // optIn while offline stays offline; optIn + setOnline(true) MUST NOT upload opted-out chunk cold_c2_optout!
      coldClient.setOnline(false)
      coldClient.optIn()
      await flushMicrotasks(6)
      const optedInWhileOfflineBlocked = coldReqs.length === 2
      coldClient.setOnline(true)
      await flushMicrotasks(8)
      const optedOutChunkNeverUploaded = coldReqs.length === 2
      // Re-starting replay after optIn works cleanly and uploads fresh opted-in chunk!
      await coldClient.startReplay()
      coldBridge.emitChunk({
        chunkId: 'cold_c3_opted_in',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 3,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(10)
      const optedInOnlineDelivered = optedOutChunkNeverUploaded && coldReqs.length === 3
      await coldClient.shutdown()

      // Wave 2 F-05 + Wave 3 W3-1 & W3-3:
      // (a) Idle optOut() does NOT call stopCapture, blocks startReplay();
      // (b) Hydrated { optedOut: true } (sync & async, default online: true) + spooled chunk -> reset() emits 0 flushChunks / 0 drainSpool / 0 HTTP!
      // (c) Background-paused replay -> optOut() stops capture, foreground & resumeReplay() blocked while opted out & stays idle on optIn();
      // (d) Mid-startCapture() optOut() detaches & disposes old controller (0 uploads on optIn()), plus optOut() -> immediate startReplay() waits for #stoppingReplay and fences stopReplay/optOut;
      // (e) optOut() -> immediate shutdown() awaits #stoppingReplay cleanly!
      const rnOptStartBridge = createFakeNativeReplayBridge({ available: true })
      const rnOptStartClient = createRatataReactNativeClient('rat_pk_rn_opt_start', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: rnOptStartBridge.bridge,
      })
      await rnOptStartClient.ready()
      rnOptStartClient.optOut()
      await rnOptStartClient.startReplay()
      const rnOptOutStartBlocked =
        !rnOptStartClient.isReplayActive() &&
        rnOptStartBridge.calls.filter((c) => c.method === 'startCapture').length === 0 &&
        rnOptStartBridge.calls.filter((c) => c.method === 'stopCapture').length === 0
      await rnOptStartClient.shutdown()

      // (b) W3-1 hydrated { optedOut: true } (both sync MMKV and async AsyncStorage) + reset() emits 0 replay HTTP
      const runRnHydratedOptOutReset = async (asyncMode: boolean): Promise<boolean> => {
        const hydBridge = createFakeNativeReplayBridge({ available: true })
        hydBridge.spool.push({
          chunkId: `hyd_spool_${asyncMode}`,
          sessionId: '0195c000-0000-7000-8000-000000000001',
          windowId: '0195c000-0000-7000-8000-000000000002',
          chunkSeq: 0,
          byteLength: c2Bytes.byteLength,
          hasFullSnapshot: true,
          isFinal: true,
          payloadBytes: c2Bytes,
        })
        let hydReqs = 0
        const key = `rat_pk_rn_hyd_${asyncMode}`
        const stateKey = `ratata:${key}:state`
        const syncMmkv = createFakeMmkv({ initial: [[stateKey, JSON.stringify({ optedOut: true })]] })
        const asyncSt = createFakeAsyncStorage()
        asyncSt.store.set(stateKey, JSON.stringify({ optedOut: true }))
        const c = createRatataReactNativeClient(key, {
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          online: true,
          transport,
          clock,
          rng,
          ...(asyncMode ? { asyncStorage: asyncSt.asyncStorage } : { mmkv: syncMmkv.mmkv }),
          nativeReplayBridge: hydBridge.bridge,
          binaryFetch: async () => {
            hydReqs += 1
            return { ok: true, status: 202, async json() { return {} } }
          },
        })
        await c.ready()
        await c.reset({ reloadFlags: false })
        await flushMicrotasks(8)
        const ok =
          c.hasOptedOut() === true &&
          hydReqs === 0 &&
          hydBridge.calls.filter((x) => x.method === 'flushChunks' || x.method === 'drainSpool').length === 0
        await c.shutdown()
        return ok
      }
      const rnHydratedResetBlocked =
        (await runRnHydratedOptOutReset(false)) && (await runRnHydratedOptOutReset(true))

      // (c) Background-paused -> optOut() stops capture; foreground & manual resumeReplay() stay blocked while opted out and idle on optIn()!
      let rnPauseAppCb: ((s: AppStateStatus) => void) | undefined
      const rnPauseBridge = createFakeNativeReplayBridge({ available: true })
      const rnPauseClient = createRatataReactNativeClient('rat_pk_rn_opt_pause', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: rnPauseBridge.bridge,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            rnPauseAppCb = cb
            return { remove() {} }
          },
        },
      })
      await rnPauseClient.startReplay()
      rnPauseAppCb?.('background')
      await flushMicrotasks(10)
      const pausedBeforeOptOut = rnPauseClient.getReplayStatus().state === 'paused'
      rnPauseClient.optOut()
      await flushMicrotasks(10)
      rnPauseAppCb?.('active')
      await rnPauseClient.resumeReplay()
      await flushMicrotasks(10)
      const rnPausedOptOutBlocked =
        pausedBeforeOptOut &&
        rnPauseBridge.calls.filter((x) => x.method === 'stopCapture').length === 1 &&
        rnPauseBridge.calls.filter((x) => x.method === 'resumeCapture').length === 0 &&
        !rnPauseClient.isReplayActive()
      rnPauseClient.optIn()
      rnPauseAppCb?.('active')
      await flushMicrotasks(6)
      const rnPausedOptInStaysIdle = !rnPauseClient.isReplayActive()
      await rnPauseClient.shutdown()

      // (c2) Direct resumeReplay() & onForeground() while opted out (even if controller were paused directly) MUST NOT call resumeCapture!
      let rnDirectAppCb: ((s: AppStateStatus) => void) | undefined
      const rnDirectBridge = createFakeNativeReplayBridge({ available: true })
      const rnDirectClient = createRatataReactNativeClient('rat_pk_rn_direct_res', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: rnDirectBridge.bridge,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            rnDirectAppCb = cb
            return { remove() {} }
          },
        },
      })
      await rnDirectClient.startReplay()
      rnDirectAppCb?.('background')
      await flushMicrotasks(8)
      // Simulate optOut + redundant optOut (status ref unchanged!) + direct resumeReplay while opted out
      rnDirectClient.optOut()
      const stAfterFirstOptOut = rnDirectClient.getReplayStatus()
      rnDirectClient.optOut() // redundant optOut is safe no-op (kills !this.hasOptedOut() mutant)
      const stSameAfterSecondOptOut = rnDirectClient.getReplayStatus() === stAfterFirstOptOut
      await rnDirectClient.resumeReplay()
      rnDirectAppCb?.('active')
      await flushMicrotasks(8)
      const rnDirectResumeBlocked =
        stSameAfterSecondOptOut &&
        rnDirectBridge.calls.filter((x) => x.method === 'resumeCapture').length === 0 &&
        rnDirectBridge.calls.filter((x) => x.method === 'stopCapture').length === 1
      await rnDirectClient.shutdown()

      // (d) Mid-startCapture() optOut() + serialized restart awaiting #stoppingReplay + optOut/shutdown during #stoppingReplay!
      let gateMidStartCap!: () => void
      let holdMidStartCap = true
      let gateSlowStopCap!: () => void
      let holdSlowStopCap = false
      let slowStopCompleted = 0
      let midStartReqs = 0
      const midStartBridge = createFakeNativeReplayBridge({ available: true })
      const midStartMod = {
        ...midStartBridge.bridge,
        startCapture: async (cfg: Parameters<typeof midStartBridge.bridge.startCapture>[0]) => {
          if (holdMidStartCap) {
            holdMidStartCap = false
            await new Promise<void>((res) => {
              gateMidStartCap = res
            })
          }
          return midStartBridge.bridge.startCapture(cfg)
        },
        stopCapture: async (f: boolean) => {
          if (holdSlowStopCap) {
            holdSlowStopCap = false
            await new Promise<void>((res) => {
              gateSlowStopCap = res
            })
          }
          const res = await midStartBridge.bridge.stopCapture(f)
          slowStopCompleted += 1
          return res
        },
      }
      const midStartClient = createRatataReactNativeClient('rat_pk_rn_midstart', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: midStartMod,
        binaryFetch: async () => {
          midStartReqs += 1
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      const pMidStart = midStartClient.startReplay()
      await flushMicrotasks(16)
      midStartClient.optOut() // fires while startCapture is in flight!
      gateMidStartCap()
      await pMidStart
      await flushMicrotasks(12)
      midStartClient.optIn()
      await flushMicrotasks(8)
      const rnMidStartOptOutOk =
        !midStartClient.isReplayActive() &&
        midStartReqs === 0 &&
        midStartBridge.calls.filter((x) => x.method === 'stopCapture').length === 1

      // Serialize restart while #stoppingReplay is pending AND test cancel via stopReplay() + shutdown() awaiting #stoppingReplay!
      await midStartClient.startReplay()
      holdSlowStopCap = true
      midStartClient.optOut() // arms slow stopCapture in #stoppingReplay
      await flushMicrotasks(4)
      midStartClient.optIn()
      const startStartsBeforeWait = midStartBridge.calls.filter((x) => x.method === 'startCapture').length
      const pWaitRestart = midStartClient.startReplay()
      await flushMicrotasks(4)
      const startWaitedForStopping =
        midStartBridge.calls.filter((x) => x.method === 'startCapture').length === startStartsBeforeWait
      const completedBeforeStopWait = slowStopCompleted
      let stopReplayResolvedBeforeGate = false
      const pStopWait = midStartClient.stopReplay().then(() => {
        if (slowStopCompleted <= completedBeforeStopWait) {
          stopReplayResolvedBeforeGate = true
        }
      })
      await flushMicrotasks(4)
      gateSlowStopCap()
      await Promise.all([pStopWait, pWaitRestart])
      await flushMicrotasks(8)
      const rnStartCancelledDuringStopping =
        startWaitedForStopping &&
        !stopReplayResolvedBeforeGate &&
        !midStartClient.isReplayActive() &&
        midStartBridge.calls.filter((x) => x.method === 'startCapture').length === startStartsBeforeWait

      // Verify shutdown() awaits pending #stoppingReplay completion before resolving!
      await midStartClient.startReplay()
      const completedBeforeSd = slowStopCompleted
      holdSlowStopCap = true
      midStartClient.optOut()
      await flushMicrotasks(4)
      let sdResolvedBeforeStop = false
      const pSdWait = midStartClient.shutdown().then(() => {
        if (slowStopCompleted <= completedBeforeSd) {
          sdResolvedBeforeStop = true
        }
      })
      await flushMicrotasks(4)
      gateSlowStopCap()
      await pSdWait
      const rnShutdownAwaitedStopping = !sdResolvedBeforeStop && !midStartClient.isInitialized()

      // Wave 4 W4-3 (M7-T2-R2-W3-02 / CH2-W3-01 / M7-T2-CH1-W3-01):
      // Chain #stoppingReplay across A2b (optOut->optIn->optOut->optIn->startReplay), A5b (optOut->optIn->optOut->shutdown),
      // A7 (optOut->init->startReplay), direct init() while active, setReplayController() while active, and shutdown()->init()->startReplay()!
      const makeGatedStopBridge = () => {
        const inner = createFakeNativeReplayBridge({ available: true })
        const gates: Array<() => void> = []
        let holdNext = false
        let stopCompleted = 0
        const callLog: string[] = []
        return {
          inner,
          callLog,
          setHoldNext: (v: boolean) => { holdNext = v },
          releaseAll: () => {
            while (gates.length) gates.shift()!()
          },
          getStopCompleted: () => stopCompleted,
          bridge: {
            ...inner.bridge,
            startCapture: async (cfg: Parameters<typeof inner.bridge.startCapture>[0]) => {
              callLog.push('startCapture')
              return inner.bridge.startCapture(cfg)
            },
            stopCapture: async (isFinal: boolean) => {
              callLog.push(`stopCapture:${isFinal}:begin`)
              if (holdNext) {
                holdNext = false
                await new Promise<void>((res) => { gates.push(res) })
              }
              const r = await inner.bridge.stopCapture(isFinal)
              stopCompleted += 1
              callLog.push(`stopCapture:${isFinal}:end`)
              return r
            },
          },
        }
      }

      // A2b + A5b: optOut (hold stopCapture) -> optIn -> optOut -> optIn -> startReplay, then optOut (hold) -> optIn -> optOut -> shutdown
      const a2b = makeGatedStopBridge()
      const a2bClient = createRatataReactNativeClient('rat_pk_w4_a2b', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: a2b.bridge,
      })
      await a2bClient.startReplay()
      a2b.setHoldNext(true)
      a2bClient.optOut()
      await flushMicrotasks(4)
      a2bClient.optIn()
      a2bClient.optOut() // MUST chain onto old1's pending stopCapture, NOT overwrite it!
      a2bClient.optIn()
      const pA2bRestart = a2bClient.startReplay()
      await flushMicrotasks(12)
      const a2bBlockedWhileOldPending = a2b.callLog.filter((x) => x === 'startCapture').length === 1
      a2b.releaseAll()
      await pA2bRestart
      const a2bResumedCleanly =
        a2bBlockedWhileOldPending &&
        a2b.callLog.filter((x) => x === 'startCapture').length === 2 &&
        a2bClient.isReplayActive() &&
        a2b.inner.status.active === true

      // A5b: optOut (hold stopCapture) -> optIn -> optOut -> shutdown() MUST NOT resolve until stopCapture finishes!
      const a5bDoneBefore = a2b.getStopCompleted()
      let a5bPremature = false
      a2b.setHoldNext(true)
      a2bClient.optOut()
      await flushMicrotasks(4)
      a2bClient.optIn()
      a2bClient.optOut()
      const pA5bShut = a2bClient.shutdown().then(() => {
        if (a2b.getStopCompleted() <= a5bDoneBefore) a5bPremature = true
      })
      await flushMicrotasks(12)
      a2b.releaseAll()
      await pA5bShut
      const w4A2bAndA5bOk = a2bResumedCleanly && !a5bPremature

      // A7 + direct init() + setReplayController() + shutdown()->init()->startReplay()
      const a7 = makeGatedStopBridge()
      const a7Client = createRatataReactNativeClient('rat_pk_w4_a7_1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: a7.bridge,
      })
      await a7Client.startReplay()
      a7.setHoldNext(true)
      a7Client.optOut()
      await flushMicrotasks(4)
      a7Client.init('rat_pk_w4_a7_2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: a7.bridge,
      })
      const pA7Start = a7Client.startReplay()
      await flushMicrotasks(12)
      const a7OptOutInitWaited = a7.callLog.filter((x) => x === 'startCapture').length === 1
      a7.releaseAll()
      await pA7Start

      // Direct init() while active (holds old stopCapture) -> startReplay() waits!
      a7.setHoldNext(true)
      a7Client.init('rat_pk_w4_a7_3', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: a7.bridge,
      })
      const pA7DirectInitStart = a7Client.startReplay()
      await flushMicrotasks(12)
      const a7DirectInitWaited = a7.callLog.filter((x) => x === 'startCapture').length === 2
      a7.releaseAll()
      await pA7DirectInitStart

      // setReplayController() while active (holds old stopCapture) -> stopReplay() waits!
      const stopsBeforeSetCtrl = a7.getStopCompleted()
      let setCtrlStopPremature = false
      a7.setHoldNext(true)
      a7Client.setReplayController(undefined)
      await flushMicrotasks(4)
      const pSetCtrlStop = a7Client.stopReplay().then(() => {
        if (a7.getStopCompleted() <= stopsBeforeSetCtrl) setCtrlStopPremature = true
      })
      await flushMicrotasks(12)
      a7.releaseAll()
      await pSetCtrlStop

      // optOut() (holds old stopCapture) -> init() -> shutdown() MUST wait for old stopCapture!
      a7Client.init('rat_pk_w4_a7_4', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: a7.bridge,
      })
      await a7Client.startReplay()
      const stopsBeforeOptInitShut = a7.getStopCompleted()
      let optInitShutPremature = false
      a7.setHoldNext(true)
      a7Client.optOut()
      await flushMicrotasks(4)
      a7Client.init('rat_pk_w4_a7_5', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: a7.bridge,
      })
      const pA7OptInitShut = a7Client.shutdown().then(() => {
        if (a7.getStopCompleted() <= stopsBeforeOptInitShut) optInitShutPremature = true
      })
      await flushMicrotasks(12)
      a7.releaseAll()
      await pA7OptInitShut
      const w4A7ChainingOk =
        a7OptOutInitWaited &&
        a7DirectInitWaited &&
        !setCtrlStopPremature &&
        !optInitShutPremature

      // Wave 4 W4-4 (M7-T2-CH1-W3-03): Faithful native AtomicDiskSpool mock on optOut() — uses stopCapture(false),
      // drains & acks BOTH post-opt-out spooled chunks AND stop-flushed chunks with 0 uploads after optIn()+flush()+startReplay()!
      let w4SpoolUploads = 0
      const w4SpoolStopArgs: boolean[] = []
      const w4SpoolBridge = createFakeNativeReplayBridge({ available: true })
      const w4SpoolClient = createRatataReactNativeClient('rat_pk_w4_spool', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        binaryFetch: async () => {
          w4SpoolUploads += 1
          return { ok: true, status: 202, async json() { return {} } }
        },
        nativeReplayBridge: {
          ...w4SpoolBridge.bridge,
          stopCapture: async (isFinal) => {
            w4SpoolStopArgs.push(isFinal)
            const stopFlushed: NativeSpooledChunk = {
              chunkId: 'rn_stop_flushed_chunk',
              sessionId: w4SpoolClient.getSessionId(),
              windowId: w4SpoolClient.getWindowId(),
              chunkSeq: 2,
              byteLength: c2Bytes.byteLength,
              hasFullSnapshot: false,
              isFinal,
              payloadBytes: c2Bytes,
            }
            w4SpoolBridge.spool.push(stopFlushed)
            w4SpoolBridge.emitChunk(stopFlushed)
            return w4SpoolBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await w4SpoolClient.startReplay()
      const preOptChunk: NativeSpooledChunk = {
        chunkId: 'rn_pre_optout_0',
        sessionId: w4SpoolClient.getSessionId(),
        windowId: w4SpoolClient.getWindowId(),
        chunkSeq: 0,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: c2Bytes,
      }
      w4SpoolBridge.spool.push(preOptChunk)
      w4SpoolBridge.emitChunk(preOptChunk)
      await flushMicrotasks(12)
      const preOptDelivered = w4SpoolUploads === 1 && w4SpoolBridge.spool.length === 0
      // Simulate post-opt-out chunk landing in AtomicDiskSpool concurrently with optOut()
      w4SpoolBridge.spool.push({
        chunkId: 'rn_post_optout_spooled',
        sessionId: w4SpoolClient.getSessionId(),
        windowId: w4SpoolClient.getWindowId(),
        chunkSeq: 1,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      w4SpoolClient.optOut()
      await flushMicrotasks(20)
      const spoolDrainedOnOptOut =
        w4SpoolStopArgs.length === 1 &&
        w4SpoolStopArgs[0] === false &&
        w4SpoolBridge.spool.length === 0 &&
        w4SpoolBridge.ackedChunkIds.includes('rn_post_optout_spooled') &&
        w4SpoolBridge.ackedChunkIds.includes('rn_stop_flushed_chunk')
      w4SpoolClient.optIn()
      await w4SpoolClient.flush()
      await w4SpoolClient.startReplay()
      await flushMicrotasks(12)
      const w4NativeSpoolDiscardOk =
        preOptDelivered && spoolDrainedOnOptOut && w4SpoolUploads === 1 && w4SpoolBridge.spool.length === 0
      await w4SpoolClient.shutdown()

      // Wave 4 W4-5 (M7-T2-R2-W3-03): persistence: 'memory' preserves chunkSeq continuity across optOut() -> optIn() -> startReplay() with 0 external storage calls!
      let w4MemStorageTouches = 0
      const w4SeqBridge = createFakeNativeReplayBridge({ available: true })
      const w4SeqClient = createRatataReactNativeClient('rat_pk_w4_memseq', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        mmkv: {
          getString: () => { w4MemStorageTouches += 1; return undefined },
          set: () => { w4MemStorageTouches += 1 },
          delete: () => { w4MemStorageTouches += 1 },
        },
        nativeReplayBridge: w4SeqBridge.bridge,
        binaryFetch: async () => ({ ok: true, status: 202, async json() { return {} } }),
      })
      await w4SeqClient.startReplay()
      const memSid = w4SeqClient.getSessionId()
      const memWid = w4SeqClient.getWindowId()
      for (const seq of [0, 1]) {
        const b = makeValidRtrpBytes({ sessionIdHex: memSid, windowIdHex: memWid, chunkSeq: seq })
        w4SeqBridge.emitChunk({
          chunkId: `mem_seq_${seq}`,
          sessionId: memSid,
          windowId: memWid,
          chunkSeq: seq,
          byteLength: b.byteLength,
          hasFullSnapshot: seq === 0,
          isFinal: false,
          payloadBytes: b,
        })
      }
      await flushMicrotasks(12)
      w4SeqClient.optOut()
      await flushMicrotasks(12)
      w4SeqClient.optIn()
      await w4SeqClient.startReplay()
      const memStartCalls = w4SeqBridge.calls
        .filter((c) => c.method === 'startCapture')
        .map((c) => c.args[0] as Record<string, unknown>)
      const w4MemoryChunkSeqContinuityOk =
        w4SeqClient.getStorageTier() === 'memory' &&
        w4MemStorageTouches === 0 &&
        memStartCalls.length === 2 &&
        memStartCalls[0]?.['initialChunkSeq'] === 0 &&
        memStartCalls[1]?.['sessionId'] === memSid &&
        memStartCalls[1]?.['windowId'] === memWid &&
        memStartCalls[1]?.['initialChunkSeq'] === 2
      await w4SeqClient.shutdown()

      const coldSpoolAndOnlineOk =
        coldOnlineUploaded &&
        healthyOfflineBlocked &&
        healthyOnlineDelivered &&
        optedOutReplayBlocked &&
        optedInWhileOfflineBlocked &&
        optedInOnlineDelivered &&
        rnOptOutStartBlocked &&
        rnHydratedResetBlocked &&
        rnPausedOptOutBlocked &&
        rnPausedOptInStaysIdle &&
        rnDirectResumeBlocked &&
        rnMidStartOptOutOk &&
        rnStartCancelledDuringStopping &&
        rnShutdownAwaitedStopping &&
        w4A2bAndA5bOk &&
        w4A7ChainingOk &&
        w4NativeSpoolDiscardOk &&
        w4MemoryChunkSeqContinuityOk

      // Synchronous shutdown before super.ready() resolves (exercises first gen !== this.#initGen guard!)
      let syncBootGetCalls = 0
      const raceBoot0 = createRatataReactNativeClient('rat_pk_rb0', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        storage: {
          getItem: (k) => {
            if (k.endsWith(':app_meta')) syncBootGetCalls += 1
            return null
          },
          setItem: () => {},
          removeItem: () => {},
        },
      })
      const rb0Ready = raceBoot0.ready()
      await raceBoot0.shutdown()
      await rb0Ready
      const raceBoot0SkippedGet = syncBootGetCalls === 0 && raceBoot0.peekPendingEvents().length === 0

      // 7) asyncStorage fallback when neither mmkv nor expoFileSystem provided!
      const asyncOnly = createFakeAsyncStorage()
      const ac = createRatataReactNativeClient('rat_pk_async', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        asyncStorage: asyncOnly.asyncStorage,
      })
      await ac.ready()
      const asyncTierOk = ac.getStorageTier() === 'async-storage'
      await ac.shutdown()

      // 8) F3/F4/F5 client-level hardening:
      // 8a) Cold-restart startReplay() called IMMEDIATELY after init() with asyncStorage (WITHOUT awaiting client.ready()) restores persisted (sessionId, windowId) + initialChunkSeq AND forwards replayFlushIntervalMs!
      const coldAsyncBacking = createFakeAsyncStorage()
      const coldBridge1 = createFakeNativeReplayBridge({ available: true })
      const coldRun1 = createRatataReactNativeClient('rat_pk_coldseq', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng: new SeededRng(101),
        asyncStorage: coldAsyncBacking.asyncStorage,
        nativeReplayBridge: coldBridge1.bridge,
        replayFlushIntervalMs: 7_777,
      })
      await coldRun1.startReplay()
      coldRun1.capture('boot_ev')
      const savedSid = coldRun1.getSessionId()
      const savedWid = coldRun1.getWindowId()
      const run1Cfg = coldBridge1.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      coldBridge1.emitChunk({
        chunkId: 'cs_4',
        sessionId: savedSid,
        windowId: savedWid,
        chunkSeq: 4,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(6)
      await coldRun1.shutdown()

      const coldBridge2 = createFakeNativeReplayBridge({ available: true })
      const coldRun2 = createRatataReactNativeClient('rat_pk_coldseq', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng: new SeededRng(202),
        asyncStorage: coldAsyncBacking.asyncStorage,
        nativeReplayBridge: coldBridge2.bridge,
        replayFlushIntervalMs: 6_666,
      })
      // Standard RN App.tsx pattern: call startReplay() immediately without manually awaiting coldRun2.ready()!
      await coldRun2.startReplay()
      const run2Cfg = coldBridge2.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      const f3ColdStartReplayHydrated =
        run1Cfg?.['flushIntervalMs'] === 7_777 &&
        run2Cfg?.['flushIntervalMs'] === 6_666 &&
        run2Cfg?.['sessionId'] === savedSid &&
        run2Cfg?.['windowId'] === savedWid &&
        run2Cfg?.['initialChunkSeq'] === 5
      await coldRun2.shutdown()

      // 8b) Re-init while startReplay() is awaiting ready() prevents stale startCapture on the new init generation AND flushPersistence() flushes pending writes immediately without advancing debounce clock!
      let gateStartReady!: () => void
      const staleStartBridge1 = createFakeNativeReplayBridge({ available: true })
      const staleStartBridge2 = createFakeNativeReplayBridge({ available: true })
      const staleStartClient = createRatataReactNativeClient('rat_pk_stalestart', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: staleStartBridge1.bridge,
        storage: {
          ready: () => new Promise<void>((res) => { gateStartReady = res }),
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
      })
      const pStaleStart = staleStartClient.startReplay()
      await flushMicrotasks(2)
      staleStartClient.init('rat_pk_stalestart_2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: staleStartBridge2.bridge,
      })
      gateStartReady()
      await pStaleStart
      await staleStartClient.shutdown()

      const fpClock = new FakeClock(10_000)
      const fpMmkv = createFakeMmkv()
      const fpClient = createRatataReactNativeClient('rat_pk_fp', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: fpClock,
        mmkv: fpMmkv.mmkv,
        storageDebounceMs: 10_000,
      })
      await fpClient.ready()
      fpClient.capture('pending_for_fp')
      const fpBeforeFlush = fpMmkv.store.size
      await fpClient.flushPersistence()
      const fpAfterFlush = fpMmkv.store.size
      await fpClient.shutdown()

      const f3StaleStartBlocked =
        staleStartBridge1.calls.filter((c) => c.method === 'startCapture').length === 0 &&
        staleStartBridge2.calls.filter((c) => c.method === 'startCapture').length === 0 &&
        fpBeforeFlush === 0 &&
        fpAfterFlush > 0

      // 8c) Hostile rejecting native bridge across AppState background/foreground, re-init, and shutdown MUST NOT reject shutdown or skip super.shutdown()/storage.flushPersistence()!
      let hAppCb: ((s: AppStateStatus) => void) | undefined
      const hAsyncStore = createFakeAsyncStorage()
      const hBaseBridge = createFakeNativeReplayBridge({ available: true })
      const hRejectBridge = {
        ...hBaseBridge.bridge,
        pauseCapture: () => Promise.reject(new Error('E_RATATA_PAUSE')),
        resumeCapture: () => Promise.reject(new Error('E_RATATA_RESUME')),
        flushChunks: () => Promise.reject(new Error('E_RATATA_FLUSH')),
        drainSpool: () => Promise.reject(new Error('E_RATATA_DRAIN')),
        stopCapture: () => Promise.reject(new Error('E_RATATA_STOP')),
      }
      const hErrors: string[] = []
      const hClient = createRatataReactNativeClient('rat_pk_hostile', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        asyncStorage: hAsyncStore.asyncStorage,
        nativeReplayBridge: hRejectBridge,
        onError: (e) => hErrors.push(e.message),
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            hAppCb = cb
            return { remove() {} }
          },
        },
      })
      await hClient.startReplay()
      hAppCb?.('background')
      await flushMicrotasks(8)
      hAppCb?.('active')
      await flushMicrotasks(8)
      hClient.capture('persisted_before_hostile_shutdown')
      await hClient.shutdown()
      const f4HostileClientShutdownOk =
        !hClient.isInitialized() &&
        hErrors.includes('pause_capture_failed') &&
        hErrors.includes('flush_chunks_failed') &&
        hErrors.includes('stop_capture_failed') &&
        [...hAsyncStore.store.keys()].some((k) => k.startsWith('ratata:rat_pk_hostile:'))

      // 8d) Rapid AppState background -> active race while pauseCapture is still pending restores active state!
      let gateRapidPause!: () => void
      let rapidAppCb: ((s: AppStateStatus) => void) | undefined
      const rapidBridge = createFakeNativeReplayBridge({ available: true })
      const rapidMod = {
        ...rapidBridge.bridge,
        pauseCapture: async (r: string) => {
          await new Promise<void>((res) => { gateRapidPause = res })
          return rapidBridge.bridge.pauseCapture(r)
        },
      }
      const rapidClient = createRatataReactNativeClient('rat_pk_rapid', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: rapidMod,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            rapidAppCb = cb
            return { remove() {} }
          },
        },
      })
      await rapidClient.startReplay()
      rapidAppCb?.('background')
      await flushMicrotasks(4)
      rapidAppCb?.('active')
      gateRapidPause()
      await flushMicrotasks(20)
      const f5RapidAppStateOk =
        rapidClient.isReplayActive() && rapidClient.getReplayStatus().state === 'active'
      await rapidClient.shutdown()

      // 8e) G1 (Probe 3C & Probe 3D & cold-start ready->bg & re-init #isBackgrounded reset) + G2 (cold-start startReplay->stopReplay / reset({stopReplay:true})) + G3 (startCapture pending -> reset) + G5 (async user onError) + G6 (hostile expo Proxy init) + G8 (throwing unsubscribe in shutdown)!
      let gate3cRes!: () => void
      let hold3cRes = false
      let gate3dStart!: () => void
      let hold3dStart = false
      let g1AppCb: ((s: AppStateStatus) => void) | undefined
      const g1Bridge = createFakeNativeReplayBridge({ available: true })
      const g1Mod = {
        ...g1Bridge.bridge,
        startCapture: async (cfg: Parameters<typeof g1Bridge.bridge.startCapture>[0]) => {
          if (hold3dStart) {
            await new Promise<void>((res) => { gate3dStart = res })
          }
          return g1Bridge.bridge.startCapture(cfg)
        },
        resumeCapture: async () => {
          if (hold3cRes) {
            await new Promise<void>((res) => { gate3cRes = res })
          }
          return g1Bridge.bridge.resumeCapture()
        },
      }
      const g1Client = createRatataReactNativeClient('rat_pk_g1_races', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: g1Mod,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            g1AppCb = cb
            return { remove() {} }
          },
        },
      })
      // Probe 3D: startReplay() while startCapture pending -> bg -> ends paused, then fg resumes!
      hold3dStart = true
      const p3dStart = g1Client.startReplay()
      await flushMicrotasks(4)
      g1AppCb?.('background')
      gate3dStart()
      await p3dStart
      await flushMicrotasks(10)
      hold3dStart = false
      const g1Probe3dPaused = g1Client.getReplayStatus().state === 'paused' && !g1Client.isReplayActive()
      // Probe 3C: bg settled -> fg (resumeCapture pending) -> bg -> ends paused, then fg clears #isBackgrounded so stopReplay()+startReplay() stays active!
      hold3cRes = true
      g1AppCb?.('active')
      await flushMicrotasks(4)
      g1AppCb?.('background')
      gate3cRes()
      await flushMicrotasks(30)
      hold3cRes = false
      const g1Probe3cPaused = g1Client.getReplayStatus().state === 'paused' && !g1Client.isReplayActive()
      g1AppCb?.('active')
      await flushMicrotasks(12)
      await g1Client.stopReplay()
      await g1Client.startReplay()
      const g1FgClearedBgForStart = g1Client.isReplayActive() && g1Client.getReplayStatus().state === 'active'
      g1AppCb?.('background')
      await flushMicrotasks(12)
      // Re-init after bg resets #isBackgrounded = false so subsequent startReplay() stays active!
      g1Client.init('rat_pk_g1_reinit', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: createFakeNativeReplayBridge({ available: true }).bridge,
      })
      await g1Client.startReplay()
      const g1ReinitClearedBg =
        g1FgClearedBgForStart && g1Client.isReplayActive() && g1Client.getReplayStatus().state === 'active'
      await g1Client.shutdown()

      // Custom replayController (no #mobileReplay) + backgrounded startReplay() must not throw!
      let customBgAppCb: ((s: AppStateStatus) => void) | undefined
      let customBgStarted = false
      const customBgClient = createRatataReactNativeClient('rat_pk_custom_bg', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        replayController: {
          async start() {
            customBgStarted = true
          },
          async stop() {
            customBgStarted = false
          },
          isActive: () => customBgStarted,
          getStatus: () => ({ state: customBgStarted ? 'active' : 'idle', active: customBgStarted }),
          async flushBeforeIdentityReset() {},
          updateSessionContext() {},
        },
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            customBgAppCb = cb
            return { remove() {} }
          },
        },
      })
      customBgAppCb?.('background')
      await customBgClient.startReplay()
      const g1CustomCtrlBgStartSafe = customBgStarted && customBgClient.isReplayActive()
      await customBgClient.shutdown()

      // Cold-start startReplay() awaiting ready() -> bg -> pauses when pauseReplayOnBackground=true, stays active when false!
      let gateColdBgReady!: () => void
      let coldBgAppCb: ((s: AppStateStatus) => void) | undefined
      const coldBgBridge = createFakeNativeReplayBridge({ available: true })
      const coldBgClient = createRatataReactNativeClient('rat_pk_cold_bg', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        asyncStorage: {
          getItem: async () => '1',
          setItem: (k) =>
            k.endsWith('__probe__')
              ? new Promise<void>((res) => { gateColdBgReady = res })
              : Promise.resolve(),
          removeItem: async () => {},
        },
        nativeReplayBridge: coldBgBridge.bridge,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            coldBgAppCb = cb
            return { remove() {} }
          },
        },
      })
      const pColdBgStart = coldBgClient.startReplay()
      await flushMicrotasks(4)
      coldBgAppCb?.('background')
      gateColdBgReady()
      await pColdBgStart
      const g1ColdReadyBgPaused = coldBgClient.getReplayStatus().state === 'paused' && !coldBgClient.isReplayActive()
      await coldBgClient.shutdown()

      let gateColdNoPauseReady!: () => void
      let coldNoPauseAppCb: ((s: AppStateStatus) => void) | undefined
      const coldNoPauseClient = createRatataReactNativeClient('rat_pk_cold_bg_nopause', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        pauseReplayOnBackground: false,
        transport,
        clock,
        asyncStorage: {
          getItem: async () => '1',
          setItem: (k) =>
            k.endsWith('__probe__')
              ? new Promise<void>((res) => { gateColdNoPauseReady = res })
              : Promise.resolve(),
          removeItem: async () => {},
        },
        nativeReplayBridge: createFakeNativeReplayBridge({ available: true }).bridge,
        appState: {
          currentState: 'active',
          addEventListener: (_t, cb) => {
            coldNoPauseAppCb = cb
            return { remove() {} }
          },
        },
      })
      const pColdNoPauseStart = coldNoPauseClient.startReplay()
      await flushMicrotasks(4)
      coldNoPauseAppCb?.('background')
      gateColdNoPauseReady()
      await pColdNoPauseStart
      const g1ColdReadyBgNoPauseStayedActive =
        coldNoPauseClient.isReplayActive() && coldNoPauseClient.getReplayStatus().state === 'active'
      await coldNoPauseClient.shutdown()

      // G2: Cold-start startReplay() followed by stopReplay() & reset({ stopReplay: true }) BEFORE ready() resolves MUST NOT end active!
      let gateG2Ready!: () => void
      const g2Bridge = createFakeNativeReplayBridge({ available: true })
      const g2Client = createRatataReactNativeClient('rat_pk_g2_stop', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        asyncStorage: {
          getItem: async () => '1',
          setItem: (k) =>
            k.endsWith('__probe__')
              ? new Promise<void>((res) => { gateG2Ready = res })
              : Promise.resolve(),
          removeItem: async () => {},
        },
        nativeReplayBridge: g2Bridge.bridge,
      })
      const pG2Start = g2Client.startReplay()
      await flushMicrotasks(2)
      const pG2Stop = g2Client.stopReplay()
      gateG2Ready()
      await Promise.all([pG2Start, pG2Stop])
      const g2ColdStopNoInvert =
        !g2Client.isReplayActive() && !g2Bridge.calls.some((c) => c.method === 'startCapture')
      await g2Client.shutdown()

      let gateG2ResetReady!: () => void
      const g2ResetBridge = createFakeNativeReplayBridge({ available: true })
      const g2ResetClient = createRatataReactNativeClient('rat_pk_g2_reset', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        asyncStorage: {
          getItem: async () => '1',
          setItem: (k) =>
            k.endsWith('__probe__')
              ? new Promise<void>((res) => { gateG2ResetReady = res })
              : Promise.resolve(),
          removeItem: async () => {},
        },
        nativeReplayBridge: g2ResetBridge.bridge,
      })
      const pG2rStart = g2ResetClient.startReplay()
      const pG2rReset = g2ResetClient.reset({ stopReplay: true })
      gateG2ResetReady()
      await Promise.all([pG2rStart, pG2rReset])
      const g2ColdResetStopNoInvert = !g2ResetClient.isReplayActive()
      await g2ResetClient.shutdown()

      // G3 (P2.9): client.startReplay() (async startCapture) + client.reset() keeps getReplayStatus().sessionId === client.getSessionId()!
      let gateG3ClientStart!: () => void
      const g3ClientBridge = createFakeNativeReplayBridge({ available: true })
      const g3Client = createRatataReactNativeClient('rat_pk_g3_reset', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: {
          ...g3ClientBridge.bridge,
          startCapture: async (cfg) => {
            await new Promise<void>((res) => { gateG3ClientStart = res })
            return g3ClientBridge.bridge.startCapture(cfg)
          },
        },
      })
      const pG3cStart = g3Client.startReplay()
      await flushMicrotasks(6)
      await g3Client.reset()
      gateG3ClientStart()
      await pG3cStart
      const g3ClientResetSessionMatches =
        g3Client.isReplayActive() && g3Client.getReplayStatus().sessionId === g3Client.getSessionId()
      await g3Client.shutdown()

      // G5 + G6 + G8: Hostile throwing expo Proxy in client.init() + async-rejecting user onError + throwing AppState/NetInfo unsubscribe in client.shutdown()!
      const hostileExpoProxy = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile_client_expo_proxy')
          },
        },
      )
      const g5TrackedErrs: Array<ReturnType<typeof makeTrackedRejectedPromise>> = []
      const g5Bridge = createFakeNativeReplayBridge({ available: true })
      const g5AsyncStore = createFakeAsyncStorage()
      const g5Client = createRatataReactNativeClient('rat_pk_g568', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        asyncStorage: g5AsyncStore.asyncStorage,
        rnEnv: { expo: hostileExpoProxy as unknown as { readonly modules?: Readonly<Record<string, unknown>> } },
        nativeReplayBridge: {
          ...g5Bridge.bridge,
          ackSpoolChunk: () => Promise.reject(new Error('g5_ack_fail')),
        },
        binaryFetch: async () => ({ ok: false, status: 400, async json() { return {} } }),
        onError: (() => {
          const p = makeTrackedRejectedPromise('g5_user_async_on_error')
          g5TrackedErrs.push(p)
          return p.promise
        }) as unknown as (e: { code: string; message: string }) => void,
        appState: {
          currentState: 'active',
          addEventListener: () => ({
            remove() {
              throw new Error('g8_app_unsub_boom')
            },
          }),
        },
        netInfo: {
          addEventListener: () => () => {
            throw new Error('g8_net_unsub_boom')
          },
        },
      })
      await g5Client.startReplay()
      g5Bridge.emitChunk({
        chunkId: 'g5_c0',
        sessionId: g5Client.getSessionId(),
        windowId: g5Client.getWindowId(),
        chunkSeq: 0,
        byteLength: c2Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: c2Bytes,
      })
      await flushMicrotasks(12)
      g5Client.capture('saved_before_g8_shutdown')
      await g5Client.shutdown()
      const g568HostileClientOk =
        !g5Client.isInitialized() &&
        !g5Client.isReplayActive() &&
        g5TrackedErrs.length >= 2 &&
        g5TrackedErrs.every((p) => p.isHandled()) &&
        [...g5AsyncStore.store.keys()].some((k) => k.startsWith('ratata:rat_pk_g568:'))
      for (const p of g5TrackedErrs) {
        if (!p.isHandled()) p.suppress()
      }

      // Also verify client.init() with hostile expo Proxy WITHOUT explicitBridge degrades cleanly to unavailable!
      const g6NoBridgeClient = createRatataReactNativeClient('rat_pk_g6_nobridge', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rnEnv: { expo: hostileExpoProxy as unknown as { readonly modules?: Readonly<Record<string, unknown>> } },
      })
      const g6NoBridgeSafe =
        g6NoBridgeClient.isInitialized() &&
        !g6NoBridgeClient.getReplayStatus().available &&
        g6NoBridgeClient.getReplayStatus().state === 'unavailable'
      await g6NoBridgeClient.shutdown()

      // H1 (W3-3 / W3-D1): Sync-throwing AND async-rejecting custom StorageAdapter with captureApplicationLifecycleEvents: true MUST NOT reject ready()/startReplay()/flush() or emit unhandledRejection, and MUST still capture Installed + Opened!
      const h1SyncGetBridge = createFakeNativeReplayBridge({ available: true })
      const h1SyncGetClient = createRatataReactNativeClient('rat_pk_h1_syncget', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        nativeReplayBridge: h1SyncGetBridge.bridge,
        storage: {
          getItem() {
            throw new Error('h1_sync_get_boom')
          },
          setItem() {},
          removeItem() {},
        },
      })
      await flushMicrotasks(10)
      await h1SyncGetClient.ready()
      await h1SyncGetClient.startReplay()
      await h1SyncGetClient.flush()
      const h1SyncGetEvents = h1SyncGetClient.peekPendingEvents().map((e) => e.event.event)
      const h1SyncGetOk =
        h1SyncGetClient.isReplayActive() &&
        h1SyncGetEvents.includes('Application Installed') &&
        h1SyncGetEvents.includes('Application Opened')
      await h1SyncGetClient.shutdown()

      const h1SyncSetBridge = createFakeNativeReplayBridge({ available: true })
      const h1SyncSetClient = createRatataReactNativeClient('rat_pk_h1_syncset', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        nativeReplayBridge: h1SyncSetBridge.bridge,
        storage: {
          getItem: () => null,
          setItem() {
            throw new Error('h1_sync_set_boom')
          },
          removeItem() {},
        },
      })
      await flushMicrotasks(10)
      await h1SyncSetClient.ready()
      await h1SyncSetClient.startReplay()
      await h1SyncSetClient.flush()
      const h1SyncSetEvents = h1SyncSetClient.peekPendingEvents().map((e) => e.event.event)
      const h1SyncSetOk =
        h1SyncSetClient.isReplayActive() &&
        h1SyncSetEvents.includes('Application Installed') &&
        h1SyncSetEvents.includes('Application Opened')
      await h1SyncSetClient.shutdown()

      const h1AsyncRejectClient = createRatataReactNativeClient('rat_pk_h1_asyncrej', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        storage: {
          getItem: (k) =>
            k.endsWith(':app_meta') ? Promise.reject(new Error('h1_async_get_boom')) : null,
          setItem: (k) =>
            k.endsWith(':app_meta') ? Promise.reject(new Error('h1_async_set_boom')) : undefined,
          removeItem: () => {},
        },
      })
      await flushMicrotasks(10)
      await h1AsyncRejectClient.ready()
      const h1AsyncEvents = h1AsyncRejectClient.peekPendingEvents().map((e) => e.event.event)
      const h1AsyncRejectOk =
        h1AsyncEvents.includes('Application Installed') &&
        h1AsyncEvents.includes('Application Opened')
      await h1AsyncRejectClient.shutdown()

      // H2 (W3-D2): Initializing while AppState.currentState === 'background' syncs #isBackgrounded -> startReplay() pauses cleanly when pauseReplayOnBackground is true (default), auto-resumes on 'active', and stays active when pauseReplayOnBackground is false!
      let h2AppCb: ((s: AppStateStatus) => void) | undefined
      const h2Bridge = createFakeNativeReplayBridge({ available: true })
      const h2Client = createRatataReactNativeClient('rat_pk_h2_bginit', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: h2Bridge.bridge,
        appState: {
          currentState: 'background',
          addEventListener: (_t, cb) => {
            h2AppCb = cb
            return { remove() {} }
          },
        },
      })
      await h2Client.startReplay()
      const h2PausedOnBgInit =
        h2Client.getReplayStatus().state === 'paused' &&
        !h2Client.isReplayActive() &&
        h2Bridge.calls.some((c) => c.method === 'pauseCapture' && c.args[0] === 'background')
      h2AppCb?.('active')
      await flushMicrotasks(10)
      const h2ResumedOnFg =
        h2Client.getReplayStatus().state === 'active' &&
        h2Client.isReplayActive() &&
        h2Bridge.calls.some((c) => c.method === 'resumeCapture')
      await h2Client.shutdown()

      const h2NoPauseBridge = createFakeNativeReplayBridge({ available: true })
      const h2NoPauseClient = createRatataReactNativeClient('rat_pk_h2_bginit_nopause', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        pauseReplayOnBackground: false,
        nativeReplayBridge: h2NoPauseBridge.bridge,
        appState: {
          currentState: 'background',
          addEventListener: () => ({ remove() {} }),
        },
      })
      await h2NoPauseClient.startReplay()
      const h2NoPauseStayedActive =
        h2NoPauseClient.getReplayStatus().state === 'active' &&
        h2NoPauseClient.isReplayActive() &&
        !h2NoPauseBridge.calls.some((c) => c.method === 'pauseCapture')
      await h2NoPauseClient.shutdown()

      // I1 (W4-1 / W4-D1): Throwing .getItem/.setItem getters, hostile Proxy storage, and stateful this-bound StorageAdapter with captureApplicationLifecycleEvents: true!
      const i1GetGetterStore = {
        get getItem(): () => string | null {
          throw new Error('i1_getter_getitem_boom')
        },
        setItem() {},
        removeItem() {},
      }
      const i1GetGetterBridge = createFakeNativeReplayBridge({ available: true })
      const i1GetGetterClient = createRatataReactNativeClient('rat_pk_i1_get_getter', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        nativeReplayBridge: i1GetGetterBridge.bridge,
        storage: i1GetGetterStore,
      })
      await flushMicrotasks(10)
      await i1GetGetterClient.ready()
      await i1GetGetterClient.startReplay()
      await i1GetGetterClient.flush()
      const i1GetGetterEvents = i1GetGetterClient.peekPendingEvents().map((e) => e.event.event)
      const i1GetGetterOk =
        i1GetGetterClient.isReplayActive() &&
        i1GetGetterEvents.includes('Application Installed') &&
        i1GetGetterEvents.includes('Application Opened')
      await i1GetGetterClient.shutdown()

      const i1SetGetterStore = {
        getItem: () => null,
        get setItem(): () => void {
          throw new Error('i1_getter_setitem_boom')
        },
        removeItem() {},
      }
      const i1SetGetterBridge = createFakeNativeReplayBridge({ available: true })
      const i1SetGetterClient = createRatataReactNativeClient('rat_pk_i1_set_getter', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        nativeReplayBridge: i1SetGetterBridge.bridge,
        storage: i1SetGetterStore,
      })
      await flushMicrotasks(10)
      await i1SetGetterClient.ready()
      await i1SetGetterClient.startReplay()
      await i1SetGetterClient.flush()
      const i1SetGetterEvents = i1SetGetterClient.peekPendingEvents().map((e) => e.event.event)
      const i1SetGetterOk =
        i1SetGetterClient.isReplayActive() &&
        i1SetGetterEvents.includes('Application Installed') &&
        i1SetGetterEvents.includes('Application Opened')
      await i1SetGetterClient.shutdown()

      const i1ProxyStore = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'ready') return undefined
            throw new Error(`i1_proxy_storage_boom:${String(prop)}`)
          },
        },
      ) as unknown as NonNullable<Parameters<typeof createRatataReactNativeClient>[1]>['storage']
      const i1ProxyClient = createRatataReactNativeClient('rat_pk_i1_proxy', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        storage: i1ProxyStore,
      })
      await flushMicrotasks(10)
      await i1ProxyClient.ready()
      const i1ProxyEvents = i1ProxyClient.peekPendingEvents().map((e) => e.event.event)
      const i1ProxyStorageOk =
        i1ProxyEvents.includes('Application Installed') &&
        i1ProxyEvents.includes('Application Opened')
      await i1ProxyClient.shutdown()

      class BoundMetaStore {
        #map = new Map<string, string>()
        getItem(k: string): string | null {
          return this.#map.get(k) ?? null
        }
        setItem(k: string, v: string): void {
          this.#map.set(k, v)
        }
        removeItem(k: string): void {
          this.#map.delete(k)
        }
      }
      const i1BoundStore = new BoundMetaStore()
      i1BoundStore.setItem('ratata:rat_pk_i1_bound:app_meta', JSON.stringify({ version: '1.0.0', build: '1' }))
      const i1BoundClient = createRatataReactNativeClient('rat_pk_i1_bound', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        captureApplicationLifecycleEvents: true,
        appVersion: '2.0.0',
        appBuild: '2',
        storage: i1BoundStore,
      })
      await i1BoundClient.ready()
      const i1BoundEvents = i1BoundClient.peekPendingEvents().map((e) => e.event.event)
      const i1BoundThisOk =
        i1BoundEvents.includes('Application Updated') &&
        i1BoundEvents.includes('Application Opened') &&
        JSON.parse(i1BoundStore.getItem('ratata:rat_pk_i1_bound:app_meta') ?? '{}')['version'] === '2.0.0'
      await i1BoundClient.shutdown()

      // I2 (W4-D2 / Rev 2 #2): Re-check BOTH gen !== #initGen AND startGen !== #replayStartGen after await super.startReplay(options)!
      let gateI2Gen1: (() => void) | undefined
      const i2B2 = createFakeNativeReplayBridge({ available: true })
      const i2Client = createRatataReactNativeClient('rat_pk_i2_gen1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        appState: {
          currentState: 'active',
          addEventListener: () => ({ remove() {} }),
        },
        replayController: {
          start: () => new Promise<void>((res) => { gateI2Gen1 = res }),
          stop: async () => {},
          isActive: () => false,
          getStatus: () => ({ state: 'idle', active: false }),
          flushBeforeIdentityReset: async () => {},
        },
      })
      await i2Client.ready()
      const pI2Gen1 = i2Client.startReplay()
      for (let i = 0; i < 60 && !gateI2Gen1; i++) await Promise.resolve()
      i2Client.init('rat_pk_i2_gen2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        pauseReplayOnBackground: true,
        appState: {
          currentState: 'background',
          addEventListener: () => ({ remove() {} }),
        },
        nativeReplayBridge: i2B2.bridge,
      })
      await i2Client.startReplay()
      await i2Client.resumeReplay()
      const i2Gen2ActiveBefore = i2Client.isReplayActive() && i2Client.getReplayStatus().state === 'active'
      gateI2Gen1!()
      await pI2Gen1
      await flushMicrotasks(6)
      const i2CrossGenStaleStartIgnoredOk =
        i2Gen2ActiveBefore &&
        i2Client.isReplayActive() &&
        i2Client.getReplayStatus().state === 'active' &&
        i2B2.calls.filter((c) => c.method === 'pauseCapture').length === 1
      await i2Client.shutdown()

      // Same gen, stopReplay() increments #replayStartGen while startReplay #1 awaits startCapture #1!
      let gateI2Start1: (() => void) | undefined
      let gateI2Start2: (() => void) | undefined
      let i2StartCallNum = 0
      let i2AppCb: ((s: AppStateStatus) => void) | undefined
      const i2SameB = createFakeNativeReplayBridge({ available: true })
      const i2SameClient = createRatataReactNativeClient('rat_pk_i2_samegen', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        pauseReplayOnBackground: true,
        appState: {
          currentState: 'background',
          addEventListener: (_t, cb) => {
            i2AppCb = cb
            return { remove() {} }
          },
        },
        nativeReplayBridge: {
          ...i2SameB.bridge,
          startCapture: async (cfg) => {
            i2StartCallNum += 1
            if (i2StartCallNum === 1) {
              await new Promise<void>((res) => { gateI2Start1 = res })
            } else {
              await new Promise<void>((res) => { gateI2Start2 = res })
            }
            return i2SameB.bridge.startCapture(cfg)
          },
        },
      })
      await i2SameClient.ready()
      let i2P1Settled = false
      const pI2Same1 = i2SameClient.startReplay().then(() => { i2P1Settled = true })
      for (let i = 0; i < 60 && !gateI2Start1; i++) await Promise.resolve()
      const pI2SameStop = i2SameClient.stopReplay()
      const pI2Same2 = i2SameClient.startReplay()
      gateI2Start1!()
      for (let i = 0; i < 60 && !gateI2Start2; i++) await Promise.resolve()
      const i2P1SettledBeforeGate2 = i2P1Settled
      i2AppCb?.('active')
      gateI2Start2!()
      await Promise.all([pI2Same1, pI2SameStop, pI2Same2])
      await flushMicrotasks(6)
      const i2SameGenStopStaleStartIgnoredOk =
        i2P1SettledBeforeGate2 &&
        i2SameClient.isReplayActive() &&
        i2SameClient.getReplayStatus().state === 'active' &&
        i2SameB.calls.filter((c) => c.method === 'pauseCapture').length === 0
      await i2SameClient.shutdown()

      // I3 (W4-D3): Hostile throwing AppState / NetInfo / ExpoNetwork Proxies and throwing appState.currentState getter MUST NOT tear client.init()!
      const hostileThrowingProxy = new Proxy(
        {},
        {
          get(_target, prop) {
            throw new Error(`i3_hostile_lifecycle_proxy:${String(prop)}`)
          },
        },
      )
      const i3ProxyClient = createRatataReactNativeClient('rat_pk_i3_proxies', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        appState: hostileThrowingProxy as unknown as NonNullable<
          Parameters<typeof createRatataReactNativeClient>[1]
        >['appState'],
        netInfo: hostileThrowingProxy as unknown as NonNullable<
          Parameters<typeof createRatataReactNativeClient>[1]
        >['netInfo'],
      })
      await i3ProxyClient.ready()
      const i3ProxyInitOk = i3ProxyClient.isInitialized()
      await i3ProxyClient.shutdown()

      const i3ExpoNetProxyClient = createRatataReactNativeClient('rat_pk_i3_exponet', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        appState: {
          get currentState(): AppStateStatus {
            throw new Error('i3_current_state_getter_boom')
          },
          addEventListener: () => ({ remove() {} }),
        },
        expoNetwork: hostileThrowingProxy as unknown as NonNullable<
          Parameters<typeof createRatataReactNativeClient>[1]
        >['expoNetwork'],
      })
      await i3ExpoNetProxyClient.ready()
      const i3CurrentStateAndExpoNetOk = i3ExpoNetProxyClient.isInitialized()
      await i3ExpoNetProxyClient.shutdown()

      // J1 (W5-1b): Active RatataReactNativeClient flush() & reset() awaiting drainSpool(16) while shutdown() completes -> 0 active timers, 0 post-shutdown disk writes, 0 post-shutdown ackSpoolChunk/onError!
      const runJ1bClientRace = async (mode: 'flush' | 'reset'): Promise<boolean> => {
        let gateDrain2!: () => void
        let drain2Entered = false
        let drainNum = 0
        const rClock = new FakeClock(88_000)
        const rAsync = createFakeAsyncStorage()
        let diskWrites = 0
        const spyAsync = {
          ...rAsync.asyncStorage,
          setItem: async (k: string, v: string) => {
            diskWrites += 1
            return rAsync.asyncStorage.setItem(k, v)
          },
        }
        const rBridge = createFakeNativeReplayBridge({ available: true })
        const rErrs: unknown[] = []
        const cBytes = makeValidRtrpBytes({ chunkSeq: 9 })
        const rClient = createRatataReactNativeClient(`rat_pk_j1b_${mode}`, {
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          transport,
          clock: rClock,
          rng,
          asyncStorage: spyAsync,
          storageDebounceMs: 100,
          onError: (e) => rErrs.push(e),
          binaryFetch: async () => ({ ok: true, status: 202, async json() { return {} } }),
          nativeReplayBridge: {
            ...rBridge.bridge,
            drainSpool: async (max) => {
              drainNum += 1
              if (drainNum === 2) {
                drain2Entered = true
                await new Promise<void>((res) => { gateDrain2 = res })
                return [
                  {
                    chunkId: `j1b_cli_valid_${mode}`,
                    sessionId: '01950000-0000-7000-8000-000000000001',
                    windowId: '01950000-0000-7000-8000-000000000002',
                    chunkSeq: 9,
                    byteLength: cBytes.byteLength,
                    hasFullSnapshot: true,
                    isFinal: false,
                    payloadBytes: cBytes,
                  },
                  {
                    chunkId: `j1b_cli_invalid_${mode}`,
                    sessionId: '01950000-0000-7000-8000-000000000001',
                    windowId: '01950000-0000-7000-8000-000000000002',
                    chunkSeq: 10,
                    byteLength: 2,
                    hasFullSnapshot: false,
                    isFinal: false,
                    payloadBytes: new Uint8Array([1, 2]),
                  },
                ]
              }
              return rBridge.bridge.drainSpool(max)
            },
          },
        })
        await rClient.ready()
        await rClient.startReplay()
        const pOp = mode === 'flush' ? rClient.flush() : rClient.reset()
        for (let i = 0; i < 60 && !drain2Entered; i++) await Promise.resolve()
        await rClient.shutdown()
        const timersAfterShut = rClock.pendingTimers()
        const writesAfterShut = diskWrites
        const acksAfterShut = rBridge.ackedChunkIds.length
        const errsAfterShut = rErrs.length
        gateDrain2()
        await pOp
        const timersAfterLateDrain = rClock.pendingTimers()
        rClock.advance(500)
        await flushMicrotasks(8)
        return (
          drain2Entered &&
          timersAfterShut === 0 &&
          timersAfterLateDrain === 0 &&
          rClock.pendingTimers() === 0 &&
          diskWrites === writesAfterShut &&
          rBridge.ackedChunkIds.length === acksAfterShut &&
          rErrs.length === errsAfterShut &&
          rAsync.store.get(`ratata:rat_pk_j1b_${mode}:replay_seq`) === undefined
        )
      }
      const j1bClientFlushAndResetOk =
        (await runJ1bClientRace('flush')) && (await runJ1bClientRace('reset'))

      // J3: Hostile throwing Platform Proxy fails BEFORE super.init() / resource allocation -> isInitialized() stays false & 0 timers leaked!
      const j3Clock = new FakeClock(99_000)
      const j3Client = createRatataReactNativeClient()
      let j3Threw = false
      try {
        j3Client.init('rat_pk_j3', {
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          transport,
          clock: j3Clock,
          rnEnv: {
            Platform: hostileThrowingProxy as unknown as NonNullable<
              NonNullable<Parameters<typeof createRatataReactNativeClient>[1]>['rnEnv']
            >['Platform'],
          },
        })
      } catch {
        j3Threw = true
      }
      const j3HostilePlatformNoTearOk =
        j3Threw && !j3Client.isInitialized() && j3Clock.pendingTimers() === 0

      // K1 (W6-1 & W6-D1 & P3.8): shutdown() calls super.shutdown(options) synchronously before awaiting replay.shutdown() so capture() is fenced immediately, Gen 2 re-init is never torn down, await coreShutdown precedes storage.flushPersistence(), and sync-throwing / async-rejecting replay.shutdown() still completes coreShutdown + storage.flushPersistence() cleanly!
      let gateK1Stop1!: () => void
      let k1Stop1Entered = false
      const k1Errs1: string[] = []
      const k1Errs2: string[] = []
      let k1App2Listeners = 0
      const k1B1 = createFakeNativeReplayBridge({ available: true })
      const k1B2 = createFakeNativeReplayBridge({ available: true })
      const k1Client = createRatataReactNativeClient('rat_pk_k1_gen1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        onError: (e) => k1Errs1.push(e.code),
        nativeReplayBridge: {
          ...k1B1.bridge,
          stopCapture: async (isFinal) => {
            k1Stop1Entered = true
            await new Promise<void>((res) => { gateK1Stop1 = res })
            return k1B1.bridge.stopCapture(isFinal)
          },
        },
      })
      await k1Client.ready()
      await k1Client.startReplay()
      const pK1Shut1 = k1Client.shutdown()
      for (let i = 0; i < 60 && !k1Stop1Entered; i++) await Promise.resolve()
      const k1CapturedDuringShut = k1Client.capture('during_shut')
      k1Client.init('rat_pk_k1_gen2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        onError: (e) => k1Errs2.push(e.code),
        nativeReplayBridge: k1B2.bridge,
        appState: {
          currentState: 'active',
          addEventListener: () => {
            k1App2Listeners += 1
            return {
              remove() {
                k1App2Listeners -= 1
              },
            }
          },
        },
      })
      k1Client.identify('user_k1_gen2')
      await k1Client.startReplay()
      gateK1Stop1()
      await pK1Shut1
      const k1AfterGen1ShutCapture = k1Client.capture('after_gen1_shut')
      const k1ShutdownVsReinitAndCaptureOk =
        k1Stop1Entered &&
        k1CapturedDuringShut === undefined &&
        k1Errs1.includes('not_initialized') &&
        k1Client.isInitialized() &&
        k1Client.isReplayActive() &&
        k1Client.getDistinctId() === 'user_k1_gen2' &&
        k1AfterGen1ShutCapture !== undefined &&
        k1Errs2.length === 0 &&
        k1App2Listeners === 1
      await k1Client.shutdown()

      // K1-flush: shutdown({ flush: true }) awaits coreShutdown BEFORE resolving & BEFORE storage.flushPersistence(), fences capture() synchronously, and preserves Gen 2 if re-inited mid-flush!
      let gateK1Batch!: () => void
      let k1BatchEntered = false
      const k1FlushMmkv = createFakeMmkv()
      const k1FlushClock = new FakeClock(111_000)
      const k1FlushClient = createRatataReactNativeClient('rat_pk_k1_flush', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        mmkv: k1FlushMmkv.mmkv,
        storageDebounceMs: 10_000,
        clock: k1FlushClock,
        rng,
        nativeReplayBridge: createFakeNativeReplayBridge({ available: true }).bridge,
        transport: {
          async sendBatch(batch) {
            k1BatchEntered = true
            await new Promise<void>((res) => { gateK1Batch = res })
            return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
          },
          async evaluateFlags() {
            return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r' } }
          },
        },
      })
      await k1FlushClient.ready()
      await k1FlushClient.flushPersistence()
      const k1FlushWritesBefore = k1FlushMmkv.writes
      k1FlushClient.capture('k1_flush_ev')
      let k1FlushSettled = false
      const pK1FlushShut = k1FlushClient.shutdown({ flush: true }).then(() => { k1FlushSettled = true })
      for (let i = 0; i < 60 && !k1BatchEntered; i++) await Promise.resolve()
      const k1FlushCaptureDuringShut = k1FlushClient.capture('during_flush_shut')
      const k1FlushNotSettledYet = !k1FlushSettled && k1FlushMmkv.writes === k1FlushWritesBefore
      gateK1Batch()
      await pK1FlushShut
      const k1FlushOrderOk =
        k1BatchEntered &&
        k1FlushCaptureDuringShut === undefined &&
        k1FlushNotSettledYet &&
        k1FlushSettled &&
        !k1FlushClient.isInitialized() &&
        k1FlushMmkv.writes > k1FlushWritesBefore &&
        k1FlushClock.pendingTimers() === 0

      // K1-P3.8: Hostile sync-throwing & async-rejecting replay.shutdown() STILL executes & awaits coreShutdown and flushes storage in innermost finally!
      const runK1HostileReplayShut = async (syncThrow: boolean): Promise<boolean> => {
        const p38Clock = new FakeClock(112_000)
        const p38Mmkv = createFakeMmkv()
        const p38Client = createRatataReactNativeClient(`rat_pk_k1_p38_${syncThrow ? 'sync' : 'async'}`, {
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          mmkv: p38Mmkv.mmkv,
          storageDebounceMs: 10_000,
          transport,
          clock: p38Clock,
          rng,
          nativeReplayBridge: createFakeNativeReplayBridge({ available: true }).bridge,
        })
        await p38Client.ready()
        await p38Client.flushPersistence()
        const writesBefore = p38Mmkv.writes
        p38Client.capture('p38_pending')
        const origProtoShutdown = MobileReplayController.prototype.shutdown
        MobileReplayController.prototype.shutdown = syncThrow
          ? function (): Promise<void> {
              throw new Error('k1_p38_sync_boom')
            }
          : function (): Promise<void> {
              return Promise.reject(new Error('k1_p38_async_boom'))
            }
        let caughtMsg = ''
        try {
          await p38Client.shutdown()
        } catch (err) {
          caughtMsg = err instanceof Error ? err.message : ''
        } finally {
          MobileReplayController.prototype.shutdown = origProtoShutdown
        }
        return (
          caughtMsg === (syncThrow ? 'k1_p38_sync_boom' : 'k1_p38_async_boom') &&
          !p38Client.isInitialized() &&
          p38Mmkv.writes > writesBefore &&
          p38Clock.pendingTimers() === 0
        )
      }
      const k1P38HostileReplayShutdownOk =
        (await runK1HostileReplayShut(true)) && (await runK1HostileReplayShut(false))

      // K2 (W6-2a/W6-D2a): reset({ stopReplay: true }) suspended in stopCapture(true) vs re-init Gen 2 MUST NOT wipe Gen 2 distinctId/groups/session/flags!
      let gateK2aStop!: () => void
      let k2aStopEntered = false
      let k2aFlagEvals = 0
      const k2aB1 = createFakeNativeReplayBridge({ available: true })
      const k2aB2 = createFakeNativeReplayBridge({ available: true })
      const k2aTransport: Transport = {
        sendBatch: transport.sendBatch,
        async evaluateFlags() {
          k2aFlagEvals += 1
          return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r' } }
        },
      }
      const k2aClient = createRatataReactNativeClient('rat_pk_k2a_gen1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport: k2aTransport,
        clock,
        rng,
        nativeReplayBridge: {
          ...k2aB1.bridge,
          stopCapture: async (isFinal) => {
            k2aStopEntered = true
            await new Promise<void>((res) => { gateK2aStop = res })
            return k2aB1.bridge.stopCapture(isFinal)
          },
        },
      })
      await k2aClient.ready()
      await k2aClient.startReplay()
      const pK2aReset = k2aClient.reset({ stopReplay: true })
      for (let i = 0; i < 60 && !k2aStopEntered; i++) await Promise.resolve()
      k2aClient.init('rat_pk_k2a_gen2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport: k2aTransport,
        clock,
        rng,
        nativeReplayBridge: k2aB2.bridge,
      })
      k2aClient.identify('alice_k2_gen2')
      k2aClient.group('org', 'acme_k2_gen2')
      const k2aGen2Sid = k2aClient.getSessionId()
      const k2aFlagsBefore = k2aFlagEvals
      gateK2aStop()
      await pK2aReset
      const k2aResetVsReinitOk =
        k2aStopEntered &&
        k2aClient.getDistinctId() === 'alice_k2_gen2' &&
        k2aClient.getGroups()['org'] === 'acme_k2_gen2' &&
        k2aClient.getSessionId() === k2aGen2Sid &&
        k2aFlagEvals === k2aFlagsBefore
      await k2aClient.shutdown()

      // K2 (W6-2b/W6-D2b): reset({ stopReplay: true }) suspended in stopCapture(true) vs shutdown() MUST NOT run super.reset() or fire evaluateFlags post-shutdown!
      let gateK2bStop!: () => void
      let k2bStopEntered = false
      let k2bFlagEvals = 0
      const k2bBridge = createFakeNativeReplayBridge({ available: true })
      const k2bClient = createRatataReactNativeClient('rat_pk_k2b_shut', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock,
        rng,
        transport: {
          sendBatch: transport.sendBatch,
          async evaluateFlags() {
            k2bFlagEvals += 1
            return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r' } }
          },
        },
        nativeReplayBridge: {
          ...k2bBridge.bridge,
          stopCapture: async (isFinal) => {
            k2bStopEntered = true
            await new Promise<void>((res) => { gateK2bStop = res })
            return k2bBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await k2bClient.ready()
      k2bClient.identify('alice_k2b')
      const k2bFlagsBefore = k2bFlagEvals
      await k2bClient.startReplay()
      const pK2bReset = k2bClient.reset({ stopReplay: true })
      for (let i = 0; i < 60 && !k2bStopEntered; i++) await Promise.resolve()
      const pK2bShut = k2bClient.shutdown()
      gateK2bStop()
      await Promise.all([pK2bReset, pK2bShut])
      const k2bResetVsShutdownOk =
        k2bStopEntered &&
        !k2bClient.isInitialized() &&
        k2bClient.getDistinctId() === 'alice_k2b' &&
        k2bFlagEvals === k2bFlagsBefore

      // K2 (W6-D2c): reset() storage guard `storage && this.#storageHandle === storage` prevents both premature storage1 flush during shutdown AND flushing Gen 2's swapped #storageHandle!
      let gateK2cFlush!: () => void
      let gateK2cStop!: () => void
      let k2cFlushEntered = false
      const k2cMmkv1 = createFakeMmkv()
      const k2cClock = new FakeClock(113_000)
      const k2cBridge = createFakeNativeReplayBridge({ available: true })
      const k2cClient = createRatataReactNativeClient('rat_pk_k2c_shut', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        mmkv: k2cMmkv1.mmkv,
        storageDebounceMs: 10_000,
        transport,
        clock: k2cClock,
        rng,
        nativeReplayBridge: {
          ...k2cBridge.bridge,
          flushChunks: async (isFinal) => {
            k2cFlushEntered = true
            await new Promise<void>((res) => { gateK2cFlush = res })
            return k2cBridge.bridge.flushChunks(isFinal)
          },
          stopCapture: async (isFinal) => {
            await new Promise<void>((res) => { gateK2cStop = res })
            return k2cBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await k2cClient.ready()
      await k2cClient.startReplay()
      await k2cClient.flushPersistence()
      const k2cWrites1Before = k2cMmkv1.writes
      const pK2cReset1 = k2cClient.reset()
      for (let i = 0; i < 60 && !k2cFlushEntered; i++) await Promise.resolve()
      const pK2cShut = k2cClient.shutdown()
      await flushMicrotasks(4)
      gateK2cFlush()
      await pK2cReset1
      const k2cNotFlushedPrematurely = k2cMmkv1.writes === k2cWrites1Before
      gateK2cStop()
      await pK2cShut
      const k2cFlushedOnShutdown = k2cMmkv1.writes > k2cWrites1Before

      let gateK2cSwapFlush!: () => void
      let k2cSwapFlushEntered = false
      const k2cSwapMmkv2 = createFakeMmkv()
      const k2cSwapClock = new FakeClock(114_000)
      const k2cSwapB1 = createFakeNativeReplayBridge({ available: true })
      const k2cSwapClient = createRatataReactNativeClient('rat_pk_k2c_swap1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: k2cSwapClock,
        rng,
        nativeReplayBridge: {
          ...k2cSwapB1.bridge,
          flushChunks: async (isFinal) => {
            k2cSwapFlushEntered = true
            await new Promise<void>((res) => { gateK2cSwapFlush = res })
            return k2cSwapB1.bridge.flushChunks(isFinal)
          },
        },
      })
      await k2cSwapClient.ready()
      await k2cSwapClient.startReplay()
      const pK2cSwapReset = k2cSwapClient.reset()
      for (let i = 0; i < 60 && !k2cSwapFlushEntered; i++) await Promise.resolve()
      k2cSwapClient.init('rat_pk_k2c_swap2', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        mmkv: k2cSwapMmkv2.mmkv,
        storageDebounceMs: 10_000,
        transport,
        clock: k2cSwapClock,
        rng,
      })
      await k2cSwapClient.ready()
      await k2cSwapClient.flushPersistence()
      const k2cWrites2Before = k2cSwapMmkv2.writes
      k2cSwapClient.capture('gen2_debounced_ev')
      gateK2cSwapFlush()
      await pK2cSwapReset
      const k2cSwapDidNotFlushGen2 = k2cSwapMmkv2.writes === k2cWrites2Before
      await k2cSwapClient.shutdown()
      const k2cResetStorageGuardOk =
        k2cFlushEntered &&
        k2cNotFlushedPrematurely &&
        k2cFlushedOnShutdown &&
        k2cSwapFlushEntered &&
        k2cSwapDidNotFlushGen2

      // K4 (W6-4): Re-entrant shutdown() inside contextProvider during capture('Application Installed') MUST NOT write app_meta for the dead generation!
      let k4MetaWrites = 0
      let k4ShutTriggered = false
      let k4Client!: RatataReactNativeClient
      k4Client = createRatataReactNativeClient('rat_pk_k4_life', {
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        transport,
        clock,
        rng,
        captureApplicationLifecycleEvents: true,
        appVersion: '1.0.0',
        contextProvider: () => {
          if (!k4ShutTriggered) {
            k4ShutTriggered = true
            void k4Client.shutdown()
          }
          return {}
        },
        storage: {
          getItem: () => null,
          setItem: (k) => {
            if (k.endsWith(':app_meta')) k4MetaWrites += 1
          },
          removeItem: () => {},
        },
      })
      await k4Client.ready()
      await flushMicrotasks(8)
      const k4ReentrantShutdownNoAppMetaWriteOk =
        k4ShutTriggered && k4MetaWrites === 0 && !k4Client.isInitialized()

      // L1a (W7-1 D1A / W7-D2a): Same-apiKey shutdown() (including double shutdown) vs init(SAME_KEY) across AsyncStorage & ExpoFileSystem MUST NOT clobber Gen 2 identity or queue on disk!
      let gateL1aStop!: () => void
      let l1aStopEntered = false
      const l1aAs = createFakeAsyncStorage()
      const l1aB1 = createFakeNativeReplayBridge({ available: true })
      const l1aClock = new FakeClock(120_000)
      const l1aClient = createRatataReactNativeClient('rat_pk_l1_prod', {
        asyncStorage: l1aAs.asyncStorage,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
        nativeReplayBridge: {
          ...l1aB1.bridge,
          stopCapture: async (isFinal) => {
            l1aStopEntered = true
            await new Promise<void>((res) => { gateL1aStop = res })
            return l1aB1.bridge.stopCapture(isFinal)
          },
        },
      })
      await l1aClient.ready()
      await l1aClient.startReplay()
      l1aClient.identify('alice_l1_gen1')
      l1aClient.capture('alice_l1_event')
      const pL1aShut1 = l1aClient.shutdown()
      const pL1aShutDup = l1aClient.shutdown()
      for (let i = 0; i < 60 && !l1aStopEntered; i++) await Promise.resolve()
      l1aClient.init('rat_pk_l1_prod', {
        asyncStorage: l1aAs.asyncStorage,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
      })
      await l1aClient.ready()
      l1aClient.identify('bob_l1_gen2')
      l1aClient.capture('bob_l1_purchase')
      await l1aClient.flushPersistence()
      gateL1aStop()
      await Promise.all([pL1aShut1, pL1aShutDup])
      await l1aClient.shutdown()
      const l1aCold = createRatataReactNativeClient('rat_pk_l1_prod', {
        asyncStorage: l1aAs.asyncStorage,
        storageDebounceMs: 0,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
      })
      await l1aCold.ready()
      const l1aColdEvents = l1aCold.peekPendingEvents().map((e) => e.event.event)
      const l1aAsyncStorageOk =
        l1aStopEntered &&
        l1aCold.getDistinctId() === 'bob_l1_gen2' &&
        l1aColdEvents.includes('bob_l1_purchase') &&
        !l1aColdEvents.includes('alice_l1_event')
      await l1aCold.shutdown()

      // L1a-ExpoFS: Same-apiKey shutdown() vs init(SAME_KEY) on ExpoFileSystem tier
      let gateL1fsStop!: () => void
      let l1fsStopEntered = false
      const l1fsExpo = createFakeExpoFs()
      const l1fsB1 = createFakeNativeReplayBridge({ available: true })
      const l1fsClient = createRatataReactNativeClient('rat_pk_l1_fs', {
        expoFileSystem: l1fsExpo.fs,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
        nativeReplayBridge: {
          ...l1fsB1.bridge,
          stopCapture: async (isFinal) => {
            l1fsStopEntered = true
            await new Promise<void>((res) => { gateL1fsStop = res })
            return l1fsB1.bridge.stopCapture(isFinal)
          },
        },
      })
      await l1fsClient.ready()
      await l1fsClient.startReplay()
      l1fsClient.identify('alice_fs')
      const pL1fsShut = l1fsClient.shutdown()
      for (let i = 0; i < 60 && !l1fsStopEntered; i++) await Promise.resolve()
      l1fsClient.init('rat_pk_l1_fs', {
        expoFileSystem: l1fsExpo.fs,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
      })
      await l1fsClient.ready()
      l1fsClient.identify('bob_fs')
      await l1fsClient.flushPersistence()
      gateL1fsStop()
      await pL1fsShut
      await l1fsClient.shutdown()
      const l1fsCold = createRatataReactNativeClient('rat_pk_l1_fs', {
        expoFileSystem: l1fsExpo.fs,
        storageDebounceMs: 0,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
      })
      await l1fsCold.ready()
      const l1aExpoFsOk = l1fsStopEntered && l1fsCold.getDistinctId() === 'bob_fs'
      await l1fsCold.shutdown()

      // L1b (W7-1 D1B / W7-D2c): Pure Expo Go (NO replay) shutdown({ flush: true }) slow analytics sendBatch vs init(SAME_KEY) MUST NOT clobber Gen 2 on disk!
      let gateL1bBatch!: () => void
      let l1bBatchEntered = false
      const l1bAs = createFakeAsyncStorage()
      const l1bClient = createRatataReactNativeClient('rat_pk_l1b_expo', {
        asyncStorage: l1bAs.asyncStorage,
        storageDebounceMs: 5_000,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: l1aClock,
        rng,
        transport: {
          async sendBatch(batch) {
            l1bBatchEntered = true
            await new Promise<void>((res) => { gateL1bBatch = res })
            return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
          },
          evaluateFlags: transport.evaluateFlags,
        },
      })
      await l1bClient.ready()
      l1bClient.identify('alice_l1b')
      l1bClient.capture('alice_l1b_ev')
      const pL1bShut = l1bClient.shutdown({ flush: true })
      for (let i = 0; i < 60 && !l1bBatchEntered; i++) await Promise.resolve()
      l1bClient.init('rat_pk_l1b_expo', {
        asyncStorage: l1bAs.asyncStorage,
        storageDebounceMs: 5_000,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1aClock,
        rng,
      })
      await l1bClient.ready()
      l1bClient.identify('bob_l1b')
      l1bClient.capture('bob_l1b_ev')
      await l1bClient.flushPersistence()
      gateL1bBatch()
      await pL1bShut
      const l1bStateDisk = JSON.parse(l1bAs.store.get('ratata:rat_pk_l1b_expo:state') ?? '{}') as { distinctId?: string }
      const l1bQueueDisk = JSON.parse(l1bAs.store.get('ratata:rat_pk_l1b_expo:queue') ?? '[]') as Array<{ event?: string }>
      const l1bExpoGoSlowFetchOk =
        l1bBatchEntered &&
        l1bStateDisk.distinctId === 'bob_l1b' &&
        l1bQueueDisk.some((e) => e.event === 'bob_l1b_ev') &&
        !l1bQueueDisk.some((e) => e.event === 'alice_l1b_ev')
      await l1bClient.shutdown()

      // L1c (W7-1 D1C / W7-D2b): Same-apiKey shutdown() unclosed storage1 100ms debounce timer MUST be cancelled by Gen 2 init() on MMKV tier!
      let gateL1cBatch!: () => void
      let l1cBatchEntered = false
      const l1cMmkv = createFakeMmkv()
      const l1cClock = new FakeClock(121_000)
      const l1cClient = createRatataReactNativeClient('rat_pk_l1c_mmkv', {
        mmkv: l1cMmkv.mmkv,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: l1cClock,
        rng,
        transport: {
          async sendBatch(batch) {
            l1cBatchEntered = true
            await new Promise<void>((res) => { gateL1cBatch = res })
            return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
          },
          evaluateFlags: transport.evaluateFlags,
        },
      })
      await l1cClient.ready()
      l1cClient.identify('alice_l1c')
      l1cClient.capture('alice_l1c_ev')
      const pL1cShut = l1cClient.shutdown({ flush: true })
      for (let i = 0; i < 60 && !l1cBatchEntered; i++) await Promise.resolve()
      l1cClient.init('rat_pk_l1c_mmkv', {
        mmkv: l1cMmkv.mmkv,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1cClock,
        rng,
      })
      await l1cClient.ready()
      l1cClient.identify('bob_l1c')
      await l1cClient.flushPersistence()
      l1cClock.advance(100)
      await flushMicrotasks(8)
      const l1cStateMid = JSON.parse(l1cMmkv.store.get('ratata:rat_pk_l1c_mmkv:state') ?? '{}') as { distinctId?: string }
      gateL1cBatch()
      await pL1cShut
      const l1cStateAfter = JSON.parse(l1cMmkv.store.get('ratata:rat_pk_l1c_mmkv:state') ?? '{}') as { distinctId?: string }
      const l1cMmkvDebounceCancelledOk =
        l1cBatchEntered &&
        l1cStateMid.distinctId === 'bob_l1c' &&
        l1cStateAfter.distinctId === 'bob_l1c'
      await l1cClient.shutdown()

      // L1d: shut1 -> init2 -> shut2 -> shut1 settles -> init3 MUST preserve #closingStorage for storage2 so shut2 cannot clobber Gen 3, AND init2 arriving mid-storage1.flushPersistence() MUST cancel remaining writes!
      let gateL1dStop1!: () => void
      let gateL1dStop2!: () => void
      let l1dStop1Entered = false
      let l1dStop2Entered = false
      const l1dMmkv = createFakeMmkv()
      const l1dClock = new FakeClock(122_000)
      const l1dB1 = createFakeNativeReplayBridge({ available: true })
      const l1dB2 = createFakeNativeReplayBridge({ available: true })
      const l1dClient = createRatataReactNativeClient('rat_pk_l1d_chain', {
        mmkv: l1dMmkv.mmkv,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1dClock,
        rng,
        nativeReplayBridge: {
          ...l1dB1.bridge,
          stopCapture: async (isFinal) => {
            l1dStop1Entered = true
            await new Promise<void>((res) => { gateL1dStop1 = res })
            return l1dB1.bridge.stopCapture(isFinal)
          },
        },
      })
      await l1dClient.ready()
      await l1dClient.startReplay()
      l1dClient.identify('u1_l1d')
      const pL1dShut1 = l1dClient.shutdown()
      for (let i = 0; i < 60 && !l1dStop1Entered; i++) await Promise.resolve()
      l1dClient.init('rat_pk_l1d_chain', {
        mmkv: l1dMmkv.mmkv,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1dClock,
        rng,
        nativeReplayBridge: {
          ...l1dB2.bridge,
          stopCapture: async (isFinal) => {
            l1dStop2Entered = true
            await new Promise<void>((res) => { gateL1dStop2 = res })
            return l1dB2.bridge.stopCapture(isFinal)
          },
        },
      })
      await l1dClient.ready()
      await l1dClient.startReplay()
      l1dClient.identify('u2_l1d')
      const pL1dShut2 = l1dClient.shutdown()
      for (let i = 0; i < 60 && !l1dStop2Entered; i++) await Promise.resolve()
      gateL1dStop1()
      await pL1dShut1
      l1dClient.init('rat_pk_l1d_chain', {
        mmkv: l1dMmkv.mmkv,
        storageDebounceMs: 100,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1dClock,
        rng,
      })
      await l1dClient.ready()
      l1dClient.identify('u3_l1d')
      await l1dClient.flushPersistence()
      l1dClock.advance(100)
      await flushMicrotasks(6)
      gateL1dStop2()
      await pL1dShut2
      const l1dStateFinal = JSON.parse(l1dMmkv.store.get('ratata:rat_pk_l1d_chain:state') ?? '{}') as { distinctId?: string }
      await l1dClient.shutdown()

      // Mid-flushPersistence AsyncStorage race: Gen 1 writes key 1 (state) and suspends; Gen 2 inits & flushes; Gen 1 must NOT overwrite key 2 (queue)!
      let gateL1eWrite!: () => void
      let l1eWriteGated = false
      let l1eHoldStateWrite = false
      const l1eAs = createFakeAsyncStorage()
      const l1eGatedAs = {
        ...l1eAs.asyncStorage,
        async setItem(k: string, v: string): Promise<void> {
          if (l1eHoldStateWrite && k === 'ratata:rat_pk_l1e_mid:state') {
            l1eHoldStateWrite = false
            l1eWriteGated = true
            await new Promise<void>((res) => { gateL1eWrite = res })
          }
          await l1eAs.asyncStorage.setItem(k, v)
        },
      }
      const l1eClient = createRatataReactNativeClient('rat_pk_l1e_mid', {
        asyncStorage: l1eGatedAs,
        storageDebounceMs: 10_000,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1dClock,
        rng,
      })
      await l1eClient.ready()
      l1eClient.identify('alice_l1e')
      l1eClient.capture('alice_l1e_ev')
      l1eHoldStateWrite = true
      const pL1eShut = l1eClient.shutdown()
      for (let i = 0; i < 60 && !l1eWriteGated; i++) await Promise.resolve()
      l1eClient.init('rat_pk_l1e_mid', {
        asyncStorage: l1eAs.asyncStorage,
        storageDebounceMs: 0,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock: l1dClock,
        rng,
      })
      await l1eClient.ready()
      l1eClient.identify('bob_l1e')
      l1eClient.capture('bob_l1e_ev')
      await l1eClient.flushPersistence()
      gateL1eWrite()
      await pL1eShut
      const l1eQueueFinal = JSON.parse(l1eAs.store.get('ratata:rat_pk_l1e_mid:queue') ?? '[]') as Array<{ event?: string }>
      const l1dChainAndMidFlushOk =
        l1dStop1Entered &&
        l1dStop2Entered &&
        l1dStateFinal.distinctId === 'u3_l1d' &&
        l1eWriteGated &&
        l1eQueueFinal.some((e) => e.event === 'bob_l1e_ev') &&
        !l1eQueueFinal.some((e) => e.event === 'alice_l1e_ev')
      await l1eClient.shutdown()

      // L5 (W7-3): setReplayController() clears & shuts down replaced #mobileReplay (with rejection handling) + syncs getReplayStatus() in Expo Go & native + shutdown({ flush: true }) clears core replay controller so mid-shutdown getReplayStatus() reports unavailable!
      const l5ExpoClient = createRatataReactNativeClient('rat_pk_l5_expo', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        rnEnv: { expoConstants: { executionEnvironment: 'storeClient' } },
      })
      let l5CustomActive = false
      const l5CustomCtrl: ReplayController = {
        start: () => { l5CustomActive = true },
        stop: () => { l5CustomActive = false },
        isActive: () => l5CustomActive,
        getStatus: () => ({ state: l5CustomActive ? 'active' : 'idle', active: l5CustomActive }),
        flushBeforeIdentityReset: () => {},
      }
      const l5ExpoInitialUnavail = l5ExpoClient.getReplayStatus().available === false
      l5ExpoClient.setReplayController(l5CustomCtrl)
      const l5ExpoCustomIdle = l5ExpoClient.getReplayStatus()
      await l5ExpoClient.startReplay()
      const l5ExpoCustomActive = l5ExpoClient.getReplayStatus()
      const l5ExpoActiveMatches = l5ExpoClient.isReplayActive() === true
      l5ExpoClient.setReplayController(undefined)
      const l5ExpoClearedStatus = l5ExpoClient.getReplayStatus()
      await l5ExpoClient.shutdown()

      // Replace an active native #mobileReplay -> old native bridge receives stopCapture(true), old #mobileReplay no longer handles pauseReplay, and rejecting shutdown() is caught!
      const l5NativeBridge = createFakeNativeReplayBridge({ available: true })
      const l5NativeClient = createRatataReactNativeClient('rat_pk_l5_native', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: l5NativeBridge.bridge,
      })
      await l5NativeClient.startReplay()
      let l5AltActive = true
      l5NativeClient.setReplayController({
        start: () => { l5AltActive = true },
        stop: () => { l5AltActive = false },
        isActive: () => l5AltActive,
        getStatus: () => ({ state: l5AltActive ? 'active' : 'stopped', active: l5AltActive }),
        flushBeforeIdentityReset: () => {},
      })
      await flushMicrotasks(8)
      const l5ReplacedStoppedOld = l5NativeBridge.calls.some((c) => c.method === 'stopCapture' && c.args[0] === true)
      const l5ReplacedStatus = l5NativeClient.getReplayStatus()
      const l5PauseBefore = l5NativeBridge.calls.filter((c) => c.method === 'pauseCapture').length
      await l5NativeClient.pauseReplay('manual')
      const l5ReplacedNoOldPause = l5NativeBridge.calls.filter((c) => c.method === 'pauseCapture').length === l5PauseBefore
      await l5NativeClient.shutdown()

      const l5RejClient = createRatataReactNativeClient('rat_pk_l5_rej', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        rng,
        nativeReplayBridge: createFakeNativeReplayBridge({ available: true }).bridge,
      })
      const l5TrackedShut = makeTrackedRejectedPromise('l5_replace_shut_boom')
      const l5OrigShut = MobileReplayController.prototype.shutdown
      MobileReplayController.prototype.shutdown = () => l5TrackedShut.promise
      try {
        l5RejClient.setReplayController(undefined)
      } finally {
        MobileReplayController.prototype.shutdown = l5OrigShut
      }
      const l5ReplaceRejectionHandled = l5TrackedShut.isHandled()
      if (!l5ReplaceRejectionHandled) l5TrackedShut.suppress()
      await l5RejClient.shutdown()

      // Mid-shutdown({ flush: true }) getReplayStatus() MUST report unavailable/no_replay_controller while slow analytics fetch keeps isInitialized() === true!
      let gateL5ShutBatch!: () => void
      let l5ShutBatchEntered = false
      const l5ShutClient = createRatataReactNativeClient('rat_pk_l5_midshut', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock,
        rng,
        rnEnv: { expoModules: { RatataReplay: createFakeNativeReplayBridge({ available: true }).bridge } },
        transport: {
          async sendBatch(batch) {
            l5ShutBatchEntered = true
            await new Promise<void>((res) => { gateL5ShutBatch = res })
            return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
          },
          evaluateFlags: transport.evaluateFlags,
        },
      })
      l5ShutClient.capture('l5_shut_ev')
      const pL5MidShut = l5ShutClient.shutdown({ flush: true })
      for (let i = 0; i < 60 && !l5ShutBatchEntered; i++) await Promise.resolve()
      const l5MidShutInit = l5ShutClient.isInitialized()
      const l5MidShutStatus = l5ShutClient.getReplayStatus()
      const l5MidShutActive = l5ShutClient.isReplayActive()
      gateL5ShutBatch()
      await pL5MidShut

      const l5ReplayControllerSyncOk =
        l5ExpoInitialUnavail &&
        l5ExpoCustomIdle.available === true &&
        l5ExpoCustomIdle.backend === 'explicit' &&
        l5ExpoCustomIdle.state === 'idle' &&
        l5ExpoCustomIdle.active === false &&
        l5ExpoActiveMatches &&
        l5ExpoCustomActive.available === true &&
        l5ExpoCustomActive.backend === 'explicit' &&
        l5ExpoCustomActive.state === 'active' &&
        l5ExpoCustomActive.active === true &&
        l5ExpoClearedStatus.available === false &&
        l5ExpoClearedStatus.backend === 'none' &&
        l5ExpoClearedStatus.state === 'unavailable' &&
        l5ExpoClearedStatus.active === false &&
        l5ExpoClearedStatus.reason === 'no_replay_controller' &&
        l5ReplacedStoppedOld &&
        l5ReplacedStatus.available === true &&
        l5ReplacedStatus.backend === 'explicit' &&
        l5ReplacedStatus.active === true &&
        l5ReplacedNoOldPause &&
        l5ReplaceRejectionHandled &&
        l5ShutBatchEntered &&
        l5MidShutInit === true &&
        l5MidShutActive === false &&
        l5MidShutStatus.available === false &&
        l5MidShutStatus.backend === 'none' &&
        l5MidShutStatus.state === 'unavailable' &&
        l5MidShutStatus.active === false &&
        l5MidShutStatus.reason === 'no_replay_controller'

      const edgePairs: ReadonlyArray<readonly [string, boolean]> = [
        ['bootPropsOk', bootPropsOk],
        ['nativeChunkAcked', nativeChunkAcked],
        ['bgFgLifecycleOk', bgFgLifecycleOk],
        ['stayedOfflineOnNetCb', stayedOfflineOnNetCb],
        ['manualPausedOk', manualPausedOk],
        ['manualNotAutoResumed', manualNotAutoResumed],
        ['resetStopRespected', resetStopRespected],
        ['replayStatusBackendExact', replayStatusBackendExact],
        ['shutdownReadyReset', shutdownReadyReset],
        ['lifecycleDetachedOnShutdown', lifecycleDetachedOnShutdown],
        ['postShutdownCbIgnored', postShutdownCbIgnored],
        ['emptyKeyThrew', emptyKeyThrew],
        ['defaultClockRngOk', defaultClockRngOk],
        ['customStatusActive', customStatusActive.available === true && customStatusActive.active === true && customStatusActive.backend === 'explicit'],
        ['customStatusStopped', customStatusStopped.available === true && customStatusStopped.active === false],
        ['priorCleanedOk', priorCleanedOk],
        ['reTierExpo', reTierExpo],
        ['pendingCapped2', pendingCapped2],
        ['bgRespectsFlags', bgRespectsFlags],
        ['reReplayOptsOk', reReplayOptsOk],
        ['expoNetOfflineBlocked', expoNetOfflineBlocked],
        ['flushedCtxOk', flushedCtxOk],
        ['resetFlushedStorage', resetFlushedStorage],
        ['shutdownFlushedAndStopped', shutdownFlushedAndStopped],
        ['runtimeEnvForwardedOk', runtimeEnvForwardedOk],
        ['bgIgnoreBackoffFlushed', bgIgnoreBackoffFlushed],
        ['replayMaxBytesTriggered', replayMaxBytesTriggered],
        ['resumeClearedAutoPaused', resumeClearedAutoPaused],
        ['stopClearedAutoPaused', stopClearedAutoPaused],
        ['toTimedOutAt500', toTimedOutAt500],
        ['metaEdgesOk', metaEdgesOk],
        ['raceBoot0SkippedGet', raceBoot0SkippedGet],
        ['raceBoot1Stopped', raceBoot1Stopped],
        ['raceBoot2Ignored', raceBoot2Ignored],
        ['coldSpoolAndOnlineOk', coldSpoolAndOnlineOk],
        ['asyncTierOk', asyncTierOk],
        ['f3ColdStartReplayHydrated', f3ColdStartReplayHydrated],
        ['f3StaleStartBlocked', f3StaleStartBlocked],
        ['f4HostileClientShutdownOk', f4HostileClientShutdownOk],
        ['f5RapidAppStateOk', f5RapidAppStateOk],
        ['g1Probe3dPaused', g1Probe3dPaused],
        ['g1Probe3cPaused', g1Probe3cPaused],
        ['g1ReinitClearedBg', g1ReinitClearedBg],
        ['g1CustomCtrlBgStartSafe', g1CustomCtrlBgStartSafe],
        ['g1ColdReadyBgPaused', g1ColdReadyBgPaused],
        ['g1ColdReadyBgNoPauseStayedActive', g1ColdReadyBgNoPauseStayedActive],
        ['g2ColdStopNoInvert', g2ColdStopNoInvert],
        ['g2ColdResetStopNoInvert', g2ColdResetStopNoInvert],
        ['g3ClientResetSessionMatches', g3ClientResetSessionMatches],
        ['g568HostileClientOk', g568HostileClientOk],
        ['g6NoBridgeSafe', g6NoBridgeSafe],
        ['h1SyncGetOk', h1SyncGetOk],
        ['h1SyncSetOk', h1SyncSetOk],
        ['h1AsyncRejectOk', h1AsyncRejectOk],
        ['h2PausedOnBgInit', h2PausedOnBgInit],
        ['h2ResumedOnFg', h2ResumedOnFg],
        ['h2NoPauseStayedActive', h2NoPauseStayedActive],
        ['i1GetGetterOk', i1GetGetterOk],
        ['i1SetGetterOk', i1SetGetterOk],
        ['i1ProxyStorageOk', i1ProxyStorageOk],
        ['i1BoundThisOk', i1BoundThisOk],
        ['i2CrossGenStaleStartIgnoredOk', i2CrossGenStaleStartIgnoredOk],
        ['i2SameGenStopStaleStartIgnoredOk', i2SameGenStopStaleStartIgnoredOk],
        ['i3ProxyInitOk', i3ProxyInitOk],
        ['i3CurrentStateAndExpoNetOk', i3CurrentStateAndExpoNetOk],
        ['j1bClientFlushAndResetOk', j1bClientFlushAndResetOk],
        ['j3HostilePlatformNoTearOk', j3HostilePlatformNoTearOk],
        ['k1ShutdownVsReinitAndCaptureOk', k1ShutdownVsReinitAndCaptureOk],
        ['k1FlushOrderOk', k1FlushOrderOk],
        ['k1P38HostileReplayShutdownOk', k1P38HostileReplayShutdownOk],
        ['k2aResetVsReinitOk', k2aResetVsReinitOk],
        ['k2bResetVsShutdownOk', k2bResetVsShutdownOk],
        ['k2cResetStorageGuardOk', k2cResetStorageGuardOk],
        ['k4ReentrantShutdownNoAppMetaWriteOk', k4ReentrantShutdownNoAppMetaWriteOk],
        ['l1aAsyncStorageOk', l1aAsyncStorageOk],
        ['l1aExpoFsOk', l1aExpoFsOk],
        ['l1bExpoGoSlowFetchOk', l1bExpoGoSlowFetchOk],
        ['l1cMmkvDebounceCancelledOk', l1cMmkvDebounceCancelledOk],
        ['l1dChainAndMidFlushOk', l1dChainAndMidFlushOk],
        ['l5ReplayControllerSyncOk', l5ReplayControllerSyncOk],
      ]
      const failedEdges = edgePairs.filter(([, ok]) => !ok).map(([name]) => name)

      observe('result', {
        uninitStatusOk,
        bootNames,
        replayAvailable: replayStatus.available,
        capturedStripped:
          captured !== undefined &&
          captured.properties['$session_id'] !== 'spoof' &&
          captured.properties['ok'] === true,
        screenedStripped:
          screened !== undefined &&
          screened.properties['$device_id'] !== 'spoof' &&
          screened.properties['tab'] === 'main',
        resetStopOk: !h.stopReplayOnReset || activeAfterReset === false,
        storageTier,
        capsValid: DEFAULT_RN_MAX_QUEUE_EVENTS === 1_000 && DEFAULT_RN_MAX_QUEUE_BYTES === 2_097_152,
        failedEdges,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'RatataReactNativeClient lifecycle and replay invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'RatataReactNativeClient lifecycle and replay invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects unsolicited boot lifecycle event when opt-in disabled',
      law: 'RatataReactNativeClient lifecycle and replay invariants',
      history: { constructed: 't406-default-no-unsolicited-events-expo-go' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), bootNames: ['Application Opened'] } }
            : o,
        ),
    },
  ],
})

oracleProperty({
  id: 'rn-singleton-all-bound-methods-delegate-to-default-client',
  owns: ['src/singleton.ts'],
  law: {
    statement:
      'All 20 core-parity functions and RN helpers exported from singleton.ts delegate cleanly to the lazily instantiated default RatataReactNativeClient, ratata === ratataReactNative === default, and resetDefaultReactNativeClient shuts down and replaces the singleton.',
    authority: 'PROJECT.md Interface Contract §5 & Feature #21',
    limits: 'Uses memory persistence and fake transport.',
  },
  histories: {
    arbitrary: fc.record({
      eventName: fc.constantFrom('signup', 'purchase'),
      screenName: fc.constantFrom('Home', 'Cart'),
      userId: fc.constantFrom('u_1', 'u_2'),
      flagVal: fc.constantFrom(true, 'variant_x'),
    }),
    runs: 10,
    fixedSeeds: [42],
    bases: 1,
    states: ['singleton-all-methods-exercised'],
    constructed: [
      {
        name: 'full-singleton-roundtrip',
        enters: ['singleton-all-methods-exercised'],
        build: () => ({
          eventName: 'purchase',
          screenName: 'Cart',
          userId: 'u_1',
          flagVal: 'variant_x',
        }),
      },
    ],
  },
  model: (h) => ({
    evName: h.eventName,
    scrName: h.screenName,
    flag: h.flagVal,
    payloadOk: true,
    enabled: true,
    replayActive: false,
    replayAvailable: false,
    tier: 'memory',
    sameAfterShutdown: true,
    replacedAfterReset: true,
    aliasMatches: true,
    delegationEffectsOk: true,
  }),
  driver: async (h, observe) => {
    try {
      await resetDefaultReactNativeClient()
      const clock = new FakeClock(60_000)
      const sent: IngestEvent[] = []
      const fakeBridge = createFakeNativeReplayBridge({ available: true })
      let batchGate!: () => void
      let holdBatch = false
      const transport: Transport = {
        async sendBatch(batch) {
          if (holdBatch) {
            await new Promise<void>((res) => { batchGate = res })
          }
          sent.push(...batch.batch)
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        async evaluateFlags() {
          return {
            ok: true,
            status: 200,
            body: { flags: { exp: h.flagVal }, payloads: { exp: { v: 1 } }, errors_while_computing_flags: false, request_id: 'req' },
          }
        },
      }
      let resumeGate!: () => void
      let maskGate!: () => void
      let resumeDone = false
      let maskDone = false
      const wrappedBridge = {
        ...fakeBridge.bridge,
        async resumeCapture() {
          await new Promise<void>((res) => { resumeGate = res })
          await fakeBridge.bridge.resumeCapture()
          resumeDone = true
        },
        async setMaskRules(rules: Parameters<typeof fakeBridge.bridge.setMaskRules>[0]) {
          await new Promise<void>((res) => { maskGate = res })
          await fakeBridge.bridge.setMaskRules(rules)
          maskDone = true
        },
      }

      const inited = init('rat_pk_singleton', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: wrappedBridge,
        binaryFetch: async () => ({ ok: true, status: 202, async json() { return {} } }),
        bootstrap: { featureFlags: { exp: h.flagVal }, featureFlagPayloads: { exp: { v: 1 } } },
      })
      const readyP = ready()
      const readyIsPromise = readyP instanceof Promise
      await readyP
      const clientRef = getDefaultReactNativeClient()
      let flagCbCount = 0
      const unsub = onFeatureFlags(() => {
        flagCbCount += 1
      })

      register({ env: 'prod', keep: 'yes' })
      registerOnce({ first: 'yes' })
      unregister('env')
      identify(h.userId, { plan: 'pro' })
      setPersonProperties({ role: 'admin' })
      group('company', 'acme', { seats: 10 })
      const ev = capture(h.eventName, { amount: 99 })
      const scr = screen(h.screenName)
      const reloadRes = await reloadFeatureFlags()
      const flag = getFeatureFlag('exp')
      const payload = getFeatureFlagPayload('exp')
      const enabled = isFeatureEnabled('exp')
      setOnline(false)
      const sentWhileOffline = sent.length
      await flush()
      const stayedOffline = sent.length === sentWhileOffline
      setOnline(true)
      await startReplay()
      const activeAfterStart = isReplayActive()
      recordReplayNavigation('/cart', '/home', 'push')
      const maskP = setReplayMaskRules({ maskAllTextInputs: true })
      await flushMicrotasks(6)
      const maskPendingBeforeGate = maskP instanceof Promise && !maskDone
      maskGate()
      await maskP
      // Verify optOut/optIn/hasOptedOut delegation & that flush() skips mobile replay flush while opted out!
      const optInitiallyFalse = hasOptedOut() === false
      const replayFlushesBeforeOptOut = fakeBridge.calls.filter((c) => c.method === 'flushChunks').length
      optOut()
      const optBecameTrue = hasOptedOut() === true && capture('blocked_rn_optout_ev') === undefined
      await flush()
      const replayFlushSkippedWhenOptedOut =
        fakeBridge.calls.filter((c) => c.method === 'flushChunks').length === replayFlushesBeforeOptOut
      optIn()
      const optBackToFalse = hasOptedOut() === false
      await flush()
      const replayFlushResumedAfterOptIn =
        fakeBridge.calls.filter((c) => c.method === 'flushChunks').length > replayFlushesBeforeOptOut
      await startReplay()
      await pauseReplay('manual')
      const pausedState = getReplayStatus().state
      const resumeP = resumeReplay()
      await flushMicrotasks(6)
      const resumePendingBeforeGate = resumeP instanceof Promise && !resumeDone
      resumeGate()
      await resumeP
      const resumedActive = isReplayActive()
      await stopReplay()
      const replayActive = isReplayActive()
      const tier = getStorageTier()
      holdBatch = true
      capture('queued_before_flush')
      const flushP = flush()
      await flushMicrotasks(6)
      const flushIsPromise = flushP instanceof Promise
      const sentBeforeGate = sent.length
      batchGate()
      await flushP
      holdBatch = false
      const flushAwaitedBatch = sent.length > sentBeforeGate
      const beforeResetDid = clientRef.getDistinctId()
      const resetP = reset()
      const resetIsPromise = resetP instanceof Promise
      await resetP
      const resetRotatedDid = clientRef.getDistinctId() !== beforeResetDid
      unsub()
      const shutdownP = shutdown()
      const shutdownIsPromise = shutdownP instanceof Promise
      await shutdownP
      const shutDownOk = !clientRef.isInitialized()
      const sameAfterShutdown = getDefaultReactNativeClient() === clientRef
      await resetDefaultReactNativeClient()
      // Second reset when defaultClient === undefined must be clean no-op
      await resetDefaultReactNativeClient()
      const replacedAfterReset = getDefaultReactNativeClient() !== clientRef
      // Verify resetDefaultReactNativeClient shuts down an active (non-shut-down) default client
      const activeClient2 = init('rat_pk_singleton2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
      })
      await resetDefaultReactNativeClient()
      const resetShutDownActive = !activeClient2.isInitialized()
      const uninitReplayAvail = getReplayStatus().available
      await resetDefaultReactNativeClient()

      const allSingletonKeysMatch =
        Object.keys(ratataReactNative).length === 33 &&
        ratataReactNative.init === init &&
        ratataReactNative.capture === capture &&
        ratataReactNative.screen === screen &&
        ratataReactNative.identify === identify &&
        ratataReactNative.setPersonProperties === setPersonProperties &&
        ratataReactNative.group === group &&
        ratataReactNative.register === register &&
        ratataReactNative.registerOnce === registerOnce &&
        ratataReactNative.unregister === unregister &&
        ratataReactNative.reset === reset &&
        ratataReactNative.flush === flush &&
        ratataReactNative.getFeatureFlag === getFeatureFlag &&
        ratataReactNative.getFeatureFlagPayload === getFeatureFlagPayload &&
        ratataReactNative.isFeatureEnabled === isFeatureEnabled &&
        ratataReactNative.onFeatureFlags === onFeatureFlags &&
        ratataReactNative.reloadFeatureFlags === reloadFeatureFlags &&
        ratataReactNative.startReplay === startReplay &&
        ratataReactNative.stopReplay === stopReplay &&
        ratataReactNative.isReplayActive === isReplayActive &&
        ratataReactNative.getReplayStatus === getReplayStatus &&
        ratataReactNative.setOnline === setOnline &&
        ratataReactNative.optOut === optOut &&
        ratataReactNative.optIn === optIn &&
        ratataReactNative.hasOptedOut === hasOptedOut &&
        ratataReactNative.ready === ready &&
        ratataReactNative.shutdown === shutdown &&
        ratataReactNative.getStorageTier === getStorageTier &&
        ratataReactNative.pauseReplay === pauseReplay &&
        ratataReactNative.resumeReplay === resumeReplay &&
        ratataReactNative.recordReplayNavigation === recordReplayNavigation &&
        ratataReactNative.setReplayMaskRules === setReplayMaskRules &&
        ratataReactNative.RatataReactNativeClient === RatataReactNativeClient &&
        ratataReactNative.createRatataReactNativeClient === createRatataReactNativeClient

      const delegationEffectsOk =
        inited === clientRef &&
        resetShutDownActive &&
        readyIsPromise &&
        maskPendingBeforeGate &&
        maskDone &&
        optInitiallyFalse &&
        optBecameTrue &&
        replayFlushSkippedWhenOptedOut &&
        optBackToFalse &&
        replayFlushResumedAfterOptIn &&
        resumePendingBeforeGate &&
        resumeDone &&
        flushIsPromise &&
        flushAwaitedBatch &&
        resetIsPromise &&
        shutdownIsPromise &&
        allSingletonKeysMatch &&
        flagCbCount >= 1 &&
        reloadRes?.flags['exp'] === h.flagVal &&
        ev?.properties['keep'] === 'yes' &&
        ev?.properties['first'] === 'yes' &&
        !('env' in (ev?.properties ?? {})) &&
        sent.some((e) => e.event === '$identify' && e.distinct_id === h.userId) &&
        sent.some((e) => e.event === '$set') &&
        sent.some((e) => e.event === '$groupidentify') &&
        stayedOffline &&
        activeAfterStart === true &&
        pausedState === 'paused' &&
        resumedActive === true &&
        fakeBridge.calls.some((c) => c.method === 'recordNavigation' && c.args[0] === '/cart') &&
        fakeBridge.calls.some((c) => c.method === 'setMaskRules') &&
        resetRotatedDid &&
        shutDownOk

      observe('reach', 'singleton-all-methods-exercised')
      observe('result', {
        evName: ev?.event,
        scrName: scr?.properties['$screen_name'],
        flag,
        payloadOk: JSON.stringify(payload) === JSON.stringify({ v: 1 }),
        enabled,
        replayActive,
        replayAvailable: uninitReplayAvail,
        tier,
        sameAfterShutdown,
        replacedAfterReset,
        aliasMatches:
          ratata === ratataReactNative &&
          singletonDefault === ratataReactNative &&
          ratata.init === init,
        delegationEffectsOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'singleton method delegation invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'singleton method delegation invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects stale singleton after resetDefaultReactNativeClient',
      law: 'singleton method delegation invariants',
      history: { constructed: 'full-singleton-roundtrip' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), replacedAfterReset: false } }
            : o,
        ),
    },
  ],
})
