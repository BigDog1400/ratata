import type { CleanPropertyMap, JsonObject, JsonValue, PropertyMap } from './types.js'

export const MAX_DISTINCT_ID_CHARS = 400
export const MAX_EVENT_NAME_CHARS = 256
export const MAX_GROUP_TYPES = 5

const ILLEGAL_CI = new Set(
  'anonymous,guest,distinctid,distinct_id,id,not_authenticated,email,undefined,true,false'.split(','),
)
const ILLEGAL_CS = new Set(
  '[object Object],NaN,None,none,null,0,$posthog_cookieless,$ratata_cookieless'.split(','),
)

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}


/** Counts Unicode scalar values (matching Rust str::chars().count()). */
export function unicodeScalarCount(str: string): number {
  let n = 0
  for (const _ of str) n += 1
  return n
}

const RUST_WS_TRIM_RE = /^\p{White_Space}+|\p{White_Space}+$/gu

function trimUnicodeWs(s: string): string {
  return s.replace(RUST_WS_TRIM_RE, '')
}

export function setOwn<T>(target: Record<string, T>, key: string, value: NoInfer<T>): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

export function assignOwn<T>(
  target: Record<string, T>,
  source: Readonly<Record<string, NoInfer<T>>>,
): void {
  for (const k of Object.keys(source)) setOwn(target, k, source[k]!)
}

/** Exact parity with crates/ratata-core/src/identity.rs is_distinct_id_illegal. */
export function isDistinctIdIllegal(id: string): boolean {
  let s = trimUnicodeWs(id)
  if (s.length > 1 && (s[0] === "'" || s[0] === '"') && s[0] === s.at(-1)) {
    s = trimUnicodeWs(s.slice(1, -1))
  }
  return !s || ILLEGAL_CI.has(s.toLowerCase()) || ILLEGAL_CS.has(s)
}

/** Exact parity with crates/ratata-core/src/identity.rs is_distinct_id_unmergeable. */
export function isDistinctIdUnmergeable(id: string): boolean {
  return isDistinctIdIllegal(id) || id.includes('\0') || unicodeScalarCount(id) > MAX_DISTINCT_ID_CHARS
}

export function cloneJsonValue(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(cloneJsonValue)
  const src = value as JsonObject
  const out: Record<string, JsonValue> = {}
  for (const k of Object.keys(src)) setOwn(out, k, cloneJsonValue(src[k]!))
  return out
}

export function jsonValueEquals(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
    return false
  }
  const objA = a as Record<string, JsonValue>
  const objB = b as Record<string, JsonValue>
  const keys = Object.keys(objA)
  return (
    keys.length === Object.keys(objB).length &&
    keys.every((k) => Object.hasOwn(objB, k) && jsonValueEquals(objA[k]!, objB[k]!))
  )
}

export function mergeClean(target: CleanPropertyMap, props?: PropertyMap): void {
  if (props !== undefined) {
    for (const k of Object.keys(props)) {
      const v = props[k]
      if (v !== undefined) setOwn(target, k, cloneJsonValue(v))
    }
  }
}

export function cleanProperties(props?: PropertyMap): CleanPropertyMap {
  const out: CleanPropertyMap = {}
  mergeClean(out, props)
  return out
}

/**
 * Applies $set_once (only when absent) then $set (always overwrites and wins collisions).
 * Exact parity with crates/ratata-core/src/identity.rs apply_person_property_updates.
 */
export function applyPersonPropertyUpdates(
  existing: CleanPropertyMap,
  setProps?: PropertyMap,
  setOnceProps?: PropertyMap,
): boolean {
  let changed = false
  for (const [src, overwrite] of [
    [setOnceProps, false],
    [setProps, true],
  ] as const) {
    if (!src) continue
    for (const k of Object.keys(src)) {
      const v = src[k]
      if (
        v !== undefined &&
        (!Object.hasOwn(existing, k) || (overwrite && !jsonValueEquals(existing[k]!, v)))
      ) {
        setOwn(existing, k, cloneJsonValue(v))
        changed = true
      }
    }
  }
  return changed
}
