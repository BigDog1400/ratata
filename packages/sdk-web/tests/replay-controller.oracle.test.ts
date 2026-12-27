import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { FakeClock, SeededRng } from './test-helpers.js'
import { decodeChunk } from '@ratata/replay-protocol'
import { gzipSync } from 'fflate'
import {
  DEFAULT_REPLAY_FLUSH_INTERVAL_MS,
  WebReplayController,
  type ReplayChunkSeqStore,
  type RrwebRecorderAdapter,
} from '../src/replay/controller.js'
import { ReplayIngestTransport } from '../src/replay/transport.js'
import type { EncodedWebChunk } from '../src/replay/chunker.js'
import type { RatataSdkError, ReplaySessionContext } from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

type CtrlAction =
  | { readonly kind: 'emit'; readonly type: 2 | 3; readonly secretText: string; readonly isCheckout: boolean }
  | { readonly kind: 'tick'; readonly ms: number }
  | { readonly kind: 'resetIdentity' }
  | { readonly kind: 'flush' }
  | { readonly kind: 'setOnline'; readonly online: boolean }
  | { readonly kind: 'unload'; readonly isFinal: boolean }
  | { readonly kind: 'stop' }

interface ControllerHistory {
  readonly flushIntervalMs: number
  readonly actions: ReadonlyArray<CtrlAction>
}

const ctrlActionArb: fc.Arbitrary<CtrlAction> = fc.oneof(
  fc.record({
    kind: fc.constant('emit' as const),
    type: fc.constantFrom(2 as const, 3 as const),
    secretText: fc.constantFrom('pw-secret-1', 'card-4242'),
    isCheckout: fc.boolean(),
  }),
  fc.record({ kind: fc.constant('tick' as const), ms: fc.constantFrom(1_000, 5_000) }),
  fc.record({ kind: fc.constant('resetIdentity' as const) }),
  fc.record({ kind: fc.constant('flush' as const) }),
  fc.record({ kind: fc.constant('setOnline' as const), online: fc.boolean() }),
  fc.record({ kind: fc.constant('unload' as const), isFinal: fc.boolean() }),
  fc.record({ kind: fc.constant('stop' as const) }),
)

const controllerHistoryArb: fc.Arbitrary<ControllerHistory> = fc.record({
  flushIntervalMs: fc.constantFrom(0, 5_000, 10_000),
  actions: fc.array(ctrlActionArb, { minLength: 1, maxLength: 12 }),
})

oracleProperty({
  id: 'replay-controller-identity-reset-snapshot-and-unload',
  owns: ['src/replay/controller.ts'],
  law: {
    statement:
      'WebReplayController sanitizes every recorded rrweb event before chunking, keeps [Meta, FullSnapshot] checkout pairs together, drains pre-checkout with is_final=false and count/byte thresholds automatically without colliding with in-flight async drains, updates transport endpoint on start, honors periodic flush intervals (including 0-disable and fallback to 10_000ms), pauses emits and flushes old-session chunks with is_final=true on flushBeforeIdentityReset, drains old session before rotating context/sanitizeState and taking a FullSnapshot on updateSessionContext, awaits in-flight drains before tail drain on stop, drains bounded frames on flushSyncForUnload, and disposes cleanly on shutdown.',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/replay/controller.ts',
    limits: 'Uses deterministic RrwebRecorderAdapter stub, FakeClock, and captured binary HTTP requests.',
  },
  histories: {
    arbitrary: controllerHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'started-active',
      'periodic-flush-sent',
      'checkout-pre-flushed',
      'identity-reset-flushed-old-final',
      'identity-reset-took-new-snapshot',
      'unload-sync-emitted-final',
      'stopped-cleanly',
    ],
    constructed: [
      {
        name: 'emit-periodic-checkout-reset-unload-stop',
        enters: [
          'started-active',
          'periodic-flush-sent',
          'checkout-pre-flushed',
          'identity-reset-flushed-old-final',
          'identity-reset-took-new-snapshot',
          'unload-sync-emitted-final',
          'stopped-cleanly',
        ],
        build: () => ({
          flushIntervalMs: 5_000,
          actions: [
            { kind: 'emit' as const, type: 2 as const, secretText: 'pw-secret-1', isCheckout: false },
            { kind: 'tick' as const, ms: 5_000 },
            { kind: 'emit' as const, type: 3 as const, secretText: 'card-4242', isCheckout: false },
            { kind: 'emit' as const, type: 2 as const, secretText: 'pw-secret-1', isCheckout: true },
            { kind: 'resetIdentity' as const },
            { kind: 'setOnline' as const, online: false },
            { kind: 'setOnline' as const, online: true },
            { kind: 'flush' as const },
            { kind: 'emit' as const, type: 3 as const, secretText: 'pw-secret-1', isCheckout: false },
            { kind: 'unload' as const, isFinal: true },
            { kind: 'stop' as const },
          ],
        }),
      },
      {
        name: 'zero-interval-and-stop',
        enters: ['started-active', 'stopped-cleanly'],
        build: () => ({
          flushIntervalMs: 0,
          actions: [
            { kind: 'emit' as const, type: 2 as const, secretText: 'pw-secret-1', isCheckout: false },
            { kind: 'stop' as const },
          ],
        }),
      },
    ],
  },
  model: () => ({
    allUploadedValidRtrp: true,
    oldSessionMarkedFinalOnReset: true,
    newSessionTookSnapshot: true,
    stoppedClean: true,
    edgeContractsOk: true,
  }),
  driver: async (h, observe) => {
    try {
      const clock = new FakeClock(1_700_000_000_000)
      const rng = new SeededRng(42)
      const uploadedFrames: Uint8Array[] = []
      const encodedCallbacks: EncodedWebChunk[] = []
      const errors: RatataSdkError[] = []
      let emitFn: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }, isCheckout?: boolean) => void) | undefined
      let errHandlerFn: ((err: unknown) => void) | undefined
      let startCalls = 0
      let stopCalls = 0
      const snapshotArgs: Array<boolean | undefined> = []

      const recorder: RrwebRecorderAdapter = {
        start(opts) {
          startCalls++
          emitFn = opts.emit
          errHandlerFn = opts.errorHandler
          return () => {
            stopCalls++
            emitFn = undefined
          }
        },
        takeFullSnapshot(isCheckout) {
          snapshotArgs.push(isCheckout)
          emitFn?.({ type: 2, timestamp: clock.now(), data: { node: { type: 0, childNodes: [] } } }, isCheckout)
        },
      }

      const ctx1: ReplaySessionContext = {
        apiKey: 'rat_pk_ctrl',
        host: 'https://ingest.test',
        sessionId: '0195b000-0000-7000-8000-000000000001',
        windowId: '0195b000-0000-7000-8000-000000000011',
        distinctId: 'u1',
        identityEpoch: 0,
      }
      const ctx2: ReplaySessionContext = {
        ...ctx1,
        sessionId: '0195b000-0000-7000-8000-000000000002',
        windowId: '0195b000-0000-7000-8000-000000000012',
        distinctId: 'u2',
        identityEpoch: 1,
      }

      const transport = new ReplayIngestTransport({
        apiKey: ctx1.apiKey,
        host: ctx1.host,
        clock,
        rng,
        requestTimeoutMs: 0,
        fetchFn: async (_url, init) => {
          if (init.body instanceof Uint8Array) uploadedFrames.push(new Uint8Array(init.body))
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })

      const controller = new WebReplayController({
        context: ctx1,
        recorder,
        transport,
        clock,
        viewportProvider: () => ({ width: 1280, height: 720, densityX100: 200, orientation: 'landscape_left' }),
        asyncEncodeOptions: { compressionStreamCtor: null },
        onChunkEncoded: (c) => encodedCallbacks.push(c),
        onError: (e) => errors.push(e),
      })

      const idleSt = controller.getStatus()
      const idleStatusOk = idleSt.state === 'idle' && idleSt.active === false && controller.isActive() === false
      controller.start(ctx1, { flushIntervalMs: h.flushIntervalMs })
      controller.start(ctx1, { flushIntervalMs: h.flushIntervalMs })
      const startDedupOk = startCalls === 1
      const activeSt = controller.getStatus()
      observe('reach', 'started-active')
      const activeStatusOk =
        controller.isActive() === true &&
        activeSt.state === 'active' &&
        activeSt.active === true &&
        activeSt.sessionId === ctx1.sessionId &&
        activeSt.windowId === ctx1.windowId
      const zeroIntervalTimerOk = h.flushIntervalMs === 0 ? clock.pendingTimers() === 0 : clock.pendingTimers() === 1

      let oldSessionMarkedFinalOnReset = true
      let newSessionTookSnapshot = true
      let checkoutIsNotFinalOk = true
      let checkoutPreFlushedOk = true
      let unloadFinalOk = true
      let rotated = false
      let bufferedSinceFlush = false

      for (const a of h.actions) {
        if (a.kind === 'emit') {
          clock.advance(100)
          const encBefore = encodedCallbacks.length
          const hadBuf = bufferedSinceFlush && controller.isActive()
          emitFn?.(
            a.type === 2
              ? {
                  type: 2,
                  timestamp: clock.now(),
                  data: {
                    node: {
                      type: 2,
                      tagName: 'input',
                      attributes: { type: 'password', value: a.secretText },
                      childNodes: [],
                    },
                  },
                }
              : { type: 3, timestamp: clock.now(), data: { source: 5, text: a.secretText } },
            a.isCheckout,
          )
          if (controller.isActive()) bufferedSinceFlush = true
          if (a.isCheckout && hadBuf) {
            observe('reach', 'checkout-pre-flushed')
            for (let t = 0; t < 20; t++) await Promise.resolve()
            if (encodedCallbacks.length > encBefore) {
              if (encodedCallbacks[encodedCallbacks.length - 1]!.isFinal) {
                checkoutIsNotFinalOk = false
              }
            } else {
              checkoutPreFlushedOk = false
            }
          }
        } else if (a.kind === 'tick') {
          const before = uploadedFrames.length
          const encBeforeTick = encodedCallbacks.length
          clock.advance(a.ms)
          for (let t = 0; t < 20; t++) await Promise.resolve()
          if (encodedCallbacks.length > encBeforeTick) bufferedSinceFlush = false
          if (uploadedFrames.length > before) {
            observe('reach', 'periodic-flush-sent')
          }
        } else if (a.kind === 'flush') {
          await controller.flush()
          bufferedSinceFlush = false
        } else if (a.kind === 'setOnline') {
          controller.setOnline(a.online)
        } else if (a.kind === 'resetIdentity') {
          const wasActive = controller.isActive()
          const framesBefore = uploadedFrames.length
          const snapsBefore = snapshotArgs.length
          const oldCtx = rotated ? ctx2 : ctx1
          const newCtx = rotated ? ctx1 : ctx2
          const flushRes = controller.flushBeforeIdentityReset(oldCtx)
          if (flushRes instanceof Promise) await flushRes
          for (let t = 0; t < 20; t++) await Promise.resolve()
          controller.updateSessionContext(newCtx)
          if (wasActive) bufferedSinceFlush = true
          rotated = !rotated
          if (wasActive && uploadedFrames.length > framesBefore) {
            try {
              const last = decodeChunk(uploadedFrames[uploadedFrames.length - 1]!)
              if (last.header.session_id === oldCtx.sessionId && last.header.is_final) {
                observe('reach', 'identity-reset-flushed-old-final')
              } else {
                oldSessionMarkedFinalOnReset = false
              }
            } catch {
              oldSessionMarkedFinalOnReset = false
            }
          }
          if (wasActive) {
            const stNow = controller.getStatus()
            if (
              snapshotArgs.length > snapsBefore &&
              snapshotArgs[snapsBefore] === true &&
              stNow.state === 'active' &&
              stNow.active === true &&
              stNow.sessionId === newCtx.sessionId &&
              stNow.windowId === newCtx.windowId
            ) {
              observe('reach', 'identity-reset-took-new-snapshot')
            } else {
              newSessionTookSnapshot = false
            }
          }
        } else if (a.kind === 'unload') {
          const hadBufBeforeUnload = bufferedSinceFlush && controller.isActive()
          const unloadFrames = controller.flushSyncForUnload({ isFinal: a.isFinal, maxBytes: 65_536 })
          bufferedSinceFlush = false
          if (a.isFinal && hadBufBeforeUnload) {
            observe('reach', 'unload-sync-emitted-final')
            if (unloadFrames.length === 0) {
              unloadFinalOk = false
            } else {
              try {
                const dec = decodeChunk(unloadFrames[unloadFrames.length - 1]!)
                if (!dec.header.is_final) unloadFinalOk = false
              } catch {
                unloadFinalOk = false
              }
            }
          }
        } else if (a.kind === 'stop') {
          await controller.stop()
          bufferedSinceFlush = false
          const st = controller.getStatus()
          if (controller.isActive() === false && st.state === 'stopped' && st.active === false && clock.pendingTimers() === 0) {
            observe('reach', 'stopped-cleanly')
          }
        }
      }

      const rrErrCause = new Error('dom_err')
      errHandlerFn?.(rrErrCause)
      const rrErrReported =
        errHandlerFn === undefined ||
        errors.some((e) => e.code === 'replay_error' && e.message === 'rrweb_record_error' && e.cause === rrErrCause)

      await controller.shutdown()
      const timerClearedAfterShutdown = clock.pendingTimers() === 0
      const transportDisposedOk =
        transport.enqueue({
          bytes: new Uint8Array(10),
          sessionId: ctx1.sessionId,
          windowId: ctx1.windowId,
          chunkSeq: 0,
          isFinal: false,
          hasFullSnapshot: false,
          eventCount: 1,
          usedCompressionStream: false,
        }) === false

      // --- Targeted edge contracts killing every remaining WebReplayController mutant ---
      const eClock = new FakeClock(2_000)
      const eUploaded: Array<{ url: string; apiKey: string; bytes: Uint8Array }> = []
      const eEncoded: EncodedWebChunk[] = []
      const eErrors: RatataSdkError[] = []
      let eEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }, isCheckout?: boolean) => void) | undefined
      const eSnaps: Array<boolean | undefined> = []
      const eRecorder: RrwebRecorderAdapter = {
        start(o) {
          eEmit = o.emit
          return () => {
            eEmit = undefined
          }
        },
        takeFullSnapshot(c) {
          eSnaps.push(c)
        },
      }
      let failNextTransport = false
      const eTransport = new ReplayIngestTransport({
        apiKey: 'old_key',
        host: 'https://old.test',
        clock: eClock,
        rng: new SeededRng(5),
        retryMaxAttempts: 1,
        requestTimeoutMs: 0,
        fetchFn: async (url, init) => {
          if (failNextTransport) {
            failNextTransport = false
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          if (init.body instanceof Uint8Array) {
            eUploaded.push({
              url,
              apiKey: init.headers['X-Ratata-Api-Key'] ?? '',
              bytes: new Uint8Array(init.body),
            })
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      const eCtrl = new WebReplayController({
        context: ctx1,
        recorder: eRecorder,
        transport: eTransport,
        clock: eClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 150, orientation: 'portrait' }),
        asyncEncodeOptions: { compressionStreamCtor: null },
        onChunkEncoded: (c) => eEncoded.push(c),
        onError: (e) => eErrors.push(e),
      })

      // 0. Pre-start calls (stop, updateSessionContext, flushSyncForUnload, flushBeforeIdentityReset, flush) are safe no-ops without replay_encode_failed!
      const preStartUnloadEmpty = eCtrl.flushSyncForUnload({ isFinal: true, maxBytes: 1_000 }).length === 0
      eCtrl.flushBeforeIdentityReset(ctx1)
      eCtrl.updateSessionContext(ctx2)
      eCtrl.updateSessionContext(ctx1)
      await eCtrl.flush()
      await eCtrl.stop()
      const preStartCleanOk = preStartUnloadEmpty && eErrors.length === 0

      // 1. Call start(ctx1) with NO options (kills ?. on options + verifies setEndpoint updates old.test -> ingest.test!)
      eCtrl.start(ctx1)
      // Emit 2 non-checkout events -> MUST pack into 1 single chunk (kills M92 shouldFlushBefore -> true!)
      eEmit?.({ type: 3, timestamp: 2_040, data: { init: 1 } }, false)
      eEmit?.({ type: 3, timestamp: 2_050, data: { init: 2 } }, false)
      await eCtrl.flush()
      const startNoOptsOk =
        preStartCleanOk &&
        eUploaded.length === 1 &&
        eUploaded[0]!.url === 'https://ingest.test/api/v1/replay/ingest' &&
        eUploaded[0]!.apiKey === ctx1.apiKey &&
        decodeChunk(eUploaded[0]!.bytes).header.window_id === ctx1.windowId &&
        !decodeChunk(eUploaded[0]!.bytes).header.is_final &&
        eEncoded[0]!.eventCount === 2

      // 2. Stop with buffered event while transport is retry-paused -> stop() MUST drain with is_final=true AND unpause transport via flush(true)!
      failNextTransport = true
      eEmit?.({ type: 3, timestamp: 2_060, data: { willPause: 1 } }, false)
      eClock.advance(10_000)
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const wasPausedBeforeStop = eTransport.isRetryPaused
      eEmit?.({ type: 3, timestamp: 2_070, data: { onStop: 1 } }, false)
      const upBeforeStop = eUploaded.length
      await eCtrl.stop()
      const stopDrainedFinalAndUnpaused =
        wasPausedBeforeStop &&
        !eTransport.isRetryPaused &&
        eUploaded.length === upBeforeStop + 2 &&
        decodeChunk(eUploaded[eUploaded.length - 1]!.bytes).header.is_final === true &&
        eCtrl.getStatus().state === 'stopped' &&
        eCtrl.getStatus().active === false

      // 3. Restart with negative flushIntervalMs (-5 -> falls back to 10_000), custom maskInputFn (kills M10!), maxEventsPerChunk=2 (kills M21 & M103!), and high byte threshold so ONLY count triggers first flush!
      eCtrl.start(ctx1, {
        flushIntervalMs: -5,
        maxChunkUncompressedBytes: 500,
        maxEventsPerChunk: 2,
        maskInputFn: () => '[RED]',
      })
      const negIntervalUsedDefault = eClock.pendingTimers() === 1
      // Emit FullSnapshot with masked span id=99 -> child text id=100, then incremental text mutation on id=100 (proves sanitizeState persisted across events -> kills M9, AND count=2 auto-flushes with is_final=false -> kills M21!)
      const upBeforeCountFlush = eUploaded.length
      eEmit?.(
        {
          type: 2,
          timestamp: 2_090,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 2, type: 2, tagName: 'input', attributes: { type: 'text', value: 'raw_input' }, childNodes: [] },
                { id: 99, type: 2, tagName: 'span', attributes: { class: 'ratata-mask' }, childNodes: [{ id: 100, type: 3, textContent: 'sec' }] },
              ],
            },
          },
        },
        false,
      )
      eEmit?.({ type: 3, timestamp: 2_095, data: { source: 0, texts: [{ id: 100, value: 'later_masked_secret' }] } }, false)
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const decCount = eUploaded.length === upBeforeCountFlush + 1 ? decodeChunk(eUploaded[upBeforeCountFlush]!.bytes) : null
      const countText = decCount && decCount.payload.kind === 'web_rrweb_ndjson' ? decCount.payload.data.join('\n') : ''
      const countAndMaskPolicyOk =
        decCount !== null &&
        !decCount.header.is_final &&
        countText.includes('[RED]') &&
        !countText.includes('raw_input') &&
        !countText.includes('later_masked_secret')

      // Emit 1 large event exceeding 500 bytes -> auto-flushes by maxChunkUncompressedBytes!
      const upBeforeByteFlush = eUploaded.length
      eEmit?.({ type: 3, timestamp: 2_100, data: { pad: 'z'.repeat(550) } }, false)
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const byteThresholdAutoFlushed = eUploaded.length === upBeforeByteFlush + 1

      // 4. Same ctx -> no-op; windowId-only change -> rotates, resets sanitizeState (old node 100 unmasked, AND new node 200 persisted across events -> kills M72!), takes snapshot!
      eCtrl.updateSessionContext({ ...ctx1 })
      const sameCtxNoSnap = eSnaps.length === 0
      eCtrl.updateSessionContext({ ...ctx1, windowId: ctx2.windowId })
      const winOnlyRotated = eSnaps.length === 1 && eSnaps[0] === true
      const upBeforeFreshText = eUploaded.length
      // Node 100 is now unmasked (old state cleared), while new masked node 200 -> child 201 masks subsequent text mutation (new state retained -> kills M72!)
      eEmit?.(
        {
          type: 2,
          timestamp: 2_155,
          data: {
            node: {
              id: 200,
              type: 2,
              tagName: 'span',
              attributes: { class: 'ratata-mask' },
              childNodes: [{ id: 201, type: 3, textContent: 'sec2' }],
            },
          },
        },
        false,
      )
      eEmit?.(
        {
          type: 3,
          timestamp: 2_160,
          data: {
            source: 0,
            texts: [
              { id: 100, value: 'public_new_session' },
              { id: 201, value: 'must_mask_new_session' },
            ],
          },
        },
        false,
      )
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const decFresh = decodeChunk(eUploaded[upBeforeFreshText]!.bytes)
      const freshText = decFresh.payload.kind === 'web_rrweb_ndjson' ? decFresh.payload.data.join('\n') : ''
      const sanitizeStateResetOk =
        decFresh.header.window_id === ctx2.windowId &&
        decFresh.header.chunk_seq === 0 &&
        freshText.includes('public_new_session') &&
        !freshText.includes('must_mask_new_session')

      // 5. flush() unpauses a retry-paused transport
      failNextTransport = true
      eEmit?.({ type: 3, timestamp: 2_170, data: { p: 1 } }, false)
      eClock.advance(10_000)
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const pausedBeforeFlush = eTransport.isRetryPaused
      await eCtrl.flush()
      const flushUnpausedTransport = pausedBeforeFlush && !eTransport.isRetryPaused && eTransport.queuedChunks === 0

      // 6. Periodic tick fires twice with default 10_000ms (and pin constant literal!)
      const constPinnedOk = DEFAULT_REPLAY_FLUSH_INTERVAL_MS === 10_000
      const upBeforeTicks = eUploaded.length
      eClock.advance(10_000)
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const emptyTickNoUpload = eUploaded.length === upBeforeTicks
      eEmit?.({ type: 3, timestamp: 12_500, data: { a: 3 } }, false)
      eClock.advance(10_000)
      for (let t = 0; t < 20; t++) await Promise.resolve()
      const secondTickUploaded =
        eUploaded.length === upBeforeTicks + 1 && !decodeChunk(eUploaded[eUploaded.length - 1]!.bytes).header.is_final

      // 7. flushBeforeIdentityReset pauses emits across reset microtask gap, preserves contiguous seq without resetting old session to 0, and updateSessionContext (both same-ctx and rotated) unpauses cleanly!
      const seqBeforeSameReset = decodeChunk(eUploaded[eUploaded.length - 1]!.bytes).header.chunk_seq
      eEmit?.({ type: 3, timestamp: 12_600, data: { same: 1 } }, false)
      const encBeforeSameReset = eEncoded.length
      const syncResetRet = eCtrl.flushBeforeIdentityReset({ ...ctx1, windowId: ctx2.windowId })
      const syncResetWasImmediate = syncResetRet === undefined && eEncoded.length === encBeforeSameReset + 1
      // Emit during reset gap MUST be ignored!
      eEmit?.({ type: 3, timestamp: 12_650, data: { leakedDuringGap: 1 } }, false)
      await eCtrl.flush()
      const sameResetPreservedSeq =
        syncResetWasImmediate &&
        eEncoded.length === encBeforeSameReset + 1 &&
        eEncoded[encBeforeSameReset]!.chunkSeq === seqBeforeSameReset + 1 &&
        eEncoded[encBeforeSameReset]!.isFinal === true
      // updateSessionContext with SAME context (!rotated) MUST clear #pausedForReset!
      eCtrl.updateSessionContext({ ...ctx1, windowId: ctx2.windowId })
      const encAfterUnpauseSame = eEncoded.length
      eEmit?.({ type: 3, timestamp: 12_700, data: { afterSameCtx: 1 } }, false)
      await eCtrl.flush()
      const sameCtxClearedPause =
        eEncoded.length === encAfterUnpauseSame + 1 &&
        eEncoded[encAfterUnpauseSame]!.chunkSeq === seqBeforeSameReset + 2

      // Idle session rollover (updateSessionContext WITHOUT prior flushBeforeIdentityReset) drains old session with is_final=true synchronously BEFORE rotating!
      eEmit?.({ type: 3, timestamp: 14_200, data: { oldBeforeIdle: 1 } }, false)
      const encBeforeIdleRollover = eEncoded.length
      eCtrl.updateSessionContext(ctx2)
      const idleRolloverDrainedOldSync =
        eEncoded.length === encBeforeIdleRollover + 1 &&
        eEncoded[encBeforeIdleRollover]!.sessionId === ctx1.sessionId &&
        eEncoded[encBeforeIdleRollover]!.windowId === ctx2.windowId &&
        eEncoded[encBeforeIdleRollover]!.isFinal === true
      // Emit [Meta(4), FullSnapshot(2)] both with isCheckout=true under ctx2 -> MUST stay in ONE chunk (chunk_seq=0, has_full_snapshot=true)!
      eEmit?.({ type: 4, timestamp: 14_210, data: { href: 'https://app.test' } }, true)
      eEmit?.({ type: 2, timestamp: 14_211, data: { node: { type: 0, childNodes: [] } } }, true)
      const encBeforePairFlush = eEncoded.length
      await eCtrl.flush()
      const checkoutPairSingleChunkOk =
        eEncoded.length === encBeforePairFlush + 1 &&
        eEncoded[encBeforePairFlush]!.sessionId === ctx2.sessionId &&
        eEncoded[encBeforePairFlush]!.chunkSeq === 0 &&
        eEncoded[encBeforePairFlush]!.hasFullSnapshot === true &&
        eEncoded[encBeforePairFlush]!.eventCount === 2

      // Pre-checkout with #asyncInFlight === 0 MUST drain synchronously BEFORE any await (kills L210 #asyncInFlight > 0 -> true / >=!)
      eEmit?.({ type: 3, timestamp: 14_220, data: { beforeCoSync: 1 } }, false)
      const encBeforeSyncCo = eEncoded.length
      eEmit?.({ type: 4, timestamp: 14_221, data: {} }, true)
      const syncPreCheckoutImmediateOk =
        eEncoded.length === encBeforeSyncCo + 1 && eEncoded[encBeforeSyncCo]!.isFinal === false
      await eCtrl.flush()

      // 8. setOnline, flushSyncForUnload, stopped updateSessionContext, and start() clearing #pausedForReset after stop()
      eCtrl.setOnline(false)
      const upBeforeOff = eUploaded.length
      eEmit?.({ type: 3, timestamp: 14_300, data: { off: 1 } }, false)
      await eCtrl.flush()
      const offlineHeldBack = eUploaded.length === upBeforeOff
      eCtrl.setOnline(true)
      await eCtrl.flush()
      const onlineFlushed = eUploaded.length > upBeforeOff

      const emptyUnload = eCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 1_000 })
      eEmit?.({ type: 3, timestamp: 14_400, data: { a: 5 } }, false)
      const encBeforeUnload = eEncoded.length
      const tinyUnload = eCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 10 })
      const dropErrorReported = tinyUnload.length === 0 && eErrors.some((e) => e.code === 'replay_error' && e.message.length > 0)
      eEmit?.({ type: 3, timestamp: 14_500, data: { a: 6 } }, false)
      const okUnload = eCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 65_536 })
      const unloadCallbackOk = emptyUnload.length === 0 && okUnload.length === 1 && eEncoded.length === encBeforeUnload + 1

      // Pause via flushBeforeIdentityReset -> stop() -> start() MUST clear #pausedForReset!
      eCtrl.flushBeforeIdentityReset(ctx2)
      await eCtrl.stop()
      const snapsBeforeStoppedCtx = eSnaps.length
      eCtrl.updateSessionContext({ ...ctx1, sessionId: '0195b000-0000-7000-8000-000000000099' })
      const stoppedCtxNoSnap = eSnaps.length === snapsBeforeStoppedCtx && !eCtrl.isActive()
      eCtrl.start(ctx1, { flushIntervalMs: 0 })
      const encBeforeRestartEmit = eEncoded.length
      eEmit?.({ type: 3, timestamp: 14_600, data: { afterRestart: 1 } }, false)
      await eCtrl.flush()
      const restartClearedPauseOk = eEncoded.length === encBeforeRestartEmit + 1
      await eCtrl.shutdown()

      // 9. Async in-flight ordering regressions: (a) stop() awaits #flushChain before tail drain, (b) flushBeforeIdentityReset returns Promise when #asyncInFlight > 0, (c) updateSessionContext idle rollover when #asyncInFlight > 0, (d) pre-checkout emit when #asyncInFlight > 0, (e) optional context omitted!
      const makeAsyncRaceHarness = (
        opts?: { readonly sessionId?: string },
      ) => {
        const ck = new FakeClock(5_000)
        const chunks: EncodedWebChunk[] = []
        const uploadedFrames: Uint8Array[] = []
        const errs: RatataSdkError[] = []
        let relGate!: () => void
        const gate = new Promise<void>((r) => {
          relGate = r
        })
        let em: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }, isCheckout?: boolean) => void) | undefined
        let suspendCount = 1
        const rec: RrwebRecorderAdapter = {
          start(o) {
            em = o.emit
            return () => {
              em = undefined
            }
          },
          takeFullSnapshot(isCo) {
            em?.({ type: 4, timestamp: ck.now(), data: {} }, isCo)
            em?.({ type: 2, timestamp: ck.now(), data: { node: { type: 0, childNodes: [] } } }, isCo)
          },
        }
        const tr = new ReplayIngestTransport({
          clock: ck,
          rng: new SeededRng(3),
          requestTimeoutMs: 0,
          fetchFn: async (_url, init) => {
            if (init.body instanceof Uint8Array) uploadedFrames.push(new Uint8Array(init.body))
            return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          },
        })
        const ctrl = new WebReplayController({
          recorder: rec,
          transport: tr,
          clock: ck,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
          asyncEncodeOptions: {
            asyncGzipCompressor: async (raw) => {
              if (suspendCount > 0) {
                suspendCount--
                await gate
              }
              return gzipSync(raw)
            },
          },
          onChunkEncoded: (c) => chunks.push(c),
          onError: (e) => errs.push(e),
        })
        // Pre-start updateSessionContext with omitted constructor context (exercises #context?.sessionId!)
        ctrl.updateSessionContext(ctx1)
        ctrl.start(opts?.sessionId ? { ...ctx1, sessionId: opts.sessionId } : ctx1, {
          flushIntervalMs: 0,
          maxEventsPerChunk: 2,
        })
        return {
          ctrl,
          tr,
          chunks,
          uploadedFrames,
          errs,
          emit: (ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }, isCo = false) =>
            em?.(ev, isCo),
          releaseAll: () => relGate(),
        }
      }

      // 9a. stop() during in-flight drainAsync -> Chunk[0] seq=0 fullSnap=true isFinal=false, Chunk[1] seq=1 fullSnap=false isFinal=true (ZERO duplicate chunk_seq & 0 stranded!)
      const rStop = makeAsyncRaceHarness()
      rStop.emit({ type: 2, timestamp: 5_001, data: { node: { type: 0, childNodes: [] } } })
      rStop.emit({ type: 3, timestamp: 5_002, data: { tag: 'b0' } })
      rStop.emit({ type: 3, timestamp: 5_003, data: { tag: 'b1' } })
      await Promise.resolve()
      await Promise.resolve()
      const stopP = rStop.ctrl.stop()
      rStop.releaseAll()
      await stopP
      await rStop.ctrl.shutdown()
      const asyncStopOrderOk =
        rStop.chunks.length === 2 &&
        rStop.uploadedFrames.length === 2 &&
        rStop.tr.queuedChunks === 0 &&
        rStop.chunks[0]!.chunkSeq === 0 &&
        rStop.chunks[0]!.hasFullSnapshot === true &&
        rStop.chunks[0]!.isFinal === false &&
        rStop.chunks[1]!.chunkSeq === 1 &&
        rStop.chunks[1]!.hasFullSnapshot === false &&
        rStop.chunks[1]!.isFinal === true &&
        decodeChunk(rStop.uploadedFrames[1]!).header.is_final === true

      // 9b. flushBeforeIdentityReset during in-flight drainAsync -> returns Promise, orders seq=0 then seq=1 (isFinal=true) & 0 stranded!
      const rReset = makeAsyncRaceHarness()
      rReset.emit({ type: 2, timestamp: 5_010, data: { node: { type: 0, childNodes: [] } } })
      rReset.emit({ type: 3, timestamp: 5_011, data: { tag: 'r0' } })
      rReset.emit({ type: 3, timestamp: 5_012, data: { tag: 'r1' } })
      await Promise.resolve()
      await Promise.resolve()
      const resetResP = rReset.ctrl.flushBeforeIdentityReset(ctx1)
      const resetReturnedPromise = resetResP instanceof Promise
      rReset.releaseAll()
      await resetResP
      await rReset.ctrl.shutdown()
      const asyncResetOrderOk =
        resetReturnedPromise &&
        rReset.chunks.length === 2 &&
        rReset.uploadedFrames.length === 2 &&
        rReset.tr.queuedChunks === 0 &&
        rReset.chunks[0]!.chunkSeq === 0 &&
        rReset.chunks[0]!.isFinal === false &&
        rReset.chunks[1]!.chunkSeq === 1 &&
        rReset.chunks[1]!.isFinal === true &&
        decodeChunk(rReset.uploadedFrames[1]!).header.is_final === true

      // 9c. updateSessionContext idle rollover during in-flight drainAsync -> old session drains seq=0 & seq=1(final) under ctx1, new session starts seq=0 under ctx2 & 0 stranded!
      const rIdle = makeAsyncRaceHarness()
      rIdle.emit({ type: 2, timestamp: 5_020, data: { node: { type: 0, childNodes: [] } } })
      rIdle.emit({ type: 3, timestamp: 5_021, data: { tag: 'i0' } })
      rIdle.emit({ type: 3, timestamp: 5_022, data: { tag: 'i1' } })
      await Promise.resolve()
      await Promise.resolve()
      rIdle.ctrl.updateSessionContext(ctx2)
      rIdle.releaseAll()
      await rIdle.ctrl.shutdown()
      const asyncIdleRolloverOk =
        rIdle.chunks.length === 3 &&
        rIdle.uploadedFrames.length === 3 &&
        rIdle.tr.queuedChunks === 0 &&
        rIdle.chunks[0]!.sessionId === ctx1.sessionId &&
        rIdle.chunks[0]!.chunkSeq === 0 &&
        rIdle.chunks[0]!.isFinal === false &&
        rIdle.chunks[1]!.sessionId === ctx1.sessionId &&
        rIdle.chunks[1]!.chunkSeq === 1 &&
        rIdle.chunks[1]!.isFinal === true &&
        decodeChunk(rIdle.uploadedFrames[1]!).header.is_final === true &&
        rIdle.chunks[2]!.sessionId === ctx2.sessionId &&
        rIdle.chunks[2]!.chunkSeq === 0 &&
        rIdle.chunks[2]!.hasFullSnapshot === true &&
        decodeChunk(rIdle.uploadedFrames[2]!).header.has_full_snapshot === true

      // 9d. Pre-checkout emit during in-flight drainAsync -> routes via async drain, preserving seq=0, 1, 2 without cancelling & 0 stranded!
      const rCheckout = makeAsyncRaceHarness()
      rCheckout.emit({ type: 2, timestamp: 5_030, data: { node: { type: 0, childNodes: [] } } })
      rCheckout.emit({ type: 3, timestamp: 5_031, data: { tag: 'c0' } })
      rCheckout.emit({ type: 3, timestamp: 5_032, data: { tag: 'c1' } })
      await Promise.resolve()
      await Promise.resolve()
      rCheckout.emit({ type: 4, timestamp: 5_033, data: {} }, true)
      rCheckout.emit({ type: 2, timestamp: 5_034, data: { node: { type: 0, childNodes: [] } } }, true)
      rCheckout.releaseAll()
      await rCheckout.ctrl.shutdown()
      const asyncCheckoutOrderOk =
        rCheckout.chunks.length === 3 &&
        rCheckout.uploadedFrames.length === 3 &&
        rCheckout.tr.queuedChunks === 0 &&
        rCheckout.chunks[0]!.chunkSeq === 0 &&
        rCheckout.chunks[0]!.isFinal === false &&
        rCheckout.chunks[0]!.eventCount === 2 &&
        rCheckout.chunks[1]!.chunkSeq === 1 &&
        rCheckout.chunks[1]!.isFinal === false &&
        rCheckout.chunks[1]!.eventCount === 1 &&
        rCheckout.chunks[2]!.chunkSeq === 2 &&
        rCheckout.chunks[2]!.hasFullSnapshot === true &&
        rCheckout.chunks[2]!.eventCount === 2 &&
        decodeChunk(rCheckout.uploadedFrames[2]!).header.has_full_snapshot === true

      // 10. Infinity flushIntervalMs falls back to default 10_000ms + async encode error reports replay_encode_failed (and queued rejecting drain is shielded!)
      const failErrors: RatataSdkError[] = []
      const failClock = new FakeClock(0)
      let failEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      const badCtx: ReplaySessionContext = { ...ctx1, sessionId: 'not-a-valid-uuid' }
      const failCtrl = new WebReplayController({
        context: badCtx,
        recorder: {
          start(o) {
            failEmit = o.emit
            return () => {}
          },
          takeFullSnapshot() {},
        },
        transport: new ReplayIngestTransport({
          apiKey: ctx1.apiKey,
          host: ctx1.host,
          clock: failClock,
          rng: new SeededRng(1),
        }),
        clock: failClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        asyncEncodeOptions: { compressionStreamCtor: null },
        onError: (e) => failErrors.push(e),
      })
      failCtrl.start(badCtx, { flushIntervalMs: Number.POSITIVE_INFINITY })
      failEmit?.({ type: 3, timestamp: 1_000, data: { x: 1 } })
      failClock.advance(10_000)
      for (let t = 0; t < 16; t++) await Promise.resolve()
      const infIntervalUsedDefault = failErrors.some(
        (e) => e.code === 'replay_error' && e.message === 'replay_encode_failed' && e.cause instanceof Error,
      )
      await failCtrl.shutdown()

      let allUploadedValidRtrp = true
      for (const f of uploadedFrames) {
        try {
          const dec = decodeChunk(f)
          if (
            dec.payload.kind !== 'web_rrweb_ndjson' ||
            dec.header.viewport_w !== 1280 ||
            dec.header.viewport_h !== 720 ||
            dec.header.density_x100 !== 200
          ) {
            allUploadedValidRtrp = false
          }
          const raw = dec.payload.kind === 'web_rrweb_ndjson' ? dec.payload.data.join('\n') : ''
          if (raw.includes('pw-secret-1') || raw.includes('card-4242')) allUploadedValidRtrp = false
        } catch {
          allUploadedValidRtrp = false
        }
      }
      const stoppedClean = !controller.isActive() && stopCalls >= 1

      // CHAL1-W2-MED-05: multi-frame flushSyncForUnload marks ONLY the last frame is_final=true
      let multiEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      const multiClock = new FakeClock(1_000)
      const multiCtrl = new WebReplayController({
        context: ctx1,
        recorder: {
          start(o) {
            multiEmit = o.emit
            return () => {}
          },
          takeFullSnapshot() {},
        },
        transport: new ReplayIngestTransport({
          apiKey: ctx1.apiKey,
          host: ctx1.host,
          clock: multiClock,
          rng: new SeededRng(2),
          online: false,
        }),
        clock: multiClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
      })
      multiCtrl.start(ctx1, { flushIntervalMs: 0 })
      let noiseA = ''
      let noiseB = ''
      for (let i = 0; i < 420; i++) {
        noiseA += String.fromCharCode(33 + ((i * 53 + i * i * 3) % 90))
        noiseB += String.fromCharCode(33 + ((i * 71 + i * i * 11) % 90))
      }
      multiEmit?.({ type: 3, timestamp: 1_100, data: { p: noiseA } })
      multiEmit?.({ type: 3, timestamp: 1_200, data: { p: noiseB } })
      const multiUnloadFrames = multiCtrl.flushSyncForUnload({ isFinal: true, maxBytes: 220 })
      const multiUnloadFinalOk =
        multiUnloadFrames.length === 2 &&
        decodeChunk(multiUnloadFrames[0]!).header.is_final === false &&
        decodeChunk(multiUnloadFrames[1]!).header.is_final === true
      await multiCtrl.shutdown()

      // CHAL1-W2-MED-04 + W7: matchLiveNode, fail-closed getNode==null, connected vs detached input persistence, rotation monotonicity vs topology clear, and MutationObserver input type flip tracking
      let liveEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      let getNodeRecvOk = true
      let hiddenNodeType = 'hidden'
      let detNodeConnected = false
      const liveNodes = new Map<number, unknown>([
        [10, null],
        [11, 'primitive-node'],
        [12, { nodeType: 9 }],
        [13, { nodeType: 3, parentElement: null }],
        [14, { nodeType: 3, parentElement: { closest: (s: string) => (s.includes('[data-pci]') ? {} : null) } }],
        [15, { nodeType: 1, closest: (s: string) => (s.includes('.custom-pii') ? {} : null) }],
        [16, { nodeType: 1, closest: () => null }],
        [17, { nodeType: 1, closest: () => { throw new Error('closest_boom') } }],
        [18, { nodeType: 1, tagName: 'INPUT', isConnected: true, getAttribute: () => hiddenNodeType, closest: () => null }],
        [19, { nodeType: 1, tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }],
        [20, { nodeType: 1, tagName: 'INPUT', isConnected: true, getAttribute: () => 'email', closest: () => null }],
        [
          21,
          {
            nodeType: 1,
            tagName: 'INPUT',
            get isConnected() {
              return detNodeConnected
            },
            getAttribute: () => 'text',
            closest: () => null,
          },
        ],
      ])
      const liveRec = {
        start(o: { emit: (ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void }) {
          liveEmit = o.emit
          return () => {}
        },
        takeFullSnapshot() {},
        getNode(this: unknown, id: number): unknown {
          if (this !== liveRec) getNodeRecvOk = false
          return liveNodes.get(id)
        },
      }
      const liveClock = new FakeClock(1_000)
      const liveCtrl = new WebReplayController({
        context: ctx1,
        recorder: liveRec,
        transport: new ReplayIngestTransport({
          apiKey: ctx1.apiKey,
          host: ctx1.host,
          clock: liveClock,
          rng: new SeededRng(3),
          online: false,
        }),
        clock: liveClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
      })
      liveCtrl.start(ctx1, {
        blockSelector: '[data-pci]',
        maskTextSelector: '.custom-pii',
        maskAllInputs: false,
        maskInputOptions: { text: false, email: true },
        flushIntervalMs: 0,
      })
      liveEmit?.({
        type: 2,
        timestamp: 1_010,
        data: {
          node: {
            id: 1,
            type: 0,
            childNodes: [
              { id: 10, type: 2, tagName: 'div', childNodes: [{ id: 100, type: 3, textContent: 'keep-null' }] },
              { id: 11, type: 2, tagName: 'div', childNodes: [{ id: 101, type: 3, textContent: 'keep-prim' }] },
              { id: 12, type: 2, tagName: 'div', childNodes: [{ id: 102, type: 3, textContent: 'keep-doc' }] },
              { id: 13, type: 2, tagName: 'div', childNodes: [{ id: 103, type: 3, textContent: 'keep-nopar' }] },
              { id: 14, type: 2, tagName: 'div', childNodes: [{ id: 104, type: 3, textContent: 'drop-pci-secret' }] },
              { id: 15, type: 2, tagName: 'span', childNodes: [{ id: 105, type: 3, textContent: 'mask-pii-secret' }] },
              { id: 16, type: 2, tagName: 'span', childNodes: [{ id: 106, type: 3, textContent: 'keep-nomatch' }] },
              { id: 17, type: 2, tagName: 'span', childNodes: [{ id: 107, type: 3, textContent: 'keep-throw' }] },
            ],
          },
        },
      })
      liveEmit?.({ type: 3, timestamp: 1_020, data: { source: 5, id: 18, text: 'secret-live-hidden' } })
      // W6-2 Part A: connected sensitive input id=18 flips back to text -> MUST remain masked via sticky maskedInputIds!
      hiddenNodeType = 'text'
      liveEmit?.({ type: 3, timestamp: 1_022, data: { source: 5, id: 18, text: 'secret-hidden-flipped-back' } })
      liveEmit?.({ type: 3, timestamp: 1_025, data: { source: 5, id: 19, text: 'open-live-text' } })
      liveEmit?.({ type: 3, timestamp: 1_026, data: { source: 5, id: 19, text: 'open-live-text-2' } })
      liveEmit?.({ type: 3, timestamp: 1_030, data: { source: 5, id: 20, text: 'secret-live-email' } })
      // W6-CHAL1-01A/B: getNode(10) === null fails closed on source:5
      liveEmit?.({ type: 3, timestamp: 1_032, data: { source: 5, id: 10, text: 'secret-null-mirror' } })
      // Disconnected public text input id=21 masked while detached, NOT permanently tainted after reconnect!
      liveEmit?.({ type: 3, timestamp: 1_034, data: { source: 5, id: 21, text: 'secret-detached-pub' } })
      detNodeConnected = true
      liveEmit?.({ type: 3, timestamp: 1_036, data: { source: 5, id: 21, text: 'open-reconnected-pub' } })
      const liveFrames = liveCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
      const liveDecoded = liveFrames
        .map((f) => {
          const d = decodeChunk(f)
          return d.payload.kind === 'web_rrweb_ndjson' ? d.payload.data.join('\n') : ''
        })
        .join('\n')
      const liveNodeMatcherOk =
        getNodeRecvOk &&
        liveFrames.length === 1 &&
        liveDecoded.includes('keep-null') &&
        liveDecoded.includes('keep-prim') &&
        liveDecoded.includes('keep-doc') &&
        liveDecoded.includes('keep-nopar') &&
        liveDecoded.includes('keep-nomatch') &&
        liveDecoded.includes('keep-throw') &&
        liveDecoded.includes('open-live-text') &&
        liveDecoded.includes('open-live-text-2') &&
        liveDecoded.includes('open-reconnected-pub') &&
        !liveDecoded.includes('secret-live-hidden') &&
        !liveDecoded.includes('secret-hidden-flipped-back') &&
        !liveDecoded.includes('secret-live-email') &&
        !liveDecoded.includes('secret-null-mirror') &&
        !liveDecoded.includes('secret-detached-pub') &&
        !liveDecoded.includes('drop-pci-secret') &&
        !liveDecoded.includes('"id":104') &&
        liveDecoded.includes('"id":105') &&
        !liveDecoded.includes('mask-pii-secret')
      await liveCtrl.shutdown()

      // W7: Session rotation retains monotonic blockedIds/evictedIds/maskedInputIds while clearing maskedIds/inputIds/maskedSelectIds/childrenByParent/parentByChild + MutationObserver same-tick type flip tracking & stop() disconnect
      let w7RotationAndObserverOk = false
      const gObj = globalThis as { MutationObserver?: unknown; document?: unknown }
      const origMo = gObj.MutationObserver
      const origDoc = gObj.document
      try {
        // (a) MutationObserver present, document undefined -> safe no-op (zero observe calls)
        let moConstructsNoDoc = 0
        gObj.document = undefined
        gObj.MutationObserver = class {
          constructor() {
            moConstructsNoDoc++
          }
          observe() {}
          disconnect() {}
        }
        const noDocClock = new FakeClock(3_000)
        const noDocCtrl = new WebReplayController({
          context: ctx1,
          recorder: { start: () => () => {}, takeFullSnapshot() {} },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: noDocClock,
            rng: new SeededRng(4),
            online: false,
          }),
          clock: noDocClock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        noDocCtrl.start(ctx1, { flushIntervalMs: 0 })
        await noDocCtrl.shutdown()

        // (b) Both MutationObserver and document present -> observes BEFORE recorder.start, tracks sensitive old/new types, disconnects on stop()
        const fakeDoc = { nodeType: 9 }
        const callOrder: string[] = []
        let capturedMoCb:
          | ((recs: ReadonlyArray<{ readonly target: unknown; readonly oldValue: string | null }>) => void)
          | undefined
        let observedTarget: unknown
        let observedOpts: Record<string, unknown> | undefined
        let disconnectCount = 0
        gObj.document = fakeDoc
        gObj.MutationObserver = class {
          constructor(cb: (recs: ReadonlyArray<{ readonly target: unknown; readonly oldValue: string | null }>) => void) {
            capturedMoCb = cb
          }
          observe(target: unknown, opts: Record<string, unknown>) {
            callOrder.push('mo.observe')
            observedTarget = target
            observedOpts = opts
          }
          disconnect() {
            disconnectCount++
          }
        }

        const stickyOldNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }
        let stickyNewAttr = 'text'
        const stickyNewNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => stickyNewAttr, closest: () => null }
        const openUnflippedNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }
        const openRotTextNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }
        const rotNodes = new Map<number, unknown>([
          [301, stickyOldNode],
          [302, stickyNewNode],
          [303, openUnflippedNode],
          [310, { closest: (s: string) => (s.includes('.custom-pii') ? {} : null) }],
          [311, { closest: () => null }],
          [321, openRotTextNode],
          [322, openRotTextNode],
          [323, openRotTextNode],
        ])
        let rotEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
        const rotClock = new FakeClock(4_000)
        const rotCtrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start(o) {
              callOrder.push('rec.start')
              rotEmit = o.emit
              return () => {}
            },
            takeFullSnapshot() {},
            getNode: (id) => rotNodes.get(id),
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: rotClock,
            rng: new SeededRng(5),
            online: false,
          }),
          clock: rotClock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        rotCtrl.start(ctx1, {
          maskTextSelector: '.custom-pii',
          maskAllInputs: false,
          maskInputOptions: { text: false, email: true, select: true },
          flushIntervalMs: 0,
        })
        // Session 1 snapshot registers topology (inputIds, maskedSelectIds, childrenByParent, parentByChild) + monotonic privacy sets (blockedIds, evictedIds, maskedInputIds)
        rotEmit?.({
          type: 2,
          timestamp: 4_010,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 301, type: 2, tagName: 'input', attributes: { type: 'text', value: 'init301' } },
                { id: 302, type: 2, tagName: 'input', attributes: { type: 'text', value: 'init302' } },
                { id: 303, type: 2, tagName: 'input', attributes: { type: 'text', value: 'init303' } },
                { id: 304, type: 2, tagName: 'input', attributes: { type: 'checkbox' } },
                { id: 305, type: 2, tagName: 'select', attributes: {} },
                { id: 306, type: 2, tagName: 'div', childNodes: [{ id: 307, type: 3, textContent: 'c307' }] },
                { id: 310, type: 2, tagName: 'div', childNodes: [{ id: 311, type: 3, textContent: 'c311' }] },
                { id: 320, type: 2, tagName: 'div', attributes: { class: 'ratata-block' }, childNodes: [{ id: 321, type: 2, tagName: 'input', attributes: { type: 'text' } }] },
                { id: 322, type: 2, tagName: 'input', attributes: { type: 'text' } },
                { id: 323, type: 2, tagName: 'input', attributes: { type: 'hidden', value: 'h323' } },
              ],
            },
          },
        })
        // Evict 322 in Session 1
        rotEmit?.({ type: 3, timestamp: 4_015, data: { source: 0, removes: [{ parentId: 1, id: 322 }] } })
        // Trigger MO callback for W6-2 Part B (oldValue='HIDDEN' + newType='EMAIL' + ignored null/non-string/DIV/open records)
        stickyNewAttr = 'EMAIL'
        capturedMoCb?.([
          { target: null, oldValue: 'hidden' },
          { target: { tagName: 99 }, oldValue: 'hidden' },
          { target: { tagName: 'DIV', getAttribute: () => 'hidden' }, oldValue: 'hidden' },
          { target: stickyOldNode, oldValue: 'HIDDEN' },
          { target: stickyNewNode, oldValue: 'checkbox' },
          { target: openUnflippedNode, oldValue: 'text' },
        ])
        // Flip stickyNewNode back to 'text' AFTER MO callback so ONLY #stickyMaskedNodes keeps id=302 masked (kills M226 & M228!)
        stickyNewAttr = 'text'
        // Emit source:0 attributes + source:5 on stickyOldNode(301), stickyNewNode(302), openUnflippedNode(303)
        rotEmit?.({
          type: 3,
          timestamp: 4_020,
          data: {
            source: 0,
            attributes: [
              { id: 301, attributes: { value: 'SECRET_MO_ATTR_301', type: 'text' } },
              { id: 303, attributes: { value: 'OPEN_ATTR_303', type: 'text' } },
            ],
          },
        })
        rotEmit?.({ type: 3, timestamp: 4_021, data: { source: 5, id: 301, text: 'SECRET_MO_IN_301' } })
        rotEmit?.({ type: 3, timestamp: 4_022, data: { source: 5, id: 302, text: 'SECRET_MO_IN_302' } })
        rotEmit?.({ type: 3, timestamp: 4_023, data: { source: 5, id: 303, text: 'OPEN_IN_303' } })
        const s1Decoded = rotCtrl
          .flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
          .map((f) => {
            const d = decodeChunk(f)
            return d.payload.kind === 'web_rrweb_ndjson' ? d.payload.data.join('\n') : ''
          })
          .join('\n')

        // Swap id=301 in rotNodes to openRotTextNode (NOT in #stickyMaskedNodes) so Session 2 proves #stickyMaskedNodes persisted id=301 into maskedInputIds (kills M55!)
        rotNodes.set(301, openRotTextNode)
        // Rotate session: MUST clear maskedIds/inputIds/maskedSelectIds/childrenByParent/parentByChild AND retain blockedIds(321)/evictedIds(322)/maskedInputIds(323,301)
        rotCtrl.updateSessionContext(ctx2)
        // Test all 5 cleared sets/maps + all 3 retained monotonic sets in Session 2!
        rotEmit?.({
          type: 2,
          timestamp: 4_030,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 323, type: 2, tagName: 'input', attributes: { type: 'text', value: 'SECRET_DEMOTED_323' } },
                { id: 301, type: 2, tagName: 'input', attributes: { type: 'text', value: 'SECRET_STICKY_301_POST_ROT' } },
              ],
            },
          },
        })
        rotEmit?.({
          type: 3,
          timestamp: 4_035,
          data: {
            source: 0,
            // 304 was inputIds -> cleared so type:null keeps title; 306->307 was childrenByParent -> cleared so masking 306 does NOT mask 307; 305 was maskedSelectIds -> cleared so add under 305 stays open; 310->311 was parentByChild -> cleared so live-masked 310 does NOT mask 311!
            attributes: [
              { id: 304, attributes: { type: null, title: 'INPUT_IDS_CLEARED_OK' } },
              { id: 306, attributes: { 'data-ratata-mask': '1' } },
            ],
            adds: [{ parentId: 305, node: { id: 350, type: 3, textContent: 'SELECT_IDS_CLEARED_OK' } }],
            texts: [
              { id: 307, value: 'CHILDREN_MAP_CLEARED_OK' },
              { id: 311, value: 'PARENT_MAP_CLEARED_OK' },
            ],
          },
        })
        rotEmit?.({ type: 3, timestamp: 4_036, data: { source: 5, id: 321, text: 'SECRET_BLK_POST_ROT' } })
        rotEmit?.({ type: 3, timestamp: 4_037, data: { source: 5, id: 322, text: 'SECRET_EVICT_POST_ROT' } })
        const s2Decoded = rotCtrl
          .flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
          .map((f) => {
            const d = decodeChunk(f)
            return d.payload.kind === 'web_rrweb_ndjson' ? d.payload.data.join('\n') : ''
          })
          .join('\n')
        await rotCtrl.stop()
        const discAfterStop1 = disconnectCount

        // Restart with text:true to also kill oldValue:null / rawNew:null / missing getAttribute branches + prove fresh WeakSet on restart!
        const noAttrNode = { tagName: 'INPUT', isConnected: true, closest: () => null }
        const nullOldNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'checkbox', closest: () => null }
        const nullNewNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => null, closest: () => null }
        rotNodes.set(340, noAttrNode)
        rotNodes.set(341, nullOldNode)
        rotNodes.set(342, nullNewNode)
        rotCtrl.start(ctx1, {
          maskAllInputs: false,
          maskInputOptions: { text: true },
          flushIntervalMs: 0,
        })
        capturedMoCb?.([
          { target: noAttrNode, oldValue: 'checkbox' },
          { target: nullOldNode, oldValue: null },
          { target: nullNewNode, oldValue: 'checkbox' },
        ])
        // Switch 340/341/342 to checkbox after MO recorded them; also test that stickyOldNode(301) is NOT carried over from previous stopped start()!
        const rot2Ctrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start(o) {
              rotEmit = o.emit
              return () => {}
            },
            takeFullSnapshot() {},
            getNode: (id) => rotNodes.get(id),
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: rotClock,
            rng: new SeededRng(6),
            online: false,
          }),
          clock: rotClock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        // Emit on rotCtrl before switching
        let rot1Emit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
        await rotCtrl.stop()
        const discAfterStop2 = disconnectCount
        rotNodes.set(343, { tagName: 'INPUT', isConnected: true, getAttribute: () => 'checkbox', closest: () => null })
        rot2Ctrl.start(ctx1, {
          maskAllInputs: false,
          maskInputOptions: { text: false },
          flushIntervalMs: 0,
        })
        // Fresh start() has clean WeakSet: stickyOldNode(301) is NOT sticky here!
        rotEmit?.({ type: 3, timestamp: 4_040, data: { source: 5, id: 301, text: 'FRESH_START_OPEN_301' } })
        const freshDecoded = rot2Ctrl
          .flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
          .map((f) => {
            const d = decodeChunk(f)
            return d.payload.kind === 'web_rrweb_ndjson' ? d.payload.data.join('\n') : ''
          })
          .join('\n')
        await rot2Ctrl.shutdown()

        // Verify nullOldNode / nullNewNode / noAttrNode actually became sticky under text:true!
        const txtTrueCtrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start(o) {
              rot1Emit = o.emit
              return () => {}
            },
            takeFullSnapshot() {},
            getNode: (id) => rotNodes.get(id),
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: rotClock,
            rng: new SeededRng(7),
            online: false,
          }),
          clock: rotClock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        txtTrueCtrl.start(ctx1, { maskAllInputs: false, maskInputOptions: { text: true }, flushIntervalMs: 0 })
        let dynNullNewType: string | null = null
        const dynNullNewNode = {
          tagName: 'INPUT',
          isConnected: true,
          getAttribute: () => dynNullNewType,
          closest: () => null,
        }
        rotNodes.set(342, dynNullNewNode)
        capturedMoCb?.([
          { target: noAttrNode, oldValue: 'checkbox' },
          { target: nullOldNode, oldValue: null },
          { target: dynNullNewNode, oldValue: 'checkbox' },
        ])
        dynNullNewType = 'checkbox'
        rot1Emit?.({ type: 3, timestamp: 4_050, data: { source: 5, id: 340, text: 'SEC_NOATTR' } })
        rot1Emit?.({ type: 3, timestamp: 4_051, data: { source: 5, id: 341, text: 'SEC_NULLOLD' } })
        rot1Emit?.({ type: 3, timestamp: 4_052, data: { source: 5, id: 342, text: 'SEC_NULLNEW' } })
        rot1Emit?.({ type: 3, timestamp: 4_053, data: { source: 5, id: 343, text: 'OPEN_CHK_343' } })
        const ttDecoded = txtTrueCtrl
          .flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
          .map((f) => {
            const d = decodeChunk(f)
            return d.payload.kind === 'web_rrweb_ndjson' ? d.payload.data.join('\n') : ''
          })
          .join('\n')
        await txtTrueCtrl.shutdown()
        await rotCtrl.shutdown()

        w7RotationAndObserverOk =
          moConstructsNoDoc === 0 &&
          callOrder[0] === 'mo.observe' &&
          callOrder[1] === 'rec.start' &&
          observedTarget === fakeDoc &&
          observedOpts?.['subtree'] === true &&
          observedOpts?.['attributes'] === true &&
          Array.isArray(observedOpts?.['attributeFilter']) &&
          (observedOpts?.['attributeFilter'] as string[]).length === 1 &&
          (observedOpts?.['attributeFilter'] as string[])[0] === 'type' &&
          observedOpts?.['attributeOldValue'] === true &&
          discAfterStop1 === 1 &&
          discAfterStop2 === 2 &&
          !s1Decoded.includes('SECRET_MO_ATTR_301') &&
          !s1Decoded.includes('SECRET_MO_IN_301') &&
          !s1Decoded.includes('SECRET_MO_IN_302') &&
          s1Decoded.includes('OPEN_ATTR_303') &&
          s1Decoded.includes('OPEN_IN_303') &&
          !s2Decoded.includes('SECRET_DEMOTED_323') &&
          !s2Decoded.includes('SECRET_STICKY_301_POST_ROT') &&
          !s2Decoded.includes('SECRET_BLK_POST_ROT') &&
          !s2Decoded.includes('SECRET_EVICT_POST_ROT') &&
          s2Decoded.includes('INPUT_IDS_CLEARED_OK') &&
          s2Decoded.includes('SELECT_IDS_CLEARED_OK') &&
          s2Decoded.includes('CHILDREN_MAP_CLEARED_OK') &&
          s2Decoded.includes('PARENT_MAP_CLEARED_OK') &&
          freshDecoded.includes('FRESH_START_OPEN_301') &&
          !ttDecoded.includes('SEC_NOATTR') &&
          !ttDecoded.includes('SEC_NULLOLD') &&
          !ttDecoded.includes('SEC_NULLNEW') &&
          ttDecoded.includes('OPEN_CHK_343')
      } finally {
        gObj.MutationObserver = origMo
        gObj.document = origDoc
      }

      // W8: W7-1 sync takeRecords() (#onEmit + #liveMatcher.isMaskedInput), W7-2 open ShadowRoot (pre-existing, nested, dynamic attachShadow, added isShadowHost, LIFO restore, 3rd-party wrapper guard), W7-CHAL1-03 exception safety & fail-cleanup
      let w8TakeRecordsShadowAndSafetyOk = false
      const gW8 = globalThis as { MutationObserver?: unknown; document?: unknown; Element?: unknown }
      const origMoW8 = gW8.MutationObserver
      const origDocW8 = gW8.document
      const origElemW8 = gW8.Element
      try {
        // (1) Pre-existing + nested open ShadowRoot, deduplication, dynamic attachShadow + LIFO stop order, sync takeRecords() in #onEmit & re-entrant #liveMatcher.isMaskedInput, added isShadowHost, throwing takeRecords/qsa/observe
        const observedTargets: unknown[] = []
        let qsaSelectorOk = true
        let qsaReceiverOk = true
        let activeObservers = 0
        let takeRecordsCalls = 0
        let throwOnTakeRecords = false
        let failObserveTarget: unknown
        let pendingRecords: Array<{ readonly target: unknown; readonly oldValue: string | null }> = []

        const srNested = {
          kind: 'srNested',
          querySelectorAll() {
            throw new Error('QSA_NESTED_THROW')
          },
        }
        const srPre: {
          readonly kind: string
          querySelectorAll(sel: string): Iterable<unknown>
        } = {
          kind: 'srPre',
          querySelectorAll(sel: string) {
            if (sel !== '*') qsaSelectorOk = false
            if (this !== srPre) qsaReceiverOk = false
            return [{ shadowRoot: srNested }]
          },
        }
        const srBadObs = {
          kind: 'srBadObs',
          qsaCalled: false,
          querySelectorAll() {
            this.qsaCalled = true
            return []
          },
        }
        failObserveTarget = srBadObs
        const docW8: {
          readonly nodeType: number
          querySelectorAll(sel: string): Iterable<unknown>
        } = {
          nodeType: 9,
          querySelectorAll(sel: string) {
            if (sel !== '*') qsaSelectorOk = false
            if (this !== docW8) qsaReceiverOk = false
            return [null, { shadowRoot: null }, { shadowRoot: 42 }, { shadowRoot: srPre }, { shadowRoot: srPre }, { shadowRoot: srBadObs }]
          },
        }
        const srDyn = { kind: 'srDyn' }
        const srAdded = { kind: 'srAdded' }
        const srNotHost = { kind: 'srNotHost' }
        let origAttachRecv: unknown
        let origAttachInit: unknown
        let attachReturn: unknown = srDyn
        const origAttachShadow = function (this: unknown, init: unknown): unknown {
          origAttachRecv = this
          origAttachInit = init
          return attachReturn
        }
        const fakeProto: { attachShadow?: (init: unknown) => unknown } = { attachShadow: origAttachShadow }
        gW8.Element = { prototype: fakeProto }
        gW8.document = docW8
        gW8.MutationObserver = class {
          #active = false
          constructor(_cb: (recs: ReadonlyArray<{ readonly target: unknown; readonly oldValue: string | null }>) => void) {}
          observe(target: unknown) {
            if (target === failObserveTarget) throw new TypeError('NOT_A_NODE')
            observedTargets.push(target)
            if (!this.#active) {
              this.#active = true
              activeObservers++
            }
          }
          takeRecords() {
            takeRecordsCalls++
            if (throwOnTakeRecords) throw new Error('TAKE_FAIL')
            const out = pendingRecords
            pendingRecords = []
            return out
          }
          disconnect() {
            if (this.#active) {
              this.#active = false
              activeObservers--
            }
          }
        }

        const w8SyncNodeOnEmit = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }
        const w8SyncNodeReentrant = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }
        const w8OpenNode = { tagName: 'INPUT', isConnected: true, getAttribute: () => 'text', closest: () => null }
        const w8Nodes = new Map<number, unknown>([
          [501, w8SyncNodeOnEmit],
          [502, w8SyncNodeReentrant],
          [503, w8OpenNode],
          [510, { shadowRoot: srNotHost }],
          [511, null],
          [512, { shadowRoot: srAdded }],
        ])
        let w8Emit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
        let rrwebSavedAttach: ((init: unknown) => unknown) | undefined
        const w8Clock = new FakeClock(5_000)
        const w8Ctrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start(o) {
              w8Emit = o.emit
              // Simulate @rrweb/record wrapping Element.prototype.attachShadow AFTER #observeInputTypes
              rrwebSavedAttach = fakeProto.attachShadow
              fakeProto.attachShadow = function (this: unknown, init: unknown) {
                return rrwebSavedAttach?.call(this, init)
              }
              return () => {
                // Simulate @rrweb/record restoring its saved wrapper BEFORE #disconnectTypeObserver
                fakeProto.attachShadow = rrwebSavedAttach
              }
            },
            takeFullSnapshot() {},
            getNode: (id) => w8Nodes.get(id),
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(8),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })

        let reentrantInjected = false
        w8Ctrl.start(ctx1, {
          maskAllInputs: false,
          maskInputOptions: { text: false, email: true },
          maskTextFn: (txt) => {
            if (!reentrantInjected && txt === 'TRIGGER_REENTRANT') {
              reentrantInjected = true
              // Simulate DOM type mutation occurring mid-sanitization (kills removing #flushTypeObserver in isMaskedInput!)
              pendingRecords.push({ target: w8SyncNodeReentrant, oldValue: 'password' })
            }
            return '***'
          },
          flushIntervalMs: 0,
        })

        // Verify pre-existing + nested observed once, failed target not added to observedTypeRoots & skipped qsa
        const preCount = observedTargets.length
        const badObsQsaSkipped = srBadObs.qsaCalled === false
        // Allow srBadObs to succeed if observed later via attachShadow (proves failed observe didn't poison observedTypeRoots)
        failObserveTarget = undefined
        attachReturn = srBadObs
        const hostBad = { id: 'hostBad' }
        const retBad = fakeProto.attachShadow!.call(hostBad, { mode: 'open' })
        // Dynamic attachShadow returning srDyn twice (second call deduped) + returning null
        attachReturn = srDyn
        const hostDyn = { id: 'hostDyn' }
        const retDyn1 = fakeProto.attachShadow!.call(hostDyn, { mode: 'open' })
        const retDyn2 = fakeProto.attachShadow!.call(hostDyn, { mode: 'open' })
        attachReturn = null
        const retNull = fakeProto.attachShadow!.call(hostDyn, { mode: 'closed' })
        const dynAttachOk =
          retBad === srBadObs &&
          retDyn1 === srDyn &&
          retDyn2 === srDyn &&
          retNull === null &&
          origAttachRecv === hostDyn &&
          (origAttachInit as { mode?: string }).mode === 'closed' &&
          observedTargets.filter((t) => t === srDyn).length === 1 &&
          observedTargets.filter((t) => t === srBadObs).length === 1

        // (a) Sync takeRecords() in #onEmit BEFORE any isMaskedInput call (type:4 Meta event!)
        const takesBeforeMeta = takeRecordsCalls
        pendingRecords.push({ target: w8SyncNodeOnEmit, oldValue: 'hidden' })
        w8Emit?.({ type: 4, timestamp: 5_005, data: { source: 0, adds: [{ node: { id: 512, isShadowHost: true } }] } })
        const metaFlushedOnEmit = takeRecordsCalls === takesBeforeMeta + 1 && pendingRecords.length === 0
        // Prove type:4 did NOT observe srAdded (kills mutating event.type !== 3!)
        const notObsOnType4 = !observedTargets.includes(srAdded)

        // (b) #observeAddedShadowRoots edge cases: data null/primitive, source!==0, adds non-array, null add, isShadowHost:false, non-num id, null host, real host
        w8Emit?.({ type: 3, timestamp: 5_006, data: null })
        w8Emit?.({ type: 3, timestamp: 5_007, data: 'str' })
        w8Emit?.({ type: 3, timestamp: 5_008, data: { source: 2, adds: [{ node: { id: 512, isShadowHost: true } }] } })
        const notObsOnSrc2 = !observedTargets.includes(srAdded)
        w8Emit?.({ type: 3, timestamp: 5_009, data: { source: 0, adds: 'bad' } })
        w8Emit?.({
          type: 3,
          timestamp: 5_010,
          data: {
            source: 0,
            adds: [
              null,
              { node: { id: 510, type: 2, tagName: 'div', isShadowHost: false } },
              { node: { id: 'bad', type: 2, tagName: 'div', isShadowHost: true } },
              { node: { id: 511, type: 2, tagName: 'div', isShadowHost: true } },
              { node: { id: 512, type: 2, tagName: 'div', isShadowHost: true } },
            ],
          },
        })
        const addedShadowOk =
          notObsOnType4 &&
          notObsOnSrc2 &&
          !observedTargets.includes(srNotHost) &&
          observedTargets.includes(srAdded)

        // (c) Re-entrant #flushTypeObserver inside #liveMatcher.isMaskedInput + sync onEmit node + open node
        w8Emit?.({
          type: 2,
          timestamp: 5_020,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 520, type: 2, tagName: 'div', attributes: { class: 'ratata-mask' }, childNodes: [{ id: 521, type: 3, textContent: 'TRIGGER_REENTRANT' }] },
                { id: 501, type: 2, tagName: 'input', attributes: { type: 'text', value: 'SECRET_SYNC_ONEMIT_501' } },
                { id: 502, type: 2, tagName: 'input', attributes: { type: 'text', value: 'SECRET_SYNC_REENTRANT_502' } },
                { id: 503, type: 2, tagName: 'input', attributes: { type: 'text', value: 'OPEN_W8_503' } },
              ],
            },
          },
        })
        // Throwing takeRecords() must NOT crash #onEmit
        throwOnTakeRecords = true
        w8Emit?.({ type: 3, timestamp: 5_025, data: { source: 5, id: 503, text: 'OPEN_AFTER_TAKE_THROW' } })
        throwOnTakeRecords = false

        const w8Decoded = w8Ctrl
          .flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
          .map((f) => {
            const d = decodeChunk(f)
            return d.payload.kind === 'web_rrweb_ndjson' ? d.payload.data.join('\n') : ''
          })
          .join('\n')
        await w8Ctrl.stop()
        // LIFO restore MUST restore exact origAttachShadow and disconnect observer!
        const lifoRestoredOk = fakeProto.attachShadow === origAttachShadow && activeObservers === 0

        // (2) 3rd-party attachShadow wrapper on top -> stop() preserves 3rd-party wrapper & calling our inactive wrapper after stop() does NOT re-observe
        const thirdPartyCtrl = new WebReplayController({
          context: ctx1,
          recorder: { start: () => () => {}, takeFullSnapshot() {} },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(9),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        thirdPartyCtrl.start(ctx1, { flushIntervalMs: 0 })
        const wrappedByUs = fakeProto.attachShadow!
        const thirdPartyWrapper = function (this: unknown, init: unknown) {
          return wrappedByUs.call(this, init)
        }
        fakeProto.attachShadow = thirdPartyWrapper
        await thirdPartyCtrl.stop()
        const thirdPartyKept = fakeProto.attachShadow === thirdPartyWrapper
        const obsLenBeforePostStop = observedTargets.length
        attachReturn = { kind: 'srAfterStop' }
        const postStopRet = thirdPartyWrapper.call(hostDyn, { mode: 'open' })
        const postStopNoObserve =
          postStopRet === attachReturn && observedTargets.length === obsLenBeforePostStop
        fakeProto.attachShadow = origAttachShadow

        // (3) W7-CHAL1-03: Throwing recorder.start() disconnects observer & restores attachShadow (0 leaked observers)
        const failStartCtrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start() {
              throw new Error('RECORDER_START_FAIL')
            },
            takeFullSnapshot() {},
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(10),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        let recStartThrew = false
        try {
          failStartCtrl.start(ctx1, { flushIntervalMs: 0 })
        } catch (err) {
          recStartThrew = err instanceof Error && err.message === 'RECORDER_START_FAIL'
        }
        const failStartCleanOk =
          recStartThrew &&
          !failStartCtrl.isActive() &&
          activeObservers === 0 &&
          fakeProto.attachShadow === origAttachShadow

        // (4) W7-CHAL1-03: Throwing stopFn() STILL disconnects observer & restores attachShadow via finally
        const throwStopCtrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start: () => () => {
              throw new Error('STOP_FN_FAIL')
            },
            takeFullSnapshot() {},
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(11),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        throwStopCtrl.start(ctx1, { flushIntervalMs: 0 })
        let stopFnThrew = false
        try {
          await throwStopCtrl.stop()
        } catch (err) {
          stopFnThrew = err instanceof Error && err.message === 'STOP_FN_FAIL'
        }
        const throwStopCleanOk =
          stopFnThrew && activeObservers === 0 && fakeProto.attachShadow === origAttachShadow

        // (5) W7-CHAL1-03: Throwing MutationObserver constructor + frozen Element.prototype + throwing disconnect/restore
        gW8.MutationObserver = class {
          constructor() {
            throw new Error('HOSTILE_MO_CTOR')
          }
        }
        const hostileMoCtrl = new WebReplayController({
          context: ctx1,
          recorder: { start: () => () => {}, takeFullSnapshot() {} },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(12),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        hostileMoCtrl.start(ctx1, { flushIntervalMs: 0 })
        const hostileMoActive = hostileMoCtrl.isActive()
        await hostileMoCtrl.stop()

        // Frozen Element.prototype + throwing disconnect() & throwing restore setter
        const frozenProto = Object.freeze({ attachShadow: origAttachShadow })
        gW8.Element = { prototype: frozenProto }
        gW8.MutationObserver = class {
          observe() {}
          disconnect() {
            throw new Error('DISCONNECT_THROW')
          }
        }
        const frozenCtrl = new WebReplayController({
          context: ctx1,
          recorder: { start: () => () => {}, takeFullSnapshot() {} },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(13),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        frozenCtrl.start(ctx1, { flushIntervalMs: 0 })
        const frozenActive = frozenCtrl.isActive()
        await frozenCtrl.stop()

        // Throwing restore setter on stop() + non-function attachShadow
        let curAttach: unknown = origAttachShadow
        let failRestoreSet = false
        const setterProto = {}
        Object.defineProperty(setterProto, 'attachShadow', {
          get: () => curAttach,
          set: (v: unknown) => {
            if (failRestoreSet) throw new Error('RESTORE_SET_THROW')
            curAttach = v
          },
          configurable: true,
        })
        gW8.Element = { prototype: setterProto }
        const restoreThrowCtrl = new WebReplayController({
          context: ctx1,
          recorder: { start: () => () => {}, takeFullSnapshot() {} },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(14),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        restoreThrowCtrl.start(ctx1, { flushIntervalMs: 0 })
        failRestoreSet = true
        await restoreThrowCtrl.stop()
        const restoreThrowClean = !restoreThrowCtrl.isActive()

        // Element without prototype / non-function attachShadow + controller without getNode emitting source:0 adds
        const nonFnProto: { attachShadow: unknown } = { attachShadow: 'not-a-fn' }
        gW8.Element = { prototype: nonFnProto }
        let noGetNodeEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
        const noGetNodeCtrl = new WebReplayController({
          context: ctx1,
          recorder: {
            start(o) {
              noGetNodeEmit = o.emit
              return () => {}
            },
            takeFullSnapshot() {},
          },
          transport: new ReplayIngestTransport({
            apiKey: ctx1.apiKey,
            host: ctx1.host,
            clock: w8Clock,
            rng: new SeededRng(15),
            online: false,
          }),
          clock: w8Clock,
          viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        })
        noGetNodeCtrl.start(ctx1, { flushIntervalMs: 0 })
        const nonFnAttachUntouched = nonFnProto.attachShadow === 'not-a-fn'
        noGetNodeEmit?.({ type: 3, timestamp: 5_030, data: { source: 0, adds: [{ node: { id: 1, isShadowHost: true } }] } })
        await noGetNodeCtrl.stop()

        w8TakeRecordsShadowAndSafetyOk =
          qsaSelectorOk &&
          qsaReceiverOk &&
          preCount === 3 &&
          observedTargets[0] === docW8 &&
          observedTargets[1] === srPre &&
          observedTargets[2] === srNested &&
          badObsQsaSkipped &&
          dynAttachOk &&
          metaFlushedOnEmit &&
          addedShadowOk &&
          !w8Decoded.includes('SECRET_SYNC_ONEMIT_501') &&
          !w8Decoded.includes('SECRET_SYNC_REENTRANT_502') &&
          w8Decoded.includes('OPEN_W8_503') &&
          w8Decoded.includes('OPEN_AFTER_TAKE_THROW') &&
          lifoRestoredOk &&
          thirdPartyKept &&
          postStopNoObserve &&
          failStartCleanOk &&
          throwStopCleanOk &&
          hostileMoActive &&
          frozenActive &&
          restoreThrowClean &&
          nonFnAttachUntouched
      } finally {
        gW8.MutationObserver = origMoW8
        gW8.document = origDocW8
        gW8.Element = origElemW8
      }

      // W10: W9-CHAL1-01 monotonic per-(session_id, window_id) chunkSeq (local + chunkSeqStore + clamping + rotateSession + out-of-order guard) & W9-CHAL2-01 flush()+shutdown()
      // (a) Direct monotonic restart without chunkSeqStore (including sync unload and distinct session/window pairs)
      const seqNoStoreClock = new FakeClock(6_000)
      const seqNoStoreSeqs: number[] = []
      let seqNoStoreEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      const seqNoStoreCtrl = new WebReplayController({
        recorder: {
          start(o) {
            seqNoStoreEmit = o.emit
            return () => {
              seqNoStoreEmit = undefined
            }
          },
          takeFullSnapshot() {},
        },
        transport: new ReplayIngestTransport({
          clock: seqNoStoreClock,
          rng: new SeededRng(20),
          requestTimeoutMs: 0,
          fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
        }),
        clock: seqNoStoreClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        asyncEncodeOptions: { compressionStreamCtor: null },
        onChunkEncoded: (c) => seqNoStoreSeqs.push(c.chunkSeq),
      })
      seqNoStoreCtrl.start(ctx1, { flushIntervalMs: 0 })
      seqNoStoreEmit?.({ type: 3, timestamp: 6_001, data: { r: 0 } })
      await seqNoStoreCtrl.stop()
      seqNoStoreCtrl.start(ctx1, { flushIntervalMs: 0 })
      seqNoStoreEmit?.({ type: 3, timestamp: 6_002, data: { r: 1 } })
      await seqNoStoreCtrl.stop()
      seqNoStoreCtrl.start(ctx1, { flushIntervalMs: 0 })
      seqNoStoreEmit?.({ type: 3, timestamp: 6_003, data: { r: 2 } })
      const unload2 = seqNoStoreCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 10_000 })
      await seqNoStoreCtrl.stop()
      seqNoStoreCtrl.start(ctx1, { flushIntervalMs: 0 })
      seqNoStoreEmit?.({ type: 3, timestamp: 6_004, data: { r: 3 } })
      await seqNoStoreCtrl.stop()
      // Distinct (sess1, win2) and (sess2, win1) MUST still start at 0!
      seqNoStoreCtrl.start({ ...ctx1, windowId: ctx2.windowId }, { flushIntervalMs: 0 })
      seqNoStoreEmit?.({ type: 3, timestamp: 6_005, data: { r: 4 } })
      await seqNoStoreCtrl.stop()
      seqNoStoreCtrl.start({ ...ctx1, sessionId: ctx2.sessionId }, { flushIntervalMs: 0 })
      seqNoStoreEmit?.({ type: 3, timestamp: 6_006, data: { r: 5 } })
      await seqNoStoreCtrl.shutdown()
      const noStoreMonotonicOk =
        unload2.length === 1 &&
        decodeChunk(unload2[0]!).header.chunk_seq === 2 &&
        seqNoStoreSeqs.join(',') === '0,1,2,3,0,0'

      // (b) chunkSeqStore integration, clamping, Math.max over smaller/NaN/Inf store, max u32 cap, and updateSessionContext rotation
      const storeClock = new FakeClock(7_000)
      const storeAdvCalls: Array<{ sid: string; wid: string; next: number; apiKey: string }> = []
      const storeGetCalls: Array<{ sid: string; wid: string; apiKey: string }> = []
      const storeChunks: EncodedWebChunk[] = []
      let storeReturnFn: (sid: string, wid: string, apiKey: string) => number = () => 5
      const mockSeqStore: ReplayChunkSeqStore = {
        getNextSeq(sid, wid, apiKey) {
          storeGetCalls.push({ sid, wid, apiKey })
          return storeReturnFn(sid, wid, apiKey)
        },
        advanceSeq(sid, wid, next, apiKey) {
          storeAdvCalls.push({ sid, wid, next, apiKey })
        },
      }
      let storeEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      const storeCtrl = new WebReplayController({
        recorder: {
          start(o) {
            storeEmit = o.emit
            return () => {
              storeEmit = undefined
            }
          },
          takeFullSnapshot() {},
        },
        transport: new ReplayIngestTransport({
          clock: storeClock,
          rng: new SeededRng(21),
          requestTimeoutMs: 0,
          fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
        }),
        clock: storeClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        asyncEncodeOptions: { compressionStreamCtor: null },
        chunkSeqStore: mockSeqStore,
        onChunkEncoded: (c) => storeChunks.push(c),
      })
      storeCtrl.start(ctx1, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_001, data: { s: 5 } })
      await storeCtrl.stop()
      // Smaller store value (1) than local (6) -> stays 6
      storeReturnFn = () => 1
      storeCtrl.start(ctx1, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_002, data: { s: 6 } })
      await storeCtrl.stop()
      // Hostile NaN store value when local is 7 -> clampU32(NaN)=0, Math.max(7,0)=7!
      storeReturnFn = () => Number.NaN
      storeCtrl.start(ctx1, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_003, data: { s: 7 } })
      await storeCtrl.stop()
      // Hostile Infinity store value when local is 8 -> stays 8
      storeReturnFn = () => Number.POSITIVE_INFINITY
      storeCtrl.start(ctx1, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_004, data: { s: 8 } })
      await storeCtrl.stop()
      // Fresh contexts with hostile -10, 4.9, and 0xffff_ffff (advanceSeq MUST clamp 0xffff_ffff+1 -> 0xffff_ffff!)
      const ctxNeg: ReplaySessionContext = { ...ctx1, sessionId: '0195b000-0000-7000-8000-000000000021' }
      const ctxFrac: ReplaySessionContext = { ...ctx1, sessionId: '0195b000-0000-7000-8000-000000000022' }
      const ctxMax: ReplaySessionContext = { ...ctx1, sessionId: '0195b000-0000-7000-8000-000000000023' }
      storeReturnFn = () => -10
      storeCtrl.start(ctxNeg, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_005, data: { s: 0 } })
      await storeCtrl.stop()
      storeReturnFn = () => 4.9
      storeCtrl.start(ctxFrac, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_006, data: { s: 4 } })
      await storeCtrl.stop()
      storeReturnFn = () => 0xffff_ffff
      storeCtrl.start(ctxMax, { flushIntervalMs: 0 })
      storeEmit?.({ type: 3, timestamp: 7_007, data: { s: 'max' } })
      await storeCtrl.stop()
      // updateSessionContext(ctx2) reads store=3, then rotating back to ctx1 resumes local watermark=9!
      storeReturnFn = (sid) => (sid === ctx2.sessionId ? 3 : 0)
      storeCtrl.start(ctx1, { flushIntervalMs: 0 })
      storeCtrl.updateSessionContext(ctx2)
      storeEmit?.({ type: 3, timestamp: 7_008, data: { s: 'ctx2_3' } })
      storeCtrl.updateSessionContext(ctx1)
      storeEmit?.({ type: 3, timestamp: 7_009, data: { s: 'ctx1_9' } })
      await storeCtrl.shutdown()
      const maxAdvCall = storeAdvCalls.find((a) => a.sid === ctxMax.sessionId)
      const firstAdvCall = storeAdvCalls[0]
      const storeIntegrationOk =
        storeGetCalls[0]?.apiKey === ctx1.apiKey &&
        firstAdvCall?.sid === ctx1.sessionId &&
        firstAdvCall?.wid === ctx1.windowId &&
        firstAdvCall?.next === 6 &&
        firstAdvCall?.apiKey === ctx1.apiKey &&
        maxAdvCall?.next === 0xffff_ffff &&
        storeChunks.map((c) => c.chunkSeq).join(',') === `5,6,7,8,0,4,${0xffff_ffff},3,9`

      // (c) Out-of-order async drain completion after rotating ctx1 -> ctx2 -> ctx1 MUST NOT regress #seqBySession from 2 back to 1!
      const oooClock = new FakeClock(8_000)
      const oooSeqs: number[] = []
      let oooEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      let relOoo!: () => void
      const oooGate = new Promise<void>((r) => {
        relOoo = r
      })
      let oooSuspend = true
      const oooCtrl = new WebReplayController({
        recorder: {
          start(o) {
            oooEmit = o.emit
            return () => {
              oooEmit = undefined
            }
          },
          takeFullSnapshot() {},
        },
        transport: new ReplayIngestTransport({
          clock: oooClock,
          rng: new SeededRng(22),
          requestTimeoutMs: 0,
          fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
        }),
        clock: oooClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        asyncEncodeOptions: {
          asyncGzipCompressor: async (raw) => {
            if (oooSuspend) {
              oooSuspend = false
              await oooGate
            }
            return gzipSync(raw)
          },
        },
        onChunkEncoded: (c) => oooSeqs.push(c.chunkSeq),
      })
      oooCtrl.start(ctx1, { flushIntervalMs: 0, maxEventsPerChunk: 2 })
      oooEmit?.({ type: 3, timestamp: 8_001, data: { o: 1 } })
      oooEmit?.({ type: 3, timestamp: 8_002, data: { o: 2 } }) // kicks off suspended async drain (seq=0)
      await Promise.resolve()
      oooCtrl.updateSessionContext(ctx2) // rotates away so suspended drain is NOT cancelled
      oooCtrl.updateSessionContext(ctx1) // rotates back to ctx1 while async drain still suspended
      oooEmit?.({ type: 3, timestamp: 8_003, data: { o: 3 } })
      oooCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 10_000 }) // emits seq=0 -> watermark=1
      oooEmit?.({ type: 3, timestamp: 8_004, data: { o: 4 } })
      oooCtrl.flushSyncForUnload({ isFinal: false, maxBytes: 10_000 }) // emits seq=1 -> watermark=2
      relOoo() // suspended drain completes with seq=0 (nextSeq=1) -> Math.max(2, 1) keeps 2!
      await oooCtrl.stop()
      oooCtrl.start(ctx1, { flushIntervalMs: 0 })
      oooEmit?.({ type: 3, timestamp: 8_005, data: { o: 5 } })
      await oooCtrl.shutdown()
      const oooNoRegressOk = oooSeqs[oooSeqs.length - 1] === 2

      // (d) W9-CHAL2-01 unmocked controller regression: flush() + emit + shutdown() delivers BOTH chunks (seq:0 is_final:false AND seq:1 is_final:true) with 0 stranded!
      const raceUnmockClock = new FakeClock(9_000)
      const raceUnmockUploaded: Uint8Array[] = []
      let raceUnmockEmit: ((ev: { readonly type: number; readonly timestamp: number; readonly data: unknown }) => void) | undefined
      const raceUnmockTr = new ReplayIngestTransport({
        clock: raceUnmockClock,
        rng: new SeededRng(23),
        requestTimeoutMs: 0,
        fetchFn: async (_url, init) => {
          if (init.body instanceof Uint8Array) raceUnmockUploaded.push(new Uint8Array(init.body))
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      const raceUnmockCtrl = new WebReplayController({
        recorder: {
          start(o) {
            raceUnmockEmit = o.emit
            return () => {
              raceUnmockEmit = undefined
            }
          },
          takeFullSnapshot() {},
        },
        transport: raceUnmockTr,
        clock: raceUnmockClock,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
        asyncEncodeOptions: { compressionStreamCtor: null },
      })
      raceUnmockCtrl.start(ctx1, { flushIntervalMs: 0 })
      raceUnmockEmit?.({ type: 2, timestamp: 9_001, data: { node: { type: 0, childNodes: [] } } })
      const pRaceFlush = raceUnmockCtrl.flush()
      raceUnmockEmit?.({ type: 3, timestamp: 9_002, data: { finalClick: true } })
      const pRaceShut = raceUnmockCtrl.shutdown()
      await Promise.all([pRaceFlush, pRaceShut])
      const raceUnmockDec = raceUnmockUploaded.map((b) => decodeChunk(b).header)
      const flushShutdownRaceOk =
        raceUnmockTr.queuedChunks === 0 &&
        raceUnmockDec.length === 2 &&
        raceUnmockDec[0]!.chunk_seq === 0 &&
        raceUnmockDec[0]!.is_final === false &&
        raceUnmockDec[1]!.chunk_seq === 1 &&
        raceUnmockDec[1]!.is_final === true

      const w10SeqAndFlushRaceOk =
        noStoreMonotonicOk && storeIntegrationOk && oooNoRegressOk && flushShutdownRaceOk

      const edgeMap = {
        constPinnedOk,
        idleStatusOk,
        activeStatusOk,
        startDedupOk,
        zeroIntervalTimerOk,
        checkoutIsNotFinalOk,
        checkoutPreFlushedOk,
        unloadFinalOk,
        syncPreCheckoutImmediateOk,
        rrErrReported,
        timerClearedAfterShutdown,
        transportDisposedOk,
        startNoOptsOk,
        stopDrainedFinalAndUnpaused,
        negIntervalUsedDefault,
        countAndMaskPolicyOk,
        byteThresholdAutoFlushed,
        sameCtxNoSnap,
        winOnlyRotated,
        sanitizeStateResetOk,
        flushUnpausedTransport,
        emptyTickNoUpload,
        secondTickUploaded,
        sameResetPreservedSeq,
        sameCtxClearedPause,
        idleRolloverDrainedOldSync,
        checkoutPairSingleChunkOk,
        offlineHeldBack,
        onlineFlushed,
        dropErrorReported,
        unloadCallbackOk,
        stoppedCtxNoSnap,
        restartClearedPauseOk,
        asyncStopOrderOk,
        asyncResetOrderOk,
        asyncIdleRolloverOk,
        asyncCheckoutOrderOk,
        infIntervalUsedDefault,
        multiUnloadFinalOk,
        liveNodeMatcherOk,
        w7RotationAndObserverOk,
        w8TakeRecordsShadowAndSafetyOk,
        w10SeqAndFlushRaceOk,
        encodedCallbackCountOk: encodedCallbacks.length >= uploadedFrames.length,
      }
      const failedEdges = Object.entries(edgeMap)
        .filter(([, ok]) => !ok)
        .map(([k]) => k)

      observe('result', {
        allUploadedValidRtrp,
        oldSessionMarkedFinalOnReset,
        newSessionTookSnapshot,
        stoppedClean,
        edgeContractsOk: failedEdges.length === 0 ? true : failedEdges,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'replay controller lifecycle invariants', crash, undefined) ?? pass
    return differs('result', 'replay controller lifecycle invariants', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects missing final flag on identity reset',
      law: 'replay controller lifecycle invariants',
      history: { constructed: 'emit-periodic-checkout-reset-unload-stop' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), oldSessionMarkedFinalOnReset: false } }
            : o,
        ),
    },
  ],
})
