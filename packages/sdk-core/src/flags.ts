import { cloneJsonValue, setOwn } from './identity.js'
import { normalizeDelayMs } from './retry.js'
import type {
  Clock,
  FeatureFlagsCallback,
  FlagsEvaluateResponse,
  FlagValue,
  JsonValue,
  RatataSdkError,
} from './types.js'

export interface FlagEvaluationToken {
  readonly epoch: number
  readonly seq: number
  readonly partial?: boolean
  readonly baseSeq?: number
}

/** Exact parity with crates/ratata-core/src/models.rs FlagValue::is_enabled. */
export function isFlagValueEnabled(value: FlagValue): boolean {
  return typeof value === 'boolean' ? value : value.length > 0
}

export type FlagTokenTuple = readonly [number, number, boolean, number]

export type FlagCoreTuple = readonly [
  () => number,
  () => boolean,
  () => string | undefined,
  (flags: Readonly<Record<string, FlagValue>>, payloads?: Readonly<Record<string, JsonValue>>) => void,
  (pendingReload?: boolean) => void,
  () => void,
  (partial?: boolean) => FlagTokenTuple,
  (token: FlagTokenTuple, response: FlagsEvaluateResponse, partialKeys?: ReadonlyArray<string>) => boolean,
  (token: FlagTokenTuple) => boolean,
  (key: string) => FlagValue | undefined,
  (key: string, defaultValue?: JsonValue) => JsonValue | undefined,
  () => ReadonlyArray<string>,
  () => Readonly<Record<string, FlagValue>>,
  (key: string, value: FlagValue) => boolean,
  (callback: FeatureFlagsCallback) => () => void,
  (debounceMs: number, trigger: () => void) => void,
  () => void,
  () => boolean,
  () => boolean,
  () => boolean,
]

export function createFlagCore(
  clock: Clock,
  onError?: (error: RatataSdkError) => void,
): FlagCoreTuple {
  let epoch = 1
  let reqSeq = 0
  let partSeq = 0
  let pending = false
  let fullInFlight = false
  let loaded = false
  let errLoad = false
  let reqId: string | undefined = undefined
  let flags: Record<string, FlagValue> = {}
  let payloads: Record<string, JsonValue> = {}
  const exposed = new Set<string>()
  const listeners = new Set<FeatureFlagsCallback>()
  let timer: unknown = undefined

  const clearDebounce = (): void => {
    if (timer !== undefined) {
      clock.clearTimeout(timer)
      timer = undefined
    }
  }

  const isCurrent = (token: FlagTokenTuple): boolean =>
    token[0] === epoch &&
    (token[2] ? token[3] === reqSeq && token[1] === partSeq : token[1] === reqSeq)

  const getActive = (): ReadonlyArray<string> =>
    Object.keys(flags).filter((key) => isFlagValueEnabled(flags[key]!))

  const getAll = (): Readonly<Record<string, FlagValue>> => ({ ...flags })

  const invoke = (cb: FeatureFlagsCallback): void => {
    const ctx: { errorsLoading: boolean; requestId?: string } = { errorsLoading: errLoad }
    if (reqId !== undefined) ctx.requestId = reqId
    try {
      cb(getActive(), getAll(), ctx)
    } catch (cause) {
      onError?.({ code: 'listener_error', message: 'Flag listener threw', cause })
    }
  }

  const notify = (): void => {
    const seq = reqSeq
    for (const cb of [...listeners]) {
      if (reqSeq !== seq) break
      if (listeners.has(cb)) invoke(cb)
    }
  }

  const setAll = (
    f: Record<string, FlagValue>,
    p: Record<string, JsonValue>,
    isLoaded: boolean,
    isPending: boolean,
  ): void => {
    flags = f
    payloads = p
    exposed.clear()
    reqId = undefined
    errLoad = false
    loaded = isLoaded
    pending = isPending
  }

  const finish = (token: FlagTokenTuple, err: boolean): boolean => {
    if (!token[2]) fullInFlight = false
    pending = timer !== undefined || fullInFlight
    errLoad = err
    notify()
    return true
  }

  return [
    () => epoch,
    () => reqSeq > 0 || partSeq > 0,
    () => reqId,
    (f, p) => {
      setAll({ ...f }, p ? (cloneJsonValue(p) as Record<string, JsonValue>) : {}, true, false)
    },
    (pendingReload = true) => {
      clearDebounce()
      epoch += 1
      reqSeq += 1
      fullInFlight = false
      setAll({}, {}, false, pendingReload)
    },
    () => {
      reqSeq += 1
      fullInFlight = false
      pending = true
    },
    (partial = false) => {
      pending = true
      if (partial) return [epoch, ++partSeq, true, reqSeq] as const
      clearDebounce()
      fullInFlight = true
      return [epoch, ++reqSeq, false, 0] as const
    },
    (token, response, partialKeys) => {
      if (!isCurrent(token)) return false
      if (partialKeys?.length) {
        for (const key of partialKeys) {
          if (Object.hasOwn(response.flags, key)) setOwn(flags, key, response.flags[key]!)
          else delete flags[key]
          if (Object.hasOwn(response.payloads, key)) {
            setOwn(payloads, key, cloneJsonValue(response.payloads[key]!))
          } else {
            delete payloads[key]
          }
        }
      } else {
        flags = { ...response.flags }
        payloads = cloneJsonValue(response.payloads) as Record<string, JsonValue>
      }
      loaded = true
      reqId = response.request_id
      return finish(token, response.errors_while_computing_flags)
    },
    (token) => (isCurrent(token) ? finish(token, true) : false),
    (key) => (Object.hasOwn(flags, key) ? flags[key] : undefined),
    (key, defaultValue) =>
      Object.hasOwn(payloads, key) && payloads[key] != null
        ? cloneJsonValue(payloads[key]!)
        : defaultValue,
    getActive,
    getAll,
    (key, value) => {
      const dk = `${key}\0${typeof value}${value}`
      if (exposed.has(dk)) return false
      exposed.add(dk)
      return true
    },
    (cb) => {
      listeners.add(cb)
      if (loaded && !pending) invoke(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    (debounceMs, trigger) => {
      clearDebounce()
      const delay = normalizeDelayMs(debounceMs, 0)
      if (delay === 0) {
        trigger()
        return
      }
      timer = clock.setTimeout(() => {
        timer = undefined
        trigger()
      }, delay)
    },
    () => {
      clearDebounce()
      fullInFlight = false
      listeners.clear()
    },
    () => loaded,
    () => pending,
    () => errLoad,
  ]
}

/** Identity-epoch isolated feature flag cache (fixes PostHog #2623 cross-user leakage). */
export class FeatureFlagStore {
  #c: FlagCoreTuple

  constructor(clock: Clock, onError?: (error: RatataSdkError) => void) {
    this.#c = createFlagCore(clock, onError)
  }

  getIdentityEpoch(): number {
    return this.#c[0]()
  }

  isLoaded(): boolean {
    return this.#c[17]()
  }

  hasEvaluated(): boolean {
    return this.#c[1]()
  }

  isPendingReload(): boolean {
    return this.#c[18]()
  }

  hasErrorsLoading(): boolean {
    return this.#c[19]()
  }

  getRequestId(): string | undefined {
    return this.#c[2]()
  }

  bootstrap(
    flags: Readonly<Record<string, FlagValue>>,
    payloads?: Readonly<Record<string, JsonValue>>,
  ): void {
    this.#c[3](flags, payloads)
  }

  onIdentityChange(pendingReload?: boolean): void {
    this.#c[4](pendingReload)
  }

  onTargetingChange(): void {
    this.#c[5]()
  }

  beginEvaluation(partial?: boolean): FlagEvaluationToken {
    const [epoch, seq, isPartial, baseSeq] = this.#c[6](partial)
    return isPartial ? { epoch, seq, partial: true, baseSeq } : { epoch, seq }
  }

  commitEvaluation(
    token: FlagEvaluationToken,
    response: FlagsEvaluateResponse,
    partialKeys?: ReadonlyArray<string>,
  ): boolean {
    return this.#c[7](
      [token.epoch, token.seq, token.partial === true, token.baseSeq ?? 0],
      response,
      partialKeys,
    )
  }

  failEvaluation(token: FlagEvaluationToken): boolean {
    return this.#c[8]([token.epoch, token.seq, token.partial === true, token.baseSeq ?? 0])
  }

  getFlag(key: string): FlagValue | undefined {
    return this.#c[9](key)
  }

  getPayload(key: string, defaultValue?: JsonValue): JsonValue | undefined {
    return this.#c[10](key, defaultValue)
  }

  getActiveFlags(): ReadonlyArray<string> {
    return this.#c[11]()
  }

  getAllFlags(): Readonly<Record<string, FlagValue>> {
    return this.#c[12]()
  }

  recordExposure(key: string, value: FlagValue): boolean {
    return this.#c[13](key, value)
  }

  subscribe(callback: FeatureFlagsCallback): () => void {
    return this.#c[14](callback)
  }

  scheduleReload(debounceMs: number, trigger: () => void): void {
    this.#c[15](debounceMs, trigger)
  }

  dispose(): void {
    this.#c[16]()
  }
}
