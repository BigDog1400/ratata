import type { RatataSdkError, StorageAdapter, StorageKeys } from './types.js'

export function getStorageKeys(prefix: string, apiKey: string): StorageKeys {
  return {
    stateKey: `${prefix}:${apiKey}:state`,
    queueKey: `${prefix}:${apiKey}:queue`,
  }
}

export function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

export type SafeStorageTuple = readonly [
  () => boolean,
  () => Promise<void>,
  (key: string) => string | null | Promise<string | null>,
  (key: string, value: string) => void,
  (key: string) => void,
]

export function createMemoryStorage(): StorageAdapter & { clear(): void } {
  const data = new Map<string, string>()
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
    clear: () => {
      data.clear()
    },
  }
}

export class MemoryStorageAdapter implements StorageAdapter {
  #m = createMemoryStorage()

  getItem(key: string): string | null {
    return this.#m.getItem(key) as string | null
  }

  setItem(key: string, value: string): void {
    this.#m.setItem(key, value)
  }

  removeItem(key: string): void {
    this.#m.removeItem(key)
  }

  clear(): void {
    this.#m.clear()
  }
}

export function createSafeStorage(
  adapter: StorageAdapter,
  onError?: (error: RatataSdkError) => void,
): SafeStorageTuple {
  const hasReady = (): boolean => typeof adapter.ready === 'function'
  const report = (op: string, cause: unknown): void => {
    onError?.({ code: 'storage_error', message: `Storage ${op} failed`, cause })
  }
  const failGet = (err: unknown): null => (report('getItem', err), null)
  const runVoid = (op: string, fn: () => void | Promise<void>): Promise<void> => {
    try {
      return Promise.resolve(fn()).catch((err: unknown) => report(op, err))
    } catch (err) {
      report(op, err)
      return Promise.resolve()
    }
  }
  return [
    hasReady,
    () => (hasReady() ? runVoid('ready', () => adapter.ready!()) : Promise.resolve()),
    (key: string) => {
      try {
        const res = adapter.getItem(key)
        return isPromiseLike<string | null>(res) ? Promise.resolve(res).catch(failGet) : res
      } catch (err) {
        return failGet(err)
      }
    },
    (key: string, value: string) => {
      void runVoid('setItem', () => adapter.setItem(key, value))
    },
    (key: string) => {
      void runVoid('removeItem', () => adapter.removeItem(key))
    },
  ]
}

export class SafeStorage {
  #c: SafeStorageTuple

  constructor(adapter: StorageAdapter, onError?: (error: RatataSdkError) => void) {
    this.#c = createSafeStorage(adapter, onError)
  }

  hasReady(): boolean {
    return this.#c[0]()
  }

  ready(): Promise<void> {
    return this.#c[1]()
  }

  getItem(key: string): string | null | Promise<string | null> {
    return this.#c[2](key)
  }

  setItem(key: string, value: string): void {
    this.#c[3](key, value)
  }

  removeItem(key: string): void {
    this.#c[4](key)
  }
}
