import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import {
  createFakeAsyncStorage,
  createFakeExpoFs,
  createFakeNativeReplayBridge,
  createFakeReactRuntime,
  FakeClock,
  flushMicrotasks,
  getObs,
  makeTrackedRejectedPromise,
} from './test-helpers.js'
import {
  getRatataContext,
  RatataProvider,
  useFeatureFlag,
  useFeatureFlagPayload,
  useNavigationTracker,
  useRatata,
} from '../src/react-hooks.js'
import { createRatataReactNativeClient } from '../src/rn-client.js'
import { configureReactNativeRuntime, resetReactNativeRuntime } from '../src/runtime.js'
import { getDefaultReactNativeClient, resetDefaultReactNativeClient } from '../src/singleton.js'
import type { FlagValue, JsonValue, Transport } from '../src/types.js'

type PayloadTag = 'obj_blue' | 'obj_green' | 'str_v1' | 'str_v2' | 'num_10' | 'num_20'

function materializePayload(tag: PayloadTag): JsonValue {
  if (tag === 'obj_blue') return { color: 'blue' }
  if (tag === 'obj_green') return { color: 'green' }
  if (tag === 'str_v1') return 'v1'
  if (tag === 'str_v2') return 'v2'
  if (tag === 'num_10') return 10
  return 20
}

interface HooksHistory {
  readonly providerMode: 'external' | 'managed' | 'singleton'
  readonly initialFlag: FlagValue
  readonly updatedFlag: FlagValue
  readonly initialPayloadTag: PayloadTag
  readonly updatedPayloadTag: PayloadTag
  readonly pathname: string
  readonly useNavRef: boolean
  readonly sendEventOverride: boolean | undefined
}

const hooksHistoryArb: fc.Arbitrary<HooksHistory> = fc.record({
  providerMode: fc.constantFrom('external' as const, 'managed' as const, 'singleton' as const),
  initialFlag: fc.constantFrom(true, false, 'control'),
  updatedFlag: fc.constantFrom(true, 'variant_a', 'variant_b'),
  initialPayloadTag: fc.constantFrom('obj_blue' as const, 'str_v1' as const, 'num_10' as const),
  updatedPayloadTag: fc.constantFrom('obj_green' as const, 'str_v2' as const, 'num_20' as const),
  pathname: fc.constantFrom('/home', '/pricing?ref=1', '/settings'),
  useNavRef: fc.boolean(),
  sendEventOverride: fc.constantFrom(true, false, undefined),
})

function makeMockTransport(
  getFlags: () => {
    flags: Record<string, FlagValue>
    payloads: Record<string, JsonValue>
  },
): Transport {
  return {
    async sendBatch() {
      return { ok: true, status: 202, body: { accepted: 1, deduplicated: 0, warnings: [] } }
    },
    async evaluateFlags() {
      const cur = getFlags()
      return {
        ok: true,
        status: 200,
        body: {
          flags: cur.flags,
          payloads: cur.payloads,
          errors_while_computing_flags: false,
          request_id: 'req_1',
        },
      }
    },
  }
}

oracleProperty({
  id: 'react-provider-hooks-context-isolation-and-reactive-flag-updates',
  owns: ['src/react-hooks.ts'],
  law: {
    statement:
      'RatataProvider supports external client, managed apiKey+config (shutting down on unmount), and singleton fallback; getRatataContext isolates contexts per ReactRuntime via WeakMap and throws descriptive Error when unconfigured; useFeatureFlag/useFeatureFlagPayload reactively update on reloadFeatureFlags and key changes, obey sendEvent, and unsubscribe on unmount; and useNavigationTracker forwards all tracker options and tracks both React Navigation refs and Expo Router pathnames.',
    authority: 'PROJECT.md Feature #21 & SCOPE.md',
    limits: 'Uses deterministic createFakeReactRuntime() harness.',
  },
  histories: {
    arbitrary: hooksHistoryArb,
    runs: 25,
    fixedSeeds: [42, 1001],
    bases: 1,
    states: ['provider-external', 'provider-managed', 'provider-singleton', 'flag-updated', 'unconfigured-throws'],
    constructed: [
      {
        name: 'managed-provider-shuts-down-on-unmount',
        enters: ['provider-managed', 'flag-updated', 'unconfigured-throws'],
        build: () => ({
          providerMode: 'managed' as const,
          initialFlag: 'control',
          updatedFlag: 'variant_a',
          initialPayloadTag: 'obj_blue' as const,
          updatedPayloadTag: 'obj_green' as const,
          pathname: '/pricing?ref=1',
          useNavRef: true,
          sendEventOverride: false,
        }),
      },
      {
        name: 'external-provider-and-expo-router-pathname',
        enters: ['provider-external', 'flag-updated'],
        build: () => ({
          providerMode: 'external' as const,
          initialFlag: false,
          updatedFlag: true,
          initialPayloadTag: 'str_v1' as const,
          updatedPayloadTag: 'str_v2' as const,
          pathname: '/home',
          useNavRef: false,
          sendEventOverride: true,
        }),
      },
      {
        name: 'singleton-provider-fallback',
        enters: ['provider-singleton'],
        build: () => ({
          providerMode: 'singleton' as const,
          initialFlag: true,
          updatedFlag: 'variant_b',
          initialPayloadTag: 'num_10' as const,
          updatedPayloadTag: 'num_20' as const,
          pathname: '/settings',
          useNavRef: false,
          sendEventOverride: undefined,
        }),
      },
    ],
  },
  model: (h) => ({
    threwDescriptiveError: true,
    contextIsolated: true,
    clientMatches: true,
    firstFlag: h.initialFlag,
    secondFlag: h.updatedFlag,
    firstPayload: materializePayload(h.initialPayloadTag),
    secondPayload: materializePayload(h.updatedPayloadTag),
    trackedRoute: h.pathname.split('?')[0]!,
    navRefDetached: true,
    managedShutDown: true,
    edgesOk: true,
  }),
  driver: async (h, observe) => {
    try {
      resetReactNativeRuntime()
      await resetDefaultReactNativeClient()

      let threwDescriptiveError = false
      try {
        getRatataContext()
      } catch (err) {
        threwDescriptiveError =
          err instanceof Error && err.message.includes('React runtime is not configured')
        observe('reach', 'unconfigured-throws')
      }

      const reactA = createFakeReactRuntime()
      const reactB = createFakeReactRuntime()
      const ctxA1 = getRatataContext(reactA.runtime)
      const ctxA2 = getRatataContext(reactA.runtime)
      const ctxB = getRatataContext(reactB.runtime)

      const initPayload = materializePayload(h.initialPayloadTag)
      const updPayload = materializePayload(h.updatedPayloadTag)
      let currentFlags: Record<string, FlagValue> = { exp: h.initialFlag, alt: 'alt_val' }
      let currentPayloads: Record<string, JsonValue> = { exp: initPayload, alt: 'alt_pay' }
      const transport = makeMockTransport(() => ({
        flags: currentFlags,
        payloads: currentPayloads,
      }))
      const clock = new FakeClock(5_000)

      const externalClient = createRatataReactNativeClient('rat_pk_ext', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        bootstrap: {
          featureFlags: { exp: h.initialFlag, alt: 'alt_val' },
          featureFlagPayloads: { exp: initPayload, alt: 'alt_pay' },
        },
      })
      getDefaultReactNativeClient().init('rat_pk_def', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        bootstrap: {
          featureFlags: { exp: h.initialFlag, alt: 'alt_val' },
          featureFlagPayloads: { exp: initPayload, alt: 'alt_pay' },
        },
      })

      const providerHarness = createFakeReactRuntime()
      const renderProvider = () =>
        providerHarness.render(() =>
          RatataProvider({
            client: h.providerMode === 'external' ? externalClient : undefined,
            apiKey: h.providerMode === 'managed' ? 'rat_pk_managed' : undefined,
            config:
              h.providerMode === 'managed'
                ? {
                    persistence: 'memory',
                    preloadFeatureFlags: false,
                    flushIntervalMs: 0,
                    transport,
                    clock,
                    bootstrap: {
                      featureFlags: { exp: h.initialFlag, alt: 'alt_val' },
                      featureFlagPayloads: { exp: initPayload, alt: 'alt_pay' },
                    },
                  }
                : undefined,
            reactRuntime: providerHarness.runtime,
            children: 'app',
          }),
        )
      const providerEl = renderProvider()
      const providerEl2 = renderProvider()
      observe(
        'reach',
        h.providerMode === 'external'
          ? 'provider-external'
          : h.providerMode === 'managed'
            ? 'provider-managed'
            : 'provider-singleton',
      )

      const providedClient = providerEl.props['value'] as typeof externalClient
      const sameClientOnRerender = providerEl2.props['value'] === providedClient
      const providerClientExact =
        h.providerMode === 'external'
          ? providedClient === externalClient
          : h.providerMode === 'singleton'
            ? providedClient === getDefaultReactNativeClient()
            : providedClient !== externalClient && providedClient !== getDefaultReactNativeClient()

      const hookHarness = createFakeReactRuntime()
      const hookCtx = getRatataContext(hookHarness.runtime)
      hookHarness.setContextValue(hookCtx, providedClient)

      const navRefRemoved = { count: 0 }
      let navListener: (() => void) | undefined
      const navRef = h.useNavRef
        ? {
            getCurrentRoute: () => ({ name: '/initial_ref' }),
            addListener: (_t: 'state', cb: () => void) => {
              navListener = cb
              return {
                remove: () => {
                  navRefRemoved.count += 1
                },
              }
            },
          }
        : undefined

      const renderHooks = (flagKey: string, pathname: string) =>
        hookHarness.render(() => {
          const c = useRatata({ reactRuntime: hookHarness.runtime })
          const flag = useFeatureFlag(flagKey, {
            reactRuntime: hookHarness.runtime,
            sendEvent: h.sendEventOverride,
          })
          const payload = useFeatureFlagPayload(flagKey, 'fallback', {
            reactRuntime: hookHarness.runtime,
          })
          const tracker = useNavigationTracker({
            reactRuntime: hookHarness.runtime,
            navigationRef: navRef,
            pathname,
          })
          return { c, flag, payload, tracker }
        })

      const first = renderHooks('exp', h.pathname)
      const flagCalledEvents = providedClient
        .peekPendingEvents()
        .filter((e) => e.event.event === '$feature_flag_called').length
      const sendEventRespected =
        h.sendEventOverride === false ? flagCalledEvents === 0 : flagCalledEvents >= 1

      currentFlags = { exp: h.updatedFlag, alt: 'alt_val' }
      currentPayloads = { exp: updPayload, alt: 'alt_pay' }
      await providedClient.reloadFeatureFlags()
      await flushMicrotasks(4)
      const second = renderHooks('exp', h.pathname)
      if (second.flag === h.updatedFlag) observe('reach', 'flag-updated')
      const trackedRoute = second.tracker.getCurrentRoute()

      // Switch from loaded client to unloaded client to verify effect's synchronous read() clears stale flag/payload state
      const unloadedClient = createRatataReactNativeClient('rat_pk_unloaded', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
      })
      const switchHarness = createFakeReactRuntime()
      const renderSwitch = (c: typeof externalClient) =>
        switchHarness.render(() => ({
          flag: useFeatureFlag('exp', {
            reactRuntime: switchHarness.runtime,
            client: c,
            sendEvent: false,
          }),
          payload: useFeatureFlagPayload('exp', 'fallback_unloaded', {
            reactRuntime: switchHarness.runtime,
            client: c,
          }),
        }))
      const beforeSwitch = renderSwitch(providedClient)
      renderSwitch(unloadedClient)
      const afterSwitch = renderSwitch(unloadedClient)
      switchHarness.unmount()
      await unloadedClient.shutdown()
      const keySwitchUpdated =
        beforeSwitch.flag === h.updatedFlag &&
        afterSwitch.flag === undefined &&
        afterSwitch.payload === 'fallback_unloaded'

      navListener?.()
      hookHarness.unmount()
      const setStateBeforePostUnmountReload = hookHarness.setStateCalls()
      await providedClient.reloadFeatureFlags()
      await flushMicrotasks(4)
      const unsubscribedOnUnmount = hookHarness.setStateCalls() === setStateBeforePostUnmountReload

      // Edge: default configured React runtime with NO options passed to all 4 hooks + navigation options forwarding
      const noOptHarness = createFakeReactRuntime()
      configureReactNativeRuntime({ react: noOptHarness.runtime })
      const noOptOut = noOptHarness.render(() => {
        const defC = useRatata()
        const f = useFeatureFlag('exp')
        const p = useFeatureFlagPayload('missing_key', 'def_val')
        const tr = useNavigationTracker()
        return { defC, f, p, tr }
      })
      noOptHarness.unmount()

      const navOptsHarness = createFakeReactRuntime()
      const navClient = createRatataReactNativeClient('rat_pk_nav', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
      })
      const navOptsTracker = navOptsHarness.render(() =>
        useNavigationTracker({
          reactRuntime: navOptsHarness.runtime,
          client: navClient,
          includeParams: false,
          allowedParams: ['keep'],
          transformRoute: (r) => `/v1${r}`,
          pathname: '/shop',
          params: { keep: 'yes', drop: 'secret' },
          navType: 'tab',
        }),
      )
      const navOptsEvents = navClient.peekPendingEvents()
      const navScreenEv = navOptsEvents[0]?.event
      const navIncHarness = createFakeReactRuntime()
      const navIncClient = createRatataReactNativeClient('rat_pk_nav2', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
      })
      navIncHarness.render(() =>
        useNavigationTracker({
          reactRuntime: navIncHarness.runtime,
          client: navIncClient,
          includeParams: true,
          pathname: '/inc',
          params: { all: 'included' },
        }),
      )
      const navIncEv = navIncClient.peekPendingEvents()[0]?.event
      await navClient.shutdown()
      await navIncClient.shutdown()
      navOptsHarness.unmount()
      navIncHarness.unmount()
      resetReactNativeRuntime()

      // F7-1: Rules of Hooks — toggling options.client between renders MUST invoke identical hook order (useContext always called unconditionally)!
      const hookOrderLog: string[][] = []
      const baseSpyHarness = createFakeReactRuntime()
      let currentHooks: string[] = []
      const spyRuntime = {
        ...baseSpyHarness.runtime,
        useContext: <T>(ctx: Parameters<typeof baseSpyHarness.runtime.useContext<T>>[0]): T => {
          currentHooks.push('useContext')
          return baseSpyHarness.runtime.useContext(ctx)
        },
        useState: <T>(init: T | (() => T)): readonly [T, (next: T | ((p: T) => T)) => void] => {
          currentHooks.push('useState')
          return baseSpyHarness.runtime.useState(init)
        },
        useRef: <T>(init: T): { current: T } => {
          currentHooks.push('useRef')
          return baseSpyHarness.runtime.useRef(init)
        },
        useEffect: (fn: () => void | (() => void), deps?: ReadonlyArray<unknown>): void => {
          currentHooks.push('useEffect')
          return baseSpyHarness.runtime.useEffect(fn, deps)
        },
      }
      const runSpyRender = <T>(fn: () => T): T => {
        currentHooks = []
        const out = baseSpyHarness.render(fn)
        hookOrderLog.push([...currentHooks])
        return out
      }
      runSpyRender(() => {
        useFeatureFlag('exp', { reactRuntime: spyRuntime, client: externalClient })
        useFeatureFlagPayload('exp', null, { reactRuntime: spyRuntime, client: externalClient })
        useNavigationTracker({ reactRuntime: spyRuntime, client: externalClient })
      })
      runSpyRender(() => {
        useFeatureFlag('exp', { reactRuntime: spyRuntime })
        useFeatureFlagPayload('exp', null, { reactRuntime: spyRuntime })
        useNavigationTracker({ reactRuntime: spyRuntime })
      })
      const rulesOfHooksIdentical =
        hookOrderLog.length === 2 &&
        JSON.stringify(hookOrderLog[0]) === JSON.stringify(hookOrderLog[1]) &&
        hookOrderLog[0]?.filter((k) => k === 'useContext').length === 3
      baseSpyHarness.unmount()

      // F7-2: useNavigationTracker client swap routes subsequent screens & replay navigation to clientB (not stale clientA)!
      const swapHarness = createFakeReactRuntime()
      const swapBridgeA = createFakeNativeReplayBridge({ available: true })
      const swapBridgeB = createFakeNativeReplayBridge({ available: true })
      const swapClientA = createRatataReactNativeClient('rat_pk_swapA', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: swapBridgeA.bridge,
      })
      const swapClientB = createRatataReactNativeClient('rat_pk_swapB', {
        persistence: 'memory',
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        transport,
        clock,
        nativeReplayBridge: swapBridgeB.bridge,
      })
      await swapClientA.startReplay()
      await swapClientB.startReplay()
      const trSwap1 = swapHarness.render(() =>
        useNavigationTracker({
          reactRuntime: swapHarness.runtime,
          client: swapClientA,
          pathname: '/home',
        }),
      )
      const trSwap2 = swapHarness.render(() =>
        useNavigationTracker({
          reactRuntime: swapHarness.runtime,
          client: swapClientB,
          pathname: '/settings',
        }),
      )
      const screensA = swapClientA.peekPendingEvents().map((e) => e.event.properties['$screen_name'])
      const screensB = swapClientB.peekPendingEvents().map((e) => e.event.properties['$screen_name'])
      const navReplayA = swapBridgeA.calls.filter((c) => c.method === 'recordNavigation').map((c) => c.args[0])
      const navReplayB = swapBridgeB.calls.filter((c) => c.method === 'recordNavigation').map((c) => c.args[0])
      const navClientSwapOk =
        trSwap1 === trSwap2 &&
        screensA.length === 1 &&
        screensA[0] === '/home' &&
        screensB.length === 1 &&
        screensB[0] === '/settings' &&
        navReplayA.length === 1 &&
        navReplayA[0] === '/home' &&
        navReplayB.length === 1 &&
        navReplayB[0] === '/settings'
      swapHarness.unmount()
      await swapClientA.shutdown()
      await swapClientB.shutdown()

      // G8: RatataProvider unmount AND isManaged true->false attach .catch() to managed.shutdown() so rejections never emit unhandledRejection!
      const rejHarness = createFakeReactRuntime()
      const rejManagedEl = rejHarness.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_unmount_rej',
          config: { persistence: 'memory', preloadFeatureFlags: false, flushIntervalMs: 0, transport, clock },
          reactRuntime: rejHarness.runtime,
        }),
      )
      const rejManagedClient = rejManagedEl.props['value'] as ReturnType<typeof createRatataReactNativeClient>
      let trackedShutdown: ReturnType<typeof makeTrackedRejectedPromise> | undefined
      const origShutdown = rejManagedClient.shutdown.bind(rejManagedClient)
      rejManagedClient.shutdown = () => {
        trackedShutdown = makeTrackedRejectedPromise('managed_shutdown_boom')
        return trackedShutdown.promise
      }
      rejHarness.unmount()
      await flushMicrotasks(4)
      const unmountRejectionHandled = trackedShutdown?.isHandled() === true
      if (trackedShutdown && !unmountRejectionHandled) trackedShutdown.suppress()
      await origShutdown()

      // L2 (W7-D1 & C2-1): React 18/19 <StrictMode> (synchronous cleanup -> setup without re-render) cancels deferred shutdown (zero churn, preserves Mount #1 identity & AsyncStorage), while real <Activity>/Offscreen hide (microtask fires shutdown) -> re-show re-initializes cleanly with updated props!
      const strictAs = createFakeAsyncStorage()
      const strictClock = new FakeClock(77_000)
      const strictErrors: string[] = []
      const strictBatchKeys: string[] = []
      let strictAppAdds = 0
      let strictAppActive = 0
      const strictAppState = {
        currentState: 'active' as const,
        addEventListener: () => {
          strictAppAdds += 1
          strictAppActive += 1
          return {
            remove: () => {
              strictAppActive -= 1
            },
          }
        },
      }
      const strictTransport: Transport = {
        async sendBatch(batch) {
          strictBatchKeys.push(batch.api_key)
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        evaluateFlags: transport.evaluateFlags,
      }
      const strictBase = createFakeReactRuntime()
      let strictEffectFn: (() => void | (() => void)) | undefined
      let strictCleanupFn: (() => void) | undefined
      const strictRuntime = {
        ...strictBase.runtime,
        useEffect: (fn: () => void | (() => void), deps?: ReadonlyArray<unknown>): void => {
          if (!strictEffectFn) {
            strictEffectFn = fn
          }
          strictBase.runtime.useEffect(() => {
            const c = fn()
            strictCleanupFn = typeof c === 'function' ? c : undefined
            return strictCleanupFn
          }, deps)
        },
      }
      const strictEl1 = strictBase.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_strict_v1',
          config: {
            asyncStorage: strictAs.asyncStorage,
            storageDebounceMs: 100,
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: strictTransport,
            clock: strictClock,
            appState: strictAppState,
            onError: (e) => strictErrors.push(e.code),
            bootstrap: { featureFlags: { strict_f: 'v1' } },
          },
          reactRuntime: strictRuntime,
        }),
      )
      const strictClient = strictEl1.props['value'] as ReturnType<typeof createRatataReactNativeClient>
      // Initial mount setup #1 MUST NOT redundantly re-init the already-initialized client!
      const strictNoDoubleInit = strictAppAdds === 1 && strictAppActive === 1 && strictClient.isInitialized()
      strictClient.identify('alice_strict_pre')
      // Simulate React 18/19 StrictMode synchronous unmount -> remount WITHOUT re-rendering (no microtask flush in between):
      strictCleanupFn?.()
      const strictStillAliveDuringSyncCycle = strictClient.isInitialized() && strictAppActive === 1
      const strictCleanup2 = strictEffectFn?.()
      strictCleanupFn = typeof strictCleanup2 === 'function' ? strictCleanup2 : undefined
      await flushMicrotasks(6)
      await strictClient.ready()
      const strictAliveAfterRemount =
        strictStillAliveDuringSyncCycle &&
        strictClient.isInitialized() &&
        strictAppAdds === 1 &&
        strictAppActive === 1 &&
        strictClient.getDistinctId() === 'alice_strict_pre' &&
        strictClient.capture('after_strict_remount') !== undefined &&
        strictErrors.length === 0
      strictClient.identify('bob_strict_post')
      await strictClient.flushPersistence()
      strictClock.advance(100)
      await flushMicrotasks(8)
      const strictDiskState = JSON.parse(strictAs.store.get('ratata:rat_pk_strict_v1:state') ?? '{}') as { distinctId?: string }
      const strictNoDiskClobber = strictDiskState.distinctId === 'bob_strict_post'

      // Re-render with updated apiKey & config, then simulate real <Activity>/Offscreen hide (microtask fires shutdown) -> re-show:
      const strictEl2 = strictBase.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_strict_v2',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: strictTransport,
            clock: strictClock,
            appState: strictAppState,
            bootstrap: { featureFlags: { strict_f: 'v2_updated' } },
          },
          reactRuntime: strictRuntime,
        }),
      )
      strictCleanupFn?.()
      await flushMicrotasks(6)
      const strictDownAfterActivityHide = !strictClient.isInitialized() && strictAppActive === 0
      const strictCleanup3 = strictEffectFn?.()
      strictCleanupFn = typeof strictCleanup3 === 'function' ? strictCleanup3 : undefined
      await strictClient.ready()
      strictClient.capture('strict_v2_ev')
      await strictClient.flush()
      const strictUpdatedPropsOk =
        strictDownAfterActivityHide &&
        strictEl2.props['value'] === strictClient &&
        strictClient.getFeatureFlag('strict_f', { sendEvent: false }) === 'v2_updated' &&
        strictBatchKeys.includes('rat_pk_strict_v2')
      // Final real unmount cleanly shuts down & detaches AppState on microtask:
      strictCleanupFn?.()
      await flushMicrotasks(6)
      const strictFinalUnmountOk = !strictClient.isInitialized() && strictAppActive === 0

      // External uninitialized client under StrictMode must NOT throw or be auto-initialized by RatataProvider!
      const strictExtBase = createFakeReactRuntime()
      let strictExtEffect: (() => void | (() => void)) | undefined
      let strictExtCleanup: (() => void) | undefined
      const strictExtRt = {
        ...strictExtBase.runtime,
        useEffect: (fn: () => void | (() => void), deps?: ReadonlyArray<unknown>): void => {
          if (!strictExtEffect) strictExtEffect = fn
          strictExtBase.runtime.useEffect(() => {
            const c = fn()
            strictExtCleanup = typeof c === 'function' ? c : undefined
            return strictExtCleanup
          }, deps)
        },
      }
      const uninitExtClient = createRatataReactNativeClient()
      strictExtBase.render(() =>
        RatataProvider({ client: uninitExtClient, reactRuntime: strictExtRt }),
      )
      strictExtCleanup?.()
      const strictExtCleanup2 = strictExtEffect?.()
      if (typeof strictExtCleanup2 === 'function') strictExtCleanup2()
      const strictExternalSafe = !uninitExtClient.isInitialized()

      const strictModeOk =
        strictNoDoubleInit &&
        strictAliveAfterRemount &&
        strictNoDiskClobber &&
        strictUpdatedPropsOk &&
        strictFinalUnmountOk &&
        strictExternalSafe

      // M2 (W8-D1 & OBS-2): React 18/19 <StrictMode> & <Activity> layout-before-passive Parent+Child tree (useLayoutEffect runs before child passive useEffect) AND apiKey <-> props.client mode switching!
      const m2Errors: string[] = []
      const m2ChildCaptures: string[] = []
      let m2Flags: Record<string, FlagValue> = { beta_ui: true }
      let m2Payloads: Record<string, JsonValue> = { beta_ui: { theme: 'oled' } }
      const m2Transport = makeMockTransport(() => ({ flags: m2Flags, payloads: m2Payloads }))
      const m2Clock = new FakeClock(88_000)
      let m2RouteName = 'Home'
      const m2NavRef = {
        getCurrentRoute: () => ({ name: m2RouteName }),
        addListener: (_t: 'state', _cb: () => void) => ({ remove: () => {} }),
      }

      // Deterministic React 18/19 two-phase tree harness: layout effects run BEFORE bottom-up passive effects!
      type EffectRec = {
        deps?: ReadonlyArray<unknown>
        fn: () => void | (() => void)
        cleanup?: () => void
        pending: boolean
      }
      const makePhaseHarness = () => {
        const ctxMap = new Map<unknown, unknown>()
        const states: unknown[] = []
        const refs: Array<{ current: unknown }> = []
        const layoutEffects: EffectRec[] = []
        const passiveEffects: EffectRec[] = []
        let sIdx = 0
        let rIdx = 0
        let lIdx = 0
        let pIdx = 0
        const eqDeps = (
          a: ReadonlyArray<unknown> | undefined,
          b: ReadonlyArray<unknown> | undefined,
        ): boolean => {
          if (!a || !b || a.length !== b.length) return false
          for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
          return true
        }
        const rt = {
          createElement(
            type: unknown,
            props: Readonly<Record<string, unknown>> | null,
            ...children: ReadonlyArray<unknown>
          ) {
            return {
              $$typeof: Symbol.for('react.element'),
              type,
              key: null,
              props: { ...(props ?? {}), ...(children.length === 1 ? { children: children[0] } : {}) },
            }
          },
          createContext<T>(defaultValue: T) {
            const c = { Provider: { $$typeof: Symbol.for('react.provider') }, _currentValue: defaultValue }
            ctxMap.set(c, defaultValue)
            return c
          },
          useContext<T>(c: { readonly _currentValue?: T }) {
            return (ctxMap.has(c) ? ctxMap.get(c) : c._currentValue) as T
          },
          useState<T>(init: T | (() => T)): readonly [T, (next: T | ((p: T) => T)) => void] {
            const i = sIdx++
            if (!(i in states)) states[i] = typeof init === 'function' ? (init as () => T)() : init
            return [
              states[i] as T,
              (next) => {
                states[i] = typeof next === 'function' ? (next as (p: T) => T)(states[i] as T) : next
              },
            ] as const
          },
          useRef<T>(init: T): { current: T } {
            const i = rIdx++
            if (!refs[i]) refs[i] = { current: init }
            return refs[i] as { current: T }
          },
          useLayoutEffect(fn: () => void | (() => void), deps?: ReadonlyArray<unknown>): void {
            const i = lIdx++
            const prev = layoutEffects[i]
            if (!prev) layoutEffects[i] = { deps, fn, pending: true }
            else if (deps === undefined || !eqDeps(prev.deps, deps)) {
              prev.deps = deps
              prev.fn = fn
              prev.pending = true
            }
          },
          useEffect(fn: () => void | (() => void), deps?: ReadonlyArray<unknown>): void {
            const i = pIdx++
            const prev = passiveEffects[i]
            if (!prev) passiveEffects[i] = { deps, fn, pending: true }
            else if (deps === undefined || !eqDeps(prev.deps, deps)) {
              prev.deps = deps
              prev.fn = fn
              prev.pending = true
            }
          },
        }
        const commitPending = (): void => {
          // Phase 1: Layout effects (cleanups then setups)
          for (const rec of layoutEffects) {
            if (rec.pending) {
              rec.pending = false
              rec.cleanup?.()
              const c = rec.fn()
              rec.cleanup = typeof c === 'function' ? c : undefined
            }
          }
          // Phase 2: Passive effects BOTTOM-UP (reverse registration order: child before parent!)
          for (let i = passiveEffects.length - 1; i >= 0; i--) {
            const rec = passiveEffects[i]!
            if (rec.pending) {
              rec.pending = false
              rec.cleanup?.()
              const c = rec.fn()
              rec.cleanup = typeof c === 'function' ? c : undefined
            }
          }
        }
        return {
          rt,
          setCtx<T>(c: unknown, v: T) {
            ctxMap.set(c, v)
          },
          render<T>(fn: () => T): T {
            sIdx = 0
            rIdx = 0
            lIdx = 0
            pIdx = 0
            const out = fn()
            commitPending()
            return out
          },
          replayHideShow(): void {
            // Synchronous StrictMode unmount -> remount: cleanups then setups bottom-up (children BEFORE parent for BOTH layout & passive)!
            for (let i = layoutEffects.length - 1; i >= 0; i--) {
              layoutEffects[i]!.cleanup?.()
              layoutEffects[i]!.cleanup = undefined
            }
            for (let i = passiveEffects.length - 1; i >= 0; i--) {
              passiveEffects[i]!.cleanup?.()
              passiveEffects[i]!.cleanup = undefined
            }
            for (let i = layoutEffects.length - 1; i >= 0; i--) {
              const rec = layoutEffects[i]!
              const c = rec.fn()
              rec.cleanup = typeof c === 'function' ? c : undefined
            }
            for (let i = passiveEffects.length - 1; i >= 0; i--) {
              const rec = passiveEffects[i]!
              const c = rec.fn()
              rec.cleanup = typeof c === 'function' ? c : undefined
            }
          },
          hide(): void {
            for (let i = layoutEffects.length - 1; i >= 0; i--) {
              layoutEffects[i]!.cleanup?.()
              layoutEffects[i]!.cleanup = undefined
            }
            for (let i = passiveEffects.length - 1; i >= 0; i--) {
              passiveEffects[i]!.cleanup?.()
              passiveEffects[i]!.cleanup = undefined
            }
          },
          show(): void {
            // Activity show: layout setups FIRST, THEN passive setups BOTTOM-UP!
            for (const rec of layoutEffects) {
              const c = rec.fn()
              rec.cleanup = typeof c === 'function' ? c : undefined
            }
            for (let i = passiveEffects.length - 1; i >= 0; i--) {
              const rec = passiveEffects[i]!
              const c = rec.fn()
              rec.cleanup = typeof c === 'function' ? c : undefined
            }
          },
          unmount(): void {
            for (let i = layoutEffects.length - 1; i >= 0; i--) {
              layoutEffects[i]!.cleanup?.()
              layoutEffects[i]!.cleanup = undefined
            }
            for (let i = passiveEffects.length - 1; i >= 0; i--) {
              passiveEffects[i]!.cleanup?.()
              passiveEffects[i]!.cleanup = undefined
            }
          },
        }
      }

      const m2Tree = makePhaseHarness()
      const m2Ctx = getRatataContext(m2Tree.rt)
      const renderM2Tree = () =>
        m2Tree.render(() => {
          const provEl = RatataProvider({
            apiKey: 'rat_pk_m2_tree',
            config: {
              persistence: 'memory',
              preloadFeatureFlags: false,
              flushIntervalMs: 0,
              transport: m2Transport,
              clock: m2Clock,
              onError: (e) => m2Errors.push(e.code),
              bootstrap: {
                featureFlags: { beta_ui: true },
                featureFlagPayloads: { beta_ui: { theme: 'oled' } },
              },
            },
            reactRuntime: m2Tree.rt,
          })
          const c = provEl.props['value'] as ReturnType<typeof createRatataReactNativeClient>
          m2Tree.setCtx(m2Ctx, c)
          // Child subtree:
          const childClient = useRatata({ reactRuntime: m2Tree.rt })
          const childFlag = useFeatureFlag('beta_ui', { reactRuntime: m2Tree.rt, sendEvent: false })
          const childPayload = useFeatureFlagPayload('beta_ui', 'fallback', { reactRuntime: m2Tree.rt })
          const childNav = useNavigationTracker({ reactRuntime: m2Tree.rt, navigationRef: m2NavRef })
          m2Tree.rt.useEffect(() => {
            m2ChildCaptures.push(childClient.capture('child_mount_ev') !== undefined ? 'ok' : 'dropped')
          }, [childClient])
          return { c, childFlag, childPayload, childNav }
        })
      const m2Init = renderM2Tree()
      // StrictMode synchronous remount (NO re-render): deferred shutdown is cancelled!
      m2Tree.replayHideShow()
      await flushMicrotasks(4)
      const m2AfterStrict = renderM2Tree()
      // Server reload MUST reach child hooks because onFeatureFlags stayed subscribed!
      m2Flags = { beta_ui: 'variant_b' }
      m2Payloads = { beta_ui: { theme: 'neon' } }
      await m2Init.c.reloadFeatureFlags()
      await flushMicrotasks(4)
      const m2AfterReload = renderM2Tree()
      // Real React 19 <Activity> hide (microtask runs shutdown!) -> route changes while hidden -> Activity show (layout re-inits BEFORE bottom-up child passive effects!) -> useNavigationTracker captures Checkout cleanly with 0 errors!
      m2Tree.hide()
      await flushMicrotasks(4)
      const m2ShutdownWhileHidden = !m2Init.c.isInitialized()
      m2RouteName = 'Checkout'
      m2Tree.show()
      await flushMicrotasks(4)
      const m2Screens = m2Init.c
        .peekPendingEvents()
        .filter((e) => e.event.event === '$screen')
        .map((e) => e.event.properties['$screen_name'])
      m2Tree.unmount()
      await flushMicrotasks(4)
      const m2StrictTreeOk =
        m2Init.childFlag === true &&
        m2AfterStrict.childFlag === true &&
        JSON.stringify(m2AfterStrict.childPayload) === JSON.stringify({ theme: 'oled' }) &&
        m2AfterReload.childFlag === 'variant_b' &&
        JSON.stringify(m2AfterReload.childPayload) === JSON.stringify({ theme: 'neon' }) &&
        m2ShutdownWhileHidden &&
        m2ChildCaptures.length === 3 &&
        m2ChildCaptures.every((s) => s === 'ok') &&
        m2Screens.includes('Checkout') &&
        m2Errors.length === 0

      // OBS-2 & C2-1(e): Switching RatataProvider apiKey -> props.client (even with apiKey still passed!) IMMEDIATELY shuts down abandoned managed client (exactly once, 0 duplicate shutdown in microtask, 0 leaked AppState listeners before AND after Activity hide/show), and switching back re-inits cleanly without redundant re-init on same-mode re-render!
      let m2SwAdds = 0
      let m2SwActive = 0
      const m2SwAppState = {
        currentState: 'active' as const,
        addEventListener: () => {
          m2SwAdds += 1
          m2SwActive += 1
          return {
            remove: () => {
              m2SwActive -= 1
            },
          }
        },
      }
      const m2SwTree = makePhaseHarness()
      const m2SwEl1 = m2SwTree.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_m2_sw1',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: m2Transport,
            clock: m2Clock,
            appState: m2SwAppState,
          },
          reactRuntime: m2SwTree.rt,
        }),
      )
      const m2ManagedClient = m2SwEl1.props['value'] as ReturnType<typeof createRatataReactNativeClient>
      let m2SwShutdownCount = 0
      const m2SwOrigShutdown = m2ManagedClient.shutdown.bind(m2ManagedClient)
      m2ManagedClient.shutdown = (opts) => {
        m2SwShutdownCount += 1
        return m2SwOrigShutdown(opts)
      }
      // Same-mode re-render must NOT tear down or double-init (kills deps=[isManaged] -> undefined)!
      m2SwTree.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_m2_sw1',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: m2Transport,
            clock: m2Clock,
            appState: m2SwAppState,
          },
          reactRuntime: m2SwTree.rt,
        }),
      )
      const m2NoRedundantReinitOnSameMode = m2SwAdds === 1 && m2SwActive === 1 && m2ManagedClient.isInitialized()
      // Switch to external props.client (with apiKey still passed to verify client precedence!) -> IMMEDIATE synchronous shutdown!
      const m2SwEl2 = m2SwTree.render(() =>
        RatataProvider({
          client: externalClient,
          apiKey: 'rat_pk_m2_sw1',
          reactRuntime: m2SwTree.rt,
        }),
      )
      const m2SwitchedOffImmediate =
        m2SwEl2.props['value'] === externalClient &&
        !m2ManagedClient.isInitialized() &&
        m2SwActive === 0 &&
        m2SwShutdownCount === 1
      // Flush microtasks: stale cleanup #1 microtask MUST be cancelled (shutdownCount stays 1, NOT 2!)
      await flushMicrotasks(4)
      const m2SwitchedOffOk = m2SwitchedOffImmediate && m2SwShutdownCount === 1
      // Activity hide/show while on props.client MUST NOT re-init OR redundantly shut down abandoned managed client!
      m2SwTree.replayHideShow()
      await flushMicrotasks(4)
      const m2ActivityWhileExternalSafe =
        !m2ManagedClient.isInitialized() && m2SwActive === 0 && m2SwShutdownCount === 1
      // Switch back to apiKey mode -> re-initializes managed client immediately!
      const m2SwEl3 = m2SwTree.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_m2_sw2',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: m2Transport,
            clock: m2Clock,
            appState: m2SwAppState,
          },
          reactRuntime: m2SwTree.rt,
        }),
      )
      const m2SwitchedBackOk =
        m2SwEl3.props['value'] === m2ManagedClient &&
        m2ManagedClient.isInitialized() &&
        m2SwActive === 1
      // Fast true -> false -> true within same turn (before microtask drains) stays alive!
      m2SwTree.render(() =>
        RatataProvider({
          client: externalClient,
          apiKey: 'rat_pk_m2_sw2',
          reactRuntime: m2SwTree.rt,
        }),
      )
      m2SwTree.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_m2_sw3',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: m2Transport,
            clock: m2Clock,
            appState: m2SwAppState,
          },
          reactRuntime: m2SwTree.rt,
        }),
      )
      await flushMicrotasks(4)
      const m2FastToggleAlive = m2ManagedClient.isInitialized() && m2SwActive === 1
      // Real unmount shuts down on microtask!
      m2SwTree.unmount()
      const m2DeferredBeforeMicrotask = m2ManagedClient.isInitialized()
      await flushMicrotasks(4)
      const m2ModeSwitchOk =
        m2NoRedundantReinitOnSameMode &&
        m2SwitchedOffOk &&
        m2ActivityWhileExternalSafe &&
        m2SwitchedBackOk &&
        m2FastToggleAlive &&
        m2DeferredBeforeMicrotask &&
        !m2ManagedClient.isInitialized() &&
        m2SwActive === 0

      // C2-1(a): Passive-only runtime (useLayoutEffect omitted!) under React 18/19 <StrictMode> bottom-up remount -> 0 not_initialized errors, useFeatureFlag stays subscribed & receives server updates, identify/capture survive!
      const c21aErrors: string[] = []
      let c21aFlags: Record<string, FlagValue> = { strict_flag: 'initial_v1' }
      let c21aPayloads: Record<string, JsonValue> = { strict_flag: { rev: 1 } }
      const c21aTransport = makeMockTransport(() => ({ flags: c21aFlags, payloads: c21aPayloads }))
      const c21aPhase = makePhaseHarness()
      const c21aPassiveRt = {
        createElement: c21aPhase.rt.createElement,
        createContext: c21aPhase.rt.createContext,
        useContext: c21aPhase.rt.useContext,
        useState: c21aPhase.rt.useState,
        useRef: c21aPhase.rt.useRef,
        useEffect: c21aPhase.rt.useEffect,
      }
      const c21aCtx = getRatataContext(c21aPassiveRt)
      const renderC21a = () =>
        c21aPhase.render(() => {
          const el = RatataProvider({
            apiKey: 'rat_pk_c21a_passive',
            config: {
              persistence: 'memory',
              preloadFeatureFlags: false,
              flushIntervalMs: 0,
              transport: c21aTransport,
              clock: m2Clock,
              onError: (e) => c21aErrors.push(e.code),
              bootstrap: {
                featureFlags: { strict_flag: 'initial_v1' },
                featureFlagPayloads: { strict_flag: { rev: 1 } },
              },
            },
            reactRuntime: c21aPassiveRt,
          })
          const c = el.props['value'] as ReturnType<typeof createRatataReactNativeClient>
          c21aPhase.setCtx(c21aCtx, c)
          const flag = useFeatureFlag('strict_flag', { reactRuntime: c21aPassiveRt, sendEvent: false })
          const payload = useFeatureFlagPayload('strict_flag', null, { reactRuntime: c21aPassiveRt })
          c21aPassiveRt.useEffect(() => {
            c.identify('strict_passive_user')
            c.capture('strict_passive_mount')
          }, [c])
          return { c, flag, payload }
        })
      const c21aInit = renderC21a()
      c21aPhase.replayHideShow() // Bottom-up passive cleanup & remount (child BEFORE parent, NO microtask flush)
      await flushMicrotasks(6)
      c21aFlags = { strict_flag: 'server_v2' }
      c21aPayloads = { strict_flag: { rev: 2 } }
      await c21aInit.c.reloadFeatureFlags()
      await flushMicrotasks(4)
      const c21aAfter = renderC21a()
      const c21aDistinctBeforeUnmount = c21aInit.c.getDistinctId()
      const c21aQueueBeforeUnmount = c21aInit.c.getQueueSize()
      const c21aErrorsBeforeUnmount = [...c21aErrors]
      c21aPhase.unmount()
      await flushMicrotasks(4)
      const c21aPassiveStrictOk =
        c21aErrorsBeforeUnmount.length === 0 &&
        c21aErrors.length === 0 &&
        c21aInit.flag === 'initial_v1' &&
        c21aAfter.flag === 'server_v2' &&
        JSON.stringify(c21aAfter.payload) === JSON.stringify({ rev: 2 }) &&
        c21aDistinctBeforeUnmount === 'strict_passive_user' &&
        c21aQueueBeforeUnmount >= 1 &&
        !c21aInit.c.isInitialized()

      // C2-1(b): Child useLayoutEffect running BEFORE parent RatataProvider useLayoutEffect under <StrictMode> bottom-up remount!
      const c21bErrors: string[] = []
      const c21bCaptures: boolean[] = []
      const c21bTree = makePhaseHarness()
      const c21bCtx = getRatataContext(c21bTree.rt)
      const c21bInit = c21bTree.render(() => {
        const el = RatataProvider({
          apiKey: 'rat_pk_c21b_layout',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: m2Transport,
            clock: m2Clock,
            onError: (e) => c21bErrors.push(e.code),
          },
          reactRuntime: c21bTree.rt,
        })
        const c = el.props['value'] as ReturnType<typeof createRatataReactNativeClient>
        c21bTree.setCtx(c21bCtx, c)
        c21bTree.rt.useLayoutEffect(() => {
          c21bCaptures.push(c.capture('child_layout_ev') !== undefined)
        }, [c])
        return c
      })
      c21bTree.replayHideShow() // Child useLayoutEffect runs BEFORE parent useLayoutEffect!
      await flushMicrotasks(4)
      const c21bChildLayoutOk =
        c21bErrors.length === 0 &&
        c21bCaptures.length === 2 &&
        c21bCaptures.every(Boolean) &&
        c21bInit.isInitialized()
      c21bTree.unmount()
      await flushMicrotasks(4)

      // C2-1(c): Ref-guarded once-only Mount #1 identify()/capture() + ExpoFileSystem survival across <StrictMode>!
      const c21cExpo = createFakeExpoFs()
      const c21cErrors: string[] = []
      const c21cTree = makePhaseHarness()
      const c21cCtx = getRatataContext(c21cTree.rt)
      const c21cClient = c21cTree.render(() => {
        const el = RatataProvider({
          apiKey: 'rat_pk_c21c_expo',
          config: {
            expoFileSystem: c21cExpo.fs,
            storageDebounceMs: 100,
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: m2Transport,
            clock: m2Clock,
            onError: (e) => c21cErrors.push(e.code),
          },
          reactRuntime: c21cTree.rt,
        })
        const c = el.props['value'] as ReturnType<typeof createRatataReactNativeClient>
        c21cTree.setCtx(c21cCtx, c)
        const didRun = c21cTree.rt.useRef(false)
        c21cTree.rt.useEffect(() => {
          if (didRun.current) return
          didRun.current = true
          c.identify('once_expo_user')
          c.capture('once_expo_event')
        }, [c])
        return c
      })
      // Immediately run StrictMode unmount -> remount before ExpoFileSystem hydration/debounce settles!
      c21cTree.replayHideShow()
      await flushMicrotasks(8)
      await c21cClient.ready()
      await c21cClient.flushPersistence()
      const c21cOrphanTmps = [...c21cExpo.files.keys()].filter((u) => u.endsWith('.tmp'))
      const c21cEventNames = c21cClient.peekPendingEvents().map((e) => e.event.event)
      const c21cRefGuardedExpoOk =
        c21cErrors.length === 0 &&
        c21cClient.isInitialized() &&
        c21cClient.getStorageTier() === 'expo-file-system' &&
        c21cClient.getDistinctId() === 'once_expo_user' &&
        c21cClient.getQueueSize() === 2 &&
        c21cEventNames.includes('$identify') &&
        c21cEventNames.includes('once_expo_event') &&
        c21cOrphanTmps.length === 0
      c21cTree.unmount()
      await flushMicrotasks(4)

      // C2-1(d): Real React 19 <Activity> hide (microtask fires shutdown) -> show WITHOUT re-rendering preserves initial mount apiKey & config!
      const c21dBatchKeys: string[] = []
      const c21dTransport: Transport = {
        async sendBatch(batch) {
          c21dBatchKeys.push(batch.api_key)
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        evaluateFlags: m2Transport.evaluateFlags,
      }
      const c21dTree = makePhaseHarness()
      const c21dClient = c21dTree.render(() =>
        RatataProvider({
          apiKey: 'rat_pk_c21d_activity',
          config: {
            persistence: 'memory',
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            transport: c21dTransport,
            clock: m2Clock,
            bootstrap: { featureFlags: { act_init_flag: 'init_cfg_ok' } },
          },
          reactRuntime: c21dTree.rt,
        }),
      ).props['value'] as ReturnType<typeof createRatataReactNativeClient>
      c21dTree.hide()
      await flushMicrotasks(4)
      const c21dDownOnHide = !c21dClient.isInitialized()
      c21dTree.show()
      c21dClient.capture('act_resumed_ev')
      await c21dClient.flush()
      const c21dSingleRenderActivityOk =
        c21dDownOnHide &&
        c21dClient.isInitialized() &&
        c21dClient.getFeatureFlag('act_init_flag', { sendEvent: false }) === 'init_cfg_ok' &&
        c21dBatchKeys.includes('rat_pk_c21d_activity')
      c21dTree.unmount()
      await flushMicrotasks(4)

      const edgesOk =
        sameClientOnRerender &&
        providerClientExact &&
        sendEventRespected &&
        keySwitchUpdated &&
        unsubscribedOnUnmount &&
        noOptOut.defC === getDefaultReactNativeClient() &&
        noOptOut.f === (h.providerMode === 'singleton' ? h.updatedFlag : h.initialFlag) &&
        noOptOut.p === 'def_val' &&
        noOptOut.tr.getCurrentRoute() === undefined &&
        navOptsTracker.getCurrentRoute() === '/v1/shop' &&
        navScreenEv?.properties['keep'] === 'yes' &&
        !('drop' in (navScreenEv?.properties ?? {})) &&
        navIncEv?.properties['all'] === 'included' &&
        rulesOfHooksIdentical &&
        navClientSwapOk &&
        unmountRejectionHandled &&
        strictModeOk &&
        m2StrictTreeOk &&
        m2ModeSwitchOk &&
        c21aPassiveStrictOk &&
        c21bChildLayoutOk &&
        c21cRefGuardedExpoOk &&
        c21dSingleRenderActivityOk

      providerHarness.unmount()
      await flushMicrotasks(4)

      const managedShutDown = h.providerMode === 'managed' ? !providedClient.isInitialized() : true
      await externalClient.shutdown()
      await resetDefaultReactNativeClient()

      observe('result', {
        threwDescriptiveError,
        contextIsolated: ctxA1 === ctxA2 && ctxA1 !== ctxB,
        clientMatches: first.c === providedClient,
        firstFlag: first.flag,
        secondFlag: second.flag,
        firstPayload: first.payload,
        secondPayload: second.payload,
        trackedRoute,
        navRefDetached: !h.useNavRef || navRefRemoved.count === 1,
        managedShutDown,
        edgesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'React provider and hooks invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'React provider and hooks invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects managed provider leak on unmount',
      law: 'React provider and hooks invariants',
      history: { constructed: 'managed-provider-shuts-down-on-unmount' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), managedShutDown: false } }
            : o,
        ),
    },
  ],
})
