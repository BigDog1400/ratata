import { safeReadProp } from './runtime.js'
import type { CleanPropertyMap, PropertyMap, ReactNativeRuntimeEnv } from './types.js'

export const SDK_NAME = '@ratata/react-native'
export const SDK_VERSION = '0.1.0'

export interface ReactNativeContextOverrides {
  readonly sdkName?: string
  readonly sdkVersion?: string
  readonly appVersion?: string
  readonly appBuild?: string
  readonly appName?: string
  readonly appNamespace?: string
}

function setStr(out: CleanPropertyMap, key: string, value: unknown): void {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) out[key] = trimmed
  }
}

function setPositiveInt(out: CleanPropertyMap, key: string, value: unknown): void {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    out[key] = Math.round(value)
  }
}

export function resolveMobilePlatform(env?: ReactNativeRuntimeEnv): 'rn_android' | 'rn_ios' {
  const os = (env?.Platform ?? env?.reactNative?.Platform)?.OS?.toLowerCase()
  return os === 'ios' ? 'rn_ios' : 'rn_android'
}

export function extractReactNativeContext(
  env?: ReactNativeRuntimeEnv,
  overrides?: ReactNativeContextOverrides,
): CleanPropertyMap {
  const out: CleanPropertyMap = {
    $lib: overrides?.sdkName ?? SDK_NAME,
    $lib_version: overrides?.sdkVersion ?? SDK_VERSION,
  }
  const platform = env?.Platform ?? env?.reactNative?.Platform
  const osRaw = platform?.OS?.trim()
  const osLower = osRaw?.toLowerCase()
  if (osLower === 'ios') {
    out['$os'] = 'iOS'
    out['$os_name'] = 'iOS'
  } else if (osLower === 'android') {
    out['$os'] = 'Android'
    out['$os_name'] = 'Android'
  } else if (osRaw) {
    out['$os'] = osRaw
    out['$os_name'] = osRaw
  }

  if (platform?.Version !== undefined) {
    setStr(out, '$os_version', String(platform.Version))
  }

  const deviceType =
    env?.deviceType ??
    (platform?.isTV === true ? 'TV' : platform?.isPad === true ? 'Tablet' : 'Mobile')
  setStr(out, '$device_type', deviceType)

  const constants = platform?.constants
  setStr(out, '$device_model', env?.deviceModel ?? constants?.['Model'])
  setStr(
    out,
    '$device_manufacturer',
    env?.deviceManufacturer ?? constants?.['Manufacturer'] ?? constants?.['Brand'],
  )

  const dims = env?.Dimensions ?? env?.reactNative?.Dimensions
  if (dims) {
    const screen = dims.get('screen')
    const win = dims.get('window')
    setPositiveInt(out, '$screen_width', screen?.width ?? win?.width)
    setPositiveInt(out, '$screen_height', screen?.height ?? win?.height)
    setPositiveInt(out, '$viewport_width', win?.width)
    setPositiveInt(out, '$viewport_height', win?.height)
    const scale = screen?.scale ?? win?.scale
    if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) {
      out['$screen_density'] = Math.round(scale * 100) / 100
    }
  }

  const expo =
    safeReadProp(env, 'expoConstants') ?? safeReadProp(safeReadProp(env, 'expo'), 'constants')
  const expoCfg = safeReadProp(expo, 'expoConfig')
  const expoOsCfg = safeReadProp(expoCfg, osLower === 'ios' ? 'ios' : 'android')
  const androidVersionCode = safeReadProp(expoOsCfg, 'versionCode')
  const appVersion =
    overrides?.appVersion ??
    env?.appVersion ??
    safeReadProp(expo, 'nativeAppVersion') ??
    safeReadProp(expoCfg, 'version')
  const appBuild =
    overrides?.appBuild ??
    env?.appBuild ??
    safeReadProp(expo, 'nativeBuildVersion') ??
    (osLower === 'ios'
      ? safeReadProp(expoOsCfg, 'buildNumber')
      : androidVersionCode !== undefined
        ? String(androidVersionCode)
        : undefined)
  const appName = overrides?.appName ?? env?.appName ?? safeReadProp(expoCfg, 'name')
  const appNamespace =
    overrides?.appNamespace ??
    env?.appNamespace ??
    safeReadProp(expoOsCfg, osLower === 'ios' ? 'bundleIdentifier' : 'package')

  setStr(out, '$app_version', appVersion)
  setStr(out, '$app_build', appBuild)
  setStr(out, '$app_name', appName)
  setStr(out, '$app_namespace', appNamespace)
  setStr(out, '$locale', env?.locale)

  return out
}

export function stripReservedCallerProperties(properties?: PropertyMap): PropertyMap | undefined {
  if (!properties) return undefined
  const copy: PropertyMap = { ...properties }
  delete copy['$session_id']
  delete copy['$window_id']
  delete copy['$device_id']
  return copy
}
