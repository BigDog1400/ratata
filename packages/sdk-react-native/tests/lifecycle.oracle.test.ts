import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import { flushMicrotasks, getObs } from './test-helpers.js'
import {
  attachReactNativeLifecycle,
  resolveAppLifecycleEvent,
  resolveOnlineFromNetworkState,
} from '../src/lifecycle.js'
import type { AppStateStatus, NetInfoStateLike } from '../src/types.js'

interface LifecycleHistory {
  readonly initialAppState: AppStateStatus
  readonly appStates: ReadonlyArray<AppStateStatus>
  readonly networkSource: 'netinfo' | 'expo' | 'none'
  readonly initialFetchResult: 'online' | 'offline' | 'unknown' | 'reject'
  readonly liveEventBeforeInitialFetch: boolean
  readonly liveEvents: ReadonlyArray<'online' | 'offline' | 'unknown'>
  readonly useFunctionUnsub: boolean
  readonly persistedVersion: string | null
  readonly persistedBuild: string | null
  readonly currentVersion: string | undefined
  readonly currentBuild: string | undefined
}

const lifecycleHistoryArb: fc.Arbitrary<LifecycleHistory> = fc.record({
  initialAppState: fc.constantFrom('active' as const, 'background' as const, 'inactive' as const),
  appStates: fc.array(
    fc.constantFrom('active' as const, 'background' as const, 'inactive' as const),
    { minLength: 1, maxLength: 6 },
  ),
  networkSource: fc.constantFrom('netinfo' as const, 'expo' as const, 'none' as const),
  initialFetchResult: fc.constantFrom(
    'online' as const,
    'offline' as const,
    'unknown' as const,
    'reject' as const,
  ),
  liveEventBeforeInitialFetch: fc.boolean(),
  liveEvents: fc.array(fc.constantFrom('online' as const, 'offline' as const, 'unknown' as const), {
    minLength: 0,
    maxLength: 4,
  }),
  useFunctionUnsub: fc.boolean(),
  persistedVersion: fc.constantFrom(null, '1.0.0', '2.0.0'),
  persistedBuild: fc.constantFrom(null, '10', '20'),
  currentVersion: fc.constantFrom('1.0.0', '2.0.0', undefined),
  currentBuild: fc.constantFrom('10', '20', undefined),
})

function toNetState(tag: 'online' | 'offline' | 'unknown'): NetInfoStateLike {
  if (tag === 'online') return { isConnected: true, isInternetReachable: true }
  if (tag === 'offline') return { isConnected: true, isInternetReachable: false }
  return { isConnected: null, isInternetReachable: null }
}

oracleProperty({
  id: 'rn-lifecycle-appstate-netinfo-out-of-order-guard-and-app-events',
  owns: ['src/lifecycle.ts'],
  law: {
    statement:
      'attachReactNativeLifecycle fires onBackground only on entering background, fires onForeground(true) only when returning from background (ignoring inactive-only blips), deduplicates online transitions, ignores stale initial network fetches if a live event already arrived, cleans up idempotently, and resolveAppLifecycleEvent classifies Installed vs Updated vs no-op with exact version/build property maps.',
    authority: 'PROJECT.md Feature #21 & SCOPE.md',
    limits: 'Uses deterministic AppState/NetInfo/ExpoNetwork fakes.',
  },
  histories: {
    arbitrary: lifecycleHistoryArb,
    runs: 35,
    fixedSeeds: [42, 314],
    bases: 1,
    states: [
      'bg-triggered',
      'fg-from-bg',
      'stale-fetch-ignored',
      'app-installed',
      'app-updated',
      'app-unchanged',
    ],
    constructed: [
      {
        name: 'live-event-beats-stale-initial-fetch-and-app-installed',
        enters: ['bg-triggered', 'fg-from-bg', 'stale-fetch-ignored', 'app-installed'],
        build: () => ({
          initialAppState: 'active' as const,
          appStates: ['inactive' as const, 'background' as const, 'background' as const, 'active' as const],
          networkSource: 'netinfo' as const,
          initialFetchResult: 'online' as const,
          liveEventBeforeInitialFetch: true,
          liveEvents: ['offline' as const, 'offline' as const, 'online' as const],
          useFunctionUnsub: true,
          persistedVersion: null,
          persistedBuild: null,
          currentVersion: '1.0.0',
          currentBuild: '10',
        }),
      },
      {
        name: 'expo-network-reject-and-app-updated',
        enters: ['app-updated'],
        build: () => ({
          initialAppState: 'active' as const,
          appStates: ['inactive' as const, 'active' as const],
          networkSource: 'expo' as const,
          initialFetchResult: 'reject' as const,
          liveEventBeforeInitialFetch: false,
          liveEvents: ['offline' as const],
          useFunctionUnsub: false,
          persistedVersion: '1.0.0',
          persistedBuild: '10',
          currentVersion: '2.0.0',
          currentBuild: '20',
        }),
      },
      {
        name: 'app-unchanged-and-expo-initial-online',
        enters: ['app-unchanged'],
        build: () => ({
          initialAppState: 'background' as const,
          appStates: ['active' as const],
          networkSource: 'expo' as const,
          initialFetchResult: 'online' as const,
          liveEventBeforeInitialFetch: false,
          liveEvents: ['unknown' as const],
          useFunctionUnsub: false,
          persistedVersion: '1.0.0',
          persistedBuild: '10',
          currentVersion: '1.0.0',
          currentBuild: '10',
        }),
      },
    ],
  },
  model: (h) => {
    let wasBg = h.initialAppState === 'background'
    let bgCount = 0
    let fgCount = 0
    for (const s of h.appStates) {
      if (s === 'background') {
        if (!wasBg) {
          wasBg = true
          bgCount += 1
        }
      } else if (s === 'active' && wasBg) {
        wasBg = false
        fgCount += 1
      }
    }

    const onlineChanges: boolean[] = []
    let lastOnline: boolean | undefined
    const pushOnline = (val: boolean | undefined): void => {
      if (val !== undefined && val !== lastOnline) {
        lastOnline = val
        onlineChanges.push(val)
      }
    }
    if (h.networkSource !== 'none') {
      const fetchVal =
        h.initialFetchResult === 'online'
          ? true
          : h.initialFetchResult === 'offline'
            ? false
            : undefined
      if (!h.liveEventBeforeInitialFetch) {
        pushOnline(fetchVal)
        for (const ev of h.liveEvents) {
          pushOnline(ev === 'online' ? true : ev === 'offline' ? false : undefined)
        }
      } else {
        for (const ev of h.liveEvents) {
          pushOnline(ev === 'online' ? true : ev === 'offline' ? false : undefined)
        }
        if (h.liveEvents.length === 0) {
          pushOnline(fetchVal)
        }
      }
    }

    const persisted =
      h.persistedVersion === null && h.persistedBuild === null
        ? null
        : {
            version: h.persistedVersion ?? undefined,
            build: h.persistedBuild ?? undefined,
          }
    let expectedAppEvent: { event: string; properties: Record<string, string> } | null = null
    if (persisted === null) {
      const props: Record<string, string> = {}
      if (h.currentVersion !== undefined) props['version'] = h.currentVersion
      if (h.currentBuild !== undefined) props['build'] = h.currentBuild
      expectedAppEvent = { event: 'Application Installed', properties: props }
    } else {
      const vc = h.currentVersion !== undefined && h.currentVersion !== persisted.version
      const bc = h.currentBuild !== undefined && h.currentBuild !== persisted.build
      if (vc || bc) {
        const props: Record<string, string> = {}
        if (persisted.version !== undefined) props['previous_version'] = persisted.version
        if (persisted.build !== undefined) props['previous_build'] = persisted.build
        if (h.currentVersion !== undefined) props['version'] = h.currentVersion
        if (h.currentBuild !== undefined) props['build'] = h.currentBuild
        expectedAppEvent = { event: 'Application Updated', properties: props }
      }
    }

    return {
      bgCount,
      fgCount,
      onlineChanges,
      appRemoved: 1,
      netRemoved: h.networkSource === 'none' ? 0 : 1,
      appEvent: expectedAppEvent,
      edgesOk: true,
    }
  },
  driver: async (h, observe) => {
    try {
      let appListener: ((s: AppStateStatus) => void) | undefined
      let netListener: ((s: NetInfoStateLike) => void) | undefined
      let appRemoved = 0
      let netRemoved = 0
      let resolveFetch!: (val: NetInfoStateLike) => void
      let rejectFetch!: (err: unknown) => void
      const fetchPromise = new Promise<NetInfoStateLike>((res, rej) => {
        resolveFetch = res
        rejectFetch = rej
      })

      const makeSub = (onRemove: () => void) =>
        h.useFunctionUnsub ? () => onRemove() : { remove: () => onRemove() }

      let bgCount = 0
      let fgCount = 0
      const onlineChanges: boolean[] = []

      const detach = attachReactNativeLifecycle({
        appState: {
          currentState: h.initialAppState,
          addEventListener(_t, cb) {
            appListener = cb
            return makeSub(() => {
              appRemoved += 1
            })
          },
        },
        netInfo:
          h.networkSource === 'netinfo'
            ? {
                fetch: () => fetchPromise,
                addEventListener(cb) {
                  netListener = cb
                  return makeSub(() => {
                    netRemoved += 1
                  })
                },
              }
            : undefined,
        expoNetwork:
          h.networkSource === 'expo'
            ? {
                getNetworkStateAsync: () => fetchPromise,
                addNetworkStateListener(cb) {
                  netListener = cb
                  return makeSub(() => {
                    netRemoved += 1
                  })
                },
              }
            : undefined,
        onBackground: () => {
          bgCount += 1
        },
        onForeground: (fromBg) => {
          if (fromBg) fgCount += 1
        },
        onOnlineChange: (on) => {
          onlineChanges.push(on)
        },
      })

      for (const s of h.appStates) appListener?.(s)

      const settleFetch = async (): Promise<void> => {
        if (h.initialFetchResult === 'reject') rejectFetch(new Error('net_err'))
        else resolveFetch(toNetState(h.initialFetchResult))
        await flushMicrotasks(6)
      }

      if (h.networkSource !== 'none') {
        if (h.liveEventBeforeInitialFetch) {
          for (const ev of h.liveEvents) netListener?.(toNetState(ev))
          if (h.liveEvents.length > 0) {
            observe('reach', 'stale-fetch-ignored')
          }
          await settleFetch()
        } else {
          await settleFetch()
          for (const ev of h.liveEvents) netListener?.(toNetState(ev))
        }
      }

      detach()
      detach()
      appListener?.('background')
      netListener?.({ isConnected: false })

      if (bgCount > 0) observe('reach', 'bg-triggered')
      if (fgCount > 0) observe('reach', 'fg-from-bg')

      const persisted =
        h.persistedVersion === null && h.persistedBuild === null
          ? null
          : {
              version: h.persistedVersion ?? undefined,
              build: h.persistedBuild ?? undefined,
            }
      const appEvent = resolveAppLifecycleEvent(persisted, {
        version: h.currentVersion,
        build: h.currentBuild,
      })
      observe(
        'reach',
        appEvent === null
          ? 'app-unchanged'
          : appEvent.event === 'Application Installed'
            ? 'app-installed'
            : 'app-updated',
      )

      // Edge cases: missing appState, netInfo without fetch, empty expoNetwork, disposed before fetch resolves
      let missingNetFetchReads = 0
      const emptyDetach = attachReactNativeLifecycle({
        netInfo: {
          addEventListener: () => () => {},
          get fetch() {
            missingNetFetchReads += 1
            return undefined
          },
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })
      emptyDetach()
      let missingExpoGetReads = 0
      const emptyExpoDetach = attachReactNativeLifecycle({
        expoNetwork: {
          get getNetworkStateAsync() {
            missingExpoGetReads += 1
            return undefined
          },
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })
      emptyExpoDetach()
      let lateOnlineFired = false
      let resolveLate!: (v: NetInfoStateLike) => void
      const lateDetach = attachReactNativeLifecycle({
        netInfo: {
          addEventListener: () => () => {},
          fetch: () => new Promise<NetInfoStateLike>((res) => { resolveLate = res }),
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {
          lateOnlineFired = true
        },
      })
      lateDetach()
      resolveLate({ isConnected: false })
      await flushMicrotasks(4)

      // F5: sync-throwing netInfo.fetch() and expoNetwork.getNetworkStateAsync() must NOT crash attachReactNativeLifecycle!
      let syncNetLiveOnline: boolean | undefined
      let syncNetCb: ((s: NetInfoStateLike) => void) | undefined
      const syncNetDetach = attachReactNativeLifecycle({
        netInfo: {
          addEventListener: (cb) => {
            syncNetCb = cb
            return () => {}
          },
          fetch: () => {
            throw new Error('netinfo_sync_boom')
          },
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: (on) => {
          syncNetLiveOnline = on
        },
      })
      syncNetCb?.({ isConnected: false })
      syncNetDetach()

      let syncExpoLiveOnline: boolean | undefined
      let syncExpoCb: ((s: NetInfoStateLike) => void) | undefined
      const syncExpoDetach = attachReactNativeLifecycle({
        expoNetwork: {
          addNetworkStateListener: (cb) => {
            syncExpoCb = cb
            return { remove() {} }
          },
          getNetworkStateAsync: () => {
            throw new Error('expo_net_sync_boom')
          },
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: (on) => {
          syncExpoLiveOnline = on
        },
      })
      syncExpoCb?.({ isConnected: true })
      syncExpoDetach()

      // G8: Throwing AppState.remove() & NetInfo() unsubscribe handles MUST NOT throw or prevent sibling unsubscribe!
      let throwAppCalled = 0
      let throwNetCalled = 0
      const throwUnsubDetach = attachReactNativeLifecycle({
        appState: {
          currentState: 'active',
          addEventListener: () => ({
            remove() {
              throwAppCalled += 1
              throw new Error('app_remove_boom')
            },
          }),
        },
        netInfo: {
          addEventListener: () => () => {
            throwNetCalled += 1
            throw new Error('net_unsub_boom')
          },
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })
      throwUnsubDetach()
      throwUnsubDetach()

      // I3 (W4-D3): Hostile throwing AppState / NetInfo / ExpoNetwork Proxies and throwing getters MUST NOT throw synchronously out of attachReactNativeLifecycle()!
      const hostileProxy = new Proxy(
        {},
        {
          get(_target, prop) {
            throw new Error(`i3_lifecycle_proxy:${String(prop)}`)
          },
        },
      )
      const i3HostileNetDetach = attachReactNativeLifecycle({
        appState: hostileProxy as unknown as Parameters<typeof attachReactNativeLifecycle>[0]['appState'],
        netInfo: hostileProxy as unknown as Parameters<typeof attachReactNativeLifecycle>[0]['netInfo'],
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })
      i3HostileNetDetach()

      const i3HostileExpoDetach = attachReactNativeLifecycle({
        appState: hostileProxy as unknown as Parameters<typeof attachReactNativeLifecycle>[0]['appState'],
        expoNetwork: hostileProxy as unknown as Parameters<typeof attachReactNativeLifecycle>[0]['expoNetwork'],
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })
      i3HostileExpoDetach()

      let i3CurrentStateThrowBg = 0
      let i3CurrentStateCb: ((s: AppStateStatus) => void) | undefined
      let i3NetFetchFallbackOnline: boolean | undefined
      const i3PartialNetDetach = attachReactNativeLifecycle({
        appState: {
          get currentState(): AppStateStatus {
            throw new Error('i3_current_state_boom')
          },
          addEventListener: (_t, cb) => {
            i3CurrentStateCb = cb
            return { remove() {} }
          },
        },
        netInfo: {
          addEventListener: () => {
            throw new Error('i3_net_add_boom')
          },
          fetch: async () => ({ isConnected: true }),
        },
        onBackground: () => {
          i3CurrentStateThrowBg += 1
        },
        onForeground: () => {},
        onOnlineChange: (on) => {
          i3NetFetchFallbackOnline = on
        },
      })
      i3CurrentStateCb?.('background')
      await flushMicrotasks(6)
      i3PartialNetDetach()

      let i3ExpoFallbackOnline: boolean | undefined
      const i3PartialExpoDetach = attachReactNativeLifecycle({
        expoNetwork: {
          addNetworkStateListener: () => {
            throw new Error('i3_expo_add_boom')
          },
          getNetworkStateAsync: async () => ({ isConnected: false }),
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: (on) => {
          i3ExpoFallbackOnline = on
        },
      })
      await flushMicrotasks(6)
      i3PartialExpoDetach()

      // J2 (W5-2): queryInitialState() MUST chain .catch(() => {}) after .then(onFulfilled) so rejected fetches, throwing NetInfo/ExpoNetwork state getters, and throwing onOnlineChange emit 0 unhandledRejections!
      const trackPromiseChain = <T>(
        base: Promise<T>,
      ): {
        readonly promise: Promise<T>
        readonly hasPostThenCatch: () => boolean
        readonly suppress: () => void
      } => {
        let postThenCatch = false
        const wrap = <U>(p: Promise<U>, depth: number): Promise<U> => {
          const origThen = p.then.bind(p)
          p.then = ((
            onFulfilled?: ((value: U) => unknown) | null,
            onRejected?: ((reason: unknown) => unknown) | null,
          ) => {
            if (typeof onRejected === 'function' && depth >= 1) {
              postThenCatch = true
            }
            const next = origThen(onFulfilled, onRejected)
            return wrap(next, depth + (typeof onFulfilled === 'function' ? 1 : 0))
          }) as typeof p.then
          return p
        }
        const origBaseThen = base.then.bind(base)
        return {
          promise: wrap(base, 0),
          hasPostThenCatch: () => postThenCatch,
          suppress: () => {
            origBaseThen(undefined, () => {})
          },
        }
      }

      const j2NetReject = trackPromiseChain<NetInfoStateLike>(
        Promise.reject(new Error('j2_net_fetch_reject')),
      )
      const j2NetRejDetach = attachReactNativeLifecycle({
        netInfo: {
          addEventListener: () => () => {},
          fetch: () => j2NetReject.promise,
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })
      const j2ExpoReject = trackPromiseChain<NetInfoStateLike>(
        Promise.reject(new Error('j2_expo_fetch_reject')),
      )
      const j2ExpoRejDetach = attachReactNativeLifecycle({
        expoNetwork: {
          addNetworkStateListener: () => ({ remove() {} }),
          getNetworkStateAsync: () => j2ExpoReject.promise,
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })

      let j2NetGetterRan = false
      const j2BadNetState: NetInfoStateLike = {
        get isConnected(): boolean {
          j2NetGetterRan = true
          throw new Error('j2_net_isConnected_boom')
        },
      }
      const j2NetGetterChain = trackPromiseChain(Promise.resolve(j2BadNetState))
      const j2NetGetterDetach = attachReactNativeLifecycle({
        netInfo: {
          addEventListener: () => () => {},
          fetch: () => j2NetGetterChain.promise,
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })

      let j2ExpoGetterRan = false
      const j2BadExpoState: NetInfoStateLike = {
        get isInternetReachable(): boolean {
          j2ExpoGetterRan = true
          throw new Error('j2_expo_isInternetReachable_boom')
        },
      }
      const j2ExpoGetterChain = trackPromiseChain(Promise.resolve(j2BadExpoState))
      const j2ExpoGetterDetach = attachReactNativeLifecycle({
        expoNetwork: {
          addNetworkStateListener: () => ({ remove() {} }),
          getNetworkStateAsync: () => j2ExpoGetterChain.promise,
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {},
      })

      let j2CbThrowRan = false
      const j2CbThrowChain = trackPromiseChain(Promise.resolve<NetInfoStateLike>({ isConnected: true }))
      const j2CbThrowDetach = attachReactNativeLifecycle({
        netInfo: {
          addEventListener: () => () => {},
          fetch: () => j2CbThrowChain.promise,
        },
        onBackground: () => {},
        onForeground: () => {},
        onOnlineChange: () => {
          j2CbThrowRan = true
          throw new Error('j2_onOnlineChange_boom')
        },
      })

      await flushMicrotasks(8)
      const j2QueryInitialStateSafeOk =
        j2NetReject.hasPostThenCatch() &&
        j2ExpoReject.hasPostThenCatch() &&
        j2NetGetterChain.hasPostThenCatch() &&
        j2ExpoGetterChain.hasPostThenCatch() &&
        j2CbThrowChain.hasPostThenCatch() &&
        j2NetGetterRan &&
        j2ExpoGetterRan &&
        j2CbThrowRan
      if (!j2NetReject.hasPostThenCatch()) j2NetReject.suppress()
      if (!j2ExpoReject.hasPostThenCatch()) j2ExpoReject.suppress()
      j2NetRejDetach()
      j2ExpoRejDetach()
      j2NetGetterDetach()
      j2ExpoGetterDetach()
      j2CbThrowDetach()

      const edgesOk =
        !lateOnlineFired &&
        missingNetFetchReads === 1 &&
        missingExpoGetReads === 1 &&
        syncNetLiveOnline === false &&
        syncExpoLiveOnline === true &&
        throwAppCalled === 1 &&
        throwNetCalled === 1 &&
        i3CurrentStateThrowBg === 1 &&
        i3NetFetchFallbackOnline === true &&
        i3ExpoFallbackOnline === false &&
        j2QueryInitialStateSafeOk &&
        resolveOnlineFromNetworkState(null) === undefined &&
        resolveOnlineFromNetworkState(undefined) === undefined &&
        resolveOnlineFromNetworkState({ isConnected: false }) === false &&
        resolveOnlineFromNetworkState({ isInternetReachable: false }) === false &&
        resolveOnlineFromNetworkState({ isConnected: true }) === true &&
        resolveOnlineFromNetworkState({ isInternetReachable: true }) === true &&
        resolveOnlineFromNetworkState({}) === undefined

      observe('result', {
        bgCount,
        fgCount,
        onlineChanges,
        appRemoved,
        netRemoved,
        appEvent,
        edgesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'lifecycle AppState and network state invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'lifecycle AppState and network state invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects duplicate background cleanup',
      law: 'lifecycle AppState and network state invariants',
      history: { constructed: 'live-event-beats-stale-initial-fetch-and-app-installed' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), appRemoved: 2 } }
            : o,
        ),
    },
  ],
})
