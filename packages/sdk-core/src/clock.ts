import type { Clock, GlobalRuntimeEnv, Rng } from './types.js'

export const MIN_ISO_TIMESTAMP_MS = -8_640_000_000_000_000
export const MAX_ISO_TIMESTAMP_MS = 8_640_000_000_000_000

const U32_SCALE = 0x1_0000_0000

export function resolveClock(env: GlobalRuntimeEnv = globalThis as GlobalRuntimeEnv): Clock {
  const w = (env as { readonly window?: GlobalRuntimeEnv }).window
  const g = globalThis as GlobalRuntimeEnv
  const bind = <K extends 'setTimeout' | 'clearTimeout'>(k: K): GlobalRuntimeEnv[K] | undefined => {
    const f = env[k] ?? w?.[k]
    return f?.bind(w?.[k] === f ? w : f === g[k] ? g : env) as GlobalRuntimeEnv[K] | undefined
  }
  return {
    now: () => (env.Date ?? Date).now(),
    setTimeout: (fn, delayMs) => bind('setTimeout')?.(fn, delayMs),
    clearTimeout: (handle) => {
      bind('clearTimeout')?.(handle)
    },
  }
}

export function resolveRng(env: GlobalRuntimeEnv = globalThis as GlobalRuntimeEnv): Rng {
  const rv = (buf: Uint8Array): boolean => {
    const f = env.crypto?.getRandomValues
    if (f) f.call(env.crypto, buf)
    return !!f
  }
  const rnd = (): number => (env.Math ?? Math).random()
  return {
    nextFloat: () => {
      const b = new Uint8Array(4)
      return rv(b) ? new DataView(b.buffer).getUint32(0) / U32_SCALE : rnd()
    },
    fillBytes: (target: Uint8Array) => {
      if (rv(target)) return
      for (let i = 0; i < target.length; i++) target[i] = Math.floor(rnd() * 256)
    },
  }
}

export function formatIsoTimestamp(ms: number): string {
  return new Date(ms).toISOString()
}

/**
 * Pure ES2022 UTF-8 byte length matching TextEncoder / Buffer.byteLength,
 * including surrogate pairs (4 bytes) and unpaired lone surrogates (3 bytes as U+FFFD).
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0
  for (const ch of str) {
    const cp = ch.codePointAt(0)!
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
  }
  return bytes
}
