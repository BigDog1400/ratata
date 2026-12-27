import type {
  AsyncStorageLike,
  Clock,
  ExpoFileSystemLike,
  MmkvLike,
  NativeEventSubscriptionLike,
  NativeMaskRules,
  NativeReplayErrorEvent,
  NativeReplaySpec,
  NativeReplayStatusSnapshot,
  NativeSessionContext,
  NativeSpooledChunk,
  NativeStartCaptureConfig,
  ReactContextLike,
  ReactElementDescriptor,
  ReactRuntimeLike,
  Rng,
} from '../src/types.js'
import { computeCrc32 } from '../src/replay-bridge.js'
import { REACT_ELEMENT_TYPE } from '../src/runtime.js'
import type { Observation } from '@tanstack/oracles'

export function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

interface TimerEntry {
  readonly id: number
  atMs: number
  readonly fn: () => void
  cancelled: boolean
}

export class FakeClock implements Clock {
  #now: number
  #nextId = 1
  #timers: TimerEntry[] = []

  constructor(startMs = 1_700_000_000_000) {
    this.#now = startMs
  }

  now(): number {
    return this.#now
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.#nextId++
    this.#timers.push({ id, atMs: this.#now + Math.max(0, ms), fn, cancelled: false })
    return id
  }

  clearTimeout(handle: unknown): void {
    const t = this.#timers.find((x) => x.id === handle)
    if (t) t.cancelled = true
  }

  advance(deltaMs: number): void {
    const target = this.#now + Math.max(0, deltaMs)
    let guard = 0
    while (guard++ < 1_000) {
      let next: TimerEntry | undefined
      for (const t of this.#timers) {
        if (!t.cancelled && t.atMs <= target && (!next || t.atMs < next.atMs)) next = t
      }
      if (!next) break
      this.#now = next.atMs
      next.cancelled = true
      next.fn()
    }
    this.#now = target
    this.#timers = this.#timers.filter((t) => !t.cancelled)
  }

  pendingTimers(): number {
    return this.#timers.filter((t) => !t.cancelled).length
  }
}

export class SeededRng implements Rng {
  #state: number

  constructor(seed = 42) {
    this.#state = seed >>> 0 || 1
  }

  nextFloat(): number {
    let x = this.#state
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    this.#state = x >>> 0
    return this.#state / 0x1_0000_0000
  }

  fillBytes(target: Uint8Array): void {
    for (let i = 0; i < target.length; i++) target[i] = Math.floor(this.nextFloat() * 256)
  }
}

export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

export interface FakeReactHarness {
  readonly runtime: ReactRuntimeLike
  readonly createElementCalls: () => number
  readonly setStateCalls: () => number
  render<T>(fn: () => T): T
  unmount(): void
  setContextValue<T>(ctx: ReactContextLike<T>, value: T): void
}

interface EffectSlot {
  deps?: ReadonlyArray<unknown>
  cleanup?: () => void
  pendingEffect?: () => void | (() => void)
}

function depsChanged(
  prev: ReadonlyArray<unknown> | undefined,
  next: ReadonlyArray<unknown> | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

export function createFakeReactRuntime(): FakeReactHarness {
  const contextValues = new Map<ReactContextLike<unknown>, unknown>()
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const effects: EffectSlot[] = []
  let stateIdx = 0
  let refIdx = 0
  let effectIdx = 0
  let createElCount = 0
  let setStateCount = 0

  const runtime: ReactRuntimeLike = {
    createElement(
      type: unknown,
      props: Readonly<Record<string, unknown>> | null,
      ...children: ReadonlyArray<unknown>
    ): ReactElementDescriptor {
      createElCount += 1
      const mergedProps: Record<string, unknown> = { ...(props ?? {}) }
      if (children.length === 1) mergedProps['children'] = children[0]
      else if (children.length > 1) mergedProps['children'] = children
      return {
        $$typeof: REACT_ELEMENT_TYPE,
        type,
        key: null,
        props: mergedProps,
      }
    },
    createContext<T>(defaultValue: T): ReactContextLike<T> {
      const ctx: ReactContextLike<T> = {
        Provider: { $$typeof: Symbol.for('react.provider') },
        _currentValue: defaultValue,
      }
      contextValues.set(ctx as ReactContextLike<unknown>, defaultValue)
      return ctx
    },
    useContext<T>(context: ReactContextLike<T>): T {
      return (contextValues.has(context as ReactContextLike<unknown>)
        ? contextValues.get(context as ReactContextLike<unknown>)
        : context._currentValue) as T
    },
    useState<T>(initial: T | (() => T)): readonly [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)): void => {
        setStateCount += 1
        const prev = states[idx] as T
        states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
      }
      return [states[idx] as T, setState]
    },
    useEffect(effect: () => void | (() => void), deps?: ReadonlyArray<unknown>): void {
      const idx = effectIdx++
      const slot = effects[idx]
      if (!slot) {
        effects[idx] = { deps, pendingEffect: effect }
      } else if (deps === undefined || depsChanged(slot.deps, deps)) {
        slot.deps = deps
        slot.pendingEffect = effect
      }
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++
      if (!refs[idx]) {
        refs[idx] = { current: initial }
      }
      return refs[idx] as { current: T }
    },
  }

  return {
    runtime,
    createElementCalls: () => createElCount,
    setStateCalls: () => setStateCount,
    render<T>(fn: () => T): T {
      stateIdx = 0
      refIdx = 0
      effectIdx = 0
      const out = fn()
      for (const slot of effects) {
        if (slot.pendingEffect) {
          const run = slot.pendingEffect
          slot.pendingEffect = undefined
          slot.cleanup?.()
          const cleanup = run()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        }
      }
      return out
    },
    unmount(): void {
      for (const slot of effects) {
        slot.cleanup?.()
        slot.cleanup = undefined
      }
    },
    setContextValue<T>(ctx: ReactContextLike<T>, value: T): void {
      contextValues.set(ctx as ReactContextLike<unknown>, value)
    },
  }
}

export interface FakeMmkvOptions {
  readonly initial?: ReadonlyArray<readonly [string, string]>
  readonly useRemoveInsteadOfDelete?: boolean
  readonly omitGetAllKeys?: boolean
  readonly failProbe?: boolean
  readonly failWriteAfter?: number
  readonly failRead?: boolean
}

export function createFakeMmkv(opts?: FakeMmkvOptions): {
  readonly store: Map<string, string>
  readonly mmkv: MmkvLike
  writes: number
} {
  const store = new Map<string, string>(opts?.initial ?? [])
  const state = { writes: 0 }
  const mmkv: MmkvLike = {
    getString(key: string): string | undefined {
      if (opts?.failRead) throw new Error('mmkv_read_failed')
      return store.get(key)
    },
    set(key: string, value: string): void {
      state.writes += 1
      if (opts?.failProbe) throw new Error('mmkv_probe_failed')
      if (opts?.failWriteAfter !== undefined && state.writes > opts.failWriteAfter) {
        throw new Error('mmkv_write_failed')
      }
      store.set(key, value)
    },
    ...(opts?.useRemoveInsteadOfDelete
      ? {
          remove(key: string): void {
            store.delete(key)
          },
        }
      : {
          delete(key: string): void {
            store.delete(key)
          },
        }),
    ...(opts?.omitGetAllKeys
      ? {}
      : {
          getAllKeys(): ReadonlyArray<string> {
            return [...store.keys()]
          },
        }),
  }
  return {
    store,
    mmkv,
    get writes() {
      return state.writes
    },
    set writes(v: number) {
      state.writes = v
    },
  }
}

export interface FakeExpoFsOptions {
  readonly documentDirectory?: string | null
  readonly cacheDirectory?: string | null
  readonly initialFiles?: ReadonlyArray<readonly [string, string]>
  readonly omitReadDirectory?: boolean
  readonly failMkdir?: boolean
  readonly failWriteAfter?: number
  readonly failMoveAfter?: number
}

export function createFakeExpoFs(opts?: FakeExpoFsOptions): {
  readonly files: Map<string, string>
  readonly moves: Array<{ readonly from: string; readonly to: string }>
  readonly fs: ExpoFileSystemLike
} {
  const files = new Map<string, string>(opts?.initialFiles ?? [])
  const moves: Array<{ readonly from: string; readonly to: string }> = []
  let writes = 0
  let moveCount = 0

  const fs: ExpoFileSystemLike = {
    documentDirectory:
      opts && 'documentDirectory' in opts ? opts.documentDirectory : 'file:///app/docs/',
    cacheDirectory: opts && 'cacheDirectory' in opts ? opts.cacheDirectory : 'file:///app/cache/',
    async makeDirectoryAsync(_uri: string): Promise<void> {
      if (opts?.failMkdir) throw new Error('expo_fs_mkdir_failed')
    },
    async readAsStringAsync(uri: string): Promise<string> {
      const val = files.get(uri)
      if (val === undefined) throw new Error('expo_fs_not_found')
      return val
    },
    async writeAsStringAsync(uri: string, contents: string): Promise<void> {
      writes += 1
      if (opts?.failWriteAfter !== undefined && writes > opts.failWriteAfter) {
        throw new Error('expo_fs_write_failed')
      }
      files.set(uri, contents)
    },
    async moveAsync({ from, to }: { readonly from: string; readonly to: string }): Promise<void> {
      moveCount += 1
      if (opts?.failMoveAfter !== undefined && moveCount > opts.failMoveAfter) {
        throw new Error('expo_fs_move_failed')
      }
      const val = files.get(from)
      if (val === undefined) throw new Error('expo_fs_move_src_missing')
      files.delete(from)
      files.set(to, val)
      moves.push({ from, to })
    },
    async deleteAsync(uri: string): Promise<void> {
      files.delete(uri)
    },
    ...(opts?.omitReadDirectory
      ? {}
      : {
          async readDirectoryAsync(uri: string): Promise<ReadonlyArray<string>> {
            const out: string[] = []
            for (const key of files.keys()) {
              if (key.startsWith(uri)) {
                out.push(key.slice(uri.length))
              }
            }
            return out
          },
        }),
  }

  return { files, moves, fs }
}

export interface FakeAsyncStorageOptions {
  readonly initial?: ReadonlyArray<readonly [string, string]>
  readonly omitGetAllKeys?: boolean
  readonly omitMultiGet?: boolean
  readonly failProbe?: boolean
  readonly failWriteAfter?: number
}

export function createFakeAsyncStorage(opts?: FakeAsyncStorageOptions): {
  readonly store: Map<string, string>
  readonly asyncStorage: AsyncStorageLike
} {
  const store = new Map<string, string>(opts?.initial ?? [])
  let writes = 0

  const asyncStorage: AsyncStorageLike = {
    async getItem(key: string): Promise<string | null> {
      return store.get(key) ?? null
    },
    async setItem(key: string, value: string): Promise<void> {
      writes += 1
      if (opts?.failProbe) throw new Error('async_storage_probe_failed')
      if (opts?.failWriteAfter !== undefined && writes > opts.failWriteAfter) {
        throw new Error('async_storage_write_failed')
      }
      store.set(key, value)
    },
    async removeItem(key: string): Promise<void> {
      store.delete(key)
    },
    ...(opts?.omitGetAllKeys
      ? {}
      : {
          async getAllKeys(): Promise<ReadonlyArray<string>> {
            return [...store.keys()]
          },
        }),
    ...(opts?.omitMultiGet
      ? {}
      : {
          async multiGet(
            keys: ReadonlyArray<string>,
          ): Promise<ReadonlyArray<readonly [string, string | null]>> {
            return keys.map((k) => [k, store.get(k) ?? null] as const)
          },
        }),
  }

  return { store, asyncStorage }
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1]! : 0
    const b2 = has2 ? bytes[i + 2]! : 0
    out += chars[b0 >>> 2]!
    out += chars[((b0 & 0x03) << 4) | (b1 >>> 4)]!
    out += has1 ? chars[((b1 & 0x0f) << 2) | (b2 >>> 6)]! : '='
    out += has2 ? chars[b2 & 0x3f]! : '='
  }
  return out
}

export interface BuildRtrpFrameOptions {
  readonly sessionIdHex?: string
  readonly windowIdHex?: string
  readonly chunkSeq?: number
  readonly baseTsMs?: number
  readonly endTsMs?: number
  readonly platform?: number
  readonly captureMode?: number
  readonly compression?: number
  readonly hasCrc32?: boolean
  readonly isFinal?: boolean
  readonly hasFullSnapshot?: boolean
  readonly viewportW?: number
  readonly viewportH?: number
  readonly densityX100?: number
  readonly orientation?: number
  readonly sdkVersion?: string
  readonly uncompressedLen?: number
  readonly payload?: Uint8Array
  readonly headerExtBytes?: Uint8Array
}

function hexTo16(hex: string): Uint8Array {
  const clean = hex.replaceAll('-', '')
  const out = new Uint8Array(16)
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function makeValidRtrpBytes(opts?: BuildRtrpFrameOptions): Uint8Array {
  const compression = opts?.compression ?? 0
  const captureMode = opts?.captureMode ?? 0
  const hasCrc32 = opts?.hasCrc32 ?? true
  const isFinal = opts?.isFinal ?? false
  const hasFullSnapshot = opts?.hasFullSnapshot ?? true
  const sdkBytes = new TextEncoder().encode(opts?.sdkVersion ?? 'rn-android-0.1.0')
  const extBytes = opts?.headerExtBytes ?? new Uint8Array(0)
  const payload = opts?.payload ?? new Uint8Array([0x09, 0x00, 0x02, 0x00, 0x00])
  const headerLen = 69 + sdkBytes.length + extBytes.length
  const totalLen = 8 + headerLen + payload.length + (hasCrc32 ? 4 : 0)
  const out = new Uint8Array(totalLen)
  const dv = new DataView(out.buffer)

  out[0] = 0x52
  out[1] = 0x54
  out[2] = 0x52
  out[3] = 0x50
  out[4] = 1
  out[5] =
    (compression & 0x03) |
    ((captureMode & 0x03) << 2) |
    (hasCrc32 ? 0x10 : 0) |
    (isFinal ? 0x20 : 0) |
    (hasFullSnapshot ? 0x40 : 0)
  dv.setUint16(6, headerLen, true)
  out.set(hexTo16(opts?.sessionIdHex ?? '0195c000-0000-7000-8000-000000000001'), 8)
  out.set(hexTo16(opts?.windowIdHex ?? '0195c000-0000-7000-8000-000000000002'), 24)
  dv.setUint32(40, opts?.chunkSeq ?? 0, true)
  const baseTs = opts?.baseTsMs ?? 1_700_000_000_000
  const endTs = opts?.endTsMs ?? baseTs + 500
  dv.setBigUint64(44, BigInt(baseTs), true)
  dv.setBigUint64(52, BigInt(endTs), true)
  out[60] = opts?.platform ?? 4
  dv.setUint16(61, opts?.viewportW ?? 390, true)
  dv.setUint16(63, opts?.viewportH ?? 844, true)
  dv.setUint16(65, opts?.densityX100 ?? 300, true)
  out[67] = opts?.orientation ?? 0
  out[68] = sdkBytes.length
  out.set(sdkBytes, 69)
  const lenOff = 69 + sdkBytes.length
  dv.setUint32(lenOff, opts?.uncompressedLen ?? payload.length, true)
  dv.setUint32(lenOff + 4, payload.length, true)
  if (extBytes.length > 0) out.set(extBytes, lenOff + 8)
  const payloadStart = 8 + headerLen
  out.set(payload, payloadStart)
  if (hasCrc32) {
    const payloadEnd = payloadStart + payload.length
    dv.setUint32(payloadEnd, computeCrc32(out, 0, payloadEnd), true)
  }
  return out
}

export interface FakeNativeBridgeController {
  readonly bridge: NativeReplaySpec
  readonly calls: Array<{ readonly method: string; readonly args: ReadonlyArray<unknown> }>
  readonly spool: NativeSpooledChunk[]
  readonly ackedChunkIds: string[]
  status: NativeReplayStatusSnapshot
  available: boolean
  startResult: boolean
  emitChunk(chunk: NativeSpooledChunk): void
  emitStatus(snapshot: NativeReplayStatusSnapshot): void
  emitError(error: NativeReplayErrorEvent): void
}

export function createFakeNativeReplayBridge(options?: {
  readonly available?: boolean
  readonly startResult?: boolean
  readonly platform?: 'rn_android' | 'rn_ios'
  readonly returnSubscription?: boolean
}): FakeNativeBridgeController {
  const calls: Array<{ readonly method: string; readonly args: ReadonlyArray<unknown> }> = []
  const spool: NativeSpooledChunk[] = []
  const ackedChunkIds: string[] = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()

  const ctrl: FakeNativeBridgeController = {
    available: options?.available ?? true,
    startResult: options?.startResult ?? true,
    calls,
    spool,
    ackedChunkIds,
    status: {
      available: options?.available ?? true,
      state: 'idle',
      active: false,
      paused: false,
      captureMode: 'mobile_wireframe',
      platform: options?.platform ?? 'rn_android',
      circuitBreakerTripped: false,
      consecutiveErrors: 0,
      bufferedRecords: 0,
      spooledChunks: 0,
      spooledBytes: 0,
      lowRamMode: false,
      framesDropped: 0,
    },
    emitChunk(chunk: NativeSpooledChunk): void {
      for (const fn of listeners.get('onReplayChunk') ?? []) fn(chunk)
    },
    emitStatus(snapshot: NativeReplayStatusSnapshot): void {
      ctrl.status = snapshot
      for (const fn of listeners.get('onReplayStatusChange') ?? []) fn(snapshot)
    },
    emitError(error: NativeReplayErrorEvent): void {
      for (const fn of listeners.get('onReplayError') ?? []) fn(error)
    },
    bridge: {
      isAvailable(): boolean {
        calls.push({ method: 'isAvailable', args: [] })
        return ctrl.available
      },
      async getStatus(): Promise<NativeReplayStatusSnapshot> {
        calls.push({ method: 'getStatus', args: [] })
        return ctrl.status
      },
      async startCapture(config: NativeStartCaptureConfig): Promise<boolean> {
        calls.push({ method: 'startCapture', args: [config] })
        if (!ctrl.startResult) return false
        ctrl.status = {
          ...ctrl.status,
          state: 'active',
          active: true,
          paused: false,
          sessionId: config.sessionId,
          windowId: config.windowId,
          captureMode: config.captureMode,
        }
        return true
      },
      async stopCapture(isFinal: boolean): Promise<boolean> {
        calls.push({ method: 'stopCapture', args: [isFinal] })
        ctrl.status = { ...ctrl.status, state: 'stopped', active: false, paused: false }
        return true
      },
      async pauseCapture(reason: string): Promise<void> {
        calls.push({ method: 'pauseCapture', args: [reason] })
        ctrl.status = { ...ctrl.status, state: 'paused', active: false, paused: true, reason }
      },
      async resumeCapture(): Promise<void> {
        calls.push({ method: 'resumeCapture', args: [] })
        ctrl.status = { ...ctrl.status, state: 'active', active: true, paused: false }
      },
      async setSessionContext(ctx: NativeSessionContext): Promise<void> {
        calls.push({ method: 'setSessionContext', args: [ctx] })
        ctrl.status = { ...ctrl.status, sessionId: ctx.sessionId, windowId: ctx.windowId }
      },
      async setMaskRules(rules: NativeMaskRules): Promise<void> {
        calls.push({ method: 'setMaskRules', args: [rules] })
      },
      async flushChunks(isFinal: boolean): Promise<number> {
        calls.push({ method: 'flushChunks', args: [isFinal] })
        return spool.length
      },
      async drainSpool(maxChunks: number): Promise<ReadonlyArray<NativeSpooledChunk>> {
        calls.push({ method: 'drainSpool', args: [maxChunks] })
        return spool.slice(0, maxChunks)
      },
      async ackSpoolChunk(chunkId: string): Promise<boolean> {
        calls.push({ method: 'ackSpoolChunk', args: [chunkId] })
        ackedChunkIds.push(chunkId)
        const idx = spool.findIndex((c) => c.chunkId === chunkId)
        if (idx >= 0) {
          spool.splice(idx, 1)
          return true
        }
        return false
      },
      recordNavigation(route: string, prevRoute: string, navType: string): void {
        calls.push({ method: 'recordNavigation', args: [route, prevRoute, navType] })
      },
      recordCustomMarker(eventUuid: string, eventName: string): void {
        calls.push({ method: 'recordCustomMarker', args: [eventUuid, eventName] })
      },
      addListener(
        eventName: string,
        listener?: (payload: unknown) => void,
      ): void | NativeEventSubscriptionLike {
        calls.push({ method: 'addListener', args: [eventName] })
        if (!listener) return undefined
        let set = listeners.get(eventName)
        if (!set) {
          set = new Set()
          listeners.set(eventName, set)
        }
        set.add(listener)
        if (options?.returnSubscription === false) return undefined
        return {
          remove(): void {
            set?.delete(listener)
          },
        }
      },
      removeListeners(count: number): void {
        calls.push({ method: 'removeListeners', args: [count] })
      },
    },
  }

  return ctrl
}

export function makeTrackedRejectedPromise(message: string): {
  readonly promise: Promise<never>
  readonly isHandled: () => boolean
  readonly suppress: () => void
} {
  const promise = Promise.reject(new Error(message))
  let handled = false
  const origThen = promise.then.bind(promise)
  promise.then = ((
    onFulfilled?: ((value: never) => unknown) | null,
    onRejected?: ((reason: unknown) => unknown) | null,
  ) => {
    if (typeof onRejected === 'function') handled = true
    return origThen(onFulfilled, onRejected)
  }) as typeof promise.then
  return {
    promise,
    isHandled: () => handled,
    suppress: () => {
      origThen(undefined, () => {})
    },
  }
}
