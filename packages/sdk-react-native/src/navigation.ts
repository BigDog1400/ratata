import type {
  NativeNavType,
  NavigationRefLike,
  NavigationTracker,
  NavigationTrackerOptions,
  PropertyMap,
} from './types.js'

export interface NavigationTrackerTarget {
  screen(name: string, properties?: PropertyMap): unknown
  recordReplayNavigation?(route: string, prevRoute: string, navType: NativeNavType): void
}

export function sanitizeRoutePath(rawRoute: string): string {
  const withoutHash = rawRoute.split('#')[0]!
  const withoutQuery = withoutHash.split('?')[0]!
  const collapsed = withoutQuery.trim().replace(/\/{2,}/g, '/')
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1)
  }
  return collapsed
}

export function createNavigationTracker(
  target: NavigationTrackerTarget,
  options?: NavigationTrackerOptions,
): NavigationTracker {
  const includeParams = options?.includeParams === true
  const allowedSet = options?.allowedParams?.length
    ? new Set(options.allowedParams)
    : undefined
  const transformRoute = options?.transformRoute
  let lastRoute: string | undefined

  const buildScreenProperties = (
    params: PropertyMap | undefined,
    prevRoute: string | undefined,
  ): PropertyMap | undefined => {
    const out: PropertyMap = {}
    let hasAny = false
    if (prevRoute !== undefined) {
      out['$prev_screen_name'] = prevRoute
      hasAny = true
    }
    if (params && (includeParams || allowedSet !== undefined)) {
      for (const k of Object.keys(params)) {
        const val = params[k]
        if (val !== undefined && (includeParams || allowedSet!.has(k))) {
          out[k] = val
          hasAny = true
        }
      }
    }
    return hasAny ? out : undefined
  }

  const trackScreen = (
    rawRoute: string,
    params?: PropertyMap,
    navType: NativeNavType = 'push',
  ): boolean => {
    const sanitized = sanitizeRoutePath(rawRoute)
    const route = transformRoute ? sanitizeRoutePath(transformRoute(sanitized)) : sanitized
    if (!route || route === lastRoute) return false
    const prevRoute = lastRoute
    lastRoute = route
    target.screen(route, buildScreenProperties(params, prevRoute))
    target.recordReplayNavigation?.(route, prevRoute ?? '', navType)
    return true
  }

  const attachNavigationRef = (navRef: NavigationRefLike): (() => void) => {
    let detached = false
    const syncRoute = (): void => {
      if (detached) return
      const current = navRef.getCurrentRoute()
      if (current?.name) {
        trackScreen(current.name, current.params, 'push')
      }
    }
    syncRoute()
    const sub = navRef.addListener('state', syncRoute)
    return () => {
      if (detached) return
      detached = true
      if (typeof sub === 'function') sub()
      else sub.remove()
    }
  }

  return {
    trackScreen,
    attachNavigationRef,
    getCurrentRoute: () => lastRoute,
    reset: () => {
      lastRoute = undefined
    },
  }
}
