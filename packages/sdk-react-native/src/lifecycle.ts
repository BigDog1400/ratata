import { safeReadProp } from './runtime.js'
import type {
  AppStateLike,
  AppStateStatus,
  CleanPropertyMap,
  ExpoNetworkLike,
  NetInfoLike,
  NetInfoStateLike,
  UnsubscribeLike,
} from './types.js'

export interface AppVersionSnapshot {
  readonly version?: string
  readonly build?: string
}

export interface AppLifecycleEventResult {
  readonly event: 'Application Installed' | 'Application Updated'
  readonly properties: CleanPropertyMap
}

export interface ReactNativeLifecycleOptions {
  readonly appState?: AppStateLike
  readonly netInfo?: NetInfoLike
  readonly expoNetwork?: ExpoNetworkLike
  readonly onForeground: (fromBackground: boolean) => void
  readonly onBackground: () => void
  readonly onOnlineChange: (online: boolean) => void
}

function unsubscribeHandle(handle: UnsubscribeLike | undefined): void {
  try {
    if (typeof handle === 'function') handle()
    else handle!.remove()
  } catch {
    // ignore unsubscribe failure
  }
}

export function resolveOnlineFromNetworkState(
  state: NetInfoStateLike | null | undefined,
): boolean | undefined {
  if (!state) return undefined
  if (state.isConnected === false || state.isInternetReachable === false) return false
  if (state.isConnected === true || state.isInternetReachable === true) return true
  return undefined
}

export function resolveAppLifecycleEvent(
  persisted: AppVersionSnapshot | null,
  current: AppVersionSnapshot,
): AppLifecycleEventResult | null {
  if (persisted === null) {
    const props: CleanPropertyMap = {}
    if (current.version !== undefined) props['version'] = current.version
    if (current.build !== undefined) props['build'] = current.build
    return { event: 'Application Installed', properties: props }
  }
  const versionChanged = current.version !== undefined && current.version !== persisted.version
  const buildChanged = current.build !== undefined && current.build !== persisted.build
  if (!versionChanged && !buildChanged) return null
  const props: CleanPropertyMap = {}
  if (persisted.version !== undefined) props['previous_version'] = persisted.version
  if (persisted.build !== undefined) props['previous_build'] = persisted.build
  if (current.version !== undefined) props['version'] = current.version
  if (current.build !== undefined) props['build'] = current.build
  return { event: 'Application Updated', properties: props }
}

export function attachReactNativeLifecycle(options: ReactNativeLifecycleOptions): () => void {
  const { appState, netInfo, expoNetwork, onForeground, onBackground, onOnlineChange } = options
  let disposed = false
  let wasBackground = safeReadProp(appState, 'currentState') === 'background'
  let lastOnline: boolean | undefined
  let liveNetworkEventSeen = false

  const emitOnline = (state: NetInfoStateLike | null | undefined): void => {
    if (disposed) return
    const next = resolveOnlineFromNetworkState(state)
    if (next !== undefined && next !== lastOnline) {
      lastOnline = next
      onOnlineChange(next)
    }
  }

  let appSub: UnsubscribeLike | undefined
  try {
    appSub = appState!.addEventListener('change', (nextState: AppStateStatus) => {
      if (disposed) return
      if (nextState === 'background') {
        if (!wasBackground) {
          wasBackground = true
          onBackground()
        }
      } else if (nextState === 'active' && wasBackground) {
        wasBackground = false
        onForeground(true)
      }
    })
  } catch {
    // ignore missing or failing appState listener registration
  }

  const queryInitialState = (
    fn: () => NetInfoStateLike | Promise<NetInfoStateLike>,
  ): void => {
    try {
      void Promise.resolve(fn())
        .then((state) => {
          if (!liveNetworkEventSeen) emitOnline(state)
        })
        .catch(() => {})
    } catch {
      // ignore synchronous network fetch failure
    }
  }

  let netSub: UnsubscribeLike | undefined
  if (netInfo) {
    try {
      netSub = netInfo.addEventListener((state) => {
        liveNetworkEventSeen = true
        emitOnline(state)
      })
    } catch {
      // ignore failing netInfo listener registration
    }
    queryInitialState(() => netInfo.fetch!())
  } else {
    try {
      netSub = expoNetwork!.addNetworkStateListener!((state) => {
        liveNetworkEventSeen = true
        emitOnline(state)
      })
    } catch {
      // ignore missing or failing expoNetwork listener registration
    }
    queryInitialState(() => expoNetwork!.getNetworkStateAsync!())
  }

  return () => {
    disposed = true
    unsubscribeHandle(appSub)
    unsubscribeHandle(netSub)
    appSub = undefined
    netSub = undefined
  }
}
