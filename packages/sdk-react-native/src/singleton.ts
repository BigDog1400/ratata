import { createRatataReactNativeClient, RatataReactNativeClient } from './rn-client.js'
import type {
  CaptureOptions,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  IngestEvent,
  JsonValue,
  MobileReplayStartOptions,
  NativeMaskRules,
  NativeNavType,
  PropertyMap,
  RatataReactNativeConfig,
  RatataResetOptions,
  ReactNativeReplayStatus,
  ReactNativeStorageTier,
  ReloadFeatureFlagsOptions,
} from './types.js'

let defaultClient: RatataReactNativeClient | undefined

export function getDefaultReactNativeClient(): RatataReactNativeClient {
  if (defaultClient === undefined) {
    defaultClient = new RatataReactNativeClient()
  }
  return defaultClient
}

export async function resetDefaultReactNativeClient(): Promise<void> {
  if (defaultClient !== undefined) {
    const prev = defaultClient
    defaultClient = undefined
    await prev.shutdown()
  }
}

export function init(apiKey: string, config?: RatataReactNativeConfig): RatataReactNativeClient {
  return getDefaultReactNativeClient().init(apiKey, config)
}

export function capture(
  event: string,
  properties?: PropertyMap,
  options?: CaptureOptions,
): IngestEvent | undefined {
  return getDefaultReactNativeClient().capture(event, properties, options)
}

export function screen(
  name: string,
  properties?: PropertyMap,
  options?: CaptureOptions,
): IngestEvent | undefined {
  return getDefaultReactNativeClient().screen(name, properties, options)
}

export function identify(
  distinctId: string,
  setProps?: PropertyMap,
  setOnceProps?: PropertyMap,
): void {
  getDefaultReactNativeClient().identify(distinctId, setProps, setOnceProps)
}

export function setPersonProperties(setProps?: PropertyMap, setOnceProps?: PropertyMap): void {
  getDefaultReactNativeClient().setPersonProperties(setProps, setOnceProps)
}

export function group(
  groupType: string,
  groupKey: string,
  groupProperties?: PropertyMap,
): void {
  getDefaultReactNativeClient().group(groupType, groupKey, groupProperties)
}

export function register(properties: PropertyMap): void {
  getDefaultReactNativeClient().register(properties)
}

export function registerOnce(properties: PropertyMap, defaultValue?: JsonValue): void {
  getDefaultReactNativeClient().registerOnce(properties, defaultValue)
}

export function unregister(propertyName: string): void {
  getDefaultReactNativeClient().unregister(propertyName)
}

export function reset(options?: boolean | RatataResetOptions): Promise<void> {
  return getDefaultReactNativeClient().reset(options)
}

export function flush(options?: FlushOptions): Promise<void> {
  return getDefaultReactNativeClient().flush(options)
}

export function getFeatureFlag(key: string, options?: FeatureFlagOptions): FlagValue | undefined {
  return getDefaultReactNativeClient().getFeatureFlag(key, options)
}

export function getFeatureFlagPayload(
  key: string,
  defaultValue?: JsonValue,
): JsonValue | undefined {
  return getDefaultReactNativeClient().getFeatureFlagPayload(key, defaultValue)
}

export function isFeatureEnabled(key: string, options?: FeatureFlagOptions): boolean | undefined {
  return getDefaultReactNativeClient().isFeatureEnabled(key, options)
}

export function onFeatureFlags(callback: FeatureFlagsCallback): () => void {
  return getDefaultReactNativeClient().onFeatureFlags(callback)
}

export function reloadFeatureFlags(
  options?: ReloadFeatureFlagsOptions,
): Promise<FlagsEvaluateResponse | undefined> {
  return getDefaultReactNativeClient().reloadFeatureFlags(options)
}

export function startReplay(options?: MobileReplayStartOptions): Promise<void> {
  return getDefaultReactNativeClient().startReplay(options)
}

export function stopReplay(): Promise<void> {
  return getDefaultReactNativeClient().stopReplay()
}

export function isReplayActive(): boolean {
  return getDefaultReactNativeClient().isReplayActive()
}

export function getReplayStatus(): ReactNativeReplayStatus {
  return getDefaultReactNativeClient().getReplayStatus()
}

export function setOnline(online: boolean): void {
  getDefaultReactNativeClient().setOnline(online)
}

export function optOut(): void {
  getDefaultReactNativeClient().optOut()
}

export function optIn(): void {
  getDefaultReactNativeClient().optIn()
}

export function hasOptedOut(): boolean {
  return getDefaultReactNativeClient().hasOptedOut()
}

export function ready(): Promise<void> {
  return getDefaultReactNativeClient().ready()
}

export function shutdown(options?: { readonly flush?: boolean }): Promise<void> {
  return getDefaultReactNativeClient().shutdown(options)
}

export function getStorageTier(): ReactNativeStorageTier {
  return getDefaultReactNativeClient().getStorageTier()
}

export function pauseReplay(reason?: string): Promise<void> {
  return getDefaultReactNativeClient().pauseReplay(reason)
}

export function resumeReplay(): Promise<void> {
  return getDefaultReactNativeClient().resumeReplay()
}

export function recordReplayNavigation(
  route: string,
  prevRoute?: string,
  navType?: NativeNavType,
): void {
  getDefaultReactNativeClient().recordReplayNavigation(route, prevRoute, navType)
}

export function setReplayMaskRules(rules: Partial<NativeMaskRules>): Promise<void> {
  return getDefaultReactNativeClient().setReplayMaskRules(rules)
}

export const ratataReactNative = {
  init,
  capture,
  screen,
  identify,
  setPersonProperties,
  group,
  register,
  registerOnce,
  unregister,
  reset,
  flush,
  getFeatureFlag,
  getFeatureFlagPayload,
  isFeatureEnabled,
  onFeatureFlags,
  reloadFeatureFlags,
  startReplay,
  stopReplay,
  isReplayActive,
  getReplayStatus,
  setOnline,
  optOut,
  optIn,
  hasOptedOut,
  ready,
  shutdown,
  getStorageTier,
  pauseReplay,
  resumeReplay,
  recordReplayNavigation,
  setReplayMaskRules,
  RatataReactNativeClient,
  createRatataReactNativeClient,
} as const

export const ratata = ratataReactNative

export default ratataReactNative
