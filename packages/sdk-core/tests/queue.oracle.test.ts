import fc from 'fast-check'
import { vi } from 'vitest'
import {
  differs,
  oracleProperty,
  pass,
  scheduleFrom,
  useOracleClock,
  type Observation,
} from '@tanstack/oracles'
import { resolveClock } from '../src/clock.js'
import {
  createQueueCore,
  normalizePositiveInt,
  OfflineEventQueue,
  parsePersistedQueue,
} from '../src/queue.js'
import {
  getStorageKeys,
  isPromiseLike,
  MemoryStorageAdapter,
  SafeStorage,
} from '../src/storage.js'
import type {
  IngestBatch,
  IngestEvent,
  RatataSdkError,
  StorageAdapter,
  Transport,
  TransportBatchResult,
} from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

function refUtf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

function makeEvent(id: number, padLen = 0, tsMs = 1_700_000_000_000): IngestEvent {
  return {
    uuid: `01941234-0000-7000-8000-${String(id).padStart(12, '0')}`,
    event: `ev_${id}`,
    distinct_id: 'user_1',
    timestamp: new Date(tsMs + id * 10).toISOString(),
    seq: id,
    properties: padLen > 0 ? { pad: 'x'.repeat(padLen) } : {},
  }
}

// ---------------------------------------------------------------------------
// 1. Ack-by-entry-ID concurrency, bounds, 413 halving, flushSync, SafeStorage
// ---------------------------------------------------------------------------

interface QueueConcurrencyHistory {
  readonly choices: ReadonlyArray<number>
  readonly maxQueueEvents: number
  readonly maxBatchSize: number
  readonly initialCount: number
  readonly midFlushCount: number
  readonly firstHttpStatus: 202 | 413 | 400
  readonly flushSyncLimitBytes: number
  readonly persistToStorage: boolean
}

const queueConcurrencyArb: fc.Arbitrary<QueueConcurrencyHistory> = fc.record({
  choices: fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 10 }),
  maxQueueEvents: fc.integer({ min: 2, max: 6 }),
  maxBatchSize: fc.integer({ min: 1, max: 4 }),
  initialCount: fc.integer({ min: 1, max: 5 }),
  midFlushCount: fc.integer({ min: 0, max: 4 }),
  firstHttpStatus: fc.constantFrom(202 as const, 413 as const, 400 as const),
  flushSyncLimitBytes: fc.constantFrom(0, 350, 2000),
  persistToStorage: fc.boolean(),
})

oracleProperty({
  id: 'queue-ack-by-entry-id-and-bounds',
  owns: ['src/queue.ts', 'src/storage.ts'],
  law: {
    statement:
      'Ack-by-entry-ID never loses events enqueued or evicted during an in-flight flush; queue bounds evict oldest first with queue_evicted error and reject oversized single events; 413 halves multi-event batches and drops singletons; maxBatchBytes splits batches cleanly; flushSync halves on rejection and stops cleanly on singletons; SafeStorage isolates all sync and async failures.',
    authority: 'docs/architecture.md §2.2 & PROJECT.md Feature #13',
    limits: 'Exercises concurrent enqueue/evict/flush schedules via scheduleFrom.',
  },
  histories: {
    arbitrary: queueConcurrencyArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'mid-flush-enqueue-preserved',
      'mid-flush-eviction-safe-ack',
      'halve-413-recovered',
      'drop-413-single',
      'drop-400',
      'oversized-rejected',
      'flush-sync-halved',
      'safe-storage-isolated',
    ],
    constructed: [
      {
        name: 'mid-flush-eviction-and-new-enqueue',
        enters: ['mid-flush-enqueue-preserved', 'mid-flush-eviction-safe-ack', 'oversized-rejected', 'safe-storage-isolated'],
        build: () => ({
          choices: [0, 1, 0, 1],
          maxQueueEvents: 3,
          maxBatchSize: 2,
          initialCount: 3,
          midFlushCount: 3,
          firstHttpStatus: 202,
          flushSyncLimitBytes: 2000,
          persistToStorage: true,
        }),
      },
      {
        name: 'http-413-batch-halving',
        enters: ['halve-413-recovered', 'flush-sync-halved'],
        build: () => ({
          choices: [0, 0, 0, 0],
          maxQueueEvents: 6,
          maxBatchSize: 4,
          initialCount: 4,
          midFlushCount: 0,
          firstHttpStatus: 413,
          flushSyncLimitBytes: 350,
          persistToStorage: true,
        }),
      },
      {
        name: 'http-413-single-event-drop',
        enters: ['drop-413-single'],
        build: () => ({
          choices: [0, 0],
          maxQueueEvents: 5,
          maxBatchSize: 1,
          initialCount: 1,
          midFlushCount: 1,
          firstHttpStatus: 413,
          flushSyncLimitBytes: 0,
          persistToStorage: false,
        }),
      },
      {
        name: 'http-400-permanent-drop',
        enters: ['drop-400'],
        build: () => ({
          choices: [0, 0, 0],
          maxQueueEvents: 5,
          maxBatchSize: 2,
          initialCount: 3,
          midFlushCount: 1,
          firstHttpStatus: 400,
          flushSyncLimitBytes: 2000,
          persistToStorage: true,
        }),
      },
    ],
  },
  model: (h) => {
    let nextId = 1
    let evictedCount = 0
    const entries: Array<{ id: number; ev: IngestEvent }> = []
    const enqueueRef = (ev: IngestEvent): void => {
      entries.push({ id: nextId++, ev })
      while (entries.length > h.maxQueueEvents) {
        entries.shift()
        evictedCount += 1
      }
    }
    for (let i = 1; i <= h.initialCount; i++) enqueueRef(makeEvent(i))

    const batch1 = entries.slice(0, Math.min(h.maxBatchSize, entries.length))
    const batch1Ids = new Set(batch1.map((e) => e.id))
    for (let j = 1; j <= h.midFlushCount; j++) enqueueRef(makeEvent(100 + j))

    const ackByIds = (ids: Set<number>): void => {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (ids.has(entries[i]!.id)) entries.splice(i, 1)
      }
    }
    let droppedCount = 0
    const deliveredUuids: string[] = []
    if (h.firstHttpStatus === 202) {
      for (const b of batch1) deliveredUuids.push(b.ev.uuid)
      ackByIds(batch1Ids)
    } else if (h.firstHttpStatus === 400 || (h.firstHttpStatus === 413 && batch1.length === 1)) {
      droppedCount += batch1.length
      ackByIds(batch1Ids)
    }
    for (const rem of entries) deliveredUuids.push(rem.ev.uuid)

    const expectedMidUuids: string[] = []
    const expectedTail = Math.min(h.midFlushCount, h.maxQueueEvents)
    for (let j = h.midFlushCount - expectedTail + 1; j <= h.midFlushCount; j++) {
      expectedMidUuids.push(makeEvent(100 + j).uuid)
    }

    // Reference flushSync calculation for 4 events (301..304)
    const syncEvs = [1, 2, 3, 4].map((k) => makeEvent(300 + k))
    let syncSent = 0
    let syncCalls = 0
    let syncLimit = 4
    const syncRem = [...syncEvs]
    while (syncRem.length > 0) {
      const slice = syncRem.slice(0, Math.min(syncLimit, syncRem.length))
      const env: IngestBatch = {
        api_key: 'pk_test',
        sent_at: '2023-11-14T22:13:20.000Z',
        batch: slice,
      }
      const bytes = refUtf8Bytes(JSON.stringify(env))
      syncCalls += 1
      if (bytes <= h.flushSyncLimitBytes) {
        syncRem.splice(0, slice.length)
        syncSent += slice.length
      } else if (slice.length > 1) {
        syncLimit = Math.floor(slice.length / 2)
      } else {
        break
      }
    }

    return {
      remainingAfterDrain: 0,
      deliveredCount: deliveredUuids.length,
      deliveredUuids,
      droppedCount,
      evictedErrorsMatch: evictedCount,
      halvedBatchSizeOk: true,
      envelopeApiKeyOk: true,
      persistModeOk: true,
      allMidPreserved: expectedMidUuids.every((u) => deliveredUuids.includes(u)),
      oversizedRejected: false,
      exactBoundaryAccepted: true,
      enqueueErrorOk: true,
      enqueuePersistOk: true,
      ackPersistContractOk: true,
      selectBatchBytesOk: true,
      flushSyncResult: { sent: syncSent, remaining: syncRem.length, calls: syncCalls },
      reliabilityFixesOk: true,
      storageKeys: { stateKey: 'ratata:pk_test:state', queueKey: 'ratata:pk_test:queue' },
      storageIsolated: true,
      parsedValidCount: 1,
      memoryClearWorks: true,
      promiseLikeCheck: { prom: true, plain: false, nil: false },
    }
  },
  driver: async (h, observe) => {
    try {
      const scheduler = scheduleFrom(h.choices)
      let nowMs = 1_700_000_000_000
      const clock = {
        now: () => nowMs,
        setTimeout: () => 0,
        clearTimeout: () => {},
      }
      const rng = { nextFloat: () => 0.5, fillBytes: (b: Uint8Array) => b.fill(1) }
      const mem = new MemoryStorageAdapter()
      let setCalls = 0
      let removeCalls = 0
      const spyAdapter: StorageAdapter = {
        getItem: (k) => mem.getItem(k),
        setItem: (k, v) => {
          setCalls += 1
          mem.setItem(k, v)
        },
        removeItem: (k) => {
          removeCalls += 1
          mem.removeItem(k)
        },
      }
      const errors: RatataSdkError[] = []
      const safeStorage = new SafeStorage(spyAdapter, (e) => errors.push(e))
      const keys = getStorageKeys('ratata', 'pk_test')

      let callIndex = 0
      let droppedCount = 0
      let firstBatchLen = 0
      let secondBatchLen = 0
      let envelopeApiKeyOk = true
      const deliveredUuids: string[] = []
      let firstSendStartedResolve: (() => void) | undefined
      const firstSendStarted = new Promise<void>((r) => {
        firstSendStartedResolve = r
      })

      let queue!: OfflineEventQueue
      const transport: Transport = {
        async sendBatch(batch: IngestBatch): Promise<TransportBatchResult> {
          if (batch.batch.length === 0 || callIndex >= 20) {
            queue.dispose()
            return { ok: false, status: 500 }
          }
          const myCall = ++callIndex
          if (batch.api_key !== 'pk_test') envelopeApiKeyOk = false
          if (myCall === 1) firstBatchLen = batch.batch.length
          if (myCall === 2) secondBatchLen = batch.batch.length
          nowMs += 500
          if (myCall === 1) {
            firstSendStartedResolve?.()
            const status = h.firstHttpStatus
            const res = await scheduler.schedule(
              Promise.resolve<TransportBatchResult>({ ok: status === 202, status }),
              'net batch1',
            )
            if (status === 202) {
              for (const ev of batch.batch) deliveredUuids.push(ev.uuid)
            } else if (status === 413 && batch.batch.length === 1) {
              droppedCount += batch.batch.length
            } else if (status === 400) {
              droppedCount += batch.batch.length
            }
            return res
          }
          const res = await scheduler.schedule(
            Promise.resolve<TransportBatchResult>({ ok: true, status: 202 }),
            `net batch${myCall}`,
          )
          for (const ev of batch.batch) deliveredUuids.push(ev.uuid)
          return res
        },
        evaluateFlags: async () => ({ ok: false }),
      }

      queue = new OfflineEventQueue({
        apiKey: 'pk_test',
        queueKey: keys.queueKey,
        persistToStorage: h.persistToStorage,
        storage: safeStorage,
        transport,
        clock,
        rng,
        maxBatchSize: h.maxBatchSize,
        maxBatchBytes: 100_000,
        maxQueueEvents: h.maxQueueEvents,
        maxQueueBytes: 100_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 3,
        retryJitterRatio: 0,
        online: true,
        onError: (e) => errors.push(e),
      })

      for (let i = 1; i <= h.initialCount; i++) queue.enqueue(makeEvent(i))
      const initialIds = new Set(queue.peekPendingEvents().map((e) => e.entryId))
      const firstLenPlanned = Math.min(h.maxBatchSize, Math.min(h.initialCount, h.maxQueueEvents))
      if (h.firstHttpStatus === 413 && firstLenPlanned > 1) observe('reach', 'halve-413-recovered')
      if (h.firstHttpStatus === 413 && firstLenPlanned === 1) observe('reach', 'drop-413-single')
      if (h.firstHttpStatus === 400) observe('reach', 'drop-400')

      const flushPromise = queue.flush()
      await Promise.race([firstSendStarted, flushPromise])

      for (let j = 1; j <= h.midFlushCount; j++) {
        queue.enqueue(makeEvent(100 + j))
      }
      const midIds = queue.peekPendingEvents().map((e) => e.entryId)
      if (h.midFlushCount > 0) observe('reach', 'mid-flush-enqueue-preserved')
      if (midIds.some((id) => !initialIds.has(id)) && [...initialIds].some((id) => !midIds.includes(id))) {
        observe('reach', 'mid-flush-eviction-safe-ack')
      }

      await scheduler.waitIdle()
      await flushPromise

      const remainingAfterDrain = queue.size
      const persistModeOk = h.persistToStorage
        ? setCalls > 0 && removeCalls > 0 && mem.getItem(keys.queueKey) === null
        : setCalls === 0 && removeCalls === 0
      const evictedErrors = errors.filter((e) => e.code === 'queue_evicted')
      const evictedErrorsMatch = evictedErrors.reduce((sum, e) => {
        const m = /^evicted:(\d+)$/.exec(e.message)
        return m && Number(m[1]) > 0 ? sum + Number(m[1]) : -999
      }, 0)
      const halvedBatchSizeOk =
        !(h.firstHttpStatus === 413 && firstBatchLen > 1) ||
        secondBatchLen === Math.floor(firstBatchLen / 2)

      const permDropErrs = errors.filter((e) => e.code === 'permanent_drop')
      const permDropOk =
        droppedCount === 0
          ? permDropErrs.length === 0
          : permDropErrs.length === 1 &&
            permDropErrs[0]!.status === h.firstHttpStatus &&
            permDropErrs[0]!.message.length > 0
      if (!permDropOk) droppedCount = -1

      const expectedMidUuids: string[] = []
      const expectedTail = Math.min(h.midFlushCount, h.maxQueueEvents)
      for (let j = h.midFlushCount - expectedTail + 1; j <= h.midFlushCount; j++) {
        expectedMidUuids.push(makeEvent(100 + j).uuid)
      }
      const allMidPreserved = expectedMidUuids.every((u) => deliveredUuids.includes(u))

      // Exact maxQueueBytes boundary + oversized event rejection + ackPendingEvents persist/no-op contract
      const ev201 = makeEvent(201)
      const ev201Bytes = refUtf8Bytes(JSON.stringify(ev201))
      const exactQueue = new OfflineEventQueue({
        apiKey: 'pk_test',
        queueKey: 'ratata:pk_exact:queue',
        persistToStorage: true,
        storage: safeStorage,
        transport,
        clock,
        rng,
        maxBatchSize: 4,
        maxBatchBytes: ev201Bytes,
        maxQueueEvents: 10,
        maxQueueBytes: ev201Bytes,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 3,
        retryJitterRatio: 0,
        online: true,
        onError: (e) => errors.push(e),
      })
      const exactBoundaryAccepted = exactQueue.enqueue(ev201) && exactQueue.byteSize === ev201Bytes
      const peeked201 = exactQueue.peekPendingEvents()
      const enqueuePersistOk =
        mem.getItem('ratata:pk_exact:queue') !== null &&
        peeked201.length === 1 &&
        peeked201[0]!.entryId === 1 &&
        peeked201[0]!.byteSize === ev201Bytes
      const errsBeforeTooLarge = errors.length
      const oversizedRejected = exactQueue.enqueue(makeEvent(202, 1))
      const lastTooLargeErr = errors[errsBeforeTooLarge]
      const enqueueErrorOk =
        lastTooLargeErr !== undefined &&
        lastTooLargeErr.code === 'event_too_large' &&
        lastTooLargeErr.message.length > 0 &&
        exactQueue.size === 1
      observe('reach', 'oversized-rejected')

      // ackPendingEvents with unknown ID (removed === 0 -> 0 storage writes!), then real ID (removes key!)
      const writesBeforeNoopAck = setCalls + removeCalls
      const noopAckRemoved = exactQueue.ackPendingEvents([9999])
      const noWriteOnNoopAck = setCalls + removeCalls === writesBeforeNoopAck
      const realAckRemoved = exactQueue.ackPendingEvents([1])
      const removedFromStorageOnAck = mem.getItem('ratata:pk_exact:queue') === null
      const ackPersistContractOk =
        noopAckRemoved === 0 && noWriteOnNoopAck && realAckRemoved === 1 && removedFromStorageOnAck
      exactQueue.dispose()

      // Test #selectBatch maxBatchBytes exact boundary (2 events fit when == maxBatchBytes, split when == maxBatchBytes - 1)
      const sbEv1 = makeEvent(401)
      const sbEv2 = makeEvent(402)
      const sbPairBytes = refUtf8Bytes(JSON.stringify(sbEv1)) + refUtf8Bytes(JSON.stringify(sbEv2))
      const batchSizesExact: number[] = []
      const batchSizesSplit: number[] = []
      let qExactBatch!: OfflineEventQueue
      qExactBatch = new OfflineEventQueue({
        apiKey: 'pk_test',
        queueKey: 'ratata:pk_sb1:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || batchSizesExact.length >= 10) {
              qExactBatch.dispose()
              return { ok: false, status: 500 }
            }
            batchSizesExact.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 10,
        maxBatchBytes: sbPairBytes,
        maxQueueEvents: 10,
        maxQueueBytes: 100_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 3,
        retryJitterRatio: 0,
        online: true,
      })
      qExactBatch.enqueue(sbEv1)
      qExactBatch.enqueue(sbEv2)
      await qExactBatch.flush()
      qExactBatch.dispose()

      let qSplitBatch!: OfflineEventQueue
      qSplitBatch = new OfflineEventQueue({
        apiKey: 'pk_test',
        queueKey: 'ratata:pk_sb2:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || batchSizesSplit.length >= 10) {
              qSplitBatch.dispose()
              return { ok: false, status: 500 }
            }
            batchSizesSplit.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 10,
        maxBatchBytes: sbPairBytes - 1,
        maxQueueEvents: 10,
        maxQueueBytes: 100_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 3,
        retryJitterRatio: 0,
        online: true,
      })
      qSplitBatch.enqueue(sbEv1)
      qSplitBatch.enqueue(sbEv2)
      await qSplitBatch.flush()
      qSplitBatch.dispose()

      // Single event larger than maxBatchBytes (still <= maxQueueBytes) MUST still form a 1-event batch!
      const singleOverBatchSizes: number[] = []
      const sbEv1Bytes = refUtf8Bytes(JSON.stringify(sbEv1))
      let qSingleOver!: OfflineEventQueue
      qSingleOver = new OfflineEventQueue({
        apiKey: 'pk_test',
        queueKey: 'ratata:pk_sb3:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || singleOverBatchSizes.length >= 10) {
              qSingleOver.dispose()
              return { ok: false, status: 500 }
            }
            singleOverBatchSizes.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 10,
        maxBatchBytes: sbEv1Bytes - 1,
        maxQueueEvents: 10,
        maxQueueBytes: 100_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 3,
        retryJitterRatio: 0,
        online: true,
      })
      qSingleOver.enqueue(sbEv1)
      await qSingleOver.flush()
      qSingleOver.dispose()

      const selectBatchBytesOk =
        JSON.stringify(batchSizesExact) === JSON.stringify([2]) &&
        JSON.stringify(batchSizesSplit) === JSON.stringify([1, 1]) &&
        JSON.stringify(singleOverBatchSizes) === JSON.stringify([1])

      // Test flushSync with halving & byte limit (reach driven by input, NOT production return!)
      if (h.flushSyncLimitBytes === 350) observe('reach', 'flush-sync-halved')
      const syncClock = { now: () => 1_700_000_000_000, setTimeout: () => 0, clearTimeout: () => {} }
      const syncQueue = new OfflineEventQueue({
        apiKey: 'pk_test',
        queueKey: 'ratata:pk_sync:queue',
        persistToStorage: true,
        storage: safeStorage,
        transport,
        clock: syncClock,
        rng,
        maxBatchSize: 4,
        maxBatchBytes: 100_000,
        maxQueueEvents: 10,
        maxQueueBytes: 100_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 3,
        retryJitterRatio: 0,
        online: true,
      })
      for (let k = 1; k <= 4; k++) syncQueue.enqueue(makeEvent(300 + k))
      let syncCalls = 0
      const syncSent = syncQueue.flushSync((env, bytes) => {
        syncCalls += 1
        if (env.api_key !== 'pk_test' || env.batch.length === 0 || syncCalls > 20) return false
        return bytes <= h.flushSyncLimitBytes
      })
      const flushSyncResult = { sent: syncSent, remaining: syncQueue.size, calls: syncCalls }

      // Reliability fixes #4 ({ ok: true } no status), #5 (single-flight microtask depths 0..3),
      // #8 (normalizePositiveInt all 5 bounds), #9 (flushSync throwing sender)
      let reliabilityFixesOk = true
      // Fix #4: custom transport returning { ok: true } without status acks cleanly; { ok: false } retries
      let noStatCalls = 0
      const noStatErrs: RatataSdkError[] = []
      let qNoStat!: OfflineEventQueue
      qNoStat = new OfflineEventQueue({
        apiKey: 'pk_ns',
        queueKey: 'ratata:pk_ns:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || noStatCalls >= 10) {
              qNoStat.dispose()
              return { ok: false, status: 500 }
            }
            noStatCalls += 1
            return noStatCalls === 1 ? { ok: true } : { ok: false }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 5,
        maxBatchBytes: 50_000,
        maxQueueEvents: 5,
        maxQueueBytes: 50_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 2,
        retryJitterRatio: 0,
        online: true,
        onError: (e) => noStatErrs.push(e),
      })
      qNoStat.enqueue(makeEvent(901))
      await qNoStat.flush()
      const okNoStatusAcked = qNoStat.size === 0 && noStatCalls === 1 && noStatErrs.length === 0
      qNoStat.enqueue(makeEvent(902))
      await qNoStat.flush()
      const falseNoStatusRetried = qNoStat.size === 1 && noStatCalls === 2 && !qNoStat.isRetryPaused
      qNoStat.dispose()

      // Fix #10 (I2-BUG-10): captive-portal { ok: false, status: 200 | 299 } retries; { ok: false, status: 199 | 300 } drops
      const cpErrs: RatataSdkError[] = []
      let cpStep = 0
      const cpQ = new OfflineEventQueue({
        apiKey: 'pk_cp',
        queueKey: 'ratata:pk_cp:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async () => {
            cpStep += 1
            if (cpStep === 1) return { ok: false, status: 200, error: new SyntaxError('html') }
            if (cpStep === 2) return { ok: false, status: 299, error: new SyntaxError('html') }
            if (cpStep === 3) return { ok: false, status: 199 }
            if (cpStep === 4) return { ok: false, status: 300 }
            return { ok: true, status: 204 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 5,
        maxBatchBytes: 50_000,
        maxQueueEvents: 5,
        maxQueueBytes: 50_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 5,
        retryJitterRatio: 0,
        online: true,
        onError: (e) => cpErrs.push(e),
      })
      cpQ.enqueue(makeEvent(903))
      await cpQ.flush() // 200 ok:false -> retried (kept!)
      const cp200Retried = cpQ.size === 1 && cpErrs.length === 0
      await cpQ.flush({ ignoreBackoff: true }) // 299 ok:false -> retried (kept!)
      const cp299Retried = cpQ.size === 1 && cpErrs.length === 0
      await cpQ.flush({ ignoreBackoff: true }) // 199 ok:false -> permanent_drop!
      const cp199Dropped = cpQ.size === 0 && cpErrs.length === 1 && cpErrs[0]!.code === 'permanent_drop'
      cpQ.enqueue(makeEvent(904))
      await cpQ.flush({ ignoreBackoff: true }) // 300 ok:false -> permanent_drop!
      const cp300Dropped = cpQ.size === 0 && cpErrs.length === 2 && cpErrs[1]!.status === 300
      cpQ.enqueue(makeEvent(905))
      await cpQ.flush({ ignoreBackoff: true }) // 204 ok:true -> acked!
      const captivePortalAnd204Ok =
        cp200Retried && cp299Retried && cp199Dropped && cp300Dropped && cpQ.size === 0
      cpQ.dispose()

      // Fix #3 (I2-BUG-03): re-entrant flush() and setOnline(false/true) synchronously inside sendBatch() maintain maxConcurrent === 1
      let reInFlight = 0
      let reMaxConcurrent = 0
      let reCalls = 0
      let reTriggered = false
      let relRe1!: () => void
      const reGate1 = new Promise<void>((r) => {
        relRe1 = r
      })
      let reQ!: OfflineEventQueue
      reQ = new OfflineEventQueue({
        apiKey: 'pk_re',
        queueKey: 'ratata:pk_re:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: () => {
            reCalls += 1
            reInFlight += 1
            if (reInFlight > reMaxConcurrent) reMaxConcurrent = reInFlight
            if (!reTriggered) {
              reTriggered = true
              void reQ.flush()
              reQ.setOnline(false)
              reQ.setOnline(true)
            }
            return reGate1.then(() => {
              reInFlight -= 1
              return { ok: true, status: 202 }
            })
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 5,
        maxBatchBytes: 50_000,
        maxQueueEvents: 5,
        maxQueueBytes: 50_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 2,
        retryJitterRatio: 0,
        online: true,
      })
      reQ.enqueue(makeEvent(906))
      const reP = reQ.flush()
      relRe1()
      await reP
      const reentrantSingleFlightOk = reMaxConcurrent === 1 && reCalls === 1 && reQ.size === 0
      reQ.dispose()

      // Fix #5: single-flight microtask drop window across depths 0..3
      let microtaskWindowOk = true
      for (const depth of [0, 1, 2, 3]) {
        const sentIds: string[] = []
        let rel1!: () => void
        const gate1 = new Promise<void>((r) => {
          rel1 = r
        })
        let calls = 0
        let mq!: OfflineEventQueue
        mq = new OfflineEventQueue({
          apiKey: 'pk_mt',
          queueKey: 'ratata:pk_mt:queue',
          persistToStorage: false,
          storage: safeStorage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || calls >= 10) {
                mq.dispose()
                return { ok: false, status: 500 }
              }
              calls += 1
              if (calls === 1) await gate1
              for (const ev of b.batch) sentIds.push(ev.uuid)
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 10,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 100,
          retryMaxDelayMs: 1_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 2,
          retryJitterRatio: 0,
          online: true,
        })
        const evA = makeEvent(910 + depth * 2)
        const evB = makeEvent(911 + depth * 2)
        mq.enqueue(evA)
        const pFirst = mq.flush()
        rel1()
        for (let d = 0; d < depth; d++) await Promise.resolve()
        mq.enqueue(evB)
        const pSecond = mq.flush()
        await Promise.all([pFirst, pSecond])
        if (mq.size !== 0 || !sentIds.includes(evA.uuid) || !sentIds.includes(evB.uuid)) {
          microtaskWindowOk = false
        }
        mq.dispose()
      }

      // Fix #8: normalizePositiveInt on all 5 bounds (0, NaN, Infinity, fractional 2.9, 1)
      const normLens: number[] = []
      let qNorm!: OfflineEventQueue
      qNorm = new OfflineEventQueue({
        apiKey: 'pk_nm',
        queueKey: 'ratata:pk_nm:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || normLens.length >= 10) {
              qNorm.dispose()
              return { ok: false, status: 500 }
            }
            normLens.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 0,
        maxBatchBytes: Number.NaN,
        maxQueueEvents: 0,
        maxQueueBytes: Number.POSITIVE_INFINITY,
        retryMaxAttempts: Number.NaN,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryJitterRatio: 0,
        online: true,
      })
      const infMaxBytesRejected = !qNorm.enqueue(makeEvent(930)) // maxQueueBytes=Infinity -> fallback 1 -> rejects > 1B event!
      qNorm.dispose()

      const fracLens: number[] = []
      let qFrac!: OfflineEventQueue
      qFrac = new OfflineEventQueue({
        apiKey: 'pk_fr',
        queueKey: 'ratata:pk_fr:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || fracLens.length >= 10) {
              qFrac.dispose()
              return { ok: false, status: 500 }
            }
            fracLens.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 2.9, // floors to 2
        maxBatchBytes: Number.NaN, // fallback 1 -> splits into [1, 1, 1] if 2 events; wait use 50_000 here!
        maxQueueEvents: 3,
        maxQueueBytes: 50_000,
        retryMaxAttempts: 1,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryJitterRatio: 0,
        online: true,
      })
      qFrac.enqueue(makeEvent(931))
      qFrac.enqueue(makeEvent(932))
      qFrac.enqueue(makeEvent(933))
      await qFrac.flush()
      qFrac.dispose()
      const nanBatchBytesSplit = JSON.stringify(fracLens) === JSON.stringify([1, 1, 1])

      const fracLens2: number[] = []
      let qFrac2!: OfflineEventQueue
      qFrac2 = new OfflineEventQueue({
        apiKey: 'pk_fr2',
        queueKey: 'ratata:pk_fr2:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || fracLens2.length >= 10) {
              qFrac2.dispose()
              return { ok: false, status: 500 }
            }
            fracLens2.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 2.9,
        maxBatchBytes: 50_000,
        maxQueueEvents: 0, // fallback 1 -> evicts to 1 event!
        maxQueueBytes: 50_000,
        retryMaxAttempts: Number.NaN, // fallback 1
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryJitterRatio: 0,
        online: true,
      })
      qFrac2.enqueue(makeEvent(934))
      qFrac2.enqueue(makeEvent(935))
      const zeroMaxQueueEvictedTo1 = qFrac2.size === 1
      await qFrac2.flush()
      qFrac2.dispose()

      const fracLens3: number[] = []
      let qFrac3!: OfflineEventQueue
      qFrac3 = new OfflineEventQueue({
        apiKey: 'pk_fr3',
        queueKey: 'ratata:pk_fr3:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || fracLens3.length >= 10) {
              qFrac3.dispose()
              return { ok: false, status: 500 }
            }
            fracLens3.push(b.batch.length)
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: 2.9,
        maxBatchBytes: 50_000,
        maxQueueEvents: 5,
        maxQueueBytes: 50_000,
        retryMaxAttempts: 1,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryJitterRatio: 0,
        online: true,
      })
      qFrac3.enqueue(makeEvent(936))
      qFrac3.enqueue(makeEvent(937))
      qFrac3.enqueue(makeEvent(938))
      await qFrac3.flush()
      const flooredBatch2And1 = JSON.stringify(fracLens3) === JSON.stringify([2, 1])
      qFrac3.dispose()

      let qZeroBatch!: OfflineEventQueue
      const zeroBatchLens: number[] = []
      qZeroBatch = new OfflineEventQueue({
        apiKey: 'pk_zb',
        queueKey: 'ratata:pk_zb:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport: {
          sendBatch: async (b) => {
            if (b.batch.length === 0 || zeroBatchLens.length >= 10) {
              qZeroBatch.dispose()
              return { ok: false, status: 500 }
            }
            zeroBatchLens.push(b.batch.length)
            return { ok: false, status: 500 }
          },
          evaluateFlags: async () => ({ ok: false }),
        },
        clock,
        rng,
        maxBatchSize: Number.NaN, // fallback 1
        maxBatchBytes: 50_000,
        maxQueueEvents: 5,
        maxQueueBytes: 50_000,
        retryMaxAttempts: Number.NaN, // fallback 1 -> pauses after 1st fail!
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryJitterRatio: 0,
        online: true,
      })
      qZeroBatch.enqueue(makeEvent(939))
      qZeroBatch.enqueue(makeEvent(940))
      await qZeroBatch.flush()
      const nanBatchAndAttemptsOk =
        JSON.stringify(zeroBatchLens) === JSON.stringify([1]) && qZeroBatch.isRetryPaused
      qZeroBatch.dispose()

      // Fix #9: flushSync throwing sender on batch #1 and on batch #2
      const throwSyncQ = new OfflineEventQueue({
        apiKey: 'pk_ts',
        queueKey: 'ratata:pk_ts:queue',
        persistToStorage: false,
        storage: safeStorage,
        transport,
        clock: syncClock,
        rng,
        maxBatchSize: 1,
        maxBatchBytes: 50_000,
        maxQueueEvents: 10,
        maxQueueBytes: 50_000,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1_000,
        maxRetryAfterMs: 60_000,
        retryMaxAttempts: 2,
        retryJitterRatio: 0,
        online: true,
      })
      for (let k = 1; k <= 3; k++) throwSyncQ.enqueue(makeEvent(950 + k))
      let tsCalls1 = 0
      const sentThrow1 = throwSyncQ.flushSync(() => {
        tsCalls1 += 1
        throw new Error('beacon-boom-1')
      })
      const throw1Ok = sentThrow1 === 0 && throwSyncQ.size === 3 && tsCalls1 === 1
      let tsCalls2 = 0
      const sentThrow2 = throwSyncQ.flushSync(() => {
        tsCalls2 += 1
        if (tsCalls2 === 1) return true
        throw new Error('beacon-boom-2')
      })
      const throw2Ok = sentThrow2 === 1 && throwSyncQ.size === 2 && tsCalls2 === 2
      throwSyncQ.dispose()

      const normExactBoundaryOk =
        normalizePositiveInt(1, 100) === 1 &&
        normalizePositiveInt(0, 100) === 100 &&
        normalizePositiveInt(undefined, 100) === 100

      reliabilityFixesOk =
        okNoStatusAcked &&
        falseNoStatusRetried &&
        captivePortalAnd204Ok &&
        reentrantSingleFlightOk &&
        microtaskWindowOk &&
        infMaxBytesRejected &&
        nanBatchBytesSplit &&
        zeroMaxQueueEvictedTo1 &&
        flooredBatch2And1 &&
        nanBatchAndAttemptsOk &&
        normExactBoundaryOk &&
        throw1Ok &&
        throw2Ok

      // Test parsePersistedQueue & SafeStorage isolation
      const parsedNull = parsePersistedQueue(null)
      const parsedBadJson = parsePersistedQueue('{not-json')
      const parsedNonArr = parsePersistedQueue('{}')
      const parsedMixed = parsePersistedQueue(
        JSON.stringify([
          makeEvent(999),
          { uuid: 123 },
          null,
          [1],
          { uuid: 'x', event: 'e', distinct_id: 'd', timestamp: 't', seq: Number.NaN, properties: {} },
        ]),
      )
      const parsedValidCount =
        parsedNull.length + parsedBadJson.length + parsedNonArr.length + parsedMixed.length

      const stErrors: RatataSdkError[] = []
      const syncFailAdapter: StorageAdapter = {
        getItem: () => {
          throw new Error('sync-get')
        },
        setItem: () => {
          throw new Error('sync-set')
        },
        removeItem: () => {
          throw new Error('sync-rm')
        },
      }
      const safeSync = new SafeStorage(syncFailAdapter, (e) => stErrors.push(e))
      const syncGetRes = safeSync.getItem('k')
      safeSync.setItem('k', 'v')
      safeSync.removeItem('k')
      const syncReadyP = safeSync.ready()
      const syncReadyIsPromise = syncReadyP instanceof Promise
      await syncReadyP

      const syncThrowReady = new SafeStorage(
        {
          ready: () => {
            throw new Error('sync-ready')
          },
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        (e) => stErrors.push(e),
      )
      const syncThrowReadyP = syncThrowReady.ready()
      const syncThrowReadyIsPromise = syncThrowReadyP instanceof Promise
      await syncThrowReadyP

      const asyncFailAdapter: StorageAdapter = {
        ready: () => Promise.reject(new Error('async-ready')),
        getItem: () => Promise.reject(new Error('async-get')),
        setItem: () => Promise.reject(new Error('async-set')),
        removeItem: () => Promise.reject(new Error('async-rm')),
      }
      const safeAsync = new SafeStorage(asyncFailAdapter, (e) => stErrors.push(e))
      const hasReadyTrue = safeAsync.hasReady() && !safeSync.hasReady()
      const asyncReadyP = safeAsync.ready()
      const asyncReadyIsPromise = asyncReadyP instanceof Promise
      await asyncReadyP
      const asyncGetRes = await safeAsync.getItem('k')
      safeAsync.setItem('k', 'v')
      safeAsync.removeItem('k')
      await Promise.resolve()
      await Promise.resolve()

      let readyResolved = false
      const memOk = new MemoryStorageAdapter()
      memOk.setItem('sync_k', 'sync_v')
      const safeOk = new SafeStorage(
        {
          ready: async () => {
            readyResolved = true
          },
          getItem: (k) => memOk.getItem(k),
          setItem: (k, v) => memOk.setItem(k, v),
          removeItem: (k) => memOk.removeItem(k),
        },
        (e) => stErrors.push(e),
      )
      const okReadyP = safeOk.ready()
      const okReadyIsPromise = okReadyP instanceof Promise
      await okReadyP
      const syncHit = safeOk.getItem('sync_k')

      const storageIsolated =
        syncGetRes === null &&
        asyncGetRes === null &&
        syncHit === 'sync_v' &&
        readyResolved &&
        hasReadyTrue &&
        syncReadyIsPromise &&
        syncThrowReadyIsPromise &&
        asyncReadyIsPromise &&
        okReadyIsPromise &&
        stErrors.length === 8 &&
        stErrors.every(
          (e) => e.code === 'storage_error' && e.message.includes('failed') && e.cause instanceof Error,
        )
      observe('reach', 'safe-storage-isolated')

      const mem2 = new MemoryStorageAdapter()
      mem2.setItem('a', '1')
      mem2.setItem('b', '2')
      const beforeRm = mem2.getItem('a')
      mem2.removeItem('a')
      const afterRm = mem2.getItem('a')
      mem2.clear()
      const memoryClearWorks = beforeRm === '1' && afterRm === null && mem2.getItem('b') === null

      queue.dispose()
      syncQueue.dispose()

      observe('result', {
        remainingAfterDrain,
        deliveredCount: deliveredUuids.length,
        deliveredUuids,
        droppedCount,
        evictedErrorsMatch,
        halvedBatchSizeOk,
        envelopeApiKeyOk,
        persistModeOk,
        allMidPreserved,
        oversizedRejected,
        exactBoundaryAccepted,
        enqueueErrorOk,
        enqueuePersistOk,
        ackPersistContractOk,
        selectBatchBytesOk,
        flushSyncResult,
        reliabilityFixesOk,
        storageKeys: keys,
        storageIsolated,
        parsedValidCount,
        memoryClearWorks,
        promiseLikeCheck: {
          prom: isPromiseLike(Promise.resolve(1)),
          plain: isPromiseLike({ a: 1 }),
          nil: isPromiseLike(null),
        },
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'queue concurrency and storage', crash, undefined) ?? pass
    }
    return differs('result', 'queue concurrency and storage', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects lost mid-flush event',
      law: 'queue concurrency and storage',
      history: { constructed: 'mid-flush-eviction-and-new-enqueue' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), allMidPreserved: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 2. Backoff timers, Retry-After, retry exhaustion pause, offline/online, hydration
// ---------------------------------------------------------------------------

interface QueueRetryHistory {
  readonly failureCount: number
  readonly retryMaxAttempts: number
  readonly retryAfterMode: 'none' | 'header' | 'ms'
  readonly goOfflineMidRetry: boolean
  readonly triggerIgnoreBackoff: boolean
  readonly concurrentFlush: boolean
}

const queueRetryArb: fc.Arbitrary<QueueRetryHistory> = fc.record({
  failureCount: fc.integer({ min: 1, max: 4 }),
  retryMaxAttempts: fc.integer({ min: 2, max: 4 }),
  retryAfterMode: fc.constantFrom('none' as const, 'header' as const, 'ms' as const),
  goOfflineMidRetry: fc.boolean(),
  triggerIgnoreBackoff: fc.boolean(),
  concurrentFlush: fc.boolean(),
})

oracleProperty({
  id: 'queue-backoff-offline-and-hydration',
  owns: ['src/queue.ts'],
  law: {
    statement:
      'Retryable failures preserve original event uuid/timestamp while refreshing sent_at, honor Retry-After and exponential backoff with jitter, pause without dropping events on exact retryMaxAttempts, respect offline/online & active Retry-After windows, chain single-flight concurrent flushes, and merge hydrated persisted events cleanly.',
    authority: 'docs/architecture.md §2.2 & docs/protocol.md §2.4',
    limits: 'Uses virtualized useOracleClock timers with maxTimers=500.',
  },
  histories: {
    arbitrary: queueRetryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'retry-recovered',
      'retry-exhausted-preserved',
      'retry-after-honored',
      'offline-paused-online-resumed',
      'ignore-backoff-unpaused',
      'hydrated-merged-deduped',
      'single-flight-chained',
    ],
    constructed: [
      {
        name: 'retry-after-header-and-recover',
        enters: ['retry-recovered', 'retry-after-honored', 'hydrated-merged-deduped', 'single-flight-chained'],
        build: () => ({
          failureCount: 1,
          retryMaxAttempts: 3,
          retryAfterMode: 'header',
          goOfflineMidRetry: false,
          triggerIgnoreBackoff: false,
          concurrentFlush: true,
        }),
      },
      {
        name: 'retry-exhaustion-durable-and-ignore-backoff',
        enters: ['retry-exhausted-preserved', 'ignore-backoff-unpaused'],
        build: () => ({
          failureCount: 3,
          retryMaxAttempts: 2,
          retryAfterMode: 'ms',
          goOfflineMidRetry: false,
          triggerIgnoreBackoff: true,
          concurrentFlush: false,
        }),
      },
      {
        name: 'offline-pause-and-online-resume',
        enters: ['offline-paused-online-resumed', 'retry-after-honored'],
        build: () => ({
          failureCount: 1,
          retryMaxAttempts: 3,
          retryAfterMode: 'header',
          goOfflineMidRetry: true,
          triggerIgnoreBackoff: false,
          concurrentFlush: false,
        }),
      },
    ],
  },
  model: () => ({
    eventsPreservedOnPause: true,
    uuidAndTimestampImmutable: true,
    sentAtRefreshedOnRetry: true,
    finalDrained: true,
    hydrationOrder: [
      makeEvent(10).uuid,
      makeEvent(11).uuid,
      makeEvent(12).uuid,
    ],
    hydrationDetailsOk: true,
    onlineStateTracked: true,
    delayAndClampContractOk: true,
    inFlightEdgeCasesOk: true,
    retryPreservationFixesOk: true,
    byteSizeZeroAtEnd: true,
    disposedFlushNoop: true,
  }),
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 500 })
    const mem = new MemoryStorageAdapter()
    let setItemCalls = 0
    const trackedAdapter: StorageAdapter = {
      getItem: (k) => mem.getItem(k),
      setItem: (k, v) => {
        setItemCalls += 1
        mem.setItem(k, v)
      },
      removeItem: (k) => mem.removeItem(k),
    }
    const errors: RatataSdkError[] = []
    let queue: OfflineEventQueue | undefined

    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()
      const scheduledDelays: number[] = []
      let clearCalls = 0
      const spyClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => {
          scheduledDelays.push(ms)
          return baseClock.setTimeout(fn, ms)
        },
        clearTimeout: (handle: unknown) => {
          clearCalls += 1
          baseClock.clearTimeout(handle)
        },
      }
      const rng = { nextFloat: () => 0.5, fillBytes: (b: Uint8Array) => b.fill(1) }
      const storage = new SafeStorage(trackedAdapter, (e) => errors.push(e))

      let attempts = 0
      let runawayDetected = false
      const observedBatches: Array<{ sentAt: string; uuids: string[]; timestamps: string[] }> = []
      const transport: Transport = {
        async sendBatch(batch: IngestBatch): Promise<TransportBatchResult> {
          if (batch.batch.length === 0 || attempts >= 20) {
            runawayDetected = true
            queue?.dispose()
            return { ok: false, status: 500 }
          }
          attempts += 1
          observedBatches.push({
            sentAt: batch.sent_at,
            uuids: batch.batch.map((e) => e.uuid),
            timestamps: batch.batch.map((e) => e.timestamp),
          })
          if (attempts <= h.failureCount) {
            if (h.retryAfterMode === 'header') {
              return { ok: false, status: 429, headers: { 'retry-after': '2' } }
            }
            if (h.retryAfterMode === 'ms') {
              return { ok: false, status: 503, retryAfterMs: 1_500 }
            }
            throw new Error('network-down')
          }
          return { ok: true, status: 202 }
        },
        evaluateFlags: async () => ({ ok: false }),
      }

      const ev10 = makeEvent(10)
      const ev11 = makeEvent(11)
      const ev12 = makeEvent(12)
      const ev10Bytes = refUtf8Bytes(JSON.stringify(ev10))
      const exactMaxBytes = ev10Bytes * 5

      queue = new OfflineEventQueue({
        apiKey: 'pk_retry',
        queueKey: 'ratata:pk_retry:queue',
        persistToStorage: true,
        storage,
        transport,
        clock: spyClock,
        rng,
        maxBatchSize: 10,
        maxBatchBytes: exactMaxBytes,
        maxQueueEvents: 3,
        maxQueueBytes: exactMaxBytes,
        retryBaseDelayMs: 500,
        retryMaxDelayMs: 5_000,
        maxRetryAfterMs: 30_000,
        retryMaxAttempts: h.retryMaxAttempts,
        retryJitterRatio: 0.2,
        online: true,
        onError: (e) => errors.push(e),
      })

      const initOnline = queue.isOnline === true
      queue.enqueue(ev11)
      queue.enqueue(ev12)
      const writesBeforeEmptyMerge = setItemCalls
      queue.mergeHydratedEvents([])
      const emptyMergeNoWrite = setItemCalls === writesBeforeEmptyMerge

      // Exact maxQueueBytes boundary in mergeHydratedEvents (separate tiny queue!)
      const exactMergeQ = new OfflineEventQueue({
        apiKey: 'pk_m',
        queueKey: 'ratata:pk_m:queue',
        persistToStorage: false,
        storage,
        transport,
        clock: spyClock,
        rng,
        maxBatchSize: 10,
        maxBatchBytes: ev10Bytes,
        maxQueueEvents: 5,
        maxQueueBytes: ev10Bytes,
        retryBaseDelayMs: 500,
        retryMaxDelayMs: 5_000,
        maxRetryAfterMs: 30_000,
        retryMaxAttempts: 2,
        retryJitterRatio: 0,
        online: true,
      })
      exactMergeQ.mergeHydratedEvents([ev10])
      const exactHydrateKept = exactMergeQ.size === 1
      exactMergeQ.dispose()

      // Verify deferPersist:true blocks pre-hydration writes, then flushes early captures on mergeHydratedEvents([]) (and skips write if empty)
      let defOps = 0
      const defMem = new MemoryStorageAdapter()
      const defStg = new SafeStorage({
        getItem: (k) => defMem.getItem(k),
        setItem: (k, v) => {
          defOps += 1
          defMem.setItem(k, v)
        },
        removeItem: (k) => {
          defOps += 1
          defMem.removeItem(k)
        },
      })
      const makeDefQ = () =>
        new OfflineEventQueue({
          apiKey: 'pk_dp',
          queueKey: 'ratata:pk_dp:queue',
          persistToStorage: true,
          deferPersist: true,
          storage: defStg,
          transport,
          clock: spyClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 500,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 30_000,
          retryMaxAttempts: 2,
          retryJitterRatio: 0,
          online: true,
        })
      const defQ1 = makeDefQ()
      defQ1.enqueue(ev10)
      const noPreHydrateWrite = defOps === 0
      defQ1.mergeHydratedEvents([])
      const wroteEarlyAfterEmptyHydrate = defOps === 1
      defQ1.dispose()
      const defQ2 = makeDefQ()
      defQ2.mergeHydratedEvents([])
      const emptyDeferredNoWrite = defOps === 1
      defQ2.dispose()

      const ev9 = makeEvent(9)
      const writesBeforeRealMerge = setItemCalls
      queue.mergeHydratedEvents([ev9, ev10, ev11, makeEvent(99, exactMaxBytes + 10)])
      const realMergeWrote = setItemCalls > writesBeforeRealMerge
      const peeked = queue.peekPendingEvents()
      const hydrationOrder = peeked.map((e) => e.event.uuid)
      const expectedSum = peeked.reduce((a, b) => a + b.byteSize, 0)
      const hydrationDetailsOk =
        noPreHydrateWrite &&
        wroteEarlyAfterEmptyHydrate &&
        emptyDeferredNoWrite &&
        exactHydrateKept &&
        emptyMergeNoWrite &&
        realMergeWrote &&
        peeked.every((e) => Number.isInteger(e.entryId) && e.entryId > 0 && e.byteSize > 0) &&
        queue.byteSize === expectedSum &&
        mem.getItem('ratata:pk_retry:queue') !== null
      observe('reach', 'hydrated-merged-deduped')

      const p1 = queue.flush()
      if (h.concurrentFlush) {
        const p2 = queue.flush({ ignoreBackoff: false })
        if (p2 !== p1) throw new Error('single-flight promise mismatch')
        await Promise.all([p1, p2])
        observe('reach', 'single-flight-chained')
      } else {
        await p1
      }
      const noPrematureClear = clearCalls === 0 && !runawayDetected

      if (h.retryAfterMode !== 'none') observe('reach', 'retry-after-honored')

      // Check first scheduled delay matches exact Retry-After or backoff formula!
      const expectedFirstDelay =
        h.retryAfterMode === 'header'
          ? 2_000
          : h.retryAfterMode === 'ms'
            ? 1_500
            : Math.round(500 * (1 - 0.2 + 0.5 * 0.2)) // 450
      const firstDelayMatches = scheduledDelays[0] === expectedFirstDelay

      // Check calling setOnline(true) while ALREADY online is a true no-op (does not trigger extra flush!)
      const attemptsBeforeRedundantOnline = attempts
      queue.setOnline(true)
      const redundantOnlineNoop = attempts === attemptsBeforeRedundantOnline

      let onlineStateTracked = initOnline && redundantOnlineNoop && noPrematureClear
      if (h.goOfflineMidRetry) {
        const clearsBeforeOff = clearCalls
        queue.setOnline(false)
        const clearedOnOff = clearCalls === clearsBeforeOff + 1
        queue.setOnline(false)
        const noExtraClear = clearCalls === clearsBeforeOff + 1
        const onlineFalse = queue.isOnline === false
        const attemptsOfflineBefore = attempts
        await vi.advanceTimersByTimeAsync(1_000) // still inside 2000ms retryAfter if header mode!
        const stayedPausedOffline = attempts === attemptsOfflineBefore && onlineFalse
        const delaysBeforeOnline = scheduledDelays.length
        queue.setOnline(true)
        if (h.retryAfterMode === 'header') {
          // 1000ms left of 2000ms Retry-After -> MUST schedule 1000ms timer, NOT immediately send!
          onlineStateTracked =
            onlineStateTracked &&
            clearedOnOff &&
            noExtraClear &&
            attempts === attemptsOfflineBefore &&
            scheduledDelays[delaysBeforeOnline] === 1_000
        } else {
          onlineStateTracked = onlineStateTracked && clearedOnOff && noExtraClear
        }
        await vi.advanceTimersByTimeAsync(10_000)
        observe('reach', 'offline-paused-online-resumed')
        onlineStateTracked = onlineStateTracked && stayedPausedOffline && queue.isOnline === true
      } else {
        for (let step = 0; step < 6; step++) {
          await vi.advanceTimersByTimeAsync(2_500)
        }
      }

      const postOnlineFailures = h.goOfflineMidRetry ? h.failureCount - 1 : h.failureCount
      const willExhaust = postOnlineFailures >= h.retryMaxAttempts
      if (willExhaust) observe('reach', 'retry-exhausted-preserved')
      else observe('reach', 'retry-recovered')

      let eventsPreservedOnPause = true
      if (willExhaust) {
        const pauseErr = errors.find((e) => e.code === 'retry_exhausted_paused')
        const expectedStatus =
          h.retryAfterMode === 'header' ? 429 : h.retryAfterMode === 'ms' ? 503 : undefined
        const expectedAttempts = h.goOfflineMidRetry ? h.retryMaxAttempts + 1 : h.retryMaxAttempts
        eventsPreservedOnPause =
          queue.isRetryPaused === true &&
          attempts === expectedAttempts &&
          queue.size === 3 &&
          mem.getItem('ratata:pk_retry:queue') !== null &&
          pauseErr !== undefined &&
          pauseErr.message.length > 0 &&
          pauseErr.status === expectedStatus
        const beforePausedFlush = attempts
        await queue.flush()
        eventsPreservedOnPause = eventsPreservedOnPause && attempts === beforePausedFlush
        if (h.triggerIgnoreBackoff) {
          observe('reach', 'ignore-backoff-unpaused')
          for (let step = 0; step < 8 && queue.size > 0; step++) {
            await queue.flush({ ignoreBackoff: true })
          }
          eventsPreservedOnPause = eventsPreservedOnPause && queue.isRetryPaused === false
        } else {
          queue.setOnline(false)
          queue.setOnline(true)
          for (let step = 0; step < 8 && queue.size > 0; step++) {
            await vi.advanceTimersByTimeAsync(2_500)
            if (queue.isRetryPaused) await queue.flush({ ignoreBackoff: true })
          }
        }
      } else {
        for (let step = 0; step < 8 && queue.size > 0; step++) {
          await vi.advanceTimersByTimeAsync(2_500)
        }
      }

      const firstBatch = observedBatches[0]!
      const lastBatch = observedBatches[observedBatches.length - 1]!
      const uuidAndTimestampImmutable =
        JSON.stringify(firstBatch.uuids) === JSON.stringify(lastBatch.uuids) &&
        JSON.stringify(firstBatch.timestamps) === JSON.stringify(lastBatch.timestamps)
      const sentAtRefreshedOnRetry =
        observedBatches.length < 2 || firstBatch.sentAt !== lastBatch.sentAt || h.triggerIgnoreBackoff

      const byteSizeZeroAtEnd = queue.byteSize === 0 && queue.size === 0
      // Empty queue setOnline(false) -> setOnline(true) must NOT trigger flush
      const attBeforeEmptyOnline = attempts
      queue.setOnline(false)
      queue.setOnline(true)
      const emptyOnlineNoop = attempts === attBeforeEmptyOnline

      queue.dispose()
      const attemptsBeforeDisposed = attempts
      queue.enqueue(makeEvent(555))
      const dispFlushP = queue.flush()
      await dispFlushP
      // Disposed queue setOnline(false)->setOnline(true) must NOT trigger flush
      queue.setOnline(false)
      queue.setOnline(true)
      const disposedFlushNoop =
        dispFlushP instanceof Promise && attempts === attemptsBeforeDisposed && emptyOnlineNoop

      // Dedicated edge-case micro-harness (gated on h.concurrentFlush, which is true on constructed #1)
      let delayAndClampContractOk = firstDelayMatches
      let inFlightEdgeCasesOk = !runawayDetected
      let retryPreservationFixesOk = true
      if (h.concurrentFlush) {
        const edgeDelays: number[] = []
        let edgeClears = 0
        const edgeClock = {
          now: () => baseClock.now(),
          setTimeout: (fn: () => void, ms: number) => {
            edgeDelays.push(ms)
            return baseClock.setTimeout(fn, ms)
          },
          clearTimeout: (handle: unknown) => {
            edgeClears += 1
            baseClock.clearTimeout(handle)
          },
        }
        let edgeStep = 0
        let edgeQ!: OfflineEventQueue
        edgeQ = new OfflineEventQueue({
          apiKey: 'pk_e',
          queueKey: 'ratata:pk_e:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || edgeStep >= 15) {
                runawayDetected = true
                edgeQ.dispose()
                return { ok: false, status: 500 }
              }
              edgeStep += 1
              if (edgeStep === 1) return { ok: false, status: 503, retryAfterMs: -50 }
              if (edgeStep === 2) return { ok: false, status: 503, retryAfterMs: 99_999 }
              if (edgeStep === 3) return { ok: false, status: 500 }
              if (edgeStep === 4) return { ok: false, status: 500 }
              if (edgeStep === 5) return { ok: false, status: 500 }
              if (edgeStep === 6) return { ok: false, status: 500 }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: edgeClock,
          rng: { nextFloat: () => 0.25, fillBytes: (b: Uint8Array) => b.fill(1) },
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 300,
          retryMaxDelayMs: 1_000,
          maxRetryAfterMs: 2_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0.5,
          online: true,
        })
        edgeQ.enqueue(makeEvent(601))
        await edgeQ.flush()
        const delayNegClamped = edgeDelays[0] === 0
        const clearsBeforeExact = edgeClears
        await edgeQ.flush()
        const exactNowFlushedAndCleared = edgeStep === 2 && edgeClears === clearsBeforeExact + 1 && edgeDelays[1] === 2_000
        // Fix #9 (I2-BUG-09): ignoreBackoff 500 failure at T+500ms MUST preserve remaining 1_500ms of active 2_000ms Retry-After!
        await vi.advanceTimersByTimeAsync(500)
        await edgeQ.flush({ ignoreBackoff: true })
        edgeQ.setOnline(false)
        const delaysBeforePreservedRa = edgeDelays.length
        edgeQ.setOnline(true)
        const preservedRetryAfterOnOnline = edgeDelays[delaysBeforePreservedRa] === 1_500
        edgeQ.setOnline(false)
        await vi.advanceTimersByTimeAsync(1_500)
        const delaysBeforeBoundaryOnline = edgeDelays.length
        edgeQ.setOnline(true)
        await Promise.resolve()
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(188)
        await vi.advanceTimersByTimeAsync(375)
        const backoffAfter3 =
          edgeDelays[2] === 1_500 &&
          preservedRetryAfterOnOnline &&
          edgeDelays[delaysBeforeBoundaryOnline] === 188 &&
          edgeDelays[delaysBeforeBoundaryOnline + 1] === 375 &&
          edgeDelays[delaysBeforeBoundaryOnline + 2] === 625
        const clearsBeforeDisp = edgeClears
        edgeQ.dispose()
        const dispClearedTimer = edgeClears === clearsBeforeDisp + 1
        delayAndClampContractOk =
          firstDelayMatches && delayNegClamped && exactNowFlushedAndCleared && backoffAfter3 && dispClearedTimer

        let offSent = 0
        let offTimers = 0
        const offClock = {
          now: () => baseClock.now(),
          setTimeout: (fn: () => void, ms: number) => {
            offTimers += 1
            return baseClock.setTimeout(fn, ms)
          },
          clearTimeout: (h2: unknown) => baseClock.clearTimeout(h2),
        }
        let offQ!: OfflineEventQueue
        offQ = new OfflineEventQueue({
          apiKey: 'pk_o',
          queueKey: 'ratata:pk_o:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || offSent >= 10) {
                runawayDetected = true
                offQ.dispose()
                return { ok: false, status: 500 }
              }
              offSent += 1
              return { ok: false, status: 429, headers: { 'retry-after': '10' } }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: offClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 30_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })
        offQ.enqueue(makeEvent(650))
        await offQ.flush()
        offQ.setOnline(false)
        const sentBeforeOffFlush = offSent
        await offQ.flush()
        const offlineFlushBlocked = offSent === sentBeforeOffFlush
        offQ.ackPendingEvents(offQ.peekPendingEvents().map((e) => e.entryId))
        const timersBeforeEmptyOn = offTimers
        offQ.setOnline(true)
        const emptyActiveRaNoTimer = offTimers === timersBeforeEmptyOn
        offQ.setOnline(false)
        offQ.enqueue(makeEvent(651))
        offQ.dispose()
        const timersBeforeDispOn = offTimers
        offQ.setOnline(true)
        const dispActiveRaNoTimer = offTimers === timersBeforeDispOn

        let chainCalls = 0
        let releaseFirst!: () => void
        const firstInFlight = new Promise<void>((r) => {
          releaseFirst = r
        })
        let chainQ!: OfflineEventQueue
        chainQ = new OfflineEventQueue({
          apiKey: 'pk_c',
          queueKey: 'ratata:pk_c:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || chainCalls >= 10) {
                runawayDetected = true
                chainQ.dispose()
                return { ok: false, status: 500 }
              }
              chainCalls += 1
              if (chainCalls === 1) {
                await firstInFlight
                return { ok: false, status: 503 }
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: edgeClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 5_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 5_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })
        chainQ.enqueue(makeEvent(701))
        const cp1 = chainQ.flush()
        const cp2 = chainQ.flush({ ignoreBackoff: true })
        releaseFirst()
        await Promise.all([cp1, cp2])
        const chainedIgnoreWorked = cp1 === cp2 && chainCalls === 2 && chainQ.size === 0
        chainQ.dispose()

        const noTimerOnInFlightStop = async (stopBy: 'offline' | 'dispose'): Promise<boolean> => {
          let scheduled = 0
          let rel!: () => void
          const gate = new Promise<void>((r) => {
            rel = r
          })
          let q!: OfflineEventQueue
          q = new OfflineEventQueue({
            apiKey: 'pk_s',
            queueKey: 'ratata:pk_s:queue',
            persistToStorage: false,
            storage,
            transport: {
              sendBatch: async (b) => {
                if (b.batch.length === 0) {
                  runawayDetected = true
                  q.dispose()
                  return { ok: false, status: 500 }
                }
                await gate
                return { ok: false, status: 503 }
              },
              evaluateFlags: async () => ({ ok: false }),
            },
            clock: {
              now: () => baseClock.now(),
              setTimeout: () => {
                scheduled += 1
                return 1
              },
              clearTimeout: () => {},
            },
            rng,
            maxBatchSize: 5,
            maxBatchBytes: 50_000,
            maxQueueEvents: 5,
            maxQueueBytes: 50_000,
            retryBaseDelayMs: 1_000,
            retryMaxDelayMs: 5_000,
            maxRetryAfterMs: 5_000,
            retryMaxAttempts: 5,
            retryJitterRatio: 0,
            online: true,
          })
          q.enqueue(makeEvent(801))
          const fp = q.flush()
          if (stopBy === 'offline') q.setOnline(false)
          else q.dispose()
          rel()
          await fp
          q.dispose()
          return scheduled === 0
        }
        inFlightEdgeCasesOk =
          !runawayDetected &&
          offlineFlushBlocked &&
          emptyActiveRaNoTimer &&
          dispActiveRaNoTimer &&
          chainedIgnoreWorked &&
          (await noTimerOnInFlightStop('offline')) &&
          (await noTimerOnInFlightStop('dispose'))

        // Fix #3 (timer leak in #scheduleRetry): active handle set spy must be empty after dispose()
        const activeHandles = new Set<unknown>()
        const leakClock = {
          now: () => baseClock.now(),
          setTimeout: (fn: () => void, ms: number) => {
            const hnd = baseClock.setTimeout(() => {
              activeHandles.delete(hnd)
              fn()
            }, ms)
            activeHandles.add(hnd)
            return hnd
          },
          clearTimeout: (hnd: unknown) => {
            activeHandles.delete(hnd)
            baseClock.clearTimeout(hnd)
          },
        }
        let relLeak!: () => void
        const leakGate = new Promise<void>((r) => {
          relLeak = r
        })
        let leakStep = 0
        let leakQ!: OfflineEventQueue
        leakQ = new OfflineEventQueue({
          apiKey: 'pk_lk',
          queueKey: 'ratata:pk_lk:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || leakStep >= 10) {
                leakQ.dispose()
                return { ok: false, status: 500 }
              }
              leakStep += 1
              if (leakStep === 1) return { ok: false, status: 429, headers: { 'Retry-After': '30' } }
              if (leakStep === 2) {
                await leakGate
                return { ok: false, status: 500 }
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: leakClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })
        leakQ.enqueue(makeEvent(810))
        await leakQ.flush() // sets Retry-After 30s
        const inFlightLeakP = leakQ.flush({ ignoreBackoff: true })
        leakQ.setOnline(false)
        leakQ.setOnline(true)
        relLeak()
        await inFlightLeakP // fails 500 -> arms 1 retry timer
        const handlesBeforeSuccess = activeHandles.size
        // Successful ignoreBackoff flush MUST clear pending retry timer inside #drainPass (kills M210)!
        await leakQ.flush({ ignoreBackoff: true })
        const handlesAfterSuccess = activeHandles.size
        const clearedOnSuccessFlush =
          handlesBeforeSuccess === 1 && handlesAfterSuccess === 0 && leakQ.size === 0
        leakQ.dispose()
        const noTimerLeakOk = clearedOnSuccessFlush && activeHandles.size === 0

        // Fix #6 (case-insensitive Retry-After) + Fix #7 (BUG-04, BUG-05, BUG-06)
        const ciDelays: number[] = []
        const ciClock = {
          now: () => baseClock.now(),
          setTimeout: (fn: () => void, ms: number) => {
            ciDelays.push(ms)
            return baseClock.setTimeout(fn, ms)
          },
          clearTimeout: (hnd: unknown) => baseClock.clearTimeout(hnd),
        }
        let ciCalls = 0
        let ciQ!: OfflineEventQueue
        ciQ = new OfflineEventQueue({
          apiKey: 'pk_ci',
          queueKey: 'ratata:pk_ci:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || ciCalls >= 10) {
                ciQ.dispose()
                return { ok: false, status: 500 }
              }
              ciCalls += 1
              if (ciCalls === 1) return { ok: false, status: 429, headers: { 'X-Custom': '99', 'Retry-After': '15' } }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: ciClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })
        ciQ.enqueue(makeEvent(820))
        await ciQ.flush()
        const caseInsensitiveRaOk = ciDelays[0] === 15_000
        ciQ.dispose()

        // BUG-05: retryMaxAttempts: 1 + 429 Retry-After: 60 -> paused -> advance 1s -> offline/online -> 0 immediate sends, delay === 59_000
        const b5Delays: number[] = []
        let b5Calls = 0
        let b5Q!: OfflineEventQueue
        b5Q = new OfflineEventQueue({
          apiKey: 'pk_b5',
          queueKey: 'ratata:pk_b5:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || b5Calls >= 10) {
                b5Q.dispose()
                return { ok: false, status: 500 }
              }
              b5Calls += 1
              if (b5Calls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '60' } }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => baseClock.now(),
            setTimeout: (fn, ms) => {
              b5Delays.push(ms)
              return baseClock.setTimeout(fn, ms)
            },
            clearTimeout: (hnd) => baseClock.clearTimeout(hnd),
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 120_000,
          retryMaxAttempts: 1,
          retryJitterRatio: 0,
          online: true,
        })
        b5Q.enqueue(makeEvent(830))
        await b5Q.flush() // pauses on attempt 1 with Retry-After: 60s
        await vi.advanceTimersByTimeAsync(1_000)
        b5Q.setOnline(false)
        b5Q.setOnline(true)
        const bug05Ok = b5Calls === 1 && b5Delays[0] === 59_000
        b5Q.dispose()

        // BUG-06: 429 Retry-After: 30 -> offline -> ack all (empty) -> advance 5s -> online (0 timers) -> advance 1s -> enqueue + flush -> 0 sends, timer 24_000, advance 24s -> delivered!
        const b6Delays: number[] = []
        let b6Calls = 0
        let b6Q!: OfflineEventQueue
        b6Q = new OfflineEventQueue({
          apiKey: 'pk_b6',
          queueKey: 'ratata:pk_b6:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || b6Calls >= 10) {
                b6Q.dispose()
                return { ok: false, status: 500 }
              }
              b6Calls += 1
              if (b6Calls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '30' } }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => baseClock.now(),
            setTimeout: (fn, ms) => {
              b6Delays.push(ms)
              return baseClock.setTimeout(fn, ms)
            },
            clearTimeout: (hnd) => baseClock.clearTimeout(hnd),
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 120_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })
        b6Q.enqueue(makeEvent(840))
        await b6Q.flush() // sets Retry-After 30s
        b6Q.setOnline(false)
        b6Q.ackPendingEvents(b6Q.peekPendingEvents().map((e) => e.entryId))
        await vi.advanceTimersByTimeAsync(5_000)
        const b6DelaysBeforeEmptyOn = b6Delays.length
        b6Q.setOnline(true)
        const b6EmptyNoTimer = b6Delays.length === b6DelaysBeforeEmptyOn
        await vi.advanceTimersByTimeAsync(1_000)
        b6Q.enqueue(makeEvent(841))
        await b6Q.flush()
        const b6Scheduled24 = b6Calls === 1 && b6Delays[b6DelaysBeforeEmptyOn] === 24_000
        await vi.advanceTimersByTimeAsync(24_000)
        const bug06Ok = b6EmptyNoTimer && b6Scheduled24 && b6Calls === 2 && b6Q.size === 0
        b6Q.dispose()

        // BUG-04: (a) direct setOnline(true) while already online & paused unpauses;
        // (b) bare flush() stays paused while flush(undefined, true) unpauses;
        // (c) on 429 Retry-After: 10 exhaustion, flush(undefined, true) unpauses without sending early, schedules 10_000ms timer, delivers after 10_000ms!
        const b4Delays: number[] = []
        let b4Calls = 0
        let b4Q!: OfflineEventQueue
        b4Q = new OfflineEventQueue({
          apiKey: 'pk_b4',
          queueKey: 'ratata:pk_b4:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || b4Calls >= 10) {
                b4Q.dispose()
                return { ok: false, status: 500 }
              }
              b4Calls += 1
              if (b4Calls === 1) return { ok: false, status: 500 }
              if (b4Calls === 2) return { ok: true, status: 202 }
              if (b4Calls === 3) return { ok: false, status: 500 }
              if (b4Calls === 4) return { ok: true, status: 202 }
              if (b4Calls === 5) return { ok: false, status: 429, headers: { 'Retry-After': '10' } }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => baseClock.now(),
            setTimeout: (fn, ms) => {
              b4Delays.push(ms)
              return baseClock.setTimeout(fn, ms)
            },
            clearTimeout: (hnd) => baseClock.clearTimeout(hnd),
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 1,
          retryJitterRatio: 0,
          online: true,
        })
        // (a) 500 exhaustion -> direct setOnline(true) while already online unpauses and delivers
        b4Q.enqueue(makeEvent(850))
        await b4Q.flush()
        const b4Paused1 = b4Q.isRetryPaused
        b4Q.setOnline(true)
        await Promise.resolve()
        await Promise.resolve()
        const b4DirectOnlineOk = b4Paused1 && !b4Q.isRetryPaused && b4Q.size === 0 && b4Calls === 2
        // (b) 500 exhaustion -> bare flush() stays paused; flush(undefined, true) unpauses and delivers
        b4Q.enqueue(makeEvent(851))
        await b4Q.flush()
        await b4Q.flush() // mode 0 -> stays paused
        const b4AutoStayedPaused = b4Q.isRetryPaused && b4Calls === 3
        await b4Q.flush(undefined, true) // mode 1 -> unpauses and sends
        const b4UnpauseOk = b4AutoStayedPaused && !b4Q.isRetryPaused && b4Q.size === 0 && b4Calls === 4
        // (c) 429 Retry-After: 10 exhaustion -> flush(undefined, true) unpauses, respects 10s Retry-After, delivers at +10s!
        b4Q.enqueue(makeEvent(852))
        await b4Q.flush()
        const b4DelaysBeforeMode1 = b4Delays.length
        await b4Q.flush(undefined, true)
        const b4Mode1RespectedRa = !b4Q.isRetryPaused && b4Calls === 5 && b4Delays[b4DelaysBeforeMode1] === 10_000
        await vi.advanceTimersByTimeAsync(10_000)
        const b4Mode1DeliveredAfterRa = b4Calls === 6 && b4Q.size === 0
        b4Q.dispose()

        // (d) In-flight exhaustion + concurrent flush(undefined, true) chains mode=1 unpause!
        let c1Calls = 0
        let relC1!: () => void
        const c1Gate = new Promise<void>((r) => {
          relC1 = r
        })
        let c1Q!: OfflineEventQueue
        c1Q = new OfflineEventQueue({
          apiKey: 'pk_c1',
          queueKey: 'ratata:pk_c1:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async (b) => {
              if (b.batch.length === 0 || c1Calls >= 10) {
                c1Q.dispose()
                return { ok: false, status: 500 }
              }
              c1Calls += 1
              if (c1Calls === 1) {
                await c1Gate
                return { ok: false, status: 500 }
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: edgeClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 1,
          retryJitterRatio: 0,
          online: true,
        })
        c1Q.enqueue(makeEvent(860))
        const c1p1 = c1Q.flush()
        const c1p2 = c1Q.flush(undefined, true)
        const c1p3 = c1Q.flush() // mode=0 after mode=1 MUST NOT downgrade #flushAgainMode!
        relC1()
        await Promise.all([c1p1, c1p2, c1p3])
        const b4ChainedMode1Ok = c1Calls === 2 && c1Q.size === 0 && !c1Q.isRetryPaused
        c1Q.dispose()

        // Fix #2 (I2-BUG-02): setOnline(false) -> setOnline(true) during in-flight failing send (retryMaxAttempts: 1) unpauses cleanly!
        let netSwitchCalls = 0
        let relNetSwitch!: () => void
        const netSwitchGate = new Promise<void>((r) => {
          relNetSwitch = r
        })
        const netSwitchQ = new OfflineEventQueue({
          apiKey: 'pk_ns2',
          queueKey: 'ratata:pk_ns2:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => {
              netSwitchCalls += 1
              if (netSwitchCalls === 1) {
                await netSwitchGate
                return { ok: false }
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: edgeClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 1,
          retryJitterRatio: 0,
          online: true,
        })
        netSwitchQ.enqueue(makeEvent(861))
        const nsP = netSwitchQ.flush()
        netSwitchQ.setOnline(false)
        netSwitchQ.setOnline(true)
        relNetSwitch()
        await nsP
        const setOnlineUnpauseInFlightOk =
          netSwitchCalls === 2 && netSwitchQ.size === 0 && !netSwitchQ.isRetryPaused
        netSwitchQ.dispose()

        // Fix #7 (I2-BUG-07): Backward NTP wall-clock jump (-2h) during active backoff / Retry-After
        let ntpNow = 1_700_000_000_000
        let ntpPendingCb: (() => void) | undefined
        const ntpDelays: number[] = []
        const ntpClock = {
          now: () => ntpNow,
          setTimeout: (fn: () => void, ms: number) => {
            ntpDelays.push(ms)
            ntpPendingCb = fn
            return ntpDelays.length
          },
          clearTimeout: () => {
            ntpPendingCb = undefined
          },
        }
        let ntpCalls = 0
        const ntpQ = new OfflineEventQueue({
          apiKey: 'pk_ntp',
          queueKey: 'ratata:pk_ntp:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => {
              ntpCalls += 1
              if (ntpCalls === 1) return { ok: false, status: 500 } // 1s backoff
              if (ntpCalls === 2) return { ok: false, status: 429, headers: { 'Retry-After': '30' } } // 30s RA
              if (ntpCalls === 3) return { ok: false, status: 500 } // after RA timer fires post-NTP jump -> 2s backoff (NOT 30s!)
              if (ntpCalls === 4) return { ok: false, status: 429, headers: { 'Retry-After': '30' } }
              if (ntpCalls === 5) return { ok: false, status: 500 }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: ntpClock,
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 10_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 10,
          retryJitterRatio: 0,
          online: true,
        })
        ntpQ.enqueue(makeEvent(862))
        await ntpQ.flush() // fail #1 -> delay 1_000
        ntpNow -= 7_200_000 // -2h NTP jump while OS timer counts 1s!
        const fireNtpTimer = async (): Promise<void> => {
          const cb = ntpPendingCb
          ntpPendingCb = undefined
          cb?.()
          await Promise.resolve()
          await Promise.resolve()
          await Promise.resolve()
        }
        await fireNtpTimer() // MUST retry immediately (#2 -> 429 Retry-After: 30s)
        const ntpTimerFiredImmediate = ntpCalls === 2 && ntpDelays[ntpDelays.length - 1] === 30_000
        ntpNow -= 7_200_000 // another -2h jump while 30s RA timer counts down!
        await fireNtpTimer() // MUST clear #retryAfterUntil and retry (#3 -> 500, backoff = 4_000ms NOT 30_000ms!)
        const ntpTimerClearedRa = ntpCalls === 3 && ntpDelays[ntpDelays.length - 1] === 4_000
        // Test 500 backoff + offline/online after -2h jump does NOT invent fake #retryAfterUntil!
        ntpQ.setOnline(false)
        ntpNow -= 7_200_000
        ntpQ.setOnline(true) // #retryAfterUntil was 0 -> retries immediately (#4 -> 429 Retry-After: 30s)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        const ntpNoFakeRa = ntpCalls === 4
        // Test 429 Retry-After: 30s + offline + -2h jump + online -> clamps to 30_000 (NOT 7_230_000!), then +5s -> 25_000!
        ntpQ.setOnline(false)
        ntpNow -= 7_200_000
        const dBeforeClamp = ntpDelays.length
        ntpQ.setOnline(true)
        await Promise.resolve()
        const ntpClamped30s = ntpDelays[dBeforeClamp] === 30_000
        ntpQ.setOnline(false)
        ntpNow += 5_000
        const dAfter5s = ntpDelays.length
        ntpQ.setOnline(true)
        await Promise.resolve()
        const ntpDecrementedTo25s = ntpDelays[dAfter5s] === 25_000
        // Also test retryAfter=5s -> ignoreBackoff 500 (delay 10s) -> offline/online -> -2s jump preserves 5s (#nextRetryAt < cap)!
        ntpQ.dispose()
        let ntp2Now = 20_000_000
        const ntp2Delays: number[] = []
        let ntp2Calls = 0
        const ntpQ2 = new OfflineEventQueue({
          apiKey: 'pk_ntp2',
          queueKey: 'ratata:pk_ntp2:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => {
              ntp2Calls += 1
              if (ntp2Calls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '5' } }
              return { ok: false, status: 500 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => ntp2Now,
            setTimeout: (_fn, ms) => {
              ntp2Delays.push(ms)
              return ntp2Delays.length
            },
            clearTimeout: () => {},
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 10_000,
          retryMaxDelayMs: 20_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 5,
          retryJitterRatio: 0,
          online: true,
        })
        ntpQ2.enqueue(makeEvent(863))
        await ntpQ2.flush() // RA 5s
        await ntpQ2.flush({ ignoreBackoff: true }) // 500 -> backoff 20s > RA 5s (#retrySpanMs=20s, #retryAfterSpanMs=5s)
        ntpQ2.setOnline(false)
        ntp2Now -= 2_000 // -2s jump MUST clamp to original 5s Retry-After span (NOT 7_000 or 20_000!)
        const d2Idx = ntp2Delays.length
        ntpQ2.setOnline(true)
        await Promise.resolve()
        ntpQ2.setOnline(false)
        ntp2Now += 2_000 // +2s forward shrinks remaining span to 3_000
        const d2FwdIdx = ntp2Delays.length
        ntpQ2.setOnline(true)
        await Promise.resolve()
        ntpQ2.setOnline(false)
        ntp2Now -= 7_200_000 // subsequent -2h jump MUST keep tightened 3_000 (never re-inflating to 5_000!)
        const d2BackIdx = ntp2Delays.length
        ntpQ2.setOnline(true)
        await Promise.resolve()
        const ntpMinPreservedOk =
          ntp2Delays[d2Idx] === 5_000 &&
          ntp2Delays[d2FwdIdx] === 3_000 &&
          ntp2Delays[d2BackIdx] === 3_000
        ntpQ2.dispose()
        // Exhausted retryMaxAttempts:1 + 429 Retry-After:60 + -2h NTP jump + setOnline(true) clamps to 60_000 (not 0 or 7_260_000!)
        let ntp3Now = 1_700_000_000_000
        const ntp3Delays: number[] = []
        const ntpQ3 = new OfflineEventQueue({
          apiKey: 'pk_ntp3',
          queueKey: 'ratata:pk_ntp3:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => ({ ok: false, status: 429, headers: { 'Retry-After': '60' } }),
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => ntp3Now,
            setTimeout: (_fn, ms) => {
              ntp3Delays.push(ms)
              return ntp3Delays.length
            },
            clearTimeout: () => {},
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 5_000,
          maxRetryAfterMs: 120_000,
          retryMaxAttempts: 1,
          retryJitterRatio: 0,
          online: true,
        })
        ntpQ3.enqueue(makeEvent(865))
        await ntpQ3.flush() // exhausts with RA 60s
        ntp3Now -= 7_200_000
        ntpQ3.setOnline(true)
        await Promise.resolve()
        const ntpExhaustedClamped60s = ntp3Delays[0] === 60_000
        ntpQ3.dispose()

        // I3-BUG-01 (I3-ATK-01a/b/c):
        // (a) Expired Retry-After NEVER resurrects after in-flight -2h NTP jump (no ignoreBackoff!)
        let a1Now = 1_700_000_000_000
        const a1Delays: number[] = []
        let a1Calls = 0
        let relA1!: () => void
        const a1Gate = new Promise<void>((r) => {
          relA1 = r
        })
        const a1Q = new OfflineEventQueue({
          apiKey: 'pk_a1',
          queueKey: 'ratata:pk_a1:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => {
              a1Calls += 1
              if (a1Calls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '5' } }
              if (a1Calls === 2) {
                await a1Gate
                return { ok: false, status: 500 }
              }
              return { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => a1Now,
            setTimeout: (_fn, ms) => {
              a1Delays.push(ms)
              return a1Delays.length
            },
            clearTimeout: () => {},
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 10_000,
          maxRetryAfterMs: 60_000,
          retryMaxAttempts: 10,
          retryJitterRatio: 0,
          online: true,
        })
        a1Q.enqueue(makeEvent(870))
        await a1Q.flush() // 429 RA 5s
        a1Now += 1_000
        a1Q.setOnline(false)
        a1Now += 10_000 // RA expired 6s ago
        a1Q.setOnline(true) // starts sendBatch #2 immediately
        await Promise.resolve()
        a1Now -= 7_200_000 // -2h NTP jump while sendBatch #2 is in flight!
        relA1()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        const a1DelayAfterInFlightJump = a1Delays[a1Delays.length - 1]
        // Also verify pure 500 backoff #nextRetryAt clamps on -2h jump and unblocks after +1_500ms forward!
        a1Now -= 7_200_000
        await a1Q.flush() // clamps #nextRetryAt to a1Now + 1_000 without sending
        const a1CallsBeforeFwd = a1Calls
        a1Now += 1_500
        await a1Q.flush() // now >= clamped #nextRetryAt -> sends #3 immediately!
        const i3Bug01aOk =
          a1DelayAfterInFlightJump === 1_000 &&
          a1CallsBeforeFwd === 2 &&
          a1Calls === 3 &&
          a1Q.size === 0
        a1Q.dispose()

        // (b) Active 30s Retry-After + ignoreBackoff + in-flight +10s forward advance (shrinks to 19_500ms, killing M212!)
        //     then in-flight -25d jump (-2_160_000_000ms) stays clamped at 19_500ms (0 overflow!)
        // (c) Clock oscillation stress (-3h..+2h) never inflates delay above maxRetryAfterMs!
        let b1Now = 1_700_000_000_000
        const b1Delays: number[] = []
        let b1Calls = 0
        let relB1Fwd!: () => void
        const b1FwdGate = new Promise<void>((r) => {
          relB1Fwd = r
        })
        let relB1Back!: () => void
        const b1BackGate = new Promise<void>((r) => {
          relB1Back = r
        })
        const b1Q = new OfflineEventQueue({
          apiKey: 'pk_b1',
          queueKey: 'ratata:pk_b1:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => {
              b1Calls += 1
              if (b1Calls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '30' } }
              if (b1Calls === 2) {
                await b1FwdGate
                return { ok: false, status: 500 }
              }
              if (b1Calls === 3) {
                await b1BackGate
                return { ok: false, status: 500 }
              }
              return { ok: false, status: 500 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => b1Now,
            setTimeout: (_fn, ms) => {
              b1Delays.push(ms)
              return b1Delays.length
            },
            clearTimeout: () => {},
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: 1_000,
          retryMaxDelayMs: 10_000,
          maxRetryAfterMs: 30_000,
          retryMaxAttempts: 20,
          retryJitterRatio: 0,
          online: true,
        })
        b1Q.enqueue(makeEvent(871))
        await b1Q.flush() // RA 30s
        b1Now += 500
        const pB1Fwd = b1Q.flush({ ignoreBackoff: true })
        b1Now += 10_000 // +10s elapses while sendBatch #2 is in-flight!
        relB1Fwd()
        await pB1Fwd
        const b1InFlightFwdShrank = b1Delays[b1Delays.length - 1] === 19_500
        const pB1Back = b1Q.flush({ ignoreBackoff: true })
        b1Now -= 2_160_000_000 // -25d cold-boot RTC jump while sendBatch #3 is in-flight!
        relB1Back()
        await pB1Back
        const b1InFlightClamped = b1Delays[b1Delays.length - 1] === 19_500
        b1Q.setOnline(false)
        b1Now += 500
        const b1AfterJumpIdx = b1Delays.length
        b1Q.setOnline(true)
        await Promise.resolve()
        const b1AfterJumpDecr = b1Delays[b1AfterJumpIdx] === 19_000
        const oscJumps = [-10_800_000, 1_000, -3_600_000, 5_000, -7_200_000, 7_200_000]
        for (const jump of oscJumps) {
          b1Now += jump
          await b1Q.flush({ ignoreBackoff: true })
        }
        const i3Bug01bcOk =
          b1InFlightFwdShrank &&
          b1InFlightClamped &&
          b1AfterJumpDecr &&
          b1Delays.every((d) => Number.isFinite(d) && d >= 0 && d <= 30_000)
        b1Q.dispose()

        const backwardNtpOk =
          ntpTimerFiredImmediate &&
          ntpTimerClearedRa &&
          ntpNoFakeRa &&
          ntpClamped30s &&
          ntpDecrementedTo25s &&
          ntpMinPreservedOk &&
          ntpExhaustedClamped60s &&
          i3Bug01aOk &&
          i3Bug01bcOk

        // I3-BUG-02: Disposed queue's in-flight sendBatch settling (200/400/500) NEVER clobbers Gen 2 storage, emits 0 errors, arms 0 timers;
        // and direct enqueue()/ackPendingEvents() after dispose() performs 0 storage writes!
        const checkDisposedInFlight = async (
          settleRes: TransportBatchResult,
          maxAttempts: number,
        ): Promise<boolean> => {
          const sharedMem = new MemoryStorageAdapter()
          let stgWrites = 0
          const sharedStg = new SafeStorage({
            getItem: (k) => sharedMem.getItem(k),
            setItem: (k, v) => {
              stgWrites += 1
              sharedMem.setItem(k, v)
            },
            removeItem: (k) => {
              stgWrites += 1
              sharedMem.removeItem(k)
            },
          })
          const gen1Errs: RatataSdkError[] = []
          let gen1Timers = 0
          let relGen1!: () => void
          const gen1Gate = new Promise<void>((r) => {
            relGen1 = r
          })
          const gen1Q = new OfflineEventQueue({
            apiKey: 'pk_disp_sh',
            queueKey: 'ratata:pk_disp_sh:queue',
            persistToStorage: true,
            storage: sharedStg,
            transport: {
              sendBatch: async () => {
                await gen1Gate
                return settleRes
              },
              evaluateFlags: async () => ({ ok: false }),
            },
            clock: {
              now: () => baseClock.now(),
              setTimeout: () => {
                gen1Timers += 1
                return gen1Timers
              },
              clearTimeout: () => {},
            },
            rng,
            maxBatchSize: 5,
            maxBatchBytes: 50_000,
            maxQueueEvents: 10,
            maxQueueBytes: 50_000,
            retryBaseDelayMs: 1_000,
            retryMaxDelayMs: 5_000,
            maxRetryAfterMs: 30_000,
            retryMaxAttempts: maxAttempts,
            retryJitterRatio: 0,
            online: true,
            onError: (e) => gen1Errs.push(e),
          })
          gen1Q.enqueue(makeEvent(880))
          const pGen1 = gen1Q.flush()
          gen1Q.dispose()

          // Gen 2 hydrates persisted [ev880] and captures ev881, ev882
          const gen2Q = new OfflineEventQueue({
            apiKey: 'pk_disp_sh',
            queueKey: 'ratata:pk_disp_sh:queue',
            persistToStorage: true,
            storage: sharedStg,
            transport: {
              sendBatch: async () => ({ ok: true, status: 202 }),
              evaluateFlags: async () => ({ ok: false }),
            },
            clock: edgeClock,
            rng,
            maxBatchSize: 5,
            maxBatchBytes: 50_000,
            maxQueueEvents: 10,
            maxQueueBytes: 50_000,
            retryBaseDelayMs: 1_000,
            retryMaxDelayMs: 5_000,
            maxRetryAfterMs: 30_000,
            retryMaxAttempts: 3,
            retryJitterRatio: 0,
            online: false,
          })
          gen2Q.mergeHydratedEvents(parsePersistedQueue(sharedMem.getItem('ratata:pk_disp_sh:queue')))
          gen2Q.enqueue(makeEvent(881))
          gen2Q.enqueue(makeEvent(882))
          const writesBeforeSettle = stgWrites
          relGen1()
          await pGen1
          // Direct enqueue / ack on disposed gen1Q MUST NOT write to storage either!
          gen1Q.enqueue(makeEvent(883))
          gen1Q.ackPendingEvents([1])
          const persistedAfter = parsePersistedQueue(sharedMem.getItem('ratata:pk_disp_sh:queue'))
          gen2Q.dispose()
          return (
            stgWrites === writesBeforeSettle &&
            persistedAfter.length === 3 &&
            gen1Errs.length === 0 &&
            gen1Timers === 0
          )
        }
        const i3Bug02Ok =
          (await checkDisposedInFlight({ ok: true, status: 200 }, 3)) &&
          (await checkDisposedInFlight({ ok: false, status: 400 }, 3)) &&
          (await checkDisposedInFlight({ ok: false, status: 500 }, 1))

        // I3-BUG-04: permanent_drop (400 & single-event 413) preserves active Retry-After on subsequent normal flush(),
        // while success (200) clears active Retry-After!
        const checkPermDropPreservesRa = async (dropStatus: 400 | 413): Promise<boolean> => {
          let pdNow = 1_700_000_000_000
          const pdDelays: number[] = []
          let pdCalls = 0
          const pdQ = new OfflineEventQueue({
            apiKey: 'pk_pd',
            queueKey: 'ratata:pk_pd:queue',
            persistToStorage: false,
            storage,
            transport: {
              sendBatch: async () => {
                pdCalls += 1
                if (pdCalls === 1) return { ok: false, status: 429, headers: { 'Retry-After': '60' } }
                if (pdCalls === 2) return { ok: false, status: dropStatus }
                return { ok: true, status: 202 }
              },
              evaluateFlags: async () => ({ ok: false }),
            },
            clock: {
              now: () => pdNow,
              setTimeout: (_fn, ms) => {
                pdDelays.push(ms)
                return pdDelays.length
              },
              clearTimeout: () => {},
            },
            rng,
            maxBatchSize: 5,
            maxBatchBytes: 50_000,
            maxQueueEvents: 5,
            maxQueueBytes: 50_000,
            retryBaseDelayMs: 1_000,
            retryMaxDelayMs: 5_000,
            maxRetryAfterMs: 120_000,
            retryMaxAttempts: 5,
            retryJitterRatio: 0,
            online: true,
          })
          pdQ.enqueue(makeEvent(890))
          await pdQ.flush() // 429 RA 60s
          pdNow += 2_000
          await pdQ.flush({ ignoreBackoff: true }) // 400 or single-event 413 -> permanent_drop
          pdNow += 1_000
          pdQ.enqueue(makeEvent(891))
          const delaysBeforeNorm = pdDelays.length
          await pdQ.flush() // normal flush at T+3s -> MUST respect 57s remaining Retry-After!
          const preservedAfterDrop =
            pdCalls === 2 && pdQ.size === 1 && pdDelays[delaysBeforeNorm] === 57_000
          // Now succeed via ignoreBackoff -> MUST clear active Retry-After so next normal flush sends immediately!
          await pdQ.flush({ ignoreBackoff: true })
          pdQ.enqueue(makeEvent(892))
          await pdQ.flush()
          const clearedAfterSuccess = pdCalls === 4 && pdQ.size === 0
          pdQ.dispose()
          return preservedAfterDrop && clearedAfterSuccess
        }
        const i3Bug04Ok =
          (await checkPermDropPreservesRa(400)) && (await checkPermDropPreservesRa(413))

        // Fix #8 (I2-BUG-08): non-finite result.retryAfterMs and queue maxRetryAfterMs fallback cleanly
        const nfDelays: number[] = []
        let nfStep = 0
        const nfQ = new OfflineEventQueue({
          apiKey: 'pk_nf',
          queueKey: 'ratata:pk_nf:queue',
          persistToStorage: false,
          storage,
          transport: {
            sendBatch: async () => {
              nfStep += 1
              if (nfStep === 1) {
                return { ok: false, status: 429, retryAfterMs: Number.NaN, headers: { 'Retry-After': '10' } }
              }
              if (nfStep === 2) {
                return { ok: false, status: 429, retryAfterMs: Number.POSITIVE_INFINITY }
              }
              return { ok: false, status: 429, retryAfterMs: 500_000 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          clock: {
            now: () => baseClock.now(),
            setTimeout: (_fn, ms) => {
              nfDelays.push(ms)
              return nfDelays.length
            },
            clearTimeout: () => {},
          },
          rng,
          maxBatchSize: 5,
          maxBatchBytes: 50_000,
          maxQueueEvents: 5,
          maxQueueBytes: 50_000,
          retryBaseDelayMs: Number.NaN,
          retryMaxDelayMs: Number.POSITIVE_INFINITY,
          maxRetryAfterMs: Number.NaN,
          retryMaxAttempts: 5,
          retryJitterRatio: Number.NaN,
          online: true,
        })
        nfQ.enqueue(makeEvent(864))
        await nfQ.flush() // NaN retryAfterMs -> falls back to header 10_000!
        await vi.advanceTimersByTimeAsync(10_000)
        await nfQ.flush() // Infinity retryAfterMs (no header) -> falls back to default backoff attempt 2 (1000*2*(1-0.25+0.5*0.25)=1750)!
        await nfQ.flush({ ignoreBackoff: true }) // 500_000 clamped to default maxRetryAfterMs=300_000!
        const nonFiniteQueueBoundsOk =
          nfDelays[0] === 10_000 && nfDelays[1] === 1_750 && nfDelays[2] === 300_000
        nfQ.dispose()

        // Wave 2: QueueCoreTuple[7] setOnline(true, false) restores online + clears retryPaused WITHOUT auto-flushing, whereas default setOnline(true) auto-flushes
        let noAutoSends = 0
        let failNoAuto = true
        const noAutoCore = createQueueCore(
          'pk_noauto',
          'ratata:pk_noauto:queue',
          false,
          () => {},
          () => {},
          {
            sendBatch: async () => {
              noAutoSends += 1
              return failNoAuto ? { ok: false, status: 503 } : { ok: true, status: 202 }
            },
            evaluateFlags: async () => ({ ok: false }),
          },
          baseClock,
          rng,
          5,
          50_000,
          10,
          50_000,
          100,
          1_000,
          10_000,
          1,
          0,
          true,
          false,
        )
        noAutoCore[1](makeEvent(870))
        await noAutoCore[6]() // 503 with retryMaxAttempts=1 -> retryPaused = true
        const pausedBeforeToggle = noAutoCore[10]() === true && noAutoSends === 1
        noAutoCore[7](false, false)
        const offlineAfterFalse = noAutoCore[11]() === false
        failNoAuto = false
        noAutoCore[7](true, false) // restore online WITHOUT auto-flush!
        await Promise.resolve()
        await Promise.resolve()
        const restoredNoAutoFlush =
          noAutoCore[11]() === true &&
          noAutoCore[10]() === false &&
          noAutoSends === 1 &&
          noAutoCore[0]() === 1
        await noAutoCore[6]() // explicit flush now drains cleanly
        const explicitFlushDrained = noAutoSends === 2 && noAutoCore[0]() === 0
        noAutoCore[7](false)
        noAutoCore[1](makeEvent(871))
        noAutoCore[7](true) // default autoFlush=true DOES auto-flush
        await Promise.resolve()
        await Promise.resolve()
        const defaultAutoFlushed = noAutoSends === 3 && noAutoCore[0]() === 0
        noAutoCore[8]()
        const setOnlineAutoFlagOk =
          pausedBeforeToggle &&
          offlineAfterFalse &&
          restoredNoAutoFlush &&
          explicitFlushDrained &&
          defaultAutoFlushed

        retryPreservationFixesOk =
          noTimerLeakOk &&
          caseInsensitiveRaOk &&
          bug05Ok &&
          bug06Ok &&
          b4DirectOnlineOk &&
          b4UnpauseOk &&
          b4Mode1RespectedRa &&
          b4Mode1DeliveredAfterRa &&
          b4ChainedMode1Ok &&
          setOnlineUnpauseInFlightOk &&
          backwardNtpOk &&
          i3Bug02Ok &&
          i3Bug04Ok &&
          nonFiniteQueueBoundsOk &&
          setOnlineAutoFlagOk
      }

      observe('result', {
        eventsPreservedOnPause,
        uuidAndTimestampImmutable,
        sentAtRefreshedOnRetry,
        finalDrained: queue.size === 1,
        hydrationOrder,
        hydrationDetailsOk,
        onlineStateTracked,
        delayAndClampContractOk,
        inFlightEdgeCasesOk,
        retryPreservationFixesOk,
        byteSizeZeroAtEnd,
        disposedFlushNoop,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      queue?.dispose()
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'queue retry and hydration', crash, undefined) ?? pass
    }
    return differs('result', 'queue retry and hydration', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects dropped events on retry exhaustion',
      law: 'queue retry and hydration',
      history: { constructed: 'retry-exhaustion-durable-and-ignore-backoff' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), eventsPreservedOnPause: false } }
            : o,
        ),
    },
  ],
})
