import { resolveClock, type Clock, type StorageAdapter } from '@ratata/core'
import type {
  AsyncStorageLike,
  ExpoFileSystemLike,
  MmkvLike,
  ReactNativeStorageTier,
} from './types.js'

export const DEFAULT_STORAGE_DEBOUNCE_MS = 100

export const STORAGE_TIER_PRECEDENCE: ReadonlyArray<ReactNativeStorageTier> = [
  'mmkv',
  'expo-file-system',
  'async-storage',
  'memory',
]

export interface ReactNativeStorageChainOptions {
  readonly namespace: string
  readonly mmkv?: MmkvLike | null
  readonly expoFileSystem?: ExpoFileSystemLike | null
  readonly asyncStorage?: AsyncStorageLike | null
  readonly clock?: Clock
  readonly debounceMs?: number
}

export interface ResilientMobileStorageHandle extends StorageAdapter {
  readonly tier: ReactNativeStorageTier
  ready(): Promise<void>
  flushPersistence(): Promise<void>
  close(): void
}

function isAsciiAlphaNum(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  )
}

function hexVal(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x61 && code <= 0x66) return code - 0x57
  return -1
}

function encodeUtf8Bytes(input: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < input.length; i++) {
    const cp = input.codePointAt(i)!
    if (cp > 0xffff) i++
    if (cp < 0x80) {
      bytes.push(cp)
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >>> 6), 0x80 | (cp & 0x3f))
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >>> 12), 0x80 | ((cp >>> 6) & 0x3f), 0x80 | (cp & 0x3f))
    } else {
      bytes.push(
        0xf0 | (cp >>> 18),
        0x80 | ((cp >>> 12) & 0x3f),
        0x80 | ((cp >>> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      )
    }
  }
  return new Uint8Array(bytes)
}

function decodeUtf8Bytes(bytes: ReadonlyArray<number>): string | null {
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i++]!
    if (b0 < 0x80) {
      out += String.fromCharCode(b0)
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[i++] ?? 0
      if ((b1 & 0xc0) !== 0x80) return null
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f))
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = bytes[i++] ?? 0
      const b2 = bytes[i++] ?? 0
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return null
      out += String.fromCharCode(cp)
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = bytes[i++] ?? 0
      const b2 = bytes[i++] ?? 0
      const b3 = bytes[i++] ?? 0
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)
      if (cp < 0x10000 || cp > 0x10ffff) return null
      out += String.fromCodePoint(cp)
    } else {
      return null
    }
  }
  return out
}

export function encodeStorageFileName(key: string): string {
  const bytes = encodeUtf8Bytes(key)
  let out = 'k_'
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    out += isAsciiAlphaNum(b) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, '0')}`
  }
  return `${out}.json`
}

export function decodeStorageFileName(fileName: string): string | null {
  if (!fileName.startsWith('k_') || !fileName.endsWith('.json')) return null
  const body = fileName.slice(2, -5)
  const bytes: number[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i)
    if (ch === 0x5f) {
      const hi = hexVal(body.charCodeAt(i + 1))
      const lo = hexVal(body.charCodeAt(i + 2))
      if (hi < 0 || lo < 0) return null
      bytes.push((hi << 4) | lo)
      i += 2
    } else if (isAsciiAlphaNum(ch)) {
      bytes.push(ch)
    } else {
      return null
    }
  }
  return decodeUtf8Bytes(bytes)
}

function removeMmkvKey(mmkv: MmkvLike, key: string): void {
  if (typeof mmkv.delete === 'function') mmkv.delete(key)
  else mmkv.remove?.(key)
}

let nextProbeSeq = 0

export function createReactNativeStorageChain(
  options: ReactNativeStorageChainOptions,
): ResilientMobileStorageHandle {
  const probeSeq = ++nextProbeSeq
  const clock = options.clock ?? resolveClock()
  const rawDebounce = options.debounceMs
  const debounceMs =
    typeof rawDebounce === 'number' && Number.isFinite(rawDebounce) && rawDebounce >= 0
      ? Math.floor(rawDebounce)
      : DEFAULT_STORAGE_DEBOUNCE_MS
  const prefix = `${options.namespace}:`
  const mmkv = options.mmkv ?? null
  const expoFs = options.expoFileSystem ?? null
  const asyncStorage = options.asyncStorage ?? null

  const cache = new Map<string, string | null>()
  const dirty = new Map<string, string | null>()
  let writeChain: Promise<void> = Promise.resolve()
  let tierIdx = 3
  let expoDir: string | null = null
  let initialized = false
  let closed = false
  let debounceTimer: unknown
  let tmpSeq = 0

  const qualify = (key: string): string => (key.startsWith(prefix) ? key : `${prefix}${key}`)

  const clearDebounce = (): void => {
    if (debounceTimer !== undefined) {
      clock.clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  const safeDeleteExpoTmp = async (fs: ExpoFileSystemLike, uri: string): Promise<void> => {
    try {
      await fs.deleteAsync(uri, { idempotent: true })
    } catch {
      // ignore tmp cleanup failure
    }
  }

  const writeExpoAtomically = async (
    fs: ExpoFileSystemLike,
    key: string,
    val: string | null,
  ): Promise<void> => {
    const fileName = encodeStorageFileName(key)
    const targetUri = `${expoDir!}${fileName}`
    if (val === null) {
      await fs.deleteAsync(targetUri, { idempotent: true })
      return
    }
    const tmpUri = `${expoDir!}${fileName}.p${probeSeq}.${++tmpSeq}.tmp`
    await fs.writeAsStringAsync(tmpUri, val)
    if (closed) {
      await safeDeleteExpoTmp(fs, tmpUri)
      return
    }
    try {
      await fs.moveAsync({ from: tmpUri, to: targetUri })
    } catch (err) {
      await safeDeleteExpoTmp(fs, tmpUri)
      throw err
    }
  }

  const enqueueWrite = (fn: () => Promise<void>): Promise<void> => {
    const next = writeChain.then(fn)
    writeChain = next.catch(() => {})
    return next
  }

  const writeToTier = async (
    activeTier: number,
    key: string,
    val: string | null,
  ): Promise<void> => {
    if (activeTier === 0) {
      if (val === null) removeMmkvKey(mmkv!, key)
      else mmkv!.set(key, val)
    } else if (activeTier === 1) {
      await writeExpoAtomically(expoFs!, key, val)
    } else {
      if (val === null) await asyncStorage!.removeItem(key)
      else await asyncStorage!.setItem(key, val)
    }
  }

  const tryActivate = async (startIdx: number, migrate: boolean): Promise<void> => {
    for (let idx = startIdx; idx !== 3; idx++) {
      if (closed) return
      if (idx === 0 && mmkv) {
        try {
          const probeKey = `${prefix}__p${probeSeq}__probe__`
          mmkv.set(probeKey, '1')
          const readBack = mmkv.getString(probeKey)
          removeMmkvKey(mmkv, probeKey)
          if (readBack !== '1') continue
          if (typeof mmkv.getAllKeys === 'function') {
            for (const k of mmkv.getAllKeys()) {
              if (k.startsWith(prefix) && !k.endsWith('__probe__')) {
                const v = mmkv.getString(k)
                if (v !== undefined) cache.set(k, v)
              }
            }
          }
          tierIdx = 0
          return
        } catch {
          continue
        }
      }

      if (idx === 1 && expoFs) {
        try {
          const baseDir = expoFs.documentDirectory || expoFs.cacheDirectory
          if (!baseDir) continue
          const rootDir = `${baseDir.replace(/\/+$/, '')}/ratata_storage/`
          expoDir = rootDir
          await expoFs.makeDirectoryAsync(rootDir, { intermediates: true })
          const probeUri = `${rootDir}__p${probeSeq}__probe__.tmp`
          await expoFs.writeAsStringAsync(probeUri, '1')
          let readBack: string
          try {
            readBack = await expoFs.readAsStringAsync(probeUri)
          } finally {
            await safeDeleteExpoTmp(expoFs, probeUri)
          }
          if (readBack !== '1') continue
          if (!migrate && typeof expoFs.readDirectoryAsync === 'function') {
            const entries = await expoFs.readDirectoryAsync(rootDir)
            for (const fileName of entries) {
              const decoded = decodeStorageFileName(fileName)
              if (decoded && decoded.startsWith(prefix) && !cache.has(decoded)) {
                try {
                  const v = await expoFs.readAsStringAsync(`${rootDir}${fileName}`)
                  if (!cache.has(decoded)) cache.set(decoded, v)
                } catch {
                  // ignore concurrently deleted entry
                }
              }
            }
          }
          if (migrate) {
            for (const [k, v] of cache) {
              if (closed) return
              await writeExpoAtomically(expoFs, k, v)
            }
          }
          if (closed) return
          tierIdx = 1
          return
        } catch {
          expoDir = null
          continue
        }
      }

      if (idx === 2 && asyncStorage) {
        try {
          const probeKey = `${prefix}__p${probeSeq}__probe__`
          await asyncStorage.setItem(probeKey, '1')
          const readBack = await asyncStorage.getItem(probeKey)
          await asyncStorage.removeItem(probeKey)
          if (readBack !== '1') continue
          if (!migrate && typeof asyncStorage.getAllKeys === 'function') {
            const allKeys = await asyncStorage.getAllKeys()
            const keys = allKeys.filter(
              (k) => k.startsWith(prefix) && !k.endsWith('__probe__') && !cache.has(k),
            )
            if (keys.length > 0) {
              if (typeof asyncStorage.multiGet === 'function') {
                const pairs = await asyncStorage.multiGet(keys)
                for (const [k, v] of pairs) {
                  if (v !== null && !cache.has(k)) cache.set(k, v)
                }
              } else {
                for (const k of keys) {
                  const v = await asyncStorage.getItem(k)
                  if (v !== null && !cache.has(k)) cache.set(k, v)
                }
              }
            }
          }
          if (migrate) {
            for (const [k, v] of cache) {
              if (closed) return
              if (v === null) await asyncStorage.removeItem(k)
              else await asyncStorage.setItem(k, v)
            }
          }
          if (closed) return
          tierIdx = 2
          return
        } catch {
          continue
        }
      }
    }
    tierIdx = 3
  }

  const flushDirtyNow = async (): Promise<void> => {
    clearDebounce()
    await enqueueWrite(async () => {
      if (tierIdx === 3) return
      const batch = [...dirty.entries()]
      dirty.clear()
      const activeTier = tierIdx
      for (const [key, val] of batch) {
        if (closed) return
        try {
          await writeToTier(activeTier, key, val)
        } catch {
          await tryActivate(activeTier + 1, true)
          return
        }
      }
    })
  }

  const scheduleFlush = (): void => {
    if (!initialized || tierIdx === 3) return
    if (debounceMs === 0) {
      void flushDirtyNow().catch(() => {})
      return
    }
    if (debounceTimer !== undefined) return
    debounceTimer = clock.setTimeout(() => {
      debounceTimer = undefined
      void flushDirtyNow().catch(() => {})
    }, debounceMs)
  }

  const readyPromise = tryActivate(0, false).then(() => {
    initialized = true
    if (dirty.size > 0 && !closed) {
      scheduleFlush()
    }
  })

  return {
    get tier(): ReactNativeStorageTier {
      return STORAGE_TIER_PRECEDENCE[tierIdx]!
    },

    ready(): Promise<void> {
      return readyPromise
    },

    getItem(key: string): string | null | Promise<string | null> {
      const k = qualify(key)
      if (cache.has(k)) return cache.get(k) ?? null
      if (tierIdx === 0 && mmkv) {
        try {
          const val = mmkv.getString(k) ?? null
          cache.set(k, val)
          return val
        } catch {
          return null
        }
      }
      if (tierIdx === 1 && expoFs && expoDir) {
        const uri = `${expoDir}${encodeStorageFileName(k)}`
        try {
          return Promise.resolve(expoFs.readAsStringAsync(uri)).then(
            (v) => {
              if (!cache.has(k)) cache.set(k, v)
              return v
            },
            () => null,
          )
        } catch {
          return null
        }
      }
      if (tierIdx === 2 && asyncStorage) {
        try {
          return Promise.resolve(asyncStorage.getItem(k)).then(
            (v) => {
              if (!cache.has(k)) cache.set(k, v)
              return v
            },
            () => null,
          )
        } catch {
          return null
        }
      }
      return null
    },

    setItem(key: string, value: string): void {
      if (closed) return
      const k = qualify(key)
      cache.set(k, value)
      dirty.set(k, value)
      scheduleFlush()
    },

    removeItem(key: string): void {
      if (closed) return
      const k = qualify(key)
      cache.set(k, null)
      dirty.set(k, null)
      scheduleFlush()
    },

    async flushPersistence(): Promise<void> {
      await readyPromise
      await flushDirtyNow()
    },

    close(): void {
      closed = true
      clearDebounce()
    },
  }
}
