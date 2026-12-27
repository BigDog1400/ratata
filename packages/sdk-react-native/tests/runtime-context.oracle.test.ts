import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import { createFakeReactRuntime, getObs } from './test-helpers.js'
import {
  extractReactNativeContext,
  resolveMobilePlatform,
  SDK_NAME,
  SDK_VERSION,
  stripReservedCallerProperties,
} from '../src/context.js'
import {
  configureReactNativeRuntime,
  createElementDescriptor,
  getConfiguredReactRuntime,
  isExpoGoEnvironment,
  REACT_ELEMENT_TYPE,
  resetReactNativeRuntime,
  resolveReactNativeEnv,
} from '../src/runtime.js'
import type { CleanPropertyMap, PropertyMap, ReactNativeRuntimeEnv } from '../src/types.js'

interface RuntimeHistory {
  readonly useConfiguredReact: boolean
  readonly useOverrideReact: boolean
  readonly useConfiguredRn: boolean
  readonly useConfiguredEnv: boolean
  readonly useOverrideEnv: boolean
  readonly propKey: string | number | null
  readonly hasChildren: boolean
  readonly expoMode: 'none' | 'storeClient' | 'expoOwnership' | 'bare' | 'envExpoConstants'
}

const runtimeHistoryArb: fc.Arbitrary<RuntimeHistory> = fc.record({
  useConfiguredReact: fc.boolean(),
  useOverrideReact: fc.boolean(),
  useConfiguredRn: fc.boolean(),
  useConfiguredEnv: fc.boolean(),
  useOverrideEnv: fc.boolean(),
  propKey: fc.constantFrom('k1', 7, null),
  hasChildren: fc.boolean(),
  expoMode: fc.constantFrom(
    'none' as const,
    'storeClient' as const,
    'expoOwnership' as const,
    'bare' as const,
    'envExpoConstants' as const,
  ),
})

oracleProperty({
  id: 'rn-runtime-configuration-element-descriptor-and-expo-go-detection',
  owns: ['src/runtime.ts'],
  law: {
    statement:
      'configureReactNativeRuntime/resetReactNativeRuntime/resolveReactNativeEnv obey override > configuredEnv > configuredReactNative > globalThis precedence; createElementDescriptor delegates to active React runtime or returns a valid REACT_ELEMENT_TYPE descriptor with string/number key extraction; and isExpoGoEnvironment returns true iff executionEnvironment === storeClient or appOwnership === expo.',
    authority: 'PROJECT.md Feature #21 & SCOPE.md',
    limits: 'Uses injected ReactRuntimeLike and ReactNativeRuntimeEnv.',
  },
  histories: {
    arbitrary: runtimeHistoryArb,
    runs: 25,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: ['react-delegated', 'fallback-descriptor', 'expo-go-true', 'expo-go-false'],
    constructed: [
      {
        name: 'fallback-descriptor-with-numeric-key-and-expo-go',
        enters: ['fallback-descriptor', 'expo-go-true'],
        build: () => ({
          useConfiguredReact: false,
          useOverrideReact: false,
          useConfiguredRn: true,
          useConfiguredEnv: false,
          useOverrideEnv: false,
          propKey: 7,
          hasChildren: true,
          expoMode: 'storeClient' as const,
        }),
      },
      {
        name: 'override-react-and-bare-expo',
        enters: ['react-delegated', 'expo-go-false'],
        build: () => ({
          useConfiguredReact: true,
          useOverrideReact: true,
          useConfiguredRn: true,
          useConfiguredEnv: false,
          useOverrideEnv: true,
          propKey: null,
          hasChildren: false,
          expoMode: 'bare' as const,
        }),
      },
      {
        name: 'expo-ownership-detection',
        enters: ['expo-go-true'],
        build: () => ({
          useConfiguredReact: false,
          useOverrideReact: false,
          useConfiguredRn: false,
          useConfiguredEnv: false,
          useOverrideEnv: true,
          propKey: 'k1',
          hasChildren: false,
          expoMode: 'expoOwnership' as const,
        }),
      },
      {
        name: 'env-expo-constants-precedence',
        enters: ['expo-go-true'],
        build: () => ({
          useConfiguredReact: false,
          useOverrideReact: false,
          useConfiguredRn: false,
          useConfiguredEnv: true,
          useOverrideEnv: false,
          propKey: null,
          hasChildren: true,
          expoMode: 'envExpoConstants' as const,
        }),
      },
    ],
  },
  model: (h) => ({
    rtMatches: true,
    elTypeofMatches: true,
    elType: 'View',
    elFoo: 'bar',
    elChild: h.hasChildren ? 'child' : undefined,
    elKeyOk: true,
    expoGo:
      h.expoMode === 'storeClient' ||
      h.expoMode === 'expoOwnership' ||
      (h.expoMode === 'envExpoConstants' && h.useConfiguredEnv),
    resolvedOs: h.useOverrideEnv
      ? 'ios'
      : h.useConfiguredEnv
        ? 'android'
        : h.useConfiguredRn
          ? 'ios'
          : undefined,
    globalsAndRnEdgesOk: true,
    resetCleared: true,
  }),
  driver: (h, observe) => {
    try {
      resetReactNativeRuntime()
      const cfgReactH = createFakeReactRuntime()
      const envReactH = createFakeReactRuntime()
      const ovrReactH = createFakeReactRuntime()
      const cfgReact = cfgReactH.runtime
      const envReact = envReactH.runtime
      const ovrReact = ovrReactH.runtime

      const expoObj =
        h.expoMode === 'storeClient'
          ? { constants: { executionEnvironment: 'storeClient' } }
          : h.expoMode === 'expoOwnership'
            ? { constants: { appOwnership: 'expo' } }
            : h.expoMode === 'bare'
              ? { constants: { executionEnvironment: 'bare', appOwnership: 'standalone' } }
              : undefined
      const expoConstants =
        h.expoMode === 'envExpoConstants' ? { executionEnvironment: 'storeClient' } : undefined

      const cfgRn = {
        View: 'RNView',
        Platform: { OS: 'ios' },
        Dimensions: { get: () => ({ width: 390, height: 844, scale: 3 }) },
        AppState: { currentState: 'active' as const, addEventListener: () => ({ remove() {} }) },
        TurboModuleRegistry: { get: () => undefined },
        NativeModules: { X: 1 },
        NativeEventEmitter: class {
          addListener() {
            return { remove() {} }
          }
        },
      }
      const cfgEnv: ReactNativeRuntimeEnv = {
        react: envReact,
        Platform: { OS: 'android' },
        appVersion: '1.0.0',
        expoConstants,
      }
      const ovrEnv: ReactNativeRuntimeEnv = {
        Platform: { OS: 'ios' },
        appVersion: '2.0.0',
        expo: expoObj,
      }

      configureReactNativeRuntime({
        react: h.useConfiguredReact ? cfgReact : undefined,
        reactNative: h.useConfiguredRn ? cfgRn : undefined,
        env: h.useConfiguredEnv ? cfgEnv : undefined,
      })

      const activeRt = getConfiguredReactRuntime(h.useOverrideReact ? ovrReact : undefined)
      const resolved = resolveReactNativeEnv(
        h.useOverrideEnv ? ovrEnv : expoObj ? { expo: expoObj } : undefined,
      )
      const expoGo = isExpoGoEnvironment(
        h.useOverrideEnv ? ovrEnv : expoObj ? { expo: expoObj } : undefined,
      )
      observe('reach', expoGo ? 'expo-go-true' : 'expo-go-false')

      const props: Record<string, unknown> = { foo: 'bar' }
      if (h.propKey !== null) props['key'] = h.propKey
      const el = createElementDescriptor(
        'View',
        props,
        h.hasChildren ? 'child' : undefined,
        h.useOverrideReact ? ovrReact : undefined,
      )
      observe('reach', activeRt !== undefined ? 'react-delegated' : 'fallback-descriptor')

      const expectedRt = h.useOverrideReact
        ? ovrReact
        : h.useConfiguredReact
          ? cfgReact
          : h.useConfiguredEnv
            ? envReact
            : undefined
      const expectKey = h.propKey === null ? null : String(h.propKey)
      const activeDelegatedCalls =
        (h.useOverrideReact ? ovrReactH.createElementCalls() : 0) +
        (!h.useOverrideReact && h.useConfiguredReact ? cfgReactH.createElementCalls() : 0) +
        (!h.useOverrideReact && !h.useConfiguredReact && h.useConfiguredEnv
          ? envReactH.createElementCalls()
          : 0)
      const elKeyOk =
        activeRt !== undefined
          ? activeDelegatedCalls === 1
          : el.key === expectKey &&
            !('key' in el.props) &&
            (h.hasChildren ? el.props['children'] === 'child' : !('children' in el.props))

      const rnEdgesOk =
        !h.useConfiguredRn ||
        (resolved.reactNative === cfgRn &&
          resolved.Dimensions === cfgRn.Dimensions &&
          resolved.AppState === cfgRn.AppState &&
          resolved.TurboModuleRegistry === cfgRn.TurboModuleRegistry &&
          resolved.NativeModules === cfgRn.NativeModules &&
          resolved.NativeEventEmitter === cfgRn.NativeEventEmitter)

      // Test empty configure preservation, assignDefined ignoring undefined values, override.reactNative ?? configuredEnv.reactNative, globalThis expo/__turboModuleProxy
      configureReactNativeRuntime({})
      const stillSet =
        (!h.useConfiguredReact || getConfiguredReactRuntime() === cfgReact) &&
        (!h.useConfiguredRn || resolveReactNativeEnv().reactNative === cfgRn) &&
        (!h.useConfiguredEnv || resolveReactNativeEnv().appVersion === '1.0.0')

      const undefNotClobbered =
        !h.useConfiguredEnv || resolveReactNativeEnv({ appVersion: undefined }).appVersion === '1.0.0'
      const overrideRn = { View: 'OvrView', Platform: { OS: 'ios' } }
      const rnOvrPrecedence =
        resolveReactNativeEnv({ reactNative: overrideRn }).reactNative === overrideRn &&
        (!h.useConfiguredEnv
          ? resolveReactNativeEnv({ reactNative: overrideRn }).Platform?.OS === 'ios'
          : true)

      const gMut = globalThis as unknown as Record<string, unknown>
      const prevExpo = gMut['expo']
      const prevProxy = gMut['__turboModuleProxy']
      const sentinelExpo = { modules: { X: 1 } }
      const sentinelProxy = (): unknown => undefined
      let globalPassthroughOk = false
      try {
        gMut['expo'] = sentinelExpo
        gMut['__turboModuleProxy'] = sentinelProxy
        const gRes = resolveReactNativeEnv()
        globalPassthroughOk =
          gRes.expo === sentinelExpo && gRes.__turboModuleProxy === sentinelProxy
      } finally {
        if (prevExpo === undefined) delete gMut['expo']
        else gMut['expo'] = prevExpo
        if (prevProxy === undefined) delete gMut['__turboModuleProxy']
        else gMut['__turboModuleProxy'] = prevProxy
      }

      const globalsAndRnEdgesOk =
        rnEdgesOk &&
        stillSet &&
        undefNotClobbered &&
        rnOvrPrecedence &&
        globalPassthroughOk &&
        typeof REACT_ELEMENT_TYPE === 'symbol' &&
        Symbol.keyFor(REACT_ELEMENT_TYPE) === 'react.transitional.element' &&
        resolved.Math === globalThis.Math &&
        resolved.Date === globalThis.Date &&
        resolved.setTimeout === globalThis.setTimeout &&
        resolved.clearTimeout === globalThis.clearTimeout &&
        resolved.fetch === (globalThis as unknown as ReactNativeRuntimeEnv).fetch &&
        resolved.AbortController ===
          (globalThis as unknown as ReactNativeRuntimeEnv).AbortController &&
        resolved.crypto === (globalThis as unknown as ReactNativeRuntimeEnv).crypto &&
        (!h.useConfiguredReact || resolved.react === (h.useConfiguredEnv ? envReact : cfgReact))

      resetReactNativeRuntime()
      const freshResolved = resolveReactNativeEnv()
      const throwingExpoProxy = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile_expo_proxy')
          },
        },
      )
      const hostileExpoGoSafe =
        isExpoGoEnvironment({ expo: throwingExpoProxy as unknown as ReactNativeRuntimeEnv['expo'] }) === false &&
        isExpoGoEnvironment({
          expoConstants: throwingExpoProxy as unknown as ReactNativeRuntimeEnv['expoConstants'],
        }) === false
      const resetCleared =
        getConfiguredReactRuntime() === undefined &&
        !('react' in freshResolved) &&
        freshResolved.Platform === undefined &&
        freshResolved.reactNative === undefined &&
        freshResolved.appVersion === undefined &&
        isExpoGoEnvironment() === false &&
        hostileExpoGoSafe &&
        createElementDescriptor('Text', { key: 'x', a: 1 }).key === 'x' &&
        !('children' in createElementDescriptor('Text', { key: 'x', a: 1 }).props) &&
        createElementDescriptor('Text', { key: true, a: 1 }).key === null

      observe('result', {
        rtMatches: activeRt === expectedRt,
        elTypeofMatches: el.$$typeof === REACT_ELEMENT_TYPE && typeof el.$$typeof === 'symbol',
        elType: el.type,
        elFoo: el.props['foo'],
        elChild: el.props['children'],
        elKeyOk,
        expoGo,
        resolvedOs: resolved.Platform?.OS,
        globalsAndRnEdgesOk,
        resetCleared,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'runtime precedence and element descriptor invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'runtime precedence and element descriptor invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects wrong Expo Go detection',
      law: 'runtime precedence and element descriptor invariants',
      history: { constructed: 'fallback-descriptor-with-numeric-key-and-expo-go' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), expoGo: false } }
            : o,
        ),
    },
  ],
})

interface ContextHistory {
  readonly os: 'ios' | 'android' | 'macos' | '' | undefined
  readonly version: string | number | undefined
  readonly isTV: boolean
  readonly isPad: boolean
  readonly hasDimensions: boolean
  readonly screenW: number
  readonly screenH: number
  readonly winW: number
  readonly winH: number
  readonly scale: number
  readonly useExpoFallback: boolean
  readonly useOverrides: boolean
  readonly hasCallerProps: boolean
}

const contextHistoryArb: fc.Arbitrary<ContextHistory> = fc.record({
  os: fc.constantFrom('ios' as const, 'android' as const, 'macos' as const, '' as const, undefined),
  version: fc.constantFrom('18.2', 34, '   ', undefined),
  isTV: fc.boolean(),
  isPad: fc.boolean(),
  hasDimensions: fc.boolean(),
  screenW: fc.constantFrom(390.6, 0, -10, Number.NaN),
  screenH: fc.constantFrom(844.2, 800),
  winW: fc.constantFrom(390, 360),
  winH: fc.constantFrom(800, 740),
  scale: fc.constantFrom(2.755, 0, -1, Number.NaN),
  useExpoFallback: fc.boolean(),
  useOverrides: fc.boolean(),
  hasCallerProps: fc.boolean(),
})

oracleProperty({
  id: 'rn-context-extraction-platform-resolution-and-reserved-stripping',
  owns: ['src/context.ts'],
  law: {
    statement:
      'resolveMobilePlatform maps ios -> rn_ios and all else -> rn_android; extractReactNativeContext emits $lib, $lib_version, normalized $os/$os_name, $os_version, $device_type (TV/Tablet/Mobile), rounded non-negative dimensions, density, and app metadata with overrides > env > expoConstants precedence; stripReservedCallerProperties strips $session_id, $window_id, and $device_id without mutating caller input.',
    authority: 'PROJECT.md Feature #21 & docs/protocol.md §2.2',
    limits: 'Pure extraction against injected ReactNativeRuntimeEnv.',
  },
  histories: {
    arbitrary: contextHistoryArb,
    runs: 30,
    fixedSeeds: [42, 2025],
    bases: 1,
    states: ['platform-ios', 'platform-android', 'device-tv', 'device-tablet', 'device-mobile'],
    constructed: [
      {
        name: 'ios-ipad-expo-fallback',
        enters: ['platform-ios', 'device-tablet'],
        build: () => ({
          os: 'ios' as const,
          version: '18.2',
          isTV: false,
          isPad: true,
          hasDimensions: true,
          screenW: 390.6,
          screenH: 844.2,
          winW: 390,
          winH: 800,
          scale: 2.755,
          useExpoFallback: true,
          useOverrides: false,
          hasCallerProps: true,
        }),
      },
      {
        name: 'android-tv-with-overrides',
        enters: ['platform-android', 'device-tv'],
        build: () => ({
          os: 'android' as const,
          version: 34,
          isTV: true,
          isPad: false,
          hasDimensions: true,
          screenW: -10,
          screenH: 800,
          winW: 360,
          winH: 740,
          scale: 0,
          useExpoFallback: true,
          useOverrides: true,
          hasCallerProps: false,
        }),
      },
      {
        name: 'custom-os-mobile-no-dims',
        enters: ['platform-android', 'device-mobile'],
        build: () => ({
          os: 'macos' as const,
          version: undefined,
          isTV: false,
          isPad: false,
          hasDimensions: false,
          screenW: 0,
          screenH: 800,
          winW: 360,
          winH: 740,
          scale: -1,
          useExpoFallback: false,
          useOverrides: false,
          hasCallerProps: true,
        }),
      },
    ],
  },
  model: (h) => {
    const osVersionTrimmed = h.version !== undefined ? String(h.version).trim() : ''
    return {
      platform: h.os === 'ios' ? 'rn_ios' : 'rn_android',
      expectedOs: h.os === 'ios' ? 'iOS' : h.os === 'android' ? 'Android' : h.os ? h.os : undefined,
      osVersion: h.os !== undefined && osVersionTrimmed ? osVersionTrimmed : undefined,
      expectedDeviceType:
        h.os !== undefined && h.isTV
          ? 'TV'
          : h.os !== undefined && h.isPad
            ? 'Tablet'
            : 'Mobile',
      deviceModel: h.os !== undefined ? 'MotoG' : undefined,
      deviceManufacturer: h.os !== undefined ? 'Motorola' : undefined,
      lib: h.useOverrides ? 'custom-sdk' : SDK_NAME,
      libVersion: h.useOverrides ? '9.9.9' : SDK_VERSION,
      appVersion: h.useOverrides ? '3.0.0' : h.useExpoFallback ? '1.2.3' : undefined,
      appBuild: h.useOverrides
        ? '300'
        : h.useExpoFallback
          ? h.os === 'ios'
            ? '42'
            : '1042'
          : undefined,
      appName: h.useOverrides ? 'OverApp' : h.useExpoFallback ? 'ExpoDemo' : undefined,
      appNamespace: h.useOverrides
        ? 'io.over'
        : h.useExpoFallback
          ? h.os === 'ios'
            ? 'com.expo.ios'
            : 'com.expo.android'
          : undefined,
      screenWidth:
        h.hasDimensions && Number.isFinite(h.screenW) && h.screenW >= 0
          ? Math.round(h.screenW)
          : undefined,
      screenHeight: h.hasDimensions ? Math.round(h.screenH) : undefined,
      viewportWidth: h.hasDimensions ? h.winW : undefined,
      viewportHeight: h.hasDimensions ? h.winH : undefined,
      density:
        h.hasDimensions && Number.isFinite(h.scale) && h.scale > 0
          ? Math.round(h.scale * 100) / 100
          : undefined,
      locale: 'en-US',
      strippedOk: true,
      edgeFallbacksOk: true,
    }
  },
  driver: (h, observe) => {
    try {
      const env: ReactNativeRuntimeEnv = {
        Platform:
          h.os !== undefined
            ? {
                OS: h.os,
                Version: h.version,
                isTV: h.isTV,
                isPad: h.isPad,
                constants: { Model: 'MotoG', Brand: 'Motorola' },
              }
            : undefined,
        Dimensions: h.hasDimensions
          ? {
              get: (dim) =>
                dim === 'screen'
                  ? { width: h.screenW, height: h.screenH, scale: h.scale }
                  : { width: h.winW, height: h.winH, scale: h.scale },
            }
          : undefined,
        expoConstants: h.useExpoFallback
          ? {
              expoConfig: {
                name: 'ExpoDemo',
                version: '1.2.3',
                ios: { buildNumber: '42', bundleIdentifier: 'com.expo.ios' },
                android: { versionCode: 1042, package: 'com.expo.android' },
              },
            }
          : undefined,
        locale: 'en-US',
      }
      const overrides = h.useOverrides
        ? {
            sdkName: 'custom-sdk',
            sdkVersion: '9.9.9',
            appVersion: '3.0.0',
            appBuild: '300',
            appName: 'OverApp',
            appNamespace: 'io.over',
          }
        : undefined

      const platform = resolveMobilePlatform(env)
      observe('reach', platform === 'rn_ios' ? 'platform-ios' : 'platform-android')
      const c: CleanPropertyMap = extractReactNativeContext(env, overrides)
      const dt = c['$device_type']
      observe('reach', dt === 'TV' ? 'device-tv' : dt === 'Tablet' ? 'device-tablet' : 'device-mobile')

      const callerInput: PropertyMap | undefined = h.hasCallerProps
        ? {
            $session_id: 'spoof-s',
            $window_id: 'spoof-w',
            $device_id: 'spoof-d',
            plan: 'pro',
          }
        : undefined
      const stripped = stripReservedCallerProperties(callerInput)
      const strippedOk = h.hasCallerProps
        ? stripped !== undefined &&
          !('$session_id' in stripped) &&
          !('$window_id' in stripped) &&
          !('$device_id' in stripped) &&
          stripped['plan'] === 'pro' &&
          '$session_id' in callerInput!
        : stripped === undefined

      // Edge fallbacks: reactNative.Platform, Manufacturer, screen->window fallback, env.expo.constants, nativeAppVersion/nativeBuildVersion, env overrides
      const rnFallbackCtx = extractReactNativeContext({
        reactNative: {
          Platform: { OS: 'IOS', constants: { Manufacturer: 'Apple', Brand: 'Ignored' } },
          Dimensions: {
            get: (dim) => (dim === 'window' ? { width: 320, height: 640, scale: 2 } : undefined),
          },
        },
        expo: {
          constants: {
            nativeAppVersion: '4.0.0',
            nativeBuildVersion: '400',
            expoConfig: { name: 'ViaExpo' },
          },
        },
        deviceType: 'CustomType',
        deviceModel: 'EnvModel',
        deviceManufacturer: 'EnvMfg',
        appVersion: '5.0.0',
        appBuild: '500',
        appName: 'EnvName',
        appNamespace: 'com.env',
      })
      const nativeOnlyCtx = extractReactNativeContext({
        expo: {
          constants: {
            nativeAppVersion: '4.1.0',
            nativeBuildVersion: '410',
            expoConfig: { android: {} },
          },
        },
      })
      const mfgOnlyCtx = extractReactNativeContext({
        Platform: { OS: 'android', constants: { Manufacturer: 'Samsung' } },
      })
      const undefEnvCtx = extractReactNativeContext(undefined)
      const emptyNestedCtx = extractReactNativeContext({
        Platform: {},
        Dimensions: { get: () => undefined },
        expo: {},
        expoConstants: { expoConfig: {} },
      })
      const iosEmptyExpoCfg = extractReactNativeContext({
        Platform: { OS: 'ios' },
        expoConstants: { expoConfig: {} },
      })
      const badDimTypesCtx = extractReactNativeContext({
        Dimensions: {
          get: () => ({
            width: Number.POSITIVE_INFINITY,
            height: '200' as unknown as number,
            scale: Number.POSITIVE_INFINITY,
          }),
        },
      })
      const hostileProxy = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile_expo_ctx_proxy')
          },
        },
      )
      const hostileExpoCtx = extractReactNativeContext(
        {
          expo: hostileProxy as unknown as ReactNativeRuntimeEnv['expo'],
          appVersion: '7.0.0',
          locale: 'es-ES',
        },
        { appName: 'SafeApp' },
      )
      const hostileExpoConstCtx = extractReactNativeContext({
        expoConstants: hostileProxy as unknown as ReactNativeRuntimeEnv['expoConstants'],
      })
      const edgeFallbacksOk =
        resolveMobilePlatform(undefined) === 'rn_android' &&
        resolveMobilePlatform({ Platform: {} }) === 'rn_android' &&
        resolveMobilePlatform({ reactNative: {} }) === 'rn_android' &&
        resolveMobilePlatform({ reactNative: { Platform: { OS: 'iOS' } } }) === 'rn_ios' &&
        undefEnvCtx['$lib'] === SDK_NAME &&
        undefEnvCtx['$os'] === undefined &&
        emptyNestedCtx['$screen_width'] === undefined &&
        emptyNestedCtx['$viewport_width'] === undefined &&
        emptyNestedCtx['$screen_density'] === undefined &&
        iosEmptyExpoCfg['$app_build'] === undefined &&
        iosEmptyExpoCfg['$app_namespace'] === undefined &&
        badDimTypesCtx['$screen_width'] === undefined &&
        badDimTypesCtx['$screen_height'] === undefined &&
        badDimTypesCtx['$screen_density'] === undefined &&
        rnFallbackCtx['$os'] === 'iOS' &&
        rnFallbackCtx['$device_type'] === 'CustomType' &&
        rnFallbackCtx['$device_model'] === 'EnvModel' &&
        rnFallbackCtx['$device_manufacturer'] === 'EnvMfg' &&
        rnFallbackCtx['$screen_width'] === 320 &&
        rnFallbackCtx['$screen_height'] === 640 &&
        rnFallbackCtx['$screen_density'] === 2 &&
        rnFallbackCtx['$app_version'] === '5.0.0' &&
        rnFallbackCtx['$app_build'] === '500' &&
        rnFallbackCtx['$app_name'] === 'EnvName' &&
        rnFallbackCtx['$app_namespace'] === 'com.env' &&
        nativeOnlyCtx['$app_version'] === '4.1.0' &&
        nativeOnlyCtx['$app_build'] === '410' &&
        mfgOnlyCtx['$device_manufacturer'] === 'Samsung' &&
        hostileExpoCtx['$lib'] === SDK_NAME &&
        hostileExpoCtx['$app_version'] === '7.0.0' &&
        hostileExpoCtx['$app_name'] === 'SafeApp' &&
        hostileExpoCtx['$locale'] === 'es-ES' &&
        hostileExpoConstCtx['$app_version'] === undefined

      observe('result', {
        platform,
        expectedOs: c['$os'] === c['$os_name'] ? c['$os'] : 'MISMATCH',
        osVersion: c['$os_version'],
        expectedDeviceType: c['$device_type'],
        deviceModel: c['$device_model'],
        deviceManufacturer: c['$device_manufacturer'],
        lib: c['$lib'],
        libVersion: c['$lib_version'],
        appVersion: c['$app_version'],
        appBuild: c['$app_build'],
        appName: c['$app_name'],
        appNamespace: c['$app_namespace'],
        screenWidth: c['$screen_width'],
        screenHeight: c['$screen_height'],
        viewportWidth: c['$viewport_width'],
        viewportHeight: c['$viewport_height'],
        density: c['$screen_density'],
        locale: c['$locale'],
        strippedOk,
        edgeFallbacksOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'context extraction and reserved stripping invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'context extraction and reserved stripping invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects reserved property leak',
      law: 'context extraction and reserved stripping invariants',
      history: { constructed: 'ios-ipad-expo-fallback' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), strippedOk: false } }
            : o,
        ),
    },
  ],
})
