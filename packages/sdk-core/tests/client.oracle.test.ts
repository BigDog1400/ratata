import fc from 'fast-check'
import { vi } from 'vitest'
import {
  differs,
  oracleProperty,
  pass,
  scheduleFrom,
  useOracleClock,
  type Observation,
} from '@tanstack/oracles'
import { createRatataClient, RatataClient } from '../src/client.js'
import { MAX_ISO_TIMESTAMP_MS, MIN_ISO_TIMESTAMP_MS, resolveClock } from '../src/clock.js'
import { getStorageKeys, MemoryStorageAdapter } from '../src/storage.js'
import type {
  FlagsEvaluateRequest,
  FlagsEvaluateResponse,
  FlagValue,
  GlobalRuntimeEnv,
  IngestBatch,
  IngestEvent,
  JsonValue,
  PropertyMap,
  RatataSdkError,
  ReplayController,
  ReplaySessionContext,
  StorageAdapter,
  Transport,
  TransportFlagsResult,
} from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

class SubclassedClient extends RatataClient {
  protected override getEventContextProperties(): PropertyMap {
    return { from_subclass: 'sub', precedence_key: 'subclass' }
  }
  getBaseContextForCheck(): PropertyMap {
    return super.getEventContextProperties()
  }
}

function makeRng(): { nextFloat: () => number; fillBytes: (t: Uint8Array) => void } {
  let n = 1
  return {
    nextFloat: () => 0.5,
    fillBytes: (t: Uint8Array) => {
      for (let i = 0; i < t.length; i++) t[i] = (n++ * 37) & 0xff
    },
  }
}

// ---------------------------------------------------------------------------
// 1. Full 15-method RatataClient contract, property precedence, replay reset, hydration
// ---------------------------------------------------------------------------

interface ClientScenarioHistory {
  readonly hydrationMode: 'sync' | 'async-get' | 'storage-ready' | 'memory'
  readonly resetDeviceId: boolean
  readonly resetBoolShorthand: boolean
  readonly replayFlushMode: 'sync' | 'async' | 'sync-throw' | 'async-reject'
  readonly flagFail: boolean
  readonly onlineOnInit: boolean
  readonly choices: ReadonlyArray<number>
}

const clientScenarioArb: fc.Arbitrary<ClientScenarioHistory> = fc.record({
  hydrationMode: fc.constantFrom(
    'sync' as const,
    'async-get' as const,
    'storage-ready' as const,
    'memory' as const,
  ),
  resetDeviceId: fc.boolean(),
  resetBoolShorthand: fc.boolean(),
  replayFlushMode: fc.constantFrom(
    'sync' as const,
    'async' as const,
    'sync-throw' as const,
    'async-reject' as const,
  ),
  flagFail: fc.boolean(),
  onlineOnInit: fc.boolean(),
  choices: fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 6 }),
})

oracleProperty({
  id: 'client-15-methods-and-reset-sequencing',
  owns: ['src/client.ts'],
  law: {
    statement:
      'RatataClient implements all 15 SDK methods with exact protocol event schemas, 6-layer property precedence, illegal distinct_id rejection, Cases A/B/C identify semantics (never linking an already-identified user), 5-group cap, flag exposure dedup, storage hydration with dirty guards, and strict reset() sequencing where flushBeforeIdentityReset observes OLD context before synchronous rotation and updateSessionContext observes NEW context after settlement.',
    authority: 'PROJECT.md §5, docs/protocol.md §2–§3, & Explorer 2/3 contracts',
    limits: 'Uses injected Transport, ReplayController, StorageAdapter, and virtual clock.',
  },
  histories: {
    arbitrary: clientScenarioArb,
    runs: 5,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'uninitialized-guarded',
      'property-precedence-verified',
      'identify-cases-abc',
      'group-max-5-enforced',
      'reset-flush-before-rotation',
      'hydration-dirty-preserved',
      'replay-lifecycle-verified',
      'periodic-flush-fired',
    ],
    constructed: [
      {
        name: 'sync-storage-and-sync-replay-reset',
        enters: [
          'uninitialized-guarded',
          'property-precedence-verified',
          'identify-cases-abc',
          'group-max-5-enforced',
          'reset-flush-before-rotation',
          'replay-lifecycle-verified',
          'periodic-flush-fired',
        ],
        build: () => ({
          hydrationMode: 'sync',
          resetDeviceId: true,
          resetBoolShorthand: false,
          replayFlushMode: 'sync',
          flagFail: false,
          onlineOnInit: true,
          choices: [0, 0, 0],
        }),
      },
      {
        name: 'storage-ready-hydration-and-async-replay-reset',
        enters: ['hydration-dirty-preserved', 'reset-flush-before-rotation'],
        build: () => ({
          hydrationMode: 'storage-ready',
          resetDeviceId: false,
          resetBoolShorthand: true,
          replayFlushMode: 'async',
          flagFail: false,
          onlineOnInit: false,
          choices: [0, 1, 0],
        }),
      },
      {
        name: 'async-get-hydration-and-throwing-replay',
        enters: ['hydration-dirty-preserved', 'replay-lifecycle-verified'],
        build: () => ({
          hydrationMode: 'async-get',
          resetDeviceId: false,
          resetBoolShorthand: false,
          replayFlushMode: 'sync-throw',
          flagFail: true,
          onlineOnInit: true,
          choices: [0, 0],
        }),
      },
      {
        name: 'memory-mode-and-async-reject-replay',
        enters: ['reset-flush-before-rotation'],
        build: () => ({
          hydrationMode: 'memory',
          resetDeviceId: true,
          resetBoolShorthand: true,
          replayFlushMode: 'async-reject',
          flagFail: false,
          onlineOnInit: true,
          choices: [1, 0],
        }),
      },
    ],
  },
  model: () => ({
    emptyKeyThrows: true,
    uninitErrors: true,
    precedenceOk: true,
    screenOk: true,
    identifyOk: true,
    groupOk: true,
    registerOk: true,
    flagsOk: true,
    resetSequencingOk: true,
    deviceRotatedMatches: true,
    replayOk: true,
    hydrationOk: true,
    periodicFlushOk: true,
    shutdownOk: true,
  }),
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 400 })
    const scheduler = scheduleFrom(h.choices)
    let client: RatataClient | undefined

    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()
      let clearCalls = 0
      const clock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => baseClock.setTimeout(fn, ms),
        clearTimeout: (handle: unknown) => {
          clearCalls += 1
          baseClock.clearTimeout(handle)
        },
      }
      const errors: RatataSdkError[] = []

      // 0. Uninitialized guards + empty apiKey throw + exact not_initialized error counts
      const uninit = createRatataClient()
      let emptyKeyThrows = false
      try {
        uninit.init('   ')
      } catch (e) {
        emptyKeyThrows = e instanceof RangeError
      }
      const uninitResetP = uninit.reset()
      const uninitReadyP = uninit.ready()
      const uninitStatus = uninit.getReplayStatus()
      const uninitErrors =
        uninit.isInitialized() === false &&
        uninit.getDistinctId() === '' &&
        uninit.getSessionId() === '' &&
        uninit.getWindowId() === '' &&
        uninit.getDeviceId() === '' &&
        uninit.getIdentityEpoch() === 0 &&
        uninit.getQueueSize() === 0 &&
        uninit.peekPendingEvents().length === 0 &&
        uninit.ackPendingEvents([1]) === 0 &&
        uninit.flushSync(() => true) === 0 &&
        uninit.capture('x') === undefined &&
        uninit.screen('home') === undefined &&
        uninit.getFeatureFlag('f') === undefined &&
        uninit.getFeatureFlagPayload('f', 'def') === 'def' &&
        uninit.isFeatureEnabled('f') === undefined &&
        uninit.isReplayActive() === false &&
        uninitStatus.state === 'unavailable' &&
        uninitStatus.active === false &&
        uninitStatus.reason === 'no_replay_controller' &&
        uninitResetP instanceof Promise &&
        uninitReadyP instanceof Promise
      uninit.identify('u1')
      uninit.setPersonProperties({ a: 1 })
      uninit.group('org', 'o1')
      uninit.register({ a: 1 })
      uninit.registerOnce({ a: 1 })
      uninit.unregister('a')
      const unsubUninit = uninit.onFeatureFlags(() => {})
      unsubUninit()
      await uninitResetP
      await uninit.flush()
      await uninit.reloadFeatureFlags()
      await uninit.startReplay()
      await uninit.stopReplay()
      uninit.setOnline(false)
      await uninit.shutdown()
      observe('reach', 'uninitialized-guarded')

      // 1. Storage setup for hydration mode
      const keys = getStorageKeys('ratata', 'pk_live')
      const persistedState = JSON.stringify({
        distinctId: 'persisted_user',
        anonDistinctId: 'persisted_anon',
        isIdentified: true,
        deviceId: 'persisted_dev',
        groups: { team: 'alpha' },
        superProperties: { restored_sup: 'yes' },
        session: {
          sessionId: 'persisted_sid',
          windowId: 'persisted_wid',
          startedAtMs: 1_700_000_000_000,
          lastActivityAtMs: 1_700_000_000_000,
          seq: 5,
        },
      })
      const persistedQueue = JSON.stringify([
        {
          uuid: '01941234-0000-7000-8000-000000000001',
          event: 'persisted_ev',
          distinct_id: 'persisted_user',
          timestamp: '2023-11-14T22:13:20.000Z',
          seq: 1,
          properties: {},
        },
      ])

      const backing = new MemoryStorageAdapter()
      backing.setItem(keys.stateKey, persistedState)
      backing.setItem(keys.queueKey, persistedQueue)
      let stateWrites = 0
      const trackedSet = (k: string, v: string): void => {
        if (k === keys.stateKey) stateWrites += 1
        backing.setItem(k, v)
      }

      let storage: StorageAdapter = {
        getItem: (k) => backing.getItem(k),
        setItem: trackedSet,
        removeItem: (k) => backing.removeItem(k),
      }
      if (h.hydrationMode === 'async-get') {
        storage = {
          getItem: (k) => scheduler.schedule(Promise.resolve(backing.getItem(k)), `stg ${k}`),
          setItem: trackedSet,
          removeItem: (k) => backing.removeItem(k),
        }
      } else if (h.hydrationMode === 'storage-ready') {
        storage = {
          ready: () => scheduler.schedule(Promise.resolve(), 'stg ready'),
          getItem: (k) => backing.getItem(k),
          setItem: trackedSet,
          removeItem: (k) => backing.removeItem(k),
        }
      }

      const sentBatches: IngestBatch[] = []
      const flagRequests: FlagsEvaluateRequest[] = []
      let flagCall = 0
      const flagErrObj = new Error('flag-net-err')
      const transport: Transport = {
        async sendBatch(batch: IngestBatch) {
          if (batch.batch.length === 0 || sentBatches.length >= 40) {
            client?.setOnline(false)
            return { ok: true, status: 202 }
          }
          sentBatches.push(batch)
          return { ok: true, status: 202 }
        },
        async evaluateFlags(req: FlagsEvaluateRequest) {
          flagRequests.push(req)
          flagCall += 1
          if (h.flagFail && flagCall === 1) {
            throw flagErrObj
          }
          const resp: FlagsEvaluateResponse = {
            flags: { exp_a: 'variant_1', feat_b: true, feat_off: false, who: req.distinct_id },
            payloads: { exp_a: { color: 'blue' } },
            errors_while_computing_flags: false,
            request_id: `req_${flagCall}`,
          }
          return { ok: true, status: 200, body: resp }
        },
      }

      const replayEvents: Array<{
        step: string
        ctx: ReplaySessionContext
        liveSid: string
        liveUid: string
        liveEpoch: number
      }> = []
      let replayActive = false
      let throwOnReplayStart = false
      let throwOnReplayStop = false
      const startErrObj = new Error('start-boom')
      const stopErrObj = new Error('stop-boom')
      const syncFlushErrObj = new Error('sync-flush-err')
      const asyncFlushErrObj = new Error('async-flush-err')

      const replayController: ReplayController = {
        start(ctx) {
          if (throwOnReplayStart) throw startErrObj
          replayActive = true
          replayEvents.push({
            step: 'start',
            ctx: { ...ctx },
            liveSid: client!.getSessionId(),
            liveUid: client!.getDistinctId(),
            liveEpoch: client!.getIdentityEpoch(),
          })
        },
        stop() {
          if (throwOnReplayStop) throw stopErrObj
          replayActive = false
        },
        isActive: () => replayActive,
        getStatus: () => ({ state: replayActive ? 'active' : 'stopped', active: replayActive }),
        flushBeforeIdentityReset(prevCtx: ReplaySessionContext) {
          replayEvents.push({
            step: 'flushBeforeIdentityReset',
            ctx: { ...prevCtx },
            liveSid: client!.getSessionId(),
            liveUid: client!.getDistinctId(),
            liveEpoch: client!.getIdentityEpoch(),
          })
          if (h.replayFlushMode === 'sync-throw') throw syncFlushErrObj
          if (h.replayFlushMode === 'async-reject') {
            return Promise.reject(asyncFlushErrObj)
          }
          if (h.replayFlushMode === 'async') {
            return scheduler.schedule(Promise.resolve(), 'replay flush')
          }
          return undefined
        },
        updateSessionContext(newCtx: ReplaySessionContext) {
          replayEvents.push({
            step: 'updateSessionContext',
            ctx: { ...newCtx },
            liveSid: client!.getSessionId(),
            liveUid: client!.getDistinctId(),
            liveEpoch: client!.getIdentityEpoch(),
          })
        },
      }

      client = new SubclassedClient('pk_live', {
        host: 'https://ingest.example.com/',
        flushAt: 50,
        flushIntervalMs: 5_000,
        persistence: h.hydrationMode === 'memory' ? 'memory' : 'storage',
        storage,
        transport,
        replayController,
        clock,
        rng: makeRng(),
        online: h.onlineOnInit,
        preloadFeatureFlags: true,
        defaultProperties: { from_default: 'def', precedence_key: 'default' },
        contextProvider: () => ({ from_provider: 'prov', precedence_key: 'provider' }),
        bootstrap:
          h.hydrationMode === 'sync'
            ? {
                distinctId: 'bs_user',
                isIdentified: false,
                featureFlags: { bs_flag: true },
                featureFlagPayloads: { bs_flag: { n: 1 } },
              }
            : undefined,
        onError: (e) => errors.push(e),
      })

      // Check preload behavior on init & sync bootstrap BEFORE awaiting ready()
      const isAsyncHydrate = h.hydrationMode === 'async-get' || h.hydrationMode === 'storage-ready'
      const preloadOnInitOk = isAsyncHydrate
        ? flagRequests.length === 0
        : (flagRequests.length > 0) === h.onlineOnInit
      const syncBootstrapOk =
        h.hydrationMode !== 'sync' ||
        (client.getDistinctId() === 'bs_user' &&
          client.getFeatureFlag('bs_flag', { sendEvent: false }) === true)

      if (isAsyncHydrate) {
        client.register({ pre_hydrate_sup: 'kept' })
        await scheduler.waitIdle()
      }
      const readyP = client.ready()
      await readyP

      let hydrationOk = syncBootstrapOk && preloadOnInitOk && readyP instanceof Promise
      if (isAsyncHydrate) {
        const persistedBack = JSON.parse(backing.getItem(keys.stateKey) ?? '{}') as Record<string, unknown>
        const supBack = persistedBack['superProperties'] as Record<string, unknown> | undefined
        const postHydratePreloadOk = h.onlineOnInit
          ? flagRequests.length > 0 &&
            flagRequests[0]!.distinct_id === 'persisted_user' &&
            flagRequests[0]!.groups['team'] === 'alpha'
          : flagRequests.length === 0
        hydrationOk =
          hydrationOk &&
          postHydratePreloadOk &&
          client.getDistinctId() === 'persisted_user' &&
          client.getDeviceId() === 'persisted_dev' &&
          client.getSessionId() === 'persisted_sid' &&
          client.getWindowId() === 'persisted_wid' &&
          client.getGroups()['team'] === 'alpha' &&
          client.getQueueSize() >= 1 &&
          supBack?.['pre_hydrate_sup'] === 'kept' &&
          supBack?.['restored_sup'] === 'yes'
        observe('reach', 'hydration-dirty-preserved')
      } else if (h.hydrationMode === 'memory') {
        hydrationOk = hydrationOk && stateWrites === 0
      }

      if (!h.onlineOnInit) {
        client.setOnline(true)
        await Promise.resolve()
        await Promise.resolve()
      }
      await client.reloadFeatureFlags()
      // If h.flagFail was true, verify flag_fetch_failed error had cause === flagErrObj and NO status key
      const firstFlagErrOk =
        !h.flagFail ||
        errors.some(
          (e) =>
            e.code === 'flag_fetch_failed' &&
            e.message === 'flag_fetch_failed' &&
            !Object.hasOwn(e, 'status') &&
            e.cause === flagErrObj,
        )

      // 2. Register / registerOnce / unregister + state write verification
      const writesBeforeReg = stateWrites
      client.register({ from_super: 'sup', precedence_key: 'super', removable: 'gone' })
      const regPersisted = h.hydrationMode === 'memory' || stateWrites === writesBeforeReg + 1

      const writesBeforeRegOnceNoop = stateWrites
      client.registerOnce({ from_super: 'should_not_overwrite' }) // existing, no default -> no write!
      client.registerOnce({ from_super: 'still_no' }, 'wrong_default') // default mismatch -> no write!
      const regOnceNoopNoWrite = stateWrites === writesBeforeRegOnceNoop

      client.registerOnce({ once_key: 'initial' })
      const writesBeforeRegOnceReplace = stateWrites
      client.registerOnce({ once_key: 'replaced' }, 'initial')
      const regOnceReplaceWrote = h.hydrationMode === 'memory' || stateWrites === writesBeforeRegOnceReplace + 1

      const writesBeforeUnregNoop = stateWrites
      client.unregister('nonexistent')
      const unregNoopNoWrite = stateWrites === writesBeforeUnregNoop
      const writesBeforeUnreg = stateWrites
      client.unregister('removable')
      const unregWrote = h.hydrationMode === 'memory' || stateWrites === writesBeforeUnreg + 1
      const registerOk =
        regPersisted && regOnceNoopNoWrite && regOnceReplaceWrote && unregNoopNoWrite && unregWrote

      // 3. capture() exact schema, timestamps (Date/number/string/min/max/out-of-range/invalid), 256 vs 257, $set/$set_once empty vs non-empty, groups, flags
      const replayLenBeforeNonRot = replayEvents.length
      const stateWritesBeforeCap = stateWrites
      const evPrec = client.capture(
        'test_event',
        { precedence_key: 'event', custom: 1, undef_drop: undefined },
        {
          timestamp: new Date(1_700_000_001_000),
          uuid: '01941234-5678-7abc-8def-0123456789ab',
          $set: { plan: 'pro' },
          $set_once: { source: 'web' },
          groups: { extra: 'g1' },
        },
      )
      const capPersistedState = h.hydrationMode === 'memory' || stateWrites === stateWritesBeforeCap + 1
      const nonRotDidNotUpdateReplay = replayEvents.length === replayLenBeforeNonRot
      const sidAtEvPrec = client.getSessionId()
      const widAtEvPrec = client.getWindowId()
      const devAtEvPrec = client.getDeviceId()
      const evDefaultTs = client.capture('ts_default')
      const evNumTs = client.capture('ts_num', undefined, { timestamp: 1_700_000_002_000, $set: {}, $set_once: {} })
      const evStrTs = client.capture('ts_str', undefined, { timestamp: '2023-11-14T22:13:23.000Z' })
      const evBadTs = client.capture('ts_bad', undefined, { timestamp: 'not-a-date' })
      const evTooHighTs = client.capture('ts_hi', undefined, { timestamp: MAX_ISO_TIMESTAMP_MS + 1 })
      const evTooLowTs = client.capture('ts_lo', undefined, { timestamp: MIN_ISO_TIMESTAMP_MS - 1 })
      const ev256 = client.capture('a'.repeat(256))
      const errsBeforeInvEv = errors.length
      const evEmpty = client.capture('   ')
      const evLong = client.capture('a'.repeat(257))
      const invEvErrs = errors.slice(errsBeforeInvEv).filter((e) => e.code === 'invalid_event_name')
      const baseCtx = (client as SubclassedClient).getBaseContextForCheck()
      const baseCtxIsEmptyObj =
        typeof baseCtx === 'object' && baseCtx !== null && Object.keys(baseCtx).length === 0

      const precedenceOk =
        capPersistedState &&
        nonRotDidNotUpdateReplay &&
        baseCtxIsEmptyObj &&
        evPrec !== undefined &&
        evPrec.uuid === '01941234-5678-7abc-8def-0123456789ab' &&
        evPrec.timestamp === new Date(1_700_000_001_000).toISOString() &&
        evPrec.seq >= 1 &&
        evPrec.properties['$lib'] === '@ratata/core' &&
        evPrec.properties['$lib_version'] === '0.1.0' &&
        evPrec.properties['from_default'] === 'def' &&
        evPrec.properties['from_provider'] === 'prov' &&
        evPrec.properties['from_subclass'] === 'sub' &&
        evPrec.properties['from_super'] === 'sup' &&
        evPrec.properties['once_key'] === 'replaced' &&
        evPrec.properties['removable'] === undefined &&
        evPrec.properties['precedence_key'] === 'event' &&
        evPrec.properties['$session_id'] === sidAtEvPrec &&
        evPrec.properties['$window_id'] === widAtEvPrec &&
        evPrec.properties['$device_id'] === devAtEvPrec &&
        Array.isArray(evPrec.properties['$active_feature_flags']) &&
        (evPrec.properties['$active_feature_flags'] as string[]).includes('exp_a') &&
        evPrec.properties['$feature/exp_a'] === 'variant_1' &&
        (evPrec.properties['$groups'] as Record<string, string>)['extra'] === 'g1' &&
        (evPrec.properties['$set'] as Record<string, unknown>)['plan'] === 'pro' &&
        (evPrec.properties['$set_once'] as Record<string, unknown>)['source'] === 'web' &&
        evDefaultTs !== undefined &&
        evDefaultTs.uuid.length === 36 &&
        evDefaultTs.timestamp === new Date(1_700_000_000_000).toISOString() &&
        evDefaultTs.seq === evPrec.seq + 1 &&
        evNumTs !== undefined &&
        evNumTs.timestamp === new Date(1_700_000_002_000).toISOString() &&
        !Object.hasOwn(evNumTs.properties, '$set') &&
        !Object.hasOwn(evNumTs.properties, '$set_once') &&
        evStrTs !== undefined &&
        evStrTs.timestamp === '2023-11-14T22:13:23.000Z' &&
        evBadTs !== undefined &&
        evBadTs.timestamp === new Date(1_700_000_000_000).toISOString() &&
        evTooHighTs !== undefined &&
        evTooHighTs.timestamp === new Date(1_700_000_000_000).toISOString() &&
        evTooLowTs !== undefined &&
        evTooLowTs.timestamp === new Date(1_700_000_000_000).toISOString() &&
        ev256 !== undefined &&
        evEmpty === undefined &&
        evLong === undefined &&
        invEvErrs.length === 2
      observe('reach', 'property-precedence-verified')

      // 4. screen()
      const errsBeforeScr = errors.length
      const scrOk = client.screen('Checkout', { step: 2 })
      const scrBad = client.screen('   ')
      const scrErr = errors.slice(errsBeforeScr).find((e) => e.code === 'invalid_screen_name')
      const screenOk =
        scrOk !== undefined &&
        scrOk.event === '$screen' &&
        scrOk.properties['$screen_name'] === 'Checkout' &&
        scrOk.properties['step'] === 2 &&
        scrBad === undefined &&
        scrErr !== undefined

      // 5. identify() Cases A/B/C + setPersonProperties (only set, only setOnce, empty)
      client.identify('anonymous')
      const anonBefore = client.getDistinctId()
      const wasIdentified = h.hydrationMode === 'async-get' || h.hydrationMode === 'storage-ready'
      const replayCountBeforeId = replayEvents.length
      const flagReqsBeforeId = flagRequests.length
      const writesBeforeId = stateWrites
      client.identify('user_alpha', { tier: 'gold' }, { first: true })
      const afterB = client.getDistinctId()
      const epochAfterB = client.getIdentityEpoch()
      const lastReplayAfterId = replayEvents[replayEvents.length - 1]
      const idTriggeredReplayAndFlags =
        replayEvents.length > replayCountBeforeId &&
        lastReplayAfterId !== undefined &&
        lastReplayAfterId.ctx.distinctId === 'user_alpha' &&
        flagRequests.length > flagReqsBeforeId &&
        (h.hydrationMode === 'memory' || stateWrites > writesBeforeId)
      const alphaFlagReq = flagRequests[flagRequests.length - 1]!
      const alphaReqPropsOk =
        alphaFlagReq.api_key === 'pk_live' &&
        alphaFlagReq.distinct_id === 'user_alpha' &&
        alphaFlagReq.person_properties['tier'] === 'gold' &&
        alphaFlagReq.person_properties['first'] === true &&
        (wasIdentified
          ? !Object.hasOwn(alphaFlagReq, 'anon_distinct_id')
          : alphaFlagReq.anon_distinct_id === anonBefore)
      const persistedAfterAlpha =
        h.hydrationMode === 'memory'
          ? null
          : (JSON.parse(backing.getItem(keys.stateKey) ?? '{}') as Record<string, unknown>)
      const persistedAlphaOk =
        persistedAfterAlpha === null ||
        (persistedAfterAlpha['distinctId'] === 'user_alpha' &&
          persistedAfterAlpha['isIdentified'] === true &&
          persistedAfterAlpha['deviceId'] === client.getDeviceId() &&
          typeof persistedAfterAlpha['session'] === 'object' &&
          (wasIdentified
            ? !Object.hasOwn(persistedAfterAlpha, 'anonDistinctId')
            : persistedAfterAlpha['anonDistinctId'] === anonBefore))

      // Case A: same user with ONLY set, ONLY setOnce, and NEITHER -> verify person_properties updated in reloadFeatureFlags!
      const qBeforeCaseASet = client.getQueueSize()
      client.identify('user_alpha', { tier: 'platinum' })
      client.identify('user_alpha', undefined, { once_only: 'x' })
      const reqAfterSetProps = flagRequests[flagRequests.length - 1]!
      const setPropsAppliedToFlags =
        reqAfterSetProps.person_properties['tier'] === 'platinum' &&
        reqAfterSetProps.person_properties['once_only'] === 'x'
      const qBeforeCaseANoop = client.getQueueSize()
      client.identify('user_alpha')
      const caseANoopDidNotCapture = client.getQueueSize() === qBeforeCaseANoop
      client.setPersonProperties({}, {}) // empty no-op
      const emptySetPropsNoop = client.getQueueSize() === qBeforeCaseANoop
      const caseASetEvents = client
        .peekPendingEvents()
        .slice(qBeforeCaseASet, qBeforeCaseANoop)
        .map((e) => e.event)
      const caseASetOk =
        setPropsAppliedToFlags &&
        caseASetEvents.length === 2 &&
        caseASetEvents[0]!.event === '$set' &&
        (caseASetEvents[0]!.properties['$set'] as Record<string, unknown>)['tier'] === 'platinum' &&
        !Object.hasOwn(caseASetEvents[0]!.properties, '$set_once') &&
        caseASetEvents[1]!.event === '$set' &&
        !Object.hasOwn(caseASetEvents[1]!.properties, '$set') &&
        (caseASetEvents[1]!.properties['$set_once'] as Record<string, unknown>)['once_only'] === 'x'

      // Case C: switch to user_beta without reset -> warning + NO $anon_distinct_id + personProps reset!
      client.identify('user_beta', { tier: 'silver' })
      const betaFlagReq = flagRequests[flagRequests.length - 1]!
      const pending = client.peekPendingEvents()
      const idEvents = pending.filter((e) => e.event.event === '$identify')
      const lastIdEv = idEvents[idEvents.length - 1]!.event
      const firstIdEv = idEvents[0]!.event
      const identifyOk =
        afterB === 'user_alpha' &&
        client.getDistinctId() === 'user_beta' &&
        client.getIdentityEpoch() > epochAfterB &&
        idTriggeredReplayAndFlags &&
        alphaReqPropsOk &&
        persistedAlphaOk &&
        caseASetOk &&
        caseANoopDidNotCapture &&
        emptySetPropsNoop &&
        lastIdEv.distinct_id === 'user_beta' &&
        lastIdEv.properties['$anon_distinct_id'] === undefined &&
        (lastIdEv.properties['$set'] as Record<string, unknown>)['tier'] === 'silver' &&
        (firstIdEv.properties['$set_once'] as Record<string, unknown>)['first'] === true &&
        (wasIdentified || firstIdEv.properties['$anon_distinct_id'] === anonBefore) &&
        !Object.hasOwn(betaFlagReq, 'anon_distinct_id') &&
        betaFlagReq.person_properties['tier'] === 'silver' &&
        betaFlagReq.person_properties['first'] === undefined &&
        errors.some((e) => e.code === 'illegal_distinct_id') &&
        errors.some((e) => e.code === 'reidentify_without_reset')
      observe('reach', 'identify-cases-abc')

      // 6. group() 1..5 + 6th rejected + existing-type update at 5 + $groupidentify schema + group_properties in flags
      client.group('', 'k1')
      const flagReqsBeforeGrp = flagRequests.length
      const writesBeforeGrp = stateWrites
      client.group('g1', 'k1', { seats: 5 })
      const grpSameKeyEpoch = client.getIdentityEpoch()
      client.group('g1', 'k1', { plan: 'ent' }) // same key -> targeting change, merges groupProps!
      const grpSameKeyNoEpochBump = client.getIdentityEpoch() === grpSameKeyEpoch
      const reqAfterMerge = flagRequests[flagRequests.length - 1]!
      const grpPropsMerged =
        reqAfterMerge.groups['g1'] === 'k1' &&
        reqAfterMerge.group_properties['g1']?.['seats'] === 5 &&
        reqAfterMerge.group_properties['g1']?.['plan'] === 'ent'

      client.group('g1', 'k2', { seats: 10 }) // key changed -> epoch++, replaces groupProps!
      const epochAfterGroupChange = client.getIdentityEpoch()
      client.group('g2', 'k2') // no groupProperties -> $group_set omitted!
      client.group('g3', 'k3')
      client.group('g4', 'k4')
      if (Object.keys(client.getGroups()).length < 5) client.group('g5', 'k5')
      // Updating EXISTING group type when already at 5 MUST succeed!
      client.group('g2', 'k2_updated')
      client.group('g6_overflow', 'k6') // 6th -> rejected!

      const grpEvents = client
        .peekPendingEvents()
        .filter((e) => e.event.event === '$groupidentify')
        .map((e) => e.event)
      const g1Ev = grpEvents.find((e) => e.properties['$group_type'] === 'g1' && e.properties['$group_key'] === 'k1')
      const g2Ev = grpEvents.find((e) => e.properties['$group_type'] === 'g2' && e.properties['$group_key'] === 'k2')
      const persistedGroupsOk =
        h.hydrationMode === 'memory' ||
        ((JSON.parse(backing.getItem(keys.stateKey) ?? '{}') as Record<string, unknown>)[
          'groups'
        ] as Record<string, string> | undefined)?.['g1'] === 'k2'
      const groupOk =
        persistedGroupsOk &&
        grpSameKeyNoEpochBump &&
        grpPropsMerged &&
        flagRequests.length > flagReqsBeforeGrp &&
        (h.hydrationMode === 'memory' || stateWrites > writesBeforeGrp) &&
        epochAfterGroupChange === grpSameKeyEpoch + 1 &&
        Object.keys(client.getGroups()).length === 5 &&
        client.getGroups()['g2'] === 'k2_updated' &&
        client.getGroups()['g6_overflow'] === undefined &&
        g1Ev !== undefined &&
        (g1Ev.properties['$group_set'] as Record<string, unknown>)['seats'] === 5 &&
        g2Ev !== undefined &&
        !Object.hasOwn(g2Ev.properties, '$group_set') &&
        errors.some((e) => e.code === 'invalid_group') &&
        errors.some((e) => e.code === 'max_group_types_exceeded')
      observe('reach', 'group-max-5-enforced')

      // 7. Feature flags: reload (full + partial + empty onlyEvaluateFlags), exposure dedup + exact properties
      let listenerHits = 0
      const unsubFlags = client.onFeatureFlags(() => {
        listenerHits += 1
      })
      const fullResp = await client.reloadFeatureFlags({ onlyEvaluateFlags: [] })
      const reqEmptyOnly = flagRequests[flagRequests.length - 1]!
      const partResp = await client.reloadFeatureFlags({ onlyEvaluateFlags: ['exp_a'] })
      const reqPartOnly = flagRequests[flagRequests.length - 1]!
      const val1 = client.getFeatureFlag('exp_a')
      const val2 = client.getFeatureFlag('exp_a')
      const valNoEv = client.getFeatureFlag('feat_b', { sendEvent: false })
      const enA = client.isFeatureEnabled('exp_a')
      const enOff = client.isFeatureEnabled('feat_off')
      const enMiss = client.isFeatureEnabled('missing')
      const payloadA = client.getFeatureFlagPayload('exp_a')
      const payloadDef = client.getFeatureFlagPayload('missing', 'fallback')
      unsubFlags()

      const calledEvs = client
        .peekPendingEvents()
        .filter((e) => e.event.event === '$feature_flag_called')
        .map((e) => e.event)
      const expACalled = calledEvs[0]
      const flagsOk =
        firstFlagErrOk &&
        fullResp !== undefined &&
        partResp !== undefined &&
        !Object.hasOwn(reqEmptyOnly, 'only_evaluate_flags') &&
        JSON.stringify(reqPartOnly.only_evaluate_flags) === JSON.stringify(['exp_a']) &&
        val1 === 'variant_1' &&
        val2 === 'variant_1' &&
        valNoEv === true &&
        enA === true &&
        enOff === false &&
        enMiss === undefined &&
        JSON.stringify(payloadA) === JSON.stringify({ color: 'blue' }) &&
        payloadDef === 'fallback' &&
        calledEvs.length === 2 &&
        expACalled !== undefined &&
        expACalled.properties['$feature_flag'] === 'exp_a' &&
        expACalled.properties['$feature_flag_response'] === 'variant_1' &&
        expACalled.properties['$feature_flag_request_id'] === partResp.request_id &&
        listenerHits >= 2

      // 8. Replay lifecycle: start, active, status, throwing start/stop (with cause!), context fields
      await client.startReplay({ maskAllInputs: true })
      const startRec = replayEvents[replayEvents.length - 1]!
      const startCtxOk =
        startRec.step === 'start' &&
        startRec.ctx.apiKey === 'pk_live' &&
        startRec.ctx.host === 'https://ingest.example.com' &&
        startRec.ctx.sessionId === client.getSessionId() &&
        startRec.ctx.windowId === client.getWindowId() &&
        startRec.ctx.distinctId === client.getDistinctId() &&
        startRec.ctx.identityEpoch === client.getIdentityEpoch()
      const activeAfterStart = client.isReplayActive()
      const statusActive = client.getReplayStatus().state === 'active'
      throwOnReplayStart = true
      await client.startReplay()
      throwOnReplayStart = false
      throwOnReplayStop = true
      await client.stopReplay()
      throwOnReplayStop = false
      await client.stopReplay()
      const activeAfterStop = !client.isReplayActive()
      await client.startReplay()

      // 9. reset() exact sequencing: flushBeforeIdentityReset MUST see OLD sid/wid/uid/epoch!
      const oldSid = client.getSessionId()
      const oldWid = client.getWindowId()
      const oldUid = client.getDistinctId()
      const oldDev = client.getDeviceId()
      const oldEpoch = client.getIdentityEpoch()
      const replayLenBeforeReset = replayEvents.length
      const writesBeforeReset = stateWrites
      const flagReqsBeforeReset = flagRequests.length

      const resetPromise = h.resetBoolShorthand
        ? client.reset(h.resetDeviceId)
        : client.reset({ resetDeviceId: h.resetDeviceId, reloadFlags: false })

      const syncRotated =
        resetPromise instanceof Promise &&
        client.getSessionId() !== oldSid &&
        client.getWindowId() !== oldWid &&
        client.getDistinctId() !== oldUid &&
        client.getDistinctId().length === 36 &&
        (!h.resetDeviceId || client.getDeviceId().length === 36) &&
        client.getIdentityEpoch() === oldEpoch + 1 &&
        client.getFeatureFlag('exp_a') === undefined &&
        (h.hydrationMode === 'memory' || stateWrites > writesBeforeReset) &&
        (h.resetBoolShorthand
          ? flagRequests.length > flagReqsBeforeReset
          : flagRequests.length === flagReqsBeforeReset)

      if (h.replayFlushMode === 'async') {
        await scheduler.waitIdle()
      }
      await resetPromise

      // After reset, capture an event with NO active flags & NO groups -> verify $active_feature_flags & $groups omitted!
      const evAfterReset = client.capture('clean_after_reset')
      const noActiveFlagsOrGroupsAfterReset =
        evAfterReset !== undefined &&
        !Object.hasOwn(evAfterReset.properties, '$groups') &&
        (h.resetBoolShorthand || !Object.hasOwn(evAfterReset.properties, '$active_feature_flags'))

      const resetSlice = replayEvents.slice(replayLenBeforeReset)
      const flushEv = resetSlice.find((e) => e.step === 'flushBeforeIdentityReset')
      const updateEv = resetSlice.find((e) => e.step === 'updateSessionContext')
      const flushErrMatched =
        h.replayFlushMode === 'sync-throw'
          ? errors.some((e) => e.code === 'replay_flush_failed' && e.cause === syncFlushErrObj)
          : h.replayFlushMode === 'async-reject'
            ? errors.some((e) => e.code === 'replay_flush_failed' && e.cause === asyncFlushErrObj)
            : true
      const resetSequencingOk =
        syncRotated &&
        noActiveFlagsOrGroupsAfterReset &&
        flushErrMatched &&
        flushEv !== undefined &&
        flushEv.ctx.sessionId === oldSid &&
        flushEv.ctx.windowId === oldWid &&
        flushEv.liveSid === oldSid &&
        flushEv.ctx.distinctId === oldUid &&
        flushEv.liveUid === oldUid &&
        flushEv.ctx.identityEpoch === oldEpoch &&
        flushEv.liveEpoch === oldEpoch &&
        updateEv !== undefined &&
        updateEv.ctx.sessionId === client.getSessionId() &&
        updateEv.ctx.windowId === client.getWindowId() &&
        updateEv.ctx.distinctId === client.getDistinctId() &&
        updateEv.ctx.identityEpoch === client.getIdentityEpoch()
      observe('reach', 'reset-flush-before-rotation')

      const deviceRotatedMatches = (client.getDeviceId() !== oldDev) === h.resetDeviceId

      // Verify no-controller path (startReplay emits replay_error with NO cause, stopReplay is silent no-op)
      client.setReplayController(undefined)
      const errsBeforeNoCtrl = errors.length
      await client.startReplay()
      const noCtrlStartErr = errors
        .slice(errsBeforeNoCtrl)
        .some((e) => e.code === 'replay_error' && !Object.hasOwn(e, 'cause'))
      const errsBeforeNoCtrlStop = errors.length
      await client.stopReplay()
      const noCtrlStopSilent = errors.length === errsBeforeNoCtrlStop
      const noCtrlStatus = client.getReplayStatus()
      const replayOk =
        startCtxOk &&
        activeAfterStart &&
        statusActive &&
        activeAfterStop &&
        !client.isReplayActive() &&
        noCtrlStatus.state === 'unavailable' &&
        noCtrlStatus.active === false &&
        noCtrlStatus.reason === 'no_replay_controller' &&
        noCtrlStartErr &&
        noCtrlStopSilent &&
        errors.some((e) => e.code === 'replay_error' && e.cause === startErrObj) &&
        errors.some((e) => e.code === 'replay_error' && e.cause === stopErrObj)
      observe('reach', 'replay-lifecycle-verified')

      // 10. Periodic flush timer (spy on client.ready to verify empty & offline ticks do NOT invoke #flush()!)
      await client.flush()
      const batchesAfterDrain = sentBatches.length
      const origReady = client.ready.bind(client)
      let flushMethodCalls = 0
      client.ready = () => {
        flushMethodCalls += 1
        return origReady()
      }
      await vi.advanceTimersByTimeAsync(5_100) // empty queue -> must NOT call #flush()!
      const emptyTimerNoFlush = flushMethodCalls === 0 && sentBatches.length === batchesAfterDrain
      client.capture('timer_ev_1')
      await vi.advanceTimersByTimeAsync(5_100) // 1st timer calls #flush()!
      const firstTimerFlushed = flushMethodCalls === 1 && sentBatches.length === batchesAfterDrain + 1
      client.capture('timer_ev_2')
      await vi.advanceTimersByTimeAsync(5_100) // rescheduled 2nd timer calls #flush()!
      const secondTimerFlushed = flushMethodCalls === 2 && sentBatches.length === batchesAfterDrain + 2
      client.setOnline(false)
      client.capture('offline_ev')
      await vi.advanceTimersByTimeAsync(5_100) // offline -> timer must NOT call #flush()!
      const offlineTimerNoFlush = flushMethodCalls === 2 && sentBatches.length === batchesAfterDrain + 2
      client.ready = origReady
      client.setOnline(true)
      await client.flush()
      const allBatchApiKeysOk = sentBatches.every((b) => b.api_key === 'pk_live')
      const periodicFlushOk =
        allBatchApiKeysOk &&
        emptyTimerNoFlush &&
        firstTimerFlushed &&
        secondTimerFlushed &&
        offlineTimerNoFlush
      observe('reach', 'periodic-flush-fired')

      // Session idle rotation during capture calls replay.updateSessionContext with valid ctx; sendInstantly flushes
      client.setReplayController(replayController)
      const replayLenBeforeIdle = replayEvents.length
      const batchesBeforeInstant = sentBatches.length
      client.capture('after_idle', undefined, {
        timestamp: 1_700_000_000_000 + 2_000_000,
        sendInstantly: true,
      })
      await Promise.resolve()
      await Promise.resolve()
      const idleRec = replayEvents.slice(replayLenBeforeIdle).find((e) => e.step === 'updateSessionContext')
      const idleUpdatedReplay =
        idleRec !== undefined &&
        idleRec.ctx.sessionId === client.getSessionId() &&
        sentBatches.length > batchesBeforeInstant

      client.capture('sync_ev')
      let syncTries = 0
      const syncSent = client.flushSync((env) => ++syncTries <= 10 && env.batch.length > 0)
      client.capture('ack_ev')
      const peekIds = client.peekPendingEvents().map((e) => e.entryId)
      const acked = client.ackPendingEvents(peekIds)

      // Post-reset identify MUST treat client as anonymous (emits $anon_distinct_id, NO reidentify_without_reset!)
      const prePostResetId = client.getDistinctId()
      const errsBeforePostResetId = errors.length
      client.identify('post_reset_u')
      const postResetIdEv = client.peekPendingEvents().find((e) => e.event.event === '$identify')
      const postResetAnonOk =
        postResetIdEv !== undefined &&
        postResetIdEv.event.properties['$anon_distinct_id'] === prePostResetId &&
        !errors.slice(errsBeforePostResetId).some((e) => e.code === 'reidentify_without_reset')

      // Re-init cleans previous timer AND disposes previous queue/flagStore AND returns this
      const clearsBeforeReinit = clearCalls
      const reinitRet = client.init('pk_reinit', {
        persistence: 'memory',
        transport,
        clock,
        rng: makeRng(),
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        onError: (e) => errors.push(e),
      })
      const reinitClearedTimer = clearCalls > clearsBeforeReinit && reinitRet === client
      client.capture('before_shutdown')
      const batchesBeforeShutdown = sentBatches.length
      await client.shutdown({ flush: true })
      const shutdownFlushed = sentBatches.length > batchesBeforeShutdown

      // Post-shutdown calls exercise #requireInit() with onError defined -> MUST emit not_initialized!
      const errsBeforePostSd = errors.length
      const postSdCap = client.capture('after_sd')
      const postSdScr = client.screen('   ') // must emit not_initialized, NOT invalid_screen_name!
      await client.flush()
      let postSdReplayStarted = false
      client.setReplayController({
        start: () => {
          postSdReplayStarted = true
        },
        stop: () => {},
        isActive: () => false,
        getStatus: () => ({ state: 'stopped', active: false }),
        flushBeforeIdentityReset: () => {},
      })
      await client.startReplay()
      const postSdErrs = errors.slice(errsBeforePostSd)
      const postSdGuardedOk =
        postSdCap === undefined &&
        postSdScr === undefined &&
        !postSdReplayStarted &&
        postSdErrs.length === 4 &&
        postSdErrs.every((e) => e.code === 'not_initialized' && e.message === 'not_initialized')

      const shutdownOk =
        !client.isInitialized() &&
        postResetAnonOk &&
        postSdGuardedOk &&
        idleUpdatedReplay &&
        reinitClearedTimer &&
        shutdownFlushed &&
        syncSent === 1 &&
        acked === 1

      observe('result', {
        emptyKeyThrows,
        uninitErrors,
        precedenceOk,
        screenOk,
        identifyOk,
        groupOk,
        registerOk,
        flagsOk,
        resetSequencingOk,
        deviceRotatedMatches,
        replayOk,
        hydrationOk,
        periodicFlushOk,
        shutdownOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      try {
        await client?.shutdown()
      } catch {
        // ignore mutant shutdown failure
      }
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'RatataClient 15-method contract', crash, undefined) ?? pass
    }
    return differs('result', 'RatataClient 15-method contract', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects wrong reset sequencing order',
      law: 'RatataClient 15-method contract',
      history: { constructed: 'sync-storage-and-sync-replay-reset' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), resetSequencingOk: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 2. Config defaults, hydration edge cases, dirty flags, stale races, shutdown matrix
// ---------------------------------------------------------------------------

interface ClientConfigHydrationHistory {
  readonly dirtyMask: 0 | 1 | 2 | 4 | 8
  readonly asyncSplit: 'state-async' | 'queue-async' | 'ready-abort-reinit' | 'ready-abort-shutdown'
  readonly shutdownFlushOpt: 'none' | 'false' | 'true-online' | 'true-offline'
  readonly resetVariant: 'default-undef' | 'no-replay' | 'rapid-double' | 'shutdown-mid-reset'
}

const clientConfigHydrationArb: fc.Arbitrary<ClientConfigHydrationHistory> = fc.record({
  dirtyMask: fc.constantFrom(0 as const, 1 as const, 2 as const, 4 as const, 8 as const),
  asyncSplit: fc.constantFrom(
    'state-async' as const,
    'queue-async' as const,
    'ready-abort-reinit' as const,
    'ready-abort-shutdown' as const,
  ),
  shutdownFlushOpt: fc.constantFrom(
    'none' as const,
    'false' as const,
    'true-online' as const,
    'true-offline' as const,
  ),
  resetVariant: fc.constantFrom(
    'default-undef' as const,
    'no-replay' as const,
    'rapid-double' as const,
    'shutdown-mid-reset' as const,
  ),
})

oracleProperty({
  id: 'client-config-defaults-and-hydration',
  owns: ['src/client.ts'],
  law: {
    statement:
      'RatataClient wires every default and custom configuration option accurately, validates every persisted field and session invariant on hydration while protecting each dirty domain, aborts superseded hydrations and resets via generation guards, handles offline/stale flag reloads, and enforces exact shutdown flush semantics.',
    authority: 'docs/architecture.md §2.2, §2.8 & Explorer 2 §2–§6',
    limits: 'Uses virtualized useOracleClock and mock runtimeEnv.',
  },
  histories: {
    arbitrary: clientConfigHydrationArb,
    runs: 5,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'defaults-verified',
      'corrupt-hydration-safe',
      'dirty-flag-isolated',
      'hydration-aborted',
      'reset-gen-guarded',
      'shutdown-matrix-verified',
    ],
    constructed: [
      {
        name: 'defaults-and-clean-hydration',
        enters: ['defaults-verified', 'corrupt-hydration-safe', 'shutdown-matrix-verified'],
        build: () => ({
          dirtyMask: 0,
          asyncSplit: 'state-async',
          shutdownFlushOpt: 'true-online',
          resetVariant: 'default-undef',
        }),
      },
      {
        name: 'dirty-id-and-rapid-double-reset',
        enters: ['dirty-flag-isolated', 'reset-gen-guarded'],
        build: () => ({
          dirtyMask: 1,
          asyncSplit: 'queue-async',
          shutdownFlushOpt: 'true-offline',
          resetVariant: 'rapid-double',
        }),
      },
      {
        name: 'dirty-super-and-state-async',
        enters: ['dirty-flag-isolated'],
        build: () => ({
          dirtyMask: 4,
          asyncSplit: 'state-async',
          shutdownFlushOpt: 'false',
          resetVariant: 'shutdown-mid-reset',
        }),
      },
      {
        name: 'dirty-group-and-reinit-abort',
        enters: ['dirty-flag-isolated', 'hydration-aborted'],
        build: () => ({
          dirtyMask: 2,
          asyncSplit: 'ready-abort-reinit',
          shutdownFlushOpt: 'false',
          resetVariant: 'default-undef',
        }),
      },
      {
        name: 'dirty-session-and-queue-async',
        enters: ['dirty-flag-isolated'],
        build: () => ({
          dirtyMask: 8,
          asyncSplit: 'queue-async',
          shutdownFlushOpt: 'none',
          resetVariant: 'no-replay',
        }),
      },
      {
        name: 'dirty-group-and-shutdown-abort',
        enters: ['dirty-flag-isolated', 'hydration-aborted'],
        build: () => ({
          dirtyMask: 2,
          asyncSplit: 'ready-abort-shutdown',
          shutdownFlushOpt: 'none',
          resetVariant: 'no-replay',
        }),
      },
    ],
  },
  model: () => ({
    defaultsWiredOk: true,
    bootstrapEdgeOk: true,
    corruptHydrationOk: true,
    dirtyMaskOk: true,
    asyncSplitOk: true,
    resetVariantOk: true,
    flagEdgeCasesOk: true,
    shutdownVariantOk: true,
  }),
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 500 })
    const clientsToClean: RatataClient[] = []
    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()
      const runStatic =
        h.dirtyMask === 0 && h.asyncSplit === 'state-async' && h.shutdownFlushOpt === 'true-online'

      let defaultsWiredOk = true
      let bootstrapEdgeOk = true
      let corruptHydrationOk = true
      if (runStatic) {
        // (A) Default config wiring via minimal `new RatataClient(' pk_def ', { runtimeEnv })`
        const envFetchUrls: string[] = []
      const envTimeouts: number[] = []
      let envClears = 0
      const mockEnv: GlobalRuntimeEnv = {
        Date: { now: () => baseClock.now() },
        setTimeout: (fn, ms) => {
          envTimeouts.push(ms)
          return baseClock.setTimeout(fn, ms)
        },
        clearTimeout: (handle) => {
          envClears += 1
          baseClock.clearTimeout(handle)
        },
        crypto: {
          getRandomValues: (arr) => {
            for (let i = 0; i < arr.length; i++) arr[i] = (i * 19 + 7) & 0xff
            return arr
          },
        },
        fetch: async (url, initObj) => {
          envFetchUrls.push(url)
          if (url.endsWith('/api/v1/flags/evaluate')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                flags: { def_f: true },
                payloads: {},
                errors_while_computing_flags: false,
                request_id: 'def_req',
              }),
            }
          }
          const parsedBody = JSON.parse(initObj.body) as { batch?: unknown[] }
          if (!parsedBody.batch || parsedBody.batch.length === 0) {
            defClient.setOnline(false)
          }
          return { ok: true, status: 202, json: async () => ({ accepted: 20, deduplicated: 0, warnings: [] }) }
        },
      }
      const defClient = new RatataClient('  pk_def  ', { runtimeEnv: mockEnv })
      clientsToClean.push(defClient)
      // Preload flag fetch -> http://localhost:8080/api/v1/flags/evaluate + 10_000ms periodic flush + 10_000ms fetch timeout!
      await Promise.resolve()
      await Promise.resolve()
      const preloadHitDefaultHost = envFetchUrls[0] === 'http://localhost:8080/api/v1/flags/evaluate'
      const defaultIntervalsOk = envTimeouts[0] === 10_000 && envTimeouts[1] === 10_000
      // Capture 19 events -> 0 batch sends; 20th triggers flushAt=20!
      for (let i = 0; i < 19; i++) defClient.capture(`e_${i}`)
      await Promise.resolve()
      const noFlushAt19 = envFetchUrls.filter((u) => u.endsWith('/api/v1/batch')).length === 0
      const ev20 = defClient.capture('e_19')
      await Promise.resolve()
      await Promise.resolve()
      const flushedAt20 = envFetchUrls.includes('http://localhost:8080/api/v1/batch')
      // Verify default sendFeatureFlagEvents=true & base getEventContextProperties()={}
      const fVal = defClient.getFeatureFlag('def_f')
      const baseFlagEv = defClient.peekPendingEvents().some((e) => e.event.event === '$feature_flag_called')
      const clearsBeforeDefShutdown = envClears
      await defClient.shutdown()
      const defShutdownCleared = envClears > clearsBeforeDefShutdown

      // Verify default queue retry / bounds / session defaults AND custom overrides!
      const defErrs: RatataSdkError[] = []
      const retryDelaysSeen: number[] = []
      let failAttempts = 0
      const retryClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => {
          retryDelaysSeen.push(ms)
          return baseClock.setTimeout(fn, ms)
        },
        clearTimeout: (handle: unknown) => baseClock.clearTimeout(handle),
      }
      const defQueueClient = new RatataClient('pk_dq', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        flushAt: 100,
        clock: retryClock,
        rng: makeRng(),
        onError: (e) => defErrs.push(e),
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || failAttempts >= 20) {
              defQueueClient.setOnline(false)
              return { ok: true, status: 202 }
            }
            failAttempts += 1
            if (failAttempts === 1) return { ok: false, status: 500 } // default base 1000, jitter 0.25, rng 0.5 -> 875ms!
            if (failAttempts === 2) return { ok: false, status: 429, headers: { 'retry-after': '999' } } // default maxRetryAfter 300_000!
            return { ok: false, status: 500 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })
      clientsToClean.push(defQueueClient)
      // Verify default session idle 1_800_000, default maxDuration 86_400_000, default maxBatchSize 100, default maxBatchBytes 1_048_576, default maxQueueEvents 1_000
      const s0 = defQueueClient.capture('s0')!.properties['$session_id']
      const s1 = defQueueClient.capture('s1', undefined, { timestamp: 1_700_000_000_000 + 1_799_999 })!.properties['$session_id']
      const s2 = defQueueClient.capture('s2', undefined, { timestamp: 1_700_000_000_000 + 3_599_999 })!.properties['$session_id']
      // Exact MIN_ISO_TIMESTAMP_MS and MAX_ISO_TIMESTAMP_MS boundaries accepted!
      const evMinTs = defQueueClient.capture('min_ts', undefined, { timestamp: MIN_ISO_TIMESTAMP_MS })
      const evMaxTs = defQueueClient.capture('max_ts', undefined, { timestamp: MAX_ISO_TIMESTAMP_MS })
      const minMaxTsOk =
        evMinTs?.timestamp === new Date(MIN_ISO_TIMESTAMP_MS).toISOString() &&
        evMaxTs?.timestamp === new Date(MAX_ISO_TIMESTAMP_MS).toISOString()
      await defQueueClient.flush() // fail 1 -> 875ms
      await vi.advanceTimersByTimeAsync(875) // fail 2 -> Retry-After 999s capped to 300_000ms
      for (let i = 0; i < 8; i++) await defQueueClient.flush({ ignoreBackoff: true })
      const pausedAtDefault10 =
        failAttempts === 10 &&
        retryDelaysSeen[0] === 875 &&
        retryDelaysSeen[1] === 300_000 &&
        defErrs.some((e) => e.code === 'retry_exhausted_paused')

      // Default maxBatchSize=100, maxQueueEvents=1000, maxBatchBytes=1_048_576, sessionMaxDurationMs=86_400_000
      // Run this 1,001-event + 600KB stress check on the dedicated defaults history so every seed verifies exact defaults rapidly.
      let defaultMaxDurOk = true
      let defMaxQ1000Ok = true
      let defMaxBatch100Ok = true
      let defMaxBatchBytesOk = true
      if (h.dirtyMask === 0 && h.asyncSplit === 'state-async' && h.shutdownFlushOpt === 'true-online') {
        const defBatchLens: number[] = []
        const defLimitsClient = new RatataClient('pk_dl', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          flushAt: 2_000,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || defBatchLens.length >= 20) {
                defLimitsClient.setOnline(false)
                return { ok: true, status: 202 }
              }
              defBatchLens.push(b.batch.length)
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clientsToClean.push(defLimitsClient)
        const startDl = baseClock.now()
        const dlSid0 = defLimitsClient.capture('dl_0', undefined, { timestamp: startDl })!.properties['$session_id']
        let dlSidBeforeMax = dlSid0
        for (let k = 1; k <= 49; k++) {
          dlSidBeforeMax = defLimitsClient.capture(`dl_${k}`, undefined, { timestamp: startDl + k * 1_750_000 })!.properties['$session_id']
        }
        const dlSidAtMax = defLimitsClient.capture('dl_max', undefined, { timestamp: startDl + 86_400_000 })!.properties['$session_id']
        defaultMaxDurOk = dlSidBeforeMax === dlSid0 && dlSidAtMax !== dlSid0
        await defLimitsClient.flush()
        defBatchLens.length = 0
        for (let k = 0; k < 1001; k++) defLimitsClient.capture(`q_${k}`)
        defMaxQ1000Ok = defLimitsClient.getQueueSize() === 1_000
        await defLimitsClient.flush()
        defMaxBatch100Ok = defBatchLens.length === 10 && defBatchLens.every((n) => n === 100)
        defBatchLens.length = 0
        const bigStr = '😀'.repeat(150_000)
        defLimitsClient.capture('big1', { p: bigStr })
        defLimitsClient.capture('big2', { p: bigStr })
        await defLimitsClient.flush()
        defMaxBatchBytesOk = JSON.stringify(defBatchLens) === JSON.stringify([1, 1])
        await defLimitsClient.shutdown()
      }

      // Verify oversized capture returns undefined & reports event_too_large; queueKey written ONLY when persistence='storage'
      const tinyQMem = new MemoryStorageAdapter()
      const tinyQClient = new RatataClient('pk_tiny', {
        storage: tinyQMem,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        maxQueueBytes: 450,
        clock: baseClock,
        rng: makeRng(),
        onError: (e) => defErrs.push(e),
        transport: { sendBatch: async () => ({ ok: true, status: 202 }), evaluateFlags: async () => ({ ok: false }) },
      })
      clientsToClean.push(tinyQClient)
      tinyQClient.capture('small_ok')
      const queuePersistedToKey = tinyQMem.getItem(getStorageKeys('ratata', 'pk_tiny').queueKey) !== null
      const rejectedOversized = tinyQClient.capture('too_big', { payload: 'x'.repeat(300) }) === undefined
      await tinyQClient.shutdown()
      await defQueueClient.shutdown()

      // Verify persistence:'memory' does NOT write queueKey to injected storage!
      let memStgWrites = 0
      const memOnlyClient = new RatataClient('pk_memonly', {
        persistence: 'memory',
        storage: {
          getItem: () => null,
          setItem: () => {
            memStgWrites += 1
          },
          removeItem: () => {
            memStgWrites += 1
          },
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
      })
      clientsToClean.push(memOnlyClient)
      memOnlyClient.capture('mem_ev')
      const memModeNoQueueWrite = memStgWrites === 0
      await memOnlyClient.shutdown()

      // Custom config overrides + re-init disposing old queue retry & old flag debounce timers!
      let customFlagCalls = 0
      let customRetryCalls = 0
      let customClears = 0
      const customDelays: number[] = []
      const customClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => {
          customDelays.push(ms)
          return baseClock.setTimeout(fn, ms)
        },
        clearTimeout: (handle: unknown) => {
          customClears += 1
          baseClock.clearTimeout(handle)
        },
      }
      const customBatchLens: number[] = []
      const customClient = new RatataClient('pk_cust', {
        persistence: 'memory',
        sdkName: 'custom-sdk',
        sdkVersion: '9.9.9',
        preloadFeatureFlags: false,
        sendFeatureFlagEvents: false,
        flagReloadDebounceMs: 50,
        flushAt: 10,
        flushIntervalMs: 0,
        maxBatchSize: 1,
        maxBatchBytes: 250,
        maxQueueEvents: 2,
        maxQueueBytes: 50_000,
        retryBaseDelayMs: 200,
        retryMaxDelayMs: 300,
        maxRetryAfterMs: 500,
        retryMaxAttempts: 4,
        retryJitterRatio: 0.5,
        sessionIdleTimeoutMs: 1_000,
        sessionMaxDurationMs: 2_500,
        clock: customClock,
        rng: makeRng(),
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || customBatchLens.length >= 20) {
              customClient.setOnline(false)
              return { ok: true, status: 202 }
            }
            customRetryCalls += 1
            if (customRetryCalls === 1) return { ok: false, status: 500 } // custom base 200, jitter 0.5, rng 0.5 -> 150ms!
            if (customRetryCalls === 2) return { ok: false, status: 500 } // attempt 2: min(300, 400)*0.75 -> 225ms!
            if (customRetryCalls === 3) return { ok: false, status: 429, headers: { 'retry-after': '10' } } // capped to custom 500ms!
            customBatchLens.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => {
            customFlagCalls += 1
            return { ok: false, status: 500 }
          },
        },
      })
      clientsToClean.push(customClient)
      const cStart = baseClock.now()
      const cEv1 = customClient.capture('c1', undefined, { timestamp: cStart })!
      const cEv2 = customClient.capture('c2', undefined, { timestamp: cStart + 900 })!
      const cEv3 = customClient.capture('c3', undefined, { timestamp: cStart + 1_800 })!
      const cEv4 = customClient.capture('c4', undefined, { timestamp: cStart + 2_500 })! // rotated by custom 2500ms maxDuration!
      const customMaxQ2Ok = customClient.getQueueSize() === 2
      const customMaxDurOk =
        cEv1.properties['$session_id'] === cEv2.properties['$session_id'] &&
        cEv2.properties['$session_id'] === cEv3.properties['$session_id'] &&
        cEv3.properties['$session_id'] !== cEv4.properties['$session_id']
      await customClient.flush() // fail 1 -> 150ms
      await vi.advanceTimersByTimeAsync(150) // fail 2 -> 225ms
      await vi.advanceTimersByTimeAsync(225) // fail 3 -> Retry-After 10s capped to custom maxRetryAfterMs=500ms!
      const customMaxRetryAfterOk =
        customDelays[0] === 150 && customDelays[1] === 225 && customDelays[2] === 500
      customClient.setPersonProperties({ a: 1 })
      customClient.setPersonProperties({ b: 2 }) // schedules 50ms flag debounce
      // Now re-init BEFORE either the 500ms queue retry OR 50ms flag debounce fires -> MUST call clearTimeout TWICE (queue + flags)!
      const clearsBeforeReinit = customClears
      const retryBeforeReinit = customRetryCalls
      const flagBeforeReinit = customFlagCalls
      customClient.init('pk_cust_2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        maxBatchSize: 5,
        maxBatchBytes: 250,
        clock: customClock,
        rng: makeRng(),
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || customBatchLens.length >= 20) {
              customClient.setOnline(false)
              return { ok: true, status: 202 }
            }
            customBatchLens.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })
      const reinitClearedBothTimers = customClears === clearsBeforeReinit + 2
      await vi.advanceTimersByTimeAsync(1_000)
      const reinitDisposedQueueAndFlags =
        reinitClearedBothTimers &&
        customRetryCalls === retryBeforeReinit &&
        customFlagCalls === flagBeforeReinit
      // Test custom maxBatchBytes=250 splits 2 x ~180B events into [1, 1]
      customClient.capture('mb1', { pad: 'a'.repeat(50) })
      customClient.capture('mb2', { pad: 'b'.repeat(50) })
      await customClient.flush()
      const customMaxBatchBytesOk = JSON.stringify(customBatchLens) === JSON.stringify([1, 1])
      await customClient.shutdown()

      defaultsWiredOk =
        preloadHitDefaultHost &&
        defaultIntervalsOk &&
        noFlushAt19 &&
        flushedAt20 &&
        ev20?.properties['$lib'] === '@ratata/core' &&
        ev20?.properties['$lib_version'] === '0.1.0' &&
        fVal === true &&
        baseFlagEv &&
        defShutdownCleared &&
        s0 === s1 &&
        s1 !== s2 &&
        minMaxTsOk &&
        pausedAtDefault10 &&
        defaultMaxDurOk &&
        defMaxQ1000Ok &&
        defMaxBatch100Ok &&
        defMaxBatchBytesOk &&
        queuePersistedToKey &&
        memModeNoQueueWrite &&
        rejectedOversized &&
        cEv1.properties['$lib'] === 'custom-sdk' &&
        cEv1.properties['$lib_version'] === '9.9.9' &&
        customMaxQ2Ok &&
        customMaxDurOk &&
        customMaxRetryAfterOk &&
        reinitDisposedQueueAndFlags &&
        customMaxBatchBytesOk
      observe('reach', 'defaults-verified')

      // (B) Bootstrap edge cases (illegal distinctId ignored, isIdentified=true, featureFlags-only, bootstrapped flag has NO $feature_flag_request_id!)
      const bsErrs: RatataSdkError[] = []
      const bsIllegal = new RatataClient('pk_bs1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        bootstrap: { distinctId: 'anonymous', featureFlags: { bsf: true } },
        onError: (e) => bsErrs.push(e),
      })
      clientsToClean.push(bsIllegal)
      const bsIllegalIgnored = bsIllegal.getDistinctId() !== 'anonymous'
      bsIllegal.getFeatureFlag('bsf')
      const bsCalledEv = bsIllegal.peekPendingEvents().find((e) => e.event.event === '$feature_flag_called')
      const bsNoReqId = bsCalledEv !== undefined && !Object.hasOwn(bsCalledEv.event.properties, '$feature_flag_request_id')
      await bsIllegal.shutdown()

      const bsIdentStg = new MemoryStorageAdapter()
      bsIdentStg.setItem(getStorageKeys('ratata', 'pk_bs2').stateKey, JSON.stringify({ distinctId: 'from_disk_ignored' }))
      let bsIdentRel!: () => void
      const bsIdentGate = new Promise<void>((r) => {
        bsIdentRel = r
      })
      const bsIdent = new RatataClient('pk_bs2', {
        storage: {
          ready: () => bsIdentGate,
          getItem: (k) => bsIdentStg.getItem(k),
          setItem: (k, v) => bsIdentStg.setItem(k, v),
          removeItem: (k) => bsIdentStg.removeItem(k),
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        bootstrap: { distinctId: 'user_bs', isIdentified: true },
        onError: (e) => bsErrs.push(e),
      })
      clientsToClean.push(bsIdent)
      // bootstrap without featureFlags must NOT mark flagStore as loaded (onFeatureFlags must NOT fire immediately!)
      let bsFlagImmFired = false
      const unsubBs = bsIdent.onFeatureFlags(() => {
        bsFlagImmFired = true
      })
      unsubBs()
      bsIdentRel()
      await bsIdent.ready()
      const bsPersistedAfterHydrate =
        (JSON.parse(bsIdentStg.getItem(getStorageKeys('ratata', 'pk_bs2').stateKey) ?? '{}') as Record<string, unknown>)['distinctId'] === 'user_bs'
      const bsDirtyKeptAfterHydrate =
        bsIdent.getDistinctId() === 'user_bs' && !bsFlagImmFired && bsPersistedAfterHydrate
      bsIdent.identify('user_bs_other') // should warn reidentify_without_reset because isIdentified===true!
      const bsIdentifiedRespected = bsErrs.some((e) => e.code === 'reidentify_without_reset')
      await bsIdent.shutdown()
      // Same-as-anon identify(client.getDistinctId()) must NOT emit $anon_distinct_id!
      const sameAnonC = new RatataClient('pk_sameanon', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
      })
      clientsToClean.push(sameAnonC)
      const initAnon = sameAnonC.getDistinctId()
      sameAnonC.identify(initAnon)
      const sameAnonIdEv = sameAnonC.peekPendingEvents().find((e) => e.event.event === '$identify')
      const sameAnonNoField =
        sameAnonIdEv !== undefined && !Object.hasOwn(sameAnonIdEv.event.properties, '$anon_distinct_id')
      await sameAnonC.shutdown()
      bootstrapEdgeOk =
        bsIllegalIgnored && bsNoReqId && bsDirtyKeptAfterHydrate && bsIdentifiedRespected && sameAnonNoField

      // (C) Corrupt / partial / invalid hydration inputs (covering every check in isValidSession & #applyHydration)
      const corruptPayloads: Array<string | null> = [
        null,
        '{bad-json',
        '[1,2,3]',
        JSON.stringify({
          distinctId: 'anonymous',
          anonDistinctId: 123,
          isIdentified: 'yes',
          deviceId: '',
          groups: [1, 2],
          superProperties: 'bad',
          session: null,
        }),
        JSON.stringify({
          distinctId: 42,
          deviceId: 99,
          groups: { ok: 'v1', bad: 123 },
          session: { sessionId: 1, windowId: 'w', startedAtMs: 0, lastActivityAtMs: 0, seq: 0 },
        }),
        JSON.stringify({ session: { sessionId: 's', windowId: 2, startedAtMs: 0, lastActivityAtMs: 0, seq: 0 } }),
        JSON.stringify({ session: { sessionId: 's', windowId: 'w', startedAtMs: 'bad', lastActivityAtMs: 0, seq: 0 } }),
        JSON.stringify({ session: { sessionId: 's', windowId: 'w', startedAtMs: 0, lastActivityAtMs: 'bad', seq: 0 } }),
        JSON.stringify({ session: { sessionId: 's', windowId: 'w', startedAtMs: 0, lastActivityAtMs: 0, seq: 'bad' } }),
      ]
      corruptHydrationOk = true
      for (let i = 0; i < corruptPayloads.length; i++) {
        const stg = new MemoryStorageAdapter()
        const k = getStorageKeys('ratata', `pk_c${i}`)
        if (corruptPayloads[i] !== null) stg.setItem(k.stateKey, corruptPayloads[i]!)
        const cErrs: RatataSdkError[] = []
        const cReqs: FlagsEvaluateRequest[] = []
        const c = new RatataClient(`pk_c${i}`, {
          storage: stg,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => cErrs.push(e),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async (req) => {
              cReqs.push(req)
              return { ok: false }
            },
          },
        })
        clientsToClean.push(c)
        if (c.getDistinctId() === 'anonymous' || c.getDeviceId().length === 0 || c.getSessionId().length === 0) {
          corruptHydrationOk = false
        }
        if (i === 3) {
          // anonDistinctId: 123 (non-string) -> omitted; isIdentified: 'yes' (non-boolean) -> stays anonymous!
          await c.reloadFeatureFlags()
          if (cReqs[0] && Object.hasOwn(cReqs[0], 'anon_distinct_id')) corruptHydrationOk = false
          c.identify('after_bad_is_ident')
          if (cErrs.some((e) => e.code === 'reidentify_without_reset')) corruptHydrationOk = false
        }
        if (i === 4 && (c.getGroups()['ok'] !== 'v1' || Object.hasOwn(c.getGroups(), 'bad'))) {
          corruptHydrationOk = false
        }
        await c.shutdown()
      }
      // Also test valid sync hydration with NO dirty flags -> MUST NOT write back to storage, AND restores anonDistinctId!
      const cleanStg = new MemoryStorageAdapter()
      let cleanWrites = 0
      const cleanFlagReqs: FlagsEvaluateRequest[] = []
      const cleanKeys = getStorageKeys('ratata', 'pk_clean')
      cleanStg.setItem(
        cleanKeys.stateKey,
        JSON.stringify({
          distinctId: 'clean_u',
          anonDistinctId: 'clean_anon',
          isIdentified: true,
          deviceId: 'clean_dev',
          groups: { org: 'o1' },
          superProperties: { s: 1 },
          session: { sessionId: 'cs', windowId: 'cw', startedAtMs: 1_700_000_000_000, lastActivityAtMs: 1_700_000_000_000, seq: 4 },
        }),
      )
      const cleanC = new RatataClient('pk_clean', {
        storage: {
          getItem: (k) => cleanStg.getItem(k),
          setItem: (k, v) => {
            cleanWrites += 1
            cleanStg.setItem(k, v)
          },
          removeItem: (k) => cleanStg.removeItem(k),
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: {
          sendBatch: async () => ({ ok: true, status: 202 }),
          evaluateFlags: async (req) => {
            cleanFlagReqs.push(req)
            return { ok: false }
          },
        },
      })
      clientsToClean.push(cleanC)
      await cleanC.reloadFeatureFlags()
      const cleanNoWrite =
        cleanWrites === 0 &&
        cleanFlagReqs[0]?.anon_distinct_id === 'clean_anon' &&
        cleanC.getDistinctId() === 'clean_u' &&
        cleanC.getDeviceId() === 'clean_dev' &&
        cleanC.getSessionId() === 'cs' &&
        cleanC.getWindowId() === 'cw'
      const nextEvClean = cleanC.capture('after_clean')
      corruptHydrationOk =
        corruptHydrationOk &&
        cleanNoWrite &&
        nextEvClean?.seq === 5 &&
        nextEvClean?.properties['s'] === 1
      await cleanC.shutdown()
      observe('reach', 'corrupt-hydration-safe')
      }

      // (D) Dirty-mask individual testing + async split (state-async / queue-async / ready-abort-reinit / ready-abort-shutdown)
      const dKeys = getStorageKeys('ratata', 'pk_dirty')
      const dBack = new MemoryStorageAdapter()
      dBack.setItem(
        dKeys.stateKey,
        JSON.stringify({
          distinctId: 'disk_u',
          isIdentified: true,
          deviceId: 'disk_dev',
          groups: { disk_g: 'dg1' },
          superProperties: { disk_s: 'ds1' },
          session: { sessionId: 'disk_sid', windowId: 'disk_wid', startedAtMs: 1_700_000_000_000, lastActivityAtMs: 1_700_000_000_000, seq: 9 },
        }),
      )
      dBack.setItem(
        dKeys.queueKey,
        JSON.stringify([
          { uuid: '01941234-0000-7000-8000-000000000077', event: 'disk_ev', distinct_id: 'disk_u', timestamp: '2023-11-14T22:13:20.000Z', seq: 1, properties: {} },
        ]),
      )
      let relHydrate!: () => void
      const hydrateGate = new Promise<void>((r) => {
        relHydrate = r
      })
      let dWrites = 0
      let dReadyGetCalls = 0
      const dStorage: StorageAdapter =
        h.asyncSplit === 'state-async'
          ? {
              getItem: (k) => (k === dKeys.stateKey ? hydrateGate.then(() => dBack.getItem(k)) : dBack.getItem(k)),
              setItem: (k, v) => {
                if (k === dKeys.stateKey) dWrites += 1
                dBack.setItem(k, v)
              },
              removeItem: (k) => dBack.removeItem(k),
            }
          : h.asyncSplit === 'queue-async'
            ? {
                getItem: (k) => (k === dKeys.queueKey ? hydrateGate.then(() => dBack.getItem(k)) : dBack.getItem(k)),
                setItem: (k, v) => {
                  if (k === dKeys.stateKey) dWrites += 1
                  dBack.setItem(k, v)
                },
                removeItem: (k) => dBack.removeItem(k),
              }
            : {
                ready: () => hydrateGate,
                getItem: (k) => {
                  dReadyGetCalls += 1
                  return dBack.getItem(k)
                },
                setItem: (k, v) => {
                  if (k === dKeys.stateKey) dWrites += 1
                  dBack.setItem(k, v)
                },
                removeItem: (k) => dBack.removeItem(k),
              }

      const flushedBatchesD: IngestBatch[] = []
      const dClient = new RatataClient('pk_dirty', {
        storage: dStorage,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0) {
              dClient.setOnline(false)
              return { ok: true, status: 202 }
            }
            flushedBatchesD.push(b)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })
      clientsToClean.push(dClient)

      if (h.dirtyMask === 1) {
        dClient.identify('mem_u')
        observe('reach', 'dirty-flag-isolated')
      } else if (h.dirtyMask === 2) {
        dClient.group('mem_g', 'mg1')
        observe('reach', 'dirty-flag-isolated')
      } else if (h.dirtyMask === 4) {
        dClient.registerOnce({ mem_s: 'ms1' })
        observe('reach', 'dirty-flag-isolated')
      } else if (h.dirtyMask === 8) {
        dClient.capture('mem_ev')
        observe('reach', 'dirty-flag-isolated')
      }

      const noPreHydrateWrites = dWrites === 0
      let dirtyMaskOk = noPreHydrateWrites
      let asyncSplitOk = true
      if (h.asyncSplit === 'ready-abort-reinit') {
        observe('reach', 'hydration-aborted')
        let gen2GetCalls = 0
        dClient.init('pk_other_gen', {
          storage: {
            getItem: () => {
              gen2GetCalls += 1
              return null
            },
            setItem: () => {},
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
        })
        const gen2GetsAfterInit = gen2GetCalls
        relHydrate()
        await vi.advanceTimersByTimeAsync(0)
        for (let t = 0; t < 6; t++) await Promise.resolve()
        // Also verify async-get (without ready()) re-init abort via finish()'s gen === #initGen fence!
        let relGetReinit!: () => void
        const getReinitGate = new Promise<void>((r) => {
          relGetReinit = r
        })
        const getAbortClient = new RatataClient('pk_dirty', {
          storage: {
            getItem: (k) => getReinitGate.then(() => dBack.getItem(k)),
            setItem: () => {},
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
        })
        clientsToClean.push(getAbortClient)
        getAbortClient.init('pk_ga2', { persistence: 'memory', preloadFeatureFlags: false, flushIntervalMs: 0, clock: baseClock, rng: makeRng() })
        relGetReinit()
        for (let t = 0; t < 6; t++) await Promise.resolve()
        const getReinitAborted = getAbortClient.getDistinctId() !== 'disk_u'
        await getAbortClient.shutdown()
        asyncSplitOk =
          dClient.getDistinctId() !== 'disk_u' &&
          dReadyGetCalls === 0 &&
          gen2GetCalls === gen2GetsAfterInit &&
          getReinitAborted
      } else if (h.asyncSplit === 'ready-abort-shutdown') {
        observe('reach', 'hydration-aborted')
        await dClient.shutdown()
        relHydrate()
        await vi.advanceTimersByTimeAsync(0)
        for (let t = 0; t < 6; t++) await Promise.resolve()
        // Also verify async-get (without ready()) shutdown abort via finish()'s #init fence!
        let relGetSd!: () => void
        const getSdGate = new Promise<void>((r) => {
          relGetSd = r
        })
        const getSdClient = new RatataClient('pk_dirty', {
          storage: {
            getItem: (k) => getSdGate.then(() => dBack.getItem(k)),
            setItem: () => {},
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
        })
        clientsToClean.push(getSdClient)
        await getSdClient.shutdown()
        relGetSd()
        for (let t = 0; t < 6; t++) await Promise.resolve()
        const getSdAborted = !getSdClient.isInitialized() && getSdClient.getDistinctId() !== 'disk_u'
        asyncSplitOk =
          !dClient.isInitialized() &&
          dClient.getDistinctId() !== 'disk_u' &&
          dReadyGetCalls === 0 &&
          getSdAborted
      } else {
        const flushPending = dClient.flush()
        relHydrate()
        await flushPending
        const allFlushedUuids = flushedBatchesD.flatMap((b) => b.batch.map((e) => e.uuid))
        asyncSplitOk = allFlushedUuids.includes('01941234-0000-7000-8000-000000000077')
        if (h.dirtyMask === 0) {
          dirtyMaskOk =
            noPreHydrateWrites &&
            dWrites === 0 &&
            dClient.getDistinctId() === 'disk_u' &&
            dClient.getDeviceId() === 'disk_dev' &&
            dClient.getSessionId() === 'disk_sid'
        } else if (h.dirtyMask === 1) {
          dirtyMaskOk =
            noPreHydrateWrites &&
            dWrites > 0 &&
            dClient.getDistinctId() === 'mem_u' &&
            dClient.getDeviceId() === 'disk_dev' &&
            dClient.getGroups()['disk_g'] === 'dg1'
        } else if (h.dirtyMask === 2) {
          dirtyMaskOk =
            noPreHydrateWrites &&
            dWrites > 0 &&
            dClient.getDistinctId() === 'disk_u' &&
            dClient.getGroups()['disk_g'] === 'dg1' &&
            dClient.getGroups()['mem_g'] === 'mg1'
        } else if (h.dirtyMask === 4) {
          const evSup = dClient.capture('sup_chk')
          dirtyMaskOk =
            noPreHydrateWrites &&
            dWrites > 0 &&
            dClient.getDistinctId() === 'disk_u' &&
            evSup?.properties['mem_s'] === 'ms1' &&
            evSup?.properties['disk_s'] === 'ds1'
        } else {
          dirtyMaskOk =
            noPreHydrateWrites &&
            dWrites > 0 &&
            dClient.getDistinctId() === 'disk_u' &&
            dClient.getSessionId() !== 'disk_sid'
        }
      }
      await dClient.shutdown()

      // Verify reset() BEFORE async hydration protects identity, session, groups, superProps, and deviceId (both false & true)
      let relRstHyd!: () => void
      const rstHydGate = new Promise<void>((r) => {
        relRstHyd = r
      })
      const rstHydClient = new RatataClient('pk_dirty', {
        storage: {
          ready: () => rstHydGate,
          getItem: (k) => dBack.getItem(k),
          setItem: () => {},
          removeItem: () => {},
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
      })
      clientsToClean.push(rstHydClient)
      await rstHydClient.reset({ reloadFlags: false })
      const postResetId = rstHydClient.getDistinctId()
      const postResetSid = rstHydClient.getSessionId()
      relRstHyd()
      await rstHydClient.ready()
      const evAfterRstHyd = rstHydClient.capture('after_rst')
      let relRstDev!: () => void
      const rstDevGate = new Promise<void>((r) => {
        relRstDev = r
      })
      const rstDevClient = new RatataClient('pk_dirty', {
        storage: {
          ready: () => rstDevGate,
          getItem: (k) => dBack.getItem(k),
          setItem: () => {},
          removeItem: () => {},
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
      })
      clientsToClean.push(rstDevClient)
      await rstDevClient.reset({ resetDeviceId: true, reloadFlags: false })
      const rotatedDevPreHyd = rstDevClient.getDeviceId()
      relRstDev()
      await rstDevClient.ready()
      const resetDirtyProtected =
        rstHydClient.getDistinctId() === postResetId &&
        rstHydClient.getDeviceId() === 'disk_dev' &&
        rstHydClient.getSessionId() === postResetSid &&
        Object.keys(rstHydClient.getGroups()).length === 0 &&
        evAfterRstHyd?.properties['disk_s'] === undefined &&
        rstDevClient.getDeviceId() === rotatedDevPreHyd &&
        rstDevClient.getDeviceId() !== 'disk_dev'
      await rstHydClient.shutdown()
      await rstDevClient.shutdown()
      dirtyMaskOk = dirtyMaskOk && resetDirtyProtected

      // (E) Reset variants (default undefined, no replay with 0 errors, rapid double reset generation guard, shutdown mid-reset)
      let rUpdateCalls = 0
      let rFlagCalls = 0
      const rErrs: RatataSdkError[] = []
      const flushResolvers: Array<() => void> = []
      const rClient = new RatataClient('pk_rst', {
        persistence: 'memory',
        preloadFeatureFlags: true,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        onError: (e) => rErrs.push(e),
        transport: {
          sendBatch: async () => ({ ok: true, status: 202 }),
          evaluateFlags: async () => {
            rFlagCalls += 1
            return { ok: true, status: 200, body: { flags: { rf: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'rr' } }
          },
        },
        replayController:
          h.resetVariant === 'no-replay'
            ? undefined
            : {
                start: () => {},
                stop: () => {},
                isActive: () => false,
                getStatus: () => ({ state: 'stopped', active: false }),
                flushBeforeIdentityReset: () =>
                  new Promise<void>((res) => {
                    flushResolvers.push(res)
                  }),
                updateSessionContext: () => {
                  rUpdateCalls += 1
                },
              },
      })
      clientsToClean.push(rClient)
      const rDev0 = rClient.getDeviceId()
      const rFlagsBefore = rFlagCalls
      let resetVariantOk = true
      if (h.resetVariant === 'default-undef') {
        const rp = rClient.reset()
        flushResolvers.shift()?.()
        await rp
        resetVariantOk = rClient.getDeviceId() === rDev0 && rFlagCalls > rFlagsBefore && rUpdateCalls === 1 && rErrs.length === 0
      } else if (h.resetVariant === 'no-replay') {
        await rClient.reset({ resetDeviceId: false, reloadFlags: true })
        resetVariantOk = rClient.getDeviceId() === rDev0 && rFlagCalls > rFlagsBefore && rErrs.length === 0
      } else if (h.resetVariant === 'rapid-double') {
        observe('reach', 'reset-gen-guarded')
        const rp1 = rClient.reset({ reloadFlags: false })
        const rp2 = rClient.reset({ reloadFlags: false })
        flushResolvers[0]?.()
        await rp1
        const afterFirst = rUpdateCalls === 0
        flushResolvers[1]?.()
        await rp2
        resetVariantOk = afterFirst && rUpdateCalls === 1 && rErrs.length === 0
      } else {
        const rp = rClient.reset({ reloadFlags: false })
        await rClient.shutdown()
        flushResolvers.shift()?.()
        await rp
        resetVariantOk = rUpdateCalls === 0 && rErrs.length === 0
      }
      await rClient.shutdown()

      // (F) Offline flag reload, offline scheduleFlagReload (0 timers!), setOnline(true), stale fail, ok:false+body, setPersonProperties/group targeting invalidation!
      let flagEdgeCasesOk = true
      if (runStatic) {
        const fEdgeErrs: RatataSdkError[] = []
        let fEdgeCalls = 0
        let fEdgeTimers = 0
        const fEdgeClock = {
          now: () => baseClock.now(),
          setTimeout: (fn: () => void, ms: number) => {
            fEdgeTimers += 1
            return baseClock.setTimeout(fn, ms)
          },
          clearTimeout: (handle: unknown) => baseClock.clearTimeout(handle),
        }
        let relStaleFail!: () => void
        const staleFailGate = new Promise<void>((r) => {
          relStaleFail = r
        })
        let relTargetRace1!: () => void
        const targetRace1Gate = new Promise<void>((r) => {
          relTargetRace1 = r
        })
        let relTargetRace2!: () => void
        const targetRace2Gate = new Promise<void>((r) => {
          relTargetRace2 = r
        })
        const fClient = new RatataClient('pk_fe', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          flagReloadDebounceMs: 25,
          online: false,
          clock: fEdgeClock,
          rng: makeRng(),
          onError: (e) => fEdgeErrs.push(e),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async (): Promise<TransportFlagsResult> => {
              fEdgeCalls += 1
              if (fEdgeCalls === 1) return { ok: false, status: 503, body: { flags: { bad: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'bad' } }
              if (fEdgeCalls === 2) {
                await staleFailGate
                return { ok: false, status: 500 }
              }
              if (fEdgeCalls === 3) {
                await targetRace1Gate
                return { ok: true, status: 200, body: { flags: { stale_set: true }, payloads: {}, errors_while_computing_flags: false, request_id: 's1' } }
              }
              if (fEdgeCalls === 4) {
                await targetRace2Gate
                return { ok: true, status: 200, body: { flags: { stale_grp: true }, payloads: {}, errors_while_computing_flags: false, request_id: 's2' } }
              }
              return { ok: true, status: 200, body: { flags: { ok_f: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'ok1' } }
            },
          },
        })
        clientsToClean.push(fClient)
        const offReloadRes = await fClient.reloadFeatureFlags()
        const offReloadSkipped = offReloadRes === undefined && fEdgeCalls === 0
        if (!offReloadSkipped) {
          flagEdgeCasesOk = false
          await fClient.shutdown()
        } else {
          fClient.setOnline(true)
          const onlineNotPendingNoop = fEdgeCalls === 0
          fClient.setOnline(false)
          const timersBeforeOffId = fEdgeTimers
          fClient.identify('u_off_pending')
          const noTimerWhileOffline = fEdgeTimers === timersBeforeOffId && fEdgeCalls === 0
          fClient.setOnline(true)
          await Promise.resolve()
          await Promise.resolve()
          const fetchedOnOnlineAnd503 =
            fEdgeCalls === 1 &&
            fClient.getFeatureFlag('bad', { sendEvent: false }) === undefined &&
            fEdgeErrs.length === 1 &&
            fEdgeErrs[0]!.code === 'flag_fetch_failed' &&
            fEdgeErrs[0]!.status === 503 &&
            !Object.hasOwn(fEdgeErrs[0]!, 'cause')
          const pStaleFail = fClient.reloadFeatureFlags()
          fClient.identify('u_newer')
          relStaleFail()
          const staleFailRes = await pStaleFail
          fClient.group('org', 'o1', { a: 1 })
          const pTarget1 = fClient.reloadFeatureFlags()
          fClient.setPersonProperties({ p: 1 })
          relTargetRace1()
          const target1Res = await pTarget1
          const pTarget2 = fClient.reloadFeatureFlags()
          fClient.group('org', 'o1', { b: 2 })
          relTargetRace2()
          const target2Res = await pTarget2
          await fClient.shutdown()
          flagEdgeCasesOk =
            offReloadSkipped &&
            onlineNotPendingNoop &&
            noTimerWhileOffline &&
            fetchedOnOnlineAnd503 &&
            staleFailRes === undefined &&
            fEdgeErrs.filter((e) => e.code === 'flag_fetch_failed').length === 1 &&
            target1Res === undefined &&
            target2Res === undefined
        }
      }

      // (G) Shutdown matrix (none / false / true-online / true-offline) + verify queue retry & flag debounce timers BOTH cancelled via clearTimeout!
      let sdBatches = 0
      let sdFlags = 0
      let sdClears = 0
      const sdErrs: RatataSdkError[] = []
      let sdRetryFailOnce = true
      const sdClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => baseClock.setTimeout(fn, ms),
        clearTimeout: (handle: unknown) => {
          sdClears += 1
          baseClock.clearTimeout(handle)
        },
      }
      const sdClient = new RatataClient('pk_sd', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        flagReloadDebounceMs: 100,
        retryBaseDelayMs: 100,
        retryJitterRatio: 0,
        online: h.shutdownFlushOpt !== 'true-offline',
        clock: sdClock,
        rng: makeRng(),
        onError: (e) => sdErrs.push(e),
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0) {
              sdClient.setOnline(false)
              return { ok: true, status: 202 }
            }
            sdBatches += 1
            if (sdRetryFailOnce && h.shutdownFlushOpt !== 'true-online') {
              sdRetryFailOnce = false
              return { ok: false, status: 500 }
            }
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => {
            sdFlags += 1
            return { ok: false }
          },
        },
      })
      clientsToClean.push(sdClient)
      sdClient.capture('sd_ev')
      if (h.shutdownFlushOpt === 'false') {
        await sdClient.flush() // triggers 500 -> schedules 100ms queue retry timer!
      }
      sdClient.setPersonProperties({ k: 1 }) // schedules 100ms flag debounce timer (when online)!
      const batchesBeforeSd = sdBatches
      const clearsBeforeSd = sdClears
      if (h.shutdownFlushOpt === 'none') await sdClient.shutdown()
      else if (h.shutdownFlushOpt === 'false') await sdClient.shutdown({ flush: false })
      else await sdClient.shutdown({ flush: true })
      const expectedSdClears =
        h.shutdownFlushOpt === 'false' ? 2 : h.shutdownFlushOpt === 'true-offline' ? 0 : 1
      const sdClearsMatched = sdClears === clearsBeforeSd + expectedSdClears
      const batchesRightAfterSd = sdBatches
      await vi.advanceTimersByTimeAsync(500) // neither queue retry nor flag debounce may fire after shutdown!
      const expectSdFlush = h.shutdownFlushOpt === 'true-online'
      const shutdownVariantOk =
        !sdClient.isInitialized() &&
        sdClearsMatched &&
        sdErrs.length === 0 &&
        (batchesRightAfterSd > batchesBeforeSd) === expectSdFlush &&
        sdBatches === batchesRightAfterSd &&
        sdFlags === 0
      observe('reach', 'shutdown-matrix-verified')

      observe('result', {
        defaultsWiredOk,
        bootstrapEdgeOk,
        corruptHydrationOk,
        dirtyMaskOk,
        asyncSplitOk,
        resetVariantOk,
        flagEdgeCasesOk,
        shutdownVariantOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      for (const c of clientsToClean) {
        try {
          await c.shutdown()
        } catch {
          // ignore mutant cleanup failure
        }
      }
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'client config and hydration', crash, undefined) ?? pass
    }
    return differs('result', 'client config and hydration', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects corrupted hydration',
      law: 'client config and hydration',
      history: { constructed: 'defaults-and-clean-hydration' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), corruptHydrationOk: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 3. Hydration races, cross-init/shutdown guards, replay error isolation, __proto__, bounds & pause resume
// ---------------------------------------------------------------------------

interface HydrationRaceHistory {
  readonly storageKind: 'sync' | 'async'
  readonly actorSeed: 'distinctId' | 'anonOnly' | 'groupsOnly' | 'empty'
  readonly raceAbort: 'reinit' | 'shutdown'
  readonly preResetReload: boolean
  readonly preResetPreload: boolean
}

const hydrationRaceArb: fc.Arbitrary<HydrationRaceHistory> = fc.record({
  storageKind: fc.constantFrom('sync' as const, 'async' as const),
  actorSeed: fc.constantFrom('distinctId' as const, 'anonOnly' as const, 'groupsOnly' as const, 'empty' as const),
  raceAbort: fc.constantFrom('reinit' as const, 'shutdown' as const),
  preResetReload: fc.boolean(),
  preResetPreload: fc.boolean(),
})

oracleProperty({
  id: 'client-hydration-races-and-isolation',
  owns: ['src/client.ts'],
  law: {
    statement:
      'Async storage hydration defers preloadFeatureFlags & online flushing, invalidates manual pre-hydration flag evaluations strictly when persisted actor changes, matches sync bootstrap.distinctId semantics, fences cross-init/post-shutdown async callbacks, merges granular superProperties/groups within MAX_GROUP_TYPES, isolates replay updateSessionContext errors and in-flight reset races, clones capture() return values, prevents __proto__ prototype hijacking, bounds non-finite config integers, and distinguishes auto-flush from explicit flush/shutdown unpause.',
    authority: 'docs/architecture.md §2.2, §2.8, PostHog #2623 & Iteration 2 Explorer 1–3 contracts',
    limits: 'Uses virtualized useOracleClock and deterministic async storage/transport gates.',
  },
  histories: {
    arbitrary: hydrationRaceArb,
    runs: 5,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'actor-changed-invalidated',
      'empty-actor-preserved',
      'bootstrap-parity',
      'cross-init-fenced',
      'shutdown-fenced',
      'pre-hydrate-granular-and-proto',
    ],
    constructed: [
      {
        name: 'async-distinct-reinit-full-matrix',
        enters: ['actor-changed-invalidated', 'bootstrap-parity', 'cross-init-fenced', 'pre-hydrate-granular-and-proto'],
        build: () => ({
          storageKind: 'async',
          actorSeed: 'distinctId',
          raceAbort: 'reinit',
          preResetReload: true,
          preResetPreload: true,
        }),
      },
      {
        name: 'sync-anon-shutdown-no-reload',
        enters: ['actor-changed-invalidated', 'bootstrap-parity', 'shutdown-fenced'],
        build: () => ({
          storageKind: 'sync',
          actorSeed: 'anonOnly',
          raceAbort: 'shutdown',
          preResetReload: false,
          preResetPreload: true,
        }),
      },
      {
        name: 'async-groups-only-reload-preload-false',
        enters: ['actor-changed-invalidated'],
        build: () => ({
          storageKind: 'async',
          actorSeed: 'groupsOnly',
          raceAbort: 'reinit',
          preResetReload: true,
          preResetPreload: false,
        }),
      },
      {
        name: 'async-empty-actor-preserved',
        enters: ['empty-actor-preserved'],
        build: () => ({
          storageKind: 'async',
          actorSeed: 'empty',
          raceAbort: 'shutdown',
          preResetReload: false,
          preResetPreload: false,
        }),
      },
    ],
  },
  model: (h) => {
    const actorChanges = h.actorSeed !== 'empty'
    return {
      manualPreHydrateEpoch: actorChanges ? 2 : 1,
      manualPreHydrateStaleDiscarded: actorChanges,
      manualPreHydrateTotalFlagReqs: actorChanges ? 2 : 1,
      bootstrapParity: {
        distinctId: 'bob',
        deviceId: 'dev_999',
        hasAnonOnFlagReq: false,
        persistedDistinctId: 'bob',
        persistedHasAnon: false,
      },
      abortFlagReturnedUndef: true,
      abortFlagErrorCount: 0,
      abortResetStaleUpdates: 0,
      abortFlushBatchesSent: 0,
      reinitReplayStillWorks: h.raceAbort === 'reinit',
      preResetPostHydrateFlagReqs: h.preResetReload && h.preResetPreload ? 1 : 0,
      staticInvariantsOk: true,
    }
  },
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 500 })
    const clients: RatataClient[] = []
    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()

      // 1. Manual pre-hydration reloadFeatureFlags() across all 4 actorSeed variants
      const mKeys = getStorageKeys('ratata', 'pk_man')
      const mRawState =
        h.actorSeed === 'distinctId'
          ? JSON.stringify({ distinctId: 'alice' })
          : h.actorSeed === 'anonOnly'
            ? JSON.stringify({ anonDistinctId: 'anon_a' })
            : h.actorSeed === 'groupsOnly'
              ? JSON.stringify({ groups: { org: 'o1' } })
              : null
      let relMan!: () => void
      const manGate = new Promise<void>((r) => {
        relMan = r
      })
      let relManFlag1!: () => void
      const manFlag1Gate = new Promise<void>((r) => {
        relManFlag1 = r
      })
      const manReqs: FlagsEvaluateRequest[] = []
      const manClient = new RatataClient('pk_man', {
        storage: {
          ready: () => manGate,
          getItem: (k) => (k === mKeys.stateKey ? mRawState : null),
          setItem: () => {},
          removeItem: () => {},
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        bootstrap: h.actorSeed === 'groupsOnly' ? { distinctId: 'u_keep' } : undefined,
        transport: {
          sendBatch: async () => ({ ok: true, status: 202 }),
          evaluateFlags: async (req): Promise<TransportFlagsResult> => {
            manReqs.push(req)
            if (manReqs.length === 1) {
              await manFlag1Gate
              return {
                ok: true,
                status: 200,
                body: { flags: { pre_flag: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'm1' },
              }
            }
            return {
              ok: true,
              status: 200,
              body: {
                flags: { post_flag: req.distinct_id },
                payloads: {},
                errors_while_computing_flags: false,
                request_id: 'm2',
              },
            }
          },
        },
      })
      clients.push(manClient)
      const pPreFlag = manClient.reloadFeatureFlags()
      relMan()
      await manClient.ready()
      relManFlag1()
      const preFlagRes = await pPreFlag
      await Promise.resolve()
      await Promise.resolve()
      if (h.actorSeed === 'empty') observe('reach', 'empty-actor-preserved')
      else observe('reach', 'actor-changed-invalidated')
      const manualPreHydrateEpoch = manClient.getIdentityEpoch()
      const manualPreHydrateStaleDiscarded =
        preFlagRes === undefined && manClient.getFeatureFlag('pre_flag', { sendEvent: false }) === undefined
      const manualPreHydrateTotalFlagReqs = manReqs.length
      await manClient.shutdown()

      // 2. Sync vs Async bootstrap.distinctId parity (F2 / M1 / BUG-14 / BUG-13)
      const bsKeys = getStorageKeys('ratata', 'pk_bsp')
      const bsMem = new MemoryStorageAdapter()
      bsMem.setItem(
        bsKeys.stateKey,
        JSON.stringify({
          distinctId: 'alice',
          anonDistinctId: 'alice_anon',
          isIdentified: true,
          deviceId: 'dev_999',
        }),
      )
      let relBs!: () => void
      const bsGate = new Promise<void>((r) => {
        relBs = r
      })
      const bsReqs: FlagsEvaluateRequest[] = []
      const bsClient = new RatataClient('pk_bsp', {
        storage:
          h.storageKind === 'sync'
            ? bsMem
            : {
                ready: () => bsGate,
                getItem: (k) => bsMem.getItem(k),
                setItem: (k, v) => bsMem.setItem(k, v),
                removeItem: (k) => bsMem.removeItem(k),
              },
        preloadFeatureFlags: true,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        bootstrap: { distinctId: 'bob', isIdentified: true },
        transport: {
          sendBatch: async () => ({ ok: true, status: 202 }),
          evaluateFlags: async (req) => {
            bsReqs.push(req)
            return {
              ok: true,
              status: 200,
              body: { flags: { ok: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'bs1' },
            }
          },
        },
      })
      clients.push(bsClient)
      if (h.storageKind === 'async') relBs()
      await bsClient.ready()
      await Promise.resolve()
      const persistedBs = JSON.parse(bsMem.getItem(bsKeys.stateKey) ?? '{}') as Record<string, unknown>
      const bootstrapParity = {
        distinctId: bsClient.getDistinctId(),
        deviceId: bsClient.getDeviceId(),
        hasAnonOnFlagReq: bsReqs[0] !== undefined && Object.hasOwn(bsReqs[0], 'anon_distinct_id'),
        persistedDistinctId: persistedBs['distinctId'],
        persistedHasAnon: Object.hasOwn(persistedBs, 'anonDistinctId'),
      }
      observe('reach', 'bootstrap-parity')
      await bsClient.shutdown()

      // 3. Cross-init & post-shutdown async fences (reloadFeatureFlags, reset(), flush())
      // Separate flag reload client from reset() so token {epoch:1, seq:1} collides directly without reset masking!
      let relAbortFlag!: () => void
      const abortFlagGate = new Promise<void>((r) => {
        relAbortFlag = r
      })
      let relAbortFlag2!: () => void
      const abortFlag2Gate = new Promise<void>((r) => {
        relAbortFlag2 = r
      })
      const abortErrs: RatataSdkError[] = []
      const abortFlagClient = new RatataClient('pk_abf1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        onError: (e) => abortErrs.push(e),
        transport: {
          sendBatch: async () => ({ ok: true, status: 202 }),
          evaluateFlags: async () => {
            await abortFlagGate
            return h.raceAbort === 'reinit'
              ? { ok: true, status: 200, body: { flags: { leaked_pk1: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'l1' } }
              : { ok: false, status: 500 }
          },
        },
      })
      clients.push(abortFlagClient)
      const pAbortFlag = abortFlagClient.reloadFeatureFlags() // gen=1, token={epoch:1, seq:1}
      let pAbortFlag2: Promise<FlagsEvaluateResponse | undefined> | undefined
      if (h.raceAbort === 'reinit') {
        abortFlagClient.init('pk_abf2', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => abortErrs.push(e),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              await abortFlag2Gate
              return { ok: true, status: 200, body: { flags: { pk2_ok: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'l2' } }
            },
          },
        })
        // Start gen=2 flag eval so pk_abf2's FeatureFlagStore ALSO has {epoch:1, seq:1} (colliding with pk_abf1's token!)
        pAbortFlag2 = abortFlagClient.reloadFeatureFlags()
      } else {
        await abortFlagClient.shutdown()
      }
      relAbortFlag()
      const abortFlagRes = await pAbortFlag
      const leakedIntoPk2 =
        h.raceAbort === 'reinit' && abortFlagClient.getFeatureFlag('leaked_pk1', { sendEvent: false }) !== undefined
      relAbortFlag2()
      if (pAbortFlag2) await pAbortFlag2
      await abortFlagClient.shutdown()

      // Separate reset() + flush() cross-init / post-shutdown fence client
      let relAbortReset!: () => void
      const abortResetGate = new Promise<void>((r) => {
        relAbortReset = r
      })
      let relAbortHyd!: () => void
      const abortHydGate = new Promise<void>((r) => {
        relAbortHyd = r
      })
      let abortBatchCount = 0
      let replay2Updates = 0
      const abortClient = new RatataClient('pk_ab1', {
        storage: {
          ready: () => abortHydGate,
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        onError: (e) => abortErrs.push(e),
        transport: {
          sendBatch: async () => {
            abortBatchCount += 1
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        replayController: {
          start: () => {},
          stop: () => {},
          isActive: () => false,
          getStatus: () => ({ state: 'stopped', active: false }),
          flushBeforeIdentityReset: () => abortResetGate,
          updateSessionContext: () => {
            replay2Updates += 100
          },
        },
      })
      clients.push(abortClient)
      abortClient.capture('queued_before_abort')
      const pAbortFlush = abortClient.flush()
      const pAbortReset = abortClient.reset({ reloadFlags: false })

      if (h.raceAbort === 'reinit') {
        observe('reach', 'cross-init-fenced')
        abortClient.init('pk_ab2', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          flushAt: 50,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => abortErrs.push(e),
          transport: {
            sendBatch: async () => {
              abortBatchCount += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => false,
            getStatus: () => ({ state: 'stopped', active: false }),
            flushBeforeIdentityReset: () => {},
            updateSessionContext: () => {
              replay2Updates += 1
            },
          },
        })
        // Queue an un-flushed event on gen 2 so gen 1's waking flush() WOULD send it without gen !== this.#initGen!
        abortClient.capture('ev_gen2_must_not_flush_from_gen1')
      } else {
        observe('reach', 'shutdown-fenced')
        await abortClient.shutdown()
      }
      relAbortReset()
      relAbortHyd()
      await Promise.all([pAbortReset, pAbortFlush])
      const abortResetStaleUpdates = replay2Updates
      const abortFlushBatchesSent = abortBatchCount
      let reinitReplayStillWorks = false
      if (h.raceAbort === 'reinit') {
        abortClient.identify('u_gen2')
        reinitReplayStillWorks = replay2Updates === 1 && !leakedIntoPk2
      }
      const abortFlagErrorCount = abortErrs.filter((e) => e.code === 'flag_fetch_failed').length
      await abortClient.shutdown()

      // 4. Pre-hydration reset() reloadFlags × preloadFeatureFlags matrix
      let relPr!: () => void
      const prGate = new Promise<void>((r) => {
        relPr = r
      })
      let prFlagReqs = 0
      const prClient = new RatataClient('pk_pr', {
        storage: {
          ready: () => prGate,
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        preloadFeatureFlags: h.preResetPreload,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: {
          sendBatch: async () => ({ ok: true, status: 202 }),
          evaluateFlags: async () => {
            prFlagReqs += 1
            return { ok: true, status: 200, body: { flags: { ok: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'pr1' } }
          },
        },
      })
      clients.push(prClient)
      prClient.identify('pre_id_before_reset') // sets #reloadOnHydrate = true even when preloadFeatureFlags = false!
      await prClient.reset({ reloadFlags: h.preResetReload })
      const prPreHydCount = prFlagReqs
      relPr()
      await prClient.ready()
      await Promise.resolve()
      const preResetPostHydrateFlagReqs = prPreHydCount === 0 ? prFlagReqs : -1
      await prClient.shutdown()

      // 5. Granular pre-hydration merge, setOnline deferral, replay error isolation, capture clone, __proto__, bounds & pause resume
      let staticInvariantsOk = true
      if (
        h.storageKind === 'async' &&
        h.actorSeed === 'distinctId' &&
        h.raceAbort === 'reinit' &&
        h.preResetReload &&
        h.preResetPreload
      ) {
        observe('reach', 'pre-hydrate-granular-and-proto')

        // 5a. Granular superProperties tombstones + 7 persisted groups capped to 5 + __proto__ hydrated
        const gKeys = getStorageKeys('ratata', 'pk_gran')
        const gMem = new MemoryStorageAdapter()
        gMem.setItem(
          gKeys.stateKey,
          JSON.stringify(
            JSON.parse(
              '{"distinctId":"hyd_u","groups":{"g1":"d1","g2":"d2","g3":"d3","g4":"d4","g5":"d5","g6":"d6","g7":"d7"},"superProperties":{"disk_rm":"del","disk_ov":"old","re_add":"old_re","disk_keep":"yes","__proto__":{"h":1}}}',
            ),
          ),
        )
        let relG!: () => void
        const gGate = new Promise<void>((r) => {
          relG = r
        })
        const gClient = new RatataClient('pk_gran', {
          storage: {
            ready: () => gGate,
            getItem: (k) => gMem.getItem(k),
            setItem: (k, v) => gMem.setItem(k, v),
            removeItem: (k) => gMem.removeItem(k),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
        })
        clients.push(gClient)
        gClient.unregister('disk_rm')
        gClient.register({ disk_ov: 'mem', added: 1 })
        gClient.unregister('re_add')
        gClient.register({ re_add: 'back' })
        gClient.register({ tmp: 1 })
        gClient.unregister('tmp')
        gClient.group('mem_g', 'mk1')
        gClient.group('g1', 'ov1')
        relG()
        await gClient.ready()
        const gMerged = gClient.getGroups()
        const gEv = gClient.capture('check_gran')!
        const gPersisted = JSON.parse(gMem.getItem(gKeys.stateKey) ?? '{}') as Record<string, unknown>
        const gSupP = gPersisted['superProperties'] as Record<string, unknown>
        const granularOk =
          Object.keys(gMerged).length === 5 &&
          gMerged['mem_g'] === 'mk1' &&
          gMerged['g1'] === 'ov1' &&
          gMerged['g2'] === 'd2' &&
          gMerged['g3'] === 'd3' &&
          gMerged['g4'] === 'd4' &&
          gMerged['g5'] === undefined &&
          gMerged['g6'] === undefined &&
          gMerged['g7'] === undefined &&
          gEv.properties['disk_rm'] === undefined &&
          gEv.properties['disk_ov'] === 'mem' &&
          gEv.properties['added'] === 1 &&
          gEv.properties['re_add'] === 'back' &&
          gEv.properties['tmp'] === undefined &&
          gEv.properties['disk_keep'] === 'yes' &&
          Object.getPrototypeOf(gEv.properties) === Object.prototype &&
          Object.hasOwn(gEv.properties, '__proto__') &&
          !('h' in gEv.properties) &&
          gSupP['disk_rm'] === undefined &&
          gSupP['disk_keep'] === 'yes' &&
          gSupP['re_add'] === 'back'
        await gClient.shutdown()

        // 5b. Pre-hydration setOnline(true/false) deferral (BUG-08)
        const oKeys = getStorageKeys('ratata', 'pk_onl')
        const oMem = new MemoryStorageAdapter()
        oMem.setItem(
          oKeys.queueKey,
          JSON.stringify([
            { uuid: '01941234-0000-7000-8000-000000000010', event: 'P10', distinct_id: 'u', timestamp: '2023-11-14T22:13:20.000Z', seq: 1, properties: {} },
            { uuid: '01941234-0000-7000-8000-000000000011', event: 'P11', distinct_id: 'u', timestamp: '2023-11-14T22:13:21.000Z', seq: 2, properties: {} },
          ]),
        )
        let relO1!: () => void
        const oGate1 = new Promise<void>((r) => {
          relO1 = r
        })
        const oBatches: string[] = []
        let oFlags1 = 0
        const oClient1 = new RatataClient('pk_onl', {
          storage: { ready: () => oGate1, getItem: (k) => oMem.getItem(k), setItem: (k, v) => oMem.setItem(k, v), removeItem: (k) => oMem.removeItem(k) },
          online: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async (b) => {
              for (const ev of b.batch) oBatches.push(ev.event)
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => {
              oFlags1 += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'o1' } }
            },
          },
        })
        clients.push(oClient1)
        oClient1.capture('startup_ev')
        oClient1.setOnline(true)
        const zeroBeforeHyd1 = oBatches.length === 0 && oFlags1 === 0
        relO1()
        await oClient1.ready()
        await Promise.resolve()
        await Promise.resolve()
        const orderedAfterHyd1 =
          JSON.stringify(oBatches) === JSON.stringify(['P10', 'P11', 'startup_ev']) &&
          oClient1.getQueueSize() === 0 &&
          oFlags1 === 0 // no pending flag reload -> 0 flag requests!
        await oClient1.shutdown()

        // Pre-hydration setOnline(true) then setOnline(false) -> 0 batches after hydration;
        // Pre-hydration online:false + identify('u') + setOnline(true) -> 1 flag reload after hydration!
        let relO2!: () => void
        const oGate2 = new Promise<void>((r) => {
          relO2 = r
        })
        let o2Batches = 0
        const oClient2 = new RatataClient('pk_onl2', {
          storage: { ready: () => oGate2, getItem: (k) => (k === getStorageKeys('ratata', 'pk_onl2').queueKey ? oMem.getItem(oKeys.queueKey) : null), setItem: () => {}, removeItem: () => {} },
          online: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              o2Batches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(oClient2)
        oClient2.capture('x')
        oClient2.setOnline(true)
        oClient2.setOnline(false)
        relO2()
        await oClient2.ready()
        await oClient2.flush()
        const toggleBackOffNoFlush = o2Batches === 0
        await oClient2.shutdown()

        let relO3!: () => void
        const oGate3 = new Promise<void>((r) => {
          relO3 = r
        })
        let o3Flags = 0
        let o3Batches = 0
        const oClient3 = new RatataClient('pk_onl3', {
          storage: { ready: () => oGate3, getItem: () => null, setItem: () => {}, removeItem: () => {} },
          online: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              o3Batches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => {
              o3Flags += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'o3' } }
            },
          },
        })
        clients.push(oClient3)
        oClient3.identify('u_o3')
        oClient3.setOnline(true)
        const o3ZeroPre = o3Flags === 0
        relO3()
        await oClient3.ready()
        await Promise.resolve()
        const o3ReloadedAfterHyd = o3ZeroPre && o3Flags === 1 && o3Batches > 0
        await oClient3.shutdown()

        // online:true -> setOnline(false) pre-hydration -> flush() sends 0 batches
        let relO4!: () => void
        const oGate4 = new Promise<void>((r) => {
          relO4 = r
        })
        let o4Batches = 0
        const oClient4 = new RatataClient('pk_onl4', {
          storage: { ready: () => oGate4, getItem: () => null, setItem: () => {}, removeItem: () => {} },
          online: true,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              o4Batches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(oClient4)
        oClient4.capture('c4')
        oClient4.setOnline(false)
        relO4()
        await oClient4.ready()
        await oClient4.flush()
        const goOffPreHydNoFlush = o4Batches === 0
        await oClient4.shutdown()

        // online:true, preloadFeatureFlags:false, empty async storage -> pre-hydration identify defers flag reload until ready() (kills M583!)
        let relO5!: () => void
        const oGate5 = new Promise<void>((r) => {
          relO5 = r
        })
        let o5Flags = 0
        const oClient5 = new RatataClient('pk_onl5', {
          storage: { ready: () => oGate5, getItem: () => null, setItem: () => {}, removeItem: () => {} },
          online: true,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              o5Flags += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'o5' } }
            },
          },
        })
        clients.push(oClient5)
        oClient5.identify('u_pre_onl')
        const o5ZeroPre = o5Flags === 0
        relO5()
        await oClient5.ready()
        await Promise.resolve()
        const onlinePreHydIdentifyReloaded = o5ZeroPre && o5Flags === 1
        await oClient5.shutdown()

        // online:true -> setOnline(true) pre-hydration MUST NOT toggle queue offline and spuriously flush below flushAt on ready()
        let relO6!: () => void
        const oGate6 = new Promise<void>((r) => {
          relO6 = r
        })
        let o6Batches = 0
        const oClient6 = new RatataClient('pk_onl6', {
          storage: { ready: () => oGate6, getItem: () => null, setItem: () => {}, removeItem: () => {} },
          online: true,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          flushAt: 20,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              o6Batches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(oClient6)
        oClient6.capture('c6')
        oClient6.setOnline(true)
        relO6()
        await oClient6.ready()
        await Promise.resolve()
        await Promise.resolve()
        const redundantPreHydOnlineNoFlush = o6Batches === 0
        await oClient6.shutdown()

        const setOnlineDeferOk =
          zeroBeforeHyd1 &&
          orderedAfterHyd1 &&
          toggleBackOffNoFlush &&
          o3ReloadedAfterHyd &&
          goOffPreHydNoFlush &&
          onlinePreHydIdentifyReloaded &&
          redundantPreHydOnlineNoFlush

        // 5c. Replay updateSessionContext throw isolation + in-flight reset suppression (HIGH-6 / MEDIUM-5)
        const rcErrs: RatataSdkError[] = []
        const updBoom = new Error('update-ctx-boom')
        let rcFlagCalls = 0
        const rcThrowClient = new RatataClient('pk_rct', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => rcErrs.push(e),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              rcFlagCalls += 1
              return { ok: false }
            },
          },
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: () => {},
            updateSessionContext: () => {
              throw updBoom
            },
          },
        })
        clients.push(rcThrowClient)
        const evIdleThrow = rcThrowClient.capture('idle_ev', undefined, {
          timestamp: baseClock.now() + 2_000_000,
        })
        rcThrowClient.identify('u_throw')
        await rcThrowClient.reset({ reloadFlags: false })
        const replayThrowIsolatedOk =
          evIdleThrow !== undefined &&
          rcThrowClient.getQueueSize() >= 2 &&
          rcFlagCalls === 1 &&
          rcErrs.filter((e) => e.code === 'replay_error' && e.cause === updBoom).length === 3
        await rcThrowClient.shutdown()

        const timeline: string[] = []
        let relResetOrder!: () => void
        const resetOrderGate = new Promise<void>((r) => {
          relResetOrder = r
        })
        const rcOrderClient = new RatataClient('pk_rco', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: async (prev) => {
              timeline.push(`flush_start:${prev.distinctId}`)
              await resetOrderGate
              timeline.push(`flush_end:${prev.distinctId}`)
            },
            updateSessionContext: (next) => {
              timeline.push(`update:${next.distinctId}`)
            },
          },
        })
        clients.push(rcOrderClient)
        rcOrderClient.identify('user_a')
        timeline.length = 0
        const pOrderReset = rcOrderClient.reset({ reloadFlags: false })
        rcOrderClient.identify('user_b')
        rcOrderClient.capture('rot_mid', undefined, { timestamp: baseClock.now() + 2_000_000 })
        relResetOrder()
        await pOrderReset
        const replayResetSuppressionOk =
          JSON.stringify(timeline) === JSON.stringify(['flush_start:user_a', 'flush_end:user_a', 'update:user_b'])
        await rcOrderClient.shutdown()

        // 5d. Immutable capture() return (BUG-17) + __proto__ safety (HIGH-4 / HIGH-5)
        const capBatches: IngestBatch[] = []
        const protoFlagReqs: FlagsEvaluateRequest[] = []
        const pClient = new RatataClient('pk_pro', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async (b) => {
              capBatches.push(b)
              return { ok: true, status: 202 }
            },
            evaluateFlags: async (req) => {
              protoFlagReqs.push(req)
              return { ok: false }
            },
          },
        })
        clients.push(pClient)
        const retEv = pClient.capture('mut_test', { top: 'orig', nested: { v: 1 } })!
        retEv.properties['top'] = 'MUTATED'
        ;(retEv.properties['nested'] as Record<string, JsonValue>)['v'] = 999
        await pClient.flush()
        const flushedMutEv = capBatches[0]!.batch[0]!
        const captureReturnClonedOk =
          flushedMutEv.properties['top'] === 'orig' &&
          (flushedMutEv.properties['nested'] as Record<string, JsonValue>)['v'] === 1

        pClient.group('__proto__', 'evil_key', { polluted_prop: 'PWNED' })
        const epochAfterProto1 = pClient.getIdentityEpoch()
        pClient.group('__proto__', 'evil_key', { extra: 2 }) // repeat same key -> NO epoch bump!
        const epochAfterProto2 = pClient.getIdentityEpoch()
        pClient.group('g2', 'k2')
        pClient.group('g3', 'k3')
        pClient.group('g4', 'k4')
        pClient.group('g5', 'k5')
        pClient.group('g6_over', 'k6') // rejected because __proto__ counted toward MAX_GROUP_TYPES=5!
        const pGrps = pClient.getGroups()
        await pClient.reloadFeatureFlags()
        const lastPReq = protoFlagReqs[protoFlagReqs.length - 1]!
        pClient.register(JSON.parse('{"__proto__":{"r":1}}') as PropertyMap)
        pClient.registerOnce(JSON.parse('{"__proto__":{"r2":2}}') as PropertyMap)
        const pEv = pClient.capture(
          'proto_ev',
          JSON.parse('{"__proto__":{"isAdmin":true},"nested":{"__proto__":{"p":1}}}') as PropertyMap,
        )!
        const protoClientOk =
          Object.getPrototypeOf(pGrps) === Object.prototype &&
          Object.hasOwn(pGrps, '__proto__') &&
          pGrps['__proto__'] === 'evil_key' &&
          Object.keys(pGrps).length === 5 &&
          pGrps['g6_over'] === undefined &&
          epochAfterProto2 === epochAfterProto1 &&
          Object.getPrototypeOf(lastPReq.group_properties) === Object.prototype &&
          Object.hasOwn(lastPReq.group_properties, '__proto__') &&
          !('polluted_prop' in lastPReq.group_properties) &&
          Object.getPrototypeOf(pEv.properties) === Object.prototype &&
          Object.hasOwn(pEv.properties, '__proto__') &&
          !('isAdmin' in pEv.properties) &&
          !('r' in pEv.properties) &&
          Object.getPrototypeOf(pEv.properties['nested']) === Object.prototype &&
          !('p' in (pEv.properties['nested'] as Record<string, JsonValue>))
        await pClient.shutdown()

        // 5e. Numeric config bounds (BUG-09) & client retry_exhausted_paused resume (BUG-04)
        let nbCalls = 0
        const nbLens: number[] = []
        const nbClient = new RatataClient('pk_nb', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 1_000,
          flushAt: Number.NaN, // default 20
          maxBatchSize: 1.9, // floors to 1
          maxBatchBytes: Number.NaN, // default 1_048_576
          maxQueueEvents: Number.NaN, // default 1_000
          maxQueueBytes: Number.NaN, // default 2_097_152
          retryMaxAttempts: 1,
          retryBaseDelayMs: 500,
          retryJitterRatio: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async (b) => {
              nbCalls += 1
              nbLens.push(b.batch.length)
              if (nbCalls === 1) return { ok: false, status: 500 } // pauses!
              if (nbCalls === 2) return { ok: true, status: 202 } // unpaused by bare client.flush()
              if (nbCalls === 3) return { ok: false, status: 429, headers: { 'Retry-After': '60' } } // pauses with 60s Retry-After!
              return { ok: true, status: 202 } // unpaused+bypassed by shutdown({ flush: true })!
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(nbClient)
        nbClient.capture('nb1')
        await nbClient.flush() // fail #1 -> retry_exhausted_paused!
        // Auto-flush from capture({ sendInstantly: true }) and periodic flush timer MUST stay paused!
        nbClient.capture('nb2', undefined, { sendInstantly: true })
        await vi.advanceTimersByTimeAsync(1_100)
        const autoFlushesStayedPaused = nbCalls === 1
        // Bare explicit client.flush() unpauses and delivers (maxBatchSize floored to 1 -> delivers nb1 then fails #3 on nb2!)
        await nbClient.flush()
        const bareFlushUnpaused = nbCalls === 3 && nbLens[0] === 1 && nbLens[1] === 1 && nbClient.getQueueSize() === 1
        // Now paused with active 60s Retry-After -> bare flush() unpauses without sending early; shutdown({ flush: true }) uses ignoreBackoff: true and delivers immediately!
        await nbClient.flush()
        const bareFlushRespectedRa = nbCalls === 3
        await nbClient.shutdown({ flush: true })
        const shutdownBypassedBackoff = nbCalls === 4 && nbClient.getQueueSize() === 0

        const nanDefClient = new RatataClient('pk_nd', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          maxBatchSize: Number.NaN,
          retryMaxAttempts: Number.NaN,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(nanDefClient)
        nanDefClient.capture('ok1')
        await nanDefClient.flush()
        const nanDefOk = nanDefClient.getQueueSize() === 0
        await nanDefClient.shutdown()

        const boundsAndResumeOk =
          autoFlushesStayedPaused &&
          bareFlushUnpaused &&
          bareFlushRespectedRa &&
          shutdownBypassedBackoff &&
          nanDefOk

        // 5f. Iteration 3 fixes:
        // (1) shutdown({ flush: true }) + concurrent re-init() preserves Gen 2 & leaks 0 zombie timers + pre-hydration preload cancel
        let relSdBatch!: () => void
        const sdBatchGate = new Promise<void>((r) => {
          relSdBatch = r
        })
        const sdErrs: RatataSdkError[] = []
        let sdPk2Batches = 0
        const sdClient = new RatataClient('pk_sd1', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 1_000,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => sdErrs.push(e),
          transport: {
            sendBatch: async (b) => {
              if (b.api_key === 'pk_sd1') {
                await sdBatchGate
                return { ok: true, status: 202 }
              }
              sdPk2Batches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(sdClient)
        sdClient.capture('ev_sd1')
        const pSd = sdClient.shutdown({ flush: true })
        sdClient.init('pk_sd2', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 1_000,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => sdErrs.push(e),
          transport: {
            sendBatch: async () => {
              sdPk2Batches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        relSdBatch()
        await pSd
        const sdGen2Alive = sdClient.isInitialized() && sdClient.capture('ev_sd2') !== undefined
        await vi.advanceTimersByTimeAsync(1_100)
        const sdGen2FlushedNoZombie = sdPk2Batches === 1 && sdErrs.length === 0
        await sdClient.shutdown()

        // Pre-hydration shutdown({ flush: true }) cancels preloadFeatureFlags (0 flag calls) while flushing persisted events
        const sdHydKeys = getStorageKeys('ratata', 'pk_sdhyd')
        const sdHydMem = new MemoryStorageAdapter()
        sdHydMem.setItem(
          sdHydKeys.queueKey,
          JSON.stringify([
            { uuid: '01941234-0000-7000-8000-000000000099', event: 'persisted_sd', distinct_id: 'u', timestamp: '2023-11-14T22:13:20.000Z', seq: 1, properties: {} },
          ]),
        )
        let relSdHyd!: () => void
        const sdHydGate = new Promise<void>((r) => {
          relSdHyd = r
        })
        let sdHydFlagCalls = 0
        let sdHydBatchCalls = 0
        const sdHydClient = new RatataClient('pk_sdhyd', {
          storage: {
            ready: () => sdHydGate,
            getItem: (k) => sdHydMem.getItem(k),
            setItem: (k, v) => sdHydMem.setItem(k, v),
            removeItem: (k) => sdHydMem.removeItem(k),
          },
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              sdHydBatchCalls += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => {
              sdHydFlagCalls += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'sdh' } }
            },
          },
        })
        clients.push(sdHydClient)
        const pSdHyd = sdHydClient.shutdown({ flush: true })
        relSdHyd()
        await pSdHyd
        const shutdownFenceOk =
          sdGen2Alive && sdGen2FlushedNoZombie && sdHydBatchCalls === 1 && sdHydFlagCalls === 0

        // (4) Offline cold-start preloadFeatureFlags: true -> setOnline(true) across memory, sync, async (and no redundant reload after loaded)
        const checkOfflinePreload = async (mode: 'memory' | 'sync' | 'async-after' | 'async-before'): Promise<boolean> => {
          let relOff!: () => void
          const offGate = new Promise<void>((r) => {
            relOff = r
          })
          let flagCalls = 0
          const memStg = new MemoryStorageAdapter()
          const c = new RatataClient(`pk_off_${mode}`, {
            persistence: mode === 'memory' ? 'memory' : 'storage',
            storage:
              mode === 'sync'
                ? memStg
                : mode === 'memory'
                  ? undefined
                  : {
                      ready: () => offGate,
                      getItem: (k) => memStg.getItem(k),
                      setItem: (k, v) => memStg.setItem(k, v),
                      removeItem: (k) => memStg.removeItem(k),
                    },
            online: false,
            preloadFeatureFlags: true,
            flushIntervalMs: 0,
            clock: baseClock,
            rng: makeRng(),
            transport: {
              sendBatch: async () => ({ ok: true, status: 202 }),
              evaluateFlags: async () => {
                flagCalls += 1
                return { ok: true, status: 200, body: { flags: { ok: true }, payloads: {}, errors_while_computing_flags: false, request_id: `off_${flagCalls}` } }
              },
            },
          })
          clients.push(c)
          if (mode === 'async-before') {
            c.setOnline(true)
            const zeroBefore = flagCalls === 0
            relOff()
            await c.ready()
            await Promise.resolve()
            await Promise.resolve()
            c.setOnline(false)
            c.setOnline(true)
            await Promise.resolve()
            await c.shutdown()
            return zeroBefore && flagCalls === 1
          }
          if (mode === 'async-after') relOff()
          await c.ready()
          const zeroOffline = flagCalls === 0
          c.setOnline(true)
          await Promise.resolve()
          await Promise.resolve()
          const oneAfterOnline = flagCalls === 1 && c.getFeatureFlag('ok', { sendEvent: false }) === true
          // Subsequent offline/online toggle after flags loaded MUST NOT redundantly reload!
          c.setOnline(false)
          c.setOnline(true)
          await Promise.resolve()
          await c.shutdown()
          return zeroOffline && oneAfterOnline && flagCalls === 1
        }
        // Also verify online cold-start (memory + sync) clears #reloadOnHydrate so subsequent setOnline(false)->setOnline(true) does NOT reload!
        let onlMemFlags = 0
        const onlMemC = new RatataClient('pk_onl_mem', {
          persistence: 'memory',
          online: true,
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              onlMemFlags += 1
              return { ok: true, status: 200, body: { flags: { ok: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'om' } }
            },
          },
        })
        clients.push(onlMemC)
        await Promise.resolve()
        await Promise.resolve()
        onlMemC.setOnline(false)
        onlMemC.setOnline(true)
        await Promise.resolve()
        await onlMemC.shutdown()
        const offlinePreloadOk =
          (await checkOfflinePreload('memory')) &&
          (await checkOfflinePreload('sync')) &&
          (await checkOfflinePreload('async-after')) &&
          (await checkOfflinePreload('async-before')) &&
          onlMemFlags === 1

        // (5) Pre-hydration registerOnce() preservation vs register() overrides (exact sync/async parity)
        const roKeys = getStorageKeys('ratata', 'pk_ro')
        const roSeed = JSON.stringify({
          distinctId: 'u_once',
          superProperties: {
            plan: 'enterprise',
            tier: 'gold',
            defKey: 'unset',
            overKey: 'old',
            regThenOnce: 'disk',
            onceChain: 'disk',
          },
        })
        const runRegOnceScenario = async (isAsync: boolean): Promise<Record<string, unknown>> => {
          const m = new MemoryStorageAdapter()
          m.setItem(roKeys.stateKey, roSeed)
          let relRo!: () => void
          const roGate = new Promise<void>((r) => {
            relRo = r
          })
          const c = new RatataClient('pk_ro', {
            storage: isAsync
              ? { ready: () => roGate, getItem: (k) => m.getItem(k), setItem: (k, v) => m.setItem(k, v), removeItem: (k) => m.removeItem(k) }
              : m,
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            clock: baseClock,
            rng: makeRng(),
          })
          clients.push(c)
          c.registerOnce({ plan: 'free_fallback', brand_new: 'hello' })
          c.registerOnce({ tier: 'bronze_override', defKey: 'real' }, 'unset')
          c.registerOnce({ overKey: 'once_v' })
          c.register({ overKey: 'forced' })
          c.register({ regThenOnce: 'tmp' })
          c.registerOnce({ regThenOnce: 'pro' }, 'tmp')
          c.registerOnce({ onceChain: 'v1' })
          c.registerOnce({ onceChain: 'v2' }, 'v1')
          c.registerOnce({ onceNewChain: 'v1' })
          c.registerOnce({ onceNewChain: 'v2' }, 'v1')
          if (isAsync) relRo()
          await c.ready()
          const ev = c.capture('ro_chk')!
          await c.shutdown()
          return {
            plan: ev.properties['plan'],
            tier: ev.properties['tier'],
            defKey: ev.properties['defKey'],
            brand_new: ev.properties['brand_new'],
            overKey: ev.properties['overKey'],
            regThenOnce: ev.properties['regThenOnce'],
            onceChain: ev.properties['onceChain'],
            onceNewChain: ev.properties['onceNewChain'],
          }
        }
        const roSync = await runRegOnceScenario(false)
        const roAsync = await runRegOnceScenario(true)
        const preHydrateRegisterOnceOk =
          JSON.stringify(roSync) === JSON.stringify(roAsync) &&
          roAsync['plan'] === 'enterprise' &&
          roAsync['tier'] === 'gold' &&
          roAsync['defKey'] === 'real' &&
          roAsync['brand_new'] === 'hello' &&
          roAsync['overKey'] === 'forced' &&
          roAsync['regThenOnce'] === 'pro' &&
          roAsync['onceChain'] === 'disk' &&
          roAsync['onceNewChain'] === 'v2'

        // (8) flushIntervalMs Infinity/NaN disables timer; >32-bit finite caps to 2_147_483_647
        const fiDelays: number[] = []
        const fiClock = {
          now: () => baseClock.now(),
          setTimeout: (fn: () => void, ms: number) => {
            fiDelays.push(ms)
            return baseClock.setTimeout(fn, ms)
          },
          clearTimeout: (hnd: unknown) => baseClock.clearTimeout(hnd),
        }
        const fiInf = new RatataClient('pk_fi1', { persistence: 'memory', preloadFeatureFlags: false, flushIntervalMs: Number.POSITIVE_INFINITY, clock: fiClock, rng: makeRng() })
        clients.push(fiInf)
        await fiInf.shutdown()
        const fiCap = new RatataClient('pk_fi2', { persistence: 'memory', preloadFeatureFlags: false, flushIntervalMs: 5_000_000_000, clock: fiClock, rng: makeRng() })
        clients.push(fiCap)
        await fiCap.shutdown()
        const flushIntervalBoundsOk = fiDelays.length === 1 && fiDelays[0] === 2_147_483_647

        // (11) Cross-init & post-shutdown onError fences in reset(), startReplay(), stopReplay()
        const runReplayErrorFence = async (abortMode: 'reinit' | 'shutdown'): Promise<boolean> => {
          let rejFlush!: (e: unknown) => void
          let rejStart!: (e: unknown) => void
          let rejStop!: (e: unknown) => void
          const leakedErrs: RatataSdkError[] = []
          const c = new RatataClient('pk_ref1', {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            clock: baseClock,
            rng: makeRng(),
            onError: (e) => leakedErrs.push(e),
            replayController: {
              start: () => new Promise<void>((_r, rej) => { rejStart = rej }),
              stop: () => new Promise<void>((_r, rej) => { rejStop = rej }),
              isActive: () => true,
              getStatus: () => ({ state: 'active', active: true }),
              flushBeforeIdentityReset: () => new Promise<void>((_r, rej) => { rejFlush = rej }),
            },
          })
          clients.push(c)
          const pR = c.reset({ reloadFlags: false })
          const pSt = c.startReplay()
          const pSp = c.stopReplay()
          if (abortMode === 'reinit') {
            c.init('pk_ref2', {
              persistence: 'memory',
              preloadFeatureFlags: false,
              flushIntervalMs: 0,
              clock: baseClock,
              rng: makeRng(),
              onError: (e) => leakedErrs.push(e),
            })
          } else {
            await c.shutdown()
          }
          rejFlush(new Error('stale-flush'))
          rejStart(new Error('stale-start'))
          rejStop(new Error('stale-stop'))
          await Promise.all([pR, pSt, pSp])
          await c.shutdown()
          return leakedErrs.length === 0
        }
        const replayErrorFencesOk =
          (await runReplayErrorFence('reinit')) && (await runReplayErrorFence('shutdown'))

        // (12) Async hydration notifies ReplayController when distinctId, session, or identityEpoch changes (and silent when empty)
        const runReplayHydrate = async (
          seed: string | null,
          useBootstrap: boolean,
          manualPreReload: boolean,
        ): Promise<ReadonlyArray<ReplaySessionContext>> => {
          let relRh!: () => void
          const rhGate = new Promise<void>((r) => {
            relRh = r
          })
          const updates: ReplaySessionContext[] = []
          const rhKeys = getStorageKeys('ratata', 'pk_rh')
          const c = new RatataClient('pk_rh', {
            storage: {
              ready: () => rhGate,
              getItem: (k) => (k === rhKeys.stateKey ? seed : null),
              setItem: () => {},
              removeItem: () => {},
            },
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            clock: baseClock,
            rng: makeRng(),
            bootstrap: useBootstrap ? { distinctId: 'bs_keep' } : undefined,
            transport: {
              sendBatch: async () => ({ ok: true, status: 202 }),
              evaluateFlags: async () => ({ ok: true, status: 200, body: { flags: { a: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'rh1' } }),
            },
            replayController: {
              start: () => {},
              stop: () => {},
              isActive: () => true,
              getStatus: () => ({ state: 'active', active: true }),
              flushBeforeIdentityReset: () => {},
              updateSessionContext: (ctx) => updates.push({ ...ctx }),
            },
          })
          clients.push(c)
          const startP = c.startReplay()
          if (manualPreReload) await c.reloadFeatureFlags({ onlyEvaluateFlags: ['a'] })
          relRh()
          await c.ready()
          await startP
          await c.shutdown()
          return updates
        }
        const rhId = await runReplayHydrate(JSON.stringify({ distinctId: 'user_hyd' }), false, false)
        const rhSes = await runReplayHydrate(
          JSON.stringify({
            session: { sessionId: 'sess_h', windowId: 'win_h', startedAtMs: 1_700_000_000_000, lastActivityAtMs: 1_700_000_000_000, seq: 3 },
          }),
          true,
          false,
        )
        const rhEpoch = await runReplayHydrate(JSON.stringify({ groups: { org: 'acme' } }), true, true)
        const rhEmpty = await runReplayHydrate(null, false, false)
        const replayHydrationNotifyOk =
          rhId.length === 1 &&
          rhId[0]!.distinctId === 'user_hyd' &&
          rhSes.length === 1 &&
          rhSes[0]!.sessionId === 'sess_h' &&
          rhSes[0]!.windowId === 'win_h' &&
          rhEpoch.length === 1 &&
          rhEpoch[0]!.identityEpoch === 2 &&
          rhEmpty.length === 0

        // (15b) Re-entrant flushBeforeIdentityReset calling shutdown() or init() halts reset() Steps 2-4
        let reentWrites = 0
        let reentFlags = 0
        const reentSdClient = new RatataClient('pk_rsd', {
          storage: {
            getItem: () => null,
            setItem: () => {
              reentWrites += 1
            },
            removeItem: () => {},
          },
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              reentFlags += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'rsd' } }
            },
          },
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: () => {
              void reentSdClient.shutdown()
            },
          },
        })
        clients.push(reentSdClient)
        const idBeforeReentSd = reentSdClient.getDistinctId()
        const writesBeforeReentSd = reentWrites
        const flagsBeforeReentSd = reentFlags
        const pReentSd = reentSdClient.reset()
        await pReentSd
        const reentSdHalted =
          pReentSd instanceof Promise &&
          !reentSdClient.isInitialized() &&
          reentSdClient.getDistinctId() === idBeforeReentSd &&
          reentWrites === writesBeforeReentSd &&
          reentFlags === flagsBeforeReentSd

        const reentInitClient = new RatataClient('pk_rinit1', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: () => {
              reentInitClient.init('pk_rinit2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: baseClock,
                rng: makeRng(),
                bootstrap: { distinctId: 'u_rinit2' },
              })
            },
          },
        })
        clients.push(reentInitClient)
        const pReentInit = reentInitClient.reset()
        await pReentInit
        const reentInitHalted =
          pReentInit instanceof Promise &&
          reentInitClient.isInitialized() &&
          reentInitClient.getDistinctId() === 'u_rinit2'
        await reentInitClient.shutdown()
        const reentrantResetHaltsOk = reentSdHalted && reentInitHalted

        // 5g. Iteration 4 fixes:
        // (I3-BUG-05 / ITER3-MED-4) Pre-hydration manual reloadFeatureFlags() + shutdown({ flush: true }),
        // active flagReloadDebounceMs canceled at shutdown() entry, and in-flight reloadFeatureFlags settling during shutdown flush!
        const sd4Keys = getStorageKeys('ratata', 'pk_sd4')
        const sd4Mem = new MemoryStorageAdapter()
        sd4Mem.setItem(sd4Keys.stateKey, JSON.stringify({ distinctId: 'u_persisted_sd4' }))
        sd4Mem.setItem(
          sd4Keys.queueKey,
          JSON.stringify([
            {
              uuid: '01941234-0000-7000-8000-000000000104',
              event: 'persisted_sd4',
              distinct_id: 'u_persisted_sd4',
              timestamp: '2023-11-14T22:13:20.000Z',
              seq: 1,
              properties: {},
            },
          ]),
        )
        let relSd4Hyd!: () => void
        const sd4HydGate = new Promise<void>((r) => {
          relSd4Hyd = r
        })
        let sd4FlagReqs = 0
        let sd4Batches = 0
        let sd4ReplayUpdates = 0
        let sd4EpochDuringFlush = 0
        const sd4Client = new RatataClient('pk_sd4', {
          storage: {
            ready: () => sd4HydGate,
            getItem: (k) => sd4Mem.getItem(k),
            setItem: (k, v) => sd4Mem.setItem(k, v),
            removeItem: (k) => sd4Mem.removeItem(k),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              sd4Batches += 1
              sd4EpochDuringFlush = sd4Client.getIdentityEpoch()
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => {
              sd4FlagReqs += 1
              return {
                ok: true,
                status: 200,
                body: { flags: { f: true }, payloads: {}, errors_while_computing_flags: false, request_id: `sd4_${sd4FlagReqs}` },
              }
            },
          },
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: () => {},
            updateSessionContext: () => {
              sd4ReplayUpdates += 1
            },
          },
        })
        clients.push(sd4Client)
        await sd4Client.reloadFeatureFlags()
        const pSd4 = sd4Client.shutdown({ flush: true })
        relSd4Hyd()
        await pSd4
        const sd4PreHydNoSpurious =
          sd4FlagReqs === 1 && sd4Batches === 1 && sd4ReplayUpdates === 0 && sd4EpochDuringFlush === 1

        let relSdDebBatch!: () => void
        const sdDebBatchGate = new Promise<void>((r) => {
          relSdDebBatch = r
        })
        let relSdInFlightFlag!: () => void
        const sdInFlightFlagGate = new Promise<void>((r) => {
          relSdInFlightFlag = r
        })
        let sdDebFlagReqs = 0
        const sdDebErrs: RatataSdkError[] = []
        const sdDebClient = new RatataClient('pk_sd_deb', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          flagReloadDebounceMs: 50,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => sdDebErrs.push(e),
          transport: {
            sendBatch: async () => {
              await sdDebBatchGate
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => {
              sdDebFlagReqs += 1
              await sdInFlightFlagGate
              return { ok: false, status: 500 }
            },
          },
        })
        clients.push(sdDebClient)
        const pInFlightFlagDuringSd = sdDebClient.reloadFeatureFlags() // starts req #1
        sdDebClient.identify('u_deb_sd') // queues $identify + arms 50ms debounce timer
        const pSdDeb = sdDebClient.shutdown({ flush: true }) // cancels debounce timer BEFORE await flush!
        await vi.advanceTimersByTimeAsync(100) // debounce timer MUST NOT fire!
        relSdInFlightFlag() // req #1 fails during shutdown flush -> MUST NOT emit flag_fetch_failed!
        const inFlightFlagResDuringSd = await pInFlightFlagDuringSd
        relSdDebBatch()
        await pSdDeb
        const sd4DebounceAndInFlightOk =
          sdDebFlagReqs === 1 && inFlightFlagResDuringSd === undefined && sdDebErrs.length === 0

        // (ITER3-MED-1) reloadFeatureFlags({ onlyEvaluateFlags }) caller array mutation TOCTOU
        let resolveToctou!: (r: TransportFlagsResult) => void
        const toctouClient = new RatataClient('pk_toctou', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          bootstrap: { featureFlags: { keep_me: 'gold', flag_a: 'old' } },
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: () =>
              new Promise<TransportFlagsResult>((r) => {
                resolveToctou = r
              }),
          },
        })
        clients.push(toctouClient)
        // Case a: keys.length = 0 in flight MUST NOT wipe keep_me
        const kA = ['flag_a']
        const pTA = toctouClient.reloadFeatureFlags({ onlyEvaluateFlags: kA })
        kA.length = 0
        resolveToctou({
          ok: true,
          status: 200,
          body: { flags: { flag_a: 'new_a' }, payloads: {}, errors_while_computing_flags: false, request_id: 'ta' },
        })
        await pTA
        const toctouClearOk =
          toctouClient.getFeatureFlag('keep_me', { sendEvent: false }) === 'gold' &&
          toctouClient.getFeatureFlag('flag_a', { sendEvent: false }) === 'new_a'
        // Case b: keys.push('keep_me') in flight MUST NOT delete unrequested keep_me
        const kB = ['flag_a']
        const pTB = toctouClient.reloadFeatureFlags({ onlyEvaluateFlags: kB })
        kB.push('keep_me')
        resolveToctou({
          ok: true,
          status: 200,
          body: { flags: { flag_a: 'new_b' }, payloads: {}, errors_while_computing_flags: false, request_id: 'tb' },
        })
        await pTB
        const toctouPushOk =
          toctouClient.getFeatureFlag('keep_me', { sendEvent: false }) === 'gold' &&
          toctouClient.getFeatureFlag('flag_a', { sendEvent: false }) === 'new_b'
        // Case c: keys = [] full reload, then keys.push('flag_a') in flight MUST NOT drop flag_b
        const kC: string[] = []
        const pTC = toctouClient.reloadFeatureFlags({ onlyEvaluateFlags: kC })
        kC.push('flag_a')
        resolveToctou({
          ok: true,
          status: 200,
          body: { flags: { flag_a: 'full_a', flag_b: 'B' }, payloads: {}, errors_while_computing_flags: false, request_id: 'tc' },
        })
        await pTC
        const toctouFullOk =
          toctouClient.getFeatureFlag('flag_a', { sendEvent: false }) === 'full_a' &&
          toctouClient.getFeatureFlag('flag_b', { sendEvent: false }) === 'B'
        await toctouClient.shutdown()
        const reloadToctouOk = toctouClearOk && toctouPushOk && toctouFullOk

        // (ITER3-MED-3) reset({ reloadFlags: false }) and preloadFeatureFlags: false NEVER violated by setOnline(true),
        // while offline reset({ reloadFlags: true }) and offline-during-debounce identify DO reload when online!
        let r3aEvals = 0
        const r3aClient = new RatataClient('pk_r3a', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              r3aEvals += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r3a' } }
            },
          },
        })
        clients.push(r3aClient)
        await r3aClient.reset({ reloadFlags: false })
        r3aClient.setOnline(true)
        await Promise.resolve()
        await r3aClient.shutdown()

        let relR3b!: () => void
        const r3bGate = new Promise<void>((r) => {
          relR3b = r
        })
        let r3bEvals = 0
        const r3bClient = new RatataClient('pk_r3b', {
          storage: { ready: () => r3bGate, getItem: () => null, setItem: () => {}, removeItem: () => {} },
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              r3bEvals += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'r3b' } }
            },
          },
        })
        clients.push(r3bClient)
        await r3bClient.reset({ reloadFlags: false })
        r3bClient.setOnline(true)
        relR3b()
        await r3bClient.ready()
        await Promise.resolve()
        await r3bClient.shutdown()

        let r3cEvals = 0
        const r3cClient = new RatataClient('pk_r3c', {
          persistence: 'memory',
          online: false,
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          flagReloadDebounceMs: 50,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => {
              r3cEvals += 1
              return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: `r3c_${r3cEvals}` } }
            },
          },
        })
        clients.push(r3cClient)
        await r3cClient.reset({ reloadFlags: true })
        const r3cZeroOff = r3cEvals === 0
        r3cClient.setOnline(true)
        await Promise.resolve()
        const r3cOneAfterResetOn = r3cEvals === 1
        // Debounced identify that goes offline before debounce fires MUST reload when back online!
        r3cClient.identify('u_deb_off')
        r3cClient.setOnline(false)
        await vi.advanceTimersByTimeAsync(60)
        const r3cStillOneOff = r3cEvals === 1
        r3cClient.setOnline(true)
        await Promise.resolve()
        const r3cTwoAfterReconnect = r3cEvals === 2
        // Subsequent reset({ reloadFlags: false }) + setOnline(false/true) MUST stay at 2!
        await r3cClient.reset({ reloadFlags: false })
        r3cClient.setOnline(false)
        r3cClient.setOnline(true)
        await Promise.resolve()
        await r3cClient.shutdown()
        const resetNoReloadContractOk =
          r3aEvals === 0 &&
          r3bEvals === 0 &&
          r3cZeroOff &&
          r3cOneAfterResetOn &&
          r3cStillOneOff &&
          r3cTwoAfterReconnect &&
          r3cEvals === 2

        // (ITER3-LOW-1) Re-entrant updateSessionContext calling shutdown() OR shutdown({ flush: true }) during identify() leaks 0 timers & 0 errors
        const checkReentrantIdentifyShutdown = async (withFlush: boolean): Promise<boolean> => {
          const liveHandles = new Set<unknown>()
          const l1Errs: RatataSdkError[] = []
          let l1FlagCalls = 0
          let relL1Batch!: () => void
          const l1BatchGate = new Promise<void>((r) => {
            relL1Batch = r
          })
          let l1C!: RatataClient
          let pShut: Promise<void> = Promise.resolve()
          l1C = new RatataClient('pk_l1', {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            flagReloadDebounceMs: 50,
            clock: {
              now: () => baseClock.now(),
              setTimeout: (fn, ms) => {
                const hnd = baseClock.setTimeout(() => {
                  liveHandles.delete(hnd)
                  fn()
                }, ms)
                liveHandles.add(hnd)
                return hnd
              },
              clearTimeout: (hnd) => {
                liveHandles.delete(hnd)
                baseClock.clearTimeout(hnd)
              },
            },
            rng: makeRng(),
            onError: (e) => l1Errs.push(e),
            transport: {
              sendBatch: async () => {
                await l1BatchGate
                return { ok: true, status: 202 }
              },
              evaluateFlags: async () => {
                l1FlagCalls += 1
                return { ok: true, status: 200, body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'l1' } }
              },
            },
            replayController: {
              start: () => {},
              stop: () => {},
              isActive: () => true,
              getStatus: () => ({ state: 'active', active: true }),
              flushBeforeIdentityReset: () => {},
              updateSessionContext: () => {
                pShut = withFlush ? l1C.shutdown({ flush: true }) : l1C.shutdown()
              },
            },
          })
          clients.push(l1C)
          l1C.identify('u_reent_sd')
          const zeroTimersImmediate = liveHandles.size === 0
          await vi.advanceTimersByTimeAsync(100)
          relL1Batch()
          await pShut
          return zeroTimersImmediate && liveHandles.size === 0 && l1FlagCalls === 0 && l1Errs.length === 0
        }
        const reentrantIdentifySdOk =
          (await checkReentrantIdentifyShutdown(false)) && (await checkReentrantIdentifyShutdown(true))

        // (ITER3-LOW-2) Generation-fenced SafeStorage errors (post-shutdown & cross-init leak 0 storage_error; live init still reports)
        let rejStgSd!: (e: unknown) => void
        const l2SdErrs: RatataSdkError[] = []
        const l2SdC = new RatataClient('pk_l2_sd', {
          storage: {
            ready: () => new Promise<void>((_r, rej) => { rejStgSd = rej }),
            getItem: () => null,
            setItem: () => {},
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => l2SdErrs.push(e),
        })
        clients.push(l2SdC)
        await l2SdC.shutdown()
        rejStgSd(new Error('late-ready-sd'))
        await Promise.resolve()
        await Promise.resolve()

        let rejStgRe!: (e: unknown) => void
        const l2ReErrs: RatataSdkError[] = []
        const l2ReC = new RatataClient('pk_l2_re1', {
          storage: {
            ready: () => new Promise<void>((_r, rej) => { rejStgRe = rej }),
            getItem: () => null,
            setItem: () => {},
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => l2ReErrs.push(e),
        })
        clients.push(l2ReC)
        l2ReC.init('pk_l2_re2', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => l2ReErrs.push(e),
        })
        rejStgRe(new Error('late-ready-reinit'))
        await Promise.resolve()
        await Promise.resolve()
        await l2ReC.shutdown()

        const l2LiveErrs: RatataSdkError[] = []
        const l2LiveC = new RatataClient('pk_l2_live', {
          storage: {
            ready: () => Promise.reject(new Error('live-ready-err')),
            getItem: () => null,
            setItem: () => {},
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => l2LiveErrs.push(e),
        })
        clients.push(l2LiveC)
        await l2LiveC.ready()
        await l2LiveC.shutdown()
        const storageErrorFenceOk =
          l2SdErrs.length === 0 &&
          l2ReErrs.length === 0 &&
          l2LiveErrs.some((e) => e.code === 'storage_error')

        // (I3-BUG-02 client-level) Re-init on shared storage does NOT lose Gen 2 persisted events when Gen 1 slow sendBatch settles 200 OK
        const shMem = new MemoryStorageAdapter()
        const shKeys = getStorageKeys('ratata', 'pk_shared_i4')
        let relSlowGen1!: () => void
        const slowGen1Gate = new Promise<void>((r) => {
          relSlowGen1 = r
        })
        const shClient = new RatataClient('pk_shared_i4', {
          storage: shMem,
          preloadFeatureFlags: false,
          flushAt: 1,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              await slowGen1Gate
              return { ok: true, status: 200 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(shClient)
        await shClient.ready()
        shClient.capture('ev_gen1')
        shClient.init('pk_shared_i4', {
          storage: shMem,
          online: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => ({ ok: true, status: 202 }),
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        await shClient.ready()
        shClient.capture('ev_gen2')
        shClient.capture('ev_gen3')
        relSlowGen1()
        await Promise.resolve()
        await Promise.resolve()
        const shPersisted = JSON.parse(shMem.getItem(shKeys.queueKey) ?? '[]') as ReadonlyArray<{ event: string }>
        const sharedStorageGen2SafeOk =
          shPersisted.length === 3 &&
          shPersisted.map((e) => e.event).join(',') === 'ev_gen1,ev_gen2,ev_gen3'
        await shClient.shutdown()

        staticInvariantsOk =
          granularOk &&
          setOnlineDeferOk &&
          replayThrowIsolatedOk &&
          replayResetSuppressionOk &&
          captureReturnClonedOk &&
          protoClientOk &&
          boundsAndResumeOk &&
          shutdownFenceOk &&
          offlinePreloadOk &&
          preHydrateRegisterOnceOk &&
          flushIntervalBoundsOk &&
          replayErrorFencesOk &&
          replayHydrationNotifyOk &&
          reentrantResetHaltsOk &&
          sd4PreHydNoSpurious &&
          sd4DebounceAndInFlightOk &&
          reloadToctouOk &&
          resetNoReloadContractOk &&
          reentrantIdentifySdOk &&
          storageErrorFenceOk &&
          sharedStorageGen2SafeOk
      }

      observe('result', {
        manualPreHydrateEpoch,
        manualPreHydrateStaleDiscarded,
        manualPreHydrateTotalFlagReqs,
        bootstrapParity,
        abortFlagReturnedUndef: abortFlagRes === undefined,
        abortFlagErrorCount,
        abortResetStaleUpdates,
        abortFlushBatchesSent,
        reinitReplayStillWorks,
        preResetPostHydrateFlagReqs,
        staticInvariantsOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      for (const c of clients) {
        try {
          await c.shutdown()
        } catch {
          // ignore mutant cleanup failure
        }
      }
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'client hydration races and isolation', crash, undefined) ?? pass
    }
    return differs('result', 'client hydration races and isolation', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects cross-init flag leakage',
      law: 'client hydration races and isolation',
      history: { constructed: 'async-distinct-reinit-full-matrix' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), abortFlagReturnedUndef: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 4. Pre-hydration register / registerOnce / unregister differential parity
//    (I3-BUG-03 / ITER3-MED-2: sync storage === async storage === model)
// ---------------------------------------------------------------------------

type SupVal = string | number | boolean | null | { readonly tier: string }

type PreHydSupOp =
  | { readonly kind: 'register'; readonly key: string; readonly val: SupVal }
  | {
      readonly kind: 'registerOnce'
      readonly key: string
      readonly val: SupVal
      readonly def: SupVal | undefined
      readonly mutateObjDef: boolean
    }
  | { readonly kind: 'unregister'; readonly key: string }
  | { readonly kind: 'reset' }

interface PreHydSupHistory {
  readonly initial: Readonly<Record<string, SupVal>>
  readonly ops: ReadonlyArray<PreHydSupOp>
}

const supKeyArb = fc.constantFrom('k1', 'k2', 'k3')
const supValArb: fc.Arbitrary<SupVal> = fc.oneof(
  fc.constantFrom<SupVal>('A', 'B', 'C', 0, 1, true, null),
  fc.record({ tier: fc.constantFrom('unset', 'pro', 'ent') }),
)

const preHydSupOpArb: fc.Arbitrary<PreHydSupOp> = fc.oneof(
  fc.record({
    kind: fc.constant('register' as const),
    key: supKeyArb,
    val: supValArb,
  }),
  fc.record({
    kind: fc.constant('registerOnce' as const),
    key: supKeyArb,
    val: supValArb,
    def: fc.oneof(fc.constant(undefined), supValArb),
    mutateObjDef: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('unregister' as const),
    key: supKeyArb,
  }),
  fc.record({
    kind: fc.constant('reset' as const),
  }),
)

const preHydSupHistoryArb: fc.Arbitrary<PreHydSupHistory> = fc.record({
  initial: fc.dictionary(supKeyArb, supValArb, { maxKeys: 3 }),
  ops: fc.array(preHydSupOpArb, { minLength: 1, maxLength: 8 }),
})

oracleProperty({
  id: 'client-pre-hydration-register-once-parity',
  owns: ['src/client.ts'],
  law: {
    statement:
      'Any ordered sequence of pre-hydration register, registerOnce (including chained calls with distinct defaultValues and caller-mutated object defaultValues), unregister, and reset produces identical post-hydration super-properties across sync storage, async storage, and the sequential specification model.',
    authority: 'docs/architecture.md §2.3 & Iteration 4 I3-BUG-03 / ITER3-MED-2',
    limits: 'Tests finite JSON-compatible super-property maps with sync vs deferred-ready async storage.',
  },
  histories: {
    arbitrary: preHydSupHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'chained-register-once-same-val',
      'chained-register-once-distinct-defaults',
      'mutable-object-default-value',
      'pre-hydration-reset-clears-log',
    ],
    constructed: [
      {
        name: 'chained-register-once-same-value',
        enters: ['chained-register-once-same-val'],
        build: () => ({
          initial: { k1: 'A' },
          ops: [
            { kind: 'registerOnce', key: 'k1', val: 'B', def: undefined, mutateObjDef: false },
            { kind: 'registerOnce', key: 'k1', val: 'C', def: 'A', mutateObjDef: false },
          ],
        }),
      },
      {
        name: 'chained-register-once-distinct-defaults',
        enters: ['chained-register-once-distinct-defaults'],
        build: () => ({
          initial: { k1: 'B' },
          ops: [
            { kind: 'registerOnce', key: 'k1', val: 'A', def: 'C', mutateObjDef: false },
            { kind: 'registerOnce', key: 'k1', val: 1, def: 'B', mutateObjDef: false },
          ],
        }),
      },
      {
        name: 'mutable-object-default-value-cloned',
        enters: ['mutable-object-default-value'],
        build: () => ({
          initial: { k1: { tier: 'unset' } },
          ops: [
            { kind: 'registerOnce', key: 'k1', val: { tier: 'pro' }, def: { tier: 'unset' }, mutateObjDef: true },
          ],
        }),
      },
      {
        name: 'pre-hydration-reset-then-register-once',
        enters: ['pre-hydration-reset-clears-log'],
        build: () => ({
          initial: { k1: 'A', k2: 'B' },
          ops: [
            { kind: 'register', key: 'k1', val: 'C' },
            { kind: 'reset' },
            { kind: 'registerOnce', key: 'k2', val: 1, def: undefined, mutateObjDef: false },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    const deepEq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
    const state: Record<string, SupVal> = JSON.parse(JSON.stringify(h.initial)) as Record<string, SupVal>
    for (const op of h.ops) {
      if (op.kind === 'register') {
        state[op.key] = JSON.parse(JSON.stringify(op.val)) as SupVal
      } else if (op.kind === 'registerOnce') {
        if (!Object.hasOwn(state, op.key) || (op.def !== undefined && deepEq(state[op.key], op.def))) {
          state[op.key] = JSON.parse(JSON.stringify(op.val)) as SupVal
        }
      } else if (op.kind === 'unregister') {
        delete state[op.key]
      } else {
        for (const k of Object.keys(state)) delete state[k]
      }
    }
    const ordered: Record<string, SupVal> = {}
    for (const k of Object.keys(state).sort()) ordered[k] = state[k]!
    return { sync: ordered, async: ordered }
  },
  driver: async (h, observe) => {
    try {
      const hasReset = h.ops.some((o) => o.kind === 'reset')
      if (hasReset) observe('reach', 'pre-hydration-reset-clears-log')
      if (h.ops.some((o) => o.kind === 'registerOnce' && o.mutateObjDef && typeof o.def === 'object' && o.def !== null)) {
        observe('reach', 'mutable-object-default-value')
      }
      const onceOps = h.ops.filter((o) => o.kind === 'registerOnce')
      if (onceOps.length >= 2 && onceOps[0]!.def === undefined && onceOps[1]!.def !== undefined) {
        observe('reach', 'chained-register-once-same-val')
      }
      if (onceOps.length >= 2 && onceOps[0]!.def !== undefined && onceOps[1]!.def !== undefined && JSON.stringify(onceOps[0]!.def) !== JSON.stringify(onceOps[1]!.def)) {
        observe('reach', 'chained-register-once-distinct-defaults')
      }

      const seedRaw = JSON.stringify({ distinctId: 'u_sup_diff', superProperties: h.initial })
      const keys = getStorageKeys('ratata', 'pk_sup_diff')
      const fixedClock = { now: () => 1_700_000_000_000, setTimeout: () => 0, clearTimeout: () => {} }

      const run = async (isAsync: boolean): Promise<Record<string, unknown>> => {
        const mem = new MemoryStorageAdapter()
        mem.setItem(keys.stateKey, seedRaw)
        let releaseReady!: () => void
        const readyGate = new Promise<void>((r) => {
          releaseReady = r
        })
        const c = new RatataClient('pk_sup_diff', {
          storage: isAsync
            ? {
                ready: () => readyGate,
                getItem: (k) => mem.getItem(k),
                setItem: (k, v) => mem.setItem(k, v),
                removeItem: (k) => mem.removeItem(k),
              }
            : mem,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: fixedClock,
          rng: makeRng(),
        })
        for (const op of h.ops) {
          if (op.kind === 'register') {
            c.register({ [op.key]: JSON.parse(JSON.stringify(op.val)) as JsonValue })
          } else if (op.kind === 'registerOnce') {
            const defArg =
              op.def !== undefined ? (JSON.parse(JSON.stringify(op.def)) as JsonValue) : undefined
            c.registerOnce({ [op.key]: JSON.parse(JSON.stringify(op.val)) as JsonValue }, defArg)
            if (op.mutateObjDef && defArg !== null && typeof defArg === 'object' && !Array.isArray(defArg)) {
              ;(defArg as Record<string, JsonValue>)['tier'] = 'mutated_after_call'
            }
          } else if (op.kind === 'unregister') {
            c.unregister(op.key)
          } else {
            await c.reset({ reloadFlags: false })
          }
        }
        if (isAsync) releaseReady()
        await c.ready()
        const ev = c.capture('check_sup')!
        await c.shutdown()
        const out: Record<string, unknown> = {}
        for (const k of ['k1', 'k2', 'k3']) {
          if (Object.hasOwn(ev.properties, k)) out[k] = ev.properties[k]
        }
        return out
      }

      const syncRes = await run(false)
      const asyncRes = await run(true)
      observe('result', { sync: syncRes, async: asyncRes })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'pre-hydration registerOnce parity', crash, undefined) ?? pass
    }
    return differs('result', 'pre-hydration registerOnce parity', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects async registerOnce divergence from sync storage',
      law: 'pre-hydration registerOnce parity',
      history: { constructed: 'chained-register-once-same-value' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), async: { k1: 'A' } } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 5. Shutdown lifecycle fences & synchronous re-entrancy isolation
//    (ITER4-MED-1 / I4-ATK-01a,b,d; ITER4-MED-2 / I4-ATK-01c / I4-ADV-3;
//     ITER4-MED-3 / I4-ADV-5a..f + shutdown({ flush: true }) re-entrancy)
// ---------------------------------------------------------------------------

type ReentrantMethod =
  | 'capture'
  | 'identify'
  | 'setPersonProperties'
  | 'group'
  | 'reset'
  | 'hydrate'
  | 'shutdownMatrix'
type ReentrantTrigger = 'updateSessionContext' | 'contextProvider' | 'subclassContext'
type ReentrantAction = 'shutdown' | 'shutdownFlush' | 'reinitProj2'

interface ShutdownReentrancyHistory {
  readonly method: ReentrantMethod
  readonly trigger: ReentrantTrigger
  readonly action: ReentrantAction
}

class ReentrantContextClient extends RatataClient {
  #hook: (() => void) | undefined
  setExtHook(fn: (() => void) | undefined): void {
    this.#hook = fn
  }
  protected override getEventContextProperties(): PropertyMap {
    this.#hook?.()
    return { from_ext: true }
  }
}

const shutdownReentrancyArb: fc.Arbitrary<ShutdownReentrancyHistory> = fc.record({
  method: fc.constantFrom<ReentrantMethod>(
    'capture',
    'identify',
    'setPersonProperties',
    'group',
    'reset',
    'hydrate',
    'shutdownMatrix',
  ),
  trigger: fc.constantFrom<ReentrantTrigger>(
    'updateSessionContext',
    'contextProvider',
    'subclassContext',
  ),
  action: fc.constantFrom<ReentrantAction>('shutdown', 'shutdownFlush', 'reinitProj2'),
})

oracleProperty({
  id: 'client-shutdown-and-reentrancy-fences',
  owns: ['src/client.ts'],
  law: {
    statement:
      'Once shutdown({ flush: true }) is entered, zero new flag evaluations, zero replay updateSessionContext notifications, and zero non-flush state mutations occur (while flushSync remains available for unload drain); and any synchronous re-entrant shutdown(), shutdown({ flush: true }), or init(proj2) invoked from updateSessionContext, contextProvider, getEventContextProperties, or flushBeforeIdentityReset immediately halts the outer call with zero cross-project event/flag/replay leakage, zero post-shutdown storage writes, zero double replay notifications, zero leaked timers, and zero spurious errors.',
    authority: 'Iteration 5 ITER4-MED-1, ITER4-MED-2, ITER4-MED-3 (I4-ATK-01a..d, I4-ADV-3..5f)',
    limits: 'Uses deterministic virtual clock, injected Transport, StorageAdapter, and ReplayController.',
  },
  histories: {
    arbitrary: shutdownReentrancyArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'reentrant-capture-proj2',
      'reentrant-identify-proj2',
      'shutdown-and-reentrancy-full-matrix',
    ],
    constructed: [
      {
        name: 'i4-atk-01-and-adv-5-full-matrix',
        enters: ['shutdown-and-reentrancy-full-matrix'],
        build: () => ({
          method: 'shutdownMatrix',
          trigger: 'updateSessionContext',
          action: 'shutdownFlush',
        }),
      },
      {
        name: 'i4-adv-5b-capture-rotation-reinit-proj2',
        enters: ['reentrant-capture-proj2'],
        build: () => ({
          method: 'capture',
          trigger: 'updateSessionContext',
          action: 'reinitProj2',
        }),
      },
      {
        name: 'i4-adv-5c-identify-reinit-proj2',
        enters: ['reentrant-identify-proj2'],
        build: () => ({
          method: 'identify',
          trigger: 'updateSessionContext',
          action: 'reinitProj2',
        }),
      },
    ],
  },
  model: () => ({
    proj2LeakedEvents: 0,
    proj2FlagEvals: 0,
    proj2ReplayUpdates: 0,
    stateWritesAfterAction: 0,
    updateCallsExceededOne: false,
    spuriousErrors: 0,
    leakedTimers: 0,
    resetRotatedAfterAction: false,
    shutdownFenceMatrixOk: true,
  }),
  driver: async (h, observe) => {
    const clients: RatataClient[] = []
    try {
      const runReentrantCase = async (
        method: Exclude<ReentrantMethod, 'shutdownMatrix'>,
        trigger: ReentrantTrigger,
        action: ReentrantAction,
      ): Promise<{
        proj2LeakedEvents: number
        proj2FlagEvals: number
        proj2ReplayUpdates: number
        stateWritesAfterAction: number
        updateCallsExceededOne: boolean
        spuriousErrors: number
        leakedTimers: number
        resetRotatedAfterAction: boolean
      }> => {
        let nowMs = 1_700_000_000_000
        let nextTimerId = 1
        const liveTimers = new Map<number, () => void>()
        const trackedClock = {
          now: () => nowMs,
          setTimeout: (fn: () => void) => {
            const id = nextTimerId++
            liveTimers.set(id, fn)
            return id
          },
          clearTimeout: (handle: unknown) => {
            liveTimers.delete(handle as number)
          },
        }

        const proj1Keys = getStorageKeys('ratata', 'rat_pk_proj1')
        const mem1 = new MemoryStorageAdapter()
        let actionFired = false
        let stateWritesAfterAction = 0
        let proj2FlagEvals = 0
        let proj2ReplayUpdates = 0
        let updateCalls = 0
        const errs: RatataSdkError[] = []
        let releaseSdBatch!: () => void
        const sdBatchGate = new Promise<void>((r) => {
          releaseSdBatch = r
        })
        let releaseProj2Hyd!: () => void
        const proj2HydGate = new Promise<void>((r) => {
          releaseProj2Hyd = r
        })
        let releaseHyd1!: () => void
        const hyd1Gate = new Promise<void>((r) => {
          releaseHyd1 = r
        })
        let pendingActionPromise: Promise<void> = Promise.resolve()

        if (method === 'hydrate') {
          mem1.setItem(proj1Keys.stateKey, JSON.stringify({ distinctId: 'u_hyd_p1' }))
        }

        const c = new ReentrantContextClient()
        clients.push(c)

        const proj2Replay: ReplayController = {
          start: () => {},
          stop: () => {},
          isActive: () => true,
          getStatus: () => ({ state: 'active', active: true }),
          flushBeforeIdentityReset: () => {},
          updateSessionContext: () => {
            proj2ReplayUpdates += 1
          },
        }

        const performReentrantAction = (): void => {
          if (actionFired) return
          actionFired = true
          if (action === 'shutdown') {
            pendingActionPromise = c.shutdown()
          } else if (action === 'shutdownFlush') {
            pendingActionPromise = c.shutdown({ flush: true })
          } else if (method === 'hydrate') {
            c.init('rat_pk_proj2', {
              storage: {
                ready: () => proj2HydGate,
                getItem: () => null,
                setItem: () => {},
                removeItem: () => {},
              },
              preloadFeatureFlags: true,
              flushIntervalMs: 0,
              clock: trackedClock,
              rng: makeRng(),
              onError: (e) => errs.push(e),
              replayController: proj2Replay,
              transport: {
                sendBatch: async () => ({ ok: true, status: 202 }),
                evaluateFlags: async () => {
                  proj2FlagEvals += 1
                  return {
                    ok: true,
                    status: 200,
                    body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'p2h' },
                  }
                },
              },
            })
          } else {
            c.init('rat_pk_proj2', {
              persistence: 'memory',
              preloadFeatureFlags: false,
              flushIntervalMs: 0,
              flagReloadDebounceMs: 10,
              clock: trackedClock,
              rng: makeRng(),
              onError: (e) => errs.push(e),
              replayController: proj2Replay,
              transport: {
                sendBatch: async () => ({ ok: true, status: 202 }),
                evaluateFlags: async () => {
                  proj2FlagEvals += 1
                  return {
                    ok: true,
                    status: 200,
                    body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'p2' },
                  }
                },
              },
            })
          }
        }

        const storage1: StorageAdapter = {
          ready: method === 'hydrate' ? () => hyd1Gate : undefined,
          getItem: (k) => mem1.getItem(k),
          setItem: (k, v) => {
            if (actionFired && k === proj1Keys.stateKey) stateWritesAfterAction += 1
            mem1.setItem(k, v)
          },
          removeItem: (k) => mem1.removeItem(k),
        }

        const useSubclassHook =
          trigger === 'subclassContext' &&
          (method === 'capture' || method === 'identify' || method === 'setPersonProperties' || method === 'group')
        if (useSubclassHook) {
          c.setExtHook(performReentrantAction)
        }

        c.init('rat_pk_proj1', {
          storage: storage1,
          preloadFeatureFlags: method === 'hydrate',
          flushIntervalMs: 0,
          flagReloadDebounceMs: 10,
          sessionIdleTimeoutMs: 1_000,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => errs.push(e),
          contextProvider:
            trigger === 'contextProvider' && method !== 'reset' && method !== 'hydrate'
              ? () => {
                  performReentrantAction()
                  return { from_ctx: true }
                }
              : undefined,
          transport: {
            sendBatch: async () => {
              await sdBatchGate
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({
              ok: true,
              status: 200,
              body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 'p1' },
            }),
          },
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: () => {
              if (method === 'reset') performReentrantAction()
            },
            updateSessionContext: () => {
              updateCalls += 1
              if (trigger === 'updateSessionContext' || method === 'hydrate') {
                performReentrantAction()
              }
            },
          },
        })

        if (method !== 'hydrate') {
          await c.ready()
          if (action === 'shutdownFlush') {
            const prevHook = useSubclassHook
            c.setExtHook(undefined)
            actionFired = true
            c.capture('seed_for_sd_flush')
            actionFired = false
            updateCalls = 0
            stateWritesAfterAction = 0
            if (prevHook) c.setExtHook(performReentrantAction)
          }
        }

        const idBeforeReset = c.getDistinctId()
        let resetRotatedAfterAction = false

        if (method === 'capture') {
          nowMs += 2_000
          c.capture('proj1_secret_event', undefined, { sendInstantly: true })
        } else if (method === 'identify') {
          nowMs += 2_000
          c.identify('u_proj1')
        } else if (method === 'setPersonProperties') {
          nowMs += 2_000
          c.setPersonProperties({ plan: 'pro' })
        } else if (method === 'group') {
          nowMs += 2_000
          c.group('org', 'acme', { tier: 'ent' })
        } else if (method === 'reset') {
          await c.reset()
          if (action === 'shutdown' || action === 'shutdownFlush') {
            resetRotatedAfterAction = c.getDistinctId() !== idBeforeReset
          }
        } else {
          releaseHyd1()
          for (let i = 0; i < 8; i++) await Promise.resolve()
        }

        const timersBeforeFire = liveTimers.size
        for (const [id, fn] of [...liveTimers]) {
          liveTimers.delete(id)
          fn()
        }

        const proj2LeakedEvents = action === 'reinitProj2' ? c.peekPendingEvents().length : 0
        const proj2FlagEvalsObserved = proj2FlagEvals
        const proj2ReplayUpdatesObserved = proj2ReplayUpdates

        releaseSdBatch()
        await pendingActionPromise
        if (method === 'hydrate' && action === 'reinitProj2') {
          releaseProj2Hyd()
          await c.ready()
        }
        await c.shutdown()

        return {
          proj2LeakedEvents,
          proj2FlagEvals: proj2FlagEvalsObserved,
          proj2ReplayUpdates: proj2ReplayUpdatesObserved,
          stateWritesAfterAction,
          updateCallsExceededOne: updateCalls > 1,
          spuriousErrors: errs.length,
          leakedTimers: timersBeforeFire + liveTimers.size,
          resetRotatedAfterAction,
        }
      }

      if (h.method === 'shutdownMatrix') {
        observe('reach', 'shutdown-and-reentrancy-full-matrix')

        const baseClock = {
          now: () => 1_700_000_000_000,
          setTimeout: () => 1,
          clearTimeout: () => {},
        }

        // (1) I4-ATK-01a / I4-ADV-4a + I4-ATK-01b / I4-ADV-4b + I4-ATK-01d + direct non-flush methods + flushSync during shutdown({ flush: true })
        const aKeys = getStorageKeys('ratata', 'rat_pk_atk1a')
        const aMem = new MemoryStorageAdapter()
        aMem.setItem(
          aKeys.queueKey,
          JSON.stringify([
            {
              uuid: '01941234-0000-7000-8000-000000000501',
              event: 'ev_atk1a',
              distinct_id: 'u1',
              timestamp: '2023-11-14T22:13:20.000Z',
              seq: 1,
              properties: {},
            },
          ]),
        )
        let relAHyd!: () => void
        const aHydGate = new Promise<void>((r) => {
          relAHyd = r
        })
        let relABatch!: () => void
        const aBatchGate = new Promise<void>((r) => {
          relABatch = r
        })
        let aFlagCalls = 0
        let aReplayStartCalls = 0
        let aReplayFlushCalls = 0
        let aReplayUpdateCalls = 0
        let aListenerCalls = 0
        const aErrs: RatataSdkError[] = []
        const aClient = new RatataClient('rat_pk_atk1a', {
          storage: {
            ready: () => aHydGate,
            getItem: (k) => aMem.getItem(k),
            setItem: (k, v) => aMem.setItem(k, v),
            removeItem: (k) => aMem.removeItem(k),
          },
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => aErrs.push(e),
          transport: {
            sendBatch: async () => {
              await aBatchGate
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => {
              aFlagCalls += 1
              return {
                ok: true,
                status: 200,
                body: { flags: { x: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'a' },
              }
            },
          },
          replayController: {
            start: () => {
              aReplayStartCalls += 1
            },
            stop: () => {},
            isActive: () => false,
            getStatus: () => ({ state: 'idle', active: false }),
            flushBeforeIdentityReset: () => {
              aReplayFlushCalls += 1
            },
            updateSessionContext: () => {
              aReplayUpdateCalls += 1
            },
          },
        })
        clients.push(aClient)
        const pASd = aClient.shutdown({ flush: true })
        relAHyd()
        for (let i = 0; i < 6; i++) await Promise.resolve()
        aClient.setOnline(true)
        const bRes = await aClient.reloadFeatureFlags()
        const idBeforeDirectReset = aClient.getDistinctId()
        await aClient.reset()
        const directResetNoop =
          aClient.getDistinctId() === idBeforeDirectReset && aReplayFlushCalls === 0
        const capDuringSd = aClient.capture('dropped_during_sd')
        const scrDuringSd = aClient.screen('Home')
        aClient.identify('u_during_sd')
        aClient.setPersonProperties({ k: 'v' })
        aClient.group('org', 'g1')
        aClient.register({ s: 1 })
        aClient.registerOnce({ s2: 2 })
        aClient.unregister('s')
        const flagDuringSd = aClient.getFeatureFlag('x')
        const payloadDuringSd = aClient.getFeatureFlagPayload('x', 'def')
        aClient.onFeatureFlags(() => {
          aListenerCalls += 1
        })
        await aClient.startReplay()
        let syncBeacons = 0
        const flushedSyncCount = aClient.flushSync(() => {
          syncBeacons += 1
          return true
        })
        relABatch()
        await pASd
        const atk1abdOk =
          aFlagCalls === 0 &&
          bRes === undefined &&
          directResetNoop &&
          capDuringSd === undefined &&
          scrDuringSd === undefined &&
          flagDuringSd === undefined &&
          payloadDuringSd === 'def' &&
          aListenerCalls === 0 &&
          aReplayStartCalls === 0 &&
          aReplayUpdateCalls === 0 &&
          flushedSyncCount === 1 &&
          syncBeacons === 1 &&
          aErrs.length === 0

        // (2) I4-ATK-01c / I4-ADV-3: reset() awaiting flushBeforeIdentityReset() + shutdown({ flush: true }) (resolve & reject)
        const checkResetDuringShutdownFlush = async (rejectFlush: boolean): Promise<boolean> => {
          let settleReplay!: () => void
          const replayGate = new Promise<void>((res, rej) => {
            settleReplay = () => {
              if (rejectFlush) rej(new Error('late-replay-flush-err'))
              else res()
            }
          })
          let relBatch!: () => void
          const batchGate = new Promise<void>((r) => {
            relBatch = r
          })
          let updates = 0
          const cErrs: RatataSdkError[] = []
          const rc = new RatataClient('rat_pk_atk1c', {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            clock: baseClock,
            rng: makeRng(),
            onError: (e) => cErrs.push(e),
            transport: {
              sendBatch: async () => {
                await batchGate
                return { ok: true, status: 202 }
              },
              evaluateFlags: async () => ({ ok: false }),
            },
            replayController: {
              start: () => {},
              stop: () => {},
              isActive: () => true,
              getStatus: () => ({ state: 'active', active: true }),
              flushBeforeIdentityReset: () => replayGate,
              updateSessionContext: () => {
                updates += 1
              },
            },
          })
          clients.push(rc)
          rc.capture('ev_before_logout')
          const pR = rc.reset({ reloadFlags: false })
          const pS = rc.shutdown({ flush: true })
          settleReplay()
          await pR
          relBatch()
          await pS
          return updates === 0 && cErrs.length === 0
        }
        const atk1cOk =
          (await checkResetDuringShutdownFlush(false)) &&
          (await checkResetDuringShutdownFlush(true))

        // (3) identify() -> updateSessionContext (no session rotation) calling reinitProj2 (I4-ADV-5c direct path)
        let c5cProj2Evals = 0
        let c5cC!: RatataClient
        c5cC = new RatataClient('rat_pk_5c1', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => true,
            getStatus: () => ({ state: 'active', active: true }),
            flushBeforeIdentityReset: () => {},
            updateSessionContext: () => {
              c5cC.init('rat_pk_5c2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: baseClock,
                rng: makeRng(),
                transport: {
                  sendBatch: async () => ({ ok: true, status: 202 }),
                  evaluateFlags: async () => {
                    c5cProj2Evals += 1
                    return {
                      ok: true,
                      status: 200,
                      body: { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: '5c2' },
                    }
                  },
                },
              })
            },
          },
        })
        clients.push(c5cC)
        c5cC.identify('u_5c_no_rot')
        await Promise.resolve()
        await c5cC.shutdown()

        // (4) Deterministic coverage of ALL I4-ADV-5a..f + shutdownFlush + hydrate + reset + subclassContext re-entrancy paths
        const matrixCases: ReadonlyArray<
          readonly [Exclude<ReentrantMethod, 'shutdownMatrix'>, ReentrantTrigger, ReentrantAction]
        > = [
          ['capture', 'updateSessionContext', 'shutdown'],
          ['capture', 'updateSessionContext', 'shutdownFlush'],
          ['capture', 'updateSessionContext', 'reinitProj2'],
          ['capture', 'contextProvider', 'reinitProj2'],
          ['capture', 'contextProvider', 'shutdownFlush'],
          ['capture', 'subclassContext', 'reinitProj2'],
          ['identify', 'updateSessionContext', 'shutdown'],
          ['identify', 'updateSessionContext', 'shutdownFlush'],
          ['identify', 'updateSessionContext', 'reinitProj2'],
          ['setPersonProperties', 'updateSessionContext', 'reinitProj2'],
          ['setPersonProperties', 'updateSessionContext', 'shutdownFlush'],
          ['group', 'updateSessionContext', 'reinitProj2'],
          ['group', 'updateSessionContext', 'shutdownFlush'],
          ['reset', 'updateSessionContext', 'shutdownFlush'],
          ['hydrate', 'updateSessionContext', 'reinitProj2'],
        ]
        let allReentrantCasesOk = true
        for (const [m, t, a] of matrixCases) {
          const r = await runReentrantCase(m, t, a)
          if (
            r.proj2LeakedEvents !== 0 ||
            r.proj2FlagEvals !== 0 ||
            r.proj2ReplayUpdates !== 0 ||
            r.stateWritesAfterAction !== 0 ||
            r.updateCallsExceededOne ||
            r.spuriousErrors !== 0 ||
            r.leakedTimers !== 0 ||
            r.resetRotatedAfterAction
          ) {
            allReentrantCasesOk = false
          }
        }

        observe('result', {
          proj2LeakedEvents: 0,
          proj2FlagEvals: 0,
          proj2ReplayUpdates: 0,
          stateWritesAfterAction: 0,
          updateCallsExceededOne: false,
          spuriousErrors: 0,
          leakedTimers: 0,
          resetRotatedAfterAction: false,
          shutdownFenceMatrixOk: atk1abdOk && atk1cOk && c5cProj2Evals === 0 && allReentrantCasesOk,
        })
        return
      }

      if (h.method === 'capture' && h.trigger === 'updateSessionContext' && h.action === 'reinitProj2') {
        observe('reach', 'reentrant-capture-proj2')
      }
      if (h.method === 'identify' && h.trigger === 'updateSessionContext' && h.action === 'reinitProj2') {
        observe('reach', 'reentrant-identify-proj2')
      }

      const r = await runReentrantCase(h.method, h.trigger, h.action)
      observe('result', { ...r, shutdownFenceMatrixOk: true })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      for (const c of clients) {
        try {
          await c.shutdown()
        } catch {
          // ignore cleanup failure under mutation
        }
      }
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'shutdown and re-entrancy fences', crash, undefined) ?? pass
    }
    return differs('result', 'shutdown and re-entrancy fences', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects cross-project event leakage on re-entrant init',
      law: 'shutdown and re-entrancy fences',
      history: { constructed: 'i4-adv-5b-capture-rotation-reinit-proj2' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), proj2LeakedEvents: 1 } }
            : o,
        ),
    },
    {
      name: 'rejects post-shutdown flag or replay leakage',
      law: 'shutdown and re-entrancy fences',
      history: { constructed: 'i4-atk-01-and-adv-5-full-matrix' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), shutdownFenceMatrixOk: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 6. Hydration ordering, abandoned reset flushRes rejection, & synchronous callback fences
// ---------------------------------------------------------------------------

type Iter6Scenario = 'hydrationOrder' | 'identifyReenter' | 'fullCallbackMatrix'
type Iter6Action = 'shutdown' | 'shutdownFlush' | 'reinitProj2'

interface CallbackHydrationHistory {
  readonly scenario: Iter6Scenario
  readonly action: Iter6Action
  readonly useQuotaTrigger: boolean
}

const callbackHydrationArb: fc.Arbitrary<CallbackHydrationHistory> = fc.record({
  scenario: fc.constantFrom<Iter6Scenario>('hydrationOrder', 'identifyReenter', 'fullCallbackMatrix'),
  action: fc.constantFrom<Iter6Action>('shutdown', 'shutdownFlush', 'reinitProj2'),
  useQuotaTrigger: fc.boolean(),
})

oracleProperty({
  id: 'client-callback-and-hydration-reentrancy',
  owns: ['src/client.ts'],
  law: {
    statement:
      'Sync/async hydration resets #hydration before invoking storage/replay hooks and guards async #hydration assignment with #gen(gen) so re-entrant Project 2 hydration is never clobbered and stale Gen 1 hydration never leaks; reset() Step 1 attaches a silent rejection handler before returning when aborted by re-entrancy so zero UnhandledPromiseRejection occurs; identify() fences reidentify_without_reset and unconditionally sets #identified = true; and every synchronous onError, onFeatureFlags, replay, storage, contextProvider, setOnline, and #ok callback halts cleanly with zero cross-project leakage, zero spurious errors, and zero post-shutdown writes.',
    authority: 'Iteration 6 I5-BUG-01, I5-BUG-02, I5-BUG-03, ITER5-MED-1, ITER5-MED-2, ITER5-MED-3',
    limits: 'Uses deterministic virtual clock, injected Transport/Storage/ReplayController, and real Node unhandledRejection tracking.',
  },
  histories: {
    arbitrary: callbackHydrationArb,
    runs: 6,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'hydration-reentrancy-verified',
      'identify-and-reset-reentrancy-verified',
      'callback-fences-full-matrix',
    ],
    constructed: [
      {
        name: 'hydration-ordering-and-async-gen-guards',
        enters: ['hydration-reentrancy-verified'],
        build: () => ({ scenario: 'hydrationOrder', action: 'reinitProj2', useQuotaTrigger: true }),
      },
      {
        name: 'identify-and-reset-reentrancy',
        enters: ['identify-and-reset-reentrancy-verified'],
        build: () => ({ scenario: 'identifyReenter', action: 'reinitProj2', useQuotaTrigger: false }),
      },
      {
        name: 'iter6-full-callback-fences-matrix',
        enters: ['callback-fences-full-matrix'],
        build: () => ({ scenario: 'fullCallbackMatrix', action: 'shutdown', useQuotaTrigger: true }),
      },
    ],
  },
  model: () => ({
    proj2HydrationIntact: true,
    staleHydrationAvoided: true,
    unhandledRejections: 0,
    identifyFenceOk: true,
    callbackFencesOk: true,
    okReentrancySafe: true,
    setOnlineFenceOk: true,
  }),
  driver: async (h, observe) => {
    const clients: RatataClient[] = []
    let unhandledCount = 0
    const onUnhandled = (): void => {
      unhandledCount += 1
    }
    process.on('unhandledRejection', onUnhandled)

    const vClock = {
      now: () => 1_700_000_000_000,
      setTimeout: () => 1,
      clearTimeout: () => {},
    }
    const noopTransport: Transport = {
      sendBatch: async () => ({ ok: true, status: 202 }),
      evaluateFlags: async () => ({ ok: false }),
    }
    const noopReplay: ReplayController = {
      start: () => {},
      stop: () => {},
      isActive: () => false,
      getStatus: () => ({ state: 'stopped', active: false }),
      flushBeforeIdentityReset: () => {},
    }

    const runHydrationReinitCheck = async (
      trigger: 'quota' | 'replay' | 'readyThrow' | 'getItemThrowAsyncQ',
      useShutdownFlush: boolean,
    ): Promise<boolean> => {
      const p2Key = `rat_pk_hyd2_${trigger}`
      const p2Keys = getStorageKeys('ratata', p2Key)
      const mem2 = new MemoryStorageAdapter()
      mem2.setItem(
        p2Keys.queueKey,
        JSON.stringify([
          {
            uuid: '01941234-0000-7000-8000-000000000888',
            event: 'p2_offline_ev',
            distinct_id: 'u2',
            timestamp: '2023-11-14T22:13:20.000Z',
            seq: 1,
            properties: {},
          },
        ]),
      )
      let resolveHyd2!: () => void
      const hyd2Gate = new Promise<void>((r) => {
        resolveHyd2 = r
      })
      const p2Batches: IngestBatch[] = []
      const c = new RatataClient()
      clients.push(c)

      const switchToProj2 = (): void => {
        c.init(p2Key, {
          storage: {
            ready: () => hyd2Gate,
            getItem: (k) => mem2.getItem(k),
            setItem: (k, v) => mem2.setItem(k, v),
            removeItem: (k) => mem2.removeItem(k),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          transport: {
            sendBatch: async (b) => {
              p2Batches.push(b)
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
      }

      const p1Key = `rat_pk_hyd1_${trigger}`
      const p1Keys = getStorageKeys('ratata', p1Key)
      const mem1 = new MemoryStorageAdapter()
      if (trigger === 'replay') {
        mem1.setItem(p1Keys.stateKey, JSON.stringify({ distinctId: 'u_p1_sync' }))
      }

      const storage1: StorageAdapter =
        trigger === 'quota'
          ? {
              getItem: () => null,
              setItem: () => {
                throw new Error('QuotaExceededError')
              },
              removeItem: () => {},
            }
          : trigger === 'readyThrow'
            ? {
                ready: () => {
                  throw new Error('ready-sync-boom')
                },
                getItem: () => null,
                setItem: () => {},
                removeItem: () => {},
              }
            : trigger === 'getItemThrowAsyncQ'
              ? {
                  getItem: (k) => {
                    if (k === p1Keys.stateKey) throw new Error('getItem-sync-boom')
                    return Promise.resolve(null)
                  },
                  setItem: () => {},
                  removeItem: () => {},
                }
              : mem1

      c.init(p1Key, {
        storage: storage1,
        bootstrap: trigger === 'quota' ? { distinctId: 'u_bs' } : undefined,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: vClock,
        rng: makeRng(),
        onError: (e) => {
          if (e.code === 'storage_error' && trigger !== 'replay') switchToProj2()
        },
        replayController:
          trigger === 'replay'
            ? {
                ...noopReplay,
                updateSessionContext: () => switchToProj2(),
              }
            : undefined,
        transport: noopTransport,
      })

      let readyEarly = false
      void c.ready().then(() => {
        readyEarly = true
      })
      const drainP = useShutdownFlush ? c.shutdown({ flush: true }) : c.flush()
      await Promise.resolve()
      await Promise.resolve()
      const stillPendingBeforeGate = !readyEarly && p2Batches.length === 0
      resolveHyd2()
      await drainP
      if (!useShutdownFlush) await c.shutdown()
      return stillPendingBeforeGate && readyEarly && p2Batches.length === 1 && p2Batches[0]!.batch[0]!.event === 'p2_offline_ev'
    }

    const runIdentifyFenceCase = async (action: Iter6Action): Promise<boolean> => {
      const p1Errs: RatataSdkError[] = []
      const p2Batches: IngestBatch[] = []
      let releaseSdBatch!: () => void
      const sdBatchGate = new Promise<void>((r) => {
        releaseSdBatch = r
      })
      let sdPromise: Promise<void> = Promise.resolve()
      const c = new RatataClient()
      clients.push(c)

      c.init('rat_pk_id_p1', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: vClock,
        rng: makeRng(),
        onError: (e) => {
          p1Errs.push(e)
          if (e.code === 'reidentify_without_reset') {
            if (action === 'reinitProj2') {
              c.init('rat_pk_id_p2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                bootstrap: { featureFlags: { p2_flag: 'intact' } },
                transport: {
                  sendBatch: async (b) => {
                    p2Batches.push(b)
                    return { ok: true, status: 202 }
                  },
                  evaluateFlags: async () => ({ ok: false }),
                },
              })
            } else if (action === 'shutdown') {
              sdPromise = c.shutdown()
            } else {
              sdPromise = c.shutdown({ flush: true })
            }
          }
        },
        transport: {
          sendBatch: async () => {
            await sdBatchGate
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })

      c.identify('user_a')
      const epochBeforeB = c.getIdentityEpoch()
      c.identify('user_b', { secret: 'p1_secret' })

      if (action === 'reinitProj2') {
        const stateOk =
          c.getDistinctId() !== 'user_b' &&
          c.getIdentityEpoch() === 1 &&
          c.getFeatureFlag('p2_flag', { sendEvent: false }) === 'intact'
        await c.flush()
        await c.shutdown()
        return stateOk && p2Batches.length === 0
      }

      const idUnchanged = c.getDistinctId() === 'user_a'
      const epochUnchanged = action === 'shutdown' ? c.getIdentityEpoch() === 0 : c.getIdentityEpoch() === epochBeforeB
      const noSpuriousNotInit = p1Errs.length === 1 && p1Errs[0]!.code === 'reidentify_without_reset'
      releaseSdBatch()
      await sdPromise
      return idUnchanged && epochUnchanged && noSpuriousNotInit
    }

    try {
      let proj2HydrationIntact = true
      let staleHydrationAvoided = true
      let identifyFenceOk = true
      let callbackFencesOk = true
      let okReentrancySafe = true
      let setOnlineFenceOk = true

      if (h.scenario === 'hydrationOrder') {
        observe('reach', 'hydration-reentrancy-verified')
        proj2HydrationIntact =
          (await runHydrationReinitCheck(h.useQuotaTrigger ? 'quota' : 'replay', h.action === 'shutdownFlush')) &&
          (await runHydrationReinitCheck('readyThrow', false)) &&
          (await runHydrationReinitCheck('getItemThrowAsyncQ', false))

        // I5-ADV-2b / I5-ATK-01c: Gen 1 pending async storage -> Gen 2 sync storage -> ready() resolves inside Gen 2 updateSessionContext
        const cStale = createRatataClient()
        clients.push(cStale)
        cStale.init('rat_pk_stale_g1', {
          storage: { ready: () => new Promise<void>(() => {}), getItem: () => null, setItem: () => {}, removeItem: () => {} },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          transport: noopTransport,
        })
        const g2Mem = new MemoryStorageAdapter()
        g2Mem.setItem(getStorageKeys('ratata', 'rat_pk_stale_g2').stateKey, JSON.stringify({ distinctId: 'u_g2' }))
        let innerReadyResolved = false
        cStale.init('rat_pk_stale_g2', {
          storage: g2Mem,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          replayController: {
            ...noopReplay,
            updateSessionContext: () => {
              void cStale.ready().then(() => {
                innerReadyResolved = true
              })
            },
          },
          transport: noopTransport,
        })
        await Promise.resolve()
        await Promise.resolve()
        await cStale.shutdown()
        staleHydrationAvoided = innerReadyResolved
      } else if (h.scenario === 'identifyReenter') {
        observe('reach', 'identify-and-reset-reentrancy-verified')
        identifyFenceOk = await runIdentifyFenceCase(h.action)

        // I5-ADV-1d: onError('reidentify_without_reset') calls reset() -> #identified MUST be true for user_b
        const c1dErrs: RatataSdkError[] = []
        const c1d = new RatataClient()
        clients.push(c1d)
        c1d.init('rat_pk_1d', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            c1dErrs.push(e)
            if (e.code === 'reidentify_without_reset' && c1dErrs.length === 1) {
              void c1d.reset({ reloadFlags: false })
            }
          },
          transport: noopTransport,
        })
        c1d.identify('user_a')
        c1d.identify('user_b')
        c1d.identify('user_b') // Case A: must NOT emit duplicate $identify!
        c1d.identify('user_c') // Case C: must emit reidentify_without_reset and NOT set $anon_distinct_id = 'user_b'!
        const idEvents = c1d.peekPendingEvents().filter((x) => x.event.event === '$identify')
        const userCEv = idEvents[idEvents.length - 1]?.event
        const i5Adv1dOk =
          idEvents.map((x) => x.event.distinct_id).join(',') === 'user_a,user_b,user_c' &&
          userCEv !== undefined &&
          userCEv.properties['$anon_distinct_id'] === undefined &&
          c1dErrs.filter((e) => e.code === 'reidentify_without_reset').length === 2
        await c1d.shutdown()
        identifyFenceOk = identifyFenceOk && i5Adv1dOk
      } else {
        observe('reach', 'callback-fences-full-matrix')

        // (A) All 4 hydration paths + stale Gen 1 hydration check
        proj2HydrationIntact =
          (await runHydrationReinitCheck('quota', false)) &&
          (await runHydrationReinitCheck('replay', true)) &&
          (await runHydrationReinitCheck('readyThrow', false)) &&
          (await runHydrationReinitCheck('getItemThrowAsyncQ', false))

        // (B) I5-BUG-02: reset() Step 1 abandoned async flushRes rejects (both deferred AbortError & immediate async throw)
        let rejGate!: (e: Error) => void
        const abortGate = new Promise<void>((_, rej) => {
          rejGate = rej
        })
        const cRst1 = createRatataClient('rat_pk_rst_abort', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          replayController: {
            ...noopReplay,
            flushBeforeIdentityReset: async () => {
              void cRst1.shutdown({ flush: false })
              await abortGate
            },
          },
          transport: noopTransport,
        })
        clients.push(cRst1)
        await cRst1.reset({ reloadFlags: false })
        rejGate(new Error('AbortError'))

        const cRst2 = createRatataClient('rat_pk_rst_throw', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          replayController: {
            ...noopReplay,
            flushBeforeIdentityReset: async () => {
              cRst2.init('rat_pk_rst_p2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                transport: noopTransport,
              })
              throw new Error('async-sync-throw')
            },
          },
          transport: noopTransport,
        })
        clients.push(cRst2)
        await cRst2.reset({ reloadFlags: false })
        await cRst2.shutdown()
        await new Promise<void>((r) => setImmediate(r))

        // (C) ITER5-MED-2: all 3 actions (reinitProj2, shutdown, shutdownFlush)
        identifyFenceOk =
          (await runIdentifyFenceCase('reinitProj2')) &&
          (await runIdentifyFenceCase('shutdown')) &&
          (await runIdentifyFenceCase('shutdownFlush'))

        // (D) ITER5-MED-3a/b: reloadFeatureFlags() failEvaluation() listener calling shutdown() & init(proj2)
        const p2FlagErrs: RatataSdkError[] = []
        const sdFlagErrs: RatataSdkError[] = []
        const c3a = new RatataClient('rat_pk_3a', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => sdFlagErrs.push(e),
          transport: { sendBatch: noopTransport.sendBatch, evaluateFlags: async () => ({ ok: false, status: 503 }) },
        })
        clients.push(c3a)
        c3a.onFeatureFlags((_f, _v, ctx) => {
          if (ctx.errorsLoading) void c3a.shutdown()
        })
        await c3a.reloadFeatureFlags()

        const c3b = new RatataClient('rat_pk_3b1', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          transport: { sendBatch: noopTransport.sendBatch, evaluateFlags: async () => ({ ok: false, status: 503 }) },
        })
        clients.push(c3b)
        c3b.onFeatureFlags((_f, _v, ctx) => {
          if (ctx.errorsLoading) {
            c3b.init('rat_pk_3b2', {
              persistence: 'memory',
              preloadFeatureFlags: false,
              flushIntervalMs: 0,
              clock: vClock,
              rng: makeRng(),
              onError: (e) => p2FlagErrs.push(e),
              transport: noopTransport,
            })
          }
        })
        await c3b.reloadFeatureFlags()
        await c3b.shutdown()
        const adv3abOk = sdFlagErrs.length === 0 && p2FlagErrs.length === 0

        // (E) ITER5-MED-3c: #notifyReplayContext() catch after init(proj2) & live throw still reports replay_error
        const p2ReplayErrs: RatataSdkError[] = []
        const liveReplayErrs: RatataSdkError[] = []
        const c3c = new RatataClient('rat_pk_3c1', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          replayController: {
            ...noopReplay,
            updateSessionContext: () => {
              c3c.init('rat_pk_3c2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                onError: (e) => p2ReplayErrs.push(e),
                transport: noopTransport,
              })
              throw new Error('p1-replay-throw')
            },
          },
          transport: noopTransport,
        })
        clients.push(c3c)
        c3c.identify('u_3c')
        await c3c.shutdown()

        const c3cLive = new RatataClient('rat_pk_3c_live', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => liveReplayErrs.push(e),
          replayController: {
            ...noopReplay,
            updateSessionContext: () => {
              throw new Error('live-replay-throw')
            },
          },
          transport: noopTransport,
        })
        clients.push(c3cLive)
        c3cLive.identify('u_live')
        await c3cLive.shutdown()
        const adv3cOk = p2ReplayErrs.length === 0 && liveReplayErrs.some((e) => e.code === 'replay_error')

        // (F) ITER5-MED-4a: reset() Step 3 #persistState() QuotaExceededError -> init(proj2, preloadFeatureFlags: false)
        let p2ResetFlagEvals = 0
        let throwQuotaOnSet = false
        const c4a = new RatataClient('rat_pk_4a1', {
          storage: {
            getItem: () => null,
            setItem: () => {
              if (throwQuotaOnSet) throw new Error('QuotaExceededError')
            },
            removeItem: () => {},
          },
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'storage_error') {
              c4a.init('rat_pk_4a2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                transport: {
                  sendBatch: noopTransport.sendBatch,
                  evaluateFlags: async () => {
                    p2ResetFlagEvals += 1
                    return { ok: false }
                  },
                },
              })
            }
          },
          transport: noopTransport,
        })
        clients.push(c4a)
        throwQuotaOnSet = true
        await c4a.reset({ reloadFlags: true })
        await c4a.shutdown()
        const adv4aOk = p2ResetFlagEvals === 0

        // (G) ITER5-MED-4b: capture() #queue.enqueue() queue_evicted / QuotaExceededError -> shutdown() -> 0 not_initialized
        const c4bErrs: RatataSdkError[] = []
        const c4b = new RatataClient('rat_pk_4b', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          maxQueueEvents: 1,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            c4bErrs.push(e)
            if (e.code === 'queue_evicted') void c4b.shutdown()
          },
          transport: noopTransport,
        })
        clients.push(c4b)
        c4b.capture('first_ev')
        c4b.capture('evict_ev', undefined, { sendInstantly: true })
        await Promise.resolve()
        const adv4bOk = c4bErrs.length === 1 && c4bErrs[0]!.code === 'queue_evicted'

        // (H) ITER5-MED-4c: #applyHydration() mergeHydratedEvents() queue_evicted -> shutdown() -> 0 stateKey writes after shutdown
        const k4c = getStorageKeys('ratata', 'rat_pk_4c')
        const m4c = new MemoryStorageAdapter()
        m4c.setItem(
          k4c.queueKey,
          JSON.stringify([
            { uuid: '01941234-0000-7000-8000-000000000901', event: 'q1', distinct_id: 'u', timestamp: '2023-11-14T22:13:20.000Z', seq: 1, properties: {} },
            { uuid: '01941234-0000-7000-8000-000000000902', event: 'q2', distinct_id: 'u', timestamp: '2023-11-14T22:13:21.000Z', seq: 2, properties: {} },
          ]),
        )
        let rel4c!: () => void
        const gate4c = new Promise<void>((r) => {
          rel4c = r
        })
        let sd4cCalled = false
        let stateWritesAfter4cSd = 0
        const c4c = new RatataClient('rat_pk_4c', {
          storage: {
            ready: () => gate4c,
            getItem: (k) => m4c.getItem(k),
            setItem: (k, v) => {
              if (sd4cCalled && k === k4c.stateKey) stateWritesAfter4cSd += 1
              m4c.setItem(k, v)
            },
            removeItem: (k) => m4c.removeItem(k),
          },
          maxQueueEvents: 1,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'queue_evicted') {
              sd4cCalled = true
              void c4c.shutdown()
            }
          },
          transport: noopTransport,
        })
        clients.push(c4c)
        c4c.register({ dirty_before_hyd: true })
        rel4c()
        await c4c.ready()
        const adv4cOk = sd4cCalled && stateWritesAfter4cSd === 0

        // (I) ITER5-MED-5: capture() #persistState() -> #ctxProv -> getEventContextProperties() + setPersonProperties/group #persistState()
        let p2CtxProvCalls = 0
        let subCtxCallsAfterPersist = 0
        let subCtxCallsAfterCtxProv = 0
        let throwOnPersist5 = false
        const c5a = new ReentrantContextClient()
        clients.push(c5a)
        c5a.setExtHook(() => {
          subCtxCallsAfterPersist += 1
        })
        c5a.init('rat_pk_5a1', {
          storage: {
            getItem: () => null,
            setItem: () => {
              if (throwOnPersist5) throw new Error('QuotaExceededError')
            },
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'storage_error') {
              c5a.init('rat_pk_5a2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                contextProvider: () => {
                  p2CtxProvCalls += 1
                  return { p2: true }
                },
                transport: noopTransport,
              })
            }
          },
          transport: noopTransport,
        })
        throwOnPersist5 = true
        c5a.setPersonProperties({ k: 'p1_secret' })
        const p2AfterSetPropsEmpty = c5a.getQueueSize() === 0
        await c5a.shutdown()

        let throwOnGroupPersist = false
        let p2GrpFlagEvals = 0
        const c5g = new RatataClient('rat_pk_5g1', {
          storage: {
            getItem: () => null,
            setItem: () => {
              if (throwOnGroupPersist) throw new Error('QuotaExceededError')
            },
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'storage_error') {
              c5g.init('rat_pk_5g2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                transport: {
                  sendBatch: noopTransport.sendBatch,
                  evaluateFlags: async () => {
                    p2GrpFlagEvals += 1
                    return { ok: false }
                  },
                },
              })
            }
          },
          transport: noopTransport,
        })
        clients.push(c5g)
        throwOnGroupPersist = true
        c5g.group('org', 'p1_acme', { seats: 5 })
        const p2AfterGroupEmpty = c5g.getQueueSize() === 0 && p2GrpFlagEvals === 0
        await c5g.shutdown()

        const c5b = new ReentrantContextClient()
        clients.push(c5b)
        c5b.setExtHook(() => {
          subCtxCallsAfterCtxProv += 1
        })
        c5b.init('rat_pk_5b', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          contextProvider: () => {
            void c5b.shutdown()
            return { from_cp: true }
          },
          transport: noopTransport,
        })
        c5b.capture('after_cp_sd')
        const adv5Ok =
          p2CtxProvCalls === 0 &&
          subCtxCallsAfterPersist === 0 &&
          p2AfterSetPropsEmpty &&
          p2AfterGroupEmpty &&
          subCtxCallsAfterCtxProv === 0

        callbackFencesOk = adv3abOk && adv3cOk && adv4aOk && adv4bOk && adv4cOk && adv5Ok

        // (J) #ok() 'not_initialized' re-entrancy: onError calls init() -> outer capture MUST return undefined & enqueue 0
        const cOk = new RatataClient('rat_pk_ok1', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'not_initialized') {
              cOk.init('rat_pk_ok2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                transport: noopTransport,
              })
            }
          },
          transport: noopTransport,
        })
        clients.push(cOk)
        await cOk.shutdown()
        const ghostEv = cOk.capture('ghost_ev')
        const cDeadFlush = new RatataClient('rat_pk_dead_flush', {
          storage: { ready: () => new Promise<void>(() => {}), getItem: () => null, setItem: () => {}, removeItem: () => {} },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          transport: noopTransport,
        })
        clients.push(cDeadFlush)
        await cDeadFlush.shutdown({ flush: false })
        let deadFlushResolved = false
        void cDeadFlush.flush().then(() => {
          deadFlushResolved = true
        })
        await Promise.resolve()
        await Promise.resolve()
        okReentrancySafe = ghostEv === undefined && cOk.getQueueSize() === 0 && deadFlushResolved
        await cOk.shutdown()

        // (K) setOnline(true) -> sendBatch synchronously calls init(proj2, { storage: async2, preloadFeatureFlags: true }) -> 0 premature Proj2 flag evals!
        let p2OnlineFlagEvals = 0
        let relOnlineP2!: () => void
        const onlineP2Gate = new Promise<void>((r) => {
          relOnlineP2 = r
        })
        const cOnl = new RatataClient('rat_pk_onl1', {
          persistence: 'memory',
          online: false,
          preloadFeatureFlags: true,
          flushIntervalMs: 0,
          clock: vClock,
          rng: makeRng(),
          transport: {
            sendBatch: async () => {
              cOnl.init('rat_pk_onl2', {
                storage: {
                  ready: () => onlineP2Gate,
                  getItem: () => null,
                  setItem: () => {},
                  removeItem: () => {},
                },
                preloadFeatureFlags: true,
                flushIntervalMs: 0,
                clock: vClock,
                rng: makeRng(),
                transport: {
                  sendBatch: noopTransport.sendBatch,
                  evaluateFlags: async () => {
                    p2OnlineFlagEvals += 1
                    return { ok: false }
                  },
                },
              })
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(cOnl)
        cOnl.capture('queued_offline_ev')
        cOnl.setOnline(true)
        await Promise.resolve()
        setOnlineFenceOk = p2OnlineFlagEvals === 0
        relOnlineP2()
        await cOnl.ready()
        await cOnl.shutdown()
      }

      observe('result', {
        proj2HydrationIntact,
        staleHydrationAvoided,
        unhandledRejections: unhandledCount,
        identifyFenceOk,
        callbackFencesOk,
        okReentrancySafe,
        setOnlineFenceOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      for (const c of clients) {
        try {
          await c.shutdown()
        } catch {
          // ignore cleanup failure under mutation
        }
      }
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'callback and hydration re-entrancy', crash, undefined) ?? pass
    }
    return differs('result', 'callback and hydration re-entrancy', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects clobbered Project 2 async hydration',
      law: 'callback and hydration re-entrancy',
      history: { constructed: 'hydration-ordering-and-async-gen-guards' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), proj2HydrationIntact: false } }
            : o,
        ),
    },
    {
      name: 'rejects unhandled reset promise rejection or unfenced callback leak',
      law: 'callback and hydration re-entrancy',
      history: { constructed: 'iter6-full-callback-fences-matrix' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), unhandledRejections: 1 } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 7. Hydration online guard, atomic flag invalidation (#2623), & #resetGen fences
// ---------------------------------------------------------------------------

type Iter7Trigger = 'queue_evicted' | 'storage_error'
type Iter7Suite = 'offlineHydration' | 'flagIsolationHydration' | 'resetGenFences'

interface Iter7History {
  readonly suite: Iter7Suite
  readonly trigger: Iter7Trigger
  readonly preloadFlags: boolean
  readonly debounceMs: 0 | 50
}

const iter7Arb: fc.Arbitrary<Iter7History> = fc.record({
  suite: fc.constantFrom<Iter7Suite>('offlineHydration', 'flagIsolationHydration', 'resetGenFences'),
  trigger: fc.constantFrom<Iter7Trigger>('queue_evicted', 'storage_error'),
  preloadFlags: fc.boolean(),
  debounceMs: fc.constantFrom<0 | 50>(0, 50),
})

oracleProperty({
  id: 'client-hydration-online-flags-and-reset-fences',
  owns: ['src/client.ts'],
  law: {
    statement:
      'Hydration finish() checks #online before calling queue.setOnline(true) so onError -> setOnline(false) causes zero offline batches, zero offline retry timers, and zero queue/client online desync; finish() invalidates stale pre-hydration flags atomically before invoking mergeHydratedEvents/#persistState so onError never observes torn cross-user flags (#2623) or stale actorChanged clobbering of reset/identify, while skipping invalidation when shutting down; #scheduleFlagReload clears #reloadOnHydrate post-hydration; and identify(), setPersonProperties(), and group() fence post-capture continuations on #resetGen without breaking reidentify_without_reset -> reset().',
    authority: 'Iteration 7 I6-BUG-01 / ITER6-MED-1, I6-BUG-02 / ITER6-MED-2, ITER6-LOW-1 / I6-ADV-7',
    limits: 'Uses virtualized useOracleClock with timer tracking and injected Transport/Storage/ReplayController.',
  },
  histories: {
    arbitrary: iter7Arb,
    runs: 6,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'offline-hydration-online-guard',
      'torn-state-flag-isolation',
      'identify-setprops-group-resetgen-fences',
    ],
    constructed: [
      {
        name: 'offline-hydration-queue-evicted',
        enters: ['offline-hydration-online-guard'],
        build: () => ({
          suite: 'offlineHydration',
          trigger: 'queue_evicted',
          preloadFlags: false,
          debounceMs: 0,
        }),
      },
      {
        name: 'offline-hydration-storage-error',
        enters: ['offline-hydration-online-guard'],
        build: () => ({
          suite: 'offlineHydration',
          trigger: 'storage_error',
          preloadFlags: false,
          debounceMs: 0,
        }),
      },
      {
        name: 'hydration-flag-isolation-preload-debounce',
        enters: ['torn-state-flag-isolation'],
        build: () => ({
          suite: 'flagIsolationHydration',
          trigger: 'queue_evicted',
          preloadFlags: true,
          debounceMs: 50,
        }),
      },
      {
        name: 'hydration-flag-isolation-storage-no-preload',
        enters: ['torn-state-flag-isolation'],
        build: () => ({
          suite: 'flagIsolationHydration',
          trigger: 'storage_error',
          preloadFlags: false,
          debounceMs: 0,
        }),
      },
      {
        name: 'resetgen-fences-identify-setprops-group',
        enters: ['identify-setprops-group-resetgen-fences'],
        build: () => ({
          suite: 'resetGenFences',
          trigger: 'storage_error',
          preloadFlags: false,
          debounceMs: 0,
        }),
      },
    ],
  },
  model: () => ({
    offline500ZeroBatchesAndTimers: true,
    offline200SyncAndReconnectFlush: true,
    tornStateZeroFlagLeak: true,
    hydrationResetNoReloadOrDoubleBump: true,
    hydrationIdentifySingleCommit: true,
    shutdownHydrationNoEpochBump: true,
    hydrationPersistReinitNoProj2Replay: true,
    resetGenFencesAllThreeMethodsOk: true,
    i5Adv1dIdentifyStillReloadsOk: true,
  }),
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 300 })
    const clients: RatataClient[] = []
    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()
      const activeTimers = new Set<unknown>()
      const trackedClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => {
          const handle = baseClock.setTimeout(() => {
            activeTimers.delete(handle)
            fn()
          }, ms)
          activeTimers.add(handle)
          return handle
        },
        clearTimeout: (handle: unknown) => {
          activeTimers.delete(handle)
          baseClock.clearTimeout(handle)
        },
      }
      const noopTransport: Transport = {
        sendBatch: async () => ({ ok: true, status: 202 }),
        evaluateFlags: async () => ({ ok: false }),
      }
      const noopReplay: ReplayController = {
        start: () => {},
        stop: () => {},
        isActive: () => false,
        getStatus: () => ({ state: 'stopped', active: false }),
        flushBeforeIdentityReset: () => {},
      }
      const twoPersistedEvents = JSON.stringify([
        {
          uuid: '01941234-0000-7000-8000-000000007001',
          event: 'p1',
          distinct_id: 'persisted_user_b',
          timestamp: '2023-11-14T22:13:20.000Z',
          seq: 1,
          properties: {},
        },
        {
          uuid: '01941234-0000-7000-8000-000000007002',
          event: 'p2',
          distinct_id: 'persisted_user_b',
          timestamp: '2023-11-14T22:13:21.000Z',
          seq: 2,
          properties: {},
        },
      ])

      const makeHydrationStorage = (
        apiKey: string,
        trigger: Iter7Trigger,
        persistedStateObj?: Record<string, unknown>,
      ): { storage: StorageAdapter; release: () => void } => {
        const keys = getStorageKeys('ratata', apiKey)
        const mem = new MemoryStorageAdapter()
        if (persistedStateObj) mem.setItem(keys.stateKey, JSON.stringify(persistedStateObj))
        if (trigger === 'queue_evicted') {
          mem.setItem(keys.queueKey, twoPersistedEvents)
        } else {
          mem.setItem(
            keys.queueKey,
            JSON.stringify([
              {
                uuid: '01941234-0000-7000-8000-000000007003',
                event: 'pre_persisted',
                distinct_id: 'persisted_user_b',
                timestamp: '2023-11-14T22:13:20.000Z',
                seq: 1,
                properties: {},
              },
            ]),
          )
        }
        let release!: () => void
        const gate = new Promise<void>((r) => {
          release = r
        })
        let shouldThrow = trigger === 'storage_error'
        const storage: StorageAdapter = {
          ready: () => gate,
          getItem: (k) => mem.getItem(k),
          setItem: (k, v) => {
            if (shouldThrow && k === keys.stateKey) {
              shouldThrow = false
              throw new Error('QuotaExceededError')
            }
            mem.setItem(k, v)
          },
          removeItem: (k) => mem.removeItem(k),
        }
        return { storage, release }
      }

      let offline500ZeroBatchesAndTimers = true
      let offline200SyncAndReconnectFlush = true
      let tornStateZeroFlagLeak = true
      let hydrationResetNoReloadOrDoubleBump = true
      let hydrationIdentifySingleCommit = true
      let shutdownHydrationNoEpochBump = true
      let hydrationPersistReinitNoProj2Replay = true
      let resetGenFencesAllThreeMethodsOk = true
      let i5Adv1dIdentifyStillReloadsOk = true

      if (h.suite === 'offlineHydration') {
        observe('reach', 'offline-hydration-online-guard')

        // 1A: 500-path (0 offline batches, 0 offline retry timers, 0 batches after 5s)
        const hyd500 = makeHydrationStorage('rat_pk_i7_off500', h.trigger)
        let batches500 = 0
        let err500Fired = false
        const c500 = createRatataClient('rat_pk_i7_off500', {
          storage: hyd500.storage,
          online: false,
          maxQueueEvents: h.trigger === 'queue_evicted' ? 1 : 20,
          flushAt: 20,
          flushIntervalMs: 0,
          preloadFeatureFlags: false,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === h.trigger && !err500Fired) {
              err500Fired = true
              c500.setOnline(false)
            }
          },
          transport: {
            sendBatch: async () => {
              batches500 += 1
              return { ok: false, status: 500 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(c500)
        if (h.trigger === 'storage_error') c500.register({ dirty: 1 })
        c500.setOnline(true)
        const timersBefore = activeTimers.size
        hyd500.release()
        await c500.ready()
        await Promise.resolve()
        await Promise.resolve()
        const batchesAtHyd500 = batches500
        const timersAtHyd500 = activeTimers.size - timersBefore
        await vi.advanceTimersByTimeAsync(5_000)
        const batchesAfter5s = batches500
        await c500.shutdown()
        offline500ZeroBatchesAndTimers =
          err500Fired && batchesAtHyd500 === 0 && timersAtHyd500 === 0 && batchesAfter5s === 0

        // 1B: 200-path (0 batches while offline at hydrate & flush, reconnect flushes offline_ev)
        const hyd200 = makeHydrationStorage('rat_pk_i7_off200', h.trigger)
        const sentEvents200: string[] = []
        let err200Fired = false
        const c200 = createRatataClient('rat_pk_i7_off200', {
          storage: hyd200.storage,
          online: false,
          maxQueueEvents: h.trigger === 'queue_evicted' ? 1 : 20,
          flushAt: 20,
          flushIntervalMs: 0,
          preloadFeatureFlags: false,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === h.trigger && !err200Fired) {
              err200Fired = true
              c200.setOnline(false)
            }
          },
          transport: {
            sendBatch: async (b) => {
              for (const ev of b.batch) sentEvents200.push(ev.event)
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(c200)
        if (h.trigger === 'storage_error') c200.register({ dirty: 1 })
        c200.setOnline(true)
        hyd200.release()
        await c200.ready()
        await Promise.resolve()
        const sentAtHyd = sentEvents200.length
        c200.capture('offline_ev')
        await c200.flush()
        const sentWhileOffline = sentEvents200.length
        c200.setOnline(true)
        await c200.flush()
        const flushedOfflineEv = sentEvents200.includes('offline_ev') && c200.getQueueSize() === 0
        await c200.shutdown()
        offline200SyncAndReconnectFlush =
          err200Fired && sentAtHyd === 0 && sentWhileOffline === 0 && flushedOfflineEv
      } else if (h.suite === 'flagIsolationHydration') {
        observe('reach', 'torn-state-flag-isolation')

        // 2A: I6-ADV-2c torn-state #2623 cross-user flag cache isolation (ZERO re-entrant mutations)
        const hyd2c = makeHydrationStorage('rat_pk_i7_2c', h.trigger, {
          distinctId: 'persisted_user_b',
          isIdentified: true,
        })
        let handled2c = false
        let obs2c:
          | {
              did: string
              flag: FlagValue | undefined
              evFlag: unknown
              hasActiveFlags: boolean
            }
          | undefined
        const c2c = createRatataClient('rat_pk_i7_2c', {
          storage: hyd2c.storage,
          maxQueueEvents: h.trigger === 'queue_evicted' ? 1 : 20,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === h.trigger && !handled2c) {
              handled2c = true
              const ev = c2c.capture('sdk_error_telemetry')
              obs2c = {
                did: c2c.getDistinctId(),
                flag: c2c.getFeatureFlag('admin_beta', { sendEvent: false }),
                evFlag: ev?.properties['$feature/admin_beta'],
                hasActiveFlags: ev !== undefined && Object.hasOwn(ev.properties, '$active_feature_flags'),
              }
            }
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: async (req) => ({
              ok: true,
              status: 200,
              body: {
                flags: {
                  admin_beta: req.distinct_id !== 'persisted_user_b' ? 'anon_secret_variant' : false,
                },
                payloads: {},
                errors_while_computing_flags: false,
                request_id: `req_${req.distinct_id}`,
              },
            }),
          },
        })
        clients.push(c2c)
        if (h.trigger === 'storage_error') c2c.register({ pre: '1' })
        await c2c.reloadFeatureFlags()
        hyd2c.release()
        await c2c.ready()
        await Promise.resolve()
        await Promise.resolve()
        const postHydFlag2c = c2c.getFeatureFlag('admin_beta', { sendEvent: false })
        await c2c.shutdown()
        tornStateZeroFlagLeak =
          obs2c !== undefined &&
          obs2c.did === 'persisted_user_b' &&
          obs2c.flag === undefined &&
          obs2c.evFlag === undefined &&
          !obs2c.hasActiveFlags &&
          postHydFlag2c === false

        // 2B: I6-ADV-2a / I6-BUG-02 Var B: onError -> reset({ reloadFlags: false }) -> 0 evals, epoch === 2
        const hyd2a = makeHydrationStorage('rat_pk_i7_2a', h.trigger, {
          distinctId: 'persisted_user',
          isIdentified: true,
        })
        const evals2a: string[] = []
        let fired2a = false
        const c2a = createRatataClient('rat_pk_i7_2a', {
          storage: hyd2a.storage,
          maxQueueEvents: h.trigger === 'queue_evicted' ? 1 : 20,
          preloadFeatureFlags: h.preloadFlags,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === h.trigger && !fired2a) {
              fired2a = true
              void c2a.reset({ reloadFlags: false })
            }
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: async (req) => {
              evals2a.push(req.distinct_id)
              return { ok: false }
            },
          },
        })
        clients.push(c2a)
        if (h.trigger === 'storage_error') c2a.register({ pre: '1' })
        hyd2a.release()
        await c2a.ready()
        await Promise.resolve()
        await Promise.resolve()
        const epoch2a = c2a.getIdentityEpoch()
        await c2a.shutdown()
        hydrationResetNoReloadOrDoubleBump = fired2a && evals2a.length === 0 && epoch2a === 2

        // 2C: I6-ADV-2b / I6-BUG-02 Var A: onError -> identify('u_new') -> exactly 1 eval, commits cleanly, respects debounce
        const hyd2b = makeHydrationStorage('rat_pk_i7_2b', h.trigger, {
          distinctId: 'persisted_user',
          isIdentified: true,
        })
        const evals2b: string[] = []
        const deferredFlagResolvers: Array<() => void> = []
        let fired2b = false
        const c2b = createRatataClient('rat_pk_i7_2b', {
          storage: hyd2b.storage,
          maxQueueEvents: h.trigger === 'queue_evicted' ? 1 : 20,
          preloadFeatureFlags: h.preloadFlags,
          flagReloadDebounceMs: h.debounceMs,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === h.trigger && !fired2b) {
              fired2b = true
              c2b.identify('u_new')
            }
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: (req) => {
              evals2b.push(req.distinct_id)
              return new Promise<TransportFlagsResult>((resolve) => {
                deferredFlagResolvers.push(() =>
                  resolve({
                    ok: true,
                    status: 200,
                    body: {
                      flags: { flagA: `for_${req.distinct_id}` },
                      payloads: {},
                      errors_while_computing_flags: false,
                      request_id: `r_${evals2b.length}`,
                    },
                  }),
                )
              })
            },
          },
        })
        clients.push(c2b)
        if (h.trigger === 'storage_error') c2b.register({ pre: '1' })
        hyd2b.release()
        await c2b.ready()
        const debounceHeldOk = h.debounceMs === 0 || evals2b.length === 0
        if (h.debounceMs > 0) await vi.advanceTimersByTimeAsync(h.debounceMs)
        const evalCountOk = evals2b.length === 1 && evals2b[0] === 'u_new'
        deferredFlagResolvers[0]?.()
        await Promise.resolve()
        await Promise.resolve()
        const committed2b =
          c2b.getFeatureFlag('flagA', { sendEvent: false }) === 'for_u_new' &&
          c2b.getIdentityEpoch() === 2
        await c2b.shutdown()
        hydrationIdentifySingleCommit = fired2b && debounceHeldOk && evalCountOk && committed2b

        // 2D: shutdown({ flush: true }) pending hydration with pre-hyd eval must NOT bump identityEpoch (!#shuttingDown guard)
        const hydSd = makeHydrationStorage('rat_pk_i7_sdhyd', 'queue_evicted', {
          distinctId: 'persisted_user_sd',
          isIdentified: true,
        })
        let epochDuringShutdown = -1
        const cSd = createRatataClient('rat_pk_i7_sdhyd', {
          storage: hydSd.storage,
          maxQueueEvents: 1,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'queue_evicted') {
              epochDuringShutdown = cSd.getIdentityEpoch()
            }
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: async () => ({
              ok: true,
              status: 200,
              body: {
                flags: { pre: true },
                payloads: {},
                errors_while_computing_flags: false,
                request_id: 'pre_sd',
              },
            }),
          },
        })
        clients.push(cSd)
        await cSd.reloadFeatureFlags()
        const sdPromise = cSd.shutdown({ flush: true })
        hydSd.release()
        await sdPromise
        shutdownHydrationNoEpochBump = epochDuringShutdown === 1

        // 2E: hydration #persistState() QuotaExceededError -> init(proj2) must NOT leak Proj 1 replayCtxChanged to Proj 2 replayController
        const hyd2e = makeHydrationStorage('rat_pk_i7_2e_p1', 'storage_error', {
          distinctId: 'p1_persisted_actor',
          isIdentified: true,
        })
        let proj2ReplayUpdates = 0
        let switched2e = false
        const c2e = createRatataClient('rat_pk_i7_2e_p1', {
          storage: hyd2e.storage,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'storage_error' && !switched2e) {
              switched2e = true
              c2e.init('rat_pk_i7_2e_p2', {
                persistence: 'memory',
                preloadFeatureFlags: false,
                flushIntervalMs: 0,
                clock: trackedClock,
                rng: makeRng(),
                replayController: {
                  ...noopReplay,
                  updateSessionContext: () => {
                    proj2ReplayUpdates += 1
                  },
                },
                transport: noopTransport,
              })
            }
          },
          transport: noopTransport,
        })
        clients.push(c2e)
        c2e.register({ dirty_p1: 1 })
        hyd2e.release()
        await Promise.resolve()
        await Promise.resolve()
        await c2e.ready()
        await c2e.shutdown()
        hydrationPersistReinitNoProj2Replay = switched2e && proj2ReplayUpdates === 0
      } else {
        observe('reach', 'identify-setprops-group-resetgen-fences')

        // 3A: ITER6-LOW-1 / I6-ADV-7 across identify, setPersonProperties, group
        const runResetFenceMethod = async (
          method: 'identify' | 'setPersonProperties' | 'group',
        ): Promise<boolean> => {
          let throwOnce = false
          let evalCount = 0
          let syncReplayUpdates = 0
          let inMethod = false
          const c = createRatataClient(`rat_pk_i7_rg_${method}`, {
            storage: {
              getItem: () => null,
              setItem: () => {
                if (throwOnce) {
                  throwOnce = false
                  throw new Error('QuotaExceededError')
                }
              },
              removeItem: () => {},
            },
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            clock: trackedClock,
            rng: makeRng(),
            onError: (e) => {
              if (e.code === 'storage_error') void c.reset({ reloadFlags: false })
            },
            replayController: {
              ...noopReplay,
              updateSessionContext: () => {
                if (inMethod) syncReplayUpdates += 1
              },
            },
            transport: {
              sendBatch: noopTransport.sendBatch,
              evaluateFlags: async () => {
                evalCount += 1
                return { ok: false }
              },
            },
          })
          clients.push(c)
          throwOnce = true
          inMethod = true
          if (method === 'identify') c.identify('u_rg', { plan: 'pro' })
          else if (method === 'setPersonProperties') c.setPersonProperties({ plan: 'pro' })
          else c.group('org', 'acme', { seats: 5 })
          inMethod = false
          await Promise.resolve()
          await Promise.resolve()
          await c.shutdown()
          return evalCount === 0 && syncReplayUpdates === 0
        }

        const rgIdOk = await runResetFenceMethod('identify')
        const rgSetOk = await runResetFenceMethod('setPersonProperties')
        const rgGrpOk = await runResetFenceMethod('group')

        // 3B: identify() post-#notifyReplayContext() #same(gen, rgen) fence (updateSessionContext -> reset({ reloadFlags: false }))
        let replayResetEvals = 0
        let replayResetTriggered = false
        const cReplayRst = createRatataClient('rat_pk_i7_id_replay_rst', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          replayController: {
            ...noopReplay,
            updateSessionContext: () => {
              if (!replayResetTriggered) {
                replayResetTriggered = true
                void cReplayRst.reset({ reloadFlags: false })
              }
            },
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: async () => {
              replayResetEvals += 1
              return { ok: false }
            },
          },
        })
        clients.push(cReplayRst)
        cReplayRst.identify('u_replay_rst')
        await Promise.resolve()
        await Promise.resolve()
        await cReplayRst.shutdown()
        const rgIdAfterReplayOk = replayResetTriggered && replayResetEvals === 0

        // 3C: setPersonProperties() must NOT call #flags.onTargetingChange() after reset() (would kill in-flight reload!)
        let setPropsThrowOnce = false
        let setPropsEvalCount = 0
        let resolveFreshReload!: (r: TransportFlagsResult) => void
        let freshReloadP: Promise<FlagsEvaluateResponse | undefined> | undefined
        const cSetTarget = createRatataClient('rat_pk_i7_set_target', {
          storage: {
            getItem: () => null,
            setItem: () => {
              if (setPropsThrowOnce) {
                setPropsThrowOnce = false
                throw new Error('QuotaExceededError')
              }
            },
            removeItem: () => {},
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            if (e.code === 'storage_error') {
              void cSetTarget.reset({ reloadFlags: false })
              freshReloadP = cSetTarget.reloadFeatureFlags()
            }
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: () => {
              setPropsEvalCount += 1
              return new Promise<TransportFlagsResult>((resolve) => {
                resolveFreshReload = resolve
              })
            },
          },
        })
        clients.push(cSetTarget)
        setPropsThrowOnce = true
        cSetTarget.setPersonProperties({ tier: 'enterprise' })
        resolveFreshReload({
          ok: true,
          status: 200,
          body: {
            flags: { fresh_after_reset: true },
            payloads: {},
            errors_while_computing_flags: false,
            request_id: 'fresh_r1',
          },
        })
        const freshRes = await freshReloadP
        const setTargetNoClobberOk =
          setPropsEvalCount === 1 &&
          freshRes !== undefined &&
          cSetTarget.getFeatureFlag('fresh_after_reset', { sendEvent: false }) === true
        await cSetTarget.shutdown()

        resetGenFencesAllThreeMethodsOk =
          rgIdOk && rgSetOk && rgGrpOk && rgIdAfterReplayOk && setTargetNoClobberOk

        // 3D: I5-ADV-1d preservation: onError('reidentify_without_reset') -> reset({ reloadFlags: false }) STILL identifies user_b AND reloads user_b flags
        const adv1dEvals: string[] = []
        const adv1dErrs: RatataSdkError[] = []
        const c1d = createRatataClient('rat_pk_i7_1d', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: trackedClock,
          rng: makeRng(),
          onError: (e) => {
            adv1dErrs.push(e)
            if (e.code === 'reidentify_without_reset' && adv1dErrs.length === 1) {
              void c1d.reset({ reloadFlags: false })
            }
          },
          transport: {
            sendBatch: noopTransport.sendBatch,
            evaluateFlags: async (req) => {
              adv1dEvals.push(req.distinct_id)
              return { ok: false }
            },
          },
        })
        clients.push(c1d)
        c1d.identify('user_a')
        c1d.identify('user_b')
        c1d.identify('user_b')
        c1d.identify('user_c')
        const idEvs = c1d.peekPendingEvents().filter((x) => x.event.event === '$identify')
        await c1d.shutdown()
        i5Adv1dIdentifyStillReloadsOk =
          adv1dEvals.join(',') === 'user_a,user_b,user_c' &&
          idEvs.map((x) => x.event.distinct_id).join(',') === 'user_a,user_b,user_c' &&
          idEvs[2]!.event.properties['$anon_distinct_id'] === undefined &&
          adv1dErrs.filter((e) => e.code === 'reidentify_without_reset').length === 2
      }

      observe('result', {
        offline500ZeroBatchesAndTimers,
        offline200SyncAndReconnectFlush,
        tornStateZeroFlagLeak,
        hydrationResetNoReloadOrDoubleBump,
        hydrationIdentifySingleCommit,
        shutdownHydrationNoEpochBump,
        hydrationPersistReinitNoProj2Replay,
        resetGenFencesAllThreeMethodsOk,
        i5Adv1dIdentifyStillReloadsOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      for (const c of clients) {
        try {
          await c.shutdown()
        } catch {
          // ignore cleanup failure under mutation
        }
      }
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'hydration online, flag isolation, and resetGen fences', crash, undefined) ?? pass
    }
    return (
      differs('result', 'hydration online, flag isolation, and resetGen fences', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects offline breach or timer leak during hydration',
      law: 'hydration online, flag isolation, and resetGen fences',
      history: { constructed: 'offline-hydration-queue-evicted' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), offline500ZeroBatchesAndTimers: false } }
            : o,
        ),
    },
    {
      name: 'rejects torn-state #2623 cross-user flag leak during hydration',
      law: 'hydration online, flag isolation, and resetGen fences',
      history: { constructed: 'hydration-flag-isolation-preload-debounce' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), tornStateZeroFlagLeak: false } }
            : o,
        ),
    },
    {
      name: 'rejects post-reset reload or targeting mutation in identify/setPersonProperties/group',
      law: 'hydration online, flag isolation, and resetGen fences',
      history: { constructed: 'resetgen-fences-identify-setprops-group' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), resetGenFencesAllThreeMethodsOk: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 7. maxQueueSize alias, isFeatureEnabled defaultValue, and optOut/optIn lifecycle
// ---------------------------------------------------------------------------

interface OptOutAliasHistory {
  readonly queueCap: number
  readonly eventsCount: number
  readonly persistedOptOut: boolean
}

const optOutAliasArb: fc.Arbitrary<OptOutAliasHistory> = fc.record({
  queueCap: fc.integer({ min: 2, max: 5 }),
  eventsCount: fc.integer({ min: 6, max: 9 }),
  persistedOptOut: fc.boolean(),
})

oracleProperty({
  id: 'client-max-queue-size-flag-default-and-opt-out-lifecycle',
  owns: ['src/client.ts'],
  law: {
    statement:
      'maxQueueSize aliases maxQueueEvents (with maxQueueEvents taking precedence when both are set); isFeatureEnabled returns options.defaultValue only when flag is undefined while explicit false overrides defaultValue: true; optOut/optIn/hasOptedOut gate capture, screen, identify, setPersonProperties, group, flush, flushSync, periodic timer flushes, and flag exposure recording without mutating identity/properties or exposure dedup state, persist across reloads without clobbering pre-hydration calls, and survive reset().',
    authority: 'docs/protocol.md §2.2, §3.1 & M7-T2 SDK contract',
    limits: 'Deterministic fake clock and in-memory/async storage.',
  },
  histories: {
    arbitrary: optOutAliasArb,
    runs: 6,
    fixedSeeds: [42],
    bases: 1,
    states: ['max-queue-size-enforced', 'flag-default-value-checked', 'opt-out-persisted-and-restored'],
    constructed: [
      {
        name: 'opt-out-true-persisted-and-queue-cap',
        enters: ['max-queue-size-enforced', 'flag-default-value-checked', 'opt-out-persisted-and-restored'],
        build: () => ({ queueCap: 3, eventsCount: 7, persistedOptOut: true }),
      },
      {
        name: 'opt-out-false-persisted-and-queue-cap',
        enters: ['max-queue-size-enforced', 'flag-default-value-checked', 'opt-out-persisted-and-restored'],
        build: () => ({ queueCap: 4, eventsCount: 8, persistedOptOut: false }),
      },
    ],
  },
  model: () => ({
    maxQueueSizeOk: true,
    flagDefaultValueOk: true,
    uninitOptOutOk: true,
    optOutGatingOk: true,
    optOutPersistenceAndHydrationOk: true,
    optOutResetAndOptInOk: true,
  }),
  driver: async (h, observe) => {
    const clockGuard = useOracleClock()
    const clients: RatataClient[] = []
    try {
      const baseClock = resolveClock()
      const noopTransport: Transport = {
        sendBatch: async () => ({ ok: true, status: 202 }),
        evaluateFlags: async () => ({ ok: false }),
      }

      // 1. maxQueueSize alias + maxQueueEvents precedence over maxQueueSize
      const aliasClient = createRatataClient('rat_pk_alias', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        flushAt: 100,
        maxQueueSize: h.queueCap,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
      })
      clients.push(aliasClient)
      for (let i = 0; i < h.eventsCount; i++) aliasClient.capture(`alias_ev_${i}`)
      const aliasPending = aliasClient.peekPendingEvents().map((e) => e.event.event)
      const aliasOnlyOk =
        aliasPending.length === h.queueCap &&
        aliasPending[0] === `alias_ev_${h.eventsCount - h.queueCap}` &&
        aliasPending[aliasPending.length - 1] === `alias_ev_${h.eventsCount - 1}`

      const precClient = createRatataClient('rat_pk_prec', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        flushAt: 100,
        maxQueueEvents: 2,
        maxQueueSize: h.queueCap + 4,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
      })
      clients.push(precClient)
      for (let i = 0; i < 5; i++) precClient.capture(`prec_ev_${i}`)
      const precOk = precClient.getQueueSize() === 2
      const maxQueueSizeOk = aliasOnlyOk && precOk
      observe('reach', 'max-queue-size-enforced')

      // 2. isFeatureEnabled defaultValue precedence (explicit false overrides defaultValue: true)
      const flagClient = createRatataClient('rat_pk_fdef', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
        bootstrap: {
          featureFlags: { explicit_false: false, explicit_true: true, variant_flag: 'a' },
          featureFlagPayloads: { explicit_true: null },
        },
      })
      clients.push(flagClient)
      const flagDefaultValueOk =
        flagClient.isFeatureEnabled('explicit_false', { defaultValue: true }) === false &&
        flagClient.isFeatureEnabled('explicit_true', { defaultValue: false }) === true &&
        flagClient.isFeatureEnabled('variant_flag', { defaultValue: false }) === true &&
        flagClient.isFeatureEnabled('missing_flag', { defaultValue: true }) === true &&
        flagClient.isFeatureEnabled('missing_flag', { defaultValue: false }) === false &&
        flagClient.isFeatureEnabled('missing_flag') === undefined &&
        flagClient.getFeatureFlagPayload('explicit_true') === undefined &&
        flagClient.getFeatureFlagPayload('explicit_true', 'fb') === 'fb'
      observe('reach', 'flag-default-value-checked')

      // 3. Uninitialized optOut / optIn / hasOptedOut
      const uninit = new RatataClient()
      const uninitErrs: RatataSdkError[] = []
      const uninitPre = uninit.hasOptedOut() === false
      uninit.optOut()
      const uninitStillFalse = uninit.hasOptedOut() === false
      uninit.optIn()
      // Verify post-shutdown optOut/optIn emit not_initialized via onError
      const sdClient = createRatataClient('rat_pk_sd_opt', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
        onError: (e) => uninitErrs.push(e),
      })
      clients.push(sdClient)
      await sdClient.shutdown()
      sdClient.optOut()
      sdClient.optIn()
      const uninitOptOutOk =
        uninitPre &&
        uninitStillFalse &&
        sdClient.hasOptedOut() === false &&
        uninitErrs.length === 2 &&
        uninitErrs.every((e) => e.code === 'not_initialized')

      // 4. Full optOut gating: capture, screen, identify, setPersonProperties, group, flush, flushSync, timer, exposure
      const backing = new MemoryStorageAdapter()
      let batchCalls = 0
      let optOutFlagCalls = 0
      const optOutErrors: RatataSdkError[] = []
      const sentEvents: IngestEvent[] = []
      let releaseSdBatch!: () => void
      const sdBatchGate = new Promise<void>((r) => {
        releaseSdBatch = r
      })
      let holdNextBatch = false
      const optClient = createRatataClient('rat_pk_opt', {
        storage: backing,
        preloadFeatureFlags: false,
        flushIntervalMs: 1_000,
        flushAt: 50,
        clock: baseClock,
        rng: makeRng(),
        bootstrap: { featureFlags: { exp_opt: true } },
        onError: (e) => optOutErrors.push(e),
        transport: {
          sendBatch: async (b) => {
            batchCalls += 1
            if (holdNextBatch) {
              holdNextBatch = false
              await sdBatchGate
            }
            sentEvents.push(...b.batch)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => {
            optOutFlagCalls += 1
            return { ok: false }
          },
        },
      })
      clients.push(optClient)
      await optClient.ready()

      const freshOptFalse = optClient.hasOptedOut() === false
      // Queue one pre-optOut event so flush/flushSync/timer have pending work to prove they don't flush while opted out
      optClient.capture('pre_optout_ev')
      const didBeforeOptOut = optClient.getDistinctId()
      optClient.optOut()
      const optedOutNow = optClient.hasOptedOut() === true

      const capWhileOut = optClient.capture('blocked_cap')
      const scrWhileOut = optClient.screen('BlockedScreen')
      const blankScrWhileOut = optClient.screen('   ')
      optClient.identify('opted_out_user', { plan: 'vip' })
      optClient.setPersonProperties({ blocked_prop: 1 })
      optClient.group('company', 'blocked_co', { seats: 5 })
      const flagWhileOut = optClient.getFeatureFlag('exp_opt')
      await optClient.flush()
      let syncCalled = false
      const syncWhileOut = optClient.flushSync(() => {
        syncCalled = true
        return true
      })
      await vi.advanceTimersByTimeAsync(1_200)

      const optOutGatingOk =
        freshOptFalse &&
        optedOutNow &&
        capWhileOut === undefined &&
        scrWhileOut === undefined &&
        blankScrWhileOut === undefined &&
        optOutErrors.length === 0 &&
        optOutFlagCalls === 0 &&
        optClient.getDistinctId() === didBeforeOptOut &&
        Object.keys(optClient.getGroups()).length === 0 &&
        flagWhileOut === true &&
        optClient.getQueueSize() === 1 &&
        batchCalls === 0 &&
        syncWhileOut === 0 &&
        !syncCalled

      // 5. Persistence & hydration (including pre-hydration optIn/optOut precedence and invalid non-boolean persisted value)
      const persistedRaw = backing.getItem(getStorageKeys('ratata', 'rat_pk_opt').stateKey)
      const persistedHasTrue = persistedRaw !== null && JSON.parse(persistedRaw).optedOut === true

      // Hydrate fresh client from same storage -> restores optedOut === true
      const hydratedOut = createRatataClient('rat_pk_opt', {
        storage: backing,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
      })
      clients.push(hydratedOut)
      await hydratedOut.ready()
      const restoredOutTrue = hydratedOut.hasOptedOut() === true && hydratedOut.capture('x') === undefined

      // Async hydration with pre-hydration override: persistedOptOut overridden by opposite call before ready()
      const asyncStore = new MemoryStorageAdapter()
      const asyncKeys = getStorageKeys('ratata', 'rat_pk_async_opt')
      asyncStore.setItem(asyncKeys.stateKey, JSON.stringify({ optedOut: h.persistedOptOut }))
      let relAsync!: () => void
      const asyncGate = new Promise<void>((r) => {
        relAsync = r
      })
      const asyncAdapter: StorageAdapter = {
        getItem: async (k) => {
          await asyncGate
          return asyncStore.getItem(k)
        },
        setItem: (k, v) => asyncStore.setItem(k, v),
        removeItem: (k) => asyncStore.removeItem(k),
      }
      const preHydClient = createRatataClient('rat_pk_async_opt', {
        storage: asyncAdapter,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
      })
      clients.push(preHydClient)
      if (h.persistedOptOut) preHydClient.optIn()
      else preHydClient.optOut()
      relAsync()
      await preHydClient.ready()
      const preHydOverrideOk = preHydClient.hasOptedOut() === !h.persistedOptOut

      // Non-boolean persisted optedOut is safely ignored
      const badTypeStore = new MemoryStorageAdapter()
      badTypeStore.setItem(
        getStorageKeys('ratata', 'rat_pk_bad_opt').stateKey,
        JSON.stringify({ optedOut: 'true' }),
      )
      const badTypeClient = createRatataClient('rat_pk_bad_opt', {
        storage: badTypeStore,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        transport: noopTransport,
      })
      clients.push(badTypeClient)
      await badTypeClient.ready()
      const badTypeIgnoredOk = badTypeClient.hasOptedOut() === false

      const optOutPersistenceAndHydrationOk =
        persistedHasTrue && restoredOutTrue && preHydOverrideOk && badTypeIgnoredOk
      observe('reach', 'opt-out-persisted-and-restored')

      // 6. reset() preserves optOut; optIn() restores identify/capture/exposure/flush/flushSync; shutdown blocks optOut()
      await optClient.reset({ reloadFlags: false })
      const survivedReset = optClient.hasOptedOut() === true
      optClient.optIn()
      const optedInNow = optClient.hasOptedOut() === false
      const persistedAfterIn = JSON.parse(
        backing.getItem(getStorageKeys('ratata', 'rat_pk_opt').stateKey)!,
      ).optedOut === false

      // Re-bootstrap flag after reset so we prove exposure works after optIn!
      const expClient = createRatataClient('rat_pk_exp_opt', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        clock: baseClock,
        rng: makeRng(),
        bootstrap: { featureFlags: { exp_opt: true } },
        transport: noopTransport,
      })
      clients.push(expClient)
      expClient.optOut()
      expClient.getFeatureFlag('exp_opt')
      const zeroExpWhileOut = expClient.getQueueSize() === 0
      expClient.optIn()
      expClient.getFeatureFlag('exp_opt')
      const expEmittedAfterIn =
        expClient.peekPendingEvents().filter((e) => e.event.event === '$feature_flag_called').length === 1

      // Repeat exact same identify('opted_out_user', { plan: 'vip' }) after optIn -> must succeed & persist!
      optClient.identify('opted_out_user', { plan: 'vip' })
      optClient.setPersonProperties({ active: true })
      optClient.group('company', 'acme')
      const scrAfterIn = optClient.screen('Home')
      await optClient.flush()
      const flushedIdentify = sentEvents.some(
        (e) =>
          e.event === '$identify' &&
          e.distinct_id === 'opted_out_user' &&
          (e.properties['$set'] as Record<string, unknown> | undefined)?.['plan'] === 'vip',
      )
      optClient.capture('sync_after_in')
      const syncAfterIn = optClient.flushSync(() => true)

      // Calling optOut() while shutting down must NOT flip hasOptedOut()
      optClient.capture('sd_hold')
      holdNextBatch = true
      const sdP = optClient.shutdown({ flush: true })
      optClient.optOut()
      const optBlockedDuringSd = optClient.hasOptedOut() === false
      releaseSdBatch()
      await sdP

      // 7. Wave 2 & Wave 3 hardening: Paths A-D, F-05 startReplay, W3-1 hydrated optOut sync + reset() replay guard, W3-2 pre-hydration startReplay(), W3-3 optOut stops active replay, & no-op optIn
      // Path A + Replay #syncOn + F-05 startReplay + W3-3 optOut stops active replay + offline optIn
      let pathABatches = 0
      let replayStarts = 0
      let replayStops = 0
      let replayActive = false
      const replayOrder: string[] = []
      const replayOnlineLog: boolean[] = []
      const pathAReplay = {
        start: async () => {
          replayStarts += 1
          replayActive = true
        },
        stop: async () => {
          replayStops += 1
          replayActive = false
          replayOrder.push('stop')
        },
        isActive: () => replayActive,
        getStatus: () => ({ state: replayActive ? ('active' as const) : ('idle' as const), active: replayActive }),
        flushBeforeIdentityReset: () => {},
        setOnline: (on: boolean) => {
          replayOnlineLog.push(on)
          replayOrder.push(`online:${on}`)
        },
      }
      const pathAClient = createRatataClient('rat_pk_pathA', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        clock: baseClock,
        rng: makeRng(),
        replayController: pathAReplay,
        transport: {
          sendBatch: async () => {
            pathABatches += 1
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })
      clients.push(pathAClient)
      pathAClient.capture('queued_before_optout_pathA')
      pathAClient.optOut() // replay is idle -> MUST NOT call stop()!
      const idleOptOutNoStop = replayStops === 0
      await pathAClient.startReplay()
      const f05BlockedStart = replayStarts === 0 && !pathAClient.isReplayActive()
      pathAClient.setOnline(true)
      await Promise.resolve()
      await Promise.resolve()
      const pathABlockedReconnect =
        pathABatches === 0 &&
        pathAClient.getQueueSize() === 1 &&
        replayOnlineLog.every((v) => v === false) &&
        replayOnlineLog.length >= 2
      // optIn while offline MUST keep queue & replay offline (and MUST NOT call stop)!
      pathAClient.setOnline(false)
      pathAClient.optIn()
      await pathAClient.flush()
      const optInWhileOfflineStayedOffline =
        pathABatches === 0 && replayOnlineLog[replayOnlineLog.length - 1] === false && replayStops === 0
      // Now bring online -> flushes queued event & brings replay online + allows startReplay!
      pathAClient.setOnline(true)
      await Promise.resolve()
      await Promise.resolve()
      await pathAClient.startReplay()
      const pathARecovered =
        pathABatches === 1 &&
        pathAClient.getQueueSize() === 0 &&
        replayOnlineLog[replayOnlineLog.length - 1] === true &&
        replayStarts === 1 &&
        pathAClient.isReplayActive()
      // W3-3: optOut() while replay is active MUST call setOnline(false) BEFORE stop() and leave isReplayActive() === false!
      // Synchronous flush() while opted out MUST NOT queue a deferred flush that executes if optIn() runs synchronously next!
      replayOrder.length = 0
      pathAClient.capture('sync_optout_flush_ev')
      pathAClient.optOut()
      const optOutStoppedActiveReplay =
        idleOptOutNoStop &&
        replayStops === 1 &&
        !pathAClient.isReplayActive() &&
        replayOrder[0] === 'online:false' &&
        replayOrder[1] === 'stop'
      const blockedFlushP = pathAClient.flush()
      pathAClient.optIn()
      await blockedFlushP
      const syncFlushWhileOptedOutNoop =
        optOutStoppedActiveReplay && pathABatches === 1 && pathAClient.getQueueSize() === 1 && replayStops === 1
      await pathAClient.shutdown()

      // Path B (pre-hydration setOnline(true) + persisted { optedOut: true }) & Path D (pre-hydration flush() + persisted { optedOut: true })
      const runPersistedOptOutRace = async (mode: 'setOnline' | 'flush'): Promise<boolean> => {
        const st = new MemoryStorageAdapter()
        const k = getStorageKeys('ratata', `rat_pk_race_${mode}`)
        st.setItem(k.stateKey, JSON.stringify({ optedOut: true }))
        st.setItem(
          k.queueKey,
          JSON.stringify([
            {
              uuid: '01941234-0000-7000-8000-000000000999',
              event: `persisted_${mode}_ev`,
              distinct_id: 'u_race',
              timestamp: '2026-01-01T00:00:00.000Z',
              seq: 1,
              properties: {},
            },
          ]),
        )
        let rel!: () => void
        const gate = new Promise<void>((r) => {
          rel = r
        })
        let raceBatches = 0
        const raceReplayLog: boolean[] = []
        const c = createRatataClient(`rat_pk_race_${mode}`, {
          storage: {
            getItem: async (key) => {
              await gate
              return st.getItem(key)
            },
            setItem: (key, val) => st.setItem(key, val),
            removeItem: (key) => st.removeItem(key),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          online: mode === 'flush',
          clock: baseClock,
          rng: makeRng(),
          replayController: {
            start: async () => {},
            stop: async () => {},
            isActive: () => false,
            getStatus: () => ({ state: 'idle', active: false }),
            flushBeforeIdentityReset: () => {},
            setOnline: (on: boolean) => raceReplayLog.push(on),
          } as ReplayController,
          transport: {
            sendBatch: async () => {
              raceBatches += 1
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
        })
        clients.push(c)
        let flushP: Promise<void> | undefined
        if (mode === 'setOnline') {
          c.setOnline(false) // exercises pre-hydration !online -> #syncOn(false)
          c.setOnline(true)
        } else {
          flushP = c.flush()
        }
        rel()
        await c.ready()
        if (flushP) await flushP
        await Promise.resolve()
        await Promise.resolve()
        const ok =
          c.hasOptedOut() === true &&
          raceBatches === 0 &&
          c.getQueueSize() === 1 &&
          raceReplayLog.every((v) => v === false)
        await c.shutdown()
        return ok
      }
      const pathBAndDOk =
        (await runPersistedOptOutRace('setOnline')) && (await runPersistedOptOutRace('flush'))

      // Path C (F-02): armed 503 retry timer canceled on optOut(), optIn() while online does NOT auto-flush, & repeated no-op optIn() does NOT reset retryPaused!
      let pathCSends = 0
      let pathCFail = true
      const pathCReplayLog: boolean[] = []
      const pathCClient = createRatataClient('rat_pk_pathC', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        flushAt: 50,
        retryBaseDelayMs: 80,
        retryMaxDelayMs: 80,
        retryJitterRatio: 0,
        retryMaxAttempts: 3,
        clock: baseClock,
        rng: makeRng(),
        replayController: {
          start: async () => {},
          stop: async () => {},
          isActive: () => false,
          getStatus: () => ({ state: 'idle', active: false }),
          flushBeforeIdentityReset: () => {},
          setOnline: (on: boolean) => pathCReplayLog.push(on),
        } as ReplayController,
        transport: {
          sendBatch: async () => {
            pathCSends += 1
            return pathCFail ? { ok: false, status: 503 } : { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })
      clients.push(pathCClient)
      pathCClient.capture('retry_cancel_ev')
      await pathCClient.flush() // 503 -> arms 80ms retry timer
      pathCFail = false
      pathCClient.optOut() // MUST cancel retry timer & push replay offline!
      await vi.advanceTimersByTimeAsync(200)
      const pathCRetryCanceled =
        pathCSends === 1 &&
        pathCClient.getQueueSize() === 1 &&
        pathCReplayLog[pathCReplayLog.length - 1] === false
      pathCClient.optIn() // restores online WITHOUT spurious auto-flush!
      await Promise.resolve()
      await Promise.resolve()
      const pathCOptInNoAutoFlush =
        pathCSends === 1 &&
        pathCClient.getQueueSize() === 1 &&
        pathCReplayLog[pathCReplayLog.length - 1] === true
      await pathCClient.flush()
      const pathCExplicitFlushed = pathCSends === 2 && pathCClient.getQueueSize() === 0
      await pathCClient.shutdown()

      // No-op optIn() when already opted in MUST NOT reset retryPaused (kills `v !== !!this.#s.Q` -> `true`!)
      let noopSends = 0
      const noopClient = createRatataClient('rat_pk_noop_optin', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        flushAt: 1,
        retryMaxAttempts: 1,
        clock: baseClock,
        rng: makeRng(),
        transport: {
          sendBatch: async () => {
            noopSends += 1
            return { ok: false, status: 503 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
      })
      clients.push(noopClient)
      noopClient.capture('pause_trigger')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      const pausedAt1 = noopSends === 1
      noopClient.optIn() // ALREADY opted in -> no-op, MUST NOT reset retryPaused!
      noopClient.capture('should_stay_paused')
      await Promise.resolve()
      await Promise.resolve()
      const noopOptInPreservedPause = pausedAt1 && noopSends === 1
      await noopClient.shutdown()

      // Wave 3 W3-1: Hydrated { optedOut: true } (BOTH sync & async, default online: true) MUST call #syncOn(false) AND reset() MUST skip flushBeforeIdentityReset!
      const runW3HydratedOptOut = async (asyncMode: boolean): Promise<boolean> => {
        const st = new MemoryStorageAdapter()
        const k = getStorageKeys('ratata', `rat_pk_w3_hyd_${asyncMode}`)
        st.setItem(k.stateKey, JSON.stringify({ optedOut: true }))
        let rel!: () => void
        const gate = new Promise<void>((r) => {
          rel = r
        })
        const setOnlineCalls: boolean[] = []
        let flushBeforeResetCalls = 0
        const c = createRatataClient(`rat_pk_w3_hyd_${asyncMode}`, {
          storage: asyncMode
            ? {
                getItem: async (key) => {
                  await gate
                  return st.getItem(key)
                },
                setItem: (key, val) => st.setItem(key, val),
                removeItem: (key) => st.removeItem(key),
              }
            : st,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          online: true,
          clock: baseClock,
          rng: makeRng(),
          replayController: {
            start: async () => {},
            stop: async () => {},
            isActive: () => false,
            getStatus: () => ({ state: 'idle', active: false }),
            flushBeforeIdentityReset: () => {
              flushBeforeResetCalls += 1
            },
            setOnline: (on: boolean) => setOnlineCalls.push(on),
          } as ReplayController,
          transport: noopTransport,
        })
        clients.push(c)
        if (asyncMode) {
          rel()
          await c.ready()
        }
        await c.reset({ reloadFlags: false })
        const ok =
          c.hasOptedOut() === true &&
          setOnlineCalls.length === 1 &&
          setOnlineCalls[0] === false &&
          flushBeforeResetCalls === 0
        await c.shutdown()
        return ok
      }
      // Also verify pre-hydration setOnline(true) when NOT opted out still calls #syncOn(true) (kills `||` / `!this.#s.Q` mutants!)
      let relW3On!: () => void
      const w3OnGate = new Promise<void>((r) => {
        relW3On = r
      })
      const w3OnReplayLog: boolean[] = []
      const w3OnClient = createRatataClient('rat_pk_w3_on', {
        storage: {
          getItem: async () => {
            await w3OnGate
            return null
          },
          setItem: () => {},
          removeItem: () => {},
        },
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        online: false,
        clock: baseClock,
        rng: makeRng(),
        replayController: {
          start: async () => {},
          stop: async () => {},
          isActive: () => false,
          getStatus: () => ({ state: 'idle', active: false }),
          flushBeforeIdentityReset: () => {},
          setOnline: (on: boolean) => w3OnReplayLog.push(on),
        } as ReplayController,
        transport: noopTransport,
      })
      clients.push(w3OnClient)
      w3OnClient.setOnline(true)
      relW3On()
      await w3OnClient.ready()
      const w3OnlineHydSyncOk = w3OnReplayLog.length === 1 && w3OnReplayLog[0] === true
      await w3OnClient.shutdown()

      // Wave 3 W3-2: Pre-hydration startReplay() awaits ready() and fences on both optOut and shutdown/reinit!
      const runW3PreHydStart = async (
        scenario: 'persisted-out' | 'mid-shutdown' | 'mid-reinit' | 'persisted-ok',
      ): Promise<boolean> => {
        const st = new MemoryStorageAdapter()
        const k = getStorageKeys('ratata', `rat_pk_w3_sr_${scenario}`)
        st.setItem(
          k.stateKey,
          JSON.stringify(
            scenario === 'persisted-out' ? { optedOut: true } : { distinctId: 'hyd_replay_user' },
          ),
        )
        let rel!: () => void
        const gate = new Promise<void>((r) => {
          rel = r
        })
        let starts = 0
        let startedDid = ''
        const errs: RatataSdkError[] = []
        const c = createRatataClient(`rat_pk_w3_sr_${scenario}`, {
          storage: {
            getItem: async (key) => {
              await gate
              return st.getItem(key)
            },
            setItem: (key, val) => st.setItem(key, val),
            removeItem: (key) => st.removeItem(key),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => errs.push(e),
          replayController: {
            start: (ctx) => {
              starts += 1
              startedDid = ctx.distinctId
            },
            stop: () => {},
            isActive: () => starts > 0,
            getStatus: () => ({ state: starts > 0 ? 'active' : 'idle', active: starts > 0 }),
            flushBeforeIdentityReset: () => {},
          },
          transport: noopTransport,
        })
        clients.push(c)
        const sp = c.startReplay()
        if (scenario === 'mid-shutdown') {
          await c.shutdown()
        } else if (scenario === 'mid-reinit') {
          c.init('rat_pk_w3_sr_new', {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            clock: baseClock,
            rng: makeRng(),
            onError: (e) => errs.push(e),
            transport: noopTransport,
          })
        }
        rel()
        await sp
        const ok =
          scenario === 'persisted-ok'
            ? starts === 1 && startedDid === 'hyd_replay_user' && errs.length === 0
            : starts === 0 && errs.length === 0
        await c.shutdown()
        return ok
      }
      const w3CoreHardeningOk =
        (await runW3HydratedOptOut(false)) &&
        (await runW3HydratedOptOut(true)) &&
        w3OnlineHydSyncOk &&
        (await runW3PreHydStart('persisted-out')) &&
        (await runW3PreHydStart('mid-shutdown')) &&
        (await runW3PreHydStart('mid-reinit')) &&
        (await runW3PreHydStart('persisted-ok'))

      // Wave 4 W4-1 & W4-2:
      // (a) Pre-hydration startReplay() -> optOut() -> optIn() (W3-2f-CORE), hydrated { optedOut: false } proceeds,
      //     and hydrated { optedOut: true } + immediate optIn() inside setOnline(false) still aborts pre-hydration startReplay!
      const runW4PreHydFence = async (
        mode: 'opt-toggle' | 'persisted-false' | 'hyd-out-then-in',
      ): Promise<boolean> => {
        const st = new MemoryStorageAdapter()
        const k = getStorageKeys('ratata', `rat_pk_w4_pf_${mode}`)
        st.setItem(
          k.stateKey,
          JSON.stringify(
            mode === 'persisted-false'
              ? { optedOut: false }
              : mode === 'hyd-out-then-in'
                ? { optedOut: true }
                : { distinctId: 'w4_u' },
          ),
        )
        let rel!: () => void
        const gate = new Promise<void>((r) => {
          rel = r
        })
        let starts = 0
        const errs: RatataSdkError[] = []
        let c!: RatataClient
        c = createRatataClient(`rat_pk_w4_pf_${mode}`, {
          storage: {
            getItem: async (key) => {
              await gate
              return st.getItem(key)
            },
            setItem: (key, val) => st.setItem(key, val),
            removeItem: (key) => st.removeItem(key),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => errs.push(e),
          replayController: {
            start: () => {
              starts += 1
            },
            stop: () => {},
            isActive: () => starts > 0,
            getStatus: () => ({ state: starts > 0 ? 'active' : 'idle', active: starts > 0 }),
            flushBeforeIdentityReset: () => {},
            setOnline: (on: boolean) => {
              if (mode === 'hyd-out-then-in' && !on) c.optIn()
            },
          } as ReplayController,
          transport: noopTransport,
        })
        clients.push(c)
        const sp = c.startReplay()
        if (mode === 'opt-toggle') {
          c.optOut()
          c.optIn()
        }
        rel()
        await sp
        const ok =
          mode === 'persisted-false'
            ? starts === 1 && !c.hasOptedOut() && errs.length === 0
            : starts === 0 && errs.length === 0
        await c.shutdown()
        return ok
      }

      // (b) W4-1 mid-async-v.start() optOut / optOut->optIn / shutdown / inactive / reject / rejecting-stop
      const runW4MidStart = async (
        mode: 'optout-active' | 'optout-optin' | 'shutdown-active' | 'optout-inactive' | 'optout-reject' | 'opt-toggle-reject' | 'shutdown-flush-reject',
      ): Promise<boolean> => {
        let relStart!: () => void
        let rejStart!: (e: unknown) => void
        let relFlush!: () => void
        let active = false
        let stops = 0
        const onlineLog: boolean[] = []
        const errs: RatataSdkError[] = []
        let rejectStopHandled = false
        const c = createRatataClient(`rat_pk_w4_ms_${mode}`, {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => errs.push(e),
          transport: {
            sendBatch: async () => {
              if (mode === 'shutdown-flush-reject') {
                await new Promise<void>((r) => {
                  relFlush = r
                })
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          replayController: {
            start: () =>
              new Promise<void>((res, rej) => {
                relStart = () => {
                  active = mode !== 'optout-inactive'
                  res()
                }
                rejStart = rej
              }),
            stop: () => {
              stops += 1
              active = false
              if (mode === 'optout-active') {
                const rejP = Promise.reject(new Error('stop_abort_boom'))
                const origThen = rejP.then.bind(rejP)
                rejP.then = ((f?: unknown, r?: unknown) => {
                  if (typeof r === 'function') rejectStopHandled = true
                  return origThen(f as never, r as never)
                }) as typeof rejP.then
                return rejP
              }
              return undefined
            },
            isActive: () => active,
            getStatus: () => ({ state: active ? 'active' : 'idle', active }),
            flushBeforeIdentityReset: () => {},
            setOnline: (on: boolean) => {
              onlineLog.push(on)
            },
          } as ReplayController,
        })
        clients.push(c)
        if (mode === 'shutdown-flush-reject') c.capture('hold_sd')
        const sp = c.startReplay()
        let sdP: Promise<void> | undefined
        if (mode === 'optout-active') {
          // Swap controller before optOut so #syncOn doesn't touch v — forces startReplay's own `if (this.#s.Q) v.setOnline?.(false)`!
          c.setReplayController(undefined)
          c.optOut()
          relStart()
        } else if (mode === 'optout-optin') {
          c.optOut()
          c.optIn()
          onlineLog.length = 0
          relStart()
        } else if (mode === 'shutdown-active') {
          await c.shutdown()
          relStart()
        } else if (mode === 'optout-inactive') {
          c.optOut()
          relStart()
        } else if (mode === 'optout-reject') {
          c.optOut()
          rejStart(new Error('mid_optout_rej'))
        } else if (mode === 'opt-toggle-reject') {
          c.optOut()
          c.optIn()
          rejStart(new Error('mid_toggle_rej'))
        } else {
          sdP = c.shutdown({ flush: true })
          rejStart(new Error('mid_sd_flush_rej'))
        }
        await sp
        if (sdP) {
          relFlush()
          await sdP
        }
        await c.shutdown()
        if (mode === 'optout-active') {
          return stops === 1 && !active && onlineLog.length === 1 && onlineLog[0] === false && rejectStopHandled && errs.length === 0
        }
        if (mode === 'optout-optin' || mode === 'shutdown-active') {
          return stops === 1 && !active && onlineLog.length === 0 && errs.length === 0
        }
        return stops === 0 && !active && errs.length === 0
      }

      // (c) W4-2: Pre-hydration reset() with async { optedOut: true } skips flushBeforeIdentityReset while still rotating distinctId synchronously!
      //     Plus sync-throw in flushBeforeIdentityReset after re-entrant shutdown suppresses replay_flush_failed.
      const runW4PreHydReset = async (): Promise<boolean> => {
        const st = new MemoryStorageAdapter()
        const k = getStorageKeys('ratata', 'rat_pk_w4_prehyd_reset')
        st.setItem(k.stateKey, JSON.stringify({ optedOut: true }))
        let rel!: () => void
        const gate = new Promise<void>((r) => {
          rel = r
        })
        let flushCalls = 0
        const c = createRatataClient('rat_pk_w4_prehyd_reset', {
          storage: {
            getItem: async (key) => {
              await gate
              return st.getItem(key)
            },
            setItem: (key, val) => st.setItem(key, val),
            removeItem: (key) => st.removeItem(key),
          },
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => false,
            getStatus: () => ({ state: 'idle', active: false }),
            flushBeforeIdentityReset: () => {
              flushCalls += 1
            },
          },
          transport: noopTransport,
        })
        clients.push(c)
        const oldDid = c.getDistinctId()
        const rp = c.reset({ reloadFlags: false })
        const rotatedSync = c.getDistinctId() !== oldDid
        await rp
        rel()
        await c.ready()
        const preHydResetOk = rotatedSync && flushCalls === 0 && c.hasOptedOut() === true
        await c.shutdown()

        // Sync throw inside flushBeforeIdentityReset after re-entrant shutdown() must NOT emit replay_flush_failed!
        const syncThrowErrs: RatataSdkError[] = []
        let sc!: RatataClient
        sc = createRatataClient('rat_pk_w4_syncthrow', {
          persistence: 'memory',
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          clock: baseClock,
          rng: makeRng(),
          onError: (e) => syncThrowErrs.push(e),
          replayController: {
            start: () => {},
            stop: () => {},
            isActive: () => false,
            getStatus: () => ({ state: 'idle', active: false }),
            flushBeforeIdentityReset: () => {
              void sc.shutdown()
              throw new Error('sync_after_sd')
            },
          },
          transport: noopTransport,
        })
        clients.push(sc)
        await sc.reset({ reloadFlags: false })
        await sc.shutdown()
        return preHydResetOk && syncThrowErrs.length === 0
      }

      const w4CoreHardeningOk =
        (await runW4PreHydFence('opt-toggle')) &&
        (await runW4PreHydFence('persisted-false')) &&
        (await runW4PreHydFence('hyd-out-then-in')) &&
        (await runW4MidStart('optout-active')) &&
        (await runW4MidStart('optout-optin')) &&
        (await runW4MidStart('shutdown-active')) &&
        (await runW4MidStart('optout-inactive')) &&
        (await runW4MidStart('optout-reject')) &&
        (await runW4MidStart('opt-toggle-reject')) &&
        (await runW4MidStart('shutdown-flush-reject')) &&
        (await runW4PreHydReset())

      const optOutHardeningOk =
        f05BlockedStart &&
        pathABlockedReconnect &&
        optInWhileOfflineStayedOffline &&
        pathARecovered &&
        syncFlushWhileOptedOutNoop &&
        pathBAndDOk &&
        pathCRetryCanceled &&
        pathCOptInNoAutoFlush &&
        pathCExplicitFlushed &&
        noopOptInPreservedPause &&
        w3CoreHardeningOk &&
        w4CoreHardeningOk

      const optOutResetAndOptInOk =
        survivedReset &&
        optedInNow &&
        persistedAfterIn &&
        zeroExpWhileOut &&
        expEmittedAfterIn &&
        scrAfterIn?.event === '$screen' &&
        flushedIdentify &&
        syncAfterIn === 1 &&
        optBlockedDuringSd &&
        optOutHardeningOk

      observe('result', {
        maxQueueSizeOk,
        flagDefaultValueOk,
        uninitOptOutOk,
        optOutGatingOk,
        optOutPersistenceAndHydrationOk,
        optOutResetAndOptInOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      for (const c of clients) {
        try {
          await c.shutdown()
        } catch {
          // ignore cleanup errors under mutation
        }
      }
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'maxQueueSize, defaultValue, and optOut lifecycle', crash, undefined) ?? pass
    }
    return (
      differs('result', 'maxQueueSize, defaultValue, and optOut lifecycle', getObs(trace, 'result'), expected) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects optOut capture leakage',
      law: 'maxQueueSize, defaultValue, and optOut lifecycle',
      history: { constructed: 'opt-out-true-persisted-and-queue-cap' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), optOutGatingOk: false } }
            : o,
        ),
    },
  ],
})
