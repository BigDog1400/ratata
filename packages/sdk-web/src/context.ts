import type { BrowserRuntimeEnv, CleanPropertyMap, PropertyMap } from './types.js'

export const SDK_NAME = '@ratata/web'
export const SDK_VERSION = '0.1.0'
export const MAX_USER_AGENT_LEN = 512
export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const

const toUrl = (s?: string): URL | undefined => {
  try {
    return new URL(s!)
  } catch {
    return
  }
}

export function extractBrowserContext(
  e: BrowserRuntimeEnv,
  ver = SDK_VERSION,
  lib = SDK_NAME,
): CleanPropertyMap {
  const o: CleanPropertyMap = { $lib: lib, $lib_version: ver }
  const set = (k: string, v?: string | number | null): void => {
    if (typeof v === 'number') {
      if (Number.isFinite(v) && v >= 0) o[k] = Math.round(v)
    } else if (v) o[k] = v
  }
  const w = e.window
  const d = e.document
  const l = e.location ?? w?.location
  const s = e.screen ?? w?.screen
  const href = l?.href
  const u = toUrl(href)
  set('$current_url', href)
  set('$pathname', u?.pathname ?? l?.pathname)
  set('$host', u?.host ?? l?.host)
  if (u) for (const k of UTM_KEYS) set(k, u.searchParams.get(k))
  if (d) {
    const r = d.referrer
    set('$referrer', r || '$direct')
    set('$referring_domain', r ? toUrl(r)?.host : '$direct')
  }
  set('$viewport_width', w?.innerWidth)
  set('$viewport_height', w?.innerHeight)
  set('$screen_width', s?.width)
  set('$screen_height', s?.height)
  set('$raw_user_agent', e.navigator?.userAgent?.slice(0, MAX_USER_AGENT_LEN))
  return o
}

export function mergeEventProperties(
  a: PropertyMap,
  b: PropertyMap,
  c: PropertyMap | undefined,
  d: PropertyMap,
): CleanPropertyMap {
  const o: CleanPropertyMap = {}
  for (const m of [a, b, c, d]) {
    if (m) {
      for (const k of Object.keys(m)) {
        if (m[k] !== undefined) {
          Object.defineProperty(o, k, {
            value: m[k]!,
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
      }
    }
  }
  return o
}

export function stripReservedCallerProperties(p?: PropertyMap): PropertyMap | undefined {
  if (!p) return
  const c: PropertyMap = { ...p }
  delete c['$session_id']
  delete c['$window_id']
  delete c['$device_id']
  return c
}
