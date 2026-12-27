import { createNavigationTracker } from './navigation.js'
import { createRatataReactNativeClient, type RatataReactNativeClient } from './rn-client.js'
import { createElementDescriptor, getConfiguredReactRuntime } from './runtime.js'
import { getDefaultReactNativeClient } from './singleton.js'
import type {
  FeatureFlagOptions,
  FlagValue,
  JsonValue,
  NativeNavType,
  NavigationRefLike,
  NavigationTracker,
  NavigationTrackerOptions,
  PropertyMap,
  RatataReactNativeConfig,
  ReactContextLike,
  ReactElementDescriptor,
  ReactRuntimeLike,
} from './types.js'

const contextByRuntime = new WeakMap<
  ReactRuntimeLike,
  ReactContextLike<RatataReactNativeClient | null>
>()

function requireReactRuntime(override?: ReactRuntimeLike): ReactRuntimeLike {
  const rt = getConfiguredReactRuntime(override)
  if (!rt) {
    throw new Error(
      'React runtime is not configured; import via react-native entry or call configureReactNativeRuntime({ react }).',
    )
  }
  return rt
}

export function getRatataContext(
  reactRuntime?: ReactRuntimeLike,
): ReactContextLike<RatataReactNativeClient | null> {
  const rt = requireReactRuntime(reactRuntime)
  let ctx = contextByRuntime.get(rt)
  if (!ctx) {
    ctx = rt.createContext<RatataReactNativeClient | null>(null)
    contextByRuntime.set(rt, ctx)
  }
  return ctx
}

export interface RatataProviderProps {
  readonly client?: RatataReactNativeClient
  readonly apiKey?: string
  readonly config?: RatataReactNativeConfig
  readonly reactRuntime?: ReactRuntimeLike
  readonly children?: unknown
}

function shutdownSafely(client: RatataReactNativeClient): void {
  void client.shutdown().catch(() => {})
}

export function RatataProvider(props: RatataProviderProps): ReactElementDescriptor {
  const rt = requireReactRuntime(props.reactRuntime)
  const ctx = getRatataContext(rt)
  const managedRef = rt.useRef<{
    client: RatataReactNativeClient
    apiKey: string
    config?: RatataReactNativeConfig
    token?: object | null
  } | null>(null)

  const isManaged = !props.client && Boolean(props.apiKey)
  let activeClient: RatataReactNativeClient
  if (isManaged) {
    if (!managedRef.current) {
      managedRef.current = {
        client: createRatataReactNativeClient(props.apiKey!, props.config),
        apiKey: props.apiKey!,
        config: props.config,
      }
    } else {
      managedRef.current.apiKey = props.apiKey!
      managedRef.current.config = props.config
    }
    activeClient = managedRef.current.client
  } else {
    activeClient = props.client ?? getDefaultReactNativeClient()
  }

  const useLifecycleEffect = rt.useLayoutEffect ?? rt.useEffect
  useLifecycleEffect(() => {
    const managed = managedRef.current
    if (!isManaged) {
      if (managed) {
        managed.token = null
        if (managed.client.isInitialized()) {
          shutdownSafely(managed.client)
        }
      }
      return undefined
    }
    const active = managed!
    const token = {}
    active.token = token
    if (!active.client.isInitialized()) {
      active.client.init(active.apiKey, active.config)
    }
    return () => {
      void Promise.resolve().then(() => {
        if (active.token === token) {
          shutdownSafely(active.client)
        }
      })
    }
  }, [isManaged])

  return createElementDescriptor(ctx.Provider, { value: activeClient }, props.children, rt)
}

export interface ReactHookRuntimeOptions {
  readonly reactRuntime?: ReactRuntimeLike
}

function resolveHookClient(
  rt: ReactRuntimeLike,
  override?: RatataReactNativeClient,
): RatataReactNativeClient {
  const ctxClient = rt.useContext(getRatataContext(rt))
  return override ?? ctxClient ?? getDefaultReactNativeClient()
}

export function useRatata(options?: ReactHookRuntimeOptions): RatataReactNativeClient {
  const rt = requireReactRuntime(options?.reactRuntime)
  return resolveHookClient(rt)
}

export interface UseFeatureFlagOptions extends FeatureFlagOptions, ReactHookRuntimeOptions {
  readonly client?: RatataReactNativeClient
}

export function useFeatureFlag(
  flagKey: string,
  options?: UseFeatureFlagOptions,
): FlagValue | undefined {
  const rt = requireReactRuntime(options?.reactRuntime)
  const client = resolveHookClient(rt, options?.client)
  const sendEvent = options?.sendEvent
  const flagOpts = sendEvent !== undefined ? { sendEvent } : undefined
  const [value, setValue] = rt.useState<FlagValue | undefined>(() =>
    client.getFeatureFlag(flagKey, flagOpts),
  )

  rt.useEffect(() => {
    const read = (): void => {
      setValue(client.getFeatureFlag(flagKey, flagOpts))
    }
    read()
    return client.onFeatureFlags(read)
  }, [client, flagKey, sendEvent])

  return value
}

export interface UseFeatureFlagPayloadOptions extends ReactHookRuntimeOptions {
  readonly client?: RatataReactNativeClient
}

export function useFeatureFlagPayload(
  flagKey: string,
  defaultValue?: JsonValue,
  options?: UseFeatureFlagPayloadOptions,
): JsonValue | undefined {
  const rt = requireReactRuntime(options?.reactRuntime)
  const client = resolveHookClient(rt, options?.client)
  const [payload, setPayload] = rt.useState<JsonValue | undefined>(() =>
    client.getFeatureFlagPayload(flagKey, defaultValue),
  )

  rt.useEffect(() => {
    const read = (): void => {
      setPayload(client.getFeatureFlagPayload(flagKey, defaultValue))
    }
    read()
    return client.onFeatureFlags(read)
  }, [client, flagKey, defaultValue])

  return payload
}

export interface UseNavigationTrackerOptions
  extends NavigationTrackerOptions,
    ReactHookRuntimeOptions {
  readonly client?: RatataReactNativeClient
  readonly navigationRef?: NavigationRefLike
  readonly pathname?: string
  readonly params?: PropertyMap
  readonly navType?: NativeNavType
}

export function useNavigationTracker(options?: UseNavigationTrackerOptions): NavigationTracker {
  const rt = requireReactRuntime(options?.reactRuntime)
  const client = resolveHookClient(rt, options?.client)
  const clientRef = rt.useRef<RatataReactNativeClient>(client)
  clientRef.current = client
  const trackerRef = rt.useRef<NavigationTracker | null>(null)
  if (!trackerRef.current) {
    trackerRef.current = createNavigationTracker(
      {
        screen: (name, properties) => clientRef.current.screen(name, properties),
        recordReplayNavigation: (route, prevRoute, navType) =>
          clientRef.current.recordReplayNavigation(route, prevRoute, navType),
      },
      {
        includeParams: options?.includeParams,
        allowedParams: options?.allowedParams,
        transformRoute: options?.transformRoute,
      },
    )
  }
  const tracker = trackerRef.current
  const navRef = options?.navigationRef
  const pathname = options?.pathname
  const params = options?.params
  const navType = options?.navType

  rt.useEffect(() => {
    if (!navRef) return undefined
    return tracker.attachNavigationRef(navRef)
  }, [tracker, navRef])

  rt.useEffect(() => {
    if (pathname) {
      tracker.trackScreen(pathname, params, navType)
    }
  }, [tracker, pathname, params, navType])

  return tracker
}
