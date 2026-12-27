import { createRatataClient, RatataClient } from './client.js'
import type {
  CaptureOptions,
  FeatureFlagOptions,
  FeatureFlagsCallback,
  FlagsEvaluateResponse,
  FlagValue,
  FlushOptions,
  IngestEvent,
  JsonValue,
  PropertyMap,
  RatataConfig,
  ReloadFeatureFlagsOptions,
  ReplayStartOptions,
  ReplayStatus,
  ResetOptions,
} from './types.js'

let defaultClient: RatataClient | undefined

export function getDefaultClient(): RatataClient {
  if (defaultClient === undefined) {
    defaultClient = new RatataClient()
  }
  return defaultClient
}

export async function resetDefaultClient(): Promise<void> {
  if (defaultClient !== undefined) {
    const prev = defaultClient
    defaultClient = undefined
    await prev.shutdown()
  }
}

export function init(apiKey: string, config?: RatataConfig): RatataClient {
  return getDefaultClient().init(apiKey, config)
}

export function capture(
  event: string,
  properties?: PropertyMap,
  options?: CaptureOptions,
): IngestEvent | undefined {
  return getDefaultClient().capture(event, properties, options)
}

export function screen(
  name: string,
  properties?: PropertyMap,
  options?: CaptureOptions,
): IngestEvent | undefined {
  return getDefaultClient().screen(name, properties, options)
}

export function identify(
  distinctId: string,
  setProps?: PropertyMap,
  setOnceProps?: PropertyMap,
): void {
  getDefaultClient().identify(distinctId, setProps, setOnceProps)
}

export function setPersonProperties(setProps?: PropertyMap, setOnceProps?: PropertyMap): void {
  getDefaultClient().setPersonProperties(setProps, setOnceProps)
}

export function group(
  groupType: string,
  groupKey: string,
  groupProperties?: PropertyMap,
): void {
  getDefaultClient().group(groupType, groupKey, groupProperties)
}

export function register(properties: PropertyMap): void {
  getDefaultClient().register(properties)
}

export function registerOnce(properties: PropertyMap, defaultValue?: JsonValue): void {
  getDefaultClient().registerOnce(properties, defaultValue)
}

export function unregister(propertyName: string): void {
  getDefaultClient().unregister(propertyName)
}

export function reset(options?: boolean | ResetOptions): Promise<void> {
  return getDefaultClient().reset(options)
}

export function flush(options?: FlushOptions): Promise<void> {
  return getDefaultClient().flush(options)
}

export function getFeatureFlag(key: string, options?: FeatureFlagOptions): FlagValue | undefined {
  return getDefaultClient().getFeatureFlag(key, options)
}

export function getFeatureFlagPayload(
  key: string,
  defaultValue?: JsonValue,
): JsonValue | undefined {
  return getDefaultClient().getFeatureFlagPayload(key, defaultValue)
}

export function isFeatureEnabled(key: string, options?: FeatureFlagOptions): boolean | undefined {
  return getDefaultClient().isFeatureEnabled(key, options)
}

export function onFeatureFlags(callback: FeatureFlagsCallback): () => void {
  return getDefaultClient().onFeatureFlags(callback)
}

export function reloadFeatureFlags(
  options?: ReloadFeatureFlagsOptions,
): Promise<FlagsEvaluateResponse | undefined> {
  return getDefaultClient().reloadFeatureFlags(options)
}

export function startReplay(options?: ReplayStartOptions): Promise<void> {
  return getDefaultClient().startReplay(options)
}

export function stopReplay(): Promise<void> {
  return getDefaultClient().stopReplay()
}

export function isReplayActive(): boolean {
  return getDefaultClient().isReplayActive()
}

export function getReplayStatus(): ReplayStatus {
  return getDefaultClient().getReplayStatus()
}

export function setOnline(online: boolean): void {
  getDefaultClient().setOnline(online)
}

export function optOut(): void {
  getDefaultClient().optOut()
}

export function optIn(): void {
  getDefaultClient().optIn()
}

export function hasOptedOut(): boolean {
  return getDefaultClient().hasOptedOut()
}

export const ratata = {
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
  RatataClient,
  createRatataClient,
} as const

export default ratata
