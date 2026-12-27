import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import { MemoryStorageAdapter } from '@ratata/core'
import {
  createFakeAsyncStorage,
  createFakeNativeReplayBridge,
  encodeBytesToBase64,
  FakeClock,
  flushMicrotasks,
  getObs,
  makeTrackedRejectedPromise,
  makeValidRtrpBytes,
  SeededRng,
} from './test-helpers.js'
import { createReactNativeStorageChain } from '../src/storage-chain.js'
import {
  DEFAULT_DRAIN_BATCH_SIZE,
  DEFAULT_NATIVE_FLUSH_INTERVAL_MS,
  DEFAULT_NATIVE_MAX_DEPTH,
  DEFAULT_NATIVE_MAX_NODES,
  DEFAULT_NATIVE_MAX_SPOOL_BYTES,
  DEFAULT_NATIVE_MAX_WALK_BUDGET_MS,
  DEFAULT_NATIVE_THROTTLE_MS,
  MAX_DISCARD_DRAIN_ROUNDS,
  MAX_SEQ_LRU_ENTRIES,
  MobileReplayController,
} from '../src/replay-controller.js'
import { MobileReplayTransport } from '../src/replay-transport.js'
import type { BinaryFetchLike, NativeSpooledChunk, RatataSdkError } from '../src/types.js'

interface ControllerHistory {
  readonly nativeAvailable: boolean
  readonly startSucceeds: boolean
  readonly isExpoGo: boolean
  readonly usePayloadBytes: boolean
  readonly corruptChunk: boolean
  readonly fatalNativeError: boolean
  readonly pauseAndResume: boolean
  readonly resetIdentity: boolean
  readonly sessionRotations: number
}

const controllerHistoryArb: fc.Arbitrary<ControllerHistory> = fc.record({
  nativeAvailable: fc.boolean(),
  startSucceeds: fc.boolean(),
  isExpoGo: fc.boolean(),
  usePayloadBytes: fc.boolean(),
  corruptChunk: fc.boolean(),
  fatalNativeError: fc.boolean(),
  pauseAndResume: fc.boolean(),
  resetIdentity: fc.boolean(),
  sessionRotations: fc.integer({ min: 0, max: 18 }),
})

oracleProperty({
  id: 'mobile-replay-controller-expo-go-fallback-lru-seq-spool-ack-and-circuit-breaker',
  owns: ['src/replay-controller.ts'],
  law: {
    statement:
      'MobileReplayController degrades with zero throws when native bridge is absent (available=false, state=unavailable); forwards all start/mask/session config fields accurately; persists 16-entry LRU chunk_seq monotonically across restarts; validates incoming spool/event chunks and auto-acks invalid payloads without sending; transmits valid raw binary chunks and acks native spool on 2xx; seals chunks on flushBeforeIdentityReset; and syncs stop/pause/resume/status/circuit-breaker states cleanly.',
    authority: 'SCOPE.md §2, PROJECT.md Feature #21, TEST_INFRA.md FA-08',
    limits: 'Uses fake native bridge, MemoryStorageAdapter, and binary fetch stub.',
  },
  histories: {
    arbitrary: controllerHistoryArb,
    runs: 25,
    fixedSeeds: [42, 5150],
    bases: 1,
    states: [
      'expo-go-unavailable',
      'valid-chunk-uploaded-and-acked',
      'corrupt-chunk-rejected-and-acked',
      'fatal-circuit-breaker-synced',
      'lru-evicted-over-16',
    ],
    constructed: [
      {
        name: 'expo-go-absent-bridge-zero-crash',
        enters: ['expo-go-unavailable'],
        build: () => ({
          nativeAvailable: false,
          startSucceeds: false,
          isExpoGo: true,
          usePayloadBytes: true,
          corruptChunk: false,
          fatalNativeError: false,
          pauseAndResume: true,
          resetIdentity: true,
          sessionRotations: 0,
        }),
      },
      {
        name: 'active-valid-chunk-pause-resume-reset-and-lru-eviction',
        enters: ['valid-chunk-uploaded-and-acked', 'lru-evicted-over-16'],
        build: () => ({
          nativeAvailable: true,
          startSucceeds: true,
          isExpoGo: false,
          usePayloadBytes: true,
          corruptChunk: false,
          fatalNativeError: false,
          pauseAndResume: true,
          resetIdentity: true,
          sessionRotations: 18,
        }),
      },
      {
        name: 'corrupt-chunk-and-fatal-circuit-breaker',
        enters: ['corrupt-chunk-rejected-and-acked', 'fatal-circuit-breaker-synced'],
        build: () => ({
          nativeAvailable: true,
          startSucceeds: true,
          isExpoGo: false,
          usePayloadBytes: false,
          corruptChunk: true,
          fatalNativeError: true,
          pauseAndResume: true,
          resetIdentity: false,
          sessionRotations: 1,
        }),
      },
      {
        name: 'start-capture-refused-syncs-native-status',
        enters: ['fatal-circuit-breaker-synced'],
        build: () => ({
          nativeAvailable: true,
          startSucceeds: false,
          isExpoGo: false,
          usePayloadBytes: false,
          corruptChunk: false,
          fatalNativeError: false,
          pauseAndResume: false,
          resetIdentity: false,
          sessionRotations: 0,
        }),
      },
    ],
  },
  model: (h) => ({
    statusBeforeAvailable: h.nativeAvailable,
    statusBeforeState: h.nativeAvailable ? 'idle' : 'unavailable',
    statusBeforeBackend: h.nativeAvailable ? 'explicit' : 'none',
    statusBeforeReason: h.nativeAvailable
      ? undefined
      : h.isExpoGo
        ? 'expo_go_unavailable'
        : 'native_module_unavailable',
    activeAfterStart: h.nativeAvailable && h.startSucceeds,
    initialChunkSeq: h.nativeAvailable ? 3 : undefined,
    uploadMode: h.nativeAvailable ? 'js' : undefined,
    spoolAcked: h.nativeAvailable,
    corruptUploadBlocked: true,
    resetSealOk: true,
    lruBounded: true,
    failedChecks: [] as string[],
  }),
  driver: async (h, observe) => {
    try {
      // Emit reach states from inputs so mutants fail check() cleanly instead of crashing `enters`
      if (!h.nativeAvailable) observe('reach', 'expo-go-unavailable')
      if (h.nativeAvailable && h.startSucceeds && !h.corruptChunk) {
        observe('reach', 'valid-chunk-uploaded-and-acked')
      }
      if (h.nativeAvailable && h.startSucceeds && h.corruptChunk) {
        observe('reach', 'corrupt-chunk-rejected-and-acked')
      }
      if (h.nativeAvailable && (!h.startSucceeds || h.fatalNativeError)) {
        observe('reach', 'fatal-circuit-breaker-synced')
      }
      if (h.nativeAvailable && h.startSucceeds && h.sessionRotations >= MAX_SEQ_LRU_ENTRIES) {
        observe('reach', 'lru-evicted-over-16')
      }

      const clock = new FakeClock(30_000)
      const rng = new SeededRng(42)
      const storage = new MemoryStorageAdapter()
      const seqKey = 'ratata:pk:replay_seq'
      storage.setItem(
        seqKey,
        JSON.stringify([
          ['0195c000-0000-7000-8000-000000000001:0195c000-0000-7000-8000-000000000002', 3],
        ]),
      )

      const uploadedReqs: Array<{ url: string; key: string; idem: string; body: Uint8Array }> = []
      const errors: RatataSdkError[] = []
      const fetchFn: BinaryFetchLike = async (url, init) => {
        uploadedReqs.push({
          url,
          key: init.headers['X-Ratata-Api-Key'] ?? '',
          idem: init.headers['Idempotency-Key'] ?? '',
          body: init.body,
        })
        return { ok: true, status: 202, async json() { return {} } }
      }

      const fakeBridge = createFakeNativeReplayBridge({
        available: h.nativeAvailable,
        startResult: h.startSucceeds,
      })
      if (!h.startSucceeds) {
        fakeBridge.status = {
          ...fakeBridge.status,
          state: 'error',
          active: false,
          circuitBreakerTripped: true,
          consecutiveErrors: 5,
          reason: 'circuit_breaker',
        }
      }

      const validBytes = makeValidRtrpBytes({ chunkSeq: 3 })
      const badBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03])
      const bytes = h.corruptChunk ? badBytes : validBytes
      const spooledChunk: NativeSpooledChunk = {
        chunkId: 'spool_c1',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 3,
        byteLength: bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: h.usePayloadBytes ? bytes : undefined,
        payloadBase64: h.usePayloadBytes ? undefined : encodeBytesToBase64(bytes),
      }
      fakeBridge.spool.push(spooledChunk)

      let controller!: MobileReplayController
      const transport = new MobileReplayTransport({
        apiKey: 'rat_pk_rn',
        host: 'http://localhost:8080',
        fetchFn,
        clock,
        rng,
        onAckChunk: (id) => controller.ackNativeSpoolChunk(id),
        onError: (e) => errors.push(e),
      })

      controller = new MobileReplayController({
        transport,
        env: {
          Platform: { OS: 'ios' },
          expoConstants: h.isExpoGo ? { executionEnvironment: 'storeClient' } : undefined,
        },
        explicitBridge: h.nativeAvailable ? fakeBridge.bridge : undefined,
        storage,
        seqStorageKey: seqKey,
        onError: (e) => errors.push(e),
      })

      const ctx = {
        apiKey: 'rat_pk_rn',
        host: 'http://localhost:8080',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        distinctId: 'user_1',
        identityEpoch: 1,
      }

      const statusBefore = controller.getStatus()
      const ctorStatusOk =
        statusBefore.active === false &&
        (!h.nativeAvailable || (statusBefore.paused === false && statusBefore.platform === 'rn_ios'))
      // Inactive recordNavigation/recordCustomMarker/pause/resume must be no-ops!
      controller.recordNavigation('/before_start', '')
      controller.recordCustomMarker('u0', 'before_start')
      await controller.pause('manual')
      await controller.resume()
      const inactiveNoOpsOk =
        ctorStatusOk &&
        !fakeBridge.calls.some((c) => c.method === 'recordNavigation') &&
        !fakeBridge.calls.some((c) => c.method === 'recordCustomMarker') &&
        !fakeBridge.calls.some((c) => c.method === 'pauseCapture') &&
        !fakeBridge.calls.some((c) => c.method === 'resumeCapture')

      await controller.start(ctx, { uploadMode: 'js' })
      const statusRightAfterStart = controller.getStatus()
      await controller.start(ctx) // idempotent second start
      await flushMicrotasks(12)
      const activeAfterStart = controller.isActive()
      const firstChunkUploaded = uploadedReqs.length > 0

      let activeChecksOk = true
      if (h.nativeAvailable && h.startSucceeds) {
        activeChecksOk =
          statusRightAfterStart.available === true &&
          statusRightAfterStart.backend === 'explicit' &&
          statusRightAfterStart.state === 'active' &&
          statusRightAfterStart.active === true &&
          statusRightAfterStart.paused === false &&
          statusRightAfterStart.sessionId === ctx.sessionId &&
          statusRightAfterStart.windowId === ctx.windowId &&
          statusRightAfterStart.captureMode === 'mobile_wireframe' &&
          statusRightAfterStart.platform === 'rn_ios'

        if (!h.corruptChunk) {
          // Verify valid chunk advanced chunkSeq to 4 (3 + 1) and sent proper Idempotency-Key!
          const storedAfterFirst = JSON.parse(storage.getItem(seqKey) ?? '[]') as Array<[string, number]>
          const entry = storedAfterFirst.find(([k]) => k === `${ctx.sessionId}:${ctx.windowId}`)
          activeChecksOk =
            activeChecksOk &&
            entry?.[1] === 4 &&
            uploadedReqs[0]?.idem === `${ctx.sessionId}:${ctx.windowId}:3`
        } else {
          // Corrupt chunk must report RTRP validation error and ack spool without uploading
          activeChecksOk =
            activeChecksOk &&
            errors.some((e) => e.code === 'replay_error' && e.message === 'truncated') &&
            fakeBridge.ackedChunkIds.includes('spool_c1')
        }

        controller.recordNavigation('/home', '/init', 'tab')
        controller.recordCustomMarker('0195c000-0000-7000-8000-000000000099', 'checkout')
        const navRecorded = fakeBridge.calls.some(
          (c) =>
            c.method === 'recordNavigation' &&
            c.args[0] === '/home' &&
            c.args[1] === '/init' &&
            c.args[2] === 'tab',
        )
        const markerRecorded = fakeBridge.calls.some(
          (c) =>
            c.method === 'recordCustomMarker' &&
            c.args[0] === '0195c000-0000-7000-8000-000000000099' &&
            c.args[1] === 'checkout',
        )
        activeChecksOk = activeChecksOk && navRecorded && markerRecorded
        await controller.setMaskRules({ maskAllText: true })
        // Check status change propagation (null sessionId/windowId falls back to context!)
        fakeBridge.emitStatus({
          available: true,
          state: 'active',
          active: true,
          paused: false,
          reason: 'sync_ok',
          sessionId: null,
          windowId: null,
          captureMode: 'mobile_wireframe_tiles',
          platform: 'rn_ios',
          circuitBreakerTripped: false,
          consecutiveErrors: 2,
          bufferedRecords: 7,
          spooledChunks: 2,
          spooledBytes: 512,
          lowRamMode: true,
          framesDropped: 3,
        })
        const stSnap = controller.getStatus()
        activeChecksOk =
          activeChecksOk &&
          stSnap.available === true &&
          stSnap.backend === 'explicit' &&
          stSnap.state === 'active' &&
          stSnap.paused === false &&
          stSnap.reason === 'sync_ok' &&
          stSnap.sessionId === ctx.sessionId &&
          stSnap.windowId === ctx.windowId &&
          stSnap.captureMode === 'mobile_wireframe_tiles' &&
          stSnap.platform === 'rn_ios' &&
          stSnap.consecutiveErrors === 2 &&
          stSnap.bufferedRecords === 7 &&
          stSnap.spooledChunks === 2 &&
          stSnap.spooledBytes === 512 &&
          stSnap.lowRamMode === true &&
          stSnap.framesDropped === 3

        // Emit non-fatal error with empty code -> message falls back to err.message, stays active!
        const nonFatalObj = { code: '', message: 'warn_msg', fatal: false, consecutiveErrors: 1 }
        fakeBridge.emitError(nonFatalObj)
        const nonFatalErr = errors.find((e) => e.message === 'warn_msg')
        activeChecksOk =
          activeChecksOk &&
          controller.isActive() === true &&
          nonFatalErr?.code === 'replay_error' &&
          nonFatalErr.cause === nonFatalObj

        // Emit invalid base64 payload chunk -> reports invalid_native_chunk_payload and acks spool!
        fakeBridge.emitChunk({
          chunkId: 'bad_b64_chunk',
          sessionId: ctx.sessionId,
          windowId: ctx.windowId,
          chunkSeq: 9,
          byteLength: 5,
          hasFullSnapshot: false,
          isFinal: false,
          payloadBase64: '!!!',
        })
        activeChecksOk =
          activeChecksOk &&
          errors.some((e) => e.code === 'replay_error' && e.message === 'invalid_native_chunk_payload') &&
          fakeBridge.ackedChunkIds.includes('bad_b64_chunk')
      } else if (h.nativeAvailable && !h.startSucceeds) {
        activeChecksOk =
          statusRightAfterStart.state === 'error' &&
          statusRightAfterStart.circuitBreakerTripped === true &&
          statusRightAfterStart.consecutiveErrors === 5 &&
          statusRightAfterStart.reason === 'circuit_breaker'
      }

      let pauseResumeOk = true
      if (h.pauseAndResume) {
        const prePauseSpoolLen = fakeBridge.calls.filter((c) => c.method === 'drainSpool').length
        await controller.pause('background')
        const stPaused = controller.getStatus()
        await controller.resume()
        const stResumed = controller.getStatus()
        if (h.nativeAvailable && h.startSucceeds) {
          pauseResumeOk =
            fakeBridge.calls.some((c) => c.method === 'pauseCapture' && c.args[0] === 'background') &&
            fakeBridge.calls.filter((c) => c.method === 'drainSpool').length > prePauseSpoolLen &&
            stPaused.state === 'paused' &&
            stPaused.active === false &&
            stPaused.paused === true &&
            stPaused.reason === 'background' &&
            fakeBridge.calls.some((c) => c.method === 'resumeCapture') &&
            stResumed.state === 'active' &&
            stResumed.active === true &&
            stResumed.paused === false &&
            stResumed.reason === undefined
        }
      }

      let lruBounded = true
      if (h.nativeAvailable && h.startSucceeds && h.sessionRotations > 0) {
        for (let i = 0; i < h.sessionRotations; i++) {
          const sid = `0195c000-0000-7000-8000-${String(100 + i).padStart(12, '0')}`
          const chunkBytes = makeValidRtrpBytes({ sessionIdHex: sid, chunkSeq: 0 })
          fakeBridge.emitChunk({
            chunkId: `ev_${i}`,
            sessionId: sid,
            windowId: ctx.windowId,
            chunkSeq: 0,
            byteLength: chunkBytes.byteLength,
            hasFullSnapshot: true,
            isFinal: false,
            payloadBytes: chunkBytes,
          })
        }
        await flushMicrotasks(12)
        const persistedRaw = storage.getItem(seqKey)
        const persistedEntries = persistedRaw ? (JSON.parse(persistedRaw) as unknown[]) : []
        lruBounded = persistedEntries.length <= MAX_SEQ_LRU_ENTRIES
      }

      let resetCtxOk = true
      if (h.resetIdentity) {
        await controller.flushBeforeIdentityReset(ctx)
        const nextCtx = {
          ...ctx,
          apiKey: 'rat_pk_new',
          host: 'https://new.example.com',
          sessionId: '0195c000-0000-7000-8000-000000000077',
          windowId: '0195c000-0000-7000-8000-000000000088',
          distinctId: 'user_2',
          identityEpoch: 2,
        }
        controller.updateSessionContext(nextCtx)
        await flushMicrotasks(4)
        if (h.nativeAvailable && h.startSucceeds) {
          const setCtxCall = fakeBridge.calls.find((c) => c.method === 'setSessionContext')
          const arg = setCtxCall?.args[0] as Record<string, unknown> | undefined
          const stAfterCtx = controller.getStatus()
          resetCtxOk =
            arg?.['sessionId'] === nextCtx.sessionId &&
            arg?.['windowId'] === nextCtx.windowId &&
            arg?.['distinctId'] === nextCtx.distinctId &&
            arg?.['apiKey'] === nextCtx.apiKey &&
            arg?.['host'] === nextCtx.host &&
            arg?.['initialChunkSeq'] === 0 &&
            arg?.['identityEpoch'] === 2 &&
            stAfterCtx.sessionId === nextCtx.sessionId &&
            stAfterCtx.windowId === nextCtx.windowId
        }
      }

      let fatalErrOk = true
      if (h.fatalNativeError && h.nativeAvailable && h.startSucceeds) {
        const fatalObj = {
          code: 'circuit_breaker_open',
          message: 'too many native errors',
          fatal: true,
          consecutiveErrors: 5,
        }
        fakeBridge.emitError(fatalObj)
        const stFatal = controller.getStatus()
        const resumesBefore = fakeBridge.calls.filter((c) => c.method === 'resumeCapture').length
        await controller.resume()
        const resumesAfter = fakeBridge.calls.filter((c) => c.method === 'resumeCapture').length
        fatalErrOk =
          stFatal.state === 'error' &&
          stFatal.active === false &&
          stFatal.paused === false &&
          stFatal.reason === 'circuit_breaker_open' &&
          stFatal.circuitBreakerTripped === true &&
          stFatal.consecutiveErrors === 5 &&
          resumesAfter === resumesBefore
      }

      await controller.flush()
      controller.setOnline(false)
      controller.setOnline(true)
      await controller.shutdown()

      const startCalls = fakeBridge.calls.filter((c) => c.method === 'startCapture')
      const startCfg = startCalls[0]?.args[0] as Record<string, unknown> | undefined
      const resetFlushCalled = fakeBridge.calls.some(
        (c) => c.method === 'flushChunks' && c.args[0] === true,
      )

      // Comprehensive edge suite:
      // 1) All explicit start options + all explicit setMaskRules overrides + empty setMaskRules defaults + stop() status/detach/flush + setOnline actually pauses transport + flush(ignoreBackoff=true) unpauses retryPaused transport + Android default sdkVersion + throwing native methods + LRU monotonic/refresh/hydration (>16 entries, non-array, malformed entries, clampU32) + absent module no-ops!
      const eClock = new FakeClock(10_000)
      const eErrors: RatataSdkError[] = []
      let eStatus = 500
      let eUploads = 0
      const eUrls: string[] = []
      let eCtrl!: MobileReplayController
      const eTransport = new MobileReplayTransport({
        apiKey: 'k1',
        host: 'http://localhost:8080',
        clock: eClock,
        rng: new SeededRng(1),
        retryMaxAttempts: 1,
        requestTimeoutMs: 0,
        onAckChunk: (id) => eCtrl.ackNativeSpoolChunk(id),
        fetchFn: async (u) => {
          eUploads += 1
          eUrls.push(u)
          return { ok: eStatus === 202, status: eStatus, async json() { return {} } }
        },
      })
      const eBridge = createFakeNativeReplayBridge({ available: true })
      const eStorage = new MemoryStorageAdapter()
      let eStorageGetCount = 0
      const spyEStorage = {
        getItem(k: string) {
          eStorageGetCount += 1
          return eStorage.getItem(k)
        },
        setItem: (k: string, v: string) => eStorage.setItem(k, v),
        removeItem: (k: string) => eStorage.removeItem(k),
      }
      // Hydrate >16 entries + malformed entries + duplicate higher->lower max check + clampU32 edge values!
      const bigHyd: unknown[] = [
        'not_an_entry',
        [123, 5],
        ['bad_val', 'nope'],
        ['neg_s:w', -5],
        ['nan_s:w', null],
        ['over_s:w', 0x1_0000_0000],
        ['flt_s:w', 3.9],
      ]
      for (let i = 0; i < 18; i++) {
        bigHyd.push([`hs_${i}:w`, i + 1])
      }
      bigHyd.push(['hs_0:w', 99])
      bigHyd.push(['hs_0:w', 5]) // lower duplicate must NOT overwrite 99!
      eStorage.setItem('e_seq', JSON.stringify(bigHyd))

      eCtrl = new MobileReplayController({
        transport: eTransport,
        env: { Platform: { OS: 'android' } },
        explicitBridge: eBridge.bridge,
        storage: spyEStorage,
        seqStorageKey: 'e_seq',
        onError: (e) => eErrors.push(e),
      })
      const startCtxDiffHost = { ...ctx, host: 'https://start-endpoint.test', apiKey: 'rat_pk_start' }
      // Start with ALL explicit non-default options & distinct host/apiKey so start()'s setEndpoint() is verified!
      await eCtrl.start(startCtxDiffHost, {
        captureMode: 'mobile_wireframe_tiles',
        compression: 'none',
        maskAllTextInputs: false,
        maskAllText: true,
        maskAllImages: true,
        piiScrubber: false,
        flushIntervalMs: 1_234,
        maxNodesPerFrame: 500,
        maxTreeDepth: 20,
        maxWalkBudgetMs: 10,
        throttleMs: 200,
        maxSpoolBytes: 999_999,
        sdkVersion: 'custom-rn-1.0',
        uploadMode: 'js',
      })
      const explicitStartCfg = eBridge.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      const explicitStartOk =
        explicitStartCfg?.['sessionId'] === startCtxDiffHost.sessionId &&
        explicitStartCfg?.['windowId'] === startCtxDiffHost.windowId &&
        explicitStartCfg?.['apiKey'] === startCtxDiffHost.apiKey &&
        explicitStartCfg?.['host'] === startCtxDiffHost.host &&
        explicitStartCfg?.['captureMode'] === 'mobile_wireframe_tiles' &&
        explicitStartCfg?.['compression'] === 'none' &&
        explicitStartCfg?.['maskAllTextInputs'] === false &&
        explicitStartCfg?.['maskAllText'] === true &&
        explicitStartCfg?.['maskAllImages'] === true &&
        explicitStartCfg?.['piiScrubber'] === false &&
        explicitStartCfg?.['flushIntervalMs'] === 1_234 &&
        explicitStartCfg?.['maxNodesPerFrame'] === 500 &&
        explicitStartCfg?.['maxTreeDepth'] === 20 &&
        explicitStartCfg?.['maxWalkBudgetMs'] === 10 &&
        explicitStartCfg?.['throttleMs'] === 200 &&
        explicitStartCfg?.['maxSpoolBytes'] === 999_999 &&
        explicitStartCfg?.['sdkVersion'] === 'rn-android-0.1.0' &&
        explicitStartCfg?.['uploadMode'] === 'js'

      // B-2: Test setMaskRules canonical bare prefixes (no trailing `:`), trailing-colon stripping, internal-colon preservation, and empty/colon-only fallback!
      await eCtrl.setMaskRules({})
      await eCtrl.setMaskRules({
        maskAllTextInputs: false,
        maskAllText: true,
        maskAllImages: true,
        piiScrubber: false,
        maskNativeIdPrefix: 'm::',
        unmaskNativeIdPrefix: 'u:',
      })
      await eCtrl.setMaskRules({
        maskNativeIdPrefix: 'ns:vault:',
        unmaskNativeIdPrefix: ':::',
      })
      await eCtrl.setMaskRules({
        maskNativeIdPrefix: '',
        unmaskNativeIdPrefix: 'custom_unmask',
      })
      const maskCalls = eBridge.calls
        .filter((c) => c.method === 'setMaskRules')
        .map((c) => c.args[0] as Record<string, unknown>)
      const maskRulesOk =
        maskCalls[0]?.['maskAllTextInputs'] === true &&
        maskCalls[0]?.['maskAllText'] === false &&
        maskCalls[0]?.['maskAllImages'] === false &&
        maskCalls[0]?.['piiScrubber'] === true &&
        maskCalls[0]?.['maskNativeIdPrefix'] === '__ratata_mask__' &&
        maskCalls[0]?.['unmaskNativeIdPrefix'] === '__ratata_unmask__' &&
        maskCalls[1]?.['maskAllTextInputs'] === false &&
        maskCalls[1]?.['maskAllText'] === true &&
        maskCalls[1]?.['maskAllImages'] === true &&
        maskCalls[1]?.['piiScrubber'] === false &&
        maskCalls[1]?.['maskNativeIdPrefix'] === 'm' &&
        maskCalls[1]?.['unmaskNativeIdPrefix'] === 'u' &&
        maskCalls[2]?.['maskNativeIdPrefix'] === 'ns:vault' &&
        maskCalls[2]?.['unmaskNativeIdPrefix'] === '__ratata_unmask__' &&
        maskCalls[3]?.['maskNativeIdPrefix'] === '__ratata_mask__' &&
        maskCalls[3]?.['unmaskNativeIdPrefix'] === 'custom_unmask'

      // Test setOnline(false) blocks upload; then 500 pauses transport; verify start()'s setEndpoint directed upload to https://start-endpoint.test!
      eCtrl.setOnline(false)
      const cBytes1 = makeValidRtrpBytes({ chunkSeq: 10 })
      eBridge.emitChunk({
        chunkId: 'ec1',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 10,
        byteLength: cBytes1.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: cBytes1,
      })
      await flushMicrotasks(6)
      const offlineBlockedUpload = eUploads === 0
      eCtrl.setOnline(true)
      await flushMicrotasks(8)
      const startEndpointUsed = eUrls[0] === 'https://start-endpoint.test/api/v1/replay/ingest'
      const pausedBeforeFlush = eTransport.isRetryPaused === true
      eStatus = 202
      await eCtrl.flush()
      const flushUnpausedAndSent =
        startEndpointUsed &&
        eBridge.calls.some((c) => c.method === 'flushChunks' && c.args[0] === false) &&
        eTransport.queuedChunks === 0 &&
        eUploads === 2

      // Verify monotonic #advanceSeq + LRU refresh + single hydration (eStorageGetCount === 1)
      const cBytesLow = makeValidRtrpBytes({ chunkSeq: 5 })
      eBridge.emitChunk({
        chunkId: 'ec_low',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 5,
        byteLength: cBytesLow.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: cBytesLow,
      })
      await flushMicrotasks(6)
      eCtrl.updateSessionContext({
        ...ctx,
        host: 'https://updated-host.test',
      })
      await flushMicrotasks(4)
      const setCtxCalls2 = eBridge.calls.filter((c) => c.method === 'setSessionContext')
      const seqAfterLow = (
        setCtxCalls2[setCtxCalls2.length - 1]?.args[0] as Record<string, unknown> | undefined
      )?.['initialChunkSeq']
      const monotonicSeqOk = seqAfterLow === 11 && eStorageGetCount === 1
      const hydArr = JSON.parse(eStorage.getItem('e_seq') ?? '[]') as Array<[string, number]>
      const hydCapOk =
        hydArr.length === MAX_SEQ_LRU_ENTRIES &&
        hydArr.some(([k, v]) => k === 'hs_0:w' && v === 99) &&
        !hydArr.some(([k]) => k === 'bad_val')

      // Verify updateSessionContext updates transport endpoint + flushBeforeIdentityReset ACTUALLY drains ec_reset_spool & forces flush!
      eStatus = 500
      const cBytes2 = makeValidRtrpBytes({ chunkSeq: 12 })
      eBridge.emitChunk({
        chunkId: 'ec2',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 12,
        byteLength: cBytes2.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: cBytes2,
      })
      await flushMicrotasks(6)
      eStatus = 202
      eBridge.spool.push({
        chunkId: 'ec_reset_spool',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 13,
        byteLength: cBytes2.byteLength,
        hasFullSnapshot: false,
        isFinal: true,
        payloadBytes: cBytes2,
      })
      await eCtrl.flushBeforeIdentityReset(ctx)
      const resetDrainedAndUpdatedUrl =
        eTransport.queuedChunks === 0 &&
        eBridge.spool.length === 0 &&
        eUrls.some((u) => u === 'https://updated-host.test/api/v1/replay/ingest')

      // Pause BEFORE stop() so stop() transitions paused: true -> false AND drains ec_stop_spool!
      await eCtrl.pause('manual')
      eStatus = 500
      eBridge.emitChunk({
        chunkId: 'ec3',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 14,
        byteLength: cBytes2.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: cBytes2,
      })
      await flushMicrotasks(6)
      eStatus = 202
      eBridge.spool.push({
        chunkId: 'ec_stop_spool',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 15,
        byteLength: cBytes2.byteLength,
        hasFullSnapshot: false,
        isFinal: true,
        payloadBytes: cBytes2,
      })
      await eCtrl.stop()
      const stStopped = eCtrl.getStatus()
      const uploadsAfterStop = eUploads
      eBridge.emitChunk({
        chunkId: 'ec_after_stop',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 16,
        byteLength: cBytes2.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: cBytes2,
      })
      await flushMicrotasks(4)
      // Re-start directly after pause() verifies paused: true -> false in start()!
      await eCtrl.start(ctx)
      await eCtrl.pause('manual')
      await eCtrl.start(ctx)
      const pausedClearedOnStart =
        eCtrl.getStatus().paused === false && eCtrl.getStatus().reason === undefined
      const hydratedOnlyOnceAfterRestart = eStorageGetCount === 1
      await eCtrl.pause('manual')
      // Fatal error while paused transitions paused: true -> false in #handleNativeError!
      eBridge.emitError({ code: 'fatal_while_paused', message: 'boom', fatal: true, consecutiveErrors: 5 })
      const pausedClearedOnFatal = eCtrl.getStatus().paused === false
      // Now start() again after error (to verify #attachEvents when already attached does NOT double-subscribe!)
      const addListenerBeforeReStart = eBridge.calls.filter((c) => c.method === 'addListener').length
      await eCtrl.start(ctx)
      const noDoubleSubscribe = eBridge.calls.filter((c) => c.method === 'addListener').length === addListenerBeforeReStart
      await eCtrl.stop()
      eCtrl.updateSessionContext({ ...ctx, sessionId: 'stopped_ignored_sid' })
      const stopCountBeforeShutdown = eBridge.calls.filter((c) => c.method === 'stopCapture').length
      await eCtrl.shutdown()
      const stopCountAfterShutdown = eBridge.calls.filter((c) => c.method === 'stopCapture').length
      const stopAndShutdownOk =
        stStopped.available === true &&
        stStopped.backend === 'explicit' &&
        stStopped.state === 'stopped' &&
        stStopped.active === false &&
        stStopped.paused === false &&
        pausedClearedOnStart &&
        hydratedOnlyOnceAfterRestart &&
        pausedClearedOnFatal &&
        noDoubleSubscribe &&
        eBridge.spool.length === 0 &&
        eTransport.queuedChunks === 0 &&
        eUploads === uploadsAfterStop &&
        eCtrl.getStatus().sessionId !== 'stopped_ignored_sid' &&
        stopCountAfterShutdown === stopCountBeforeShutdown &&
        eTransport.enqueue({
          chunkId: 'post_dispose',
          sessionId: ctx.sessionId,
          windowId: ctx.windowId,
          chunkSeq: 99,
          bytes: cBytes2,
        }) === false

      // Shutdown while in 'error' state (else branch of shutdown) MUST detach native events!
      const errShutList: RatataSdkError[] = []
      const bErrShut = createFakeNativeReplayBridge({ available: true })
      const cErrShut = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bErrShut.bridge,
        onError: (e) => errShutList.push(e),
      })
      await cErrShut.start(ctx)
      bErrShut.emitError({ code: 'fatal_before_shut', message: 'boom', fatal: true, consecutiveErrors: 5 })
      const errsBeforeErrShut = errShutList.length
      await cErrShut.shutdown()
      bErrShut.emitError({ code: 'after_err_shut', message: 'ignored', fatal: false, consecutiveErrors: 1 })
      const errorStateShutdownDetached = errShutList.length === errsBeforeErrShut

      // 2) Android default config + maskAllInputs alias + non-array seq storage + throwing native methods + paused updateSessionContext + shutdown detaches active events!
      const err2: RatataSdkError[] = []
      const b2 = createFakeNativeReplayBridge({ available: true })
      const b2Wrap = {
        ...b2.bridge,
        setSessionContext: async () => {
          throw new Error('ctx_err')
        },
        recordNavigation: () => {
          throw new Error('nav_err')
        },
        recordCustomMarker: () => {
          throw new Error('mark_err')
        },
      }
      const badStorage = {
        getItem: () => '{}',
        setItem: () => {
          throw new Error('st_err')
        },
        removeItem: () => {},
      }
      let t2Uploads = 0
      const t2 = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock,
        rng,
        fetchFn: async () => {
          t2Uploads += 1
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      const c2 = new MobileReplayController({
        transport: t2,
        env: { Platform: { OS: 'android' } },
        explicitBridge: b2Wrap,
        storage: badStorage,
        seqStorageKey: 'bad_seq',
        onError: (e) => err2.push(e),
      })
      await c2.start(ctx, { maskAllInputs: false })
      c2.recordNavigation('/a', '')
      c2.recordCustomMarker('u', 'e')
      await c2.pause()
      c2.updateSessionContext({ ...ctx, sessionId: 'paused_sid', windowId: 'paused_wid' })
      await flushMicrotasks(6)
      const pausedCtxUpdated =
        c2.getStatus().sessionId === 'paused_sid' && c2.getStatus().windowId === 'paused_wid'
      // Shutdown while paused detaches events: subsequent native error must NOT hit err2!
      await c2.shutdown()
      const err2CountAfterShutdown = err2.length
      b2.emitError({ code: 'post_shutdown', message: 'ignored', fatal: false, consecutiveErrors: 1 })
      const shutdownDetachedEvents = err2.length === err2CountAfterShutdown && t2Uploads >= 0
      const c2StartCfg = b2.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      const ctxErr = err2.find((e) => e.message === 'set_session_context_failed')
      const err2AllNamed = err2.every((e) => typeof e.message === 'string' && e.message.length > 0)

      // 3) True LRU refresh order (#getNextSeq & #advanceSeq) + exact 16-entry hydration (no eviction!) + clampU32(0, -5, Infinity, 0x1_0000_0000, 7.9) + immediate >16 hydration eviction + malformed small-table rejection + missing seqStorageKey/missing storage persist guards!
      const lruStorage = new MemoryStorageAdapter()
      const exact16: Array<[string, number]> = []
      for (let i = 0; i < MAX_SEQ_LRU_ENTRIES; i++) {
        exact16.push([`l_${i}:w`, i === 0 ? 0 : i + 10])
      }
      lruStorage.setItem('lru_seq', JSON.stringify(exact16))
      const bLru = createFakeNativeReplayBridge({ available: true })
      const tLru = new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn })
      const cLru = new MobileReplayController({
        transport: tLru,
        env: {},
        explicitBridge: bLru.bridge,
        storage: lruStorage,
        seqStorageKey: 'lru_seq',
      })
      // Access l_0 (oldest, val=0) via start -> #getNextSeq refreshes l_0 to newest!
      await cLru.start({ ...ctx, sessionId: 'l_0', windowId: 'w' })
      // Emit chunk on l_1 (now oldest) -> #advanceSeq refreshes l_1 to newest!
      const l1Bytes = makeValidRtrpBytes({ chunkSeq: 12 })
      bLru.emitChunk({
        chunkId: 'l1_c',
        sessionId: 'l_1',
        windowId: 'w',
        chunkSeq: 12,
        byteLength: l1Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: l1Bytes,
      })
      // Now emit new 17th key l_new -> MUST evict l_2 (NOT l_0 or l_1)!
      bLru.emitChunk({
        chunkId: 'lnew_c',
        sessionId: 'l_new',
        windowId: 'w',
        chunkSeq: 0,
        byteLength: l1Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: l1Bytes,
      })
      // Also emit Infinity chunkSeq (clampU32(!Number.isFinite) -> 0) and exact 0!
      bLru.emitChunk({
        chunkId: 'linf_c',
        sessionId: 'l_inf',
        windowId: 'w',
        chunkSeq: Number.POSITIVE_INFINITY,
        byteLength: l1Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: l1Bytes,
      })
      await flushMicrotasks(8)
      const lruAfter = JSON.parse(lruStorage.getItem('lru_seq') ?? '[]') as Array<[string, number]>
      const lruRefreshOk =
        lruAfter.length === MAX_SEQ_LRU_ENTRIES &&
        lruAfter.some(([k]) => k === 'l_0:w') &&
        lruAfter.some(([k]) => k === 'l_1:w') &&
        !lruAfter.some(([k]) => k === 'l_2:w') &&
        lruAfter.some(([k, v]) => k === 'l_inf:w' && v === 0)
      await cLru.shutdown()

      // Immediate >16 hydration eviction (BEFORE any emitChunk!) + small-table malformed entry filtering (non-array array-like object, non-string key, non-number value)
      const over17Storage = new MemoryStorageAdapter()
      const over17: Array<[string, number]> = []
      for (let i = 0; i < MAX_SEQ_LRU_ENTRIES + 1; i++) {
        over17.push([`ov_${i}:w`, 50 + i])
      }
      over17Storage.setItem('ov_seq', JSON.stringify(over17))
      const bOv = createFakeNativeReplayBridge({ available: true })
      const cOv = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bOv.bridge,
        storage: over17Storage,
        seqStorageKey: 'ov_seq',
      })
      await cOv.start({ ...ctx, sessionId: 'ov_0', windowId: 'w' })
      const ov0StartSeq = (bOv.calls.find((c) => c.method === 'startCapture')?.args[0] as Record<string, unknown>)?.['initialChunkSeq']
      await cOv.shutdown()

      const malStorage = new MemoryStorageAdapter()
      malStorage.setItem(
        'mal_seq',
        JSON.stringify([
          { '0': 'obj_k:w', '1': 77 },
          [123, 5],
          ['bad_val:w', 'nope'],
          ['good_k:w', 4],
        ]),
      )
      const bMal = createFakeNativeReplayBridge({ available: true })
      const cMal = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bMal.bridge,
        storage: malStorage,
        seqStorageKey: 'mal_seq',
      })
      await cMal.start({ ...ctx, sessionId: 'obj_k', windowId: 'w' })
      bMal.emitChunk({
        chunkId: 'mal_c',
        sessionId: 'good_k',
        windowId: 'w',
        chunkSeq: 4,
        byteLength: l1Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: l1Bytes,
      })
      await flushMicrotasks(6)
      const malPersisted = JSON.parse(malStorage.getItem('mal_seq') ?? '[]') as Array<[unknown, unknown]>
      const malHydOk =
        ov0StartSeq === 0 &&
        (bMal.calls.find((c) => c.method === 'startCapture')?.args[0] as Record<string, unknown>)?.['initialChunkSeq'] === 0 &&
        malPersisted.length === 1 &&
        malPersisted[0]?.[0] === 'good_k:w' &&
        malPersisted[0]?.[1] === 5
      await cMal.shutdown()

      // Null raw storage + missing seqStorageKey (spy verifies 0 getItem/setItem calls!) + missing storage with seqStorageKey + unavailable no-ops
      const emptyStorage = new MemoryStorageAdapter()
      const bNoKey = createFakeNativeReplayBridge({ available: true })
      const tNoKey = new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn })
      const cNullRaw = new MobileReplayController({
        transport: tNoKey,
        env: {},
        explicitBridge: bNoKey.bridge,
        storage: emptyStorage,
        seqStorageKey: 'missing_key',
      })
      await cNullRaw.start(ctx)
      await cNullRaw.shutdown()

      let noKeyGetCalls = 0
      let noKeySetCalls = 0
      const spyNoKeyStorage = {
        getItem: () => {
          noKeyGetCalls += 1
          return null
        },
        setItem: () => {
          noKeySetCalls += 1
        },
        removeItem: () => {},
      }
      const bNoKey2 = createFakeNativeReplayBridge({ available: true })
      const cNoKey = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bNoKey2.bridge,
        storage: spyNoKeyStorage,
      })
      await cNoKey.start(ctx)
      bNoKey2.emitChunk({
        chunkId: 'nokey_c',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 0,
        byteLength: l1Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: l1Bytes,
      })
      await flushMicrotasks(4)
      await cNoKey.shutdown()

      const bNoStor = createFakeNativeReplayBridge({ available: true })
      const cNoStor = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bNoStor.bridge,
        seqStorageKey: 'orphan_key',
      })
      await cNoStor.start(ctx)
      bNoStor.emitChunk({
        chunkId: 'nostor_c',
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        chunkSeq: 0,
        byteLength: l1Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: l1Bytes,
      })
      await flushMicrotasks(4)
      await cNoStor.shutdown()
      const noKeyGuardsOk = noKeyGetCalls === 0 && noKeySetCalls === 0

      const cNoneErrs: RatataSdkError[] = []
      const tNone = new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn })
      const cNone = new MobileReplayController({
        transport: tNone,
        env: {},
        onError: (e) => cNoneErrs.push(e),
      })
      await cNone.start(ctx)
      await cNone.stop()
      await cNone.pause()
      await cNone.resume()
      await cNone.flush()
      await cNone.flushBeforeIdentityReset(ctx)
      cNone.updateSessionContext(ctx)
      await cNone.setMaskRules({ maskAllText: true })
      cNone.ackNativeSpoolChunk('x')
      await cNone.shutdown()
      const cNoneClean = cNoneErrs.length === 0 && cNone.getStatus().state === 'unavailable'

      // Non-finite / clampU32 verification via hydrated values
      const clampStorage = new MemoryStorageAdapter()
      clampStorage.setItem('cl_seq', JSON.stringify([['s_zero:w', 0], ['s_neg:w', -5], ['s_max:w', 0x1_0000_0000], ['s_flt:w', 7.9]]))
      const bClamp = createFakeNativeReplayBridge({ available: true })
      const tClamp = new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn })
      const cClamp = new MobileReplayController({
        transport: tClamp,
        env: {},
        explicitBridge: bClamp.bridge,
        storage: clampStorage,
        seqStorageKey: 'cl_seq',
      })
      await cClamp.start({ ...ctx, sessionId: 's_neg', windowId: 'w' })
      cClamp.updateSessionContext({ ...ctx, sessionId: 's_max', windowId: 'w' })
      cClamp.updateSessionContext({ ...ctx, sessionId: 's_flt', windowId: 'w' })
      cClamp.updateSessionContext({ ...ctx, sessionId: 's_zero', windowId: 'w' })
      await flushMicrotasks(4)
      const negSeq = (bClamp.calls.find((c) => c.method === 'startCapture')?.args[0] as Record<string, unknown>)?.['initialChunkSeq']
      const ctxCalls = bClamp.calls.filter((c) => c.method === 'setSessionContext').map((c) => (c.args[0] as Record<string, unknown>)['initialChunkSeq'])
      await cClamp.shutdown()

      // F3-1: Cold-start flush() BEFORE start() hydrates replay_seq so other sessions aren't wiped and current session doesn't regress!
      const coldSeqStorage = new MemoryStorageAdapter()
      coldSeqStorage.setItem('cold_seq', JSON.stringify([['sessA:winA', 5], ['sessB:winB', 10]]))
      const bColdSeq = createFakeNativeReplayBridge({ available: true })
      const coldBytes2 = makeValidRtrpBytes({ chunkSeq: 2 })
      bColdSeq.spool.push({
        chunkId: 'cold_retry_2',
        sessionId: 'sessA',
        windowId: 'winA',
        chunkSeq: 2,
        byteLength: coldBytes2.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: coldBytes2,
      })
      const cColdSeq = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bColdSeq.bridge,
        storage: coldSeqStorage,
        seqStorageKey: 'cold_seq',
        defaultFlushIntervalMs: 4_321,
      })
      await cColdSeq.flush()
      await cColdSeq.start({ ...ctx, sessionId: 'sessA', windowId: 'winA' })
      const coldStartCfg = bColdSeq.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      const coldPersisted = JSON.parse(coldSeqStorage.getItem('cold_seq') ?? '[]') as Array<[string, number]>
      const f3ColdFlushPreservedSeq =
        coldStartCfg?.['initialChunkSeq'] === 5 &&
        coldStartCfg?.['flushIntervalMs'] === 4_321 &&
        coldPersisted.some(([k, v]) => k === 'sessB:winB' && v === 10)
      await cColdSeq.shutdown()

      // F3-2: Direct MobileReplayController + async storage chain WITHOUT pre-awaiting storage.ready() + concurrent start() & flush() share single hydration!
      const asyncSeqBacking = createFakeAsyncStorage({
        initial: [['asyncseq:replay_seq', JSON.stringify([['async_s:async_w', 42]])]],
      })
      const asyncSeqChain = createReactNativeStorageChain({
        namespace: 'asyncseq',
        asyncStorage: asyncSeqBacking.asyncStorage,
        clock,
      })
      let asyncChainGets = 0
      const wrappedAsyncChain = {
        ready: () => asyncSeqChain.ready(),
        getItem: (k: string) => {
          asyncChainGets += 1
          return asyncSeqChain.getItem(k)
        },
        setItem: (k: string, v: string) => asyncSeqChain.setItem(k, v),
        removeItem: (k: string) => asyncSeqChain.removeItem(k),
      }
      const bAsyncSeq = createFakeNativeReplayBridge({ available: true })
      const cAsyncSeq = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bAsyncSeq.bridge,
        storage: wrappedAsyncChain,
        seqStorageKey: 'asyncseq:replay_seq',
      })
      await Promise.all([
        cAsyncSeq.start({ ...ctx, sessionId: 'async_s', windowId: 'async_w' }),
        cAsyncSeq.flush(),
      ])
      const asyncStartSeq = (bAsyncSeq.calls.find((c) => c.method === 'startCapture')?.args[0] as Record<string, unknown>)?.['initialChunkSeq']
      const f3AsyncChainHydratedOk = asyncStartSeq === 42 && asyncChainGets === 1
      await cAsyncSeq.shutdown()
      asyncSeqChain.close()

      // F3-3: Early updateSessionContext before hydration waits for storage.ready(), skips superseded context, and degrades cleanly if ready() rejects!
      let gateEarlyReady!: () => void
      const earlyCtxBridge = createFakeNativeReplayBridge({ available: true })
      const cEarlyCtx = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: earlyCtxBridge.bridge,
        storage: {
          ready: () => new Promise<void>((res) => { gateEarlyReady = res }),
          getItem: () => JSON.stringify([['ctx_b:w', 9]]),
          setItem: () => {},
          removeItem: () => {},
        },
        seqStorageKey: 'early_ctx_seq',
      })
      cEarlyCtx.updateSessionContext({ ...ctx, sessionId: 'ctx_a', windowId: 'w' })
      cEarlyCtx.updateSessionContext({ ...ctx, sessionId: 'ctx_b', windowId: 'w' })
      const earlyCallsBeforeReady = earlyCtxBridge.calls.filter((c) => c.method === 'setSessionContext').length
      gateEarlyReady()
      await flushMicrotasks(8)
      const earlyCtxCalls = earlyCtxBridge.calls.filter((c) => c.method === 'setSessionContext')
      const f3EarlyUpdateCtxOk =
        earlyCallsBeforeReady === 0 &&
        earlyCtxCalls.length === 1 &&
        (earlyCtxCalls[0]?.args[0] as Record<string, unknown>)?.['sessionId'] === 'ctx_b' &&
        (earlyCtxCalls[0]?.args[0] as Record<string, unknown>)?.['initialChunkSeq'] === 9
      await cEarlyCtx.shutdown()

      // F4: Hostile native bridge (BOTH sync throw and async reject across ALL methods + startCapture returning false + throwing onError + stop() from error state)!
      const verifyHostileMode = async (mode: 'sync' | 'async'): Promise<boolean> => {
        const boom = (msg: string): never | Promise<never> => {
          if (mode === 'sync') throw new Error(msg)
          return Promise.reject(new Error(msg))
        }
        const hbErrs: string[] = []
        let hbListeners = 0
        const baseB = createFakeNativeReplayBridge({ available: true })
        let failStart = true
        let startFalse = false
        let failGetStatus = false
        let failStop = false
        let failPause = false
        let failResume = false
        let failFlush = false
        let failDrain = false
        let failCtx = false
        let failMask = false
        let failAck = false
        let throwOnErr = false
        const hostileMod = {
          ...baseB.bridge,
          addListener: (e: string, cb?: (p: unknown) => void) => {
            hbListeners += 1
            const sub = baseB.bridge.addListener(e, cb)
            return {
              remove() {
                hbListeners -= 1
                sub?.remove()
              },
            }
          },
          startCapture: (cfg: Parameters<typeof baseB.bridge.startCapture>[0]) => {
            if (failStart) return boom('start_boom') as Promise<boolean>
            if (startFalse) return Promise.resolve(false)
            return baseB.bridge.startCapture(cfg)
          },
          getStatus: () => {
            if (failGetStatus) return boom('status_boom') as Promise<typeof baseB.status>
            return baseB.bridge.getStatus()
          },
          stopCapture: (isFinal: boolean) => {
            if (failStop) return boom('stop_boom') as Promise<boolean>
            return baseB.bridge.stopCapture(isFinal)
          },
          pauseCapture: (r: string) => {
            if (failPause) return boom('pause_boom') as Promise<void>
            return baseB.bridge.pauseCapture(r)
          },
          resumeCapture: () => {
            if (failResume) return boom('resume_boom') as Promise<void>
            return baseB.bridge.resumeCapture()
          },
          flushChunks: (isFinal: boolean) => {
            if (failFlush) return boom('flush_boom') as Promise<number>
            return baseB.bridge.flushChunks(isFinal)
          },
          drainSpool: (max: number) => {
            if (failDrain) return boom('drain_boom') as Promise<typeof baseB.spool>
            return baseB.bridge.drainSpool(max)
          },
          setSessionContext: (c: Parameters<typeof baseB.bridge.setSessionContext>[0]) => {
            if (failCtx) return boom('ctx_boom') as Promise<void>
            return baseB.bridge.setSessionContext(c)
          },
          setMaskRules: (r: Parameters<typeof baseB.bridge.setMaskRules>[0]) => {
            if (failMask) return boom('mask_boom') as Promise<void>
            return baseB.bridge.setMaskRules(r)
          },
          ackSpoolChunk: (id: string) => {
            if (failAck) return boom('ack_boom') as Promise<boolean>
            return baseB.bridge.ackSpoolChunk(id)
          },
        }
        const hc = new MobileReplayController({
          transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
          env: {},
          explicitBridge: hostileMod,
          onError: (e) => {
            hbErrs.push(e.message)
            if (throwOnErr) throw new Error('user_onError_boom')
          },
        })
        // 1) startCapture throws/rejects -> 0 leaked listeners, state='error', active=false, reason='start_capture_failed'
        await hc.start(ctx)
        const startThrowOk =
          hbListeners === 0 &&
          !hc.isActive() &&
          hc.getStatus().state === 'error' &&
          hc.getStatus().reason === 'start_capture_failed' &&
          hbErrs.includes('start_capture_failed')
        // 2) startCapture returns false + getStatus throws -> 0 leaked listeners, error reported
        failStart = false
        startFalse = true
        failGetStatus = true
        await hc.start(ctx)
        const startFalseOk =
          hbListeners === 0 &&
          hbErrs.includes('get_status_failed') &&
          hc.getStatus().available === true &&
          hc.getStatus().state === 'error'
        // 3) Successful start clears stale reason & attaches 3 listeners
        startFalse = false
        failGetStatus = false
        await hc.start(ctx)
        const startedClean = hc.isActive() && hc.getStatus().reason === undefined && hbListeners === 3
        // 4) pauseCapture fails -> stays active, reports pause_capture_failed
        failPause = true
        await hc.pause('manual')
        const pauseFailOk = hc.isActive() && hbErrs.includes('pause_capture_failed')
        // 5) pauseCapture succeeds, drainSpool fails -> still transitions to paused, reports drain_spool_failed
        failPause = false
        failDrain = true
        await hc.pause('manual')
        const drainFailPauseOk = hc.getStatus().state === 'paused' && hbErrs.includes('drain_spool_failed')
        // 6) resumeCapture fails -> stays paused, reports resume_capture_failed
        failDrain = false
        failResume = true
        await hc.resume()
        const resumeFailOk = hc.getStatus().state === 'paused' && hbErrs.includes('resume_capture_failed')
        failResume = false
        await hc.resume()
        // 7) flushChunks + setMaskRules + setSessionContext + ackSpoolChunk fail + throwing onError
        failFlush = true
        failMask = true
        failCtx = true
        failAck = true
        throwOnErr = true
        await hc.flush()
        await hc.flushBeforeIdentityReset(ctx)
        await hc.setMaskRules({ maskAllText: true })
        hc.updateSessionContext({ ...ctx, sessionId: 'ctx_hostile', windowId: 'w_hostile' })
        hc.ackNativeSpoolChunk('c_hostile')
        await flushMicrotasks(6)
        throwOnErr = false
        const opsFailOk =
          hbErrs.includes('flush_chunks_failed') &&
          hbErrs.includes('set_mask_rules_failed') &&
          hbErrs.includes('set_session_context_failed') &&
          hbErrs.includes('ack_spool_chunk_failed')
        // 8) startCapture failing while paused transitions paused: true -> false and state: 'error'
        failFlush = false
        await hc.pause('manual')
        const wasPausedBeforeStartFail = hc.getStatus().paused === true
        failStart = true
        await hc.start(ctx)
        const startFailFromPausedOk =
          wasPausedBeforeStartFail &&
          hc.getStatus().paused === false &&
          !hc.isActive() &&
          hc.getStatus().state === 'error'
        failStart = false
        await hc.start(ctx)
        // 9) stopCapture fails -> stop() still detaches all listeners and sets state='stopped', active=false
        failStop = true
        await hc.stop()
        const stopFailOk =
          hbListeners === 0 &&
          !hc.isActive() &&
          hc.getStatus().state === 'stopped' &&
          hbErrs.includes('stop_capture_failed')
        // 10) stop() from 'error' state preserves state='error' and detaches listeners
        failStop = false
        await hc.start(ctx)
        baseB.emitError({ code: 'cb_trip', message: 'cb', fatal: true, consecutiveErrors: 5 })
        await hc.stop()
        const stopFromErrorOk = hc.getStatus().state === 'error' && !hc.isActive() && hbListeners === 0
        await hc.shutdown()
        return (
          startThrowOk &&
          startFalseOk &&
          startedClean &&
          pauseFailOk &&
          drainFailPauseOk &&
          resumeFailOk &&
          opsFailOk &&
          startFailFromPausedOk &&
          stopFailOk &&
          stopFromErrorOk
        )
      }
      const f4HostileSyncOk = await verifyHostileMode('sync')
      const f4HostileAsyncOk = await verifyHostileMode('async')

      // F5: Rapid pause('background') -> resume() race while pauseCapture is pending MUST restore state='active'!
      let gatePauseCap!: () => void
      const bRace = createFakeNativeReplayBridge({ available: true })
      const bRaceMod = {
        ...bRace.bridge,
        pauseCapture: async (r: string) => {
          await new Promise<void>((res) => { gatePauseCap = res })
          return bRace.bridge.pauseCapture(r)
        },
      }
      const cRace = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bRaceMod,
      })
      await cRace.start(ctx)
      const pBgPause = cRace.pause('background')
      const pFgResume = cRace.resume()
      await flushMicrotasks(4)
      gatePauseCap()
      await Promise.all([pBgPause, pFgResume])
      const f5PauseResumeRaceOk =
        cRace.isActive() &&
        cRace.getStatus().state === 'active' &&
        bRace.calls.some((c) => c.method === 'resumeCapture')
      await cRace.shutdown()

      // G1: Serialized pauseForBackground / resumeFromBackground (Probe 3C bg->fg[pending]->bg, Probe 3D start[pending]->bg, manual pause preserved, clear #autoPaused in start/pause/resume/resumeFromBackground, pauseCapture failure does NOT set #autoPaused)!
      let gateBgResume!: () => void
      let holdBgResume = false
      let gateBgStart!: () => void
      let holdBgStart = false
      let failBgPause = false
      let failBgResume = false
      const bG1 = createFakeNativeReplayBridge({ available: true })
      const bG1Mod = {
        ...bG1.bridge,
        startCapture: async (cfg: Parameters<typeof bG1.bridge.startCapture>[0]) => {
          if (holdBgStart) {
            await new Promise<void>((res) => { gateBgStart = res })
          }
          return bG1.bridge.startCapture(cfg)
        },
        pauseCapture: async (r: string) => {
          if (failBgPause) throw new Error('g1_pause_boom')
          return bG1.bridge.pauseCapture(r)
        },
        resumeCapture: async () => {
          if (holdBgResume) {
            await new Promise<void>((res) => { gateBgResume = res })
          }
          if (failBgResume) throw new Error('g1_resume_boom')
          return bG1.bridge.resumeCapture()
        },
      }
      const cG1 = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bG1Mod,
      })
      // Probe 3D: startCapture pending -> pauseForBackground() -> ends paused -> resumeFromBackground() resumes!
      holdBgStart = true
      const pG1Start = cG1.start(ctx)
      await flushMicrotasks(4)
      const pG1StartBg = cG1.pauseForBackground()
      gateBgStart()
      await Promise.all([pG1Start, pG1StartBg])
      holdBgStart = false
      const g1Probe3dPaused = cG1.getStatus().state === 'paused' && !cG1.isActive()
      // Probe 3C: resumeFromBackground() (resumeCapture pending) -> pauseForBackground() -> ends paused -> resumeFromBackground() resumes!
      holdBgResume = true
      const pG1Fg = cG1.resumeFromBackground()
      await flushMicrotasks(4)
      const pG1Bg2 = cG1.pauseForBackground()
      gateBgResume()
      await Promise.all([pG1Fg, pG1Bg2])
      holdBgResume = false
      const g1Probe3cPaused = cG1.getStatus().state === 'paused' && !cG1.isActive()
      // resumeFromBackground() clears #autoPaused so subsequent native pause + resumeFromBackground() does NOT resume again!
      await cG1.resumeFromBackground()
      const g1ResumedAfter3c = cG1.isActive()
      bG1.emitStatus({ ...bG1.status, state: 'paused', active: false, paused: true })
      const resBeforeDoubleFg = bG1.calls.filter((c) => c.method === 'resumeCapture').length
      await cG1.resumeFromBackground()
      const g1ResumeFromBgCleared =
        bG1.calls.filter((c) => c.method === 'resumeCapture').length === resBeforeDoubleFg
      // Manual pause() while already auto-paused clears #autoPaused so fg does NOT resume!
      await cG1.resume()
      await cG1.pauseForBackground()
      await cG1.pause('manual')
      await cG1.resumeFromBackground()
      const g1ManualPauseCleared = cG1.getStatus().state === 'paused' && !cG1.isActive()
      // Manual pause() followed by pauseForBackground() followed by resumeFromBackground() keeps manual pause!
      await cG1.pauseForBackground()
      await cG1.resumeFromBackground()
      const g1ManualPausePreserved = cG1.getStatus().state === 'paused' && !cG1.isActive()
      // Explicit resume() clears #autoPaused even when resumeCapture fails!
      await cG1.resume()
      await cG1.pauseForBackground()
      failBgResume = true
      await cG1.resume()
      failBgResume = false
      const resBeforeAfterFailedManualResume = bG1.calls.filter((c) => c.method === 'resumeCapture').length
      await cG1.resumeFromBackground()
      const g1ManualResumeCleared =
        cG1.getStatus().state === 'paused' &&
        bG1.calls.filter((c) => c.method === 'resumeCapture').length === resBeforeAfterFailedManualResume
      // start() clears #autoPaused (stop() -> start() -> native status paused -> resumeFromBackground() does NOT resume)!
      await cG1.resume()
      await cG1.pauseForBackground()
      await cG1.stop()
      await cG1.start(ctx)
      bG1.emitStatus({ ...bG1.status, state: 'paused', active: false, paused: true })
      const resBeforeAfterRestart = bG1.calls.filter((c) => c.method === 'resumeCapture').length
      await cG1.resumeFromBackground()
      const g1StartCleared =
        cG1.getStatus().state === 'paused' &&
        bG1.calls.filter((c) => c.method === 'resumeCapture').length === resBeforeAfterRestart
      // pauseCapture failure does NOT set #autoPaused!
      await cG1.resume()
      failBgPause = true
      await cG1.pauseForBackground()
      failBgPause = false
      bG1.emitStatus({ ...bG1.status, state: 'paused', active: false, paused: true })
      const resBeforeAfterFailedPause = bG1.calls.filter((c) => c.method === 'resumeCapture').length
      await cG1.resumeFromBackground()
      const g1FailedPauseDidNotSetAuto =
        cG1.getStatus().state === 'paused' &&
        bG1.calls.filter((c) => c.method === 'resumeCapture').length === resBeforeAfterFailedPause
      await cG1.shutdown()
      const g1BgLifecycleOk =
        g1Probe3dPaused &&
        g1Probe3cPaused &&
        g1ResumedAfter3c &&
        g1ResumeFromBgCleared &&
        g1ManualPauseCleared &&
        g1ManualPausePreserved &&
        g1ManualResumeCleared &&
        g1StartCleared &&
        g1FailedPauseDidNotSetAuto

      // G3: Concurrent updateSessionContext(ctxB) during start(ctxA) hydration (P2.8) & during async startCapture (P2.9) + post-shutdown updateSessionContext ignored!
      let gateG3Hyd!: () => void
      const bG3a = createFakeNativeReplayBridge({ available: true })
      const cG3a = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bG3a.bridge,
        storage: {
          ready: () => new Promise<void>((res) => { gateG3Hyd = res }),
          getItem: () => JSON.stringify([['sess_A:win_A', 5], ['sess_B:win_B', 19]]),
          setItem: () => {},
          removeItem: () => {},
        },
        seqStorageKey: 'g3_hyd_seq',
      })
      const ctxG3A = { ...ctx, apiKey: 'rat_pk_A', host: 'https://a.example.com', sessionId: 'sess_A', windowId: 'win_A' }
      const ctxG3B = { ...ctx, apiKey: 'rat_pk_B', host: 'https://b.example.com', sessionId: 'sess_B', windowId: 'win_B' }
      const pG3aStart = cG3a.start(ctxG3A)
      await flushMicrotasks(2)
      cG3a.updateSessionContext(ctxG3B)
      gateG3Hyd()
      await pG3aStart
      const g3aStartArg = bG3a.calls.find((c) => c.method === 'startCapture')?.args[0] as Record<string, unknown> | undefined
      const g3HydrationRotationOk =
        g3aStartArg?.['sessionId'] === 'sess_B' &&
        g3aStartArg?.['windowId'] === 'win_B' &&
        g3aStartArg?.['apiKey'] === 'rat_pk_B' &&
        g3aStartArg?.['host'] === 'https://b.example.com' &&
        g3aStartArg?.['initialChunkSeq'] === 19 &&
        cG3a.getStatus().sessionId === 'sess_B' &&
        cG3a.getStatus().windowId === 'win_B'
      await cG3a.shutdown()
      const g3aCtxCountAfterShutdown = bG3a.calls.filter((c) => c.method === 'setSessionContext').length
      cG3a.updateSessionContext({ ...ctxG3A, sessionId: 'sess_post_shutdown' })
      await flushMicrotasks(4)
      const g3PostShutdownCtxBlocked =
        bG3a.calls.filter((c) => c.method === 'setSessionContext').length === g3aCtxCountAfterShutdown

      // P2.9: updateSessionContext(ctxB) while startCapture(ctxA) is in-flight reconciles native & status to ctxB!
      let gateG3Cap!: () => void
      const g3bSeqStore = new MemoryStorageAdapter()
      g3bSeqStore.setItem('g3b_seq', JSON.stringify([['sess_A:win_A', 3], ['sess_B:win_B', 27]]))
      const bG3b = createFakeNativeReplayBridge({ available: true })
      const g3bCallOrder: string[] = []
      const bG3bMod = {
        ...bG3b.bridge,
        startCapture: async (cfg: Parameters<typeof bG3b.bridge.startCapture>[0]) => {
          g3bCallOrder.push(`start_begin:${cfg.sessionId}:${cfg.initialChunkSeq}`)
          await new Promise<void>((res) => { gateG3Cap = res })
          const r = await bG3b.bridge.startCapture(cfg)
          g3bCallOrder.push(`start_end:${cfg.sessionId}:${cfg.initialChunkSeq}`)
          return r
        },
        setSessionContext: async (c: Parameters<typeof bG3b.bridge.setSessionContext>[0]) => {
          g3bCallOrder.push(`ctx:${c.sessionId}:${c.initialChunkSeq}`)
          return bG3b.bridge.setSessionContext(c)
        },
      }
      const cG3b = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bG3bMod,
        storage: g3bSeqStore,
        seqStorageKey: 'g3b_seq',
      })
      const pG3bStart = cG3b.start(ctxG3A)
      await flushMicrotasks(6)
      cG3b.updateSessionContext(ctxG3B)
      gateG3Cap()
      await pG3bStart
      await flushMicrotasks(4)
      const g3StartCaptureReconciledOk =
        cG3b.getStatus().sessionId === 'sess_B' &&
        cG3b.getStatus().windowId === 'win_B' &&
        g3bCallOrder[0] === 'start_begin:sess_A:3' &&
        g3bCallOrder.indexOf('start_end:sess_A:3') >= 0 &&
        g3bCallOrder.lastIndexOf('ctx:sess_B:27') > g3bCallOrder.indexOf('start_end:sess_A:3')
      await cG3b.shutdown()

      // G4 + G5: Re-entrant onError -> stop() terminates in 1 stopCapture call (Probe 1F-3), fatal error during stopCapture preserves state='error', nullish/primitive drainSpool & event payloads never throw (Probe 1E, 6B), and async-rejecting onError is handled (P3.3c)!
      let reEntrantStopCalls = 0
      const trackedCtrlErrs: Array<ReturnType<typeof makeTrackedRejectedPromise>> = []
      const bG4 = createFakeNativeReplayBridge({ available: true })
      let g4EmitFatalDuringStop = false
      let g4DrainReturnsNull = false
      let g4FailStop = true
      let cG4!: MobileReplayController
      const bG4Mod = {
        ...bG4.bridge,
        stopCapture: async (isFinal: boolean) => {
          reEntrantStopCalls += 1
          if (g4EmitFatalDuringStop) {
            bG4.emitError({ code: 'fatal_in_stop', message: 'boom', fatal: true, consecutiveErrors: 5 })
            return true
          }
          if (g4FailStop) throw new Error('stop_fail_reentrant')
          return bG4.bridge.stopCapture(isFinal)
        },
        drainSpool: async (max: number) => {
          if (g4DrainReturnsNull) return null as unknown as ReadonlyArray<NativeSpooledChunk>
          return bG4.bridge.drainSpool(max)
        },
      }
      cG4 = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bG4Mod,
        onError: (() => {
          const p = makeTrackedRejectedPromise('async_ctrl_on_error_boom')
          trackedCtrlErrs.push(p)
          if (reEntrantStopCalls < 5) {
            void cG4.stop()
          }
          return p.promise
        }) as unknown as (e: RatataSdkError) => void,
      })
      await cG4.start(ctx)
      // Probe 6B: null & primitive payloads on all 3 native event handlers must not throw or alter active state!
      bG4.emitChunk(null as unknown as NativeSpooledChunk)
      bG4.emitChunk('bad_chunk' as unknown as NativeSpooledChunk)
      bG4.emitStatus(null as unknown as typeof bG4.status)
      bG4.emitStatus('bad_status' as unknown as typeof bG4.status)
      bG4.emitError(null as unknown as { code: string; message: string; fatal: boolean; consecutiveErrors: number })
      bG4.emitError('bad_error' as unknown as { code: string; message: string; fatal: boolean; consecutiveErrors: number })
      const g4NullishEventsSafe = cG4.isActive() && trackedCtrlErrs.length === 0
      // Probe 1E: drainSpool returning null must not throw!
      g4DrainReturnsNull = true
      await cG4.flush()
      g4DrainReturnsNull = false
      // Probe 1F-3: stopCapture throws -> onError calls cG4.stop() -> must NOT loop (exact 1 stopCapture call) & async onError handled!
      await cG4.stop()
      await flushMicrotasks(8)
      const g4ReentrantStopNoLoop =
        reEntrantStopCalls === 1 &&
        cG4.getStatus().state === 'stopped' &&
        !cG4.isActive() &&
        trackedCtrlErrs.length === 1 &&
        trackedCtrlErrs.every((p) => p.isHandled())
      // Fatal native error arriving DURING stopCapture preserves state='error' in #stopInternal finally!
      g4FailStop = false
      g4EmitFatalDuringStop = true
      await cG4.start(ctx)
      await cG4.stop()
      const g4FatalInStopPreserved = cG4.getStatus().state === 'error' && !cG4.isActive()
      for (const p of trackedCtrlErrs) {
        if (!p.isHandled()) p.suppress()
      }
      await cG4.shutdown()

      // H3 (W3-2 / W3-D3): MobileReplayController.start() honors #disposed at entry (W3-NEW-2c), after #hydrateSeqStore() (W3-NEW-2a), and after startCapture() before setSessionContext/drainSpool (W3-NEW-2b)!
      // W3-NEW-2a: shutdown() while start(ctx1) awaits #hydrateSeqStore() -> 0 startCapture calls, 0 addListener calls, isActive() === false!
      let gateH3aHyd!: () => void
      const bH3a = createFakeNativeReplayBridge({ available: true })
      const cH3a = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bH3a.bridge,
        storage: {
          ready: () => new Promise<void>((res) => { gateH3aHyd = res }),
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        seqStorageKey: 'h3a_seq',
      })
      const pH3aStart = cH3a.start(ctxG3A)
      await flushMicrotasks(2)
      const pH3aShut = cH3a.shutdown()
      gateH3aHyd()
      await Promise.all([pH3aStart, pH3aShut])
      const h3ShutdownDuringHydrationOk =
        !cH3a.isActive() &&
        !bH3a.calls.some((c) => c.method === 'startCapture') &&
        !bH3a.calls.some((c) => c.method === 'addListener')

      // W3-NEW-2b: shutdown() while start(ctx1) awaits startCapture() after updateSessionContext(ctx2) -> 0 post-shutdown setSessionContext, 0 pre-stopCapture drainSpool, stopCapture(true) runs cleanly with 0 leaked listeners!
      let gateH3bStart!: () => void
      const h3bErrs: RatataSdkError[] = []
      const h3bCallLog: string[] = []
      const bH3b = createFakeNativeReplayBridge({ available: true })
      const bH3bMod = {
        ...bH3b.bridge,
        startCapture: async (cfg: Parameters<typeof bH3b.bridge.startCapture>[0]) => {
          h3bCallLog.push('startCapture:begin')
          await new Promise<void>((res) => { gateH3bStart = res })
          const r = await bH3b.bridge.startCapture(cfg)
          h3bCallLog.push('startCapture:end')
          return r
        },
        setSessionContext: async (c: Parameters<typeof bH3b.bridge.setSessionContext>[0]) => {
          h3bCallLog.push(`setSessionContext:${c.sessionId}`)
          return bH3b.bridge.setSessionContext(c)
        },
        drainSpool: async (max: number) => {
          h3bCallLog.push('drainSpool')
          return bH3b.bridge.drainSpool(max)
        },
        stopCapture: async (isFinal: boolean) => {
          h3bCallLog.push(`stopCapture:${String(isFinal)}`)
          return bH3b.bridge.stopCapture(isFinal)
        },
      }
      const cH3b = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bH3bMod,
        onError: (e) => h3bErrs.push(e),
      })
      const pH3bStart = cH3b.start(ctxG3A)
      await flushMicrotasks(6)
      cH3b.updateSessionContext(ctxG3B)
      await flushMicrotasks(2)
      const h3bSetCtxBeforeShutdown = bH3b.calls.filter((c) => c.method === 'setSessionContext').length
      const pH3bShut = cH3b.shutdown()
      gateH3bStart()
      await Promise.all([pH3bStart, pH3bShut])
      const h3bSetCtxAfterShutdown = bH3b.calls.filter((c) => c.method === 'setSessionContext').length
      const h3bStopIdx = h3bCallLog.indexOf('stopCapture:true')
      const h3bDrainIndices = h3bCallLog
        .map((entry, idx) => (entry === 'drainSpool' ? idx : -1))
        .filter((idx) => idx >= 0)
      // Verify 0 leaked listeners after shutdown!
      bH3b.emitError({ code: 'leaked_after_h3b', message: 'leaked', fatal: false, consecutiveErrors: 1 })
      const h3ShutdownDuringStartCaptureOk =
        !cH3b.isActive() &&
        cH3b.getStatus().state === 'stopped' &&
        h3bSetCtxBeforeShutdown === 1 &&
        h3bSetCtxAfterShutdown === h3bSetCtxBeforeShutdown &&
        h3bStopIdx >= 0 &&
        bH3b.calls.filter((c) => c.method === 'stopCapture' && c.args[0] === true).length === 1 &&
        h3bDrainIndices.length === 1 &&
        h3bDrainIndices[0]! > h3bStopIdx &&
        h3bErrs.length === 0

      // W3-NEW-2c: start(ctx1) called AFTER await shutdown() -> 0 storage hydration reads, 0 startCapture calls, isActive() === false!
      let h3cStorageReads = 0
      const bH3c = createFakeNativeReplayBridge({ available: true })
      const cH3c = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: bH3c.bridge,
        storage: {
          getItem: () => {
            h3cStorageReads += 1
            return null
          },
          setItem: () => {},
          removeItem: () => {},
        },
        seqStorageKey: 'h3c_seq',
      })
      await cH3c.shutdown()
      await cH3c.start(ctxG3A)
      const h3StartAfterShutdownBlockedOk =
        !cH3c.isActive() &&
        h3cStorageReads === 0 &&
        !bH3c.calls.some((c) => c.method === 'startCapture')

      // I4 (W4-2a/b/c): Complete #disposed enforcement across flush, flushBeforeIdentityReset, #pauseInternal, #resumeInternal, start(!started), setMaskRules, updateSessionContext, recordNavigation, and recordCustomMarker!
      // W4-2a-direct: post-shutdown flush() and flushBeforeIdentityReset() -> 0 flushChunks, 0 drainSpool, 0 seqStorageKey mutations!
      const i4aDirectStore = new MemoryStorageAdapter()
      const i4aDirectBridge = createFakeNativeReplayBridge({ available: true })
      const i4aDirectCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: i4aDirectBridge.bridge,
        storage: i4aDirectStore,
        seqStorageKey: 'i4a_direct_seq',
      })
      await i4aDirectCtrl.start(ctxG3A)
      await i4aDirectCtrl.shutdown()
      const i4aDirectBytes = makeValidRtrpBytes({ chunkSeq: 5 })
      i4aDirectBridge.spool.push({
        chunkId: 'i4a_post_shut_c',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 5,
        byteLength: i4aDirectBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: i4aDirectBytes,
      })
      const i4aCallsBefore = i4aDirectBridge.calls.length
      await i4aDirectCtrl.flush()
      await i4aDirectCtrl.flushBeforeIdentityReset(ctxG3A)
      const i4aDirectPostCalls = i4aDirectBridge.calls.slice(i4aCallsBefore)
      const i4aDirectOk =
        i4aDirectPostCalls.length === 0 && i4aDirectStore.getItem('i4a_direct_seq') === null

      // W4-2a-mid-flush: flush() and flushBeforeIdentityReset() awaiting flushChunks when shutdown() runs -> 0 post-shutdown storage hydration reads / drainSpool / transport.flush / seq mutations!
      const runI4MidFlush = async (useIdentityReset: boolean, unhydrated = false): Promise<boolean> => {
        let gateFlush!: () => void
        let getReads = 0
        const mfStore = new MemoryStorageAdapter()
        const mfBridge = createFakeNativeReplayBridge({ available: true })
        const mfCtrl = new MobileReplayController({
          transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
          env: {},
          explicitBridge: {
            ...mfBridge.bridge,
            flushChunks: async (isFinal) => {
              await new Promise<void>((res) => { gateFlush = res })
              return mfBridge.bridge.flushChunks(isFinal)
            },
          },
          storage: {
            getItem: (k) => {
              getReads += 1
              return mfStore.getItem(k)
            },
            setItem: (k, v) => mfStore.setItem(k, v),
            removeItem: (k) => mfStore.removeItem(k),
          },
          seqStorageKey: 'i4a_mid_seq',
        })
        if (!unhydrated) {
          await mfCtrl.start(ctxG3A)
        }
        const readsBeforeShut = getReads
        const pFl = useIdentityReset ? mfCtrl.flushBeforeIdentityReset(ctxG3A) : mfCtrl.flush()
        await flushMicrotasks(6)
        await mfCtrl.shutdown()
        const drainsAfterShut = mfBridge.calls.filter((c) => c.method === 'drainSpool').length
        mfBridge.spool.push({
          chunkId: 'i4a_mid_c',
          sessionId: ctxG3A.sessionId,
          windowId: ctxG3A.windowId,
          chunkSeq: 9,
          byteLength: i4aDirectBytes.byteLength,
          hasFullSnapshot: true,
          isFinal: false,
          payloadBytes: i4aDirectBytes,
        })
        gateFlush()
        await pFl
        return (
          getReads === readsBeforeShut &&
          mfBridge.calls.filter((c) => c.method === 'drainSpool').length === drainsAfterShut &&
          mfStore.getItem('i4a_mid_seq') === null
        )
      }
      const i4aMidFlushOk =
        (await runI4MidFlush(false, false)) &&
        (await runI4MidFlush(true, false)) &&
        (await runI4MidFlush(false, true))

      // W4-2b-queued-pause: queued pauseForBackground() / pause() while start() awaits startCapture(), then shutdown() runs -> 0 pauseCapture, 0 pre-stop drainSpool!
      let gateI4bStart!: () => void
      const i4bLog: string[] = []
      const i4bBridge = createFakeNativeReplayBridge({ available: true })
      const i4bCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...i4bBridge.bridge,
          startCapture: async (cfg) => {
            i4bLog.push('startCapture')
            await new Promise<void>((res) => { gateI4bStart = res })
            return i4bBridge.bridge.startCapture(cfg)
          },
          pauseCapture: async (r) => {
            i4bLog.push(`pauseCapture:${r}`)
            return i4bBridge.bridge.pauseCapture(r)
          },
          drainSpool: async (max) => {
            i4bLog.push('drainSpool')
            return i4bBridge.bridge.drainSpool(max)
          },
          stopCapture: async (isFinal) => {
            i4bLog.push(`stopCapture:${String(isFinal)}`)
            return i4bBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      const pI4bStart = i4bCtrl.start(ctxG3A)
      await flushMicrotasks(6)
      const pI4bBg = i4bCtrl.pauseForBackground()
      const pI4bMan = i4bCtrl.pause('manual')
      const pI4bShut = i4bCtrl.shutdown()
      gateI4bStart()
      await Promise.all([pI4bStart, pI4bBg, pI4bMan, pI4bShut])
      const i4bQueuedPauseOk =
        !i4bBridge.calls.some((c) => c.method === 'pauseCapture') &&
        i4bLog.indexOf('stopCapture:true') >= 0 &&
        i4bLog.filter((x) => x === 'drainSpool').length === 1 &&
        i4bLog.indexOf('drainSpool') > i4bLog.indexOf('stopCapture:true')

      // W4-2b-mid-pause: shutdown() while pauseCapture() is in flight -> 0 post-pauseCapture drainSpool before stopCapture(true)!
      let gateI4bMidPause!: () => void
      const i4bMidLog: string[] = []
      const i4bMidBridge = createFakeNativeReplayBridge({ available: true })
      const i4bMidCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...i4bMidBridge.bridge,
          pauseCapture: async (r) => {
            i4bMidLog.push('pauseCapture:begin')
            await new Promise<void>((res) => { gateI4bMidPause = res })
            await i4bMidBridge.bridge.pauseCapture(r)
            i4bMidLog.push('pauseCapture:end')
          },
          drainSpool: async (max) => {
            i4bMidLog.push('drainSpool')
            return i4bMidBridge.bridge.drainSpool(max)
          },
          stopCapture: async (isFinal) => {
            i4bMidLog.push(`stopCapture:${String(isFinal)}`)
            return i4bMidBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await i4bMidCtrl.start(ctxG3A)
      const i4bDrainsBeforeMidPause = i4bMidLog.filter((x) => x === 'drainSpool').length
      const pI4bMidPause = i4bMidCtrl.pause('manual')
      await flushMicrotasks(6)
      const pI4bMidShut = i4bMidCtrl.shutdown()
      gateI4bMidPause()
      await Promise.all([pI4bMidPause, pI4bMidShut])
      const i4bMidStopIdx = i4bMidLog.indexOf('stopCapture:true')
      const i4bMidDrainsAfter = i4bMidLog
        .map((x, idx) => (x === 'drainSpool' ? idx : -1))
        .filter((idx) => idx >= 0)
        .slice(i4bDrainsBeforeMidPause)
      const i4bMidPauseOk =
        !i4bMidCtrl.isActive() &&
        i4bMidCtrl.getStatus().state === 'stopped' &&
        i4bMidStopIdx >= 0 &&
        i4bMidDrainsAfter.length === 1 &&
        i4bMidDrainsAfter[0]! > i4bMidStopIdx

      // W4-2b-queued-resume: paused controller with in-flight failing resume #1 + queued resume #2 + shutdown() -> resumeCapture called ONLY once!
      let gateI4bRes1!: () => void
      let i4bResCalls = 0
      const i4bResBridge = createFakeNativeReplayBridge({ available: true })
      const i4bResCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...i4bResBridge.bridge,
          resumeCapture: async () => {
            i4bResCalls += 1
            if (i4bResCalls === 1) {
              await new Promise<void>((res) => { gateI4bRes1 = res })
              throw new Error('i4b_resume1_fail')
            }
            return i4bResBridge.bridge.resumeCapture()
          },
        },
      })
      await i4bResCtrl.start(ctxG3A)
      await i4bResCtrl.pause('manual')
      const pI4bRes1 = i4bResCtrl.resume()
      await flushMicrotasks(6)
      const pI4bRes2 = i4bResCtrl.resume()
      const pI4bResShut = i4bResCtrl.shutdown()
      gateI4bRes1()
      await Promise.all([pI4bRes1, pI4bRes2, pI4bResShut])
      const i4bQueuedResumeOk =
        i4bResCalls === 1 && !i4bResCtrl.isActive() && i4bResCtrl.getStatus().state === 'stopped'

      // W4-2c: startCapture resolving false after shutdown -> 0 getStatus(); post-shutdown setMaskRules -> 0 setMaskRules; post-shutdown unhydrated updateSessionContext -> 0 storage reads & 0 setSessionContext; mid-hydration updateSessionContext + shutdown -> 0 setSessionContext; mid-shutdown recordNavigation/recordCustomMarker -> 0 native calls!
      let gateI4cStartFalse!: () => void
      const i4cStartFalseBridge = createFakeNativeReplayBridge({ available: true, startResult: false })
      const i4cStartFalseCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...i4cStartFalseBridge.bridge,
          startCapture: async (cfg) => {
            await new Promise<void>((res) => { gateI4cStartFalse = res })
            return i4cStartFalseBridge.bridge.startCapture(cfg)
          },
        },
      })
      const pI4cStartFalse = i4cStartFalseCtrl.start(ctxG3A)
      await flushMicrotasks(6)
      const pI4cShutFalse = i4cStartFalseCtrl.shutdown()
      gateI4cStartFalse()
      await Promise.all([pI4cStartFalse, pI4cShutFalse])
      const i4cStartFalseNoGetStatusOk = !i4cStartFalseBridge.calls.some((c) => c.method === 'getStatus')

      let i4cUnhydReads = 0
      const i4cUnhydBridge = createFakeNativeReplayBridge({ available: true })
      const i4cUnhydCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: i4cUnhydBridge.bridge,
        storage: {
          getItem: () => {
            i4cUnhydReads += 1
            return null
          },
          setItem: () => {},
          removeItem: () => {},
        },
        seqStorageKey: 'i4c_unhyd_seq',
      })
      await i4cUnhydCtrl.shutdown()
      await i4cUnhydCtrl.setMaskRules({ maskAllText: true })
      i4cUnhydCtrl.updateSessionContext(ctxG3B)
      await flushMicrotasks(6)
      const i4cPostShutdownMaskAndUnhydCtxOk =
        i4cUnhydReads === 0 &&
        !i4cUnhydBridge.calls.some((c) => c.method === 'setMaskRules') &&
        !i4cUnhydBridge.calls.some((c) => c.method === 'setSessionContext')

      // Mid-hydration updateSessionContext() followed by shutdown() before hydration resolves (kills sendContext this.#disposed)!
      let gateI4cMidHyd!: () => void
      const i4cMidHydBridge = createFakeNativeReplayBridge({ available: true })
      const i4cMidHydCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: i4cMidHydBridge.bridge,
        storage: {
          ready: () => new Promise<void>((res) => { gateI4cMidHyd = res }),
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        seqStorageKey: 'i4c_midhyd_seq',
      })
      i4cMidHydCtrl.updateSessionContext(ctxG3A)
      await flushMicrotasks(4)
      const pI4cMidHydShut = i4cMidHydCtrl.shutdown()
      gateI4cMidHyd()
      await pI4cMidHydShut
      await flushMicrotasks(6)
      const i4cMidHydCtxBlockedOk = !i4cMidHydBridge.calls.some((c) => c.method === 'setSessionContext')

      // Mid-shutdown recordNavigation / recordCustomMarker while active=true & #disposed=true -> 0 native calls!
      let gateI4cStop!: () => void
      const i4cNavBridge = createFakeNativeReplayBridge({ available: true })
      const i4cNavCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...i4cNavBridge.bridge,
          stopCapture: async (isFinal) => {
            await new Promise<void>((res) => { gateI4cStop = res })
            return i4cNavBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await i4cNavCtrl.start(ctxG3A)
      const pI4cNavShut = i4cNavCtrl.shutdown()
      await flushMicrotasks(4)
      i4cNavCtrl.recordNavigation('/post_shut', '/cur', 'push')
      i4cNavCtrl.recordCustomMarker('u_post_shut', 'post_shut_ev')
      gateI4cStop()
      await pI4cNavShut
      const i4cMidShutdownNavMarkerBlockedOk =
        !i4cNavBridge.calls.some((c) => c.method === 'recordNavigation') &&
        !i4cNavBridge.calls.some((c) => c.method === 'recordCustomMarker')

      // J1 (W5-1a/b/c/d): Complete #drainNativeSpool / #ingestNativeChunk / start() / #flushInternal() post-shutdown hardening while preserving #stopInternal() final drain/upload/ack!
      // J1-final: shutdown() MUST still drain, upload, advance seq, and ack a final spooled chunk during #stopInternal()!
      const j1FinalStore = new MemoryStorageAdapter()
      const j1FinalUploaded: string[] = []
      const j1FinalBridge = createFakeNativeReplayBridge({ available: true })
      let j1FinalCtrl!: MobileReplayController
      j1FinalCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({
          apiKey: 'k',
          host: 'http://localhost:8080',
          clock,
          rng,
          onAckChunk: (id) => j1FinalCtrl.ackNativeSpoolChunk(id),
          fetchFn: async (_u, init) => {
            j1FinalUploaded.push(init.headers['Idempotency-Key'] ?? '')
            return { ok: true, status: 202, async json() { return {} } }
          },
        }),
        env: {},
        explicitBridge: j1FinalBridge.bridge,
        storage: j1FinalStore,
        seqStorageKey: 'j1_final_seq',
      })
      await j1FinalCtrl.start(ctxG3A)
      const j1FinalBytes = makeValidRtrpBytes({ chunkSeq: 4 })
      j1FinalBridge.spool.push({
        chunkId: 'j1_final_c',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 4,
        byteLength: j1FinalBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: true,
        payloadBytes: j1FinalBytes,
      })
      await j1FinalCtrl.shutdown()
      const j1FinalStored = JSON.parse(j1FinalStore.getItem('j1_final_seq') ?? '[]') as Array<[string, number]>
      const j1ShutdownFinalDrainUploadAckOk =
        j1FinalUploaded.includes(`${ctxG3A.sessionId}:${ctxG3A.windowId}:4`) &&
        j1FinalBridge.ackedChunkIds.includes('j1_final_c') &&
        j1FinalStored.some(([k, v]) => k === `${ctxG3A.sessionId}:${ctxG3A.windowId}` && v === 5)

      // W5-1a: flush() and flushBeforeIdentityReset() mid-#hydrateSeqStore() racing with shutdown() -> 0 post-shutdown drainSpool calls & 0 seqStorageKey writes!
      const runJ1aMidHydFlush = async (useIdentityReset: boolean): Promise<boolean> => {
        let gateHyd!: () => void
        const hydWrites: string[] = []
        const j1aBridge = createFakeNativeReplayBridge({ available: true })
        const j1aCtrl = new MobileReplayController({
          transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
          env: {},
          explicitBridge: j1aBridge.bridge,
          storage: {
            ready: () => new Promise<void>((res) => { gateHyd = res }),
            getItem: () => null,
            setItem: (k) => { hydWrites.push(k) },
            removeItem: () => {},
          },
          seqStorageKey: 'j1a_seq',
        })
        const pOp = useIdentityReset ? j1aCtrl.flushBeforeIdentityReset(ctxG3A) : j1aCtrl.flush()
        await flushMicrotasks(6)
        await j1aCtrl.shutdown()
        const chunkBytes = makeValidRtrpBytes({ chunkSeq: 7 })
        j1aBridge.spool.push({
          chunkId: 'j1a_c',
          sessionId: ctxG3A.sessionId,
          windowId: ctxG3A.windowId,
          chunkSeq: 7,
          byteLength: chunkBytes.byteLength,
          hasFullSnapshot: true,
          isFinal: false,
          payloadBytes: chunkBytes,
        })
        gateHyd()
        await pOp
        return (
          !j1aBridge.calls.some((c) => c.method === 'drainSpool') &&
          hydWrites.length === 0
        )
      }
      const j1aFlushMidHydrationOk = (await runJ1aMidHydFlush(false)) && (await runJ1aMidHydFlush(true))

      // W5-1b-stopping: flush() awaiting drainSpool(16) resolves WHILE shutdown() is still in stopCapture(true) (#disposed=true, #transportDisposed=false) -> 0 ingestion/ack/error/seq mutation from flush()!
      let gateJ1bDrain!: () => void
      let gateJ1bStop!: () => void
      let j1bDrainNum = 0
      const j1bStopErrs: RatataSdkError[] = []
      const j1bStopStore = new MemoryStorageAdapter()
      const j1bStopBridge = createFakeNativeReplayBridge({ available: true })
      const j1bStopBytes = makeValidRtrpBytes({ chunkSeq: 8 })
      const j1bStopCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...j1bStopBridge.bridge,
          drainSpool: async (max) => {
            j1bDrainNum += 1
            if (j1bDrainNum === 2) {
              await new Promise<void>((res) => { gateJ1bDrain = res })
              return [
                {
                  chunkId: 'j1b_valid_while_stopping',
                  sessionId: ctxG3A.sessionId,
                  windowId: ctxG3A.windowId,
                  chunkSeq: 8,
                  byteLength: j1bStopBytes.byteLength,
                  hasFullSnapshot: true,
                  isFinal: false,
                  payloadBytes: j1bStopBytes,
                },
                {
                  chunkId: 'j1b_invalid_while_stopping',
                  sessionId: ctxG3A.sessionId,
                  windowId: ctxG3A.windowId,
                  chunkSeq: 9,
                  byteLength: 2,
                  hasFullSnapshot: false,
                  isFinal: false,
                  payloadBytes: new Uint8Array([1, 2]),
                },
              ]
            }
            return j1bStopBridge.bridge.drainSpool(max)
          },
          stopCapture: async (isFinal) => {
            await new Promise<void>((res) => { gateJ1bStop = res })
            return j1bStopBridge.bridge.stopCapture(isFinal)
          },
        },
        storage: j1bStopStore,
        seqStorageKey: 'j1b_stop_seq',
        onError: (e) => j1bStopErrs.push(e),
      })
      await j1bStopCtrl.start(ctxG3A)
      const pJ1bStopFlush = j1bStopCtrl.flush()
      await flushMicrotasks(6)
      const pJ1bStopShut = j1bStopCtrl.shutdown()
      await flushMicrotasks(6)
      gateJ1bDrain()
      await pJ1bStopFlush
      const j1bIgnoredWhileStopping =
        j1bStopStore.getItem('j1b_stop_seq') === null &&
        j1bStopErrs.length === 0 &&
        j1bStopBridge.ackedChunkIds.length === 0
      gateJ1bStop()
      await pJ1bStopShut

      // W5-1b-post-shutdown: flush() & flushBeforeIdentityReset() awaiting drainSpool(16) resolves AFTER shutdown() completes (with retryPaused transport) -> 0 ingestion/ack/error/seq mutation AND transport.isRetryPaused NOT reset!
      const runJ1bPostShutdown = async (useIdentityReset: boolean): Promise<boolean> => {
        let gateDrain!: () => void
        let drainNum = 0
        const postErrs: RatataSdkError[] = []
        const postStore = new MemoryStorageAdapter()
        const postBridge = createFakeNativeReplayBridge({ available: true })
        const postTransport = new MobileReplayTransport({
          apiKey: 'k',
          host: 'http://localhost:8080',
          clock,
          rng,
          retryMaxAttempts: 1,
          requestTimeoutMs: 0,
          fetchFn: async () => ({ ok: false, status: 500, async json() { return {} } }),
        })
        const cBytes9 = makeValidRtrpBytes({ chunkSeq: 9 })
        const cBytes3 = makeValidRtrpBytes({ chunkSeq: 3 })
        const postCtrl = new MobileReplayController({
          transport: postTransport,
          env: {},
          explicitBridge: {
            ...postBridge.bridge,
            drainSpool: async (max) => {
              drainNum += 1
              if (drainNum === 2) {
                await new Promise<void>((res) => { gateDrain = res })
                return [
                  {
                    chunkId: 'j1b_post_valid',
                    sessionId: ctxG3A.sessionId,
                    windowId: ctxG3A.windowId,
                    chunkSeq: 9,
                    byteLength: cBytes9.byteLength,
                    hasFullSnapshot: true,
                    isFinal: false,
                    payloadBytes: cBytes9,
                  },
                  {
                    chunkId: 'j1b_post_invalid',
                    sessionId: ctxG3A.sessionId,
                    windowId: ctxG3A.windowId,
                    chunkSeq: 10,
                    byteLength: 2,
                    hasFullSnapshot: false,
                    isFinal: false,
                    payloadBytes: new Uint8Array([1, 2]),
                  },
                ]
              }
              return postBridge.bridge.drainSpool(max)
            },
          },
          storage: postStore,
          seqStorageKey: 'j1b_post_seq',
          onError: (e) => postErrs.push(e),
        })
        await postCtrl.start(ctxG3A)
        const pOp = useIdentityReset ? postCtrl.flushBeforeIdentityReset(ctxG3A) : postCtrl.flush()
        await flushMicrotasks(6)
        postBridge.spool.push({
          chunkId: 'j1b_shut_500',
          sessionId: ctxG3A.sessionId,
          windowId: ctxG3A.windowId,
          chunkSeq: 3,
          byteLength: cBytes3.byteLength,
          hasFullSnapshot: true,
          isFinal: true,
          payloadBytes: cBytes3,
        })
        await postCtrl.shutdown()
        const seqAfterShut = postStore.getItem('j1b_post_seq')
        const pausedAfterShut = postTransport.isRetryPaused
        const acksAfterShut = postBridge.ackedChunkIds.length
        const errsAfterShut = postErrs.length
        gateDrain()
        await pOp
        return (
          pausedAfterShut === true &&
          postTransport.isRetryPaused === true &&
          postStore.getItem('j1b_post_seq') === seqAfterShut &&
          postBridge.ackedChunkIds.length === acksAfterShut &&
          postErrs.length === errsAfterShut
        )
      }
      const j1bPostShutdownDrainAndRetryPausedOk =
        (await runJ1bPostShutdown(false)) && (await runJ1bPostShutdown(true))

      // W5-1c: start() awaiting setSessionContext(liveCtx) when shutdown() sets #disposed = true -> 0 pre-stopCapture drainSpool calls!
      let gateJ1cStart!: () => void
      let gateJ1cSetCtx!: () => void
      let j1cSetCtxCount = 0
      const j1cLog: string[] = []
      const j1cBridge = createFakeNativeReplayBridge({ available: true })
      const j1cCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...j1cBridge.bridge,
          startCapture: async (cfg) => {
            j1cLog.push('startCapture')
            await new Promise<void>((res) => { gateJ1cStart = res })
            return j1cBridge.bridge.startCapture(cfg)
          },
          setSessionContext: async (c) => {
            j1cSetCtxCount += 1
            j1cLog.push(`setSessionContext:${j1cSetCtxCount}`)
            if (j1cSetCtxCount === 2) {
              await new Promise<void>((res) => { gateJ1cSetCtx = res })
            }
            return j1cBridge.bridge.setSessionContext(c)
          },
          drainSpool: async (max) => {
            j1cLog.push('drainSpool')
            return j1cBridge.bridge.drainSpool(max)
          },
          stopCapture: async (isFinal) => {
            j1cLog.push(`stopCapture:${String(isFinal)}`)
            return j1cBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      const pJ1cStart = j1cCtrl.start(ctxG3A)
      await flushMicrotasks(6)
      j1cCtrl.updateSessionContext(ctxG3B)
      await flushMicrotasks(4)
      gateJ1cStart()
      await flushMicrotasks(6)
      const pJ1cShut = j1cCtrl.shutdown()
      gateJ1cSetCtx()
      await Promise.all([pJ1cStart, pJ1cShut])
      const j1cStopIdx = j1cLog.indexOf('stopCapture:true')
      const j1cDrainIndices = j1cLog
        .map((x, idx) => (x === 'drainSpool' ? idx : -1))
        .filter((idx) => idx >= 0)
      const j1cStartMidSetSessionContextOk =
        j1cStopIdx >= 0 &&
        j1cDrainIndices.length === 1 &&
        j1cDrainIndices[0]! > j1cStopIdx

      // W5-1d: late native onReplayChunk delivered AFTER shutdown() disposes #transport -> 0 seqStorageKey writes, 0 ackSpoolChunk, 0 onError!
      let capturedChunkCb: ((payload: unknown) => void) | undefined
      const j1dErrs: RatataSdkError[] = []
      const j1dStore = new MemoryStorageAdapter()
      const j1dBridge = createFakeNativeReplayBridge({ available: true })
      const j1dCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...j1dBridge.bridge,
          addListener: (eventName: string, listener?: (payload: unknown) => void) => {
            if (eventName === 'onReplayChunk' && listener) {
              capturedChunkCb = listener
            }
            return j1dBridge.bridge.addListener?.(eventName, listener)
          },
        },
        storage: j1dStore,
        seqStorageKey: 'j1d_seq',
        onError: (e) => j1dErrs.push(e),
      })
      await j1dCtrl.start(ctxG3A)
      await j1dCtrl.shutdown()
      const j1dBytes = makeValidRtrpBytes({ chunkSeq: 12 })
      capturedChunkCb?.({
        chunkId: 'j1d_late_valid',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 12,
        byteLength: j1dBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: j1dBytes,
      })
      capturedChunkCb?.({
        chunkId: 'j1d_late_invalid',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 13,
        byteLength: 2,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: new Uint8Array([1, 2]),
      })
      const j1dLateOnReplayChunkOk =
        capturedChunkCb !== undefined &&
        j1dStore.getItem('j1d_seq') === null &&
        j1dBridge.ackedChunkIds.length === 0 &&
        j1dErrs.length === 0

      // K3 (W6-3a/b/c & X7): Late onReplayStatusChange, onReplayError, and onReplayChunk delivered AFTER stop() OR shutdown() (across BOTH module.addListener and NativeEventEmitter with throwing remove()) MUST NOT mutate #status, fire onError, persist seq, or upload!
      const runK3LateEvents = async (
        mode: 'stop' | 'shutdown',
        useEmitter: boolean,
      ): Promise<boolean> => {
        const captured = new Map<string, (payload: unknown) => void>()
        const errs: RatataSdkError[] = []
        let uploads = 0
        const store = new MemoryStorageAdapter()
        const b = createFakeNativeReplayBridge({ available: true })
        class ThrowingRemoveEmitter {
          constructor(_m: unknown) {}
          addListener(eventName: string, cb: (payload: unknown) => void) {
            captured.set(eventName, cb)
            return {
              remove() {
                throw new Error('k3_x7_remove_boom')
              },
            }
          }
        }
        const ctrl = new MobileReplayController({
          transport: new MobileReplayTransport({
            apiKey: 'k',
            host: 'http://localhost:8080',
            clock,
            rng,
            fetchFn: async () => {
              uploads += 1
              return { ok: true, status: 202, async json() { return {} } }
            },
          }),
          env: useEmitter ? { NativeEventEmitter: ThrowingRemoveEmitter } : {},
          explicitBridge: useEmitter
            ? b.bridge
            : {
                ...b.bridge,
                addListener: (eventName: string, listener?: (payload: unknown) => void) => {
                  if (listener) captured.set(eventName, listener)
                  return undefined
                },
                removeListeners: () => {},
              },
          storage: store,
          seqStorageKey: `k3_${mode}_${useEmitter ? 'em' : 'dir'}_seq`,
          onError: (e) => errs.push(e),
        })
        await ctrl.start(ctxG3A)
        if (mode === 'stop') {
          await ctrl.stop()
        } else {
          await ctrl.shutdown()
        }
        const lateBytes = makeValidRtrpBytes({ chunkSeq: 15 })
        captured.get('onReplayStatusChange')?.({
          ...b.status,
          state: 'active',
          active: true,
          paused: false,
        })
        captured.get('onReplayError')?.({
          code: 'late_oom',
          message: 'late_oom',
          fatal: true,
          consecutiveErrors: 5,
        })
        captured.get('onReplayChunk')?.({
          chunkId: 'k3_late_c',
          sessionId: ctxG3A.sessionId,
          windowId: ctxG3A.windowId,
          chunkSeq: 15,
          byteLength: lateBytes.byteLength,
          hasFullSnapshot: true,
          isFinal: false,
          payloadBytes: lateBytes,
        })
        await flushMicrotasks(6)
        const st = ctrl.getStatus()
        const ok =
          captured.size === 3 &&
          !ctrl.isActive() &&
          st.state === 'stopped' &&
          !st.circuitBreakerTripped &&
          errs.length === 0 &&
          uploads === 0 &&
          store.getItem(`k3_${mode}_${useEmitter ? 'em' : 'dir'}_seq`) === null
        if (mode === 'stop') await ctrl.shutdown()
        return ok
      }
      const k3LateEventsBlockedOk =
        (await runK3LateEvents('stop', false)) &&
        (await runK3LateEvents('stop', true)) &&
        (await runK3LateEvents('shutdown', false)) &&
        (await runK3LateEvents('shutdown', true))

      // K3 (W6-D3): Late rejection of pre-shutdown drainSpool()/flushChunks() AFTER shutdown() completes MUST NOT fire post-shutdown onError, while legitimate error DURING shutdown() IS still reported!
      const runK3LateRejectPostShutdown = async (failMethod: 'drainSpool' | 'flushChunks'): Promise<boolean> => {
        let rejectPending!: (err: Error) => void
        let pendingEntered = false
        let drainCount = 0
        const errs: RatataSdkError[] = []
        const b = createFakeNativeReplayBridge({ available: true })
        const ctrl = new MobileReplayController({
          transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
          env: {},
          explicitBridge: {
            ...b.bridge,
            flushChunks: async (isFinal) => {
              if (failMethod === 'flushChunks') {
                pendingEntered = true
                return new Promise<number>((_res, rej) => { rejectPending = rej })
              }
              return b.bridge.flushChunks(isFinal)
            },
            drainSpool: async (max) => {
              drainCount += 1
              if (failMethod === 'drainSpool' && drainCount === 2) {
                pendingEntered = true
                return new Promise<ReadonlyArray<NativeSpooledChunk>>((_res, rej) => { rejectPending = rej })
              }
              return b.bridge.drainSpool(max)
            },
          },
          onError: (e) => errs.push(e),
        })
        await ctrl.start(ctxG3A)
        const pFlush = ctrl.flush()
        for (let i = 0; i < 60 && !pendingEntered; i++) await Promise.resolve()
        await ctrl.shutdown()
        const errsAfterShut = errs.length
        rejectPending(new Error(`k3_late_${failMethod}_reject`))
        await pFlush
        return pendingEntered && errs.length === errsAfterShut
      }
      const k3MidShutErrs: RatataSdkError[] = []
      const k3MidShutBridge = createFakeNativeReplayBridge({ available: true })
      const k3MidShutCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...k3MidShutBridge.bridge,
          stopCapture: () => Promise.reject(new Error('k3_mid_shut_stop_err')),
        },
        onError: (e) => k3MidShutErrs.push(e),
      })
      await k3MidShutCtrl.start(ctxG3A)
      await k3MidShutCtrl.shutdown()
      const k3PostShutdownRejectSuppressedOk =
        (await runK3LateRejectPostShutdown('drainSpool')) &&
        (await runK3LateRejectPostShutdown('flushChunks')) &&
        k3MidShutErrs.some((e) => e.message === 'stop_capture_failed')

      // L3a (W7-2 D2A): Fatal native onReplayError delivered during resumeCapture() MUST NOT be overwritten with active=true!
      let gateL3aResume!: () => void
      let l3aResumeEntered = false
      const l3aBridge = createFakeNativeReplayBridge({ available: true })
      const l3aCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...l3aBridge.bridge,
          resumeCapture: async () => {
            l3aResumeEntered = true
            await new Promise<void>((res) => { gateL3aResume = res })
            return l3aBridge.bridge.resumeCapture()
          },
        },
      })
      await l3aCtrl.start(ctxG3A)
      await l3aCtrl.pause('background')
      const pL3aResume = l3aCtrl.resume()
      for (let i = 0; i < 60 && !l3aResumeEntered; i++) await Promise.resolve()
      l3aBridge.emitError({ code: 'circuit_breaker_tripped', message: 'native tripped', fatal: true, consecutiveErrors: 5 })
      gateL3aResume()
      await pL3aResume
      const l3aSt = l3aCtrl.getStatus()
      const l3aFatalInResumePreservedOk =
        l3aResumeEntered &&
        l3aSt.state === 'error' &&
        l3aSt.active === false &&
        l3aSt.paused === false &&
        l3aSt.circuitBreakerTripped === true &&
        l3aSt.consecutiveErrors === 5
      await l3aCtrl.shutdown()

      // L3b (W7-2 D2B): Fatal native onReplayError delivered during pauseCapture() OR #drainNativeSpool() MUST NOT overwrite state='error' -> 'paused' or set #autoPaused=true!
      let gateL3bPause!: () => void
      let l3bPauseEntered = false
      const l3bBridge = createFakeNativeReplayBridge({ available: true })
      const l3bCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...l3bBridge.bridge,
          pauseCapture: async (reason) => {
            l3bPauseEntered = true
            await new Promise<void>((res) => { gateL3bPause = res })
            return l3bBridge.bridge.pauseCapture(reason)
          },
        },
      })
      await l3bCtrl.start(ctxG3A)
      const pL3bPause = l3bCtrl.pauseForBackground()
      for (let i = 0; i < 60 && !l3bPauseEntered; i++) await Promise.resolve()
      l3bBridge.emitError({ code: 'cb_during_pause', message: 'tripped', fatal: true, consecutiveErrors: 5 })
      gateL3bPause()
      await pL3bPause
      const l3bSt1 = l3bCtrl.getStatus()
      const l3bResumesBefore = l3bBridge.calls.filter((c) => c.method === 'resumeCapture').length
      await l3bCtrl.resumeFromBackground()
      const l3bNoAutoResume = l3bBridge.calls.filter((c) => c.method === 'resumeCapture').length === l3bResumesBefore
      await l3bCtrl.shutdown()

      let gateL3bDrain!: () => void
      let l3bDrainCount = 0
      let l3bDrainEntered = false
      const l3bDrainBridge = createFakeNativeReplayBridge({ available: true })
      const l3bDrainCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...l3bDrainBridge.bridge,
          drainSpool: async (max) => {
            l3bDrainCount += 1
            if (l3bDrainCount === 2) {
              l3bDrainEntered = true
              await new Promise<void>((res) => { gateL3bDrain = res })
            }
            return l3bDrainBridge.bridge.drainSpool(max)
          },
        },
      })
      await l3bDrainCtrl.start(ctxG3A)
      const pL3bDrainPause = l3bDrainCtrl.pause('manual')
      for (let i = 0; i < 60 && !l3bDrainEntered; i++) await Promise.resolve()
      l3bDrainBridge.emitError({ code: 'cb_during_drain', message: 'tripped', fatal: true, consecutiveErrors: 5 })
      gateL3bDrain()
      await pL3bDrainPause
      const l3bSt2 = l3bDrainCtrl.getStatus()
      await l3bDrainCtrl.shutdown()
      const l3bFatalInPausePreservedOk =
        l3bPauseEntered &&
        l3bSt1.state === 'error' &&
        l3bSt1.active === false &&
        l3bSt1.paused === false &&
        l3bSt1.circuitBreakerTripped === true &&
        l3bNoAutoResume &&
        l3bDrainEntered &&
        l3bSt2.state === 'error' &&
        l3bSt2.active === false &&
        l3bSt2.paused === false &&
        l3bSt2.circuitBreakerTripped === true

      // L3c: Fatal native onReplayError delivered during startCapture() before resolving true MUST NOT resurrect active=true; subsequent retry start() still succeeds!
      let gateL3cStart!: () => void
      let l3cStartCalls = 0
      let l3cStartEntered = false
      const l3cBridge = createFakeNativeReplayBridge({ available: true })
      const l3cCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...l3cBridge.bridge,
          startCapture: async (cfg) => {
            l3cStartCalls += 1
            if (l3cStartCalls === 1) {
              l3cStartEntered = true
              await new Promise<void>((res) => { gateL3cStart = res })
            }
            return l3cBridge.bridge.startCapture(cfg)
          },
        },
      })
      const pL3cStart = l3cCtrl.start(ctxG3A)
      for (let i = 0; i < 60 && !l3cStartEntered; i++) await Promise.resolve()
      l3cBridge.emitError({ code: 'fatal_in_start', message: 'oom', fatal: true, consecutiveErrors: 5 })
      gateL3cStart()
      await pL3cStart
      const l3cStAfterFatal = l3cCtrl.getStatus()
      const l3cNoDrainOnFatal = l3cBridge.calls.filter((c) => c.method === 'drainSpool').length === 0
      await l3cCtrl.start(ctxG3A)
      const l3cAfterRetry = l3cCtrl.getStatus()
      const l3cResumesBefore = l3cBridge.calls.filter((c) => c.method === 'resumeCapture').length
      await l3cCtrl.pauseForBackground()
      await l3cCtrl.resumeFromBackground()
      const l3cAfterBgFg = l3cCtrl.getStatus()
      await l3cCtrl.pause('manual')
      await l3cCtrl.resume()
      const l3cAfterManualResume = l3cCtrl.getStatus()
      const l3cResumesAfter = l3cBridge.calls.filter((c) => c.method === 'resumeCapture').length
      const l3cRetrySucceeded =
        l3cAfterRetry.state === 'active' &&
        l3cAfterRetry.active === true &&
        l3cAfterRetry.circuitBreakerTripped === false &&
        l3cAfterRetry.consecutiveErrors === 0 &&
        l3cAfterBgFg.state === 'active' &&
        l3cAfterBgFg.active === true &&
        l3cAfterManualResume.state === 'active' &&
        l3cAfterManualResume.active === true &&
        l3cResumesAfter === l3cResumesBefore + 2
      await l3cCtrl.shutdown()
      const l3cFatalInStartPreservedOk =
        l3cStartEntered &&
        l3cStAfterFatal.state === 'error' &&
        l3cStAfterFatal.active === false &&
        l3cStAfterFatal.circuitBreakerTripped === true &&
        l3cNoDrainOnFatal &&
        l3cRetrySucceeded

      // L4 (W7-D3): startCapture() returning false keeps listeners attached when paused OR active, detaches when idle/stopped/error, and detaches before stopCapture when disposed while paused!
      // L4a: Paused -> start() returns false -> resume() still receives chunks & fatal errors!
      const l4aUploads: string[] = []
      const l4aErrs: RatataSdkError[] = []
      const l4aBridge = createFakeNativeReplayBridge({ available: true })
      let l4aCtrl!: MobileReplayController
      l4aCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({
          apiKey: 'k',
          host: 'http://localhost:8080',
          clock,
          rng,
          onAckChunk: (id) => l4aCtrl.ackNativeSpoolChunk(id),
          fetchFn: async (_u, init) => {
            l4aUploads.push(init.headers['Idempotency-Key'] ?? '')
            return { ok: true, status: 202, async json() { return {} } }
          },
        }),
        env: {},
        explicitBridge: l4aBridge.bridge,
        onError: (e) => l4aErrs.push(e),
      })
      await l4aCtrl.start(ctxG3A)
      await l4aCtrl.pause('manual')
      l4aBridge.startResult = false
      await l4aCtrl.start(ctxG3A)
      await l4aCtrl.resume()
      const l4aBytes = makeValidRtrpBytes({ chunkSeq: 4 })
      l4aBridge.emitChunk({
        chunkId: 'l4a_c4',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 4,
        byteLength: l4aBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: l4aBytes,
      })
      await flushMicrotasks(8)
      l4aBridge.emitError({ code: 'l4a_fatal_after_resume', message: 'boom', fatal: true, consecutiveErrors: 5 })
      const l4aPausedStartFalsePreservesListenersOk =
        l4aUploads.length === 1 &&
        l4aBridge.ackedChunkIds.includes('l4a_c4') &&
        l4aCtrl.getStatus().state === 'error' &&
        l4aErrs.some((e) => e.message === 'l4a_fatal_after_resume')
      await l4aCtrl.shutdown()

      // L4b: Already active on native -> startCapture() returns false -> getStatus() reports active:true -> listeners stay attached!
      const l4bUploads: string[] = []
      const l4bBridge = createFakeNativeReplayBridge({ available: true, startResult: false })
      l4bBridge.status = { ...l4bBridge.status, state: 'active', active: true, paused: false }
      const l4bCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({
          apiKey: 'k',
          host: 'http://localhost:8080',
          clock,
          rng,
          fetchFn: async (_u, init) => {
            l4bUploads.push(init.headers['Idempotency-Key'] ?? '')
            return { ok: true, status: 202, async json() { return {} } }
          },
        }),
        env: {},
        explicitBridge: l4bBridge.bridge,
      })
      await l4bCtrl.start(ctxG3A)
      l4bBridge.emitChunk({
        chunkId: 'l4b_c5',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 5,
        byteLength: l4aBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: l4aBytes,
      })
      await flushMicrotasks(8)
      const l4bActiveStartFalsePreservesListenersOk = l4bCtrl.isActive() === true && l4bUploads.length === 1
      await l4bCtrl.shutdown()

      // L4c: Cold idle -> startCapture() returns false, native reports idle -> listeners MUST be detached!
      let l4cAdded = 0
      let l4cRemoved = 0
      const l4cBridge = createFakeNativeReplayBridge({ available: true, startResult: false })
      l4cBridge.status = { ...l4cBridge.status, state: 'idle', active: false, paused: false }
      const l4cCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...l4cBridge.bridge,
          addListener: (eventName, listener) => {
            l4cAdded += 1
            const sub = l4cBridge.bridge.addListener?.(eventName, listener)
            return {
              remove: () => {
                l4cRemoved += 1
                sub?.remove()
              },
            }
          },
        },
      })
      await l4cCtrl.start(ctxG3A)
      const l4cIdleStartFalseDetachesOk = l4cAdded === 3 && l4cRemoved === 3
      await l4cCtrl.shutdown()

      // L4d: Disposed while paused during startCapture() returning false -> skips getStatus() AND detaches events BEFORE stopCapture(true)!
      let gateL4dStart!: () => void
      let l4dStart2Entered = false
      let l4dStartCount = 0
      const l4dLog: string[] = []
      const l4dBridge = createFakeNativeReplayBridge({ available: true })
      const l4dCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...l4dBridge.bridge,
          addListener: (eventName, listener) => {
            const sub = l4dBridge.bridge.addListener?.(eventName, listener)
            return {
              remove: () => {
                l4dLog.push('remove')
                sub?.remove()
              },
            }
          },
          startCapture: async (cfg) => {
            l4dStartCount += 1
            if (l4dStartCount === 2) {
              l4dStart2Entered = true
              await new Promise<void>((res) => { gateL4dStart = res })
              return false
            }
            return l4dBridge.bridge.startCapture(cfg)
          },
          getStatus: async () => {
            l4dLog.push('getStatus')
            return l4dBridge.bridge.getStatus()
          },
          stopCapture: async (isFinal) => {
            l4dLog.push('stopCapture')
            return l4dBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await l4dCtrl.start(ctxG3A)
      await l4dCtrl.pause('manual')
      const pL4dStart2 = l4dCtrl.start(ctxG3A)
      for (let i = 0; i < 60 && !l4dStart2Entered; i++) await Promise.resolve()
      const pL4dShut = l4dCtrl.shutdown()
      gateL4dStart()
      await Promise.all([pL4dStart2, pL4dShut])
      const l4dFirstRemoveIdx = l4dLog.indexOf('remove')
      const l4dStopIdx = l4dLog.indexOf('stopCapture')
      const l4dDisposedPausedStartFalseDetachesBeforeStopOk =
        l4dStart2Entered &&
        !l4dLog.includes('getStatus') &&
        l4dFirstRemoveIdx >= 0 &&
        l4dStopIdx > l4dFirstRemoveIdx

      // M4 (W8-D3): Redundant start() returning false while background auto-paused MUST preserve #autoPaused so resumeFromBackground() restores state='active'!
      const m4Bridge = createFakeNativeReplayBridge({ available: true })
      const m4Ctrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: m4Bridge.bridge,
      })
      await m4Ctrl.start(ctxG3A)
      await m4Ctrl.pauseForBackground()
      m4Bridge.startResult = false
      await m4Ctrl.start(ctxG3A)
      const m4StillPaused = m4Ctrl.getStatus().state === 'paused' && !m4Ctrl.isActive()
      await m4Ctrl.resumeFromBackground()
      const m4AutoPausedStartFalsePreservesAutoResumeOk =
        m4StillPaused &&
        m4Ctrl.getStatus().state === 'active' &&
        m4Ctrl.isActive() === true &&
        m4Bridge.calls.some((c) => c.method === 'resumeCapture')
      await m4Ctrl.shutdown()

      // B-1: MobileReplayController passes discovered backend === 'expo_module' to subscribeNativeReplayEvents so Expo modules subscribe directly via module.addListener(eventName, cb) even when RN.NativeEventEmitter is present!
      let b1CtrlEmitterCtors = 0
      class B1ForbiddenEmitter {
        constructor(_mod: unknown) {
          b1CtrlEmitterCtors += 1
        }
        addListener() {
          return { remove() {} }
        }
      }
      const b1ExpoBridge = createFakeNativeReplayBridge({ available: true })
      const b1Uploads: Uint8Array[] = []
      const b1Errors: RatataSdkError[] = []
      let b1Ctrl!: MobileReplayController
      const b1Transport = new MobileReplayTransport({
        apiKey: 'rat_pk_b1',
        host: 'http://localhost:8080',
        clock,
        rng,
        onAckChunk: (id) => b1Ctrl.ackNativeSpoolChunk(id),
        fetchFn: async (_url, init) => {
          b1Uploads.push(init.body)
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      b1Ctrl = new MobileReplayController({
        transport: b1Transport,
        env: {
          expo: { modules: { RatataReplay: b1ExpoBridge.bridge } },
          reactNative: { NativeEventEmitter: B1ForbiddenEmitter },
        },
        onError: (e) => b1Errors.push(e),
      })
      await b1Ctrl.start(ctxG3A)
      const b1ChunkBytes = makeValidRtrpBytes({ chunkSeq: 0 })
      b1ExpoBridge.emitChunk({
        chunkId: 'b1_expo_c0',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 0,
        byteLength: b1ChunkBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: b1ChunkBytes,
      })
      await flushMicrotasks(8)
      b1ExpoBridge.emitStatus({
        ...b1ExpoBridge.status,
        bufferedRecords: 9,
      })
      b1ExpoBridge.emitError({
        code: 'b1_expo_err',
        message: 'expo warning',
        fatal: false,
        consecutiveErrors: 1,
      })
      const b1ExpoControllerDirectEventsOk =
        b1Ctrl.getStatus().backend === 'expo_module' &&
        b1CtrlEmitterCtors === 0 &&
        b1Uploads.length === 1 &&
        b1ExpoBridge.ackedChunkIds.includes('b1_expo_c0') &&
        b1Ctrl.getStatus().bufferedRecords === 9 &&
        b1Errors.some((e) => e.message === 'b1_expo_err')
      await b1Ctrl.shutdown()

      // B-3: uploadMode: 'native' passes uploadMode:'native' to startCapture(), calls flushChunks(), and NEVER calls drainSpool(), ackSpoolChunk(), or JS fetch on start/flush/pause/stop/onReplayChunk; restarting in default 'js' mode resumes draining & uploading raw binary RTRP bytes!
      const b3Bridge = createFakeNativeReplayBridge({ available: true })
      const b3Bytes = makeValidRtrpBytes({ chunkSeq: 0 })
      b3Bridge.spool.push({
        chunkId: 'b3_native_c0',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 0,
        byteLength: b3Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: b3Bytes,
      })
      const b3Uploads: Uint8Array[] = []
      let b3Ctrl!: MobileReplayController
      const b3Transport = new MobileReplayTransport({
        apiKey: 'rat_pk_b3',
        host: 'http://localhost:8080',
        clock,
        rng,
        onAckChunk: (id) => b3Ctrl.ackNativeSpoolChunk(id),
        fetchFn: async (_url, init) => {
          b3Uploads.push(init.body)
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      b3Ctrl = new MobileReplayController({
        transport: b3Transport,
        env: {},
        explicitBridge: b3Bridge.bridge,
      })
      await b3Ctrl.start(ctxG3A, { uploadMode: 'native' })
      const b3StartCfg = b3Bridge.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      b3Bridge.emitChunk({
        chunkId: 'b3_rogue_ev',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 1,
        byteLength: b3Bytes.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: b3Bytes,
      })
      await b3Ctrl.flush()
      await b3Ctrl.flushBeforeIdentityReset(ctxG3A)
      await b3Ctrl.pause('manual')
      await b3Ctrl.resume()
      await b3Ctrl.stop()
      await flushMicrotasks(8)
      const b3NativeExclusiveOk =
        b3StartCfg?.['uploadMode'] === 'native' &&
        b3Bridge.calls.some((c) => c.method === 'flushChunks' && c.args[0] === false) &&
        b3Bridge.calls.some((c) => c.method === 'flushChunks' && c.args[0] === true) &&
        b3Bridge.calls.filter((c) => c.method === 'drainSpool').length === 0 &&
        b3Bridge.ackedChunkIds.length === 0 &&
        b3Bridge.spool.length === 1 &&
        b3Uploads.length === 0
      // Restarting same controller in default ('js') mode drains spool and uploads raw binary RTRP bytes!
      await b3Ctrl.start(ctxG3A)
      await flushMicrotasks(8)
      const b3Bytes2 = makeValidRtrpBytes({ chunkSeq: 1 })
      b3Bridge.emitChunk({
        chunkId: 'b3_js_c1',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 1,
        byteLength: b3Bytes2.byteLength,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: b3Bytes2,
      })
      await flushMicrotasks(8)
      const b3JsModeRestoredOk =
        b3Bridge.calls.filter((c) => c.method === 'drainSpool').length >= 1 &&
        b3Uploads.length === 2 &&
        b3Uploads[0]?.[0] === 0x52 &&
        b3Uploads[0]?.[1] === 0x54 &&
        b3Uploads[0]?.[2] === 0x52 &&
        b3Uploads[0]?.[3] === 0x50 &&
        b3Bridge.ackedChunkIds.includes('b3_native_c0') &&
        b3Bridge.ackedChunkIds.includes('b3_js_c1')
      const b3NativeUploadModeExclusiveOrOk = b3NativeExclusiveOk && b3JsModeRestoredOk
      await b3Ctrl.shutdown()

      // W4-4 (M7-T2-CH1-W3-03): shutdown({ discardSpool: true }) uses stopCapture(false), detaches events BEFORE stopCapture(false),
      // drains & acks native spool in a bounded deduplicated loop across batches without uploading, handles idle & absent module & errors!
      const w4Bytes = makeValidRtrpBytes({ chunkSeq: 0 })
      const w4ActiveBridge = createFakeNativeReplayBridge({ available: true })
      const w4SeqStore = new MemoryStorageAdapter()
      let w4ActiveUploads = 0
      const w4ActiveStopArgs: boolean[] = []
      const w4ActiveCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({
          apiKey: 'rat_pk_w4_act',
          host: 'http://localhost:8080',
          clock,
          rng,
          fetchFn: async () => {
            w4ActiveUploads += 1
            return { ok: true, status: 202, async json() { return {} } }
          },
        }),
        env: {},
        storage: w4SeqStore,
        seqStorageKey: 'w4_act_seq',
        explicitBridge: {
          ...w4ActiveBridge.bridge,
          stopCapture: async (isFinal) => {
            w4ActiveStopArgs.push(isFinal)
            const stopChunk: NativeSpooledChunk = {
              chunkId: 'w4_stop_flushed',
              sessionId: ctxG3A.sessionId,
              windowId: ctxG3A.windowId,
              chunkSeq: 99,
              byteLength: w4Bytes.byteLength,
              hasFullSnapshot: false,
              isFinal,
              payloadBytes: w4Bytes,
            }
            w4ActiveBridge.spool.push(stopChunk)
            // Real Android/iOS engines emit onReplayChunk synchronously inside stopCapture — MUST be ignored since events detached first!
            w4ActiveBridge.emitChunk(stopChunk)
            return w4ActiveBridge.bridge.stopCapture(isFinal)
          },
        },
      })
      await w4ActiveCtrl.start(ctxG3A)
      // Push 20 chunks (> DEFAULT_DRAIN_BATCH_SIZE=16) so 2 drain rounds + 1 final chunk = 21 acked!
      for (let i = 0; i < 20; i++) {
        w4ActiveBridge.spool.push({
          chunkId: `w4_sp_${i}`,
          sessionId: ctxG3A.sessionId,
          windowId: ctxG3A.windowId,
          chunkSeq: i,
          byteLength: w4Bytes.byteLength,
          hasFullSnapshot: i === 0,
          isFinal: false,
          payloadBytes: w4Bytes,
        })
      }
      await w4ActiveCtrl.shutdown({ discardSpool: true })
      const w4ActiveDrainArgs = w4ActiveBridge.calls
        .filter((c) => c.method === 'drainSpool')
        .map((c) => c.args[0])
      const w4DiscardActiveOk =
        MAX_DISCARD_DRAIN_ROUNDS === 16 &&
        w4ActiveStopArgs.length === 1 &&
        w4ActiveStopArgs[0] === false &&
        w4ActiveBridge.spool.length === 0 &&
        w4ActiveBridge.ackedChunkIds.length === 21 &&
        w4ActiveBridge.ackedChunkIds.includes('w4_stop_flushed') &&
        w4ActiveDrainArgs.every((n) => n === DEFAULT_DRAIN_BATCH_SIZE) &&
        w4ActiveUploads === 0 &&
        w4SeqStore.getItem('w4_act_seq') === null &&
        w4ActiveCtrl.getStatus().state === 'stopped' &&
        !w4ActiveCtrl.isActive()

      // Paused + discardSpool: true -> stopCapture(false) & discards spool with 0 uploads
      const w4PausedBridge = createFakeNativeReplayBridge({ available: true })
      let w4PausedUploads = 0
      const w4PausedCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({
          apiKey: 'rat_pk_w4_p',
          host: 'http://localhost:8080',
          clock,
          rng,
          fetchFn: async () => {
            w4PausedUploads += 1
            return { ok: true, status: 202, async json() { return {} } }
          },
        }),
        env: {},
        explicitBridge: w4PausedBridge.bridge,
      })
      await w4PausedCtrl.start(ctxG3A)
      await w4PausedCtrl.pause('manual')
      w4PausedBridge.spool.push({
        chunkId: 'w4_paused_c',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 0,
        byteLength: w4Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: w4Bytes,
      })
      await w4PausedCtrl.shutdown({ discardSpool: true })
      const w4DiscardPausedOk =
        w4PausedBridge.calls.some((c) => c.method === 'stopCapture' && c.args[0] === false) &&
        w4PausedBridge.spool.length === 0 &&
        w4PausedBridge.ackedChunkIds.includes('w4_paused_c') &&
        w4PausedUploads === 0

      // Idle normal shutdown({ discardSpool: false }) preserves pre-spooled chunks; idle shutdown({ discardSpool: true }) discards without stopCapture!
      const w4IdleKeepBridge = createFakeNativeReplayBridge({ available: true })
      w4IdleKeepBridge.spool.push({
        chunkId: 'w4_idle_keep',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 0,
        byteLength: w4Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: true,
        payloadBytes: w4Bytes,
      })
      const w4IdleKeepCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: w4IdleKeepBridge.bridge,
      })
      await w4IdleKeepCtrl.shutdown({ discardSpool: false })

      const w4IdleDiscBridge = createFakeNativeReplayBridge({ available: true })
      w4IdleDiscBridge.spool.push({
        chunkId: 'w4_idle_disc',
        sessionId: ctxG3A.sessionId,
        windowId: ctxG3A.windowId,
        chunkSeq: 0,
        byteLength: w4Bytes.byteLength,
        hasFullSnapshot: true,
        isFinal: true,
        payloadBytes: w4Bytes,
      })
      let w4IdleDiscUploads = 0
      const w4IdleDiscCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({
          apiKey: 'k',
          host: 'http://localhost:8080',
          clock,
          rng,
          fetchFn: async () => {
            w4IdleDiscUploads += 1
            return { ok: true, status: 202, async json() { return {} } }
          },
        }),
        env: {},
        explicitBridge: w4IdleDiscBridge.bridge,
      })
      await w4IdleDiscCtrl.shutdown({ discardSpool: true })

      // Absent native module (Expo Go) + discardSpool: true -> 0 errors!
      const w4AbsentErrs: RatataSdkError[] = []
      const w4AbsentCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        onError: (e) => w4AbsentErrs.push(e),
      })
      await w4AbsentCtrl.shutdown({ discardSpool: true })
      const w4DiscardIdleAndAbsentOk =
        w4IdleKeepBridge.spool.length === 1 &&
        w4IdleKeepBridge.ackedChunkIds.length === 0 &&
        w4IdleDiscBridge.calls.filter((c) => c.method === 'stopCapture').length === 0 &&
        w4IdleDiscBridge.spool.length === 0 &&
        w4IdleDiscBridge.ackedChunkIds.includes('w4_idle_disc') &&
        w4IdleDiscUploads === 0 &&
        w4AbsentErrs.length === 0

      // Hostile discard mocks: (a) malformed/duplicate chunkIds stop on !progressed; (b) infinite unique chunkIds stop at EXACTLY MAX_DISCARD_DRAIN_ROUNDS; (c) drainSpool & ackSpoolChunk errors handled safely!
      let w4DupDrains = 0
      const w4DupAcks: string[] = []
      const w4DupBridge = createFakeNativeReplayBridge({ available: true })
      const w4DupCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...w4DupBridge.bridge,
          drainSpool: async () => {
            w4DupDrains += 1
            return [
              null as unknown as NativeSpooledChunk,
              { chunkId: '' } as NativeSpooledChunk,
              { chunkId: 123 as unknown as string } as NativeSpooledChunk,
              { chunkId: 'dup_id' } as NativeSpooledChunk,
              { chunkId: 'dup_id' } as NativeSpooledChunk,
            ]
          },
          ackSpoolChunk: async (id) => {
            w4DupAcks.push(id)
            return true
          },
        },
      })
      await w4DupCtrl.shutdown({ discardSpool: true })

      let w4InfDrains = 0
      let w4InfSeq = 0
      const w4InfBridge = createFakeNativeReplayBridge({ available: true })
      const w4InfCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...w4InfBridge.bridge,
          drainSpool: async () => {
            w4InfDrains += 1
            return [{ chunkId: `inf_${w4InfSeq++}` } as NativeSpooledChunk]
          },
          ackSpoolChunk: async () => true,
        },
      })
      await w4InfCtrl.shutdown({ discardSpool: true })

      const w4DrainFailErrs: RatataSdkError[] = []
      const w4DrainFailBridge = createFakeNativeReplayBridge({ available: true })
      const w4DrainFailCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...w4DrainFailBridge.bridge,
          drainSpool: () => Promise.reject(new Error('discard_drain_boom')),
        },
        onError: (e) => w4DrainFailErrs.push(e),
      })
      await w4DrainFailCtrl.shutdown({ discardSpool: true })

      const w4AckFailErrs: RatataSdkError[] = []
      const w4AckFailBridge = createFakeNativeReplayBridge({ available: true })
      const w4AckFailSeen: string[] = []
      let w4AckDrainOnce = true
      const w4AckFailCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: {
          ...w4AckFailBridge.bridge,
          drainSpool: async () => {
            if (!w4AckDrainOnce) return []
            w4AckDrainOnce = false
            return [{ chunkId: 'ack_fail_1' } as NativeSpooledChunk, { chunkId: 'ack_ok_2' } as NativeSpooledChunk]
          },
          ackSpoolChunk: async (id) => {
            w4AckFailSeen.push(id)
            if (id === 'ack_fail_1') throw new Error('discard_ack_boom')
            return true
          },
        },
        onError: (e) => w4AckFailErrs.push(e),
      })
      await w4AckFailCtrl.shutdown({ discardSpool: true })

      const w4SharedSeqMap = new Map<string, number>([[`${ctxG3A.sessionId}:${ctxG3A.windowId}`, 7]])
      const w4SharedSeqBridge = createFakeNativeReplayBridge({ available: true })
      const w4SharedSeqCtrl = new MobileReplayController({
        transport: new MobileReplayTransport({ apiKey: 'k', host: 'http://localhost:8080', clock, rng, fetchFn }),
        env: {},
        explicitBridge: w4SharedSeqBridge.bridge,
        seqLru: w4SharedSeqMap,
      })
      await w4SharedSeqCtrl.start(ctxG3A)
      const w4SharedSeqCfg = w4SharedSeqBridge.calls.find((c) => c.method === 'startCapture')?.args[0] as
        | Record<string, unknown>
        | undefined
      await w4SharedSeqCtrl.shutdown()

      const w4DiscardBoundsAndErrorsOk =
        w4DupDrains === 2 &&
        w4DupAcks.length === 1 &&
        w4DupAcks[0] === 'dup_id' &&
        w4InfDrains === MAX_DISCARD_DRAIN_ROUNDS &&
        w4DrainFailErrs.some((e) => e.message === 'drain_spool_failed') &&
        w4AckFailErrs.some((e) => e.message === 'ack_spool_chunk_failed') &&
        w4AckFailSeen.length === 2 &&
        w4AckFailSeen[1] === 'ack_ok_2' &&
        w4SharedSeqCfg?.['initialChunkSeq'] === 7

      const checkPairs: ReadonlyArray<readonly [string, boolean]> = [
        ['inactiveNoOpsOk', inactiveNoOpsOk],
        ['activeChecksOk', activeChecksOk],
        ['pauseResumeOk', pauseResumeOk],
        ['resetCtxOk', resetCtxOk],
        ['fatalErrOk', fatalErrOk],
        ['singleStart', !h.nativeAvailable || !h.startSucceeds || startCalls.length === 1],
        [
          'defaultStartCfg',
          !h.nativeAvailable ||
            (startCfg?.['sdkVersion'] === 'rn-ios-0.1.0' &&
              startCfg?.['compression'] === 'deflate_raw' &&
              startCfg?.['maskAllTextInputs'] === true &&
              startCfg?.['maskAllText'] === false &&
              startCfg?.['maskAllImages'] === false &&
              startCfg?.['piiScrubber'] === true &&
              startCfg?.['flushIntervalMs'] === DEFAULT_NATIVE_FLUSH_INTERVAL_MS &&
              startCfg?.['maxNodesPerFrame'] === DEFAULT_NATIVE_MAX_NODES &&
              startCfg?.['maxTreeDepth'] === DEFAULT_NATIVE_MAX_DEPTH &&
              startCfg?.['maxWalkBudgetMs'] === DEFAULT_NATIVE_MAX_WALK_BUDGET_MS &&
              startCfg?.['throttleMs'] === DEFAULT_NATIVE_THROTTLE_MS &&
              startCfg?.['maxSpoolBytes'] === DEFAULT_NATIVE_MAX_SPOOL_BYTES),
        ],
        ['explicitStartOk', explicitStartOk],
        ['maskRulesOk', maskRulesOk],
        ['offlineBlockedUpload', offlineBlockedUpload],
        ['pausedBeforeFlush', pausedBeforeFlush],
        ['flushUnpausedAndSent', flushUnpausedAndSent],
        ['monotonicSeqOk', monotonicSeqOk],
        ['hydCapOk', hydCapOk],
        ['lruRefreshOk', lruRefreshOk],
        ['malHydOk', malHydOk],
        ['noKeyGuardsOk', noKeyGuardsOk],
        ['resetDrainedAndUpdatedUrl', resetDrainedAndUpdatedUrl],
        ['stopAndShutdownOk', stopAndShutdownOk],
        ['errorStateShutdownDetached', errorStateShutdownDetached],
        ['shutdownDetachedEvents', shutdownDetachedEvents],
        ['c2StartCfg', c2StartCfg?.['sdkVersion'] === 'rn-android-0.1.0' && c2StartCfg?.['maskAllTextInputs'] === false && !('uploadMode' in (c2StartCfg ?? {}))],
        ['pausedCtxUpdated', pausedCtxUpdated],
        ['ctxErr', ctxErr?.code === 'replay_error' && ctxErr.cause instanceof Error && err2AllNamed],
        ['cNoneClean', cNoneClean],
        ['b2StopCalled', b2.calls.some((c) => c.method === 'stopCapture' && c.args[0] === true)],
        ['clampU32', negSeq === 0 && ctxCalls[0] === 0xffffffff && ctxCalls[1] === 7 && ctxCalls[2] === 0],
        ['drainBatchConst', DEFAULT_DRAIN_BATCH_SIZE === 16],
        ['f3ColdFlushPreservedSeq', f3ColdFlushPreservedSeq],
        ['f3AsyncChainHydratedOk', f3AsyncChainHydratedOk],
        ['f3EarlyUpdateCtxOk', f3EarlyUpdateCtxOk],
        ['f4HostileSyncOk', f4HostileSyncOk],
        ['f4HostileAsyncOk', f4HostileAsyncOk],
        ['f5PauseResumeRaceOk', f5PauseResumeRaceOk],
        ['g1BgLifecycleOk', g1BgLifecycleOk],
        ['g3HydrationRotationOk', g3HydrationRotationOk],
        ['g3PostShutdownCtxBlocked', g3PostShutdownCtxBlocked],
        ['g3StartCaptureReconciledOk', g3StartCaptureReconciledOk],
        ['g4NullishEventsSafe', g4NullishEventsSafe],
        ['g4ReentrantStopNoLoop', g4ReentrantStopNoLoop],
        ['g4FatalInStopPreserved', g4FatalInStopPreserved],
        ['h3ShutdownDuringHydrationOk', h3ShutdownDuringHydrationOk],
        ['h3ShutdownDuringStartCaptureOk', h3ShutdownDuringStartCaptureOk],
        ['h3StartAfterShutdownBlockedOk', h3StartAfterShutdownBlockedOk],
        ['i4aDirectOk', i4aDirectOk],
        ['i4aMidFlushOk', i4aMidFlushOk],
        ['i4bQueuedPauseOk', i4bQueuedPauseOk],
        ['i4bMidPauseOk', i4bMidPauseOk],
        ['i4bQueuedResumeOk', i4bQueuedResumeOk],
        ['i4cStartFalseNoGetStatusOk', i4cStartFalseNoGetStatusOk],
        ['i4cPostShutdownMaskAndUnhydCtxOk', i4cPostShutdownMaskAndUnhydCtxOk],
        ['i4cMidHydCtxBlockedOk', i4cMidHydCtxBlockedOk],
        ['i4cMidShutdownNavMarkerBlockedOk', i4cMidShutdownNavMarkerBlockedOk],
        ['j1ShutdownFinalDrainUploadAckOk', j1ShutdownFinalDrainUploadAckOk],
        ['j1aFlushMidHydrationOk', j1aFlushMidHydrationOk],
        ['j1bIgnoredWhileStopping', j1bIgnoredWhileStopping],
        ['j1bPostShutdownDrainAndRetryPausedOk', j1bPostShutdownDrainAndRetryPausedOk],
        ['j1cStartMidSetSessionContextOk', j1cStartMidSetSessionContextOk],
        ['j1dLateOnReplayChunkOk', j1dLateOnReplayChunkOk],
        ['k3LateEventsBlockedOk', k3LateEventsBlockedOk],
        ['k3PostShutdownRejectSuppressedOk', k3PostShutdownRejectSuppressedOk],
        ['l3aFatalInResumePreservedOk', l3aFatalInResumePreservedOk],
        ['l3bFatalInPausePreservedOk', l3bFatalInPausePreservedOk],
        ['l3cFatalInStartPreservedOk', l3cFatalInStartPreservedOk],
        ['l4aPausedStartFalsePreservesListenersOk', l4aPausedStartFalsePreservesListenersOk],
        ['l4bActiveStartFalsePreservesListenersOk', l4bActiveStartFalsePreservesListenersOk],
        ['l4cIdleStartFalseDetachesOk', l4cIdleStartFalseDetachesOk],
        ['l4dDisposedPausedStartFalseDetachesBeforeStopOk', l4dDisposedPausedStartFalseDetachesBeforeStopOk],
        ['m4AutoPausedStartFalsePreservesAutoResumeOk', m4AutoPausedStartFalsePreservesAutoResumeOk],
        ['b1ExpoControllerDirectEventsOk', b1ExpoControllerDirectEventsOk],
        ['b3NativeUploadModeExclusiveOrOk', b3NativeUploadModeExclusiveOrOk],
        ['w4DiscardActiveOk', w4DiscardActiveOk],
        ['w4DiscardPausedOk', w4DiscardPausedOk],
        ['w4DiscardIdleAndAbsentOk', w4DiscardIdleAndAbsentOk],
        ['w4DiscardBoundsAndErrorsOk', w4DiscardBoundsAndErrorsOk],
      ]
      const failedChecks = checkPairs.filter(([, ok]) => !ok).map(([name]) => name)

      observe('result', {
        statusBeforeAvailable: statusBefore.available,
        statusBeforeState: statusBefore.state,
        statusBeforeBackend: statusBefore.backend,
        statusBeforeReason: statusBefore.reason,
        activeAfterStart,
        initialChunkSeq: startCfg?.['initialChunkSeq'],
        uploadMode: startCfg?.['uploadMode'],
        spoolAcked: fakeBridge.ackedChunkIds.includes('spool_c1'),
        corruptUploadBlocked: !(h.nativeAvailable && h.startSucceeds && h.corruptChunk && firstChunkUploaded),
        resetSealOk: !(h.nativeAvailable && h.resetIdentity) || resetFlushCalled,
        lruBounded,
        failedChecks,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'mobile replay controller invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'mobile replay controller invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects corrupt chunk upload',
      law: 'mobile replay controller invariants',
      history: { constructed: 'corrupt-chunk-and-fatal-circuit-breaker' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), corruptUploadBlocked: false } }
            : o,
        ),
    },
  ],
})
