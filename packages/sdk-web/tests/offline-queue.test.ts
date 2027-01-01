// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeChunk } from '@ratata/replay-protocol'
import {
  createIdbBackend,
  createRatataWebClient,
  type BrowserRuntimeEnv,
  type IngestBatch,
  type IngestEvent,
  type RatataWebClient,
} from '../src/index.js'
import { makeFakeIdbFactory } from './test-helpers.js'

const clients: RatataWebClient[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown()))
  localStorage.clear()
})

const key = 'rat_pk_tabs'
const namespace = `ratata:${key}`
const eventIds = (events: readonly IngestEvent[]) => events.map((e) => e.uuid).sort()
const pending = (client: RatataWebClient) => client.peekPendingEvents().map(({ event }) => event)
const capture = (client: RatataWebClient, name: string, count: number) =>
  Array.from({ length: count }, (_, i) => client.capture(`${name}${i + 1}`)!)

function browser(tier: 'indexeddb' | 'localstorage', locks?: Pick<LockManager, 'request'>) {
  const indexedDB = tier === 'indexeddb' ? makeFakeIdbFactory() : undefined
  const events: IngestEvent[] = []
  const frames: Uint8Array[] = []
  const sendBeacon = vi.fn(() => true)
  const open = (online = false) => {
    const tab = new EventTarget()
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
    const browserEnv: BrowserRuntimeEnv = {
      window: tab,
      document: doc,
      navigator: { onLine: online, sendBeacon, locks },
      indexedDB,
      localStorage,
      fetch: async (url, init) => {
        if (url.includes('/batch')) events.push(...(JSON.parse(init.body) as IngestBatch).batch)
        const body: unknown = init.body
        if (url.includes('/replay/ingest') && body instanceof Uint8Array) frames.push(body)
        return { ok: true, status: 202, json: async () => ({}) }
      },
    }
    const client = createRatataWebClient(key, {
      browserEnv,
      capturePageview: false,
      capturePageleave: false,
      preloadFeatureFlags: false,
      flushIntervalMs: 0,
    })
    clients.push(client)
    return { client, tab, doc }
  }
  const reload = async (online = false) => {
    const { client } = open(online)
    await client.ready()
    expect(client.getStorageTier()).toBe(tier)
    return client
  }
  const seedLegacy = async (batch: IngestEvent[]) => {
    const storageKey = namespace + ':queue'
    const data = JSON.stringify(batch)
    if (indexedDB) {
      const db = createIdbBackend(indexedDB, namespace)
      await db.open()
      await db.setItem(storageKey, data)
      db.close()
    } else {
      localStorage.setItem(storageKey, data)
    }
  }
  return { open, reload, seedLegacy, events, frames, sendBeacon }
}

describe.each(['indexeddb', 'localstorage'] as const)('offline delivery via %s', (tier) => {
  it.each(['hidden', 'pagehide'])('retains the five original UUIDs on %s even if beacon accepts', async (action) => {
    const { open, reload, events, sendBeacon } = browser(tier)
    const { client, doc, tab } = open(true)
    await client.ready()
    tab.dispatchEvent(new Event('offline'))
    const original = capture(client, 'A', 5)
    if (action === 'hidden') {
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
    } else {
      tab.dispatchEvent(new Event('pagehide'))
    }
    expect(sendBeacon).not.toHaveBeenCalled()
    expect(pending(client)).toEqual(original)
    await client.shutdown()
    const resumed = await reload(true)
    await resumed.flush()
    expect(events).toEqual(original)
    expect(pending(await reload())).toEqual([])
  })

  it('restores both tabs when both opened before the first capture', async () => {
    const { reload, events } = browser(tier)
    const a = await reload()
    const b = await reload()
    const original = [...capture(a, 'A', 5), ...capture(b, 'B', 1)]
    await Promise.all([a.shutdown(), b.shutdown()])
    const c = await reload()
    expect(eventIds(pending(c))).toEqual(eventIds(original))
    c.setOnline(true)
    await c.flush()
    expect(eventIds(events)).toEqual(eventIds(original))
    expect(pending(await reload())).toEqual([])
  })

  it('acknowledges only this tab’s events, including with overlapping local entry IDs', async () => {
    const { reload, events } = browser(tier)
    const a = await reload(true)
    const b = await reload()
    const original = capture(a, 'A', 5)
    const other = capture(b, 'B', 1)
    await a.flush()
    expect(events).toEqual(original)
    expect(pending(await reload())).toEqual(other)
    expect(b.ackPendingEvents([b.peekPendingEvents()[0]!.entryId])).toBe(1)
    expect(pending(await reload())).toEqual([])
  })

  it('recovers a closed tab when only the surviving tab goes online', async () => {
    const { open, reload, events } = browser(tier)
    const a = await reload()
    const { client: b, tab } = open()
    await b.ready()
    const original = [...capture(a, 'A', 5), ...capture(b, 'B', 1)]
    await a.shutdown()
    tab.dispatchEvent(new Event('online'))
    await b.flush()
    expect(eventIds(events)).toEqual(eventIds(original))
    expect(pending(await reload())).toEqual([])
  })

  it('includes a new capture made during the reconnect read without repeating it', async () => {
    const { reload, events } = browser(tier)
    const client = await reload()
    const initial = capture(client, 'offline', 2)
    client.setOnline(true)
    const latest = capture(client, 'online', 1)
    await client.flush()
    expect(eventIds(events)).toEqual(eventIds([...initial, ...latest]))
    expect(pending(await reload())).toEqual([])
  })

  it('does not resend a beacon acknowledged during the reconnect read', async () => {
    const { reload, sendBeacon, events } = browser(tier)
    const client = await reload()
    capture(client, 'offline', 5)
    client.setOnline(true)
    client.flushOnUnload({ isFinal: false })
    expect(sendBeacon).toHaveBeenCalledOnce()
    await client.flush()
    expect(events).toEqual([])
    expect(pending(await reload())).toEqual([])
  })

  it('sends each UUID once when both tabs recover the shared queue at the same time', async () => {
    let previous = Promise.resolve()
    const locks: Pick<LockManager, 'request'> = {
      request<T>(name: string, action: LockGrantedCallback<T> | LockOptions, callback?: LockGrantedCallback<T>) {
        const run = typeof action === 'function' ? action : callback!
        const task = previous.then(() => run({ name, mode: 'exclusive' }))
        previous = task.then(() => {})
        return task
      },
    }
    const { reload, events } = browser(tier, locks)
    const a = await reload()
    const b = await reload()
    const original = [...capture(a, 'A', 5), ...capture(b, 'B', 1)]
    a.setOnline(true)
    b.setOnline(true)
    await Promise.all([a.flush(), b.flush()])
    expect(eventIds(events)).toEqual(eventIds(original))
    expect(pending(a)).toEqual([])
    expect(pending(b)).toEqual([])
    expect(pending(await reload())).toEqual([])
  })

  it('keeps legacy events, early captures and later captures without reviving acknowledged UUIDs', async () => {
    const { open, reload, events, seedLegacy } = browser(tier)
    const old = createRatataWebClient(key, {
      persistence: 'memory',
      online: false,
      flushIntervalMs: 0,
      capturePageview: false,
    })
    const legacy = capture(old, 'old', 2)
    await old.shutdown()
    await seedLegacy([...legacy, legacy[0]!])
    const { client: a } = open()
    const early = capture(a, 'early', 1)
    await a.ready()
    expect(eventIds(pending(a))).toEqual(eventIds([...legacy, ...early]))
    const b = await reload()
    const first = a.peekPendingEvents().find((e) => e.event.uuid === legacy[0]!.uuid)!
    a.ackPendingEvents([first.entryId])
    const latest = capture(b, 'late', 1)
    const c = await reload(true)
    await c.flush()
    expect(eventIds(events)).toEqual(eventIds([legacy[1]!, ...early, ...latest]))
    expect(pending(await reload())).toEqual([])
  })
})

it('keeps a real rrweb snapshot in memory when hidden offline and sends it on reconnect', async () => {
  const { open, frames, sendBeacon } = browser('localstorage')
  const { client, doc, tab } = open()
  await client.ready()
  await client.startReplay({ flushIntervalMs: 60_000 })
  expect(client.isReplayActive()).toBe(true)
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  expect(sendBeacon).not.toHaveBeenCalled()
  expect(frames).toHaveLength(0)
  tab.dispatchEvent(new Event('online'))
  await client.flush()
  expect(frames).toHaveLength(1)
  expect(decodeChunk(frames[0]!).header.has_full_snapshot).toBe(true)
})
