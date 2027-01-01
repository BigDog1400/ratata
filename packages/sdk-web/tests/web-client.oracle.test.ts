import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { FakeClock, SeededRng } from './test-helpers.js'
import { createRatataWebClient, RatataWebClient } from '../src/web-client.js'
import type {
  BrowserRuntimeEnv,
  RatataSdkError,
  ReplaySessionContext,
  ReplayStatus,
  SyncStorageLike,
  WebReplayHandle,
  WebReplayModule,
} from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

type ClientAction =
  | { readonly kind: 'capture'; readonly spoofReserved: boolean }
  | { readonly kind: 'startReplay'; readonly mode: 'ok' | 'fail' | 'concurrent' | 'stop-mid-start' }
  | { readonly kind: 'stopReplay' }
  | { readonly kind: 'reset'; readonly stopReplay: boolean }
  | { readonly kind: 'flush' }
  | { readonly kind: 'setOnline'; readonly online: boolean }
  | { readonly kind: 'pagehide'; readonly persisted: boolean }
  | { readonly kind: 'netEvent'; readonly online: boolean }
  | { readonly kind: 'reinit' }
  | { readonly kind: 'shutdown'; readonly flush: boolean }

interface WebClientHistory {
  readonly envKind: 'browser-ls' | 'browser-idb' | 'ssr' | 'partial-win-only'
  readonly capturePageview: boolean
  readonly persistence: 'storage' | 'memory'
  readonly navigatorOnline: boolean
  readonly actions: ReadonlyArray<ClientAction>
}

const clientActionArb: fc.Arbitrary<ClientAction> = fc.oneof(
  fc.record({ kind: fc.constant('capture' as const), spoofReserved: fc.boolean() }),
  fc.record({
    kind: fc.constant('startReplay' as const),
    mode: fc.constantFrom('ok' as const, 'fail' as const, 'concurrent' as const, 'stop-mid-start' as const),
  }),
  fc.record({ kind: fc.constant('stopReplay' as const) }),
  fc.record({ kind: fc.constant('reset' as const), stopReplay: fc.boolean() }),
  fc.record({ kind: fc.constant('flush' as const) }),
  fc.record({ kind: fc.constant('setOnline' as const), online: fc.boolean() }),
  fc.record({ kind: fc.constant('pagehide' as const), persisted: fc.boolean() }),
  fc.record({ kind: fc.constant('netEvent' as const), online: fc.boolean() }),
  fc.record({ kind: fc.constant('reinit' as const) }),
  fc.record({ kind: fc.constant('shutdown' as const), flush: fc.boolean() }),
)

const webClientHistoryArb: fc.Arbitrary<WebClientHistory> = fc.record({
  envKind: fc.constantFrom(
    'browser-ls' as const,
    'browser-idb' as const,
    'ssr' as const,
    'partial-win-only' as const,
  ),
  capturePageview: fc.boolean(),
  persistence: fc.constantFrom('storage' as const, 'memory' as const),
  navigatorOnline: fc.boolean(),
  actions: fc.array(clientActionArb, { minLength: 1, maxLength: 14 }),
})

function makeMemoryLs(): { ls: SyncStorageLike; map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    ls: {
      get length() {
        return map.size
      },
      key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    },
  }
}

function makeFakeIdb(onClose: () => void): IDBFactory {
  const stores = new Map<string, Map<string, string>>()
  const fire = <T>(r: Record<string, unknown>, res: T): void => {
    queueMicrotask(() => {
      r['result'] = res
      ;(r['onsuccess'] as (() => void) | undefined)?.()
    })
  }
  return {
    open(name: string) {
      const req: Record<string, unknown> = {}
      queueMicrotask(() => {
        let kv = stores.get(name)
        const isNew = !kv
        if (!kv) {
          kv = new Map()
          stores.set(name, kv)
        }
        const db = {
          createObjectStore: () => ({}),
          transaction: () => ({
            objectStore: () => ({
              getAllKeys: () => {
                const r: Record<string, unknown> = {}
                fire(r, [...kv!.keys()])
                return r
              },
              getAll: () => {
                const r: Record<string, unknown> = {}
                fire(r, [...kv!.values()])
                return r
              },
              put: (v: string, k: string) => {
                const r: Record<string, unknown> = {}
                kv!.set(k, v)
                fire(r, k)
                return r
              },
              delete: (k: string) => {
                const r: Record<string, unknown> = {}
                kv!.delete(k)
                fire(r, undefined)
                return r
              },
            }),
          }),
          close: onClose,
        }
        req['result'] = db
        if (isNew) (req['onupgradeneeded'] as (() => void) | undefined)?.()
        ;(req['onsuccess'] as (() => void) | undefined)?.()
      })
      return req as unknown as IDBOpenDBRequest
    },
  } as unknown as IDBFactory
}

function makeFakeBrowserEnv(
  envKind: WebClientHistory['envKind'],
  navigatorOnline: boolean,
  onBeacon: (url: string, data: Blob | string | Uint8Array) => void,
  onFetch: (url: string, keepalive: boolean | undefined) => Promise<void> | void,
  onIdbClose: () => void,
): {
  env: BrowserRuntimeEnv
  lsMap: Map<string, string>
  emitWin: (type: string, ev?: unknown) => void
  listenerCount: () => number
} {
  const winMap = new Map<string, Set<(ev?: unknown) => void>>()
  const docMap = new Map<string, Set<(ev?: unknown) => void>>()
  const count = (): number => {
    let n = 0
    for (const s of winMap.values()) n += s.size
    for (const s of docMap.values()) n += s.size
    return n
  }
  const emitWin = (type: string, ev?: unknown): void => {
    for (const fn of [...(winMap.get(type) ?? [])]) fn(ev)
  }
  const fetch = async (url: string, init?: { keepalive?: boolean }) => {
    await onFetch(url, init?.keepalive)
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: async () => '{"flags":{}}',
      json: async () => ({ flags: {} }),
    }
  }
  const { ls, map: lsMap } = makeMemoryLs()
  if (envKind === 'ssr') {
    return { env: { fetch, navigator: { onLine: navigatorOnline } }, lsMap, emitWin, listenerCount: count }
  }
  const winObj = {
    innerWidth: 1024,
    innerHeight: 768,
    location: { href: 'https://app.test/home?utm_source=web', pathname: '/home', host: 'app.test' },
    screen: { width: 1920, height: 1080 },
    localStorage: ls,
    indexedDB: envKind === 'browser-idb' ? makeFakeIdb(onIdbClose) : undefined,
    addEventListener(t: string, fn: (ev?: unknown) => void) {
      let s = winMap.get(t)
      if (!s) winMap.set(t, (s = new Set()))
      s.add(fn)
    },
    removeEventListener(t: string, fn: (ev?: unknown) => void) {
      winMap.get(t)?.delete(fn)
    },
  }
  if (envKind === 'partial-win-only') {
    return {
      env: { window: winObj, fetch, navigator: { onLine: navigatorOnline } },
      lsMap,
      emitWin,
      listenerCount: count,
    }
  }
  const env: BrowserRuntimeEnv = {
    window: winObj,
    document: {
      referrer: 'https://ref.test/p',
      visibilityState: 'visible',
      addEventListener(t, fn) {
        let s = docMap.get(t)
        if (!s) docMap.set(t, (s = new Set()))
        s.add(fn)
      },
      removeEventListener(t, fn) {
        docMap.get(t)?.delete(fn)
      },
    },
    navigator: {
      userAgent: 'TestUA/1.0',
      onLine: navigatorOnline,
      sendBeacon: (url, data) => {
        onBeacon(url, data)
        return true
      },
    },
    fetch,
  }
  return { env, lsMap, emitWin, listenerCount: count }
}

oracleProperty({
  id: 'web-client-lifecycle-ssr-lazy-replay-and-reset',
  owns: ['src/web-client.ts', 'src/singleton.ts'],
  law: {
    statement:
      'RatataWebClient faithfully enforces browser/SSR initialization, IDB/LS/memory persistence wiring, contextProvider merging, reserved property stripping, lifecycle pagehide/online/offline hooks, lazy replay loading with concurrent dedup and stop/shutdown generation fencing (both before and during super.startReplay), error reporting, reset(stopReplay), flush, and full resource teardown on re-init and shutdown.',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/web-client.ts',
    limits: 'Uses injected BrowserRuntimeEnv, FakeClock, SeededRng, and deterministic replayLoader.',
  },
  histories: {
    arbitrary: webClientHistoryArb,
    runs: 12,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'ssr-replay-unavailable',
      'browser-auto-pageview',
      'idb-storage-wired',
      'replay-lazy-loaded-once',
      'replay-already-active-noop',
      'replay-loader-error-caught',
      'replay-stop-mid-load-fenced',
      'replay-stop-mid-start-shutdown',
      'reset-flushes-replay',
      'reset-stops-replay',
      'reserved-spoof-blocked',
      'lifecycle-pagehide-flushed',
      'lifecycle-net-toggled',
      'reinit-tears-down-prior',
      'shutdown-detaches-listeners',
      'throwing-idb-getter-safe',
      'shutdown-reinit-race-safe',
      'replay-start-races-hardened',
    ],
    constructed: [
      {
        name: 'ssr-never-loads-replay',
        enters: ['ssr-replay-unavailable', 'reserved-spoof-blocked', 'shutdown-detaches-listeners'],
        build: () => ({
          envKind: 'ssr' as const,
          capturePageview: true,
          persistence: 'memory' as const,
          navigatorOnline: false,
          actions: [
            { kind: 'capture' as const, spoofReserved: true },
            { kind: 'startReplay' as const, mode: 'ok' as const },
            { kind: 'stopReplay' as const },
            { kind: 'shutdown' as const, flush: false },
          ],
        }),
      },
      {
        name: 'browser-idb-full-lifecycle-and-reinit',
        enters: [
          'browser-auto-pageview',
          'idb-storage-wired',
          'reserved-spoof-blocked',
          'replay-lazy-loaded-once',
          'replay-already-active-noop',
          'reset-flushes-replay',
          'reset-stops-replay',
          'lifecycle-pagehide-flushed',
          'lifecycle-net-toggled',
          'reinit-tears-down-prior',
          'replay-stop-mid-load-fenced',
          'shutdown-detaches-listeners',
          'throwing-idb-getter-safe',
          'shutdown-reinit-race-safe',
          'replay-start-races-hardened',
        ],
        build: () => ({
          envKind: 'browser-idb' as const,
          capturePageview: true,
          persistence: 'storage' as const,
          navigatorOnline: true,
          actions: [
            { kind: 'capture' as const, spoofReserved: true },
            { kind: 'setOnline' as const, online: false },
            { kind: 'startReplay' as const, mode: 'concurrent' as const },
            { kind: 'startReplay' as const, mode: 'ok' as const },
            { kind: 'netEvent' as const, online: true },
            { kind: 'flush' as const },
            { kind: 'reset' as const, stopReplay: false },
            { kind: 'pagehide' as const, persisted: false },
            { kind: 'reset' as const, stopReplay: true },
            { kind: 'startReplay' as const, mode: 'ok' as const },
            { kind: 'reinit' as const },
            { kind: 'shutdown' as const, flush: true },
          ],
        }),
      },
      {
        name: 'browser-replay-loader-failure-and-mid-start-stop',
        enters: [
          'replay-loader-error-caught',
          'replay-stop-mid-load-fenced',
          'replay-stop-mid-start-shutdown',
          'shutdown-detaches-listeners',
        ],
        build: () => ({
          envKind: 'browser-ls' as const,
          capturePageview: false,
          persistence: 'storage' as const,
          navigatorOnline: true,
          actions: [
            { kind: 'startReplay' as const, mode: 'fail' as const },
            { kind: 'startReplay' as const, mode: 'stop-mid-start' as const },
            { kind: 'stopReplay' as const },
            { kind: 'shutdown' as const, flush: false },
          ],
        }),
      },
      {
        name: 'partial-window-only-is-not-browser',
        enters: ['ssr-replay-unavailable', 'shutdown-detaches-listeners'],
        build: () => ({
          envKind: 'partial-win-only' as const,
          capturePageview: true,
          persistence: 'storage' as const,
          navigatorOnline: true,
          actions: [
            { kind: 'startReplay' as const, mode: 'ok' as const },
            { kind: 'shutdown' as const, flush: false },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    const isBrowser = h.envKind === 'browser-ls' || h.envKind === 'browser-idb'
    return {
      initialPageviewExpected: isBrowser && h.capturePageview,
      storageTierExpected:
        h.persistence === 'memory'
          ? 'memory'
          : h.envKind === 'browser-idb'
            ? 'indexeddb'
            : h.envKind === 'browser-ls' || h.envKind === 'partial-win-only'
              ? 'localstorage'
              : 'memory',
      ssrNeverLoadsReplay: !isBrowser,
    }
  },
  driver: async (h, observe) => {
    try {
      const isBrowser = h.envKind === 'browser-ls' || h.envKind === 'browser-idb'
      const clock = new FakeClock(1_700_000_000_000)
      const rng = new SeededRng(42)
      const beacons: Array<{ url: string; data: Blob | string | Uint8Array }> = []
      const fetchCalls: Array<{ url: string; keepalive: boolean | undefined }> = []
      const errors: RatataSdkError[] = []
      let idbCloseCount = 0
      let loaderCalls = 0
      let controllerCreates = 0
      let loaderFailNext = false
      let deferLoad = false
      const deferredReleases: Array<() => void> = []
      let delayHandleStart = false
      let releaseHandleStart: (() => void) | undefined
      let replayFlushBeforeResetCount = 0
      let replayUpdateCtxCount = 0
      let replayShutdownCount = 0
      let replayFlushCount = 0
      const replayOnlineValues: boolean[] = []
      const replayUnloadFlags: boolean[] = []
      const passedCfgs: Array<{ online: boolean; clockNow: number; storageOk: boolean }> = []
      let hookDuringFetch: (() => void) | undefined

      const { env, lsMap, emitWin, listenerCount } = makeFakeBrowserEnv(
        h.envKind,
        h.navigatorOnline,
        (url, data) => beacons.push({ url, data }),
        async (url, ka) => {
          fetchCalls.push({ url, keepalive: ka })
          if (hookDuringFetch) {
            const fn = hookDuringFetch
            hookDuringFetch = undefined
            fn()
          }
        },
        () => idbCloseCount++,
      )

      const makeReplayMod = (): WebReplayModule => ({
        createWebReplayController: (deps) => {
          controllerCreates++
          passedCfgs.push({
            online: Boolean(deps.online),
            clockNow: typeof deps.clock?.now === 'function' ? deps.clock.now() : -1,
            storageOk: deps.persistence === 'memory' ? deps.storage === undefined : deps.storage !== undefined,
          })
          let active = false
          let status: ReplayStatus = { state: 'idle', active: false }
          const handle: WebReplayHandle = {
            async start(_ctx: ReplaySessionContext) {
              if (delayHandleStart) {
                await new Promise<void>((res) => {
                  releaseHandleStart = res
                })
              }
              active = true
              status = { state: 'active', active: true }
            },
            stop() {
              active = false
              status = { state: 'stopped', active: false }
            },
            isActive: () => active,
            getStatus: () => status,
            flushBeforeIdentityReset() {
              replayFlushBeforeResetCount++
            },
            updateSessionContext() {
              replayUpdateCtxCount++
            },
            async flush() {
              replayFlushCount++
            },
            setOnline(on: boolean) {
              replayOnlineValues.push(on)
            },
            flushSyncForUnload(o) {
              replayUnloadFlags.push(o.isFinal)
              return [new Uint8Array(80)]
            },
            async shutdown() {
              active = false
              status = { state: 'stopped', active: false }
              replayShutdownCount++
            },
          }
          return handle
        },
      })

      // 1. Uninitialized RatataWebClient guarantees + default clock + minimal env (no navigator, ls-only no window)
      const uninit = new RatataWebClient()
      const uninitIdleOk =
        !uninit.isInitialized() &&
        uninit.getReplayStatus().state === 'idle' &&
        uninit.getReplayStatus().active === false &&
        uninit.getStorageTier() === 'memory'
      uninit.setOnline(false)
      uninit.flushOnUnload({ isFinal: true })
      const uninitStartP = uninit.startReplay()
      const uninitStartIsPromise = uninitStartP instanceof Promise
      await uninitStartP

      const { ls: directLs, map: directLsMap } = makeMemoryLs()
      const seedClient = createRatataWebClient('rat_pk_ls_only', {
        browserEnv: { localStorage: directLs },
        storagePrefix: 'custom_pfx',
        online: false,
        capturePageview: false,
        flushIntervalMs: 0,
      })
      await seedClient.ready()
      seedClient.capture('preseeded_custom_pfx')
      await seedClient.shutdown()

      const lsNoWinClient = new RatataWebClient()
      const lsNoWinRet = lsNoWinClient.init('rat_pk_ls_only', {
        browserEnv: { localStorage: directLs },
        storagePrefix: 'custom_pfx',
        capturePageview: false,
        flushIntervalMs: 0,
      })
      await lsNoWinClient.ready()
      const lsNoWinOk =
        lsNoWinRet === lsNoWinClient &&
        lsNoWinClient.getStorageTier() === 'localstorage' &&
        lsNoWinClient.peekPendingEvents().some((e) => e.event.event === 'preseeded_custom_pfx') &&
        [...directLsMap.keys()].some((k) => k.startsWith('custom_pfx:rat_pk_ls_only:'))
      await lsNoWinClient.shutdown()

      // Default clock (omitted clock option) passes live working clock into replayLoader
      let defaultClockNow = -1
      const defClockClient = createRatataWebClient('rat_pk_def_clk', {
        browserEnv: env,
        persistence: 'memory',
        capturePageview: false,
        replayLoader: async () => ({
          createWebReplayController: (deps) => {
            defaultClockNow = typeof deps.clock?.now === 'function' ? deps.clock.now() : -1
            return makeReplayMod().createWebReplayController(deps)
          },
        }),
      })
      await defClockClient.ready()
      if (isBrowser) await defClockClient.startReplay()
      const defaultClockOk = !isBrowser || defaultClockNow > 0
      await defClockClient.shutdown()

      // 2. Main client
      const initConfig = {
        host: 'https://ingest.test',
        browserEnv: env,
        clock,
        rng,
        persistence: h.persistence,
        capturePageview: h.capturePageview,
        flushAt: 50,
        flushIntervalMs: 0,
        contextProvider: () => ({ custom_ctx: 'yes' }),
        onError: (e: RatataSdkError) => errors.push(e),
        replayLoader: async () => {
          loaderCalls++
          if (deferLoad) {
            await new Promise<void>((res) => {
              deferredReleases.push(res)
            })
          }
          if (loaderFailNext) throw new Error('chunk_load_failed')
          return makeReplayMod()
        },
      }
      const client = createRatataWebClient('rat_pk_web_1', initConfig)
      await client.ready()

      const initialEvents = client.peekPendingEvents()
      const initialPageviewExpected = initialEvents.some((e) => e.event.event === '$pageview')
      if (initialPageviewExpected) observe('reach', 'browser-auto-pageview')
      const initialTier = client.getStorageTier()
      if (initialTier === 'indexeddb') observe('reach', 'idb-storage-wired')

      // Check localStorage prefix uses default 'ratata:' when storage tier is localstorage
      let lsPrefixOk = true
      if (initialTier === 'localstorage') {
        client.capture('prefix_check')
        lsPrefixOk = [...lsMap.keys()].some((k) => k.startsWith('ratata:rat_pk_web_1:'))
      }

      // Check initial navigator.onLine
      let onlineRespected = true
      if (!h.navigatorOnline) {
        const beforeFetch = fetchCalls.length
        client.capture('offline_probe')
        await client.flush()
        if (fetchCalls.length !== beforeFetch) onlineRespected = false
      }

      let spoofBlocked = true
      let contextMergedOk = true
      let statusContractsOk = true
      let flushContractOk = true
      let unloadContractOk = true
      let reinitContractOk = true
      let onlineForwardOk = true
      let shutdownContractOk = true
      let blankInitPreservesStateOk = true
      let curOnline = h.navigatorOnline
      let curApiKey = 'rat_pk_web_1'
      let pageleaveSentSinceInit = false

      for (const a of h.actions) {
        if (a.kind === 'capture') {
          const beforeSession = client.getSessionId()
          const ev = client.capture(
            'btn_click',
            a.spoofReserved
              ? { $session_id: 'fake-sess', $window_id: 'fake-win', $device_id: 'fake-dev', ok: true }
              : { ok: true },
          )
          if (client.isInitialized()) {
            if (!ev) contextMergedOk = false
            else {
              if (
                ev.properties['$lib'] !== '@ratata/web' ||
                ev.properties['custom_ctx'] !== 'yes' ||
                ev.properties['ok'] !== true
              ) {
                contextMergedOk = false
              }
              if (a.spoofReserved) {
                if (ev.properties['$session_id'] !== beforeSession) spoofBlocked = false
                else observe('reach', 'reserved-spoof-blocked')
              }
            }
          }
        } else if (a.kind === 'startReplay') {
          if (a.mode === 'fail') {
            loaderFailNext = true
            const errBefore = errors.length
            const p = client.startReplay()
            if (!(p instanceof Promise)) statusContractsOk = false
            await p
            loaderFailNext = false
            if (isBrowser && client.isInitialized()) {
              const st = client.getReplayStatus()
              if (st.state === 'error' && st.active === false && st.reason === 'replay_error') {
                const newErr = errors.slice(errBefore).find((e) => e.code === 'replay_error')
                if (newErr && newErr.message === 'replay_error' && newErr.cause instanceof Error) {
                  observe('reach', 'replay-loader-error-caught')
                } else {
                  statusContractsOk = false
                }
              } else if (!client.isReplayActive()) {
                statusContractsOk = false
              }
            }
          } else if (a.mode === 'stop-mid-start') {
            if (isBrowser && client.isInitialized() && !client.isReplayActive()) {
              delayHandleStart = true
              const sdBefore = replayShutdownCount
              const p = client.startReplay()
              for (let k = 0; k < 6; k++) await Promise.resolve()
              await client.stopReplay()
              delayHandleStart = false
              releaseHandleStart?.()
              await p
              if (
                replayShutdownCount > sdBefore &&
                !client.isReplayActive() &&
                client.getReplayStatus().state === 'stopped'
              ) {
                observe('reach', 'replay-stop-mid-start-shutdown')
              } else {
                statusContractsOk = false
              }
            }
          } else if (a.mode === 'concurrent') {
            const callsBefore = loaderCalls
            const cfgsBefore = passedCfgs.length
            const wasActive = client.isReplayActive()
            const p1 = client.startReplay()
            const p2 = client.startReplay()
            if (!(p1 instanceof Promise) || !(p2 instanceof Promise)) statusContractsOk = false
            await Promise.all([p1, p2])
            if (isBrowser && client.isInitialized()) {
              const st = client.getReplayStatus()
              if (st.state !== 'active' || st.active !== true) statusContractsOk = false
              if (!wasActive) {
                if (loaderCalls - callsBefore !== 1) statusContractsOk = false
                else observe('reach', 'replay-lazy-loaded-once')
                if (passedCfgs[cfgsBefore]?.online !== curOnline) onlineForwardOk = false
              } else if (loaderCalls !== callsBefore) {
                statusContractsOk = false
              }
            }
          } else {
            const callsBefore = loaderCalls
            const createsBefore = controllerCreates
            const wasActive = client.isReplayActive()
            const p = client.startReplay()
            if (!(p instanceof Promise)) statusContractsOk = false
            await p
            if (!isBrowser && client.isInitialized()) {
              const st = client.getReplayStatus()
              if (st.state === 'unavailable' && st.active === false && st.reason === 'non_browser_environment' && loaderCalls === callsBefore) {
                observe('reach', 'ssr-replay-unavailable')
              } else {
                statusContractsOk = false
              }
            } else if (isBrowser && client.isInitialized()) {
              const st = client.getReplayStatus()
              if (st.state !== 'active' || st.active !== true) statusContractsOk = false
              if (wasActive) {
                if (loaderCalls === callsBefore && controllerCreates === createsBefore) {
                  observe('reach', 'replay-already-active-noop')
                } else {
                  statusContractsOk = false
                }
              }
            }
          }
        } else if (a.kind === 'stopReplay') {
          const wasActive = client.isReplayActive()
          const wasUnavailable = client.getReplayStatus().state === 'unavailable'
          const sdBefore = replayShutdownCount
          await client.stopReplay()
          const st = client.getReplayStatus()
          if (wasActive && replayShutdownCount !== sdBefore + 1) statusContractsOk = false
          if (wasUnavailable && (st.state !== 'unavailable' || st.active !== false)) statusContractsOk = false
          if (!wasUnavailable && (st.state !== 'stopped' || st.active !== false)) statusContractsOk = false
        } else if (a.kind === 'reset') {
          const wasActive = client.isReplayActive()
          const flushBefore = replayFlushBeforeResetCount
          const updateCtxBefore = replayUpdateCtxCount
          const sdBefore = replayShutdownCount
          const oldDistinct = client.getDistinctId()
          await client.reset(a.stopReplay ? { stopReplay: true } : undefined)
          if (client.isInitialized() && client.getDistinctId() === oldDistinct) statusContractsOk = false
          if (wasActive && !a.stopReplay && replayFlushBeforeResetCount > flushBefore) {
            observe('reach', 'reset-flushes-replay')
          }
          if (wasActive && a.stopReplay) {
            if (
              !client.isReplayActive() &&
              client.getReplayStatus().state === 'stopped' &&
              replayShutdownCount === sdBefore + 1 &&
              replayUpdateCtxCount === updateCtxBefore
            ) {
              observe('reach', 'reset-stops-replay')
            } else {
              statusContractsOk = false
            }
          } else if (wasActive && !a.stopReplay && !client.isReplayActive()) {
            statusContractsOk = false
          }
        } else if (a.kind === 'flush') {
          if (client.isInitialized()) {
            client.capture('flush_probe')
            const rFlushBefore = replayFlushCount
            const fetchBefore = fetchCalls.length
            const wasActive = client.isReplayActive()
            await client.flush()
            if (wasActive && replayFlushCount !== rFlushBefore + 1) flushContractOk = false
            if (curOnline) {
              if (fetchCalls.length <= fetchBefore) flushContractOk = false
              else if (fetchCalls[fetchBefore]!.keepalive !== true) flushContractOk = false
            }
          } else {
            await client.flush()
          }
        } else if (a.kind === 'setOnline') {
          const wasActive = client.isReplayActive()
          const onlineBefore = replayOnlineValues.length
          client.setOnline(a.online)
          curOnline = a.online
          if (wasActive && replayOnlineValues[onlineBefore] !== a.online) onlineForwardOk = false
          if (client.isInitialized() && !a.online) {
            const fb = fetchCalls.length
            client.capture('stay_offline_probe')
            await client.flush()
            if (fetchCalls.length !== fb) onlineForwardOk = false
          }
        } else if (a.kind === 'pagehide') {
          if (isBrowser && client.isInitialized()) {
            const beaconBefore = beacons.length
            const unloadBefore = replayUnloadFlags.length
            const wasActive = client.isReplayActive()
            client.capture('before_unload')
            emitWin('pagehide', { persisted: a.persisted })
            if (!curOnline) {
              if (
                beacons.length !== beaconBefore ||
                replayUnloadFlags.length !== unloadBefore ||
                !client.peekPendingEvents().some(({ event }) => event.event === 'before_unload')
              ) {
                unloadContractOk = false
              }
              pageleaveSentSinceInit = true
              continue
            }
            if (beacons.length > beaconBefore) {
              const sent = beacons[beaconBefore]!
              const payloadText = sent.data instanceof Blob ? await sent.data.text() : String(sent.data)
              if (
                !sent.url.includes(`/api/v1/batch?api_key=${curApiKey}`) ||
                (!pageleaveSentSinceInit && !payloadText.includes('"$pageleave"')) ||
                client.getQueueSize() !== 0
              ) {
                unloadContractOk = false
              }
              pageleaveSentSinceInit = true
              observe('reach', 'lifecycle-pagehide-flushed')
            } else {
              unloadContractOk = false
            }
            if (wasActive && replayUnloadFlags[unloadBefore] !== !a.persisted) {
              unloadContractOk = false
            }
          }
        } else if (a.kind === 'netEvent') {
          if (isBrowser && client.isInitialized()) {
            const wasActive = client.isReplayActive()
            const onlineBefore = replayOnlineValues.length
            emitWin(a.online ? 'online' : 'offline')
            curOnline = a.online
            observe('reach', 'lifecycle-net-toggled')
            if (wasActive && replayOnlineValues[onlineBefore] !== a.online) onlineForwardOk = false
          }
        } else if (a.kind === 'reinit') {
          const wasActiveBeforeBlank = client.isReplayActive()
          let threwRange = false
          try {
            client.init('   ')
          } catch (e) {
            threwRange = e instanceof RangeError
          }
          if (!threwRange || client.isReplayActive() !== wasActiveBeforeBlank) {
            blankInitPreservesStateOk = false
          }

          const wasActive = client.isReplayActive()
          const sdBefore = replayShutdownCount
          const idbBefore = idbCloseCount
          const wasIdb = client.getStorageTier() === 'indexeddb'
          const ret = client.init('rat_pk_web_2', { ...initConfig, online: true })
          curOnline = true
          curApiKey = 'rat_pk_web_2'
          pageleaveSentSinceInit = false
          await client.ready()
          if (ret !== client) reinitContractOk = false
          if (wasActive && replayShutdownCount <= sdBefore) reinitContractOk = false
          if (wasIdb && idbCloseCount <= idbBefore) reinitContractOk = false
          const reinitSt = client.getReplayStatus()
          if (reinitSt.state !== 'idle' || reinitSt.active !== false) reinitContractOk = false
          observe('reach', 'reinit-tears-down-prior')
        } else if (a.kind === 'shutdown') {
          const wasActive = client.isReplayActive()
          const sdBefore = replayShutdownCount
          const wasIdb = client.getStorageTier() === 'indexeddb'
          const idbBefore = idbCloseCount
          const beaconsBeforeShutdown = beacons.length
          if (a.flush && isBrowser && client.isInitialized() && curOnline) {
            client.capture('flush_on_shutdown_probe')
            hookDuringFetch = () => emitWin('pagehide', { persisted: false })
          }
          await client.shutdown({ flush: a.flush })
          if (beacons.length !== beaconsBeforeShutdown) shutdownContractOk = false
          if (client.isInitialized()) shutdownContractOk = false
          if (client.getReplayStatus().state !== 'stopped' || client.getReplayStatus().active !== false) {
            shutdownContractOk = false
          }
          if (wasActive && replayShutdownCount <= sdBefore) shutdownContractOk = false
          if (wasIdb && idbCloseCount <= idbBefore) shutdownContractOk = false
          if (listenerCount() === 0) observe('reach', 'shutdown-detaches-listeners')
          else shutdownContractOk = false
        }
      }

      // Explicitly verify stopReplay fencing during async lazy loader (stale gen must neither construct controller nor clear newer #if)
      if (isBrowser) {
        const raceClient = createRatataWebClient('rat_pk_race', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          onError: (e) => errors.push(e),
          replayLoader: async () => {
            loaderCalls++
            if (deferLoad) {
              await new Promise<void>((res) => {
                deferredReleases.push(res)
              })
            }
            if (loaderFailNext) throw new Error('late_fail')
            return makeReplayMod()
          },
        })
        await raceClient.ready()
        deferLoad = true
        const createsBeforeStale = controllerCreates
        const pStale = raceClient.startReplay()
        await raceClient.stopReplay()
        // Start a NEW generation pNew while pStale is still suspended
        const callsBeforeNew = loaderCalls
        const pNew = raceClient.startReplay()
        // Resolve pStale first — it must NOT construct a controller and must NOT clear #if of pNew!
        deferredReleases.shift()?.()
        await pStale
        const pNewDup = raceClient.startReplay()
        const staleDidNotCreate = controllerCreates === createsBeforeStale
        const staleDidNotClearNewIf = loaderCalls === callsBeforeNew + 1 && pNew === pNewDup
        // Resolve pNew now
        deferredReleases.shift()?.()
        await pNew
        await raceClient.stopReplay()

        // Also test late failure fenced by stopReplay
        const errBeforeLateFail = errors.length
        loaderFailNext = true
        const pFail = raceClient.startReplay()
        await raceClient.stopReplay()
        deferredReleases.shift()?.()
        await pFail
        loaderFailNext = false
        deferLoad = false

        if (staleDidNotCreate && staleDidNotClearNewIf && !raceClient.isReplayActive() && errors.length === errBeforeLateFail) {
          observe('reach', 'replay-stop-mid-load-fenced')
        } else {
          statusContractsOk = false
        }
        await raceClient.shutdown()

        // CHAL1-HIGH-01: Throwing indexedDB & localStorage getters must NOT crash init()
        const { ls: fallbackLs } = makeMemoryLs()
        const throwIdbWin: Record<string, unknown> = {
          addEventListener: () => {},
          removeEventListener: () => {},
          localStorage: fallbackLs,
        }
        Object.defineProperty(throwIdbWin, 'indexedDB', {
          get() {
            throw Object.assign(new Error('blocked'), { name: 'SecurityError' })
          },
        })
        const throwBothWin: Record<string, unknown> = {
          addEventListener: () => {},
          removeEventListener: () => {},
        }
        Object.defineProperty(throwBothWin, 'indexedDB', {
          get() {
            throw new Error('idb_sec')
          },
        })
        Object.defineProperty(throwBothWin, 'localStorage', {
          get() {
            throw new Error('ls_sec')
          },
        })
        const cThrowIdb = createRatataWebClient('rat_pk_throw_idb', {
          browserEnv: { window: throwIdbWin as never },
          clock,
          rng,
          online: false,
          sdkName: 'custom-web-lib',
          flushIntervalMs: 0,
        })
        await cThrowIdb.ready()
        const customLibEv = cThrowIdb.capture('custom_lib_check')
        const cThrowBoth = createRatataWebClient('rat_pk_throw_both', {
          browserEnv: { window: throwBothWin as never },
          clock,
          rng,
          online: false,
          flushIntervalMs: 0,
        })
        await cThrowBoth.ready()
        const throwingGettersOk =
          cThrowIdb.getStorageTier() === 'localstorage' &&
          customLibEv?.properties['$lib'] === 'custom-web-lib' &&
          cThrowBoth.getStorageTier() === 'memory'
        await cThrowIdb.shutdown()
        await cThrowBoth.shutdown()
        if (throwingGettersOk) observe('reach', 'throwing-idb-getter-safe')
        else statusContractsOk = false

        // CHAL1-HIGH-05 & M3-REV1-06: shutdown({ flush: true }) racing immediate init() + startReplay()
        let releaseSlowFlush!: () => void
        let slowFlushOnce = true
        let raceIdbCloses = 0
        const raceEnv = makeFakeBrowserEnv(
          'browser-idb',
          true,
          () => {},
          async () => {
            if (slowFlushOnce) {
              slowFlushOnce = false
              await new Promise<void>((res) => {
                releaseSlowFlush = res
              })
            }
          },
          () => raceIdbCloses++,
        )
        let pendingLoaderDuringShutCreated = 0
        const shutRaceClient = createRatataWebClient('rat_pk_shut_1', {
          browserEnv: raceEnv.env,
          clock,
          rng,
          capturePageview: false,
          flushIntervalMs: 0,
          replayLoader: async () => {
            await Promise.resolve()
            return makeReplayMod()
          },
        })
        await shutRaceClient.ready()
        shutRaceClient.capture('in_flight_before_shut')
        // CHAL1-MED-05a: pending replayLoader() must be cancelled by shutdown({ flush: true })
        const createsBeforeShut = controllerCreates
        const pLoadBeforeShut = shutRaceClient.startReplay()
        const shutP = shutRaceClient.shutdown({ flush: true })
        await pLoadBeforeShut
        pendingLoaderDuringShutCreated = controllerCreates - createsBeforeShut
        // Immediately re-init while old shutdown's flush is still suspended!
        const closesBeforeReinit = raceIdbCloses
        shutRaceClient.init('rat_pk_shut_2', {
          browserEnv: raceEnv.env,
          clock,
          rng,
          capturePageview: false,
          flushIntervalMs: 0,
          replayLoader: async () => makeReplayMod(),
        })
        await shutRaceClient.ready()
        const closesAfterReinit = raceIdbCloses
        // Settle old shutdown BEFORE calling startReplay so M164 (#ch cleared) and M171 (#st='stopped') are directly observed!
        releaseSlowFlush()
        await shutP
        const statusAfterOldShut = shutRaceClient.getReplayStatus().state
        const tierAfterOldShut = shutRaceClient.getStorageTier()
        await shutRaceClient.startReplay()
        const shutReinitOk =
          pendingLoaderDuringShutCreated === 0 &&
          statusAfterOldShut === 'idle' &&
          tierAfterOldShut === 'indexeddb' &&
          shutRaceClient.isInitialized() &&
          shutRaceClient.isReplayActive() &&
          shutRaceClient.getReplayStatus().state === 'active' &&
          raceEnv.listenerCount() > 0 &&
          closesAfterReinit > closesBeforeReinit &&
          raceIdbCloses === closesAfterReinit
        await shutRaceClient.shutdown()
        if (shutReinitOk) observe('reach', 'shutdown-reinit-race-safe')
        else statusContractsOk = false

        // Kill M88 (reset without stopReplay while replay idle must preserve 'idle') and M146 (finally clears #if after successful startReplay)
        let lastCreatedHandle: WebReplayHandle | undefined
        const idleResetClient = createRatataWebClient('rat_pk_idle_rst', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: (deps) => {
              lastCreatedHandle = makeReplayMod().createWebReplayController(deps)
              return lastCreatedHandle
            },
          }),
        })
        await idleResetClient.ready()
        await idleResetClient.reset()
        const idlePreservedOnReset = idleResetClient.getReplayStatus().state === 'idle'
        await idleResetClient.startReplay()
        // Externally stop handle without calling client.stopReplay() so #if is only cleared by startReplay()'s finally!
        lastCreatedHandle!.stop()
        const createsBeforeRestart = controllerCreates
        await idleResetClient.startReplay()
        const finallyClearedIfOk =
          controllerCreates === createsBeforeRestart + 1 && idleResetClient.isReplayActive()
        await idleResetClient.shutdown()
        if (!idlePreservedOnReset || !finallyClearedIfOk) statusContractsOk = false

        // CHAL1-HIGH-04 (reset cancelling microtask loader) + CHAL1-MED-05b (re-entrant startReplay in onError)
        // + CHAL1-MED-05c (controller.start() throw + rejecting h.shutdown()) + CHAL1-MED-05d (slow stopReplay vs concurrent startReplay)
        let attemptsB = 0
        let retryPromiseB: Promise<void> | undefined
        const retryOnErrClient = createRatataWebClient('rat_pk_retry_err', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          flushIntervalMs: 0,
          onError: (e) => {
            if (e.code === 'replay_error' && attemptsB === 1) {
              retryPromiseB = retryOnErrClient.startReplay()
            }
          },
          replayLoader: async () => {
            attemptsB++
            if (attemptsB === 1) throw new Error('first_load_fail')
            return makeReplayMod()
          },
        })
        await retryOnErrClient.ready()
        await retryOnErrClient.startReplay()
        await retryPromiseB
        const retryInOnErrorOk = attemptsB === 2 && retryOnErrClient.isReplayActive()
        await retryOnErrClient.shutdown()

        // CHAL1-MED-05c: controller.start() throws (caught by RatataClient.#runReplay -> !h.isActive()) + h.shutdown() rejects
        let badStartShutdowns = 0
        let failStartOnce = true
        const badStartClient = createRatataWebClient('rat_pk_bad_start', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: (deps) => {
              if (!failStartOnce) return makeReplayMod().createWebReplayController(deps)
              failStartOnce = false
              return {
                async start() {
                  throw new Error('rrweb_start_boom')
                },
                stop() {},
                isActive: () => false,
                getStatus: () => ({ state: 'idle', active: false }),
                flushBeforeIdentityReset() {},
                updateSessionContext() {},
                async flush() {},
                setOnline() {},
                flushSyncForUnload: () => [],
                async shutdown() {
                  badStartShutdowns++
                  throw new Error('shutdown_boom_swallowed')
                },
              }
            },
          }),
        })
        await badStartClient.ready()
        await badStartClient.startReplay()
        const badStartStatus = badStartClient.getReplayStatus()
        // Subsequent startReplay must cleanly retry & succeed!
        await badStartClient.startReplay()
        const badStartRecoveredOk =
          badStartShutdowns === 1 &&
          badStartStatus.state === 'error' &&
          badStartStatus.reason === 'replay_error' &&
          badStartClient.isReplayActive()
        await badStartClient.shutdown()

        // CHAL1-MED-05d (slow stopReplay vs concurrent startReplay) + CHAL1-HIGH-04 (reset cancels pending loader)
        let releaseSlowStop!: () => void
        let slowStopOnce = true
        let loaderCountD = 0
        const slowStopClient = createRatataWebClient('rat_pk_slow_stop', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          flushIntervalMs: 0,
          replayLoader: async () => {
            loaderCountD++
            await Promise.resolve()
            const base = makeReplayMod()
            return {
              createWebReplayController: (deps) => {
                const h = base.createWebReplayController(deps)
                if (!slowStopOnce) return h
                slowStopOnce = false
                return {
                  ...h,
                  async shutdown() {
                    await new Promise<void>((res) => {
                      releaseSlowStop = res
                    })
                    await h.shutdown()
                  },
                }
              },
            }
          },
        })
        await slowStopClient.ready()
        await slowStopClient.startReplay()
        const stopP = slowStopClient.stopReplay()
        const restartP = slowStopClient.startReplay()
        releaseSlowStop()
        await stopP
        const stMidRestart = slowStopClient.getReplayStatus().state
        await restartP
        const slowStopDidNotClobber =
          (stMidRestart === 'starting' || stMidRestart === 'active') && slowStopClient.isReplayActive()
        await slowStopClient.stopReplay()
        // CHAL1-HIGH-04: reset({ stopReplay: true }) cancels pending microtask replayLoader synchronously
        const createsBeforeResetLoad = controllerCreates
        const pLoadBeforeReset = slowStopClient.startReplay()
        const didBeforeReset = slowStopClient.getDistinctId()
        const resetP = slowStopClient.reset({ stopReplay: true })
        const didRotatedSync = slowStopClient.getDistinctId() !== didBeforeReset
        await Promise.all([pLoadBeforeReset, resetP])
        const resetCancelledLoaderOk =
          didRotatedSync &&
          controllerCreates === createsBeforeResetLoad &&
          !slowStopClient.isReplayActive() &&
          slowStopClient.getReplayStatus().state === 'stopped'
        await slowStopClient.shutdown()

        if (retryInOnErrorOk && badStartRecoveredOk && slowStopDidNotClobber && resetCancelledLoaderOk && loaderCountD >= 3) {
          observe('reach', 'replay-start-races-hardened')
        } else {
          statusContractsOk = false
        }
      }

      // SSR reset({ stopReplay: true }) must preserve 'unavailable' status
      if (!isBrowser) {
        const ssrResetClient = createRatataWebClient('rat_pk_ssr_rst', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          flushIntervalMs: 0,
        })
        await ssrResetClient.ready()
        await ssrResetClient.startReplay()
        await ssrResetClient.reset({ stopReplay: true })
        if (ssrResetClient.getReplayStatus().state !== 'unavailable') statusContractsOk = false
        await ssrResetClient.shutdown()
      }

      // Wave 3 regressions: CHAL1-W2-HIGH-01 (strict WebIDL Window), MED-03 (status='error' before onError + re-entrant startReplay), MED-01/02 (throwing/rejecting shutdown), HIGH-02/LOW-03 (flush skips detached replay)
      let wave3WebClientOk = true
      if (isBrowser) {
        // 1. Strict WebIDL Window: non-enumerable AbortController & Math, prototype crypto getter, receiver-checked fetch/setTimeout/clearTimeout
        let idlFetchOk = false
        let idlSignalOk = false
        let idlCryptoUsed = false
        let idlTimersOk = true
        let idlTimerSeq = 1
        const winProto = {}
        Object.defineProperty(winProto, 'crypto', {
          get(this: unknown) {
            if (this !== strictWin) throw new TypeError('Illegal invocation')
            return {
              getRandomValues(arr: Uint8Array) {
                idlCryptoUsed = true
                arr.fill(7)
                return arr
              },
            }
          },
          configurable: true,
        })
        const strictWin = Object.create(winProto) as Record<string, unknown>
        strictWin['window'] = strictWin
        strictWin['document'] = env.document
        strictWin['navigator'] = { onLine: true, userAgent: 'StrictUA' }
        strictWin['addEventListener'] = () => {}
        strictWin['removeEventListener'] = () => {}
        strictWin['fetch'] = async function (this: unknown, _url: string, init: { signal?: unknown }) {
          idlFetchOk = this === strictWin
          idlSignalOk = init.signal !== undefined
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        }
        strictWin['setTimeout'] = function (this: unknown) {
          if (this !== strictWin) idlTimersOk = false
          return idlTimerSeq++
        }
        strictWin['clearTimeout'] = function (this: unknown) {
          if (this !== strictWin) idlTimersOk = false
        }
        Object.defineProperty(strictWin, 'AbortController', {
          value: class {
            readonly signal = { aborted: false }
            abort(): void {}
          },
          enumerable: false,
          configurable: true,
        })
        Object.defineProperty(strictWin, 'Math', {
          value: { random: () => 0.42 },
          enumerable: false,
          configurable: true,
        })
        const idlClient = createRatataWebClient('rat_pk_idl', {
          browserEnv: strictWin as unknown as BrowserRuntimeEnv,
          persistence: 'memory',
          capturePageview: false,
          flushIntervalMs: 1_000,
          requestTimeoutMs: 500,
          preloadFeatureFlags: false,
        })
        await idlClient.ready()
        idlClient.capture('idl_ev')
        await idlClient.flush()
        await idlClient.shutdown()

        // 1b. Kill ?? -> && on AbortController/crypto/Math (env-only with empty window + win-only with Math.random fallback)
        let envOnlySigOk = false
        let envOnlyCryptoUsed = false
        let envOnlyMathUsed = false
        const envOnlyClient = createRatataWebClient('rat_pk_eo', {
          browserEnv: {
            window: { addEventListener: () => {}, removeEventListener: () => {} },
            document: env.document,
            AbortController: class {
              readonly signal = { aborted: false }
              abort(): void {}
            },
            crypto: {
              getRandomValues(a: Uint8Array) {
                envOnlyCryptoUsed = true
                a.fill(3)
                return a
              },
            },
            fetch: async (_u: string, init: { signal?: unknown }) => {
              envOnlySigOk = init.signal !== undefined
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          } as unknown as BrowserRuntimeEnv,
          clock,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          requestTimeoutMs: 500,
          preloadFeatureFlags: false,
        })
        await envOnlyClient.ready()
        envOnlyClient.capture('eo_ev')
        await envOnlyClient.flush()
        await envOnlyClient.shutdown()

        const envMathClient = createRatataWebClient('rat_pk_em', {
          browserEnv: {
            window: { addEventListener: () => {}, removeEventListener: () => {} },
            document: env.document,
            Math: {
              random: () => {
                envOnlyMathUsed = true
                return 0.5
              },
            },
          } as unknown as BrowserRuntimeEnv,
          clock,
          online: false,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
        })
        await envMathClient.ready()
        await envMathClient.shutdown()

        let winMathUsed = false
        let winOnlySigOk = false
        const winOnlyClient = createRatataWebClient('rat_pk_wo', {
          browserEnv: {
            window: {
              addEventListener: () => {},
              removeEventListener: () => {},
              AbortController: class {
                readonly signal = { aborted: false }
                abort(): void {}
              },
              Math: {
                random: () => {
                  winMathUsed = true
                  return 0.25
                },
              },
            },
            document: env.document,
            fetch: async (_u: string, init: { signal?: unknown }) => {
              winOnlySigOk = init.signal !== undefined
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          } as unknown as BrowserRuntimeEnv,
          clock,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          requestTimeoutMs: 500,
          preloadFeatureFlags: false,
        })
        await winOnlyClient.ready()
        winOnlyClient.capture('wo_ev')
        await winOnlyClient.flush()
        await winOnlyClient.shutdown()

        // 2. MED-03 + silent-inactive start + late-activating handle shutdown awaited without clobbering new gen
        let startAttempt = 0
        let statusInOnError = ''
        let failedShutdownCalls = 0
        let retryPFromOnError: Promise<void> | undefined
        const w3Errors: RatataSdkError[] = []
        let med3Client!: RatataWebClient
        med3Client = createRatataWebClient('rat_pk_med3', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          onError: (e) => {
            w3Errors.push(e)
            if (e.code === 'replay_error' && startAttempt === 1) {
              statusInOnError = med3Client.getReplayStatus().state
              retryPFromOnError = med3Client.startReplay()
            }
          },
          replayLoader: async () => ({
            createWebReplayController: () => {
              const myAttempt = ++startAttempt
              let act = false
              return {
                start() {
                  if (myAttempt === 1) throw new Error('sync_start_boom')
                  if (myAttempt === 2) return Promise.reject(new Error('async_start_boom'))
                  if (myAttempt === 3) return undefined // silent inactive (!h.isActive())
                  act = true
                  return undefined
                },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'idle', active: act }),
                flushBeforeIdentityReset() {},
                async flush() {},
                setOnline() {},
                flushSyncForUnload: () => [],
                async shutdown() {
                  if (myAttempt <= 3) failedShutdownCalls++
                  act = false
                },
              }
            },
          }),
        })
        await med3Client.ready()
        await med3Client.startReplay()
        await retryPFromOnError
        const statusAfterAsyncFail = med3Client.getReplayStatus().state
        // Attempt 3: start() resolves without activating -> !h.isActive() calls fail()
        await med3Client.startReplay()
        const statusAfterSilentInactive = med3Client.getReplayStatus().state
        // Attempt 4: succeeds cleanly
        await med3Client.startReplay()
        const recoveredOn4th = med3Client.isReplayActive() && med3Client.getReplayStatus().state === 'active'
        await med3Client.shutdown()

        // 2b. Mid-start stopReplay + restart while slow stale handle later activates: stale handle is shut down (awaited before pOld resolves) WITHOUT clobbering new active handle!
        let staleSeq = 0
        let relStaleStart!: () => void
        let relStaleSd!: () => void
        let staleSdResolved = false
        let staleSdCalls = 0
        const staleRaceClient = createRatataWebClient('rat_pk_sr', {
          browserEnv: env,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          replayLoader: async () => ({
            createWebReplayController: () => {
              const id = ++staleSeq
              let act = false
              return {
                async start() {
                  if (id === 1) {
                    await new Promise<void>((r) => { relStaleStart = r })
                  }
                  act = true
                },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'idle', active: act }),
                flushBeforeIdentityReset() {},
                async flush() {},
                setOnline() {},
                flushSyncForUnload: () => [],
                async shutdown() {
                  if (id === 1) {
                    staleSdCalls++
                    if (staleSdCalls === 2) {
                      await new Promise<void>((r) => { relStaleSd = r })
                      staleSdResolved = true
                    }
                  }
                  act = false
                },
              }
            },
          }),
        })
        await staleRaceClient.ready()
        const pOld = staleRaceClient.startReplay()
        for (let k = 0; k < 6; k++) await Promise.resolve()
        await staleRaceClient.stopReplay()
        await staleRaceClient.startReplay() // new gen 2 now active!
        relStaleStart() // old gen 1 now activates late -> must call #drop(h) without clobbering gen 2 & await its shutdown!
        for (let k = 0; k < 6; k++) await Promise.resolve()
        let pOldDoneBeforeSd = false
        void pOld.then(() => {
          if (!staleSdResolved) pOldDoneBeforeSd = true
        })
        await Promise.resolve()
        relStaleSd()
        await pOld
        const staleRaceOk =
          staleSdCalls === 2 &&
          staleSdResolved &&
          !pOldDoneBeforeSd &&
          staleRaceClient.isReplayActive() &&
          staleRaceClient.getReplayStatus().state === 'active'
        await staleRaceClient.shutdown()

        // 3. MED-01/02 + HIGH-02/LOW-03: throwing/rejecting shutdown() never breaks reset/shutdown/reinit & flush skips detached replay
        const sdErrs: RatataSdkError[] = []
        let mode: 'sync-throw' | 'async-reject' = 'sync-throw'
        let detachedFlushCalls = 0
        let stopDuringFetch = false
        let med1Client!: RatataWebClient
        const sdEnv: BrowserRuntimeEnv = {
          ...env,
          fetch: async () => {
            if (stopDuringFetch) {
              stopDuringFetch = false
              await med1Client.stopReplay()
            }
            return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          },
        }
        med1Client = createRatataWebClient('rat_pk_med1', {
          browserEnv: sdEnv,
          clock,
          rng,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          onError: (e) => sdErrs.push(e),
          replayLoader: async () => ({
            createWebReplayController: () => {
              let act = false
              return {
                start() { act = true },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'stopped', active: act }),
                flushBeforeIdentityReset() {},
                async flush() { detachedFlushCalls++ },
                setOnline() {},
                flushSyncForUnload: () => [],
                shutdown() {
                  act = false
                  if (mode === 'sync-throw') throw new Error('sd_sync_boom')
                  return Promise.reject(new Error('sd_async_boom'))
                },
              }
            },
          }),
        })
        await med1Client.ready()
        await med1Client.startReplay()
        const oldDid = med1Client.getDistinctId()
        await med1Client.reset({ stopReplay: true })
        const resetCompletedAfterSyncThrow = med1Client.getDistinctId() !== oldDid && !med1Client.isReplayActive()
        mode = 'async-reject'
        await med1Client.startReplay()
        stopDuringFetch = true
        med1Client.capture('trigger_stop_during_flush')
        await med1Client.flush()
        await med1Client.startReplay()
        await med1Client.shutdown()
        const sdCompletedAfterReject = !med1Client.isInitialized()

        // M7-T2: optOut suppresses replay flush & flushOnUnload; sendBeacon overflow triggers async fetch fallback iff online && queue > 0
        let optReplayFlushes = 0
        let optReplayUnloads = 0
        let optBeacons = 0
        let optFetches = 0
        let allowBeacon = false
        const optReplayOnlineVals: boolean[] = []
        const noopTarget = { addEventListener() {}, removeEventListener() {} }
        const optWebEnv: BrowserRuntimeEnv = {
          window: { ...noopTarget, location: { href: 'https://opt.test/' } },
          document: { ...noopTarget, visibilityState: 'visible' },
          navigator: {
            onLine: true,
            sendBeacon: () => {
              optBeacons++
              return allowBeacon
            },
          },
          fetch: async () => {
            optFetches++
            return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          },
        }
        let optReplayShutdowns = 0
        const optWebClient = createRatataWebClient('rat_pk_web_opt', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: () => {
              let act = false
              return {
                start() { act = true },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'stopped', active: act }),
                flushBeforeIdentityReset() {},
                async flush() { optReplayFlushes++ },
                setOnline(on: boolean) { optReplayOnlineVals.push(on) },
                flushSyncForUnload: () => {
                  optReplayUnloads++
                  return []
                },
                async shutdown() {
                  optReplayShutdowns++
                  act = false
                },
              }
            },
          }),
        })
        await optWebClient.ready()
        await optWebClient.startReplay()
        optWebClient.capture('queued_before_web_optout')
        optWebClient.optOut()
        const webOptOutStoppedReplay =
          !optWebClient.isReplayActive() &&
          optWebClient.getReplayStatus().state === 'stopped' &&
          optReplayShutdowns === 1
        optWebClient.setOnline(true)
        await Promise.resolve()
        await optWebClient.flush()
        optWebClient.flushOnUnload({ isFinal: true })
        const webOptOutBlockedOk =
          webOptOutStoppedReplay &&
          optReplayFlushes === 0 &&
          optReplayUnloads === 0 &&
          optBeacons === 0 &&
          optFetches === 0 &&
          optWebClient.getQueueSize() === 1 &&
          optReplayOnlineVals.length === 1 &&
          optReplayOnlineVals[0] === false

        // Offline unload skips both the beacon and the asynchronous fallback.
        const origOptReady = optWebClient.ready.bind(optWebClient)
        let optReadyCalls = 0
        optWebClient.ready = () => {
          optReadyCalls++
          return origOptReady()
        }
        optWebClient.optIn()
        const optInDidNotAutoRestartReplay =
          !optWebClient.isReplayActive() && optReplayOnlineVals.length === 1
        optWebClient.setOnline(false)
        optWebClient.flushOnUnload({ isFinal: true })
        for (let i = 0; i < 8; i++) await Promise.resolve()
        const webOfflineNoFallbackOk =
          optInDidNotAutoRestartReplay &&
          optBeacons === 0 &&
          optFetches === 0 &&
          optReadyCalls === 0 &&
          optWebClient.getQueueSize() === 1

        // Online overflow: sendBeacon fails, queue > 0, online === true -> triggers async super.flush() draining queue!
        optWebClient.setOnline(true)
        await optWebClient.startReplay()
        await optWebClient.flush() // flush pre-existing online transition + newly restarted replay
        const replayFlushesAfterOptIn = optReplayFlushes
        optFetches = 0
        optBeacons = 0
        optReadyCalls = 0
        optWebClient.capture('overflow_ev_1')
        optWebClient.capture('overflow_ev_2')
        optWebClient.flushOnUnload({ isFinal: true })
        for (let i = 0; i < 16; i++) await Promise.resolve()
        const webOnlineFallbackOk =
          replayFlushesAfterOptIn >= 1 &&
          optBeacons === 1 &&
          optReadyCalls === 1 &&
          optFetches === 1 &&
          optWebClient.getQueueSize() === 0

        // When sendBeacon succeeds (queue === 0), MUST NOT trigger extra async super.flush()!
        allowBeacon = true
        optFetches = 0
        optBeacons = 0
        optReadyCalls = 0
        optWebClient.capture('beacon_ok_ev')
        optWebClient.flushOnUnload({ isFinal: true })
        for (let i = 0; i < 16; i++) await Promise.resolve()
        const webBeaconNoExtraFetchOk =
          optBeacons === 1 && optReadyCalls === 0 && optFetches === 0 && optWebClient.getQueueSize() === 0
        optWebClient.ready = origOptReady
        await optWebClient.shutdown()

        // Wave 2 F-05: startReplay() while opted out MUST NOT load replay chunk or enter error state!
        let optStartLoaderCalls = 0
        const optStartClient = createRatataWebClient('rat_pk_web_opt_start', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => {
            optStartLoaderCalls++
            return makeReplayMod()
          },
        })
        await optStartClient.ready()
        optStartClient.optOut()
        await optStartClient.startReplay()
        const webOptOutStartBlocked =
          optStartLoaderCalls === 0 &&
          !optStartClient.isReplayActive() &&
          optStartClient.getReplayStatus().state === 'idle'
        optStartClient.optIn()
        await optStartClient.startReplay()
        const webOptInStartWorks = optStartLoaderCalls === 1 && optStartClient.isReplayActive()
        await optStartClient.shutdown()

        // Wave 2 F-03: Async storage { optedOut: true } suppresses auto-$pageview (0 events, 0 fetches); re-init & shutdown before ready() fence stale $pageview!
        let asyncPvFetches = 0
        const asyncPvEnv: BrowserRuntimeEnv = {
          window: { ...noopTarget, location: { href: 'https://pv.test/' } },
          document: { ...noopTarget, visibilityState: 'visible' },
          navigator: { onLine: true },
          fetch: async () => {
            asyncPvFetches++
            return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          },
        }
        let relPv1!: () => void
        const pv1Gate = new Promise<void>((r) => {
          relPv1 = r
        })
        const pvOutClient = createRatataWebClient('rat_pk_pv_out', {
          browserEnv: asyncPvEnv,
          clock,
          rng,
          online: true,
          capturePageview: true,
          flushAt: 1,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          storage: {
            getItem: async (k) => {
              await pv1Gate
              return k.endsWith(':state') ? JSON.stringify({ optedOut: true }) : null
            },
            setItem() {},
            removeItem() {},
          },
        })
        relPv1()
        await pvOutClient.ready()
        for (let i = 0; i < 8; i++) await Promise.resolve()
        const asyncOptOutZeroPageviewOk =
          pvOutClient.hasOptedOut() === true && pvOutClient.getQueueSize() === 0 && asyncPvFetches === 0
        await pvOutClient.shutdown()

        // Re-init before async ready() resolves MUST NOT emit stale $pageview into new gen!
        let relPv2!: () => void
        const pv2Gate = new Promise<void>((r) => {
          relPv2 = r
        })
        const pvReinitClient = createRatataWebClient('rat_pk_pv_reinit1', {
          browserEnv: asyncPvEnv,
          clock,
          rng,
          online: false,
          capturePageview: true,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          storage: {
            getItem: async () => {
              await pv2Gate
              return null
            },
            setItem() {},
            removeItem() {},
          },
        })
        pvReinitClient.init('rat_pk_pv_reinit2', {
          browserEnv: asyncPvEnv,
          clock,
          rng,
          online: false,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
        })
        relPv2()
        for (let i = 0; i < 8; i++) await Promise.resolve()
        const pvReinitFencedOk = pvReinitClient.getQueueSize() === 0
        await pvReinitClient.shutdown()

        // Shutdown before async ready() resolves MUST NOT emit not_initialized error!
        let relPv3!: () => void
        const pv3Gate = new Promise<void>((r) => {
          relPv3 = r
        })
        const pvShutErrs: RatataSdkError[] = []
        const pvShutClient = createRatataWebClient('rat_pk_pv_shut', {
          browserEnv: asyncPvEnv,
          clock,
          rng,
          online: false,
          capturePageview: true,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          onError: (e) => pvShutErrs.push(e),
          storage: {
            getItem: async () => {
              await pv3Gate
              return null
            },
            setItem() {},
            removeItem() {},
          },
        })
        await pvShutClient.shutdown()
        relPv3()
        for (let i = 0; i < 8; i++) await Promise.resolve()
        const pvShutFencedOk = pvShutErrs.length === 0

        // Wave 3 W3-2: Pre-hydration startReplay() awaits ready() (skips chunk load & resets 'starting'->'idle' on async { optedOut: true }, preserves 'stopped' on stopReplay() before ready()), mid-loader optOut() resets to 'idle' cleanly (NOT 'error') and recovers after optIn(), and mid-async-h.start() optOut() suppresses concurrent flush() & drops handle to 'idle'!
        let w3PreHydLoaderCalls = 0
        let relW3PreHyd!: () => void
        const w3PreHydGate = new Promise<void>((r) => {
          relW3PreHyd = r
        })
        const w3PreHydErrs: RatataSdkError[] = []
        const w3PreHydClient = createRatataWebClient('rat_pk_w3_prehyd', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          onError: (e) => w3PreHydErrs.push(e),
          storage: {
            getItem: async (k) => {
              await w3PreHydGate
              return k.endsWith(':state') ? JSON.stringify({ optedOut: true }) : null
            },
            setItem() {},
            removeItem() {},
          },
          replayLoader: async () => {
            w3PreHydLoaderCalls++
            return makeReplayMod()
          },
        })
        const w3PreHydP = w3PreHydClient.startReplay()
        relW3PreHyd()
        await w3PreHydP
        const w3PreHydOptOutOk =
          w3PreHydLoaderCalls === 0 &&
          w3PreHydErrs.length === 0 &&
          !w3PreHydClient.isReplayActive() &&
          w3PreHydClient.getReplayStatus().state === 'idle'
        await w3PreHydClient.shutdown()

        // Pre-hydration stopReplay() before ready() resolves MUST preserve 'stopped' and skip replayLoader!
        let w3StopPreLoaderCalls = 0
        let relW3StopPre!: () => void
        const w3StopPreGate = new Promise<void>((r) => {
          relW3StopPre = r
        })
        const w3StopPreClient = createRatataWebClient('rat_pk_w3_stoppre', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          storage: {
            getItem: async () => {
              await w3StopPreGate
              return null
            },
            setItem() {},
            removeItem() {},
          },
          replayLoader: async () => {
            w3StopPreLoaderCalls++
            return makeReplayMod()
          },
        })
        const w3StopPreP = w3StopPreClient.startReplay()
        await w3StopPreClient.stopReplay()
        relW3StopPre()
        await w3StopPreP
        const w3PreHydStopOk =
          w3StopPreLoaderCalls === 0 &&
          !w3StopPreClient.isReplayActive() &&
          w3StopPreClient.getReplayStatus().state === 'stopped'
        await w3StopPreClient.shutdown()

        // Pre-hydration startReplay() when async storage resolves NOT opted out MUST proceed and activate!
        let relW3PreHydOk!: () => void
        const w3PreHydOkGate = new Promise<void>((r) => {
          relW3PreHydOk = r
        })
        const w3PreHydOkClient = createRatataWebClient('rat_pk_w3_prehyd_ok', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          storage: {
            getItem: async () => {
              await w3PreHydOkGate
              return null
            },
            setItem() {},
            removeItem() {},
          },
          replayLoader: async () => makeReplayMod(),
        })
        const w3PreHydOkP = w3PreHydOkClient.startReplay()
        const startingStWhilePreHyd = w3PreHydOkClient.getReplayStatus()
        relW3PreHydOk()
        await w3PreHydOkP
        const w3PreHydProceedOk =
          startingStWhilePreHyd.state === 'starting' &&
          startingStWhilePreHyd.active === false &&
          w3PreHydOkClient.isReplayActive() &&
          w3PreHydOkClient.getReplayStatus().state === 'active'
        await w3PreHydOkClient.shutdown()

        // Mid-replayLoader optOut() MUST NOT instantiate controller or corrupt status to 'error', and recovers on optIn()!
        let relW3MidLoad!: () => void
        let w3MidLoadInstantiations = 0
        let w3MidLoadHold = true
        const w3MidLoadErrs: RatataSdkError[] = []
        const w3MidLoadClient = createRatataWebClient('rat_pk_w3_midload', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          onError: (e) => w3MidLoadErrs.push(e),
          replayLoader: async () => {
            if (w3MidLoadHold) {
              w3MidLoadHold = false
              await new Promise<void>((r) => {
                relW3MidLoad = r
              })
            }
            return {
              createWebReplayController: (deps) => {
                w3MidLoadInstantiations++
                return makeReplayMod().createWebReplayController(deps)
              },
            }
          },
        })
        await w3MidLoadClient.ready()
        const w3MidLoadP = w3MidLoadClient.startReplay()
        for (let i = 0; i < 4; i++) await Promise.resolve()
        w3MidLoadClient.optOut()
        relW3MidLoad()
        await w3MidLoadP
        const w3MidLoadCleanIdle =
          w3PreHydProceedOk &&
          w3MidLoadInstantiations === 0 &&
          w3MidLoadErrs.length === 0 &&
          !w3MidLoadClient.isReplayActive() &&
          w3MidLoadClient.getReplayStatus().state === 'idle'
        w3MidLoadClient.optIn()
        await w3MidLoadClient.startReplay()
        const w3MidLoadRecovered = w3MidLoadInstantiations === 1 && w3MidLoadClient.isReplayActive()
        await w3MidLoadClient.shutdown()

        // Mid-async-h.start() optOut(): concurrent flush() skips rp.flush() AND completing h.start() drops h to 'idle'!
        let relW3MidStart!: () => void
        let w3MidStartFlushes = 0
        let w3MidStartShutdowns = 0
        const w3MidStartClient = createRatataWebClient('rat_pk_w3_midstart', {
          browserEnv: optWebEnv,
          clock,
          rng,
          online: true,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: () => {
              let act = false
              return {
                async start() {
                  await new Promise<void>((r) => {
                    relW3MidStart = r
                  })
                  act = true
                },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'idle', active: act }),
                flushBeforeIdentityReset() {},
                async flush() { w3MidStartFlushes++ },
                setOnline() {},
                flushSyncForUnload: () => [],
                async shutdown() {
                  w3MidStartShutdowns++
                  act = false
                },
              }
            },
          }),
        })
        await w3MidStartClient.ready()
        const w3MidStartP = w3MidStartClient.startReplay()
        for (let i = 0; i < 6; i++) await Promise.resolve()
        w3MidStartClient.optOut()
        await w3MidStartClient.flush() // rp === this.#s.r while opted out -> MUST skip rp.flush()!
        relW3MidStart()
        await w3MidStartP
        const w3MidStartOptOutOk =
          w3MidStartFlushes === 0 &&
          w3MidStartShutdowns === 1 &&
          !w3MidStartClient.isReplayActive() &&
          w3MidStartClient.getReplayStatus().state === 'idle'
        await w3MidStartClient.shutdown()

        // Wave 2 F-04 + Wave 3 W3-4: Offline flushOnUnload when navigator.sendBeacon is absent MUST NOT call fetch, drop queue, OR drain replay chunker!
        let noBeaconFetches = 0
        let noBeaconReplayDrains = 0
        const noBeaconOfflineEnv: BrowserRuntimeEnv = {
          window: { ...noopTarget, location: { href: 'https://nb.test/' } },
          document: { ...noopTarget, visibilityState: 'visible' },
          navigator: { onLine: false },
          fetch: async () => {
            noBeaconFetches++
            return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          },
        }
        const nbClient = createRatataWebClient('rat_pk_nb_off', {
          browserEnv: noBeaconOfflineEnv,
          clock,
          rng,
          online: false,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: () => {
              let act = false
              return {
                start() { act = true },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'stopped', active: act }),
                flushBeforeIdentityReset() {},
                async flush() {},
                setOnline() {},
                flushSyncForUnload: () => {
                  noBeaconReplayDrains++
                  return [new Uint8Array(80)]
                },
                async shutdown() { act = false },
              }
            },
          }),
        })
        await nbClient.ready()
        await nbClient.startReplay()
        // Empty analytics queue + offline + no sendBeacon -> MUST NOT call replay.flushSyncForUnload!
        nbClient.flushOnUnload({ isFinal: false })
        nbClient.capture('must_survive_offline_unload')
        nbClient.flushOnUnload({ isFinal: true })
        for (let i = 0; i < 8; i++) await Promise.resolve()
        const webOfflineNoBeaconSafeOk =
          noBeaconFetches === 0 && noBeaconReplayDrains === 0 && nbClient.getQueueSize() === 1
        await nbClient.shutdown()

        // Wave 4 W4-1 (M7-T2-R2-W3-01 / CH2-W3-02 / M7-T2-CH1-W3-02):
        // Mode A: optOut() mid-replayLoader() + loader rejects -> sync 'idle', stays 'idle', 0 onError!
        // Mode B1/B2/B3: startReplay() -> optOut() -> optIn() while ready()/replayLoader()/h.start() pending -> 0 resurrection!
        // Mode C: optOut() mid-async-h.start() + h.start() rejects -> sync 'idle', stays 'idle', 0 onError!
        // Plus: active replay optOut() lands on 'stopped' (NOT 'idle') & inactive-handle optOut() skips flush()!
        let rejW4Load!: (e: unknown) => void
        const w4ModeAErrs: RatataSdkError[] = []
        const w4ModeAClient = createRatataWebClient('rat_pk_w4_modeA', {
          browserEnv: optWebEnv,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          onError: (e) => w4ModeAErrs.push(e),
          replayLoader: () =>
            new Promise((_, rej) => {
              rejW4Load = rej
            }),
        })
        await w4ModeAClient.ready()
        const w4ModeAP = w4ModeAClient.startReplay()
        const w4ModeAStarting = w4ModeAClient.getReplayStatus().state === 'starting'
        w4ModeAClient.optOut()
        const w4ModeASyncIdle = w4ModeAClient.getReplayStatus().state === 'idle'
        rejW4Load(new Error('offline_chunk_load_boom'))
        await w4ModeAP
        const w4ModeAOk =
          w4ModeAStarting &&
          w4ModeASyncIdle &&
          w4ModeAClient.getReplayStatus().state === 'idle' &&
          !w4ModeAClient.isReplayActive() &&
          w4ModeAErrs.length === 0
        await w4ModeAClient.shutdown()

        // Mode B1: pre-hydration startReplay() -> optOut() -> optIn() before ready() resolves -> 0 loader calls, stays 'idle'!
        let relW4Ready!: () => void
        const w4B1Gate = new Promise<void>((r) => {
          relW4Ready = r
        })
        let w4B1LoaderCalls = 0
        const w4B1Client = createRatataWebClient('rat_pk_w4_b1', {
          browserEnv: optWebEnv,
          clock,
          rng,
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          storage: {
            getItem: async () => {
              await w4B1Gate
              return null
            },
            setItem: () => {},
            removeItem: () => {},
          },
          replayLoader: async () => {
            w4B1LoaderCalls++
            return makeReplayMod()
          },
        })
        const w4B1P = w4B1Client.startReplay()
        w4B1Client.optOut()
        const w4B1SyncIdle = w4B1Client.getReplayStatus().state === 'idle'
        w4B1Client.optIn()
        relW4Ready()
        await w4B1P
        const w4B1Ok =
          w4B1SyncIdle &&
          w4B1LoaderCalls === 0 &&
          !w4B1Client.isReplayActive() &&
          w4B1Client.getReplayStatus().state === 'idle'
        await w4B1Client.shutdown()

        // Mode B2: mid-replayLoader() optOut() -> optIn() before loader resolves -> 0 controller creations, stays 'idle'!
        let relW4B2!: () => void
        let w4B2Creates = 0
        const w4B2Client = createRatataWebClient('rat_pk_w4_b2', {
          browserEnv: optWebEnv,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => {
            await new Promise<void>((r) => {
              relW4B2 = r
            })
            return {
              createWebReplayController: (deps) => {
                w4B2Creates++
                return makeReplayMod().createWebReplayController(deps)
              },
            }
          },
        })
        await w4B2Client.ready()
        const w4B2P = w4B2Client.startReplay()
        w4B2Client.optOut()
        const w4B2SyncIdle = w4B2Client.getReplayStatus().state === 'idle'
        w4B2Client.optIn()
        relW4B2()
        await w4B2P
        const w4B2Ok =
          w4B2SyncIdle &&
          w4B2Creates === 0 &&
          !w4B2Client.isReplayActive() &&
          w4B2Client.getReplayStatus().state === 'idle'
        await w4B2Client.shutdown()

        // Mode B3 + Mode C: mid-async-h.start() optOut() -> optIn() (resolving) AND optOut() (rejecting) -> 0 resurrection, 0 errors, sync 'idle'!
        const runW4MidStart = async (rejectStart: boolean): Promise<boolean> => {
          let relH!: () => void
          let rejH!: (e: unknown) => void
          let act = false
          const callOrder: string[] = []
          const errs: RatataSdkError[] = []
          const c = createRatataWebClient(`rat_pk_w4_ms_${rejectStart}`, {
            browserEnv: optWebEnv,
            clock,
            rng,
            persistence: 'memory',
            capturePageview: false,
            preloadFeatureFlags: false,
            flushIntervalMs: 0,
            onError: (e) => errs.push(e),
            replayLoader: async () => ({
              createWebReplayController: () => ({
                start: () =>
                  new Promise<void>((res, rej) => {
                    relH = () => {
                      act = true
                      res()
                    }
                    rejH = rej
                  }),
                stop: () => {
                  callOrder.push('stop')
                  act = false
                },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'idle', active: act }),
                flushBeforeIdentityReset() {},
                async flush() {},
                setOnline: (on: boolean) => {
                  callOrder.push(`online:${on}`)
                },
                flushSyncForUnload: () => [],
                async shutdown() {
                  callOrder.push('shutdown')
                  act = false
                },
              }),
            }),
          })
          await c.ready()
          const sp = c.startReplay()
          for (let i = 0; i < 6; i++) await Promise.resolve()
          c.optOut()
          const syncIdle = c.getReplayStatus().state === 'idle'
          if (rejectStart) {
            rejH(new Error('mid_start_optout_reject'))
          } else {
            c.optIn()
            relH()
          }
          await sp
          const ok =
            syncIdle &&
            !c.isReplayActive() &&
            !act &&
            c.getReplayStatus().state === 'idle' &&
            errs.length === 0 &&
            callOrder[0] === 'online:false' &&
            callOrder[1] === 'shutdown'
          await c.shutdown()
          return ok
        }
        const w4B3AndCOk = (await runW4MidStart(false)) && (await runW4MidStart(true))

        // Active replay optOut() transitions to 'stopped' (NOT 'idle'); externally stopped handle still skips flush() while opted out!
        let w4ActHandle!: WebReplayHandle
        let w4InactiveFlushCalls = 0
        const w4ActiveOptClient = createRatataWebClient('rat_pk_w4_act_opt', {
          browserEnv: optWebEnv,
          clock,
          rng,
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: () => {
              let act = false
              w4ActHandle = {
                start() { act = true },
                stop() { act = false },
                isActive: () => act,
                getStatus: () => ({ state: act ? 'active' : 'stopped', active: act }),
                flushBeforeIdentityReset() {},
                async flush() { w4InactiveFlushCalls++ },
                setOnline() {},
                flushSyncForUnload: () => [],
                async shutdown() { act = false },
              }
              return w4ActHandle
            },
          }),
        })
        await w4ActiveOptClient.ready()
        await w4ActiveOptClient.startReplay()
        w4ActiveOptClient.optOut()
        const w4ActiveOptOutStopped = w4ActiveOptClient.getReplayStatus().state === 'stopped'
        w4ActiveOptClient.optIn()
        await w4ActiveOptClient.startReplay()
        w4ActHandle.stop() // this.#s.r stays attached while inactive
        w4ActiveOptClient.optOut()
        await w4ActiveOptClient.flush() // rp === this.#s.r while opted out -> MUST skip rp.flush()!
        const w4InactiveHandleFlushBlocked = w4InactiveFlushCalls === 0
        await w4ActiveOptClient.shutdown()

        const w4WebHardeningOk =
          w4ModeAOk &&
          w4B1Ok &&
          w4B2Ok &&
          w4B3AndCOk &&
          w4ActiveOptOutStopped &&
          w4InactiveHandleFlushBlocked

        wave3WebClientOk =
          idlFetchOk &&
          idlSignalOk &&
          idlCryptoUsed &&
          idlTimersOk &&
          envOnlySigOk &&
          envOnlyCryptoUsed &&
          envOnlyMathUsed &&
          winOnlySigOk &&
          winMathUsed &&
          statusInOnError === 'error' &&
          statusAfterAsyncFail === 'error' &&
          statusAfterSilentInactive === 'error' &&
          failedShutdownCalls === 3 &&
          recoveredOn4th &&
          w3Errors.filter((e) => e.code === 'replay_error').length === 2 &&
          staleRaceOk &&
          resetCompletedAfterSyncThrow &&
          detachedFlushCalls === 0 &&
          sdCompletedAfterReject &&
          sdErrs.filter(
            (e) =>
              e.code === 'replay_error' && e.message === 'replay_error' && e.cause instanceof Error,
          ).length >= 3 &&
          webOptOutBlockedOk &&
          webOfflineNoFallbackOk &&
          webOnlineFallbackOk &&
          webBeaconNoExtraFetchOk &&
          webOptOutStartBlocked &&
          webOptInStartWorks &&
          asyncOptOutZeroPageviewOk &&
          pvReinitFencedOk &&
          pvShutFencedOk &&
          w3PreHydOptOutOk &&
          w3PreHydStopOk &&
          w3MidLoadCleanIdle &&
          w3MidLoadRecovered &&
          w3MidStartOptOutOk &&
          webOfflineNoBeaconSafeOk &&
          w4WebHardeningOk
      }

      await client.shutdown()

      const passedCfgsOk = passedCfgs.every(
        (c) => c.clockNow > 0 && typeof c.online === 'boolean' && c.storageOk,
      )
      const singletonMod = await import('../src/singleton.js')
      const singletonOk =
        singletonMod.ratataWeb instanceof RatataWebClient && singletonMod.default === singletonMod.ratataWeb

      observe('result', {
        initialPageviewExpected,
        storageTierExpected: initialTier,
        ssrNeverLoadsReplay: !isBrowser ? loaderCalls === 0 : false,
        invariantsOk:
          singletonOk &&
          uninitIdleOk &&
          uninitStartIsPromise &&
          lsNoWinOk &&
          defaultClockOk &&
          lsPrefixOk &&
          onlineRespected &&
          spoofBlocked &&
          contextMergedOk &&
          statusContractsOk &&
          flushContractOk &&
          unloadContractOk &&
          reinitContractOk &&
          onlineForwardOk &&
          shutdownContractOk &&
          blankInitPreservesStateOk &&
          passedCfgsOk &&
          wave3WebClientOk &&
          listenerCount() === 0,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'web client initial pageview, storage tier, and SSR isolation', crash, undefined) ?? pass
    }
    const actual = getObs(trace, 'result') as
      | {
          initialPageviewExpected: boolean
          storageTierExpected: string
          ssrNeverLoadsReplay: boolean
          invariantsOk: boolean
        }
      | undefined
    if (!actual) return differs('result', 'web client result present', actual, expected) ?? pass
    if (!actual.invariantsOk) return differs('invariantsOk', 'web client invariants', actual.invariantsOk, true) ?? pass
    return (
      differs(
        'web-client-state',
        'web client initial pageview, storage tier, and SSR isolation',
        {
          initialPageviewExpected: actual.initialPageviewExpected,
          storageTierExpected: actual.storageTierExpected,
          ssrNeverLoadsReplay: actual.ssrNeverLoadsReplay,
        },
        expected,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects SSR loading replay chunk',
      law: 'web client initial pageview, storage tier, and SSR isolation',
      history: { constructed: 'ssr-never-loads-replay' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), ssrNeverLoadsReplay: false } }
            : o,
        ),
    },
  ],
})
