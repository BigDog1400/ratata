import { RatataClient, resolveClock } from '@ratata/core'
import { isBrowserEnvironment } from './browser-env.js'
import { extractBrowserContext, stripReservedCallerProperties } from './context.js'
import { createIdbBackend } from './idb-backend.js'
import { attachBrowserLifecycle } from './lifecycle.js'
import { createStorageChain, type ResilientStorageHandle } from './storage-chain.js'
import {
  flushUnload,
  globalKeepaliveBudget,
  wrapKeepaliveFetch,
  type UnloadClientContext,
} from './transport.js'
import type {
  BrowserRuntimeEnv,
  CaptureOptions,
  Clock,
  IngestEvent,
  KeepaliveBudgetLike,
  PropertyMap,
  RatataWebConfig,
  ReplayStatus,
  StorageTier,
  UnloadFlushOptions,
  WebReplayHandle,
  WebReplayStartOptions,
  WebResetOptions,
} from './types.js'

interface WebCfgState extends RatataWebConfig, UnloadClientContext {
  apiKey: string
  env: BrowserRuntimeEnv
  clock: Clock
  online: boolean
  budget: KeepaliveBudgetLike
  ready?: boolean
}

interface WebState {
  c?: WebCfgState
  h?: ResilientStorageHandle
  o?: () => void
  r?: WebReplayHandle
  f?: Promise<void>
  a?: () => void
  g: number
  t: ReplayStatus
}

export class RatataWebClient extends RatataClient {
  #s: WebState = { g: 0, t: { state: 'idle', active: false } }

  constructor(apiKey?: string, config?: RatataWebConfig) {
    super()
    if (apiKey !== undefined) this.init(apiKey, config)
  }

  override init(apiKey: string, config?: RatataWebConfig): this {
    const key = apiKey.trim()
    if (!key) throw new RangeError('apiKey must be non-empty')

    this.#s.o = this.#s.o?.() as undefined
    this.#s.h = this.#s.h?.close() as undefined
    void this.#drop()
    const c = config ?? {}
    const env = c.browserEnv ?? (globalThis as unknown as BrowserRuntimeEnv)
    const w = env.window
    const clock = c.clock ?? resolveClock(env)
    const online = c.online ?? env.navigator?.onLine !== false
    const budget = c.keepaliveBudget ?? globalKeepaliveBudget
    this.#s.t = { state: 'idle', active: false }

    let storage = c.storage
    if (!storage && c.persistence !== 'memory') {
      const ns = `${c.storagePrefix ?? 'ratata'}:${key}`
      let rawIdb: BrowserRuntimeEnv['indexedDB']
      let ls: BrowserRuntimeEnv['localStorage']
      try {
        rawIdb = env.indexedDB ?? w!.indexedDB
      } catch {
        // ignore restricted indexedDB getter
      }
      try {
        ls = env.localStorage ?? w!.localStorage
      } catch {
        // ignore restricted localStorage getter
      }
      storage = this.#s.h = createStorageChain(
        ns,
        rawIdb && createIdbBackend(rawIdb, ns),
        ls,
        clock,
        c.idbOpenTimeoutMs,
        env.navigator?.locks,
      )
    }
    const cfg: WebCfgState = (this.#s.c = { ...c, apiKey: key, env, clock, online, budget, storage })

    super.init(key, {
      ...cfg,
      onError: (e) => {
        if (e.code === 'replay_error') this.#s.a?.()
        c.onError?.(e)
      },
      runtimeEnv: {
        fetch: wrapKeepaliveFetch(env, budget, c.keepalive),
        AbortController: env.AbortController ?? w?.AbortController,
        crypto: env.crypto ?? w?.crypto,
        Math: env.Math ?? w?.Math,
      },
      contextProvider: () => ({
        ...extractBrowserContext(env, c.sdkVersion, c.sdkName),
        ...c.contextProvider?.(),
      }),
    })

    if (isBrowserEnvironment(env)) {
      this.#s.o = attachBrowserLifecycle(
        env,
        () => this.capture('$pageleave'),
        (isFinal) => this.flushOnUnload({ isFinal }),
        (on) => this.setOnline(on),
        c.capturePageleave,
      )
      void this.ready().then(() => {
        cfg.ready = true
        if (c.capturePageview !== false && this.#s.c === cfg && this.isInitialized()) {
          this.capture('$pageview')
        }
      })
    }
    return this
  }

  override capture(e: string, p?: PropertyMap, o?: CaptureOptions): IngestEvent | undefined {
    return super.capture(e, stripReservedCallerProperties(p), o)
  }

  override async reset(o?: boolean | WebResetOptions): Promise<void> {
    const stopP = (o as WebResetOptions | undefined)?.stopReplay === true && this.#drop()
    await super.reset(o)
    await stopP
  }

  override async flush(o?: Parameters<RatataClient['flush']>[0]): Promise<void> {
    const rp = this.#s.r
    await super.flush(o)
    if (rp && this.#s.r === rp && !this.hasOptedOut()) await rp.flush()
  }

  flushOnUnload(o: UnloadFlushOptions): void {
    if (this.isInitialized() && !this.hasOptedOut()) {
      flushUnload(
        this.#s.c!,
        () => this.peekPendingEvents(),
        (ids) => this.ackPendingEvents(ids),
        this.#s.r,
        o.isFinal,
      )
      if (this.#s.c!.online && this.getQueueSize()) {
        void super.flush()
      }
    }
  }

  override startReplay(opts?: WebReplayStartOptions): Promise<void> {
    if (!this.isInitialized() || this.hasOptedOut()) return super.startReplay(opts)
    const cfg = this.#s.c!
    if (!isBrowserEnvironment(cfg.env)) {
      this.#s.t = { state: 'unavailable', active: false, reason: 'non_browser_environment' }
    } else if (!this.isReplayActive()) {
      return (this.#s.f ??= (async () => {
        const gen = ++this.#s.g
        this.#s.t = { state: 'starting', active: false }
        let shut: Promise<void> | undefined
        const fail = (): void => {
          shut = this.#drop(undefined, 'error', 'replay_error')
        }
        const off = (): boolean =>
          gen !== this.#s.g || (this.hasOptedOut() && ((shut = this.#drop(undefined, 'idle')), true))
        try {
          if (!cfg.ready) {
            await this.ready()
            if (off()) return
          }
          const mod = await (cfg.replayLoader ? cfg.replayLoader() : import('./replay/index.js'))
          if (off()) return
          const h = mod.createWebReplayController(cfg)
          this.setReplayController((this.#s.r = h))
          this.#s.a = fail
          await super.startReplay(opts)
          if (gen !== this.#s.g) {
            if (h.isActive()) shut = this.#drop(h)
          } else if (!off()) {
            this.#s.a = undefined
            if (!h.isActive()) fail()
          }
        } catch (cause) {
          if (!off()) {
            fail()
            cfg.onError?.({ code: 'replay_error', message: 'replay_error', cause })
          }
        } finally {
          if (gen === this.#s.g) this.#s.f = undefined
          await shut
        }
      })())
    }
    return Promise.resolve()
  }

  override async stopReplay(): Promise<void> {
    await this.#drop()
  }

  override getReplayStatus(): ReplayStatus {
    return this.#s.r ? super.getReplayStatus() : this.#s.t
  }

  override setOnline(on: boolean): void {
    if (this.#s.c) this.#s.c.online = on
    super.setOnline(on)
  }

  override optOut(): void {
    super.optOut()
    if (this.#s.f) void this.#drop(undefined, 'idle')
  }

  override async shutdown(o?: { readonly flush?: boolean }): Promise<void> {
    this.#s.o = this.#s.o?.() as undefined
    const stopP = this.#drop()
    this.#s.t = { state: 'stopped', active: false }
    const ch = this.#s.h
    await super.shutdown(o)
    if (this.#s.h === ch) this.#s.h = ch?.close() as undefined
    await stopP
  }

  getStorageTier(): StorageTier {
    return this.#s.h?.tier ?? 'memory'
  }

  #drop(
    h?: WebReplayHandle,
    state: ReplayStatus['state'] = 'stopped',
    reason?: string,
  ): Promise<void> | undefined {
    if (!h) {
      ++this.#s.g
      this.#s.f = this.#s.a = undefined
      h = this.#s.r
      this.setReplayController((this.#s.r = undefined))
      if (this.#s.t.state !== 'unavailable') {
        this.#s.t = reason ? { state, active: false, reason } : { state, active: false }
      }
    }
    if (h) {
      const fn = this.#s.c!.onError
      try {
        return Promise.resolve(h.shutdown()).catch((cause) =>
          fn?.({ code: 'replay_error', message: 'replay_error', cause }),
        )
      } catch (cause) {
        fn?.({ code: 'replay_error', message: 'replay_error', cause })
      }
    }
    return
  }
}

export const createRatataWebClient = (
  apiKey?: string,
  config?: RatataWebConfig,
): RatataWebClient => new RatataWebClient(apiKey, config)
