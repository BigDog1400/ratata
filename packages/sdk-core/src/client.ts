import {
  formatIsoTimestamp,
  MAX_ISO_TIMESTAMP_MS,
  resolveClock,
  resolveRng,
} from './clock.js'
import { createFlagCore, isFlagValueEnabled, type FlagCoreTuple } from './flags.js'
import {
  applyPersonPropertyUpdates,
  assignOwn,
  cleanProperties,
  cloneJsonValue,
  isDistinctIdUnmergeable,
  isPlainObject,
  jsonValueEquals,
  MAX_EVENT_NAME_CHARS,
  MAX_GROUP_TYPES,
  mergeClean,
  setOwn,
  unicodeScalarCount,
} from './identity.js'
import {
  createQueueCore,
  normalizePositiveInt,
  parsePersistedQueue,
  type QueueCoreTuple,
} from './queue.js'
import { DEFAULT_MAX_RETRY_AFTER_MS, normalizeDelayMs } from './retry.js'
import {
  createSessionCore,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  DEFAULT_SESSION_MAX_DURATION_MS,
  type SessionCoreTuple,
  type SessionState,
} from './session.js'
import {
  createMemoryStorage,
  createSafeStorage,
  isPromiseLike,
} from './storage.js'
import { createFetchCore, normalizeHost } from './transport.js'
import type {
  CaptureOptions,
  CleanPropertyMap,
  Clock,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FlagsEvaluateRequest,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  IngestBatch,
  IngestEvent,
  JsonValue,
  PropertyMap,
  QueuedEventEntry,
  RatataConfig,
  RatataErrorCode,
  RatataSdkError,
  ReloadFeatureFlagsOptions,
  ReplayController,
  ReplaySessionContext,
  ReplayStartOptions,
  ReplayStatus,
  ResetOptions,
  Transport,
} from './types.js'
import { createUuidV7Next } from './uuid.js'

interface PersistedState {
  distinctId?: string
  anonDistinctId?: string
  isIdentified?: boolean
  deviceId?: string
  groups?: Record<string, string>
  superProperties?: CleanPropertyMap
  session?: SessionState
  optedOut?: boolean
}

function isValidSession(v: unknown): v is SessionState {
  return (
    isPlainObject(v) &&
    typeof v['sessionId'] === 'string' &&
    typeof v['windowId'] === 'string' &&
    Number.isFinite(v['startedAtMs']) &&
    Number.isFinite(v['lastActivityAtMs']) &&
    Number.isFinite(v['seq'])
  )
}

function attachSetProps(
  target: PropertyMap,
  setProps?: PropertyMap,
  setOnceProps?: PropertyMap,
): readonly [CleanPropertyMap, CleanPropertyMap] {
  const s = cleanProperties(setProps)
  const o = cleanProperties(setOnceProps)
  if (Object.keys(s).length) target['$set'] = s
  if (Object.keys(o).length) target['$set_once'] = o
  return [s, o]
}

type PreSupOp = (target: CleanPropertyMap) => void

interface ClientState {
  a: boolean
  b: number
  c: number
  d?: boolean
  e: string
  f: string
  g: CleanPropertyMap
  h?: () => PropertyMap
  i?: (error: RatataSdkError) => void
  j: number
  k: number
  l: boolean
  m: boolean
  n: boolean
  o: Clock
  p: (timestampMs?: number) => string
  q?: (s: string) => void
  r: Transport
  s: SessionCoreTuple
  t: QueueCoreTuple
  u: FlagCoreTuple
  v?: ReplayController
  w: string
  x?: string
  y: boolean
  z: string
  A: Record<string, string>
  B: CleanPropertyMap
  C: CleanPropertyMap
  D: Record<string, CleanPropertyMap>
  E?: boolean
  F?: boolean
  G?: boolean
  H?: boolean
  I?: boolean
  J?: boolean
  K?: boolean
  L?: boolean
  M?: PreSupOp[]
  N: Promise<void>
  O?: boolean
  P?: () => void
  Q?: boolean
  R: number
}

export class RatataClient {
  #s = { a: false, b: 0, c: 0, w: '', z: '', N: Promise.resolve() } as ClientState

  constructor(apiKey?: string, config?: RatataConfig) {
    if (apiKey !== undefined) this.init(apiKey, config)
  }

  init(apiKey: string, config?: RatataConfig): this {
    const key = apiKey.trim()
    if (!key) throw new RangeError('apiKey must be non-empty')
    if (this.#s.a) {
      this.#s.P?.()
      this.#s.t[8]()
      this.#s.u[16]()
    }

    const c = config ?? {}
    const gen = ++this.#s.b
    const host = normalizeHost(c.host ?? 'http://localhost:8080')
    const defProps: CleanPropertyMap = {
      $lib: c.sdkName ?? '@ratata/core',
      $lib_version: c.sdkVersion ?? '0.1.0',
    }
    mergeClean(defProps, c.defaultProperties)
    const flushMs = normalizeDelayMs(c.flushIntervalMs ?? 10_000, 0)
    const persist = c.persistence !== 'memory'
    const clock = c.clock ?? resolveClock(c.runtimeEnv)
    const rng = c.rng ?? resolveRng(c.runtimeEnv)
    const uuid = createUuidV7Next(clock, rng)
    const onErr = (e: RatataSdkError): void => {
      if (this.#gen(gen)) this.#s.i?.(e)
    }
    const st = createSafeStorage(c.storage ?? createMemoryStorage(), onErr)
    const eventStore = persist ? c.storage?.eventStore : undefined
    const pfx = `${c.storagePrefix ?? 'ratata'}:${key}:`
    const transport =
      c.transport ?? createFetchCore(host, c.requestTimeoutMs ?? 10_000, clock, c.runtimeEnv)

    const now = clock.now()
    this.#s = {
      a: true,
      b: gen,
      c: ++this.#s.c,
      e: key,
      f: host,
      g: defProps,
      h: c.contextProvider,
      i: c.onError,
      j: normalizePositiveInt(c.flushAt, 20),
      k: c.flagReloadDebounceMs ?? 0,
      l: c.preloadFeatureFlags ?? true,
      m: c.sendFeatureFlagEvents ?? true,
      n: c.online ?? true,
      o: clock,
      p: uuid,
      q: persist ? (raw: string) => st[3](`${pfx}state`, raw) : undefined,
      r: transport,
      s: createSessionCore(
        c.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS,
        c.sessionMaxDurationMs ?? DEFAULT_SESSION_MAX_DURATION_MS,
        uuid,
        now,
      ),
      t: createQueueCore(
        key,
        `${pfx}queue`,
        persist,
        st[3],
        st[4],
        transport,
        clock,
        rng,
        normalizePositiveInt(c.maxBatchSize, 100),
        normalizePositiveInt(c.maxBatchBytes, 1_048_576),
        normalizePositiveInt(c.maxQueueEvents ?? c.maxQueueSize, 1_000),
        normalizePositiveInt(c.maxQueueBytes, 2_097_152),
        c.retryBaseDelayMs ?? 1_000,
        c.retryMaxDelayMs ?? 60_000,
        normalizeDelayMs(c.maxRetryAfterMs, DEFAULT_MAX_RETRY_AFTER_MS),
        normalizePositiveInt(c.retryMaxAttempts, 10),
        c.retryJitterRatio ?? 0.25,
        c.online ?? true,
        persist,
        onErr,
        eventStore,
      ),
      u: createFlagCore(clock, onErr),
      v: c.replayController,
      z: uuid(now),
      K: c.preloadFeatureFlags ?? true,
      L: !persist,
      M: persist ? [] : undefined,
      N: Promise.resolve(),
      R: 0,
    } as ClientState
    this.#s.w = this.#s.p(now)
    this.#s.x = undefined
    this.#s.y = false
    this.#s.A = {}
    this.#s.B = {}
    this.#s.C = {}
    this.#s.D = {}

    if (c.bootstrap) {
      if (
        typeof c.bootstrap.distinctId === 'string' &&
        !isDistinctIdUnmergeable(c.bootstrap.distinctId)
      ) {
        this.#s.w = c.bootstrap.distinctId
        this.#s.y = c.bootstrap.isIdentified === true
        this.#s.E = this.#s.H = true
      }
      if (c.bootstrap.featureFlags !== undefined) {
        this.#s.u[3](c.bootstrap.featureFlags, c.bootstrap.featureFlagPayloads)
      }
    }

    if (flushMs) {
      let timer: unknown
      const tick = (): void => {
        timer = clock.setTimeout(() => {
          if (this.#s.n && this.#s.t[0]()) void this.#flush()
          tick()
        }, flushMs)
      }
      this.#s.P = () => clock.clearTimeout(timer)
      tick()
    }

    if (!persist) {
      this.#triggerHydratedReload()
    } else {
      const finish = (rawState: string | null, rawQueue: string | null): void => {
        if (!this.#gen(gen)) return
        let parsed: unknown
        try {
          parsed = JSON.parse(rawState!)
        } catch {
          // ignore corrupted persisted state
        }
        let actorChanged = false
        let replayCtxChanged = false
        if (isPlainObject(parsed)) {
          const ps = parsed as PersistedState
          if (!this.#s.E) {
            if (typeof ps.distinctId === 'string' && !isDistinctIdUnmergeable(ps.distinctId)) {
              this.#s.w = ps.distinctId
              actorChanged = replayCtxChanged = true
            }
            if (typeof ps.anonDistinctId === 'string') {
              this.#s.x = ps.anonDistinctId
              actorChanged = true
            }
            if (typeof ps.isIdentified === 'boolean') this.#s.y = ps.isIdentified
          }
          if (!this.#s.F && typeof ps.deviceId === 'string' && ps.deviceId) {
            this.#s.z = ps.deviceId
          }
          if (!this.#s.I && isPlainObject(ps.groups)) {
            const g = this.#s.A
            for (const k of Object.keys(ps.groups)) {
              const v = ps.groups[k]
              if (
                typeof v === 'string' &&
                !Object.hasOwn(g, k) &&
                Object.keys(g).length < MAX_GROUP_TYPES
              ) {
                setOwn(g, k, v)
                actorChanged = true
              }
            }
          }
          if (this.#s.M && isPlainObject(ps.superProperties)) {
            const merged = cleanProperties(ps.superProperties as PropertyMap)
            for (const op of this.#s.M) op(merged)
            this.#s.B = merged
          }
          if (!this.#s.G && isValidSession(ps.session)) {
            this.#s.s[1](ps.session)
            replayCtxChanged = true
          }
          if (this.#s.Q === undefined && typeof ps.optedOut === 'boolean' && (this.#s.Q = ps.optedOut)) {
            this.#s.R++
          }
        }

        this.#s.L = true
        this.#s.M = undefined
        if (!this.#s.d && actorChanged && this.#s.u[1]()) {
          this.#s.u[4]()
          this.#s.K = true
          replayCtxChanged = true
        }
        this.#s.t[2](eventStore?.load() ?? parsePersistedQueue(rawQueue))
        if (!this.#gen(gen)) return
        if (this.#s.H) this.#persistState()
        if (this.#s.Q || (this.#s.J && this.#s.n)) this.#syncOn(!this.#s.Q)
        if (this.#live(gen)) {
          if (replayCtxChanged) this.#notifyReplayContext()
          if (this.#live(gen)) this.#triggerHydratedReload()
        }
      }
      const load = (): Promise<void> | void => {
        if (!this.#gen(gen)) return
        const s = st[2](`${pfx}state`)
        const q = eventStore ? null : st[2](`${pfx}queue`)
        return isPromiseLike<string | null>(s) || isPromiseLike<string | null>(q)
          ? Promise.all([s, q]).then(([rs, rq]) => finish(rs, rq))
          : finish(s, q)
      }
      const p = st[0]() ? st[1]().then(load) : load()
      if (p && this.#gen(gen)) this.#s.N = p
    }
    return this
  }

  capture(event: string, properties?: PropertyMap, options?: CaptureOptions): IngestEvent | undefined {
    const gen = this.#ok(true)
    if (!gen) return undefined
    if (!event.trim() || unicodeScalarCount(event) > MAX_EVENT_NAME_CHARS) {
      this.#err('invalid_event_name')
      return undefined
    }

    const tsIn = options?.timestamp
    const parsedTs =
      tsIn instanceof Date ? +tsIn : typeof tsIn === 'number' ? tsIn : Date.parse(tsIn ?? '')
    const tsMs = Math.abs(parsedTs) <= MAX_ISO_TIMESTAMP_MS ? parsedTs : this.#s.o.now()
    const [sessionId, windowId, seq, rotated] = this.#s.s[2](tsMs)
    this.#s.G = true
    if (rotated) this.#notifyReplayContext()
    if (!this.#live(gen)) return undefined
    this.#persistState()
    const cp = this.#live(gen) ? this.#s.h?.() : undefined
    const sc = this.#live(gen) ? this.getEventContextProperties() : undefined
    if (!this.#live(gen)) return undefined
    const props: CleanPropertyMap = {}
    for (const bag of [this.#s.g, cp, sc, this.#s.B]) mergeClean(props, bag)

    const active = this.#s.u[11]()
    if (active.length) props['$active_feature_flags'] = active as string[]
    const allFlags = this.#s.u[12]()
    for (const k of Object.keys(allFlags)) props[`$feature/${k}`] = allFlags[k]!

    props['$session_id'] = sessionId
    props['$window_id'] = windowId
    props['$device_id'] = this.#s.z

    const mergedGroups: Record<string, string> = { ...this.#s.A, ...options?.groups }
    if (Object.keys(mergedGroups).length) props['$groups'] = mergedGroups

    mergeClean(props, properties)
    attachSetProps(props, options?.$set, options?.$set_once)

    const ev: IngestEvent = {
      uuid: options?.uuid ?? this.#s.p(tsMs),
      event,
      distinct_id: this.#s.w,
      timestamp: formatIsoTimestamp(tsMs),
      seq,
      properties: props,
    }
    if (!this.#s.t[1](ev)) return undefined
    if (this.#live(gen) && this.#s.n && (options?.sendInstantly === true || this.#s.t[0]() >= this.#s.j)) {
      void this.#flush()
    }
    return { ...ev, properties: cloneJsonValue(props) as CleanPropertyMap }
  }

  screen(name: string, properties?: PropertyMap, options?: CaptureOptions): IngestEvent | undefined {
    if (!this.#ok(true)) return undefined
    if (!name.trim()) {
      this.#err('invalid_screen_name')
      return undefined
    }
    return this.capture('$screen', { ...properties, $screen_name: name }, options)
  }

  identify(distinctId: string, setProps?: PropertyMap, setOnceProps?: PropertyMap): void {
    const gen = this.#ok(true)
    if (!gen) return
    if (isDistinctIdUnmergeable(distinctId)) {
      this.#err('illegal_distinct_id')
      return
    }
    if (this.#s.y && this.#s.w === distinctId) {
      this.setPersonProperties(setProps, setOnceProps)
      return
    }

    const props: PropertyMap = {}
    const [cleanSet, cleanSetOnce] = attachSetProps(props, setProps, setOnceProps)
    if (!this.#s.y) {
      props['$anon_distinct_id'] = this.#s.x =
        this.#s.w !== distinctId ? this.#s.w : undefined
    } else {
      this.#err('reidentify_without_reset')
      if (!this.#live(gen)) return
      this.#s.x = undefined
      this.#s.C = {}
    }

    this.#s.w = distinctId
    this.#s.y = true
    this.#s.E = true
    this.#s.u[4]()
    applyPersonPropertyUpdates(this.#s.C, cleanSet, cleanSetOnce)

    const rgen = this.#s.c
    this.capture('$identify', props)
    if (!this.#live(gen, rgen)) return
    this.#notifyReplayContext()
    if (this.#live(gen, rgen)) this.#scheduleFlagReload()
  }

  setPersonProperties(setProps?: PropertyMap, setOnceProps?: PropertyMap): void {
    const gen = this.#ok(true)
    if (!gen) return
    const props: PropertyMap = {}
    const [cleanSet, cleanSetOnce] = attachSetProps(props, setProps, setOnceProps)
    if (!Object.keys(props).length) return

    applyPersonPropertyUpdates(this.#s.C, cleanSet, cleanSetOnce)
    const rgen = this.#s.c
    this.capture('$set', props)
    if (!this.#live(gen, rgen)) return
    this.#s.u[5]()
    this.#scheduleFlagReload()
  }

  group(groupType: string, groupKey: string, groupProperties?: PropertyMap): void {
    const gen = this.#ok(true)
    if (!gen) return
    if (!groupType.trim() || !groupKey.trim()) {
      this.#err('invalid_group')
      return
    }
    if (!Object.hasOwn(this.#s.A, groupType) && Object.keys(this.#s.A).length >= MAX_GROUP_TYPES) {
      this.#err('max_group_types_exceeded')
      return
    }

    const keyChanged = this.#s.A[groupType] !== groupKey
    setOwn(this.#s.A, groupType, groupKey)

    const cleanGp = cleanProperties(groupProperties)
    setOwn(this.#s.D, groupType, keyChanged ? cleanGp : { ...this.#s.D[groupType], ...cleanGp })

    this.#s.u[keyChanged ? 4 : 5]()

    const props: PropertyMap = { $group_type: groupType, $group_key: groupKey }
    if (Object.keys(cleanGp).length) props['$group_set'] = cleanGp
    const rgen = this.#s.c
    this.capture('$groupidentify', props)
    if (this.#live(gen, rgen)) this.#scheduleFlagReload()
  }

  register(properties: PropertyMap): void {
    const clean = cleanProperties(properties)
    this.#sup((m) => {
      assignOwn(m, clean)
      return true
    })
  }

  registerOnce(properties: PropertyMap, defaultValue?: JsonValue): void {
    const clean = cleanProperties(properties)
    const def = defaultValue !== undefined ? cloneJsonValue(defaultValue) : undefined
    this.#sup((m) => {
      let changed = false
      for (const k of Object.keys(clean)) {
        if (!Object.hasOwn(m, k) || (def !== undefined && jsonValueEquals(m[k]!, def))) {
          setOwn(m, k, clean[k]!)
          changed = true
        }
      }
      return changed
    })
  }

  unregister(propertyName: string): void {
    this.#sup((m) => {
      const had = Object.hasOwn(m, propertyName)
      delete m[propertyName]
      return had || !this.#s.L
    })
  }

  async reset(options?: boolean | ResetOptions): Promise<void> {
    const myInitGen = this.#ok()
    if (!myInitGen) return
    const resetDeviceId =
      options === true || (options as ResetOptions | undefined)?.resetDeviceId === true
    const reloadFlags = (options as ResetOptions | undefined)?.reloadFlags !== false

    let flushRes: void | Promise<void> = undefined
    if (this.#s.v && this.#s.L && !this.#s.Q) {
      try {
        flushRes = this.#s.v.flushBeforeIdentityReset(this.#replayCtx())
      } catch (e) {
        if (this.#live(myInitGen)) this.#err('replay_flush_failed', e)
      }
    }
    if (!this.#live(myInitGen)) {
      void Promise.resolve(flushRes).catch(() => {})
      return
    }

    const now = this.#s.o.now()
    this.#s.w = this.#s.p(now)
    this.#s.x = undefined
    this.#s.y = false
    this.#s.A = {}
    this.#s.B = {}
    this.#s.C = {}
    this.#s.D = {}
    if (resetDeviceId) {
      this.#s.z = this.#s.p(now)
      this.#s.F = true
    }
    this.#s.s[3](now)
    this.#s.M = undefined
    this.#s.u[4]((this.#s.K = reloadFlags && this.#s.l))
    this.#s.E = this.#s.G = this.#s.I = this.#s.O = true
    const myResetGen = ++this.#s.c

    this.#persistState()
    if (this.#live(myInitGen) && this.#s.L) this.#triggerHydratedReload()

    try {
      await flushRes
    } catch (e) {
      if (this.#live(myInitGen)) this.#err('replay_flush_failed', e)
    }
    if (myResetGen === this.#s.c && this.#s.a) {
      this.#s.O = false
      this.#notifyReplayContext()
    }
  }

  flush(options?: FlushOptions): Promise<void> {
    return this.#flush(options, true)
  }

  flushSync(sender: (envelope: IngestBatch, byteSize: number) => boolean): number {
    return this.#ok(true, true) ? this.#s.t[5](sender) : 0
  }

  peekPendingEvents(): ReadonlyArray<QueuedEventEntry> {
    return this.#s.a ? this.#s.t[3]() : []
  }

  ackPendingEvents(entryIds: ReadonlyArray<number>): number {
    return this.#s.a ? this.#s.t[4](entryIds) : 0
  }

  getFeatureFlag(key: string, options?: FeatureFlagOptions): FlagValue | undefined {
    if (!this.#ok()) return undefined
    const val = this.#s.u[9](key)
    if (
      val !== undefined &&
      !this.#s.Q &&
      (options?.sendEvent ?? this.#s.m) &&
      this.#s.u[13](key, val)
    ) {
      this.capture('$feature_flag_called', {
        $feature_flag: key,
        $feature_flag_response: val,
        $feature_flag_request_id: this.#s.u[2](),
      })
    }
    return val
  }

  getFeatureFlagPayload(key: string, defaultValue?: JsonValue): JsonValue | undefined {
    return this.#ok() ? this.#s.u[10](key, defaultValue) : defaultValue
  }

  isFeatureEnabled(key: string, options?: FeatureFlagOptions): boolean | undefined {
    const val = this.getFeatureFlag(key, options)
    return val === undefined ? options?.defaultValue : isFlagValueEnabled(val)
  }

  onFeatureFlags(callback: FeatureFlagsCallback): () => void {
    return this.#ok() ? this.#s.u[14](callback) : () => {}
  }

  async reloadFeatureFlags(
    options?: ReloadFeatureFlagsOptions,
  ): Promise<FlagsEvaluateResponse | undefined> {
    const gen = this.#ok()
    if (!gen || !this.#s.n) return undefined
    const only = options?.onlyEvaluateFlags
    const token = this.#s.u[6](Boolean(only?.length))
    const req: {
      api_key: string
      distinct_id: string
      anon_distinct_id?: string
      groups: Record<string, string>
      person_properties: CleanPropertyMap
      group_properties: Record<string, CleanPropertyMap>
      only_evaluate_flags?: ReadonlyArray<string>
    } = {
      api_key: this.#s.e,
      distinct_id: this.#s.w,
      groups: { ...this.#s.A },
      person_properties: cleanProperties(this.#s.C),
      group_properties: cleanProperties(this.#s.D) as Record<string, CleanPropertyMap>,
    }
    if (this.#s.x !== undefined) req.anon_distinct_id = this.#s.x
    if (only?.length) req.only_evaluate_flags = [...only]

    let result: { ok?: boolean; status?: number; body?: FlagsEvaluateResponse; error?: unknown }
    try {
      result = await this.#s.r.evaluateFlags(req as FlagsEvaluateRequest)
    } catch (error) {
      result = { error }
    }

    if (!this.#live(gen)) return undefined
    if (result.ok && result.body !== undefined) {
      return this.#s.u[7](token, result.body, req.only_evaluate_flags) ? result.body : undefined
    }
    if (this.#s.u[8](token) && this.#live(gen)) {
      this.#err('flag_fetch_failed', result.error, result.status)
    }
    return undefined
  }

  async startReplay(options?: ReplayStartOptions): Promise<void> {
    const gen = this.#ok(true)
    if (!gen) return
    const og = this.#s.R
    const ok = (): boolean => this.#live(gen) && og === this.#s.R
    if (!this.#s.L) {
      await this.ready()
      if (!ok()) return
    }
    const v = this.#s.v
    if (!v) {
      this.#err('replay_error')
      return
    }
    try {
      await v.start(this.#replayCtx(), options)
      if (!ok() && v.isActive()) {
        if (this.#s.Q) (v as { setOnline?: (o: boolean) => void }).setOnline?.(false)
        void Promise.resolve(v.stop()).catch(() => {})
      }
    } catch (e) {
      if (ok()) this.#err('replay_error', e)
    }
  }

  async stopReplay(): Promise<void> {
    if (!this.#s.v) return
    const gen = this.#s.b
    try {
      await this.#s.v.stop()
    } catch (e) {
      if (this.#gen(gen)) this.#err('replay_error', e)
    }
  }

  isReplayActive(): boolean {
    return this.#s.v?.isActive() ?? false
  }

  getReplayStatus(): ReplayStatus {
    return (
      this.#s.v?.getStatus() ?? {
        state: 'unavailable',
        active: false,
        reason: 'no_replay_controller',
      }
    )
  }

  setOnline(online: boolean): void {
    this.#s.n = online
    if (!this.#s.a) return
    if (!this.#s.L) {
      this.#s.J = online
      if (!online) this.#syncOn(false)
      return
    }
    const gen = this.#s.b
    this.#syncOn(online && !this.#s.Q)
    if (this.#live(gen)) this.#triggerHydratedReload()
  }

  setReplayController(controller: ReplayController | undefined): void {
    this.#s.v = controller
  }

  optOut(): void {
    this.#opt(true)
  }

  optIn(): void {
    this.#opt(false)
  }

  hasOptedOut(): boolean {
    return !!this.#s.Q
  }

  ready(): Promise<void> {
    return this.#s.N
  }

  async shutdown(options?: { readonly flush?: boolean }): Promise<void> {
    this.#s.P = this.#s.P?.() as undefined
    if (!this.#s.a) return
    const gen = this.#s.b
    this.#s.d = true
    this.#s.u[16]()
    if (options?.flush === true && this.#s.n) await this.flush({ ignoreBackoff: true })
    if (gen !== this.#s.b) return
    this.#s.t[8]()
    this.#s.a = false
  }

  isInitialized(): boolean {
    return this.#s.a
  }

  getDistinctId(): string {
    return this.#s.w
  }

  getSessionId(): string {
    return this.#s.a ? this.#s.s[0]().sessionId : ''
  }

  getWindowId(): string {
    return this.#s.a ? this.#s.s[0]().windowId : ''
  }

  getDeviceId(): string {
    return this.#s.z
  }

  getIdentityEpoch(): number {
    return this.#s.a ? this.#s.u[0]() : 0
  }

  getGroups(): Readonly<Record<string, string>> {
    return { ...this.#s.A }
  }

  getQueueSize(): number {
    return this.#s.a ? this.#s.t[0]() : 0
  }

  /** Subclass extension hook for platform context properties (e.g. @ratata/web, @ratata/react-native). */
  protected getEventContextProperties(): PropertyMap {
    return {}
  }

  #replayCtx(): ReplaySessionContext {
    const { sessionId, windowId } = this.#s.s[0]()
    return {
      apiKey: this.#s.e,
      host: this.#s.f,
      sessionId,
      windowId,
      distinctId: this.#s.w,
      identityEpoch: this.#s.u[0](),
    }
  }

  #notifyReplayContext(): void {
    if (this.#s.d || this.#s.O || !this.#s.v?.updateSessionContext) return
    const gen = this.#s.b
    try {
      this.#s.v.updateSessionContext(this.#replayCtx())
    } catch (e) {
      if (this.#live(gen)) this.#err('replay_error', e)
    }
  }

  async #flush(options?: FlushOptions, unpause?: boolean): Promise<void> {
    const gen = this.#ok(true, true)
    if (!gen) return
    await this.ready()
    if (gen !== this.#s.b || this.#s.Q) return
    await this.#s.t[6](options, unpause)
  }

  #scheduleFlagReload(): void {
    if (!this.#s.n || !this.#s.L) {
      this.#s.K = true
      return
    }
    this.#s.K = false
    this.#s.u[15](this.#s.k, () => {
      this.#s.K = true
      this.#triggerHydratedReload()
    })
  }

  #gen(g: number): boolean {
    return this.#s.a && g === this.#s.b
  }

  #live(g: number, r = this.#s.c): boolean {
    return this.#gen(g) && !this.#s.d && r === this.#s.c
  }

  #triggerHydratedReload(): void {
    if (this.#s.n && this.#s.K) {
      this.#s.K = false
      void this.reloadFeatureFlags()
    }
  }

  #persistState(): void {
    if (!this.#s.q) return
    if (!this.#s.L) {
      this.#s.H = true
      return
    }
    this.#s.q(
      JSON.stringify({
        distinctId: this.#s.w,
        anonDistinctId: this.#s.x,
        isIdentified: this.#s.y,
        deviceId: this.#s.z,
        groups: this.#s.A,
        superProperties: this.#s.B,
        session: this.#s.s[0](),
        optedOut: this.#s.Q,
      } satisfies PersistedState),
    )
  }

  #syncOn(on: boolean, auto?: boolean): void {
    this.#s.t[7](on, auto)
    ;(this.#s.v as { setOnline?: (o: boolean) => void } | undefined)?.setOnline?.(on)
  }

  #opt(v: boolean): void {
    if (!this.#ok()) return
    const ch = v !== !!this.#s.Q
    this.#s.Q = v
    if (ch) {
      this.#s.R++
      this.#syncOn(!v && this.#s.n, false)
      if (v && this.isReplayActive()) void this.stopReplay()
    }
    this.#persistState()
  }

  #sup(op: (target: CleanPropertyMap) => boolean): void {
    if (!this.#ok()) return
    this.#s.M?.push(op)
    if (op(this.#s.B)) this.#persistState()
  }

  #ok(cap?: boolean, sd?: boolean): number | undefined {
    if (!this.#s.a) {
      this.#err('not_initialized')
      return undefined
    }
    return (cap && this.#s.Q) || (!sd && this.#s.d) ? undefined : this.#s.b
  }

  #err(code: RatataErrorCode, cause?: unknown, status?: number): void {
    this.#s.i?.({
      code,
      message: code,
      ...(status !== undefined && { status }),
      ...(cause !== undefined && { cause }),
    })
  }
}

export function createRatataClient(apiKey?: string, config?: RatataConfig): RatataClient {
  return new RatataClient(apiKey, config)
}
