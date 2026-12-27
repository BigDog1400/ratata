import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const requireFromTest = createRequire(import.meta.url)

describe('@ratata/core built dual ESM + CJS package integrity', () => {
  it('declares zero runtime dependencies and sideEffects: false', () => {
    const pkg = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8')) as {
      name: string
      sideEffects: boolean
      dependencies?: Record<string, string>
    }
    expect(pkg.name).toBe('@ratata/core')
    expect(pkg.sideEffects).toBe(false)
    expect(pkg.dependencies).toBeUndefined()
  })

  it('emits dual ESM + CJS runtime files, module type markers, and .d.ts declarations', () => {
    const esmPkg = JSON.parse(readFileSync(resolve(pkgRoot, 'dist/esm/package.json'), 'utf8')) as {
      type: string
    }
    const cjsPkg = JSON.parse(readFileSync(resolve(pkgRoot, 'dist/cjs/package.json'), 'utf8')) as {
      type: string
    }
    expect(esmPkg.type).toBe('module')
    expect(cjsPkg.type).toBe('commonjs')
    expect(existsSync(resolve(pkgRoot, 'dist/esm/index.js'))).toBe(true)
    expect(existsSync(resolve(pkgRoot, 'dist/esm/index.d.ts'))).toBe(true)
    expect(existsSync(resolve(pkgRoot, 'dist/cjs/index.js'))).toBe(true)
    expect(existsSync(resolve(pkgRoot, 'dist/cjs/index.d.ts'))).toBe(true)
  })

  it('loads identically via ESM import and CJS require with full runtime parity', async () => {
    const esmMod = (await import('../dist/esm/index.js')) as Record<string, unknown>
    const cjsMod = requireFromTest('../dist/cjs/index.js') as Record<string, unknown>

    const esmKeys = Object.keys(esmMod).sort()
    const cjsKeys = Object.keys(cjsMod).sort()
    expect(esmKeys).toEqual(cjsKeys)
    expect(esmKeys.length).toBe(68)
    for (const internal of [
      'normalizeDelayMs',
      'MAX_TIMER_MS',
      'normalizePositiveInt',
      'isPlainObject',
      'setOwn',
      'assignOwn',
    ]) {
      expect(esmMod[internal]).toBeUndefined()
      expect(cjsMod[internal]).toBeUndefined()
    }

    const requiredMethods = [
      'init',
      'capture',
      'screen',
      'identify',
      'setPersonProperties',
      'group',
      'register',
      'registerOnce',
      'unregister',
      'reset',
      'flush',
      'getFeatureFlag',
      'getFeatureFlagPayload',
      'isFeatureEnabled',
      'onFeatureFlags',
      'reloadFeatureFlags',
      'startReplay',
      'stopReplay',
      'isReplayActive',
      'getReplayStatus',
      'setOnline',
      'optOut',
      'optIn',
      'hasOptedOut',
      'RatataClient',
      'createRatataClient',
      'ratata',
      'default',
    ]
    for (const key of requiredMethods) {
      expect(esmMod[key]).toBeDefined()
      expect(cjsMod[key]).toBeDefined()
    }

    type ClientCtor = new (
      apiKey?: string,
      config?: Record<string, unknown>,
    ) => {
      capture(event: string, props?: Record<string, unknown>): { event: string; uuid: string; properties: Record<string, unknown> } | undefined
      identify(id: string): void
      getDistinctId(): string
      shutdown(): Promise<void>
    }

    const EsmClient = esmMod['RatataClient'] as ClientCtor
    const CjsClient = cjsMod['RatataClient'] as ClientCtor

    const esmClient = new EsmClient('rat_pk_test_esm', {
      persistence: 'memory',
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      contextProvider: () => ({ env_tag: 'esm' }),
    })
    const cjsClient = new CjsClient('rat_pk_test_cjs', {
      persistence: 'memory',
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      contextProvider: () => ({ env_tag: 'cjs' }),
    })

    const e1 = esmClient.capture('purchase', { total: 42 })
    const e2 = cjsClient.capture('purchase', { total: 42 })
    expect(e1?.event).toBe('purchase')
    expect(e2?.event).toBe('purchase')
    expect(e1?.properties['env_tag']).toBe('esm')
    expect(e2?.properties['env_tag']).toBe('cjs')
    expect(e1?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(e2?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

    esmClient.identify('alice')
    cjsClient.identify('alice')
    expect(esmClient.getDistinctId()).toBe('alice')
    expect(cjsClient.getDistinctId()).toBe('alice')

    await esmClient.shutdown()
    await cjsClient.shutdown()
  })

  it('emits zero TimeoutOverflowWarning and zero 1ms retry storms on real Node setTimeout under -25d in-flight NTP jump (ESM & CJS)', async () => {
    const esmMod = (await import('../dist/esm/index.js')) as Record<string, unknown>
    const cjsMod = requireFromTest('../dist/cjs/index.js') as Record<string, unknown>

    type QueueCtor = new (opts: Record<string, unknown>) => {
      enqueue(ev: Record<string, unknown>): boolean
      flush(opts?: { ignoreBackoff?: boolean }): Promise<void>
      dispose(): void
    }
    type MemStgCtor = new () => Record<string, unknown>
    type SafeStgCtor = new (adapter: Record<string, unknown>) => Record<string, unknown>

    const warnings: Error[] = []
    const onWarn = (w: Error): void => {
      warnings.push(w)
    }
    process.on('warning', onWarn)
    try {
      for (const mod of [esmMod, cjsMod]) {
        const Queue = mod['OfflineEventQueue'] as QueueCtor
        const MemStg = mod['MemoryStorageAdapter'] as MemStgCtor
        const SafeStg = mod['SafeStorage'] as SafeStgCtor

        let nowMs = 1_700_000_000_000
        let calls = 0
        let releaseSecond!: () => void
        const secondGate = new Promise<void>((r) => {
          releaseSecond = r
        })

        const q = new Queue({
          apiKey: 'pk_real_ntp',
          queueKey: 'ratata:pk_real_ntp:queue',
          persistToStorage: false,
          storage: new SafeStg(new MemStg()),
          transport: {
            sendBatch: async () => {
              calls += 1
              if (calls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '5' } }
              if (calls === 2) {
                await secondGate
                return { ok: false, status: 500 }
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => nowMs,
            setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
            clearTimeout: (h: unknown) => {
              globalThis.clearTimeout(h as ReturnType<typeof setTimeout>)
            },
          },
          rng: { nextFloat: () => 0.5, fillBytes: (b: Uint8Array) => b.fill(1) },
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 10_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })

        q.enqueue({
          uuid: '01941234-0000-7000-8000-000000000999',
          event: 'real_ntp_ev',
          distinct_id: 'u1',
          timestamp: '2023-11-14T22:13:20.000Z',
          seq: 1,
          properties: {},
        })
        await q.flush() // 429 Retry-After: 5s
        const p2 = q.flush({ ignoreBackoff: true })
        nowMs -= 2_160_000_000 // -25d cold-boot RTC jump while sendBatch #2 is in flight!
        releaseSecond()
        await p2
        // Wait 60ms on real Node event loop: a 1ms TimeoutOverflowWarning storm would fire call #3 immediately!
        await new Promise<void>((r) => globalThis.setTimeout(r, 60))
        expect(calls).toBe(2)
        q.dispose()
      }
    } finally {
      process.off('warning', onWarn)
    }
    expect(warnings.filter((w) => w.name === 'TimeoutOverflowWarning')).toEqual([])
  })
})
