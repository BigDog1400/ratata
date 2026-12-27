import type {
  ReactElementDescriptor,
  ReactNativeModuleLike,
  ReactNativeRuntimeEnv,
  ReactRuntimeLike,
} from './types.js'

export const REACT_ELEMENT_TYPE = Symbol.for('react.transitional.element')

export interface ConfigureReactNativeRuntimeInput {
  readonly react?: ReactRuntimeLike
  readonly reactNative?: ReactNativeModuleLike
  readonly env?: ReactNativeRuntimeEnv
}

let configuredReact: ReactRuntimeLike | undefined
let configuredReactNative: ReactNativeModuleLike | undefined
let configuredEnv: ReactNativeRuntimeEnv | undefined

function assignDefined(
  target: Record<string, unknown>,
  source: Readonly<Record<string, unknown>> | undefined,
): void {
  if (!source) return
  for (const k of Object.keys(source)) {
    const v = source[k]
    if (v !== undefined) target[k] = v
  }
}

export function configureReactNativeRuntime(input: ConfigureReactNativeRuntimeInput): void {
  if (input.react !== undefined) configuredReact = input.react
  if (input.reactNative !== undefined) configuredReactNative = input.reactNative
  if (input.env !== undefined) configuredEnv = input.env
}

export function resetReactNativeRuntime(): void {
  configuredReact = undefined
  configuredReactNative = undefined
  configuredEnv = undefined
}

export function getConfiguredReactRuntime(
  override?: ReactRuntimeLike,
): ReactRuntimeLike | undefined {
  return override ?? configuredReact ?? configuredEnv?.react
}

export function resolveReactNativeEnv(override?: ReactNativeRuntimeEnv): ReactNativeRuntimeEnv {
  const g = globalThis as unknown as ReactNativeRuntimeEnv
  const out: Record<string, unknown> = {}
  assignDefined(out, {
    fetch: g.fetch,
    AbortController: g.AbortController,
    crypto: g.crypto,
    Math: g.Math,
    Date: g.Date,
    setTimeout: g.setTimeout,
    clearTimeout: g.clearTimeout,
    expo: g.expo,
    __turboModuleProxy: g.__turboModuleProxy,
  })
  const rn = override?.reactNative ?? configuredEnv?.reactNative ?? configuredReactNative
  if (rn) {
    assignDefined(out, {
      reactNative: rn,
      Platform: rn.Platform,
      Dimensions: rn.Dimensions,
      AppState: rn.AppState,
      TurboModuleRegistry: rn.TurboModuleRegistry,
      NativeModules: rn.NativeModules,
      NativeEventEmitter: rn.NativeEventEmitter,
    })
  }
  if (configuredReact !== undefined) out['react'] = configuredReact
  assignDefined(out, configuredEnv as Readonly<Record<string, unknown>> | undefined)
  assignDefined(out, override as Readonly<Record<string, unknown>> | undefined)
  return out as ReactNativeRuntimeEnv
}

export function createElementDescriptor(
  type: unknown,
  props: Readonly<Record<string, unknown>>,
  children?: unknown,
  reactRuntime?: ReactRuntimeLike,
): ReactElementDescriptor {
  const rt = getConfiguredReactRuntime(reactRuntime)
  if (rt) {
    return children !== undefined
      ? rt.createElement(type, props, children)
      : rt.createElement(type, props)
  }
  const rawKey = props['key']
  const key = typeof rawKey === 'string' || typeof rawKey === 'number' ? String(rawKey) : null
  const outProps: Record<string, unknown> = {}
  for (const k of Object.keys(props)) {
    if (k !== 'key') outProps[k] = props[k]
  }
  if (children !== undefined) outProps['children'] = children
  return {
    $$typeof: REACT_ELEMENT_TYPE,
    type,
    key,
    props: outProps,
  }
}

export function safeReadProp(container: unknown, key: string): unknown {
  try {
    return (container as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

export function isExpoGoEnvironment(env?: ReactNativeRuntimeEnv): boolean {
  const resolved = resolveReactNativeEnv(env)
  const constants = resolved.expoConstants ?? safeReadProp(resolved.expo, 'constants')
  return (
    safeReadProp(constants, 'executionEnvironment') === 'storeClient' ||
    safeReadProp(constants, 'appOwnership') === 'expo'
  )
}
