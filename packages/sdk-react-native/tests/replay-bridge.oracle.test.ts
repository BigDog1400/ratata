import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import {
  createFakeNativeReplayBridge,
  encodeBytesToBase64,
  getObs,
  makeTrackedRejectedPromise,
  makeValidRtrpBytes,
} from './test-helpers.js'
import {
  computeCrc32,
  decodeBase64ToBytes,
  discoverNativeReplayModule,
  resolveChunkPayloadBytes,
  RTRP_MAX_COMPRESSED_LEN,
  RTRP_MAX_UNCOMPRESSED_LEN,
  subscribeNativeReplayEvents,
  validateRtrpEnvelopeQuick,
} from '../src/replay-bridge.js'
import { resetReactNativeRuntime } from '../src/runtime.js'
import type { NativeReplayBackend, NativeSpooledChunk } from '../src/types.js'

const VECTORS_DIR = resolve(process.cwd(), '../../spec/rtrp-vectors')
const MANIFEST = JSON.parse(readFileSync(resolve(VECTORS_DIR, 'manifest.json'), 'utf8')) as {
  readonly valid: ReadonlyArray<{
    readonly name: string
    readonly file: string
    readonly file_bytes: number
    readonly uncompressed_len: number
    readonly compressed_len: number
    readonly compression: string
    readonly capture_mode: string
    readonly has_crc32: boolean
  }>
  readonly invalid: ReadonlyArray<{
    readonly name: string
    readonly file: string
    readonly expected_error: string
  }>
}

const ENVELOPE_ERRORS = new Set([
  'invalid_magic',
  'unsupported_version',
  'crc_mismatch',
  'reserved_flag_bit_set',
  'invalid_capture_mode',
  'uncompressed_too_large',
  'compressed_too_large',
  'truncated',
])

oracleProperty({
  id: 'native-bridge-discovery-precedence-and-event-subscription',
  owns: ['src/replay-bridge.ts'],
  law: {
    statement:
      'discoverNativeReplayModule obeys explicit > expo_module > turbo_module (via .get()/__turboModuleProxy, never getEnforcing) > legacy_native_module > none, skips unavailable/throwing/malformed candidates without crashing, distinguishes expo_go_unavailable vs native_module_unavailable, and subscribeNativeReplayEvents supports both NativeEventEmitter and direct Expo addListener with idempotent unsubscribe.',
    authority: 'SCOPE.md §2 & PROJECT.md Feature #21',
    limits: 'Uses injected native module candidates.',
  },
  histories: {
    arbitrary: fc.record({
      hasExplicit: fc.boolean(),
      explicitAvail: fc.boolean(),
      hasExpo: fc.boolean(),
      hasTurbo: fc.boolean(),
      turboThrows: fc.boolean(),
      hasLegacy: fc.boolean(),
      isExpoGo: fc.boolean(),
      useEventEmitter: fc.boolean(),
      directReturnsSub: fc.boolean(),
    }),
    runs: 30,
    fixedSeeds: [42, 108],
    bases: 1,
    states: ['explicit', 'expo_module', 'turbo_module', 'legacy_native_module', 'none'],
    constructed: [
      {
        name: 'explicit-unavailable-falls-through-to-expo',
        enters: ['expo_module'],
        build: () => ({
          hasExplicit: true,
          explicitAvail: false,
          hasExpo: true,
          hasTurbo: true,
          turboThrows: false,
          hasLegacy: true,
          isExpoGo: false,
          useEventEmitter: true,
          directReturnsSub: true,
        }),
      },
      {
        name: 'turbo-throws-falls-through-to-legacy',
        enters: ['legacy_native_module'],
        build: () => ({
          hasExplicit: false,
          explicitAvail: false,
          hasExpo: false,
          hasTurbo: true,
          turboThrows: true,
          hasLegacy: true,
          isExpoGo: false,
          useEventEmitter: false,
          directReturnsSub: false,
        }),
      },
      {
        name: 'turbo-proxy-selected',
        enters: ['turbo_module'],
        build: () => ({
          hasExplicit: false,
          explicitAvail: false,
          hasExpo: false,
          hasTurbo: true,
          turboThrows: false,
          hasLegacy: true,
          isExpoGo: false,
          useEventEmitter: false,
          directReturnsSub: true,
        }),
      },
      {
        name: 'expo-go-none-fallback',
        enters: ['none'],
        build: () => ({
          hasExplicit: false,
          explicitAvail: false,
          hasExpo: false,
          hasTurbo: false,
          turboThrows: false,
          hasLegacy: false,
          isExpoGo: true,
          useEventEmitter: false,
          directReturnsSub: true,
        }),
      },
      {
        name: 'explicit-selected',
        enters: ['explicit'],
        build: () => ({
          hasExplicit: true,
          explicitAvail: true,
          hasExpo: true,
          hasTurbo: true,
          turboThrows: false,
          hasLegacy: true,
          isExpoGo: false,
          useEventEmitter: true,
          directReturnsSub: true,
        }),
      },
    ],
  },
  model: (h) => {
    const backend: NativeReplayBackend =
      h.hasExplicit && h.explicitAvail
        ? 'explicit'
        : h.hasExpo
          ? 'expo_module'
          : h.hasTurbo && !h.turboThrows
            ? 'turbo_module'
            : h.hasLegacy
              ? 'legacy_native_module'
              : 'none'
    const available = backend !== 'none'
    return {
      available,
      backend,
      reason: available ? undefined : h.isExpoGo ? 'expo_go_unavailable' : 'native_module_unavailable',
      eventsOk: true,
      discoveryEdgesOk: true,
    }
  },
  driver: (h, observe) => {
    try {
      resetReactNativeRuntime()
      const explicitCtrl = h.hasExplicit
        ? createFakeNativeReplayBridge({
            available: h.explicitAvail,
            returnSubscription: h.directReturnsSub,
          })
        : undefined
      const expoCtrl = h.hasExpo
        ? createFakeNativeReplayBridge({ available: true, returnSubscription: h.directReturnsSub })
        : undefined
      const turboCtrl = h.hasTurbo
        ? createFakeNativeReplayBridge({ available: true, returnSubscription: h.directReturnsSub })
        : undefined
      const legacyCtrl = h.hasLegacy
        ? createFakeNativeReplayBridge({ available: true, returnSubscription: h.directReturnsSub })
        : undefined

      const env = {
        expoModules: expoCtrl ? { RatataReplay: expoCtrl.bridge } : undefined,
        TurboModuleRegistry: h.turboThrows
          ? {
              get: () => {
                throw new Error('turbo_boom')
              },
            }
          : undefined,
        __turboModuleProxy: !h.turboThrows && turboCtrl ? () => turboCtrl.bridge : undefined,
        NativeModules: legacyCtrl
          ? { RatataReplay: legacyCtrl.bridge }
          : { RatataReplay: { bad: true } },
        expoConstants: h.isExpoGo ? { executionEnvironment: 'storeClient' } : undefined,
      }

      const res = discoverNativeReplayModule(env, explicitCtrl?.bridge)
      const validBackends = new Set([
        'explicit',
        'expo_module',
        'turbo_module',
        'legacy_native_module',
        'none',
      ])
      if (validBackends.has(res.backend)) observe('reach', res.backend)

      let eventsOk = true
      if (res.module) {
        const targetCtrl =
          res.backend === 'explicit'
            ? explicitCtrl!
            : res.backend === 'expo_module'
              ? expoCtrl!
              : res.backend === 'turbo_module'
                ? turboCtrl!
                : legacyCtrl!
        let chunksSeen = 0
        let statusesSeen = 0
        let errorsSeen = 0
        let emitterRemoved = 0
        let emitterCtors = 0
        const emitterListeners = new Map<string, (p: unknown) => void>()
        class FakeEmitter {
          constructor(_mod: unknown) {
            emitterCtors += 1
          }
          addListener(name: string, cb: (p: unknown) => void) {
            emitterListeners.set(name, cb)
            return h.directReturnsSub
              ? {
                  remove() {
                    emitterListeners.delete(name)
                    emitterRemoved += 1
                  },
                }
              : () => {
                  emitterListeners.delete(name)
                  emitterRemoved += 1
                }
          }
        }
        const usesEmitter = h.useEventEmitter && res.backend !== 'expo_module'
        const unsub = subscribeNativeReplayEvents(
          res.module,
          {
            onChunk: () => {
              chunksSeen += 1
            },
            onStatusChange: () => {
              statusesSeen += 1
            },
            onError: () => {
              errorsSeen += 1
            },
          },
          h.useEventEmitter ? { NativeEventEmitter: FakeEmitter } : undefined,
          res.backend,
        )
        const dummyChunk: NativeSpooledChunk = {
          chunkId: 'c1',
          sessionId: 's1',
          windowId: 'w1',
          chunkSeq: 0,
          byteLength: 0,
          hasFullSnapshot: false,
          isFinal: false,
          payloadBytes: new Uint8Array(0),
        }
        if (usesEmitter) {
          emitterListeners.get('onReplayChunk')?.(dummyChunk)
          emitterListeners.get('onReplayStatusChange')?.(targetCtrl.status)
          emitterListeners.get('onReplayError')?.({
            code: 'e',
            message: 'm',
            fatal: false,
            consecutiveErrors: 1,
          })
        } else {
          targetCtrl.emitChunk(dummyChunk)
          targetCtrl.emitStatus(targetCtrl.status)
          targetCtrl.emitError({ code: 'e', message: 'm', fatal: false, consecutiveErrors: 1 })
        }
        unsub()
        unsub()
        // Emit again after unsub: direct subscription must NOT fire!
        if (!usesEmitter && h.directReturnsSub) {
          targetCtrl.emitChunk(dummyChunk)
        }
        const removeCalls = targetCtrl.calls.filter((c) => c.method === 'removeListeners')
        const partialAddBefore = targetCtrl.calls.filter((c) => c.method === 'addListener').length
        const partialUnsub = subscribeNativeReplayEvents(res.module, {}, undefined, res.backend)
        partialUnsub()
        const partialAddAfter = targetCtrl.calls.filter((c) => c.method === 'addListener').length
        eventsOk =
          chunksSeen === 1 &&
          statusesSeen === 1 &&
          errorsSeen === 1 &&
          partialAddBefore === partialAddAfter &&
          (usesEmitter ? emitterCtors === 1 && emitterRemoved === 3 : emitterCtors === 0) &&
          (usesEmitter || h.directReturnsSub
            ? removeCalls.length === 0
            : removeCalls.length === 1 && removeCalls[0]?.args[0] === 3)
      }

      // Discovery edges: throwing isAvailable, missing each required method, expo.modules, reactNative.TurboModuleRegistry/NativeModules
      const fullBridge = createFakeNativeReplayBridge({ available: true }).bridge
      const throwingBridge = {
        ...fullBridge,
        isAvailable: () => {
          throw new Error('avail_err')
        },
      }
      const requiredMethods = [
        'isAvailable',
        'getStatus',
        'startCapture',
        'stopCapture',
        'flushChunks',
        'drainSpool',
        'ackSpoolChunk',
      ] as const
      const partialBridgesRejected = requiredMethods.every((missing) => {
        const clone: Record<string, unknown> = { ...fullBridge }
        delete clone[missing]
        return !discoverNativeReplayModule({ nativeReplayBridge: clone as unknown as typeof fullBridge }).available
      })
      const expoViaGlobal = discoverNativeReplayModule({
        expo: { modules: { RatataReplay: fullBridge } },
      })
      const expoEmptyObj = discoverNativeReplayModule({ expo: {} })
      const turboDirect = discoverNativeReplayModule({
        TurboModuleRegistry: { get: (n) => (n === 'RatataReplay' ? fullBridge : null) },
      })
      const turboViaRn = discoverNativeReplayModule({
        reactNative: { TurboModuleRegistry: { get: (n) => (n === 'RatataReplay' ? fullBridge : null) } },
      })
      const legacyViaRn = discoverNativeReplayModule({
        reactNative: { NativeModules: { RatataReplay: fullBridge } },
      })
      // F4: Hostile throwing Proxy containers (expoModules, expo.modules, NativeModules, explicitBridge) & hostile subscribe/unsubscribe!
      const throwingProxy = new Proxy(
        {},
        {
          get() {
            throw new Error('proxy_getter_boom')
          },
        },
      )
      const proxyExpoFallsThrough = discoverNativeReplayModule({
        expoModules: throwingProxy as Readonly<Record<string, unknown>>,
        expo: { modules: { RatataReplay: fullBridge } },
      })
      const proxyExpoGetterObj: { readonly modules?: Readonly<Record<string, unknown>> } = {}
      Object.defineProperty(proxyExpoGetterObj, 'modules', {
        get() {
          throw new Error('expo_modules_getter_boom')
        },
      })
      const proxyAllSafe = discoverNativeReplayModule(
        {
          expoModules: throwingProxy as Readonly<Record<string, unknown>>,
          expo: proxyExpoGetterObj,
          NativeModules: throwingProxy as Readonly<Record<string, unknown>>,
          expoConstants: { executionEnvironment: 'storeClient' },
        },
        throwingProxy as unknown as typeof fullBridge,
      )
      const nonObjExpoSafe = discoverNativeReplayModule({
        expo: 'not_an_object' as unknown as { readonly modules?: Readonly<Record<string, unknown>> },
        expoModules: null as unknown as Readonly<Record<string, unknown>>,
      })

      // Throwing NativeEventEmitter constructor -> safe no-op unsubscribe
      class ThrowingCtorEmitter {
        constructor(_m: unknown) {
          throw new Error('ctor_boom')
        }
        addListener(): () => void {
          return () => {}
        }
      }
      const ctorThrowUnsub = subscribeNativeReplayEvents(
        fullBridge,
        { onChunk: () => {} },
        { NativeEventEmitter: ThrowingCtorEmitter },
      )
      ctorThrowUnsub()

      // Mid-registration throw cleans up already-registered listener (both emitter and direct void addListener)
      let emitterRolledBack = 0
      let emitterAddCount = 0
      class PartialThrowEmitter {
        constructor(_m: unknown) {}
        addListener(): { remove(): void } {
          emitterAddCount += 1
          if (emitterAddCount === 2) throw new Error('add_2_boom')
          return {
            remove() {
              emitterRolledBack += 1
            },
          }
        }
      }
      const partialEmitterUnsub = subscribeNativeReplayEvents(
        fullBridge,
        { onChunk: () => {}, onStatusChange: () => {} },
        { NativeEventEmitter: PartialThrowEmitter },
      )
      partialEmitterUnsub()

      let directRemoveCounts: number[] = []
      let directAddCount = 0
      const partialDirectMod = {
        ...fullBridge,
        addListener: () => {
          directAddCount += 1
          if (directAddCount === 2) throw new Error('direct_add_2_boom')
          return undefined
        },
        removeListeners: (c: number) => {
          directRemoveCounts.push(c)
        },
      }
      const partialDirectUnsub = subscribeNativeReplayEvents(partialDirectMod, {
        onChunk: () => {},
        onStatusChange: () => {},
      })
      partialDirectUnsub()

      // Throwing sub.remove / fn sub / module.removeListeners during detach must still clean remaining subs and never throw or double-remove!
      let secondSubRemoved = false
      let throwEmitterIdx = 0
      class ThrowingDetachEmitter {
        constructor(_m: unknown) {}
        addListener() {
          throwEmitterIdx += 1
          if (throwEmitterIdx === 1) {
            return () => {
              throw new Error('fn_unsub_boom')
            }
          }
          if (throwEmitterIdx === 2) {
            return {
              remove() {
                throw new Error('obj_unsub_boom')
              },
            }
          }
          return {
            remove() {
              secondSubRemoved = true
            },
          }
        }
      }
      const throwingDetachUnsub = subscribeNativeReplayEvents(
        fullBridge,
        { onChunk: () => {}, onStatusChange: () => {}, onError: () => {} },
        { NativeEventEmitter: ThrowingDetachEmitter },
      )
      throwingDetachUnsub()

      let throwingRemoveListenersCalls = 0
      const throwingRemoveMod = {
        ...fullBridge,
        addListener: () => undefined,
        removeListeners: () => {
          throwingRemoveListenersCalls += 1
          throw new Error('remove_listeners_boom')
        },
      }
      const throwingRemUnsub = subscribeNativeReplayEvents(throwingRemoveMod, { onChunk: () => {} })
      throwingRemUnsub()
      throwingRemUnsub()

      // G5: Hostile async-rejecting isAvailable() MUST be rejected as unavailable AND attach .catch() (0 unhandledRejection)!
      const trackedAvail = makeTrackedRejectedPromise('async_is_available_boom')
      const asyncRejectBridge = {
        ...fullBridge,
        isAvailable: () => trackedAvail.promise as unknown as boolean,
      }
      const asyncRejectRes = discoverNativeReplayModule(undefined, asyncRejectBridge)
      const asyncAvailHandled = !asyncRejectRes.available && trackedAvail.isHandled()
      if (!trackedAvail.isHandled()) trackedAvail.suppress()
      const asyncResolveBridge = {
        ...fullBridge,
        isAvailable: () => Promise.resolve(true) as unknown as boolean,
      }
      const asyncResolveRejected = !discoverNativeReplayModule(undefined, asyncResolveBridge).available
      // G6: Hostile throwing root expo Proxy (without expoConstants) degrades cleanly to native_module_unavailable!
      const hostileRootExpoRes = discoverNativeReplayModule({
        expo: throwingProxy as unknown as { readonly modules?: Readonly<Record<string, unknown>> },
      })

      // K3 (W6-3 / X7): subscribeNativeReplayEvents() enforces a detached gate across ALL 3 channels on BOTH module.addListener and NativeEventEmitter (even when remove()/removeListeners() throws or ignores detach)!
      const k3DirectCaptured = new Map<string, (p: unknown) => void>()
      let k3DirectChunks = 0
      let k3DirectStatuses = 0
      let k3DirectErrors = 0
      const k3DirectMod = {
        ...fullBridge,
        addListener: (eventName: string, listener?: (payload: unknown) => void) => {
          if (listener) k3DirectCaptured.set(eventName, listener)
          return undefined
        },
        removeListeners: () => {
          throw new Error('k3_direct_remove_boom')
        },
      }
      const k3DirectUnsub = subscribeNativeReplayEvents(k3DirectMod, {
        onChunk: () => { k3DirectChunks += 1 },
        onStatusChange: () => { k3DirectStatuses += 1 },
        onError: () => { k3DirectErrors += 1 },
      })
      k3DirectCaptured.get('onReplayChunk')?.({})
      k3DirectCaptured.get('onReplayStatusChange')?.({})
      k3DirectCaptured.get('onReplayError')?.({})
      k3DirectUnsub()
      k3DirectCaptured.get('onReplayChunk')?.({})
      k3DirectCaptured.get('onReplayStatusChange')?.({})
      k3DirectCaptured.get('onReplayError')?.({})
      const k3DirectGateOk =
        k3DirectChunks === 1 && k3DirectStatuses === 1 && k3DirectErrors === 1

      let k3DirectSubRemoved = 0
      const k3DirectSubCaptured = new Map<string, (p: unknown) => void>()
      let k3DirectSubFires = 0
      const k3DirectSubMod = {
        ...fullBridge,
        addListener: (eventName: string, listener?: (payload: unknown) => void) => {
          if (listener) k3DirectSubCaptured.set(eventName, listener)
          return {
            remove() {
              k3DirectSubRemoved += 1
            },
          }
        },
      }
      const k3DirectSubUnsub = subscribeNativeReplayEvents(k3DirectSubMod, {
        onChunk: () => { k3DirectSubFires += 1 },
        onStatusChange: () => { k3DirectSubFires += 1 },
        onError: () => { k3DirectSubFires += 1 },
      })
      k3DirectSubUnsub()
      k3DirectSubCaptured.get('onReplayChunk')?.({})
      k3DirectSubCaptured.get('onReplayStatusChange')?.({})
      k3DirectSubCaptured.get('onReplayError')?.({})
      const k3DirectSubRemoveOk = k3DirectSubRemoved === 3 && k3DirectSubFires === 0

      const k3EmitterCaptured = new Map<string, (p: unknown) => void>()
      let k3EmitterChunks = 0
      let k3EmitterStatuses = 0
      let k3EmitterErrors = 0
      class K3ThrowingRemoveEmitter {
        constructor(_m: unknown) {}
        addListener(name: string, cb: (p: unknown) => void) {
          k3EmitterCaptured.set(name, cb)
          return {
            remove() {
              throw new Error('k3_emitter_remove_boom')
            },
          }
        }
      }
      const k3EmitterUnsub = subscribeNativeReplayEvents(
        fullBridge,
        {
          onChunk: () => { k3EmitterChunks += 1 },
          onStatusChange: () => { k3EmitterStatuses += 1 },
          onError: () => { k3EmitterErrors += 1 },
        },
        { NativeEventEmitter: K3ThrowingRemoveEmitter },
      )
      k3EmitterCaptured.get('onReplayChunk')?.({})
      k3EmitterCaptured.get('onReplayStatusChange')?.({})
      k3EmitterCaptured.get('onReplayError')?.({})
      k3EmitterUnsub()
      k3EmitterCaptured.get('onReplayChunk')?.({})
      k3EmitterCaptured.get('onReplayStatusChange')?.({})
      k3EmitterCaptured.get('onReplayError')?.({})
      const k3EmitterGateOk =
        k3EmitterChunks === 1 && k3EmitterStatuses === 1 && k3EmitterErrors === 1

      // B-1: backend === 'expo_module' OR module without removeListeners subscribes directly via 2-arg module.addListener even when RN.NativeEventEmitter is present; turbo_module & legacy_native_module continue using RN.NativeEventEmitter!
      let b1EmitterCtors = 0
      const b1EmitterListeners = new Map<string, (p: unknown) => void>()
      class B1SpyEmitter {
        constructor(_m: unknown) {
          b1EmitterCtors += 1
        }
        addListener(name: string, cb: (p: unknown) => void) {
          b1EmitterListeners.set(name, cb)
          return {
            remove() {
              b1EmitterListeners.delete(name)
            },
          }
        }
      }
      const b1ExpoCtrl = createFakeNativeReplayBridge({ available: true })
      const b1DirectArgCounts: number[] = []
      const b1ExpoSpyMod = {
        ...b1ExpoCtrl.bridge,
        addListener(eventName: string, listener?: (payload: unknown) => void) {
          b1DirectArgCounts.push(arguments.length)
          return b1ExpoCtrl.bridge.addListener(eventName, listener)
        },
      }
      let b1ExpoChunks = 0
      let b1ExpoStatuses = 0
      let b1ExpoErrors = 0
      const b1ExpoUnsub = subscribeNativeReplayEvents(
        b1ExpoSpyMod,
        {
          onChunk: () => { b1ExpoChunks += 1 },
          onStatusChange: () => { b1ExpoStatuses += 1 },
          onError: () => { b1ExpoErrors += 1 },
        },
        { reactNative: { NativeEventEmitter: B1SpyEmitter } },
        'expo_module',
      )
      const b1Chunk: NativeSpooledChunk = {
        chunkId: 'b1_c',
        sessionId: 's1',
        windowId: 'w1',
        chunkSeq: 0,
        byteLength: 0,
        hasFullSnapshot: false,
        isFinal: false,
        payloadBytes: new Uint8Array(0),
      }
      b1ExpoCtrl.emitChunk(b1Chunk)
      b1ExpoCtrl.emitStatus(b1ExpoCtrl.status)
      b1ExpoCtrl.emitError({ code: 'b1_e', message: 'm', fatal: false, consecutiveErrors: 1 })
      b1ExpoUnsub()
      b1ExpoCtrl.emitChunk(b1Chunk)
      const b1ExpoDirectOk =
        b1EmitterCtors === 0 &&
        b1DirectArgCounts.length === 3 &&
        b1DirectArgCounts.every((n) => n === 2) &&
        b1ExpoChunks === 1 &&
        b1ExpoStatuses === 1 &&
        b1ExpoErrors === 1

      // Real Expo JSI shape (no removeListeners method) bypasses NativeEventEmitter even without backend arg!
      const b1JsiCtrl = createFakeNativeReplayBridge({ available: true })
      const b1JsiMod = { ...b1JsiCtrl.bridge } as Record<string, unknown>
      delete b1JsiMod['removeListeners']
      let b1JsiChunks = 0
      let b1JsiStatuses = 0
      let b1JsiErrors = 0
      const b1JsiUnsub = subscribeNativeReplayEvents(
        b1JsiMod as unknown as typeof fullBridge,
        {
          onChunk: () => { b1JsiChunks += 1 },
          onStatusChange: () => { b1JsiStatuses += 1 },
          onError: () => { b1JsiErrors += 1 },
        },
        { NativeEventEmitter: B1SpyEmitter },
      )
      b1JsiCtrl.emitChunk(b1Chunk)
      b1JsiCtrl.emitStatus(b1JsiCtrl.status)
      b1JsiCtrl.emitError({ code: 'b1_jsi', message: 'm', fatal: false, consecutiveErrors: 1 })
      b1JsiUnsub()
      const b1NoRemoveListenersDirectOk =
        b1EmitterCtors === 0 && b1JsiChunks === 1 && b1JsiStatuses === 1 && b1JsiErrors === 1

      // turbo_module & legacy_native_module with removeListeners continue using NativeEventEmitter!
      let b1TurboCount = 0
      let b1LegacyCount = 0
      const b1TurboUnsub = subscribeNativeReplayEvents(
        fullBridge,
        { onChunk: () => { b1TurboCount += 1 } },
        { NativeEventEmitter: B1SpyEmitter },
        'turbo_module',
      )
      b1EmitterListeners.get('onReplayChunk')?.(b1Chunk)
      b1TurboUnsub()
      const b1LegacyUnsub = subscribeNativeReplayEvents(
        fullBridge,
        { onChunk: () => { b1LegacyCount += 1 } },
        { NativeEventEmitter: B1SpyEmitter },
        'legacy_native_module',
      )
      b1EmitterListeners.get('onReplayChunk')?.(b1Chunk)
      b1LegacyUnsub()
      const b1TurboLegacyEmitterOk = b1EmitterCtors === 2 && b1TurboCount === 1 && b1LegacyCount === 1

      const fnWithMethods = Object.assign(() => {}, fullBridge)
      const discoveryEdgesOk =
        !discoverNativeReplayModule(undefined, throwingBridge).available &&
        !discoverNativeReplayModule(undefined, fnWithMethods as unknown as typeof fullBridge).available &&
        !discoverNativeReplayModule({ nativeReplayBridge: null as unknown as typeof fullBridge }).available &&
        !discoverNativeReplayModule({ nativeReplayBridge: 'bad' as unknown as typeof fullBridge }).available &&
        partialBridgesRejected &&
        expoViaGlobal.backend === 'expo_module' &&
        expoViaGlobal.module === fullBridge &&
        !expoEmptyObj.available &&
        turboDirect.backend === 'turbo_module' &&
        turboDirect.module === fullBridge &&
        turboViaRn.backend === 'turbo_module' &&
        turboViaRn.module === fullBridge &&
        legacyViaRn.backend === 'legacy_native_module' &&
        legacyViaRn.module === fullBridge &&
        proxyExpoFallsThrough.backend === 'expo_module' &&
        proxyExpoFallsThrough.module === fullBridge &&
        !proxyAllSafe.available &&
        proxyAllSafe.reason === 'expo_go_unavailable' &&
        !nonObjExpoSafe.available &&
        emitterRolledBack === 1 &&
        directRemoveCounts.length === 1 &&
        directRemoveCounts[0] === 1 &&
        secondSubRemoved &&
        throwingRemoveListenersCalls === 1 &&
        asyncAvailHandled &&
        asyncResolveRejected &&
        !hostileRootExpoRes.available &&
        hostileRootExpoRes.reason === 'native_module_unavailable' &&
        k3DirectGateOk &&
        k3DirectSubRemoveOk &&
        k3EmitterGateOk &&
        b1ExpoDirectOk &&
        b1NoRemoveListenersDirectOk &&
        b1TurboLegacyEmitterOk

      observe('result', {
        available: res.available,
        backend: res.backend,
        reason: res.reason,
        eventsOk,
        discoveryEdgesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'native bridge discovery and event subscription invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'native bridge discovery and event subscription invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects wrong backend precedence',
      law: 'native bridge discovery and event subscription invariants',
      history: { constructed: 'explicit-unavailable-falls-through-to-expo' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), backend: 'legacy_native_module' } }
            : o,
        ),
    },
  ],
})

oracleProperty({
  id: 'base64-decode-chunk-payload-resolution-and-rtrp-golden-vectors',
  owns: ['src/replay-bridge.ts'],
  law: {
    statement:
      'decodeBase64ToBytes roundtrips arbitrary byte buffers strictly under RFC 4648 and rejects malformed inputs/non-zero pad bits; resolveChunkPayloadBytes prefers payloadBytes over payloadBase64 and checks exact byteLength; and validateRtrpEnvelopeQuick validates all 6 valid spec/rtrp-vectors/ golden vectors, rejects all 8 envelope-invalid golden vectors with exact canonical error codes, and rejects every synthetic header violation.',
    authority: 'docs/protocol.md §4.3, SCOPE.md §2, spec/rtrp-vectors/manifest.json',
    limits: 'O(1) envelope + CRC-32 validation without full payload decompression.',
  },
  histories: {
    arbitrary: fc.record({
      rawBytes: fc.uint8Array({ minLength: 0, maxLength: 64 }),
      preferRaw: fc.boolean(),
      badB64: fc.constantFrom(
        'abc',
        'ab!d',
        'ab=d',
        'ab==',
        'abd=',
        '====',
        'a===',
        'é===',
        'Aé==',
        'AAé=',
        'AAAé',
        'A=AA',
        'AA=A',
      ),
      syntheticFault: fc.constantFrom(
        'truncated_prefix' as const,
        'header_too_short_min' as const,
        'truncated_header' as const,
        'invalid_time_range' as const,
        'invalid_platform' as const,
        'invalid_orientation' as const,
        'sdk_version_too_long' as const,
        'header_too_short_sdk' as const,
        'invalid_utf8_sdk' as const,
        'length_mismatch_none' as const,
        'trailing_bytes' as const,
        'valid_with_subarray_and_unicode_sdk' as const,
      ),
    }),
    runs: 35,
    fixedSeeds: [42, 404],
    bases: 1,
    states: ['golden-vectors-checked', 'raw-bytes-preferred', 'b64-decoded'],
    constructed: [
      {
        name: 'subarray-unicode-sdk-and-raw-preference',
        enters: ['golden-vectors-checked', 'raw-bytes-preferred'],
        build: () => ({
          rawBytes: new Uint8Array([0, 1, 2, 254, 255]),
          preferRaw: true,
          badB64: 'ab==',
          syntheticFault: 'valid_with_subarray_and_unicode_sdk' as const,
        }),
      },
      {
        name: 'invalid-utf8-sdk-and-b64-fallback',
        enters: ['golden-vectors-checked', 'b64-decoded'],
        build: () => ({
          rawBytes: new Uint8Array([10, 20, 30, 40]),
          preferRaw: false,
          badB64: 'abd=',
          syntheticFault: 'invalid_utf8_sdk' as const,
        }),
      },
      {
        name: 'length-mismatch-none',
        enters: ['golden-vectors-checked'],
        build: () => ({
          rawBytes: new Uint8Array([1]),
          preferRaw: false,
          badB64: 'ab!d',
          syntheticFault: 'length_mismatch_none' as const,
        }),
      },
    ],
  },
  model: (h) => ({
    decodedHex: Array.from(h.rawBytes).join(','),
    resolvedHex: Array.from(h.rawBytes).join(','),
    mismatchNull: true,
    badDecNull: true,
    validVectorErrors: [] as string[],
    invalidVectorErrors: [] as string[],
    synError:
      h.syntheticFault === 'truncated_prefix' || h.syntheticFault === 'truncated_header'
        ? 'truncated'
        : h.syntheticFault === 'header_too_short_min' || h.syntheticFault === 'header_too_short_sdk'
          ? 'header_too_short'
          : h.syntheticFault === 'invalid_utf8_sdk'
            ? 'invalid_utf8'
            : h.syntheticFault === 'length_mismatch_none'
              ? 'length_mismatch'
              : h.syntheticFault === 'valid_with_subarray_and_unicode_sdk'
                ? null
                : h.syntheticFault,
    crcCheck: 0xcbf43926,
    capsCorrect: true,
    edgesOk: true,
  }),
  driver: (h, observe) => {
    try {
      const b64 = encodeBytesToBase64(h.rawBytes)
      const decoded = decodeBase64ToBytes(b64)
      const badDec = decodeBase64ToBytes(h.badB64)

      const chunk: NativeSpooledChunk = {
        chunkId: 'c1',
        sessionId: '0195c000-0000-7000-8000-000000000001',
        windowId: '0195c000-0000-7000-8000-000000000002',
        chunkSeq: 0,
        byteLength: h.rawBytes.byteLength,
        hasFullSnapshot: true,
        isFinal: false,
        payloadBytes: h.preferRaw ? h.rawBytes : undefined,
        payloadBase64: h.preferRaw ? 'INVALID!!!' : b64,
      }
      const resolved = resolveChunkPayloadBytes(chunk)
      const mismatchResolved = resolveChunkPayloadBytes({ ...chunk, byteLength: h.rawBytes.byteLength + 1 })
      observe('reach', h.preferRaw ? 'raw-bytes-preferred' : 'b64-decoded')

      const validVectorErrors: string[] = []
      for (const v of MANIFEST.valid) {
        const raw = new Uint8Array(readFileSync(resolve(VECTORS_DIR, v.file)))
        const res = validateRtrpEnvelopeQuick(raw)
        if (!res.ok) {
          validVectorErrors.push(`${v.name}:${res.error}`)
        } else if (
          res.header.totalByteLength !== v.file_bytes ||
          res.header.uncompressedLen !== v.uncompressed_len ||
          res.header.compressedLen !== v.compressed_len ||
          res.header.compression !== v.compression ||
          res.header.captureMode !== v.capture_mode ||
          res.header.hasCrc32 !== v.has_crc32
        ) {
          validVectorErrors.push(`${v.name}:header_mismatch`)
        }
      }

      const invalidVectorErrors: string[] = []
      for (const v of MANIFEST.invalid) {
        if (!ENVELOPE_ERRORS.has(v.expected_error)) continue
        const raw = new Uint8Array(readFileSync(resolve(VECTORS_DIR, v.file)))
        const res = validateRtrpEnvelopeQuick(raw)
        if (res.ok || res.error !== v.expected_error) {
          invalidVectorErrors.push(`${v.name}:got=${res.ok ? 'ok' : res.error}`)
        }
      }
      observe('reach', 'golden-vectors-checked')

      let synBytes: Uint8Array
      if (h.syntheticFault === 'truncated_prefix') {
        synBytes = new Uint8Array([0x52, 0x54, 0x52, 0x50])
      } else if (h.syntheticFault === 'header_too_short_min') {
        synBytes = makeValidRtrpBytes()
        new DataView(synBytes.buffer).setUint16(6, 40, true)
      } else if (h.syntheticFault === 'truncated_header') {
        synBytes = makeValidRtrpBytes().slice(0, 20)
      } else if (h.syntheticFault === 'invalid_time_range') {
        synBytes = makeValidRtrpBytes({ baseTsMs: 2_000, endTsMs: 1_000 })
      } else if (h.syntheticFault === 'invalid_platform') {
        synBytes = makeValidRtrpBytes({ platform: 9 })
      } else if (h.syntheticFault === 'invalid_orientation') {
        synBytes = makeValidRtrpBytes({ orientation: 4 })
      } else if (h.syntheticFault === 'sdk_version_too_long') {
        synBytes = makeValidRtrpBytes({ sdkVersion: 'x'.repeat(33) })
      } else if (h.syntheticFault === 'header_too_short_sdk') {
        synBytes = makeValidRtrpBytes({ sdkVersion: 'abcde' })
        new DataView(synBytes.buffer).setUint16(6, 70, true)
      } else if (h.syntheticFault === 'invalid_utf8_sdk') {
        synBytes = makeValidRtrpBytes({ sdkVersion: 'abcd' })
        synBytes[69] = 0xff
        synBytes[70] = 0xfe
      } else if (h.syntheticFault === 'length_mismatch_none') {
        synBytes = makeValidRtrpBytes({ compression: 0, uncompressedLen: 99 })
      } else if (h.syntheticFault === 'trailing_bytes') {
        const base = makeValidRtrpBytes()
        synBytes = new Uint8Array(base.length + 1)
        synBytes.set(base, 0)
      } else {
        const inner = makeValidRtrpBytes({
          sdkVersion: 'rn-é-日-\u{1f680}',
          compression: 2,
          hasCrc32: false,
        })
        const padded = new Uint8Array(inner.length + 5)
        padded.set(inner, 3)
        synBytes = padded.subarray(3, 3 + inner.length)
      }
      const synRes = validateRtrpEnvelopeQuick(synBytes)

      // Exhaustive UTF-8/magic/boundary header checks with strict res.ok === false
      // Note: uncompressedLen = 0x00008080 (32896 <= 2MiB) puts 0x80, 0x80 immediately after sdkVersion
      // so missing bounds checks (i >= end / i+1 >= end / i+2 >= end) would decode past end into 0x80!
      const utf8BadPayloads: ReadonlyArray<ReadonlyArray<number>> = [
        [0x80],
        [0x81, 0x90, 0x80, 0x80],
        [0xc1, 0x80],
        [0xc2],
        [0xc2, 0x00],
        [0xe0, 0x80],
        [0xe0, 0x80, 0x80],
        [0xe1, 0x80],
        [0xe1, 0x00, 0x80],
        [0xe1, 0x80, 0x00],
        [0xed, 0xa0, 0x80],
        [0xed, 0xbf, 0xbf],
        [0xf0, 0x90, 0x80],
        [0xf0, 0x80, 0x80, 0x80],
        [0xf1, 0x00, 0x80, 0x80],
        [0xf1, 0x80, 0x00, 0x80],
        [0xf1, 0x80, 0x80, 0x00],
        [0xf4, 0x90, 0x80, 0x80],
        [0xf5, 0x80, 0x80, 0x80],
      ]
      const utf8BadAllRejected = utf8BadPayloads.every((seq) => {
        const frame = makeValidRtrpBytes({
          sdkVersion: 'a'.repeat(seq.length),
          compression: 2,
          uncompressedLen: 0x00008080,
          hasCrc32: false,
        })
        frame.set(seq, 69)
        const r = validateRtrpEnvelopeQuick(frame)
        return r.ok === false && r.error === 'invalid_utf8'
      })
      // Exact valid UTF-8 boundary codepoints (1/2/3/4-byte min & max) decoded & verified verbatim!
      const boundaryUtf8 = '\x7f\x80\u07ff\u0800\uffff\u{10000}\u{10ffff}'
      const utf8ValidFrame = makeValidRtrpBytes({ sdkVersion: boundaryUtf8, hasCrc32: false })
      const utf8ValidRes = validateRtrpEnvelopeQuick(utf8ValidFrame)
      const synUnicodeOk =
        h.syntheticFault !== 'valid_with_subarray_and_unicode_sdk' ||
        (synRes.ok === true && synRes.header.sdkVersion === 'rn-é-日-\u{1f680}')

      const magicByteErrorsOk = [0, 1, 2, 3].every((idx) => {
        const f = makeValidRtrpBytes({ hasCrc32: false })
        f[idx] = 0x00
        const r = validateRtrpEnvelopeQuick(f)
        return r.ok === false && r.error === 'invalid_magic'
      })
      const fullHdrFrame = makeValidRtrpBytes({
        sessionIdHex: '0195c000-1111-7222-8333-444444444444',
        windowIdHex: '0195c000-aaaa-7bbb-8ccc-dddddddddddd',
        chunkSeq: 7,
        baseTsMs: 1_700_000_000_123,
        endTsMs: 1_700_000_000_123,
        platform: 1,
        viewportW: 412,
        viewportH: 915,
        densityX100: 275,
        orientation: 3,
        sdkVersion: 'a'.repeat(32),
        isFinal: true,
        hasFullSnapshot: false,
      })
      const fullHdrRes = validateRtrpEnvelopeQuick(fullHdrFrame)
      const minHdrZeroPayload = makeValidRtrpBytes({
        sdkVersion: '',
        payload: new Uint8Array(0),
        hasCrc32: false,
      })
      const minHdrRes = validateRtrpEnvelopeQuick(minHdrZeroPayload)
      const short48 = new Uint8Array(48)
      short48.set([0x52, 0x54, 0x52, 0x50, 1, 0, 40, 0], 0)
      const short48Res = validateRtrpEnvelopeQuick(short48)
      const eightByteBadMagic = new Uint8Array([0, 0, 0, 0, 1, 0, 69, 0])
      const eightByteRes = validateRtrpEnvelopeQuick(eightByteBadMagic)
      const exactMaxPayload = makeValidRtrpBytes({
        compression: 2,
        hasCrc32: false,
        uncompressedLen: RTRP_MAX_UNCOMPRESSED_LEN,
        payload: new Uint8Array(RTRP_MAX_COMPRESSED_LEN),
      })
      const exactMaxRes = validateRtrpEnvelopeQuick(exactMaxPayload)
      const platZero = makeValidRtrpBytes({ platform: 0, hasCrc32: false })
      const emptyChunkNull =
        resolveChunkPayloadBytes({
          chunkId: 'x',
          sessionId: 's',
          windowId: 'w',
          chunkSeq: 0,
          byteLength: 0,
          hasFullSnapshot: false,
          isFinal: false,
        }) === null
      const zeroB64 = decodeBase64ToBytes('AAAA')
      const emptyB64 = decodeBase64ToBytes('')
      const badB64AllNull = [
        'A==',
        'abc',
        'ab!d',
        'ab=d',
        'ab==',
        'abd=',
        '====',
        'a===',
        '\x80AAA',
        'A\x80AA',
        'AA\x80A',
        'AAA\x80',
        'A=AA',
        'AA=A',
      ].every((s) => decodeBase64ToBytes(s) === null)

      const edgesOk =
        utf8BadAllRejected &&
        utf8ValidRes.ok === true &&
        utf8ValidRes.header.sdkVersion === boundaryUtf8 &&
        synUnicodeOk &&
        magicByteErrorsOk &&
        emptyChunkNull &&
        badB64AllNull &&
        zeroB64 !== null &&
        zeroB64.length === 3 &&
        zeroB64[0] === 0 &&
        zeroB64[1] === 0 &&
        zeroB64[2] === 0 &&
        emptyB64 !== null &&
        emptyB64.length === 0 &&
        minHdrRes.ok === true &&
        short48Res.ok === false &&
        short48Res.error === 'header_too_short' &&
        eightByteRes.ok === false &&
        eightByteRes.error === 'invalid_magic' &&
        exactMaxRes.ok === true &&
        validateRtrpEnvelopeQuick(platZero).ok === false &&
        (synRes.ok === true || synRes.ok === false) &&
        fullHdrRes.ok === true &&
        fullHdrRes.header.sessionId === '0195c000-1111-7222-8333-444444444444' &&
        fullHdrRes.header.windowId === '0195c000-aaaa-7bbb-8ccc-dddddddddddd' &&
        fullHdrRes.header.chunkSeq === 7 &&
        fullHdrRes.header.baseTsMs === 1_700_000_000_123 &&
        fullHdrRes.header.endTsMs === 1_700_000_000_123 &&
        fullHdrRes.header.platform === 'android' &&
        fullHdrRes.header.viewportW === 412 &&
        fullHdrRes.header.viewportH === 915 &&
        fullHdrRes.header.densityX100 === 275 &&
        fullHdrRes.header.orientation === 'landscape_right' &&
        fullHdrRes.header.sdkVersion === 'a'.repeat(32) &&
        fullHdrRes.header.isFinal === true &&
        fullHdrRes.header.hasFullSnapshot === false

      observe('result', {
        decodedHex: decoded ? Array.from(decoded).join(',') : null,
        resolvedHex: resolved ? Array.from(resolved).join(',') : null,
        mismatchNull: mismatchResolved === null,
        badDecNull: badDec === null,
        validVectorErrors,
        invalidVectorErrors,
        synError: synRes.ok ? null : synRes.error,
        crcCheck: computeCrc32(new TextEncoder().encode('123456789')),
        capsCorrect: RTRP_MAX_UNCOMPRESSED_LEN === 2_097_152 && RTRP_MAX_COMPRESSED_LEN === 524_288,
        edgesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'base64 and RTRP golden vector envelope validation invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'base64 and RTRP golden vector envelope validation invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects bad CRC-32 checksum',
      law: 'base64 and RTRP golden vector envelope validation invariants',
      history: { constructed: 'subarray-unicode-sdk-and-raw-preference' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), crcCheck: 0 } }
            : o,
        ),
    },
  ],
})
