// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  decodeChunk,
  deduplicateAndSortChunks,
  verifyPasswordLengthInvariance,
  verifyWirePrivacy,
} from '@ratata/replay-protocol'
import {
  createIdbBackend,
  createRatataWebClient,
  extractBrowserContext,
  isBrowserEnvironment,
  ratataWeb,
} from '../src/index.js'
import {
  ALL_MASKED_INPUT_OPTIONS,
  createSanitizeState,
  createWebReplayController,
  isLiveMaskedInput,
  mergeSelectors,
  readBrowserViewport,
  ReplayIngestTransport,
  resolveSanitizePolicy,
  sanitizeRrwebEvent,
  shouldMaskInputType,
  WebReplayController,
} from '../src/replay/index.js'
import type { BinaryFetchLike, BrowserRuntimeEnv, FetchResponseLike } from '../src/types.js'
import { FakeClock, SeededRng } from './test-helpers.js'

function makeFakeIdbFactory(): IDBFactory {
  const dbs = new Map<string, Map<string, Map<string, string>>>()
  const fire = <T>(req: Record<string, unknown>, result: T): void => {
    queueMicrotask(() => {
      req['result'] = result
      ;(req['onsuccess'] as (() => void) | undefined)?.()
    })
  }
  return {
    open(name: string) {
      const req: Record<string, unknown> = {}
      queueMicrotask(() => {
        let stores = dbs.get(name)
        const isNew = !stores
        if (!stores) {
          stores = new Map()
          dbs.set(name, stores)
        }
        const db = {
          objectStoreNames: { contains: (s: string) => stores!.has(s) },
          createObjectStore(s: string) {
            stores!.set(s, new Map())
            return {}
          },
          transaction(s: string) {
            const kv = stores!.get(s)!
            return {
              objectStore: () => ({
                getAllKeys() {
                  const r: Record<string, unknown> = {}
                  fire(r, [...kv.keys()])
                  return r
                },
                getAll() {
                  const r: Record<string, unknown> = {}
                  fire(r, [...kv.values()])
                  return r
                },
                put(v: string, k: string) {
                  const r: Record<string, unknown> = {}
                  kv.set(k, v)
                  fire(r, k)
                  return r
                },
                delete(k: string) {
                  const r: Record<string, unknown> = {}
                  kv.delete(k)
                  fire(r, undefined)
                  return r
                },
              }),
            }
          },
          close() {},
        }
        req['result'] = db
        if (isNew) (req['onupgradeneeded'] as (() => void) | undefined)?.()
        ;(req['onsuccess'] as (() => void) | undefined)?.()
      })
      return req as unknown as IDBOpenDBRequest
    },
  } as unknown as IDBFactory
}

afterEach(async () => {
  await ratataWeb.shutdown()
  document.body.innerHTML = ''
  window.localStorage.clear()
})

describe('@ratata/web jsdom browser & real rrweb integration', () => {
  it('captures real DOM mutations with @rrweb/record, masks passwords/inputs/.ratata-block/.ratata-mask, and encodes valid RTRP v1 chunks', async () => {
    document.body.innerHTML = `
      <main id="app">
        <h1>Checkout</h1>
        <input id="pw" type="password" value="UltraSecretPass99" />
        <input id="email" type="email" value="victim@example.com" />
        <div class="ratata-block">BlockedCard4111222233334444</div>
        <span data-ratata-mask="true">MaskedSSN987654321</span>
        <button id="buy">Pay</button>
      </main>
    `

    const clock = new FakeClock(1_700_000_000_000)
    const rng = new SeededRng(99)
    const uploadedFrames: Array<{ url: string; contentType: string; apiKey: string; bytes: Uint8Array }> = []
    const fetchFn: BinaryFetchLike = async (url, init) => {
      if (init.body instanceof Uint8Array) {
        uploadedFrames.push({
          url,
          contentType: init.headers['Content-Type'] ?? '',
          apiKey: init.headers['X-Ratata-Api-Key'] ?? '',
          bytes: new Uint8Array(init.body),
        })
      }
      return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
    }

    const client = createRatataWebClient('rat_pk_jsdom_1', {
      host: 'https://ingest.ratata.test',
      clock,
      rng,
      persistence: 'memory',
      capturePageview: true,
      flushAt: 100,
      flushIntervalMs: 0,
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: window.navigator as unknown as BrowserRuntimeEnv['navigator'],
        fetch: async () => ({
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: async () => '{"flags":{}}',
          json: async () => ({ flags: {} }),
        }),
      },
      replayLoader: async () => ({
        createWebReplayController: (deps) =>
          createWebReplayController({
            ...deps,
            fetchFn,
          }),
      }),
    })
    await client.ready()

    const initialEvents = client.peekPendingEvents()
    expect(initialEvents.some((e) => e.event.event === '$pageview')).toBe(true)
    expect(initialEvents[0]!.event.properties['$lib']).toBe('@ratata/web')

    await client.startReplay({ flushIntervalMs: 5_000 })
    expect(client.isReplayActive()).toBe(true)
    expect(client.getReplayStatus().state).toBe('active')

    // Mutate the live jsdom DOM so real @rrweb/record emits incremental events
    const p = document.createElement('p')
    p.textContent = 'Order confirmed'
    document.getElementById('app')!.appendChild(p)
    const pwInput = document.getElementById('pw') as HTMLInputElement
    pwInput.value = 'ChangedSecret777'
    pwInput.dispatchEvent(new Event('input', { bubbles: true }))

    await new Promise((r) => setTimeout(r, 25))
    await client.flush()
    await client.stopReplay()

    expect(client.isReplayActive()).toBe(false)
    expect(uploadedFrames.length).toBeGreaterThanOrEqual(1)

    let sawFullSnapshot = false
    let allDecodedLines = ''
    for (let i = 0; i < uploadedFrames.length; i++) {
      const f = uploadedFrames[i]!
      expect(f.url).toBe('https://ingest.ratata.test/api/v1/replay/ingest')
      expect(f.contentType).toBe('application/vnd.ratata.rtrp+bin')
      expect(f.apiKey).toBe('rat_pk_jsdom_1')

      const decoded = decodeChunk(f.bytes)
      expect(decoded.header.platform).toBe('web')
      expect(decoded.header.compression).toBe('gzip')
      expect(decoded.header.capture_mode).toBe('web_rrweb_ndjson')
      expect(decoded.header.has_crc32).toBe(true)
      expect(decoded.header.chunk_seq).toBe(i)
      if (decoded.header.has_full_snapshot) sawFullSnapshot = true
      expect(decoded.payload.kind).toBe('web_rrweb_ndjson')
      if (decoded.payload.kind === 'web_rrweb_ndjson') {
        allDecodedLines += decoded.payload.data.join('\n') + '\n'
      }
    }

    expect(sawFullSnapshot).toBe(true)
    // Zero plaintext leaks across password, email, blocked subtree, masked node, and typed password input
    expect(allDecodedLines).not.toContain('UltraSecretPass99')
    expect(allDecodedLines).not.toContain('ChangedSecret777')
    expect(allDecodedLines).not.toContain('victim@example.com')
    expect(allDecodedLines).not.toContain('BlockedCard4111222233334444')
    expect(allDecodedLines).not.toContain('MaskedSSN987654321')

    await client.shutdown()
  })

  it('persists and rehydrates events across real createIdbBackend and browser pagehide/visibilitychange lifecycle', async () => {
    const idbFactory = makeFakeIdbFactory()
    const beaconPayloads: Array<{ url: string; size: number; type: string }> = []
    const env: BrowserRuntimeEnv = {
      window: window as unknown as BrowserRuntimeEnv['window'],
      document: document as unknown as BrowserRuntimeEnv['document'],
      location: window.location,
      screen: window.screen,
      navigator: {
        userAgent: window.navigator.userAgent,
        onLine: true,
        sendBeacon: (url, data) => {
          const blob = data as Blob
          beaconPayloads.push({ url, size: blob.size, type: blob.type })
          return true
        },
      },
      indexedDB: idbFactory,
      localStorage: window.localStorage,
      fetch: async () => ({
        status: 200,
        ok: true,
        headers: { get: () => null },
        text: async () => '{"flags":{}}',
        json: async () => ({ flags: {} }),
      }),
    }

    const clock = new FakeClock(1_700_000_000_000)
    const rng = new SeededRng(7)

    // Verify IDB backend directly
    const backend = createIdbBackend(idbFactory, 'direct_test_db')
    await backend.open()
    await backend.setItem('a', '1')
    await backend.setItem('b', '2')
    await backend.removeItem('a')
    expect(await backend.getAll()).toEqual([['b', '2']])
    backend.close()

    // First client persists to IDB while offline, then closes
    const c1 = createRatataWebClient('rat_pk_persist_1', {
      host: 'https://ingest.ratata.test',
      browserEnv: env,
      clock,
      rng,
      online: false,
      capturePageview: false,
      flushIntervalMs: 0,
    })
    await c1.ready()
    expect(c1.getStorageTier()).toBe('indexeddb')
    c1.capture('persisted_before_reload', { step: 1 })
    await new Promise((r) => setTimeout(r, 10))
    await c1.shutdown()

    // Second client reloads from the same IDB and merges early captures
    const c2 = createRatataWebClient('rat_pk_persist_1', {
      host: 'https://ingest.ratata.test',
      browserEnv: env,
      clock,
      rng,
      online: false,
      capturePageview: false,
      flushIntervalMs: 0,
    })
    c2.capture('early_before_hydrate', { step: 2 })
    await c2.ready()

    const names = c2.peekPendingEvents().map((e) => e.event.event)
    expect(names).toContain('persisted_before_reload')
    expect(names).toContain('early_before_hydrate')

    // Dispatch real jsdom pagehide -> auto-captures $pageleave and flushes via text/plain Blob sendBeacon
    window.dispatchEvent(new Event('pagehide'))
    expect(beaconPayloads.length).toBeGreaterThanOrEqual(1)
    expect(beaconPayloads[0]!.url).toBe('https://ingest.ratata.test/api/v1/batch?api_key=rat_pk_persist_1')
    expect(beaconPayloads[0]!.type).toBe('text/plain')
    expect(beaconPayloads[0]!.size).toBeGreaterThan(0)
    expect(c2.getQueueSize()).toBe(0)

    await c2.shutdown()
  })

  it('extracts viewport/context cleanly and supports zero-DOM SSR checks', () => {
    expect(isBrowserEnvironment()).toBe(true)
    expect(isBrowserEnvironment({})).toBe(false)

    const ssrCtx = extractBrowserContext({})
    expect(ssrCtx).toEqual({ $lib: '@ratata/web', $lib_version: '0.1.0' })

    const vp = readBrowserViewport({
      window: {
        innerWidth: 1440,
        innerHeight: 900,
        devicePixelRatio: 2,
        screen: { width: 1440, height: 900, orientation: { type: 'landscape-primary' } },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    })
    expect(vp).toEqual({ width: 1440, height: 900, densityX100: 200, orientation: 'landscape_left' })
  })

  it('uploads analytics, lazy replay, and unload keepalive fallback without Illegal invocation using strict WebIDL env.fetch (no fetchFn override)', async () => {
    document.body.innerHTML = '<main id="strict-app"><p>Strict Receiver Test</p></main>'
    const clock = new FakeClock(1_700_000_000_000)
    const rng = new SeededRng(101)
    let illegalInvocations = 0
    const analyticsCalls: string[] = []
    const replayFrames: Uint8Array[] = []
    const unloadCalls: string[] = []

    const strictEnv: BrowserRuntimeEnv = {
      window: window as unknown as BrowserRuntimeEnv['window'],
      document: document as unknown as BrowserRuntimeEnv['document'],
      location: window.location,
      screen: window.screen,
      navigator: { userAgent: window.navigator.userAgent, onLine: true },
      fetch: async function (this: unknown, url, init): Promise<FetchResponseLike> {
        if (this !== strictEnv) {
          illegalInvocations++
          throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
        }
        const body = (init as { readonly body?: unknown }).body
        if (url.includes('/api/v1/replay/ingest')) {
          if (body instanceof Uint8Array) replayFrames.push(new Uint8Array(body))
        } else if (url.includes('/api/v1/batch') && url.includes('api_key=')) {
          unloadCalls.push(url)
        } else if (url.includes('/api/v1/batch')) {
          analyticsCalls.push(url)
        }
        return {
          status: 202,
          ok: true,
          headers: { get: () => null },
          json: async () => ({ flags: {} }),
        }
      },
    }

    const client = createRatataWebClient('rat_pk_strict_1', {
      host: 'https://ingest.ratata.test',
      browserEnv: strictEnv,
      clock,
      rng,
      persistence: 'memory',
      capturePageview: true,
      preloadFeatureFlags: false,
      flushAt: 100,
      flushIntervalMs: 0,
      // Intentionally do NOT override fetchFn — exercises createWebReplayController's env.fetch binding!
      replayLoader: async () => ({ createWebReplayController }),
    })
    await client.ready()
    await client.flush()
    await client.startReplay({ flushIntervalMs: 0 })
    const p = document.createElement('p')
    p.textContent = 'strict-mut'
    document.getElementById('strict-app')!.appendChild(p)
    await new Promise((r) => setTimeout(r, 20))
    await client.stopReplay()

    // Unload fallback without sendBeacon must also bind strict env.fetch without Illegal invocation
    client.capture('unload_event', { ok: true })
    client.flushOnUnload({ isFinal: true })
    await Promise.resolve()

    expect(illegalInvocations).toBe(0)
    expect(analyticsCalls.length).toBeGreaterThanOrEqual(1)
    expect(replayFrames.length).toBeGreaterThanOrEqual(1)
    expect(unloadCalls.length).toBe(1)
    expect(decodeChunk(replayFrames[0]!).header.has_full_snapshot).toBe(true)
    await client.shutdown()
  })

  it('masks all Wave 1 privacy canaries across CompressionStream, fflate fallback, and unload-sync AND preserves byte-for-byte password-length invariance', async () => {
    const canaries = [
      'CANARY_IN_PH',
      'CANARY_IN_ARIA',
      'CANARY_MSK_ARIA',
      'CANARY_MSK_TITLE',
      'CANARY_MSK_DATA',
      'CANARY_ATTR_MSK_TITLE',
      'CANARY_DYN_OPT_VAL',
      'CANARY_DYN_OPT_TXT',
      'CANARY_DYN_OG_OPT_VAL',
      'CANARY_DYN_TA_TXT',
      'CANARY_DYN_BLOCK_CHARDATA',
      'CANARY_HIDDEN_CSRF',
      'CANARY_COMMA_ROLE',
    ]

    const runPrivacyScenario = async (mode: 'cs' | 'fflate' | 'unload'): Promise<Uint8Array[]> => {
      document.body.innerHTML = `
        <main id="priv">
          <input id="in1" type="text" value="init_v" placeholder="CANARY_IN_PH" aria-label="CANARY_IN_ARIA" />
          <div class="ratata-mask" aria-label="CANARY_MSK_ARIA" data-user-secret="CANARY_MSK_DATA">
            <span id="ms" title="CANARY_MSK_TITLE">masked_text</span>
          </div>
          <div data-ratata-mask="1"><em title="CANARY_ATTR_MSK_TITLE">masked_attr_text</em></div>
          <select id="sel"><optgroup id="og" label="group"></optgroup></select>
          <textarea id="ta"></textarea>
          <div id="db"><span id="db-child">BEFORE_BLOCK</span></div>
          <div data-role="x,y">CANARY_COMMA_ROLE</div>
        </main>
      `
      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const frames: Uint8Array[] = []
      const beaconFrames: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const env: BrowserRuntimeEnv = {
          window: window as unknown as BrowserRuntimeEnv['window'],
          document: document as unknown as BrowserRuntimeEnv['document'],
          location: window.location,
          screen: window.screen,
          navigator: {
            userAgent: window.navigator.userAgent,
            onLine: true,
            sendBeacon: (_url, data) => {
              if (data instanceof Uint8Array) {
                beaconFrames.push(new Uint8Array(data))
              } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                beaconReads.push(
                  new Promise<void>((resolve) => {
                    const fr = new FileReader()
                    fr.onload = () => {
                      if (fr.result instanceof ArrayBuffer) beaconFrames.push(new Uint8Array(fr.result))
                      resolve()
                    }
                    fr.readAsArrayBuffer(data)
                  }),
                )
              }
              return true
            },
          },
          fetch: async function (this: unknown, url, init): Promise<FetchResponseLike> {
            const body = (init as { readonly body?: unknown }).body
            if (url.includes('/api/v1/replay/ingest') && body instanceof Uint8Array) {
              frames.push(new Uint8Array(body))
            }
            return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
          },
        }
        const client = createRatataWebClient('rat_pk_priv_1', {
          host: 'https://ingest.ratata.test',
          browserEnv: env,
          clock: new FakeClock(1_700_000_000_000),
          rng: new SeededRng(55),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({ createWebReplayController }),
        })
        await client.ready()
        await client.startReplay({ flushIntervalMs: 0, maskTextSelector: '[data-role="x,y"]' })

        // Dynamic <option> in <select> & <optgroup>, dynamic <textarea> text, dynamic .ratata-block + characterData
        const opt1 = document.createElement('option')
        opt1.value = 'CANARY_DYN_OPT_VAL'
        opt1.textContent = 'CANARY_DYN_OPT_TXT'
        document.getElementById('sel')!.appendChild(opt1)

        const opt2 = document.createElement('option')
        opt2.value = 'CANARY_DYN_OG_OPT_VAL'
        opt2.textContent = 'og_opt'
        document.getElementById('og')!.appendChild(opt2)

        document.getElementById('ta')!.appendChild(document.createTextNode('CANARY_DYN_TA_TXT'))

        document.getElementById('db')!.classList.add('ratata-block')
        await new Promise((r) => setTimeout(r, 15))
        document.getElementById('db-child')!.firstChild!.nodeValue = 'CANARY_DYN_BLOCK_CHARDATA'
        await new Promise((r) => setTimeout(r, 20))

        if (mode === 'unload') {
          client.flushOnUnload({ isFinal: true })
          await Promise.all(beaconReads)
          await client.shutdown()
          return beaconFrames
        }

        await client.stopReplay()
        await client.shutdown()
        return frames
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }

    for (const mode of ['cs', 'fflate', 'unload'] as const) {
      const modeFrames = await runPrivacyScenario(mode)
      expect(modeFrames.length).toBeGreaterThanOrEqual(1)
      for (const wire of modeFrames) {
        const res = verifyWirePrivacy(wire, canaries)
        expect(res.ok).toBe(true)
        expect(res.violations).toEqual([])
      }
    }

    // <input type="hidden"> masked even when maskAllInputs: false
    document.body.innerHTML = '<form><input type="hidden" value="CANARY_HIDDEN_CSRF" /></form>'
    const hiddenFrames: Uint8Array[] = []
    const hiddenClient = createRatataWebClient('rat_pk_hid_1', {
      host: 'https://ingest.ratata.test',
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async (_url, init): Promise<FetchResponseLike> => {
          const body = (init as { readonly body?: unknown }).body
          if (body instanceof Uint8Array) hiddenFrames.push(new Uint8Array(body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      },
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(56),
      persistence: 'memory',
      capturePageview: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      replayLoader: async () => ({ createWebReplayController }),
    })
    await hiddenClient.ready()
    await hiddenClient.startReplay({ flushIntervalMs: 0, maskAllInputs: false, maskInputOptions: { password: false } })
    await hiddenClient.stopReplay()
    await hiddenClient.shutdown()
    expect(hiddenFrames.length).toBeGreaterThanOrEqual(1)
    expect(verifyWirePrivacy(hiddenFrames[0]!, ['CANARY_HIDDEN_CSRF']).ok).toBe(true)

    // Byte-for-byte password-length invariance (3 chars vs 64 chars) via real @rrweb/record@2.4.1 -> WebReplayController -> RTRP v1 wire bytes
    document.body.innerHTML = '<input id="pw-inv" type="password" />'
    const pwEl = document.getElementById('pw-inv') as HTMLInputElement
    const shortPw = 'p4!'
    const longPw = 'LongSecretPasswordWithSixtyFourCharacters0123456789abcdefghijkl!'
    const liveInputChunks: Uint8Array[] = []
    const {
      buildRrwebRecordOptions,
      createRrwebRecorderAdapter,
      ReplayIngestTransport,
      WebReplayController,
    } = await import('../src/replay/index.js')
    const invCtx = {
      apiKey: 'rat_pk_inv',
      host: 'https://ingest.ratata.test',
      sessionId: '0195e000-0000-7000-8000-000000000001',
      windowId: '0195e000-0000-7000-8000-000000000011',
      distinctId: 'inv-u',
      identityEpoch: 0,
    }
    const capturedLiveEvents: Array<
      Parameters<Parameters<ReturnType<typeof createRrwebRecorderAdapter>['start']>[0]['emit']>[0]
    > = []
    const realAdapter = createRrwebRecorderAdapter()
    const stopRec = realAdapter.start(
      buildRrwebRecordOptions(undefined, (ev) => {
        if (ev.type === 3) capturedLiveEvents.push(ev)
      }),
    )
    pwEl.value = shortPw
    pwEl.dispatchEvent(new Event('input', { bubbles: true }))
    pwEl.value = ''
    pwEl.dispatchEvent(new Event('input', { bubbles: true }))
    pwEl.value = longPw
    pwEl.dispatchEvent(new Event('input', { bubbles: true }))
    stopRec?.()

    expect(capturedLiveEvents.length).toBe(3)
    for (const liveEv of [capturedLiveEvents[0]!, capturedLiveEvents[2]!]) {
      const wireOut: Uint8Array[] = []
      const tr = new ReplayIngestTransport({
        clock: new FakeClock(1_700_000_000_000),
        rng: new SeededRng(77),
        fetchFn: async (_url, init) => {
          if (init.body instanceof Uint8Array) wireOut.push(new Uint8Array(init.body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      })
      const ctrl = new WebReplayController({
        recorder: {
          start(o) {
            // Normalize only the import-time Date.now() timestamp so rrweb's masked payload is compared byte-for-byte
            o.emit({ ...liveEv, timestamp: 1_700_000_000_000 }, false)
            return () => {}
          },
          takeFullSnapshot() {},
        },
        transport: tr,
        clock: new FakeClock(1_700_000_000_000),
        viewportProvider: () => ({ width: 1024, height: 768, densityX100: 100, orientation: 'landscape_left' }),
      })
      ctrl.start(invCtx, { flushIntervalMs: 0 })
      await ctrl.shutdown()
      liveInputChunks.push(wireOut[0]!)
    }
    const inv = verifyPasswordLengthInvariance(liveInputChunks[0]!, liveInputChunks[1]!, shortPw, longPw)
    expect(inv.ok).toBe(true)
    expect(inv.bytesIdentical).toBe(true)
  })

  it('prevents Bob phantom chunks on reset({ stopReplay: true }), blocks reset() microtask gap leaks, pairs [Meta, FullSnapshot], drains old session on 30-min idle rollover, and leaves 0 timers after stopReplay() on 503', async () => {
    const makeClientEnv = (
      onReplayFrame: (bytes: Uint8Array) => number,
      clock: FakeClock,
    ) => {
      const env: BrowserRuntimeEnv = {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async function (this: unknown, url, init): Promise<FetchResponseLike> {
          const body = (init as { readonly body?: unknown }).body
          if (url.includes('/api/v1/replay/ingest') && body instanceof Uint8Array) {
            const st = onReplayFrame(new Uint8Array(body))
            return { status: st, ok: st >= 200 && st < 300, headers: { get: () => null }, json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({ flags: {} }) }
        },
      }
      return createRatataWebClient('rat_pk_iso_1', {
        host: 'https://ingest.ratata.test',
        browserEnv: env,
        clock,
        rng: new SeededRng(88),
        persistence: 'memory',
        capturePageview: false,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        replayLoader: async () => ({ createWebReplayController }),
      })
    }

    // 1. reset({ stopReplay: true }) -> ONLY Alice's session emits chunks, ZERO Bob phantom chunks!
    document.body.innerHTML = '<div id="iso">ALICE_SCREEN_STOP</div>'
    const c1Clock = new FakeClock(1_700_000_000_000)
    const c1Frames: Uint8Array[] = []
    const c1 = makeClientEnv((b) => {
      c1Frames.push(b)
      return 202
    }, c1Clock)
    await c1.ready()
    c1.identify('user_alice')
    const aliceSid1 = c1.getSessionId()
    await c1.startReplay({ flushIntervalMs: 0 })
    await c1.reset({ stopReplay: true })
    const bobSid1 = c1.getSessionId()
    expect(bobSid1).not.toBe(aliceSid1)
    expect(c1.isReplayActive()).toBe(false)
    expect(c1Frames.length).toBeGreaterThanOrEqual(1)
    for (const f of c1Frames) {
      const dec = decodeChunk(f)
      expect(dec.header.session_id).toBe(aliceSid1)
      expect(dec.header.session_id).not.toBe(bobSid1)
    }
    expect(decodeChunk(c1Frames[c1Frames.length - 1]!).header.is_final).toBe(true)
    await c1.shutdown()

    // 2. reset() (keeping replay active): microtask gap mutation does NOT bleed into Bob, and Bob's chunk_seq=0 has has_full_snapshot=true!
    document.body.innerHTML = '<div id="iso2">ALICE_INITIAL</div>'
    const c2Clock = new FakeClock(1_700_000_000_000)
    const c2Frames: Uint8Array[] = []
    const c2 = makeClientEnv((b) => {
      c2Frames.push(b)
      return 202
    }, c2Clock)
    await c2.ready()
    c2.identify('user_alice_2')
    const aliceSid2 = c2.getSessionId()
    await c2.startReplay({ flushIntervalMs: 0 })
    const resetP = c2.reset()
    document.getElementById('iso2')!.textContent = 'BOB_AFTER_RESET'
    await resetP
    const bobSid2 = c2.getSessionId()
    await c2.stopReplay()
    await c2.shutdown()
    const bobChunks = c2Frames.map((b) => decodeChunk(b)).filter((d) => d.header.session_id === bobSid2)
    expect(bobChunks.length).toBeGreaterThanOrEqual(1)
    expect(bobChunks[0]!.header.chunk_seq).toBe(0)
    expect(bobChunks[0]!.header.has_full_snapshot).toBe(true)
    const aliceChunks2 = c2Frames.map((b) => decodeChunk(b)).filter((d) => d.header.session_id === aliceSid2)
    expect(aliceChunks2.length).toBeGreaterThanOrEqual(1)
    expect(aliceChunks2[aliceChunks2.length - 1]!.header.is_final).toBe(true)

    // 3. 30-min idle rollover: old session drains with is_final=true BEFORE new session starts cleanly at chunk_seq=0 (has_full_snapshot=true)
    document.body.innerHTML = '<div id="idle">OLD_SESSION_TEXT</div>'
    const c3Clock = new FakeClock(1_700_000_000_000)
    const c3Frames: Uint8Array[] = []
    const c3 = makeClientEnv((b) => {
      c3Frames.push(b)
      return 202
    }, c3Clock)
    await c3.ready()
    const oldIdleSid = c3.getSessionId()
    await c3.startReplay({ flushIntervalMs: 0 })
    c3Clock.advance(31 * 60 * 1000)
    c3.capture('after_30m_idle')
    const newIdleSid = c3.getSessionId()
    expect(newIdleSid).not.toBe(oldIdleSid)
    await c3.stopReplay()
    await c3.shutdown()
    const oldIdleChunks = c3Frames.map((b) => decodeChunk(b)).filter((d) => d.header.session_id === oldIdleSid)
    const newIdleChunks = c3Frames.map((b) => decodeChunk(b)).filter((d) => d.header.session_id === newIdleSid)
    expect(oldIdleChunks.length).toBeGreaterThanOrEqual(1)
    expect(oldIdleChunks[oldIdleChunks.length - 1]!.header.is_final).toBe(true)
    expect(newIdleChunks.length).toBeGreaterThanOrEqual(1)
    expect(newIdleChunks[0]!.header.chunk_seq).toBe(0)
    expect(newIdleChunks[0]!.header.has_full_snapshot).toBe(true)

    // 4. stopReplay() after HTTP 503 leaves 0 pending timers after shutdown()
    document.body.innerHTML = '<div id="err503">RetryTimerCheck</div>'
    const c4Clock = new FakeClock(1_700_000_000_000)
    const c4 = makeClientEnv(() => 503, c4Clock)
    await c4.ready()
    await c4.startReplay({ flushIntervalMs: 0 })
    await c4.stopReplay()
    expect(c4Clock.pendingTimers()).toBe(0)
    await c4.shutdown()
    expect(c4Clock.pendingTimers()).toBe(0)
  })

  it('W3-1/W3-2/W3-3 real JSDOM + @rrweb/record@2.4.1: masks data-* on standalone masked inputs, blocks same-tick mutate+remove inside dynamic .ratata-block, and rejects :not()/:has()/div:not() selectors without SyntaxError', async () => {
    // 1. W3-1: All 7 data-* canaries across CompressionStream, fflate fallback, and flushOnUnload
    const w31Canaries = [
      'CANARY_PLAIN_INPUT_DATA_INIT',
      'CANARY_PW_INPUT_DATA_INIT',
      'CANARY_TA_DATA_INIT',
      'CANARY_SEL_DATA_INIT',
      'CANARY_OPT_DATA_INIT',
      'CANARY_PLAIN_INPUT_DATA_MUT',
      'CANARY_PW_INPUT_DATA_MUT',
    ]
    for (const mode of ['cs', 'fflate', 'unload'] as const) {
      document.body.innerHTML = `
        <main id="w31">
          <div id="pub" data-public="PUB_DATA_OK">public</div>
          <input id="plain" type="text" data-secret="CANARY_PLAIN_INPUT_DATA_INIT" value="CANARY_PLAIN_INPUT_VAL" />
          <input id="pw" type="password" data-pw-hint="CANARY_PW_INPUT_DATA_INIT" value="CANARY_PW_INPUT_VAL" />
          <textarea id="ta" data-ta-secret="CANARY_TA_DATA_INIT">CANARY_TA_VAL</textarea>
          <select id="sel" data-sel-secret="CANARY_SEL_DATA_INIT"><option data-opt-secret="CANARY_OPT_DATA_INIT">CANARY_OPT_VAL</option></select>
        </main>
      `
      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const frames: Uint8Array[] = []
      const beaconFrames: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const client = createRatataWebClient('rat_pk_w31', {
          host: 'https://ingest.ratata.test',
          browserEnv: {
            window: window as unknown as BrowserRuntimeEnv['window'],
            document: document as unknown as BrowserRuntimeEnv['document'],
            location: window.location,
            screen: window.screen,
            navigator: {
              userAgent: window.navigator.userAgent,
              onLine: true,
              sendBeacon: (_url, data) => {
                if (data instanceof Uint8Array) {
                  beaconFrames.push(new Uint8Array(data))
                } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                  beaconReads.push(
                    new Promise<void>((resolve) => {
                      const fr = new FileReader()
                      fr.onload = () => {
                        if (fr.result instanceof ArrayBuffer) beaconFrames.push(new Uint8Array(fr.result))
                        resolve()
                      }
                      fr.readAsArrayBuffer(data)
                    }),
                  )
                }
                return true
              },
            },
            fetch: async (_url, init): Promise<FetchResponseLike> => {
              const body = (init as { readonly body?: unknown }).body
              if (body instanceof Uint8Array) frames.push(new Uint8Array(body))
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          clock: new FakeClock(1_700_000_000_000),
          rng: new SeededRng(31),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({ createWebReplayController }),
        })
        await client.ready()
        await client.startReplay({ flushIntervalMs: 0 })
        await new Promise((r) => setTimeout(r, 15))
        document.getElementById('plain')!.setAttribute('data-mut', 'CANARY_PLAIN_INPUT_DATA_MUT')
        document.getElementById('pw')!.setAttribute('data-pw-mut', 'CANARY_PW_INPUT_DATA_MUT')
        await new Promise((r) => setTimeout(r, 20))

        let outFrames = frames
        if (mode === 'unload') {
          client.flushOnUnload({ isFinal: true })
          await Promise.all(beaconReads)
          outFrames = beaconFrames
        } else {
          await client.stopReplay()
        }
        await client.shutdown()
        expect(outFrames.length).toBeGreaterThanOrEqual(1)
        let joined = ''
        for (const wire of outFrames) {
          const priv = verifyWirePrivacy(wire, w31Canaries)
          expect(priv.ok).toBe(true)
          expect(priv.violations).toEqual([])
          const dec = decodeChunk(wire)
          if (dec.payload.kind === 'web_rrweb_ndjson') joined += dec.payload.data.join('\n')
        }
        expect(joined).toContain('PUB_DATA_OK')
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }

    // W3-1 hostile config: maskAllInputs: false, maskInputOptions: { password: false, text: false }
    document.body.innerHTML = `
      <input id="hpw" type="password" data-hpw="CANARY_H_PW_DATA" value="hpw_val" />
      <input id="hdyn" type="text" value="init" />
    `
    const hostileFrames: Uint8Array[] = []
    const hostileClient = createRatataWebClient('rat_pk_w31h', {
      host: 'https://ingest.ratata.test',
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async (_url, init): Promise<FetchResponseLike> => {
          const body = (init as { readonly body?: unknown }).body
          if (body instanceof Uint8Array) hostileFrames.push(new Uint8Array(body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      },
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(32),
      persistence: 'memory',
      capturePageview: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      replayLoader: async () => ({ createWebReplayController }),
    })
    await hostileClient.ready()
    await hostileClient.startReplay({
      flushIntervalMs: 0,
      maskAllInputs: false,
      maskInputOptions: { password: false, text: false },
    })
    await new Promise((r) => setTimeout(r, 15))
    const hdyn = document.getElementById('hdyn')!
    hdyn.setAttribute('type', 'password')
    hdyn.setAttribute('data-secret', 'CANARY_DYN_PW_DATA')
    await new Promise((r) => setTimeout(r, 20))
    await hostileClient.stopReplay()
    await hostileClient.shutdown()
    expect(hostileFrames.length).toBeGreaterThanOrEqual(1)
    for (const wire of hostileFrames) {
      expect(verifyWirePrivacy(wire, ['CANARY_H_PW_DATA', 'CANARY_DYN_PW_DATA']).ok).toBe(true)
    }

    // 2. W3-2 (Exact Probe 1B): same-tick descendant mutate + child.remove() inside dynamically blocked .ratata-block
    document.body.innerHTML = '<div id="blk"><span id="c1" aria-label="init">init_text</span></div>'
    const w32Frames: Uint8Array[] = []
    const w32Client = createRatataWebClient('rat_pk_w32', {
      host: 'https://ingest.ratata.test',
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async (_url, init): Promise<FetchResponseLike> => {
          const body = (init as { readonly body?: unknown }).body
          if (body instanceof Uint8Array) w32Frames.push(new Uint8Array(body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      },
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(33),
      persistence: 'memory',
      capturePageview: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      replayLoader: async () => ({ createWebReplayController }),
    })
    await w32Client.ready()
    await w32Client.startReplay({ flushIntervalMs: 0 })
    await new Promise((r) => setTimeout(r, 20))
    document.getElementById('blk')!.classList.add('ratata-block')
    await new Promise((r) => setTimeout(r, 20))
    const c1 = document.getElementById('c1')!
    c1.setAttribute('aria-label', 'CANARY_DYN_DETACH_ARIA')
    c1.setAttribute('data-ssn', 'CANARY_DYN_DETACH_DATA')
    c1.firstChild!.nodeValue = 'CANARY_DYN_DETACH_TEXT'
    c1.remove()
    await new Promise((r) => setTimeout(r, 25))
    await w32Client.stopReplay()
    await w32Client.shutdown()
    expect(w32Frames.length).toBeGreaterThanOrEqual(1)
    for (const wire of w32Frames) {
      const priv = verifyWirePrivacy(wire, [
        'CANARY_DYN_DETACH_ARIA',
        'CANARY_DYN_DETACH_DATA',
        'CANARY_DYN_DETACH_TEXT',
      ])
      expect(priv.ok).toBe(true)
      expect(priv.violations).toEqual([])
    }

    // 3. W3-3: blockSelector ':not()' / ':has()' / 'div:not()' rejected without crashing rrweb's isBlocked()
    for (const badSel of [':not()', ':has()', 'div:not()']) {
      document.body.innerHTML = '<div id="box">hello</div><div class="ratata-block">CANARY_DEF_BLOCK</div>'
      const selFrames: Uint8Array[] = []
      const selErrors: unknown[] = []
      const selClient = createRatataWebClient('rat_pk_w33', {
        host: 'https://ingest.ratata.test',
        browserEnv: {
          window: window as unknown as BrowserRuntimeEnv['window'],
          document: document as unknown as BrowserRuntimeEnv['document'],
          location: window.location,
          screen: window.screen,
          navigator: { userAgent: window.navigator.userAgent, onLine: true },
          fetch: async (_url, init): Promise<FetchResponseLike> => {
            const body = (init as { readonly body?: unknown }).body
            if (body instanceof Uint8Array) selFrames.push(new Uint8Array(body))
            return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
          },
        },
        clock: new FakeClock(1_700_000_000_000),
        rng: new SeededRng(34),
        persistence: 'memory',
        capturePageview: false,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        onError: (e) => selErrors.push(e),
        replayLoader: async () => ({ createWebReplayController }),
      })
      await selClient.ready()
      await selClient.startReplay({ flushIntervalMs: 0, blockSelector: badSel })
      await new Promise((r) => setTimeout(r, 20))
      const box = document.getElementById('box')!
      box.setAttribute('data-x', '1')
      box.firstChild!.nodeValue = 'updated_after_bad_sel'
      await new Promise((r) => setTimeout(r, 25))
      await selClient.stopReplay()
      await selClient.shutdown()

      expect(selErrors).toEqual([])
      expect(selFrames.length).toBeGreaterThanOrEqual(1)
      let lines = ''
      for (const wire of selFrames) {
        expect(verifyWirePrivacy(wire, ['CANARY_DEF_BLOCK']).ok).toBe(true)
        const dec = decodeChunk(wire)
        if (dec.payload.kind === 'web_rrweb_ndjson') lines += dec.payload.data.join('\n')
      }
      expect(lines).toContain('updated_after_bad_sel')
    }
  })

  it('W4-1/W4-CHAL1-01 & W4-CHAL1-02 real JSDOM + @rrweb/record@2.4.1: blocks all 7 double-remove/modal/outer-ancestor/innerHTML/replaceChildren/input variants AND removeAttribute("type")/custom-type on exempt <input> across CompressionStream, fflate, and flushOnUnload', async () => {
    const w41Canaries = [
      'CANARY_W4_DBL_ARIA',
      'CANARY_W4_DBL_DATA',
      'CANARY_W4_DBL_TEXT',
      'CANARY_W4_SAME_TICK_ARIA',
      'CANARY_W4_SAME_TICK_TEXT',
      'CANARY_W4_SENS_DATA',
      'CANARY_W4_SENS_TEXT',
      'CANARY_W4_RATATA_BLK_TEXT',
      'CANARY_W4_INNERHTML_TEXT',
      'CANARY_W4_MODAL_ATTR',
      'CANARY_W4_MODAL_TEXT',
      'CANARY_W4_CUSTOM_VAULT_ATTR',
      'CANARY_W4_CUSTOM_VAULT_TEXT',
      'CANARY_W4_OUTER_ARIA',
      'CANARY_W4_OUTER_DATA',
      'CANARY_W4_OUTER_TEXT',
      'CANARY_W4_RM_TYPE_DATA',
      'CANARY_W4_RM_TYPE_PH',
      'CANARY_W4_CUSTOM_TYPE_DATA',
      'CANARY_W4_CUSTOM_TYPE_PH',
      'CANARY_W4_SPACE_TYPE_DATA',
    ]

    for (const mode of ['cs', 'fflate', 'unload'] as const) {
      document.body.innerHTML = `
        <main id="w4-root">
          <div id="pub-node" data-pub="W4_PUBLIC_OK">W4_PUB_TEXT</div>
          <div id="wrap1"><div id="blk1"><span id="c1" aria-label="i">init1</span></div></div>
          <div id="wrap2"><div id="blk2"><span id="c2" aria-label="i">init2</span></div></div>
          <div id="wrap3"><div id="sens-box"><div id="sens-mid"><span id="sens-leaf">init3</span></div></div></div>
          <div id="wrap4"><div id="rb-box"><span id="rb-leaf">init4</span></div></div>
          <div id="wrap5"><div id="ibox"><span id="ileaf">init5</span></div></div>
          <div id="modal"><div id="mbox"><span id="mspan" data-info="0">init6</span></div></div>
          <div id="cwrap"><div id="cbox"><span id="cleaf">init7</span></div></div>
          <div id="outer-wrap"><div id="outer"><div id="oblk"><span id="oc1" aria-label="i">init8</span></div></div></div>
          <input id="chk-rm" type="checkbox" />
          <input id="chk-unk" type="checkbox" />
          <input id="chk-sp" type="checkbox" />
          <ol id="ol-keep" type="a"><li>item</li></ol>
        </main>
      `
      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const frames: Uint8Array[] = []
      const beaconFrames: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const client = createRatataWebClient('rat_pk_w4_all', {
          host: 'https://ingest.ratata.test',
          browserEnv: {
            window: window as unknown as BrowserRuntimeEnv['window'],
            document: document as unknown as BrowserRuntimeEnv['document'],
            location: window.location,
            screen: window.screen,
            navigator: {
              userAgent: window.navigator.userAgent,
              onLine: true,
              sendBeacon: (_url, data) => {
                if (data instanceof Uint8Array) {
                  beaconFrames.push(new Uint8Array(data))
                } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                  beaconReads.push(
                    new Promise<void>((resolve) => {
                      const fr = new FileReader()
                      fr.onload = () => {
                        if (fr.result instanceof ArrayBuffer) beaconFrames.push(new Uint8Array(fr.result))
                        resolve()
                      }
                      fr.readAsArrayBuffer(data)
                    }),
                  )
                }
                return true
              },
            },
            fetch: async (_url, init): Promise<FetchResponseLike> => {
              const body = (init as { readonly body?: unknown }).body
              if (body instanceof Uint8Array) frames.push(new Uint8Array(body))
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          clock: new FakeClock(1_700_000_000_000),
          rng: new SeededRng(41),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({ createWebReplayController }),
        })
        await client.ready()
        await client.startReplay({ flushIntervalMs: 0, blockSelector: '.my-vault' })
        await new Promise((r) => setTimeout(r, 20))

        // Dynamic block applied in prior tick for Variant 1 & 6
        document.getElementById('blk1')!.classList.add('ratata-block')
        document.getElementById('oblk')!.classList.add('ratata-block')
        await new Promise((r) => setTimeout(r, 20))

        // Variant 1: c1.remove(); blk1.remove();
        const c1 = document.getElementById('c1')!
        c1.setAttribute('aria-label', 'CANARY_W4_DBL_ARIA')
        c1.setAttribute('data-ssn', 'CANARY_W4_DBL_DATA')
        c1.firstChild!.nodeValue = 'CANARY_W4_DBL_TEXT'
        c1.remove()
        document.getElementById('blk1')!.remove()

        // Variant 2: Single-tick add .ratata-block + mutate + c2.remove() + blk2.remove()
        const blk2 = document.getElementById('blk2')!
        blk2.classList.add('ratata-block')
        const c2 = document.getElementById('c2')!
        c2.setAttribute('aria-label', 'CANARY_W4_SAME_TICK_ARIA')
        c2.firstChild!.nodeValue = 'CANARY_W4_SAME_TICK_TEXT'
        c2.remove()
        blk2.remove()

        // Variant 3: 2-hop mid.remove(); sens-box.remove() with [data-sensitive] & [data-ratata-block]
        const sensBox = document.getElementById('sens-box')!
        sensBox.setAttribute('data-sensitive', '')
        const sensLeaf = document.getElementById('sens-leaf')!
        sensLeaf.setAttribute('data-tok', 'CANARY_W4_SENS_DATA')
        sensLeaf.firstChild!.nodeValue = 'CANARY_W4_SENS_TEXT'
        document.getElementById('sens-mid')!.remove()
        sensBox.remove()

        const rbBox = document.getElementById('rb-box')!
        rbBox.setAttribute('data-ratata-block', '')
        const rbLeaf = document.getElementById('rb-leaf')!
        rbLeaf.firstChild!.nodeValue = 'CANARY_W4_RATATA_BLK_TEXT'
        rbLeaf.remove()
        rbBox.remove()

        // Variant 4: innerHTML = '' + container.remove()
        const ibox = document.getElementById('ibox')!
        ibox.classList.add('ratata-block')
        document.getElementById('ileaf')!.firstChild!.nodeValue = 'CANARY_W4_INNERHTML_TEXT'
        ibox.innerHTML = ''
        ibox.remove()

        // Variant 5: modal/wrapper unmount after innerHTML = '' on dynamically blocked child
        const mbox = document.getElementById('mbox')!
        mbox.classList.add('ratata-block')
        const mspan = document.getElementById('mspan')!
        mspan.setAttribute('data-token', 'CANARY_W4_MODAL_ATTR')
        mspan.firstChild!.nodeValue = 'CANARY_W4_MODAL_TEXT'
        mbox.innerHTML = ''
        document.getElementById('modal')!.remove()

        // Variant 6: custom blockSelector '.my-vault' + replaceChildren() + cwrap.remove()
        const cbox = document.getElementById('cbox')!
        cbox.classList.add('my-vault')
        const cleaf = document.getElementById('cleaf')!
        cleaf.setAttribute('data-vault', 'CANARY_W4_CUSTOM_VAULT_ATTR')
        cleaf.firstChild!.nodeValue = 'CANARY_W4_CUSTOM_VAULT_TEXT'
        cbox.replaceChildren()
        document.getElementById('cwrap')!.remove()

        // Variant 7: outer ancestor unmount (oc1.remove(); outer.remove())
        const oc1 = document.getElementById('oc1')!
        oc1.setAttribute('aria-label', 'CANARY_W4_OUTER_ARIA')
        oc1.setAttribute('data-ssn', 'CANARY_W4_OUTER_DATA')
        oc1.firstChild!.nodeValue = 'CANARY_W4_OUTER_TEXT'
        oc1.remove()
        document.getElementById('outer')!.remove()

        // W4-CHAL1-02: exempt checkbox -> removeAttribute('type'), setAttribute('type', 'custom-text'), setAttribute('type', ' checkbox '), plus <ol> non-input removeAttribute('type') preserved
        const chkRm = document.getElementById('chk-rm')!
        chkRm.removeAttribute('type')
        chkRm.setAttribute('data-secret', 'CANARY_W4_RM_TYPE_DATA')
        chkRm.setAttribute('placeholder', 'CANARY_W4_RM_TYPE_PH')

        const chkUnk = document.getElementById('chk-unk')!
        chkUnk.setAttribute('type', 'custom-text')
        chkUnk.setAttribute('data-secret', 'CANARY_W4_CUSTOM_TYPE_DATA')
        chkUnk.setAttribute('placeholder', 'CANARY_W4_CUSTOM_TYPE_PH')

        const chkSp = document.getElementById('chk-sp')!
        chkSp.setAttribute('type', ' checkbox ')
        chkSp.setAttribute('data-secret', 'CANARY_W4_SPACE_TYPE_DATA')

        const olKeep = document.getElementById('ol-keep')!
        olKeep.removeAttribute('type')
        olKeep.setAttribute('title', 'OL_PUBLIC_TITLE')

        await new Promise((r) => setTimeout(r, 25))

        let outFrames = frames
        if (mode === 'unload') {
          client.flushOnUnload({ isFinal: true })
          await Promise.all(beaconReads)
          outFrames = beaconFrames
        } else {
          await client.stopReplay()
        }
        await client.shutdown()

        expect(outFrames.length).toBeGreaterThanOrEqual(1)
        let joined = ''
        for (const wire of outFrames) {
          const priv = verifyWirePrivacy(wire, w41Canaries)
          expect(priv.ok).toBe(true)
          expect(priv.violations).toEqual([])
          const dec = decodeChunk(wire)
          if (dec.payload.kind === 'web_rrweb_ndjson') joined += dec.payload.data.join('\n')
        }
        expect(joined).toContain('W4_PUBLIC_OK')
        expect(joined).toContain('OL_PUBLIC_TITLE')
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }

    // Variant 8 (Challenger 2 #7): <input type="text"> inside dynamic .ratata-block under hostile { maskAllInputs: false, maskInputOptions: { text: false } } with inp.remove(); blk.remove()
    document.body.innerHTML = '<div id="in-wrap"><div id="in-blk"><input id="in-el" type="text" value="init" /></div></div>'
    const inpFrames: Uint8Array[] = []
    const inpClient = createRatataWebClient('rat_pk_w4_inp', {
      host: 'https://ingest.ratata.test',
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async (_url, init): Promise<FetchResponseLike> => {
          const body = (init as { readonly body?: unknown }).body
          if (body instanceof Uint8Array) inpFrames.push(new Uint8Array(body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      },
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(42),
      persistence: 'memory',
      capturePageview: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      replayLoader: async () => ({ createWebReplayController }),
    })
    await inpClient.ready()
    await inpClient.startReplay({
      flushIntervalMs: 0,
      maskAllInputs: false,
      maskInputOptions: { text: false },
    })
    await new Promise((r) => setTimeout(r, 20))
    const inBlk = document.getElementById('in-blk')!
    inBlk.classList.add('ratata-block')
    await new Promise((r) => setTimeout(r, 20))
    const inEl = document.getElementById('in-el') as HTMLInputElement
    inEl.setAttribute('value', 'CANARY_W4_INP_DBL_VAL')
    inEl.setAttribute('data-secret', 'CANARY_W4_INP_DBL_DATA')
    inEl.value = 'CANARY_W4_INP_LIVE_VAL'
    inEl.dispatchEvent(new Event('input', { bubbles: true }))
    inEl.remove()
    inBlk.remove()
    await new Promise((r) => setTimeout(r, 25))
    await inpClient.stopReplay()
    await inpClient.shutdown()

    expect(inpFrames.length).toBeGreaterThanOrEqual(1)
    for (const wire of inpFrames) {
      const priv = verifyWirePrivacy(wire, [
        'CANARY_W4_INP_DBL_VAL',
        'CANARY_W4_INP_DBL_DATA',
        'CANARY_W4_INP_LIVE_VAL',
      ])
      expect(priv.ok).toBe(true)
      expect(priv.violations).toEqual([])
    }
  })

  it('W6 (W5-CHAL1-01/02, W5-1 all 9 variants, W5-2 Trigger A & B, W6-ESC-1, <input type="textarea|select">, and reparent/reattach preservation) across CompressionStream, fflate, and flushOnUnload', async () => {
    const w6Canaries = [
      'CANARY_W5_RADIO_BLK',
      'CANARY_W5_DETACHED_CSRF',
      'CANARY_W5_NEW_MASK_CHK',
      'CANARY_W5_PROMO_HIDDEN',
      'CANARY_W5_1A_VAL',
      'CANARY_W5_1B_INNERHTML',
      'CANARY_W5_1C_OUTER',
      'CANARY_W5_1D_SENS',
      'CANARY_W5_1E_VAULT',
      'CANARY_W5_1F_TA',
      'CANARY_W5_1G_SEL',
      'CANARY_W5_1H_MASK',
      'CANARY_W5_1I_EV',
      'CANARY_W5_2A_IN',
      'CANARY_W5_2A_UPPER_CHG',
      'CANARY_W5_2B_REM',
      'CANARY_W5_2B_CB_REM',
      'CANARY_W6_ESC1_3TICK',
    ]

    for (const mode of ['cs', 'fflate', 'unload'] as const) {
      document.body.innerHTML = `
        <main id="w6-root">
          <div class="ratata-block">
            <input id="blk-radio" type="radio" name="acct_plan" value="CANARY_W5_RADIO_BLK" />
          </div>
          <input id="pub-radio" type="radio" name="acct_plan" value="PUBLIC_PLAN" />
          <div id="mzone" class="ratata-mask"></div>
          <input id="chk-promo" type="checkbox" />
          <input id="pub-vis" type="text" value="init_pub" />

          <div id="w1a"><div id="b1a"><input id="i1a" type="text" /></div></div>
          <div id="w1b"><div id="b1b"><input id="i1b" type="text" /></div></div>
          <div id="w1c"><div id="o1c"><div id="b1c"><input id="i1c" type="text" /></div></div></div>
          <div id="w1d"><div id="b1d"><input id="i1d" type="text" /></div></div>
          <div id="w1e"><div id="b1e"><input id="i1e" type="text" /></div></div>
          <div id="w1f"><div id="b1f"><textarea id="t1f"></textarea></div></div>
          <div id="w1g"><div id="b1g"><select id="s1g"><option value="a">A</option></select></div></div>
          <div id="w1h"><div id="b1h"><input id="i1h" type="text" /></div></div>
          <div id="w1i"><div id="b1i"><input id="i1i" type="text" /></div></div>

          <input id="h2a-in" type="text" />
          <input id="h2a-up" type="text" />
          <input id="h2b-rem" type="text" />
          <input id="h2b-cb" type="checkbox" />

          <div id="esc-wrap"><div id="esc-blk"><input id="esc-inp" type="text" /></div></div>

          <div id="rep-old"><input id="rep-inp" type="text" /></div>
          <div id="rep-new"></div>
          <div id="reatt-box"><input id="reatt-inp" type="text" /></div>
        </main>
      `

      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const frames: Uint8Array[] = []
      const beaconFrames: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const client = createRatataWebClient('rat_pk_w6_all', {
          host: 'https://ingest.ratata.test',
          browserEnv: {
            window: window as unknown as BrowserRuntimeEnv['window'],
            document: document as unknown as BrowserRuntimeEnv['document'],
            location: window.location,
            screen: window.screen,
            navigator: {
              userAgent: window.navigator.userAgent,
              onLine: true,
              sendBeacon: (_url, data) => {
                if (data instanceof Uint8Array) {
                  beaconFrames.push(new Uint8Array(data))
                } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                  beaconReads.push(
                    new Promise<void>((resolve) => {
                      const fr = new FileReader()
                      fr.onload = () => {
                        if (fr.result instanceof ArrayBuffer) beaconFrames.push(new Uint8Array(fr.result))
                        resolve()
                      }
                      fr.readAsArrayBuffer(data)
                    }),
                  )
                }
                return true
              },
            },
            fetch: async (_url, init): Promise<FetchResponseLike> => {
              const body = (init as { readonly body?: unknown }).body
              if (body instanceof Uint8Array) frames.push(new Uint8Array(body))
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          clock: new FakeClock(1_700_000_000_000),
          rng: new SeededRng(61),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({ createWebReplayController }),
        })
        await client.ready()
        await client.startReplay({
          flushIntervalMs: 0,
          blockSelector: '.my-vault',
          maskAllInputs: false,
          maskInputOptions: { text: false, textarea: false, select: false },
        })
        await new Promise((r) => setTimeout(r, 25))

        // Tick 1: dynamically block containers in advance & detach reatt-inp for Mirror ID reuse check
        document.getElementById('b1a')!.classList.add('ratata-block')
        document.getElementById('b1b')!.classList.add('ratata-block')
        document.getElementById('b1c')!.classList.add('ratata-block')
        document.getElementById('b1d')!.setAttribute('data-sensitive', '')
        document.getElementById('b1e')!.classList.add('my-vault')
        document.getElementById('b1f')!.classList.add('ratata-block')
        document.getElementById('b1g')!.classList.add('ratata-block')
        document.getElementById('b1i')!.classList.add('ratata-block')
        document.getElementById('esc-blk')!.classList.add('ratata-block')
        const reattInp = document.getElementById('reatt-inp') as HTMLInputElement
        reattInp.remove()
        await new Promise((r) => setTimeout(r, 25))

        // Tick 2: W6-ESC-1 step 2 (detach esc-inp inside blocked esc-blk) + re-attach reatt-inp
        const escInp = document.getElementById('esc-inp') as HTMLInputElement
        escInp.remove()
        document.getElementById('reatt-box')!.appendChild(reattInp)
        await new Promise((r) => setTimeout(r, 25))

        // Tick 3: Execute ALL Wave 5/6 attacks + public controls!
        // W5-CHAL1-01A: Public radio click (sibling inside .ratata-block must NOT leak!)
        const pubRadio = document.getElementById('pub-radio') as HTMLInputElement
        pubRadio.checked = true
        pubRadio.dispatchEvent(new Event('change', { bubbles: true }))

        // W5-CHAL1-01B: Detached hidden CSRF input setter (zero dispatchEvent)
        const detHid = document.createElement('input')
        detHid.type = 'hidden'
        detHid.value = 'CANARY_W5_DETACHED_CSRF'

        // W5-CHAL1-01C: Newly mounted checkbox inside .ratata-mask firing sync change
        const mChk = document.createElement('input')
        mChk.type = 'checkbox'
        mChk.value = 'CANARY_W5_NEW_MASK_CHK'
        document.getElementById('mzone')!.appendChild(mChk)
        mChk.checked = true
        mChk.dispatchEvent(new Event('change', { bubbles: true }))

        // W5-CHAL1-02: Live mirrored checkbox switched to type="hidden" + sync input
        const chkPromo = document.getElementById('chk-promo') as HTMLInputElement
        chkPromo.setAttribute('type', 'hidden')
        chkPromo.value = 'CANARY_W5_PROMO_HIDDEN'
        chkPromo.dispatchEvent(new Event('input', { bubbles: true }))

        // W5-1 Variants A..I (all 9)
        const i1a = document.getElementById('i1a') as HTMLInputElement
        i1a.value = 'CANARY_W5_1A_VAL'
        i1a.remove()
        document.getElementById('b1a')!.remove()

        const i1b = document.getElementById('i1b') as HTMLInputElement
        i1b.value = 'CANARY_W5_1B_INNERHTML'
        const b1b = document.getElementById('b1b')!
        b1b.innerHTML = ''
        b1b.remove()

        const i1c = document.getElementById('i1c') as HTMLInputElement
        i1c.value = 'CANARY_W5_1C_OUTER'
        i1c.remove()
        document.getElementById('o1c')!.remove()

        const i1d = document.getElementById('i1d') as HTMLInputElement
        i1d.value = 'CANARY_W5_1D_SENS'
        i1d.remove()
        document.getElementById('b1d')!.remove()

        const i1e = document.getElementById('i1e') as HTMLInputElement
        i1e.value = 'CANARY_W5_1E_VAULT'
        i1e.remove()
        document.getElementById('b1e')!.remove()

        const t1f = document.getElementById('t1f') as HTMLTextAreaElement
        t1f.value = 'CANARY_W5_1F_TA'
        t1f.remove()
        document.getElementById('b1f')!.remove()

        const s1g = document.getElementById('s1g') as HTMLSelectElement
        const opt1g = document.createElement('option')
        opt1g.value = 'CANARY_W5_1G_SEL'
        opt1g.textContent = 'S'
        s1g.appendChild(opt1g)
        s1g.value = 'CANARY_W5_1G_SEL'
        s1g.remove()
        document.getElementById('b1g')!.remove()

        const b1h = document.getElementById('b1h')!
        b1h.classList.add('ratata-mask')
        const i1h = document.getElementById('i1h') as HTMLInputElement
        i1h.value = 'CANARY_W5_1H_MASK'
        i1h.remove()
        b1h.remove()

        const i1i = document.getElementById('i1i') as HTMLInputElement
        i1i.value = 'CANARY_W5_1I_EV'
        i1i.dispatchEvent(new Event('input', { bubbles: true }))
        i1i.remove()
        document.getElementById('b1i')!.remove()

        // W5-2 Trigger A & Trigger B
        const h2aIn = document.getElementById('h2a-in') as HTMLInputElement
        h2aIn.setAttribute('type', 'hidden')
        h2aIn.value = 'CANARY_W5_2A_IN'
        h2aIn.dispatchEvent(new Event('input', { bubbles: true }))

        const h2aUp = document.getElementById('h2a-up') as HTMLInputElement
        h2aUp.setAttribute('type', 'HIDDEN')
        h2aUp.value = 'CANARY_W5_2A_UPPER_CHG'
        h2aUp.dispatchEvent(new Event('change', { bubbles: true }))

        const h2bRem = document.getElementById('h2b-rem') as HTMLInputElement
        h2bRem.setAttribute('type', 'hidden')
        h2bRem.value = 'CANARY_W5_2B_REM'
        h2bRem.remove()

        const h2bCb = document.getElementById('h2b-cb') as HTMLInputElement
        h2bCb.setAttribute('type', 'hidden')
        h2bCb.value = 'CANARY_W5_2B_CB_REM'
        h2bCb.remove()

        // W6-ESC-1 step 3: unblock esc-blk & set detached esc-inp.value
        document.getElementById('esc-blk')!.classList.remove('ratata-block')
        escInp.value = 'CANARY_W6_ESC1_3TICK'

        // Public controls: visible input, reparented safe input, re-attached safe input (Mirror ID reuse)
        const pubVis = document.getElementById('pub-vis') as HTMLInputElement
        pubVis.value = 'PUBLIC_VISIBLE_VAL'
        pubVis.dispatchEvent(new Event('input', { bubbles: true }))

        const repInp = document.getElementById('rep-inp') as HTMLInputElement
        document.getElementById('rep-new')!.appendChild(repInp)
        document.getElementById('rep-old')!.remove()
        repInp.value = 'PUBLIC_REPARENTED_OK'
        repInp.dispatchEvent(new Event('input', { bubbles: true }))

        reattInp.value = 'PUBLIC_REATTACHED_OK'
        reattInp.dispatchEvent(new Event('input', { bubbles: true }))

        await new Promise((r) => setTimeout(r, 40))

        let outFrames = frames
        if (mode === 'unload') {
          client.flushOnUnload({ isFinal: true })
          await Promise.all(beaconReads)
          outFrames = beaconFrames
        } else {
          await client.stopReplay()
        }
        await client.shutdown()

        expect(outFrames.length).toBeGreaterThanOrEqual(1)
        let joined = ''
        for (const wire of outFrames) {
          const priv = verifyWirePrivacy(wire, w6Canaries)
          expect(priv.ok).toBe(true)
          expect(priv.violations).toEqual([])
          const dec = decodeChunk(wire)
          if (dec.payload.kind === 'web_rrweb_ndjson') joined += dec.payload.data.join('\n')
        }
        expect(joined).toContain('PUBLIC_PLAN')
        expect(joined).toContain('PUBLIC_VISIBLE_VAL')
        expect(joined).toContain('PUBLIC_REPARENTED_OK')
        expect(joined).toContain('PUBLIC_REATTACHED_OK')
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }

    // <input type="textarea"> and <input type="select"> masked under { text: true, textarea: false, select: false } while real <textarea> stays unmasked!
    document.body.innerHTML = `
      <input id="in-ta" type="textarea" value="CANARY_IN_TYPE_TA" />
      <input id="in-sel" type="select" value="CANARY_IN_TYPE_SEL" />
      <textarea id="real-ta">PUBLIC_REAL_TA_INIT</textarea>
    `
    const taFrames: Uint8Array[] = []
    const taClient = createRatataWebClient('rat_pk_w6_ta', {
      host: 'https://ingest.ratata.test',
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async (_url, init): Promise<FetchResponseLike> => {
          const body = (init as { readonly body?: unknown }).body
          if (body instanceof Uint8Array) taFrames.push(new Uint8Array(body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      },
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(62),
      persistence: 'memory',
      capturePageview: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      replayLoader: async () => ({ createWebReplayController }),
    })
    await taClient.ready()
    await taClient.startReplay({
      flushIntervalMs: 0,
      maskAllInputs: false,
      maskInputOptions: { text: true, textarea: false, select: false },
    })
    await new Promise((r) => setTimeout(r, 20))
    const inTa = document.getElementById('in-ta') as HTMLInputElement
    inTa.value = 'CANARY_IN_TYPE_TA_LIVE'
    inTa.dispatchEvent(new Event('input', { bubbles: true }))
    const inSel = document.getElementById('in-sel') as HTMLInputElement
    inSel.value = 'CANARY_IN_TYPE_SEL_LIVE'
    inSel.dispatchEvent(new Event('input', { bubbles: true }))
    const realTa = document.getElementById('real-ta') as HTMLTextAreaElement
    realTa.value = 'PUBLIC_REAL_TA_LIVE'
    realTa.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 25))
    await taClient.stopReplay()
    await taClient.shutdown()

    expect(taFrames.length).toBeGreaterThanOrEqual(1)
    let taJoined = ''
    for (const wire of taFrames) {
      const priv = verifyWirePrivacy(wire, [
        'CANARY_IN_TYPE_TA',
        'CANARY_IN_TYPE_SEL',
        'CANARY_IN_TYPE_TA_LIVE',
        'CANARY_IN_TYPE_SEL_LIVE',
      ])
      expect(priv.ok).toBe(true)
      expect(priv.violations).toEqual([])
      const dec = decodeChunk(wire)
      if (dec.payload.kind === 'web_rrweb_ndjson') taJoined += dec.payload.data.join('\n')
    }
    expect(taJoined).toContain('PUBLIC_REAL_TA_LIVE')
  })

  it('W7 (W6-1 periodic checkout, W6-CHAL1-01A/B/C reset & 30m rollover + same-tick logout race, W6-2 same-tick hidden/email flip-back with & without dispatchEvent) across CompressionStream, fflate, and flushOnUnload', async () => {
    const w7Canaries = [
      'CANARY_W7_UNTOUCHED_PW',
      'CANARY_W7_HID_INIT',
      'CANARY_W7_HID_EDIT',
      'CANARY_W7_EMAIL_CO',
      'CANARY_W7_SAME_TICK_LOGOUT',
      'CANARY_W7_UNMOUNTED_BLK_EMAIL',
      'CANARY_W7_UNMOUNTED_BLK_CHK',
      'CANARY_W7_ROLLOVER_BLK_EMAIL',
      'CANARY_W7_ROLLOVER_BLK_CHK',
      'CANARY_W7_ALL_TRUE_POST_RESET',
      'CANARY_W7_ST_HID_DISP',
      'CANARY_W7_ST_EMAIL_DISP',
      'CANARY_W7_ST_HID_NODISP',
      'CANARY_W7_ST_EMAIL_NODISP',
    ]

    for (const mode of ['cs', 'fflate', 'unload'] as const) {
      document.body.innerHTML = `
        <main id="w7-root">
          <div id="w7-pub">init</div>
          <button id="w7-btn">go</button>
          <input id="w7-pw" type="password" value="CANARY_W7_UNTOUCHED_PW" />
          <input id="w7-hid" type="hidden" value="CANARY_W7_HID_INIT" />
          <input id="w7-em" type="email" value="CANARY_W7_EMAIL_CO" />
          <div id="w7-blk-modal">
            <input id="w7-blk-email" type="text" value="init" />
            <input id="w7-blk-chk" type="checkbox" value="init" />
          </div>
          <input id="w7-logout-chk" type="checkbox" value="init" />
          <input id="w7-st-hid-d" type="text" />
          <input id="w7-st-em-d" type="text" />
          <input id="w7-st-hid-nd" type="text" />
          <input id="w7-st-em-nd" type="text" />
          <input id="w7-open" type="text" />
          <div id="w7-reatt-box"><input id="w7-reatt" type="text" /></div>
        </main>
      `

      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const frames: Uint8Array[] = []
      const beaconFrames: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const clock = new FakeClock(1_700_000_000_000)
        const client = createRatataWebClient('rat_pk_w7_all', {
          host: 'https://ingest.ratata.test',
          browserEnv: {
            window: window as unknown as BrowserRuntimeEnv['window'],
            document: document as unknown as BrowserRuntimeEnv['document'],
            location: window.location,
            screen: window.screen,
            navigator: {
              userAgent: window.navigator.userAgent,
              onLine: true,
              sendBeacon: (url, data) => {
                if (!url.includes('/api/v1/replay/ingest')) return true
                if (data instanceof Uint8Array) {
                  beaconFrames.push(new Uint8Array(data))
                } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                  beaconReads.push(
                    new Promise<void>((resolve) => {
                      const fr = new FileReader()
                      fr.onload = () => {
                        if (fr.result instanceof ArrayBuffer) beaconFrames.push(new Uint8Array(fr.result))
                        resolve()
                      }
                      fr.readAsArrayBuffer(data)
                    }),
                  )
                }
                return true
              },
            },
            fetch: async (_url, init): Promise<FetchResponseLike> => {
              const body = (init as { readonly body?: unknown }).body
              if (body instanceof Uint8Array) frames.push(new Uint8Array(body))
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          clock,
          rng: new SeededRng(71),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({ createWebReplayController }),
        })
        await client.ready()
        await client.startReplay({
          flushIntervalMs: 0,
          checkoutEveryNth: 2,
          maskAllInputs: false,
          maskInputOptions: { text: false, email: true },
        })
        await new Promise((r) => setTimeout(r, 25))

        // W6-1 Case A: password -> text + synchronous click hitting checkoutEveryNth:2 before MutationObserver!
        document.getElementById('w7-pub')!.setAttribute('data-k', '1')
        await new Promise((r) => setTimeout(r, 25))
        document.getElementById('w7-pw')!.setAttribute('type', 'text')
        document.getElementById('w7-btn')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await new Promise((r) => setTimeout(r, 25))

        // W6-1 Case B & C: hidden -> text & email -> text, wait for MutationObserver, edit & force periodic checkout
        const w7Hid = document.getElementById('w7-hid') as HTMLInputElement
        w7Hid.setAttribute('type', 'text')
        const w7Em = document.getElementById('w7-em') as HTMLInputElement
        w7Em.setAttribute('type', 'text')
        await new Promise((r) => setTimeout(r, 25))
        w7Hid.value = 'CANARY_W7_HID_EDIT'
        document.getElementById('w7-pub')!.setAttribute('data-k', '2')
        await new Promise((r) => setTimeout(r, 25))
        document.getElementById('w7-pub')!.setAttribute('data-k', '3')
        await new Promise((r) => setTimeout(r, 25))

        // W6-2 Part A (WITH dispatchEvent) & Part B (WITHOUT dispatchEvent): same-tick text -> hidden/email -> text
        const stHidD = document.getElementById('w7-st-hid-d') as HTMLInputElement
        stHidD.setAttribute('type', 'hidden')
        stHidD.value = 'CANARY_W7_ST_HID_DISP'
        stHidD.dispatchEvent(new Event('input', { bubbles: true }))
        stHidD.setAttribute('type', 'text')

        const stEmD = document.getElementById('w7-st-em-d') as HTMLInputElement
        stEmD.setAttribute('type', 'email')
        stEmD.value = 'CANARY_W7_ST_EMAIL_DISP'
        stEmD.dispatchEvent(new Event('input', { bubbles: true }))
        stEmD.setAttribute('type', 'text')

        const stHidNd = document.getElementById('w7-st-hid-nd') as HTMLInputElement
        stHidNd.setAttribute('type', 'hidden')
        stHidNd.value = 'CANARY_W7_ST_HID_NODISP'
        stHidNd.setAttribute('type', 'text')

        const stEmNd = document.getElementById('w7-st-em-nd') as HTMLInputElement
        stEmNd.setAttribute('type', 'email')
        stEmNd.value = 'CANARY_W7_ST_EMAIL_NODISP'
        stEmNd.setAttribute('type', 'text')

        // Public detach -> reattach check
        const reatt = document.getElementById('w7-reatt') as HTMLInputElement
        reatt.remove()
        await new Promise((r) => setTimeout(r, 25))
        document.getElementById('w7-reatt-box')!.appendChild(reatt)

        // W6-CHAL1-01A/B: mark modal .ratata-block -> unmount -> same-tick logout race + client.reset()
        const modal = document.getElementById('w7-blk-modal')!
        const blkEmail = document.getElementById('w7-blk-email') as HTMLInputElement
        const blkChk = document.getElementById('w7-blk-chk') as HTMLInputElement
        const logoutChk = document.getElementById('w7-logout-chk') as HTMLInputElement
        modal.classList.add('ratata-block')
        await new Promise((r) => setTimeout(r, 25))
        modal.remove()
        await new Promise((r) => setTimeout(r, 25))
        logoutChk.remove()
        logoutChk.value = 'CANARY_W7_SAME_TICK_LOGOUT'
        await client.reset()
        await new Promise((r) => setTimeout(r, 30))
        modal.classList.remove('ratata-block')
        blkEmail.value = 'CANARY_W7_UNMOUNTED_BLK_EMAIL'
        blkChk.value = 'CANARY_W7_UNMOUNTED_BLK_CHK'
        blkChk.checked = true
        await new Promise((r) => setTimeout(r, 30))

        // 30-minute idle rollover (no client.reset()) -> unmounted modal controls still masked!
        clock.advance(31 * 60 * 1_000)
        client.capture('w7_idle_resume')
        await new Promise((r) => setTimeout(r, 25))
        blkEmail.value = 'CANARY_W7_ROLLOVER_BLK_EMAIL'
        blkChk.value = 'CANARY_W7_ROLLOVER_BLK_CHK'
        blkChk.checked = false

        // Public controls preserved
        const openInp = document.getElementById('w7-open') as HTMLInputElement
        openInp.value = 'PUBLIC_W7_OPEN_OK'
        openInp.dispatchEvent(new Event('input', { bubbles: true }))
        reatt.value = 'PUBLIC_W7_REATTACH_OK'
        reatt.dispatchEvent(new Event('input', { bubbles: true }))
        await new Promise((r) => setTimeout(r, 35))

        let outFrames = frames
        if (mode === 'unload') {
          client.flushOnUnload({ isFinal: true })
          await Promise.all(beaconReads)
          outFrames = [...frames, ...beaconFrames]
        } else {
          await client.stopReplay()
        }
        await client.shutdown()

        expect(outFrames.length).toBeGreaterThanOrEqual(2)
        let joined = ''
        for (const wire of outFrames) {
          const priv = verifyWirePrivacy(wire, w7Canaries)
          expect(priv.violations).toEqual([])
          expect(priv.ok).toBe(true)
          const dec = decodeChunk(wire)
          if (dec.payload.kind === 'web_rrweb_ndjson') joined += dec.payload.data.join('\n')
        }
        expect(joined).toContain('PUBLIC_W7_OPEN_OK')
        expect(joined).toContain('PUBLIC_W7_REATTACH_OK')
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }

    // W6-CHAL1-01A with ALL 16 ALL_MASKED_INPUT_OPTIONS = true (maskAllInputs: false) post-reset!
    document.body.innerHTML = '<div id="all-blk"><input id="all-chk" type="checkbox" value="init" /></div>'
    const allFrames: Uint8Array[] = []
    const allClient = createRatataWebClient('rat_pk_w7_alltrue', {
      host: 'https://ingest.ratata.test',
      browserEnv: {
        window: window as unknown as BrowserRuntimeEnv['window'],
        document: document as unknown as BrowserRuntimeEnv['document'],
        location: window.location,
        screen: window.screen,
        navigator: { userAgent: window.navigator.userAgent, onLine: true },
        fetch: async (_url, init): Promise<FetchResponseLike> => {
          const body = (init as { readonly body?: unknown }).body
          if (body instanceof Uint8Array) allFrames.push(new Uint8Array(body))
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      },
      clock: new FakeClock(1_700_000_000_000),
      rng: new SeededRng(72),
      persistence: 'memory',
      capturePageview: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
      replayLoader: async () => ({ createWebReplayController }),
    })
    await allClient.ready()
    await allClient.startReplay({
      flushIntervalMs: 0,
      maskAllInputs: false,
      maskInputOptions: { ...ALL_MASKED_INPUT_OPTIONS },
    })
    await new Promise((r) => setTimeout(r, 20))
    const allBlk = document.getElementById('all-blk')!
    const allChk = document.getElementById('all-chk') as HTMLInputElement
    allBlk.classList.add('ratata-block')
    await new Promise((r) => setTimeout(r, 20))
    allBlk.remove()
    await new Promise((r) => setTimeout(r, 20))
    await allClient.reset()
    await new Promise((r) => setTimeout(r, 25))
    allBlk.classList.remove('ratata-block')
    allChk.value = 'CANARY_W7_ALL_TRUE_POST_RESET'
    allChk.checked = true
    await new Promise((r) => setTimeout(r, 30))
    await allClient.stopReplay()
    await allClient.shutdown()

    expect(allFrames.length).toBeGreaterThanOrEqual(2)
    for (const wire of allFrames) {
      const priv = verifyWirePrivacy(wire, ['CANARY_W7_ALL_TRUE_POST_RESET'])
      expect(priv.ok).toBe(true)
      expect(priv.violations).toEqual([])
    }
  })

  it('W6-REV2-01 & W6-REV2-02: O(N) ReDoS-free non-DOM CSS escape validation on 10-24 KB inputs and @ratata/web/replay barrel exports', () => {
    expect(typeof isLiveMaskedInput).toBe('function')
    expect(typeof shouldMaskInputType).toBe('function')
    const g = globalThis as { document?: unknown }
    const prevDoc = g.document
    try {
      g.document = undefined
      const redosInputs = [
        '[' + '\\a'.repeat(5000) + '!]',
        '[' + '\\aa'.repeat(5000) + '!]',
        '[a=' + '\\aa'.repeat(8000) + '!]',
        '[' + '\\1234567'.repeat(2000) + '!]',
        '[' + '\\a '.repeat(5000) + '!]',
      ]
      mergeSelectors('.ratata-block', '[\\aa!]')
      for (const s of redosInputs) {
        const t0 = performance.now()
        expect(mergeSelectors('.ratata-block', s)).toBe('.ratata-block')
        expect(performance.now() - t0).toBeLessThan(500)
      }
      for (const valid of [
        '[data-\\31 \\2f foo=\\61 bar]',
        '[data-\\61 =\\62 ]',
        '[data-\\000061x=foo]',
        '.\\31 23',
        '#foo\\:bar',
      ]) {
        expect(mergeSelectors('.ratata-block', valid)).toBe(`.ratata-block, ${valid}`)
      }
    } finally {
      g.document = prevDoc
    }
  })

  it('W8 (W7-1 sync takeRecords, W7-2 pre-existing/dynamic/nested/detached open ShadowRoot + attachShadow restore, W7-CHAL1-02 demoted textarea/select across checkout & reset, W7-CHAL1-03 observer exception safety, W7-3/W7-CHAL1-04 non-ASCII CSS whitespace, W7-CHAL1-05 direct mutation ordering) across cs, fflate, and unload', async () => {
    const w8Canaries = [
      'CANARY_W8_SYNC_PW_INPUT',
      'CANARY_W8_SYNC_HID_INPUT',
      'CANARY_W8_SYNC_EMAIL_INPUT',
      'CANARY_W8_SYNC_REMTYPE_INPUT',
      'CANARY_W8_SYNC_CHECKOUT_PW',
      'CANARY_W8_SYNC_CHECKOUT_HID',
      'CANARY_W8_SYNC_ROLLOVER_HID',
      'CANARY_W8_PRE_SHADOW_HID',
      'CANARY_W8_PRE_SHADOW_EMAIL',
      'CANARY_W8_NESTED_SHADOW_HID',
      'CANARY_W8_DYN_SHADOW_HID',
      'CANARY_W8_DYN_SHADOW_EMAIL',
      'CANARY_W8_DETACHED_SHADOW_HID',
      'CANARY_W8_DEMOTE_TA_CHK',
      'CANARY_W8_DEMOTE_OPT_VAL_CHK',
      'CANARY_W8_DEMOTE_OPT_TXT_CHK',
      'CANARY_W8_DEMOTE_TA_RESET',
      'CANARY_W8_DEMOTE_OPT_VAL_RESET',
      'CANARY_W8_DEMOTE_OPT_TXT_RESET',
    ]

    const nativeAttachShadow = Element.prototype.attachShadow

    for (const mode of ['cs', 'fflate', 'unload'] as const) {
      document.body.innerHTML = `
        <main id="w8-root">
          <button id="w8-btn">click</button>
          <input id="w8-sync-pw" type="text" />
          <input id="w8-sync-hid" type="text" />
          <input id="w8-sync-em" type="text" />
          <input id="w8-sync-rem" type="email" />
          <input id="w8-sync-co-pw" type="text" />
          <input id="w8-sync-co-hid" type="text" />
          <input id="w8-sync-roll" type="text" />
          <div id="w8-pre-shadow"></div>
          <div id="w8-dyn-shadow"></div>
          <textarea id="w8-ta-demote" class="ratata-mask">init_ta</textarea>
          <select id="w8-sel-demote" class="ratata-mask">
            <option value="CANARY_W8_DEMOTE_OPT_VAL_CHK" selected>CANARY_W8_DEMOTE_OPT_TXT_CHK</option>
          </select>
          <input id="w8-pub-in" type="text" />
          <textarea id="w8-pub-ta">init</textarea>
        </main>
      `

      // Pre-existing open ShadowRoot + nested open ShadowRoot BEFORE startReplay()
      const preSr = document.getElementById('w8-pre-shadow')!.attachShadow({ mode: 'open' })
      const preHid = document.createElement('input')
      preHid.setAttribute('type', 'text')
      const preEm = document.createElement('input')
      preEm.setAttribute('type', 'text')
      const nestedHost = document.createElement('div')
      const nestedSr = nestedHost.attachShadow({ mode: 'open' })
      const nestedHid = document.createElement('input')
      nestedHid.setAttribute('type', 'text')
      nestedSr.appendChild(nestedHid)
      preSr.appendChild(preHid)
      preSr.appendChild(preEm)
      preSr.appendChild(nestedHost)

      // Detached host with pre-attached open ShadowRoot BEFORE startReplay()
      const detachedHost = document.createElement('div')
      const detachedSr = detachedHost.attachShadow({ mode: 'open' })
      const detachedHid = document.createElement('input')
      detachedHid.setAttribute('type', 'text')
      detachedSr.appendChild(detachedHid)

      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const frames: Uint8Array[] = []
      const beaconFrames: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const clock = new FakeClock(1_700_000_000_000)
        const client = createRatataWebClient('rat_pk_w8_all', {
          host: 'https://ingest.ratata.test',
          browserEnv: {
            window: window as unknown as BrowserRuntimeEnv['window'],
            document: document as unknown as BrowserRuntimeEnv['document'],
            location: window.location,
            screen: window.screen,
            navigator: {
              userAgent: window.navigator.userAgent,
              onLine: true,
              sendBeacon: (url, data) => {
                if (!url.includes('/api/v1/replay/ingest')) return true
                if (data instanceof Uint8Array) {
                  beaconFrames.push(new Uint8Array(data))
                } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                  beaconReads.push(
                    new Promise<void>((resolve) => {
                      const fr = new FileReader()
                      fr.onload = () => {
                        if (fr.result instanceof ArrayBuffer) beaconFrames.push(new Uint8Array(fr.result))
                        resolve()
                      }
                      fr.readAsArrayBuffer(data)
                    }),
                  )
                }
                return true
              },
            },
            fetch: async (_url, init): Promise<FetchResponseLike> => {
              const body = (init as { readonly body?: unknown }).body
              if (body instanceof Uint8Array) frames.push(new Uint8Array(body))
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          clock,
          rng: new SeededRng(81),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({ createWebReplayController }),
        })
        await client.ready()
        await client.startReplay({
          flushIntervalMs: 0,
          checkoutEveryNth: 2,
          maskAllInputs: false,
          maskInputOptions: {
            ...ALL_MASKED_INPUT_OPTIONS,
            text: false,
            textarea: false,
            select: false,
            email: true,
          },
        })
        await new Promise((r) => setTimeout(r, 25))

        // W7-1 Trigger 1: Same-tick flip-back + synchronous dispatchEvent('input') (password, hidden, email, removeAttribute('type'))
        const syncPw = document.getElementById('w8-sync-pw') as HTMLInputElement
        syncPw.setAttribute('type', 'password')
        syncPw.value = 'CANARY_W8_SYNC_PW_INPUT'
        syncPw.setAttribute('type', 'text')
        syncPw.dispatchEvent(new Event('input', { bubbles: true }))

        const syncHid = document.getElementById('w8-sync-hid') as HTMLInputElement
        syncHid.setAttribute('type', 'hidden')
        syncHid.value = 'CANARY_W8_SYNC_HID_INPUT'
        syncHid.setAttribute('type', 'text')
        syncHid.dispatchEvent(new Event('input', { bubbles: true }))

        const syncEm = document.getElementById('w8-sync-em') as HTMLInputElement
        syncEm.setAttribute('type', 'email')
        syncEm.value = 'CANARY_W8_SYNC_EMAIL_INPUT'
        syncEm.setAttribute('type', 'text')
        syncEm.dispatchEvent(new Event('input', { bubbles: true }))

        // removeAttribute('type') flips to text -> masked when text:true, here sync-rem starts email -> removeAttribute('type') -> email is already masked on snapshot, test fresh sync flip via hidden
        const syncRem = document.getElementById('w8-sync-rem') as HTMLInputElement
        syncRem.removeAttribute('type')
        syncRem.value = 'CANARY_W8_SYNC_REMTYPE_INPUT'
        syncRem.dispatchEvent(new Event('input', { bubbles: true }))

        // W7-1 Trigger 2: Same-tick flip-back + synchronous click hitting checkoutEveryNth: 2
        const syncCoPw = document.getElementById('w8-sync-co-pw') as HTMLInputElement
        syncCoPw.setAttribute('type', 'password')
        syncCoPw.value = 'CANARY_W8_SYNC_CHECKOUT_PW'
        syncCoPw.setAttribute('type', 'text')
        const syncCoHid = document.getElementById('w8-sync-co-hid') as HTMLInputElement
        syncCoHid.setAttribute('type', 'hidden')
        syncCoHid.value = 'CANARY_W8_SYNC_CHECKOUT_HID'
        syncCoHid.setAttribute('type', 'text')
        document.getElementById('w8-btn')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        document.getElementById('w8-btn')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

        // W7-2: Pre-existing & nested Shadow DOM same-tick flip-back (NO dispatchEvent)
        preHid.setAttribute('type', 'hidden')
        preHid.value = 'CANARY_W8_PRE_SHADOW_HID'
        preHid.setAttribute('type', 'text')

        preEm.setAttribute('type', 'email')
        preEm.value = 'CANARY_W8_PRE_SHADOW_EMAIL'
        preEm.setAttribute('type', 'text')

        nestedHid.setAttribute('type', 'hidden')
        nestedHid.value = 'CANARY_W8_NESTED_SHADOW_HID'
        nestedHid.setAttribute('type', 'text')

        // W7-2: Dynamic attachShadow({ mode: 'open' }) + pre-attached detached shadow host appended after startReplay()
        const dynSr = document.getElementById('w8-dyn-shadow')!.attachShadow({ mode: 'open' })
        const dynHid = document.createElement('input')
        dynHid.setAttribute('type', 'text')
        const dynEm = document.createElement('input')
        dynEm.setAttribute('type', 'text')
        dynSr.appendChild(dynHid)
        dynSr.appendChild(dynEm)
        document.getElementById('w8-root')!.appendChild(detachedHost)
        await new Promise((r) => setTimeout(r, 35))

        dynHid.setAttribute('type', 'hidden')
        dynHid.value = 'CANARY_W8_DYN_SHADOW_HID'
        dynHid.setAttribute('type', 'text')

        dynEm.setAttribute('type', 'email')
        dynEm.value = 'CANARY_W8_DYN_SHADOW_EMAIL'
        dynEm.setAttribute('type', 'text')

        detachedHid.setAttribute('type', 'hidden')
        detachedHid.value = 'CANARY_W8_DETACHED_SHADOW_HID'
        detachedHid.setAttribute('type', 'text')
        await new Promise((r) => setTimeout(r, 35))

        // W7-CHAL1-02: Demote .ratata-mask from textarea & select -> periodic checkoutEveryNth AND post-reset FullSnapshot!
        const taDemote = document.getElementById('w8-ta-demote') as HTMLTextAreaElement
        const selDemote = document.getElementById('w8-sel-demote') as HTMLSelectElement
        taDemote.classList.remove('ratata-mask')
        selDemote.classList.remove('ratata-mask')
        taDemote.value = 'CANARY_W8_DEMOTE_TA_CHK'
        await new Promise((r) => setTimeout(r, 25))
        document.getElementById('w8-btn')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        document.getElementById('w8-btn')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await new Promise((r) => setTimeout(r, 25))

        // Post-reset FullSnapshot for demoted textarea & select
        taDemote.value = 'CANARY_W8_DEMOTE_TA_RESET'
        const opt = selDemote.options[0]!
        opt.value = 'CANARY_W8_DEMOTE_OPT_VAL_RESET'
        opt.textContent = 'CANARY_W8_DEMOTE_OPT_TXT_RESET'
        await client.reset()
        await new Promise((r) => setTimeout(r, 25))

        // W7-1 Trigger 3: Synchronous 30-min idle rollover via client.capture(...) right after same-tick flip-back!
        clock.advance(31 * 60 * 1_000)
        const syncRoll = document.getElementById('w8-sync-roll') as HTMLInputElement
        syncRoll.setAttribute('type', 'hidden')
        syncRoll.setAttribute('value', 'CANARY_W8_SYNC_ROLLOVER_HID')
        syncRoll.value = 'CANARY_W8_SYNC_ROLLOVER_HID'
        syncRoll.setAttribute('type', 'text')
        client.capture('w8_idle_sync_rollover')
        await new Promise((r) => setTimeout(r, 25))

        // Public controls preserved
        const pubIn = document.getElementById('w8-pub-in') as HTMLInputElement
        pubIn.value = 'PUBLIC_W8_OPEN_OK'
        pubIn.dispatchEvent(new Event('input', { bubbles: true }))
        const pubTa = document.getElementById('w8-pub-ta') as HTMLTextAreaElement
        pubTa.value = 'PUBLIC_W8_TA_OK'
        pubTa.dispatchEvent(new Event('input', { bubbles: true }))
        await new Promise((r) => setTimeout(r, 30))

        let outFrames = frames
        if (mode === 'unload') {
          client.flushOnUnload({ isFinal: true })
          await Promise.all(beaconReads)
          outFrames = [...frames, ...beaconFrames]
          await client.stopReplay()
        } else {
          await client.stopReplay()
        }
        await client.shutdown()

        // Clean attachShadow restoration after stopReplay()
        expect(Element.prototype.attachShadow).toBe(nativeAttachShadow)

        expect(outFrames.length).toBeGreaterThanOrEqual(2)
        let joined = ''
        for (const wire of outFrames) {
          const priv = verifyWirePrivacy(wire, w8Canaries)
          expect(priv.violations).toEqual([])
          expect(priv.ok).toBe(true)
          const dec = decodeChunk(wire)
          if (dec.payload.kind === 'web_rrweb_ndjson') joined += dec.payload.data.join('\n')
        }
        expect(joined).toContain('PUBLIC_W8_OPEN_OK')
        expect(joined).toContain('PUBLIC_W8_TA_OK')
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }

    // W7-CHAL1-03: Hostile MutationObserver constructor must NOT put RatataWebClient.startReplay() into error state, and throwing recorder.start() leaks 0 observers
    const gObj = globalThis as { MutationObserver?: unknown; document?: unknown }
    const origMo = gObj.MutationObserver
    try {
      gObj.MutationObserver = class {
        constructor() {
          throw new Error('HOSTILE_MO_W8')
        }
      }
      const hostileClient = createRatataWebClient('rat_pk_w8_hostile_mo', {
        host: 'https://ingest.ratata.test',
        browserEnv: {
          window: window as unknown as BrowserRuntimeEnv['window'],
          document: document as unknown as BrowserRuntimeEnv['document'],
          location: window.location,
          screen: window.screen,
          navigator: { userAgent: window.navigator.userAgent, onLine: true },
          fetch: async (): Promise<FetchResponseLike> => ({
            status: 202,
            ok: true,
            headers: { get: () => null },
            json: async () => ({}),
          }),
        },
        clock: new FakeClock(1_700_000_000_000),
        rng: new SeededRng(82),
        persistence: 'memory',
        capturePageview: false,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        replayLoader: async () => ({ createWebReplayController }),
      })
      await hostileClient.ready()
      await hostileClient.startReplay({ flushIntervalMs: 0 })
      expect(hostileClient.getReplayStatus().state).toBe('active')
      expect(hostileClient.isReplayActive()).toBe(true)
      await hostileClient.shutdown()

      // Throwing recorder.start() leaks 0 MutationObserver instances & restores attachShadow
      let activeMo = 0
      gObj.MutationObserver = class {
        #active = false
        observe() {
          if (!this.#active) {
            this.#active = true
            activeMo++
          }
        }
        disconnect() {
          if (this.#active) {
            this.#active = false
            activeMo--
          }
        }
      }
      const clk = new FakeClock(1_700_000_000_000)
      const failCtrl = new WebReplayController({
        recorder: {
          start() {
            throw new Error('REC_FAIL_W8')
          },
          takeFullSnapshot() {},
        },
        transport: new ReplayIngestTransport({
          apiKey: 'rat_pk_w8_fail',
          host: 'https://ingest.ratata.test',
          clock: clk,
          rng: new SeededRng(83),
          online: false,
        }),
        clock: clk,
        viewportProvider: () => ({ width: 800, height: 600, densityX100: 100, orientation: 'portrait' }),
      })
      expect(() =>
        failCtrl.start(
          {
            apiKey: 'rat_pk_w8_fail',
            host: 'https://ingest.ratata.test',
            sessionId: 's1',
            windowId: 'w1',
            distinctId: 'u1',
            identityEpoch: 1,
          },
          { flushIntervalMs: 0 },
        ),
      ).toThrow('REC_FAIL_W8')
      expect(activeMo).toBe(0)
      expect(Element.prototype.attachShadow).toBe(nativeAttachShadow)
    } finally {
      gObj.MutationObserver = origMo
    }

    // W7-3 / W7-CHAL1-04: Non-DOM non-ASCII Unicode whitespace bypasses rejected & valid selectors accepted
    const prevDoc = gObj.document
    try {
      gObj.document = undefined
      for (const bad of [
        'div:not(*\ufeff)',
        'div:not(\ufeff*)',
        'div:not(*\u00a0)',
        'div:not(\u00a0*)',
        'div:not(*\u3000)',
        'div:not(*\u1680)',
        'div:not(*\u2000)',
        'div:not(.a, *\u00a0)',
        'div:not(\u00a0.a)',
        'div:not(\ufeff.a)',
        'div:not(\u2028.a)',
        'div:not(\u2029.a)',
        'div:not(\u3000.a)',
        'div:nth-child(2n\u00a0+\u00a01)',
        'div:nth-child(\u00a0odd\u00a0)',
      ]) {
        expect(mergeSelectors('.ratata-block', bad)).toBe('.ratata-block')
      }
      expect(mergeSelectors('.ratata-block', 'div:nth-child(2n + 1)')).toBe(
        '.ratata-block, div:nth-child(2n + 1)',
      )
    } finally {
      gObj.document = prevDoc
    }

    // W7-CHAL1-05: Direct sanitizeRrwebEvent (03C, 03D, 03E, 03F) without live -> 0 leaks
    const stDir = createSanitizeState()
    const polDir = resolveSanitizePolicy({ maskAllInputs: false, maskInputOptions: { text: false } })
    sanitizeRrwebEvent(
      {
        type: 2,
        timestamp: 100,
        data: { node: { id: 1, type: 0, childNodes: [{ id: 2, type: 2, tagName: 'div', childNodes: [] }] } },
      },
      polDir,
      stDir,
    )
    const dirMut = sanitizeRrwebEvent(
      {
        type: 3,
        timestamp: 101,
        data: {
          source: 0,
          adds: [
            { parentId: 1, node: { id: 10, type: 2, tagName: 'div', attributes: { class: 'ratata-mask' }, childNodes: [] } },
            { parentId: 10, node: { id: 11, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
            { parentId: 1, node: { id: 12, type: 2, tagName: 'input', attributes: { type: 'password' }, childNodes: [] } },
            { parentId: 2, node: { id: 13, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
            {
              parentId: 1,
              node: {
                id: 14,
                type: 2,
                tagName: 'div',
                childNodes: [{ id: 15, type: 2, tagName: 'div', attributes: { class: 'ratata-block' }, childNodes: [] }],
              },
            },
            { parentId: 15, node: { id: 16, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
          ],
          attributes: [
            { id: 11, attributes: { 'data-secret': 'LEAK_03C' } },
            { id: 12, attributes: { placeholder: 'LEAK_03D_PH', 'data-secret': 'LEAK_03D_DATA', value: 'LEAK_03D_VAL' } },
            { id: 2, attributes: { class: 'ratata-block' } },
            { id: 13, attributes: { 'data-secret': 'LEAK_03E' } },
            { id: 16, attributes: { 'data-secret': 'LEAK_03F' } },
          ],
        },
      },
      polDir,
      stDir,
    )
    const dirJson = JSON.stringify(dirMut)
    for (const tok of ['LEAK_03C', 'LEAK_03D_PH', 'LEAK_03D_DATA', 'LEAK_03D_VAL', 'LEAK_03E', 'LEAK_03F']) {
      expect(dirJson).not.toContain(tok)
    }
  })

  it('W8-REV2-01: O(N) CSS_TRIM_RE prevents quadratic ReDoS on 16k+ interior ASCII whitespace in both non-DOM and real JSDOM DOM modes while preserving trimCss semantics', () => {
    const validDomLong = 'div' + ' '.repeat(16_000) + 'span'
    const nonDomRedosInvalidInputs = [
      'div' + ' '.repeat(16_000) + '!',
      '[' + ' '.repeat(16_000) + 'a=1!]',
      'div:nth-child(2n' + ' '.repeat(16_000) + '+' + ' '.repeat(16_000) + '1!)',
      'div' + ' \t\r\n\f'.repeat(4_000) + '!',
    ]
    const measureMedianMs = (input: string, expected: string): number => {
      const samples: number[] = []
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now()
        expect(mergeSelectors('.ratata-block', input)).toBe(expected)
        samples.push(performance.now() - t0)
      }
      samples.sort((a, b) => a - b)
      return samples[1]!
    }

    // Warm up real JSDOM DOM mode so V8 JIT compiles splitBalancedSelectors & CSS_TRIM_RE before timing
    for (let w = 0; w < 5; w++) {
      expect(mergeSelectors('.ratata-block', 'div' + ' '.repeat(256) + 'span')).toBe(
        '.ratata-block, div' + ' '.repeat(256) + 'span',
      )
      expect(mergeSelectors('.ratata-block', 'div' + ' '.repeat(256) + '!')).toBe('.ratata-block')
    }

    // Real JSDOM DOM mode: valid 16k-space selector accepted and invalid interior-space selector rejected in < 50 ms
    expect(measureMedianMs(validDomLong, `.ratata-block, ${validDomLong}`)).toBeLessThan(50)
    expect(measureMedianMs('div' + ' '.repeat(16_000) + '!', '.ratata-block')).toBeLessThan(50)

    // Real JSDOM DOM mode trimCss behavioral equivalence
    expect(mergeSelectors('.ratata-block', ' \t\r\n\f.secret\f\n\r\t ')).toBe('.ratata-block, .secret')
    expect(mergeSelectors('.ratata-block', 'div  span')).toBe('.ratata-block, div  span')
    expect(mergeSelectors('.ratata-block', '   ')).toBe('.ratata-block')
    expect(mergeSelectors('.ratata-block', '')).toBe('.ratata-block')

    // Non-DOM mode (globalThis.document = undefined)
    const g = globalThis as { document?: unknown }
    const prevDoc = g.document
    try {
      g.document = undefined
      // Warm up non-DOM path
      for (let w = 0; w < 5; w++) {
        expect(mergeSelectors('.ratata-block', 'div' + ' '.repeat(256) + '!')).toBe('.ratata-block')
        expect(mergeSelectors('.ratata-block', 'div' + ' '.repeat(256) + 'span')).toBe(
          '.ratata-block, div' + ' '.repeat(256) + 'span',
        )
      }

      for (const s of nonDomRedosInvalidInputs) {
        expect(measureMedianMs(s, '.ratata-block')).toBeLessThan(50)
      }
      expect(measureMedianMs(validDomLong, `.ratata-block, ${validDomLong}`)).toBeLessThan(50)

      // Non-DOM trimCss behavioral equivalence: ASCII trim vs non-ASCII whitespace rejection
      expect(mergeSelectors('.ratata-block', ' \t\r\n\f.secret\f\n\r\t ')).toBe('.ratata-block, .secret')
      expect(mergeSelectors('.ratata-block', 'div  span')).toBe('.ratata-block, div  span')
      expect(mergeSelectors('.ratata-block', '   ')).toBe('.ratata-block')
      expect(mergeSelectors('.ratata-block', '')).toBe('.ratata-block')
      for (const nonAscii of ['\u00a0.a', '\ufeff.a', '\u2028.a', '\u2029.a', '\u3000.a']) {
        expect(mergeSelectors('.ratata-block', nonAscii)).toBe('.ratata-block')
      }
    } finally {
      g.document = prevDoc
    }
  })

  it('W9-CHAL1-01 Case 1: startReplay -> stopReplay -> startReplay -> stopReplay emits strictly monotonic chunk_seq [0, 1] with 0 dedup drops in both storage and memory persistence', async () => {
    for (const persistence of ['storage', 'memory'] as const) {
      window.localStorage.clear()
      document.body.innerHTML = '<main id="w10-c1"><p id="marker">PHASE_1_MARKER</p></main>'
      const uploaded: Array<{ idem: string; bytes: Uint8Array }> = []
      const client = createRatataWebClient(`rat_pk_w10_c1_${persistence}`, {
        host: 'https://ingest.ratata.test',
        browserEnv: {
          window: window as unknown as BrowserRuntimeEnv['window'],
          document: document as unknown as BrowserRuntimeEnv['document'],
          location: window.location,
          screen: window.screen,
          localStorage: window.localStorage,
          navigator: { userAgent: window.navigator.userAgent, onLine: true },
          fetch: async (url, init): Promise<FetchResponseLike> => {
            const headers = (init as { readonly headers?: Record<string, string> }).headers ?? {}
            const body = (init as { readonly body?: unknown }).body
            if (url.includes('/api/v1/replay/ingest') && body instanceof Uint8Array) {
              uploaded.push({
                idem: headers['Idempotency-Key'] ?? '',
                bytes: new Uint8Array(body),
              })
            }
            return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
          },
        },
        clock: new FakeClock(1_700_000_000_000),
        rng: new SeededRng(401),
        persistence,
        capturePageview: false,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        replayLoader: async () => ({ createWebReplayController }),
      })
      await client.ready()
      await client.startReplay({ flushIntervalMs: 0 })
      await client.stopReplay()

      document.getElementById('marker')!.textContent = 'PHASE_2_MARKER'
      await client.startReplay({ flushIntervalMs: 0 })
      await client.stopReplay()
      await client.shutdown()

      expect(uploaded.length).toBe(2)
      const decoded = uploaded.map((u) => decodeChunk(u.bytes))
      expect(decoded[0]!.header.session_id).toBe(decoded[1]!.header.session_id)
      expect(decoded[0]!.header.window_id).toBe(decoded[1]!.header.window_id)
      expect(decoded.map((d) => d.header.chunk_seq)).toEqual([0, 1])
      expect(new Set(uploaded.map((u) => u.idem)).size).toBe(2)

      const dedup = deduplicateAndSortChunks(decoded)
      expect(dedup.chunks.length).toBe(2)
      expect(dedup.deduplicatedCount).toBe(0)
      const allText = dedup.chunks
        .map((c) => (c.payload.kind === 'web_rrweb_ndjson' ? c.payload.data.join('\n') : ''))
        .join('\n')
      expect(allText).toContain('PHASE_1_MARKER')
      expect(allText).toContain('PHASE_2_MARKER')
    }
  })

  it('W9-CHAL1-01 Case 2: MPA Page 1 -> Page 2 reload preserves monotonic chunk_seq [0, 1] across LS stopReplay, LS sync pagehide, IDB-only, and pre-ready() startReplay', async () => {
    const runMpaVariant = async (variant: 'ls-stop' | 'ls-pagehide' | 'idb-only' | 'idb-pre-ready'): Promise<void> => {
      window.localStorage.clear()
      const sharedIdb = variant.startsWith('idb') ? makeFakeIdbFactory() : undefined
      const uploaded: Uint8Array[] = []
      const beaconReads: Array<Promise<void>> = []
      const clock = new FakeClock(1_700_000_000_000)

      const makeEnv = (): BrowserRuntimeEnv => {
        const winProxy = Object.assign(Object.create(null) as Record<string, unknown>, {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          location: window.location,
          screen: window.screen,
          addEventListener: window.addEventListener.bind(window),
          removeEventListener: window.removeEventListener.bind(window),
          ...(variant.startsWith('ls') ? { localStorage: window.localStorage } : {}),
          ...(sharedIdb ? { indexedDB: sharedIdb } : {}),
        }) as unknown as BrowserRuntimeEnv['window']
        return {
          window: winProxy,
          document: document as unknown as BrowserRuntimeEnv['document'],
          location: window.location,
          screen: window.screen,
          ...(variant.startsWith('ls') ? { localStorage: window.localStorage } : {}),
          ...(sharedIdb ? { indexedDB: sharedIdb } : {}),
          navigator: {
            userAgent: window.navigator.userAgent,
            onLine: true,
            sendBeacon: (url, data) => {
              if (!url.includes('/api/v1/replay/ingest')) return true
              if (data instanceof Uint8Array) {
                uploaded.push(new Uint8Array(data))
              } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
                beaconReads.push(
                  new Promise<void>((resolve) => {
                    const fr = new FileReader()
                    fr.onload = () => {
                      if (fr.result instanceof ArrayBuffer) uploaded.push(new Uint8Array(fr.result))
                      resolve()
                    }
                    fr.readAsArrayBuffer(data)
                  }),
                )
              }
              return true
            },
          },
          fetch: async (url, init): Promise<FetchResponseLike> => {
            const body = (init as { readonly body?: unknown }).body
            if (url.includes('/api/v1/replay/ingest') && body instanceof Uint8Array) {
              uploaded.push(new Uint8Array(body))
            }
            return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
          },
        }
      }

      // Page 1 (/home)
      document.body.innerHTML = '<main><h1>MPA_PAGE_1_HOME</h1></main>'
      const c1 = createRatataWebClient(`rat_pk_mpa_${variant}`, {
        host: 'https://ingest.ratata.test',
        browserEnv: makeEnv(),
        clock,
        rng: new SeededRng(411),
        persistence: 'storage',
        capturePageview: true,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        replayLoader: async () => ({ createWebReplayController }),
      })
      await c1.ready()
      const page1Sid = c1.getSessionId()
      const page1Wid = c1.getWindowId()
      await c1.startReplay({ flushIntervalMs: 0 })
      if (variant === 'ls-pagehide') {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.all(beaconReads)
        await c1.shutdown()
      } else {
        await c1.stopReplay()
        await new Promise((r) => setTimeout(r, 10))
        await c1.shutdown()
      }

      // Page 2 (/pricing) within 30m session
      clock.advance(5_000)
      document.body.innerHTML = '<main><h1>MPA_PAGE_2_PRICING</h1></main>'
      const c2 = createRatataWebClient(`rat_pk_mpa_${variant}`, {
        host: 'https://ingest.ratata.test',
        browserEnv: makeEnv(),
        clock,
        rng: new SeededRng(412),
        persistence: 'storage',
        capturePageview: false,
        preloadFeatureFlags: false,
        flushIntervalMs: 0,
        replayLoader: async () => ({ createWebReplayController }),
      })
      if (variant === 'idb-pre-ready') {
        const startP = c2.startReplay({ flushIntervalMs: 0 })
        await c2.ready()
        await startP
      } else {
        await c2.ready()
        await c2.startReplay({ flushIntervalMs: 0 })
      }
      expect(c2.getSessionId()).toBe(page1Sid)
      expect(c2.getWindowId()).toBe(page1Wid)
      await c2.stopReplay()
      await c2.shutdown()

      const restoredChunks = uploaded
        .map((b) => decodeChunk(b))
        .filter((d) => d.header.session_id === page1Sid && d.header.window_id === page1Wid)
      expect(restoredChunks.map((d) => d.header.chunk_seq)).toEqual([0, 1])
      const dedup = deduplicateAndSortChunks(restoredChunks)
      expect(dedup.chunks.length).toBe(2)
      expect(dedup.deduplicatedCount).toBe(0)
      const joined = dedup.chunks
        .map((c) => (c.payload.kind === 'web_rrweb_ndjson' ? c.payload.data.join('\n') : ''))
        .join('\n')
      expect(joined).toContain('MPA_PAGE_1_HOME')
      expect(joined).toContain('MPA_PAGE_2_PRICING')
    }

    for (const variant of ['ls-stop', 'ls-pagehide', 'idb-only', 'idb-pre-ready'] as const) {
      await runMpaVariant(variant)
    }
  })

  it('W9-CHAL1-01 Case 3: direct WebReplayController.start(ctx) -> stop() -> start(ctx) -> stop() emits monotonic chunk_seq [0, 1] with 0 dedup drops', async () => {
    document.body.innerHTML = '<div id="w10-c3">DIRECT_RUN_1</div>'
    const clock = new FakeClock(1_700_000_000_000)
    const uploaded: Uint8Array[] = []
    const { createRrwebRecorderAdapter } = await import('../src/replay/index.js')
    const ctrl = new WebReplayController({
      recorder: createRrwebRecorderAdapter(),
      transport: new ReplayIngestTransport({
        clock,
        rng: new SeededRng(421),
        requestTimeoutMs: 0,
        fetchFn: async (_u, init) => {
          if (init.body instanceof Uint8Array) uploaded.push(new Uint8Array(init.body))
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      }),
      clock,
      viewportProvider: () => ({ width: 1024, height: 768, densityX100: 100, orientation: 'landscape_left' }),
    })
    const ctx = {
      apiKey: 'rat_pk_direct_c3',
      host: 'https://ingest.ratata.test',
      sessionId: '0195f000-0000-7000-8000-000000000001',
      windowId: '0195f000-0000-7000-8000-000000000011',
      distinctId: 'direct-u',
      identityEpoch: 0,
    }
    ctrl.start(ctx, { flushIntervalMs: 0 })
    await ctrl.stop()
    document.getElementById('w10-c3')!.textContent = 'DIRECT_RUN_2'
    ctrl.start(ctx, { flushIntervalMs: 0 })
    await ctrl.shutdown()

    expect(uploaded.length).toBe(2)
    const decoded = uploaded.map((b) => decodeChunk(b))
    expect(decoded.map((d) => d.header.chunk_seq)).toEqual([0, 1])
    const dedup = deduplicateAndSortChunks(decoded)
    expect(dedup.chunks.length).toBe(2)
    expect(dedup.deduplicatedCount).toBe(0)
    const allText = dedup.chunks
      .map((c) => (c.payload.kind === 'web_rrweb_ndjson' ? c.payload.data.join('\n') : ''))
      .join('\n')
    expect(allText).toContain('DIRECT_RUN_1')
    expect(allText).toContain('DIRECT_RUN_2')
  })

  it('W9-CHAL2-01 Repro B: overlapping client.flush() + button.click() + client.stopReplay() delivers click event and is_final:true chunk with 0 dropped across cs and fflate', async () => {
    for (const mode of ['cs', 'fflate'] as const) {
      document.body.innerHTML = '<main id="w10-b"><button id="cta">Buy Now</button><span id="out">IDLE</span></main>'
      const btn = document.getElementById('cta') as HTMLButtonElement
      const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream
      const uploaded: Uint8Array[] = []
      let triggerOverlap: (() => void) | undefined
      try {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = undefined
        }
        const client = createRatataWebClient(`rat_pk_w10_b_${mode}`, {
          host: 'https://ingest.ratata.test',
          browserEnv: {
            window: window as unknown as BrowserRuntimeEnv['window'],
            document: document as unknown as BrowserRuntimeEnv['document'],
            location: window.location,
            screen: window.screen,
            navigator: { userAgent: window.navigator.userAgent, onLine: true },
            fetch: async (url, init): Promise<FetchResponseLike> => {
              const body = (init as { readonly body?: unknown }).body
              if (url.includes('/api/v1/replay/ingest') && body instanceof Uint8Array) {
                uploaded.push(new Uint8Array(body))
              }
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          clock: new FakeClock(1_700_000_000_000),
          rng: new SeededRng(431),
          persistence: 'memory',
          capturePageview: false,
          preloadFeatureFlags: false,
          flushIntervalMs: 0,
          replayLoader: async () => ({
            createWebReplayController: (deps) => {
              const h = createWebReplayController(deps)
              const origFlush = h.flush.bind(h)
              return {
                start: (ctx, opts) => h.start(ctx, opts),
                stop: () => h.stop(),
                isActive: () => h.isActive(),
                getStatus: () => h.getStatus(),
                flushBeforeIdentityReset: (prev) => h.flushBeforeIdentityReset?.(prev),
                updateSessionContext: (ctx) => h.updateSessionContext?.(ctx),
                setOnline: (on) => h.setOnline(on),
                flushSyncForUnload: (o) => h.flushSyncForUnload(o),
                shutdown: () => h.shutdown(),
                flush: () => {
                  const p = origFlush()
                  const fn = triggerOverlap
                  triggerOverlap = undefined
                  fn?.()
                  return p
                },
              }
            },
          }),
        })
        await client.ready()
        await client.startReplay({ flushIntervalMs: 0 })

        let pStop: Promise<void> | undefined
        triggerOverlap = () => {
          btn.click()
          pStop = client.stopReplay()
        }
        const pFlush = client.flush()
        await pFlush
        await pStop
        await client.shutdown()

        const decoded = uploaded.map((b) => decodeChunk(b))
        expect(decoded.length).toBe(2)
        expect(decoded[0]!.header.chunk_seq).toBe(0)
        expect(decoded[0]!.header.is_final).toBe(false)
        expect(decoded[1]!.header.chunk_seq).toBe(1)
        expect(decoded[1]!.header.is_final).toBe(true)
        const dedup = deduplicateAndSortChunks(decoded)
        expect(dedup.chunks.length).toBe(2)
        expect(dedup.deduplicatedCount).toBe(0)
        expect(decoded[1]!.payload.kind).toBe('web_rrweb_ndjson')
        if (decoded[1]!.payload.kind === 'web_rrweb_ndjson') {
          expect(decoded[1]!.payload.data.some((line) => line.includes('"source":2'))).toBe(true)
        }
      } finally {
        if (mode === 'fflate') {
          ;(globalThis as { CompressionStream?: unknown }).CompressionStream = origCs
        }
      }
    }
  })
})


