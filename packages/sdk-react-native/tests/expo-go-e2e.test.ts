import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeChunk, verifyWirePrivacy } from '@ratata/replay-protocol'
import {
  createFakeAsyncStorage,
  createFakeNativeReplayBridge,
  FakeClock,
  flushMicrotasks,
  SeededRng,
} from './test-helpers.js'
import {
  createRatataReactNativeClient,
  RatataMask,
  RatataUnmask,
  validateRtrpEnvelopeQuick,
} from '../src/index.js'

const PKG_DIR = process.cwd()
const VECTORS_DIR = resolve(PKG_DIR, '../../spec/rtrp-vectors')
const MANIFEST = JSON.parse(readFileSync(resolve(VECTORS_DIR, 'manifest.json'), 'utf8')) as {
  readonly valid: ReadonlyArray<{ readonly name: string; readonly file: string }>
  readonly invalid: ReadonlyArray<{
    readonly name: string
    readonly file: string
    readonly expected_error: string
  }>
}

describe('@ratata/react-native packaging, Expo Go fallback, and RTRP golden vector E2E', () => {
  it('verifies package.json codegenConfig, expo-module.config.json, and app.plugin.js CJS load', () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, 'package.json'), 'utf8')) as {
      type?: string
      codegenConfig: { name: string; type: string; jsSrcsDir: string; android: { javaPackageName: string } }
      files: string[]
      dependencies: Record<string, string>
    }
    expect(pkg.type).toBeUndefined()
    expect(pkg.dependencies).toEqual({ '@ratata/core': 'workspace:*' })
    expect(pkg.codegenConfig).toEqual({
      name: 'RatataReplaySpec',
      type: 'modules',
      jsSrcsDir: 'src/specs',
      android: { javaPackageName: 'com.ratata.reactnative' },
    })
    expect(pkg.files).toEqual([
      'dist',
      'app.plugin.js',
      'rn-entry.mjs',
      'expo-module.config.json',
      'src/specs',
      'android',
      'ios',
    ])

    const expoModCfg = JSON.parse(
      readFileSync(resolve(PKG_DIR, 'expo-module.config.json'), 'utf8'),
    ) as {
      platforms: string[]
      apple: { modules: string[] }
      android: { modules: string[] }
    }
    expect(expoModCfg).toEqual({
      platforms: ['apple', 'android'],
      apple: { modules: ['RatataReplayExpoModule'] },
      android: { modules: ['com.ratata.reactnative.expo.RatataReplayExpoModule'] },
    })

    const require = createRequire(import.meta.url)
    const plugin = require(resolve(PKG_DIR, 'app.plugin.js')) as (
      cfg: Record<string, unknown>,
      opts?: Record<string, unknown>,
    ) => { ios?: { infoPlist?: Record<string, unknown> } }
    expect(typeof plugin).toBe('function')
    const patched = plugin({ name: 'TestApp' }, { captureMode: 'mobile_wireframe_tiles' })
    expect(patched.ios?.infoPlist?.['RatataReplayEnabled']).toBe(true)
    expect(patched.ios?.infoPlist?.['RatataReplayCaptureMode']).toBe('mobile_wireframe_tiles')
  })

  it('loads compiled dist/esm and dist/cjs cleanly in Node without react or react-native installed', async () => {
    const esm = (await import(resolve(PKG_DIR, 'dist/esm/index.js'))) as typeof import('../src/index.js')
    const require = createRequire(import.meta.url)
    const cjs = require(resolve(PKG_DIR, 'dist/cjs/index.js')) as typeof import('../src/index.js')

    expect(typeof esm.init).toBe('function')
    expect(typeof cjs.init).toBe('function')
    expect(typeof esm.RatataMask).toBe('function')
    expect(typeof cjs.RatataMask).toBe('function')

    const maskEsm = esm.RatataMask({ reason: 'password_input', collapsable: true })
    const maskCjs = cjs.RatataMask({ reason: 'explicit_mask', nativeID: 'card' })
    const maskSrc = RatataMask({ reason: 'sensitive_input' })
    const unmask = RatataUnmask({ nativeID: 'public' })
    expect(maskEsm.props['collapsable']).toBe(false)
    expect(maskEsm.props['nativeID']).toBe('__ratata_mask__:password_input')
    expect(maskCjs.props['collapsable']).toBe(false)
    expect(maskCjs.props['nativeID']).toBe('__ratata_mask__:explicit_mask:card')
    expect(maskSrc.props['collapsable']).toBe(false)
    expect(maskSrc.props['nativeID']).toBe('__ratata_mask__:sensitive_input')
    expect(unmask.props['collapsable']).toBe(false)
    expect(unmask.props['nativeID']).toBe('__ratata_unmask__:explicit:public')
  })

  it('degrades gracefully in Expo Go with available === false and persists offline queue across restarts', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const rng = new SeededRng(42)
    const { asyncStorage } = createFakeAsyncStorage()
    const batches: unknown[] = []
    let failServer = true

    const client1 = createRatataReactNativeClient('rat_pk_expogo', {
      host: 'http://localhost:8080',
      clock,
      rng,
      asyncStorage,
      storageDebounceMs: 0,
      flushIntervalMs: 0,
      preloadFeatureFlags: false,
      rnEnv: {
        Platform: { OS: 'ios', Version: '18.2' },
        expoConstants: { executionEnvironment: 'storeClient' },
      },
      transport: {
        async sendBatch(batch) {
          if (failServer) return { ok: false, status: 503 }
          batches.push(...batch.batch)
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        async evaluateFlags() {
          return {
            ok: true,
            status: 200,
            body: { flags: { dark_mode: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'r1' },
          }
        },
      },
    })

    await client1.ready()
    expect(client1.getStorageTier()).toBe('async-storage')
    expect(client1.getReplayStatus()).toMatchObject({
      available: false,
      backend: 'none',
      state: 'unavailable',
      active: false,
      reason: 'expo_go_unavailable',
    })
    await expect(client1.startReplay()).resolves.toBeUndefined()
    expect(client1.isReplayActive()).toBe(false)

    client1.capture('offline_event', { step: 1 })
    await client1.flush()
    expect(batches).toHaveLength(0)
    await client1.shutdown()

    failServer = false
    const client2 = createRatataReactNativeClient('rat_pk_expogo', {
      host: 'http://localhost:8080',
      clock,
      rng,
      asyncStorage,
      storageDebounceMs: 0,
      flushIntervalMs: 0,
      preloadFeatureFlags: false,
      transport: {
        async sendBatch(batch) {
          batches.push(...batch.batch)
          return { ok: true, status: 202, body: { accepted: batch.batch.length, deduplicated: 0, warnings: [] } }
        },
        async evaluateFlags() {
          return {
            ok: true,
            status: 200,
            body: { flags: { dark_mode: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'r2' },
          }
        },
      },
    })
    await client2.ready()
    await client2.flush({ ignoreBackoff: true })
    expect(batches).toHaveLength(1)
    await client2.shutdown()
  })

  it('validates and transmits real spec/rtrp-vectors/ golden frames end-to-end with @ratata/replay-protocol parity', async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const rng = new SeededRng(42)
    const uploaded: Uint8Array[] = []
    const fakeBridge = createFakeNativeReplayBridge({ available: true })

    const vector02 = new Uint8Array(
      readFileSync(resolve(VECTORS_DIR, '02_mobile_full_session_deflate.rtrp')),
    )
    const quick = validateRtrpEnvelopeQuick(vector02)
    expect(quick.ok).toBe(true)
    if (!quick.ok) throw new Error('unexpected')

    fakeBridge.spool.push({
      chunkId: 'golden_02',
      sessionId: quick.header.sessionId,
      windowId: quick.header.windowId,
      chunkSeq: quick.header.chunkSeq,
      byteLength: vector02.byteLength,
      hasFullSnapshot: quick.header.hasFullSnapshot,
      isFinal: quick.header.isFinal,
      payloadBytes: vector02,
    })

    const client = createRatataReactNativeClient('rat_pk_golden', {
      host: 'http://localhost:8080',
      persistence: 'memory',
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      clock,
      rng,
      nativeReplayBridge: fakeBridge.bridge,
      binaryFetch: async (_url, init) => {
        expect(init.headers['Content-Type']).toBe('application/vnd.ratata.rtrp+bin')
        expect(init.body).toBeInstanceOf(Uint8Array)
        uploaded.push(init.body)
        return { ok: true, status: 202, async json() { return {} } }
      },
    })

    await client.ready()
    await client.startReplay()
    await flushMicrotasks(12)

    expect(uploaded).toHaveLength(1)
    expect(fakeBridge.ackedChunkIds).toContain('golden_02')

    const decoded = decodeChunk(uploaded[0]!)
    expect(decoded.header.capture_mode).toBe('mobile_wireframe_tiles')
    expect(verifyWirePrivacy(uploaded[0]!).ok).toBe(true)

    for (const v of MANIFEST.valid) {
      const bytes = new Uint8Array(readFileSync(resolve(VECTORS_DIR, v.file)))
      expect(validateRtrpEnvelopeQuick(bytes).ok).toBe(true)
      expect(decodeChunk(bytes).header.capture_mode).toBeTruthy()
    }
    for (const v of MANIFEST.invalid) {
      const bytes = new Uint8Array(readFileSync(resolve(VECTORS_DIR, v.file)))
      let threwCode = ''
      try {
        decodeChunk(bytes)
      } catch (err) {
        threwCode = (err as { code?: string }).code ?? 'err'
      }
      expect(threwCode).toBe(v.expected_error)
    }

    await client.shutdown()
  })
})
