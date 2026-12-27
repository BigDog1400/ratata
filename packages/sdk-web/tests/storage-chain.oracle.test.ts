import fc from 'fast-check'
import { vi } from 'vitest'
import { differs, oracleProperty, pass, useOracleClock, type Observation } from '@tanstack/oracles'
import { FakeClock } from './test-helpers.js'
import { createStorageChain, DEFAULT_IDB_OPEN_TIMEOUT_MS } from '../src/storage-chain.js'
import { createIdbBackend } from '../src/idb-backend.js'
import type { AsyncKeyValueBackend, StorageTier, SyncStorageLike } from '../src/types.js'

const SPEC_IDB_OPEN_TIMEOUT_MS = 2_000

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

interface StorageHistory {
  readonly idbMode: 'ok' | 'missing' | 'open-fail' | 'hang' | 'write-fail' | 'sync-throw' | 'no-timeout'
  readonly lsMode: 'ok' | 'missing' | 'probe-fail' | 'write-fail'
  readonly earlySet: boolean
  readonly earlyRemove: boolean
  readonly usePrefixedKeys: boolean
  readonly postOps: ReadonlyArray<
    | { readonly op: 'set'; readonly k: string; readonly v: string }
    | { readonly op: 'remove'; readonly k: string }
  >
}

const storageHistoryArb: fc.Arbitrary<StorageHistory> = fc.record({
  idbMode: fc.constantFrom(
    'ok' as const,
    'missing' as const,
    'open-fail' as const,
    'hang' as const,
    'write-fail' as const,
    'sync-throw' as const,
    'no-timeout' as const,
  ),
  lsMode: fc.constantFrom('ok' as const, 'missing' as const, 'probe-fail' as const, 'write-fail' as const),
  earlySet: fc.boolean(),
  earlyRemove: fc.boolean(),
  usePrefixedKeys: fc.boolean(),
  postOps: fc.array(
    fc.oneof(
      fc.record({ op: fc.constant('set' as const), k: fc.constantFrom('k1', 'k2'), v: fc.constantFrom('v1', 'v2') }),
      fc.record({ op: fc.constant('remove' as const), k: fc.constantFrom('k1', 'k2') }),
    ),
    { minLength: 1, maxLength: 6 },
  ),
})

function makeFakeLs(
  initial: Map<string, string>,
  mode: StorageHistory['lsMode'],
  onMutate?: () => void,
  removedKeys?: string[],
): SyncStorageLike {
  let writes = 0
  return {
    get length() {
      return initial.size
    },
    key(index: number) {
      return [...initial.keys()][index] ?? null
    },
    getItem(k: string) {
      return initial.get(k) ?? null
    },
    setItem(k: string, v: string) {
      onMutate?.()
      writes++
      if (mode === 'probe-fail') throw { name: 'SecurityError' }
      if (mode === 'write-fail' && writes > 6) throw { name: 'QuotaExceededError' }
      initial.set(k, v)
    },
    removeItem(k: string) {
      onMutate?.()
      removedKeys?.push(k)
      initial.delete(k)
    },
  }
}

function makeFakeIdb(
  initial: Map<string, string>,
  mode: StorageHistory['idbMode'],
  throwOnClose = false,
): {
  backend: AsyncKeyValueBackend
  closed: () => boolean
  closeCalls: () => number
  rejectHangingOpen: () => void
} {
  let closes = 0
  let rejectOpen: ((err: unknown) => void) | undefined
  const backend: AsyncKeyValueBackend = {
    open() {
      if (mode === 'open-fail') return Promise.reject({ name: 'SecurityError' })
      if (mode === 'hang') {
        return new Promise<void>((_res, rej) => {
          rejectOpen = rej
        })
      }
      return Promise.resolve()
    },
    getAll() {
      return Promise.resolve([...initial.entries()])
    },
    setItem(k: string, v: string) {
      if (mode === 'sync-throw') throw new Error('sync_idb_put_failed')
      if (mode === 'write-fail') return Promise.reject({ name: 'QuotaExceededError' })
      initial.set(k, v)
      return Promise.resolve()
    },
    removeItem(k: string) {
      if (mode === 'sync-throw') throw new Error('sync_idb_del_failed')
      if (mode === 'write-fail') return Promise.reject({ name: 'QuotaExceededError' })
      initial.delete(k)
      return Promise.resolve()
    },
    close() {
      closes++
      if (throwOnClose) throw new Error('close_failed')
    },
  }
  return {
    backend,
    closed: () => closes > 0,
    closeCalls: () => closes,
    rejectHangingOpen: () => rejectOpen?.(new Error('late_open_failure')),
  }
}

oracleProperty({
  id: 'storage-chain-monotonic-demotion-and-idb-safety',
  owns: ['src/storage-chain.ts', 'src/idb-backend.ts'],
  law: {
    statement:
      'createStorageChain and createIdbBackend demote strictly monotonically IndexedDB -> localStorage -> memory across missing APIs, open timeout (2000ms), open/write rejections, and synchronous IDB throws; buffer pre-hydration writes and tombstones without clobbering or dropping concurrent updates during queue drain; preserve fresh IDB data on partial flush failure without pulling stale localStorage; isolate namespaces and normalize both prefixed and unprefixed keys; clean up timers and probe keys; and close late-opening IDB handles if close() raced open().',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/storage-chain.ts',
    limits: 'Uses FakeClock, virtualized useOracleClock for default clock check, and deterministic IDB/LS stubs.',
  },
  histories: {
    arbitrary: storageHistoryArb,
    runs: 12,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'stayed-idb',
      'demoted-idb-to-ls',
      'demoted-idb-to-mem',
      'demoted-ls-to-mem',
      'open-timeout-demotion',
      'sync-throw-demotion',
      'concurrent-q-drain',
      'fresh-idb-preserved-over-stale-ls',
      'idb-late-open-closed',
    ],
    constructed: [
      {
        name: 'idb-healthy-early-writes-and-prefixed-keys',
        enters: [
          'stayed-idb',
          'concurrent-q-drain',
          'fresh-idb-preserved-over-stale-ls',
          'idb-late-open-closed',
        ],
        build: () => ({
          idbMode: 'ok' as const,
          lsMode: 'ok' as const,
          earlySet: true,
          earlyRemove: true,
          usePrefixedKeys: true,
          postOps: [
            { op: 'set' as const, k: 'k1', v: 'v1' },
            { op: 'remove' as const, k: 'k1' },
            { op: 'set' as const, k: 'k1', v: 'v2' },
            { op: 'set' as const, k: 'k2', v: 'v2' },
          ],
        }),
      },
      {
        name: 'idb-hang-timeout-to-ls',
        enters: ['demoted-idb-to-ls', 'open-timeout-demotion'],
        build: () => ({
          idbMode: 'hang' as const,
          lsMode: 'ok' as const,
          earlySet: true,
          earlyRemove: true,
          usePrefixedKeys: false,
          postOps: [{ op: 'set' as const, k: 'k1', v: 'v1' }],
        }),
      },
      {
        name: 'idb-open-fail-ls-probe-fail-to-mem',
        enters: ['demoted-idb-to-mem'],
        build: () => ({
          idbMode: 'open-fail' as const,
          lsMode: 'probe-fail' as const,
          earlySet: true,
          earlyRemove: false,
          usePrefixedKeys: false,
          postOps: [{ op: 'set' as const, k: 'k1', v: 'v1' }],
        }),
      },
      {
        name: 'idb-sync-throw-to-ls-then-mem',
        enters: ['demoted-idb-to-ls', 'demoted-ls-to-mem', 'sync-throw-demotion'],
        build: () => ({
          idbMode: 'sync-throw' as const,
          lsMode: 'write-fail' as const,
          earlySet: false,
          earlyRemove: false,
          usePrefixedKeys: false,
          postOps: [
            { op: 'set' as const, k: 'k1', v: 'v1' },
            { op: 'set' as const, k: 'k2', v: 'v2' },
            { op: 'set' as const, k: 'k1', v: 'v2' },
            { op: 'set' as const, k: 'k2', v: 'v1' },
          ],
        }),
      },
      {
        name: 'idb-write-fail-ls-write-fail',
        enters: ['demoted-idb-to-ls', 'demoted-ls-to-mem'],
        build: () => ({
          idbMode: 'write-fail' as const,
          lsMode: 'write-fail' as const,
          earlySet: false,
          earlyRemove: false,
          usePrefixedKeys: false,
          postOps: [
            { op: 'set' as const, k: 'k1', v: 'v1' },
            { op: 'set' as const, k: 'k2', v: 'v2' },
            { op: 'set' as const, k: 'k1', v: 'v2' },
            { op: 'set' as const, k: 'k2', v: 'v1' },
          ],
        }),
      },
      {
        name: 'idb-missing-ls-missing',
        enters: ['demoted-idb-to-mem'],
        build: () => ({
          idbMode: 'missing' as const,
          lsMode: 'missing' as const,
          earlySet: false,
          earlyRemove: false,
          usePrefixedKeys: false,
          postOps: [{ op: 'set' as const, k: 'k1', v: 'v1' }],
        }),
      },
      {
        name: 'idb-no-timeout-zero',
        enters: ['stayed-idb'],
        build: () => ({
          idbMode: 'no-timeout' as const,
          lsMode: 'ok' as const,
          earlySet: false,
          earlyRemove: false,
          usePrefixedKeys: false,
          postOps: [{ op: 'set' as const, k: 'k1', v: 'v1' }],
        }),
      },
    ],
  },
  model: () => ({
    defaultTimeout: SPEC_IDB_OPEN_TIMEOUT_MS,
    rankOrderValid: true,
  }),
  driver: async (h, observe) => {
    try {
      const clock = new FakeClock(1_000)
      const ns = 'ratata:pk_1'
      const keyArg = (k: string): string => (h.usePrefixedKeys ? `${ns}:${k}` : k)
      const idbData = new Map<string, string>([
        ['other_ns:ignored', 'nope'],
        [`${ns}:pre_only`, 'idb_pre_val'],
        [`${ns}:early_key`, 'old_idb_val'],
        [`${ns}:tomb`, 'old_tomb'],
      ])
      const lsData = new Map<string, string>([
        ['other_ns:ignored', 'nope'],
        [`${ns}:pre_only`, 'ls_pre_val'],
        [`${ns}:ls_only`, 'stale_ls_only'],
        [`${ns}:early_key`, 'old_ls_val'],
        [`${ns}:tomb`, 'old_tomb'],
      ])

      const idbFake =
        h.idbMode === 'missing' ? null : makeFakeIdb(idbData, h.idbMode, h.idbMode === 'open-fail')
      let lsMutateCount = 0
      const lsRemovedKeys: string[] = []
      const lsFake =
        h.lsMode === 'missing'
          ? null
          : makeFakeLs(lsData, h.lsMode, () => lsMutateCount++, lsRemovedKeys)

      const timeoutMs = h.idbMode === 'no-timeout' ? 0 : SPEC_IDB_OPEN_TIMEOUT_MS
      const chain = createStorageChain(ns, idbFake?.backend ?? null, lsFake, clock, timeoutMs)
      const noTimeoutZeroTimersOk = h.idbMode !== 'no-timeout' || clock.pendingTimers() === 0
      const idbMissingNoRewriteOk =
        h.idbMode !== 'missing' || h.lsMode !== 'ok' || lsMutateCount === 2

      const tierHistory: StorageTier[] = [chain.tier]
      if (h.earlySet) chain.setItem(keyArg('early_key'), 'in_mem_early')
      if (h.earlyRemove) chain.removeItem(keyArg('tomb'))

      if (h.idbMode === 'hang') {
        clock.advance(SPEC_IDB_OPEN_TIMEOUT_MS - 1)
        const stillIdbBefore2000 = chain.tier === 'indexeddb'
        clock.advance(1)
        if (!stillIdbBefore2000) throw new Error('timeout_fired_early')
      }

      const readyP = chain.ready()
      const readyIsPromise = readyP instanceof Promise
      await readyP
      if (h.idbMode === 'hang') {
        // Late rejection of timed-out openP must NOT trigger unhandled rejection
        idbFake!.rejectHangingOpen()
        await Promise.resolve()
      }
      tierHistory.push(chain.tier)

      const timerClearedOk = clock.pendingTimers() === 0
      const probeCleanedOk = !lsData.has(`${ns}:_`)

      const idbLoaded =
        h.idbMode === 'ok' ||
        h.idbMode === 'no-timeout' ||
        h.idbMode === 'write-fail' ||
        h.idbMode === 'sync-throw'
      const lsLoaded = !idbLoaded && (h.lsMode === 'ok' || h.lsMode === 'write-fail')
      const expectedPreOnly = idbLoaded ? 'idb_pre_val' : lsLoaded ? 'ls_pre_val' : null
      const expectedLsOnly = lsLoaded ? 'stale_ls_only' : null
      const expectedEarlyKey = h.earlySet
        ? 'in_mem_early'
        : idbLoaded
          ? 'old_idb_val'
          : lsLoaded
            ? 'old_ls_val'
            : null
      const expectedTomb = h.earlyRemove ? null : idbLoaded || lsLoaded ? 'old_tomb' : null

      const hydratedValuesOk =
        chain.getItem('pre_only') === expectedPreOnly &&
        chain.getItem(`${ns}:pre_only`) === expectedPreOnly &&
        chain.getItem('ls_only') === expectedLsOnly &&
        chain.getItem('early_key') === expectedEarlyKey &&
        chain.getItem('tomb') === expectedTomb &&
        chain.getItem('ignored') === null &&
        chain.getItem('other_ns:ignored') === null &&
        (!(h.earlyRemove && chain.tier === 'localstorage') || !lsData.has(`${ns}:tomb`))

      const mirrorExpected = new Map<string, string>()
      for (const k of ['pre_only', 'ls_only', 'early_key', 'tomb']) {
        const cur = chain.getItem(k)
        if (cur !== null) mirrorExpected.set(k, cur)
      }

      let threw = false
      let memoryTierNoLsWriteOk = true
      try {
        for (const op of h.postOps) {
          const mutsBefore = lsMutateCount
          const tierBefore = chain.tier
          if (op.op === 'set') {
            chain.setItem(keyArg(op.k), op.v)
            mirrorExpected.set(op.k, op.v)
          } else {
            chain.removeItem(keyArg(op.k))
            mirrorExpected.delete(op.k)
          }
          if (tierBefore === 'memory' && lsMutateCount !== mutsBefore) memoryTierNoLsWriteOk = false
          await Promise.resolve()
          await Promise.resolve()
          tierHistory.push(chain.tier)
        }
      } catch {
        threw = true
      }

      let mirrorMatches = true
      for (const k of ['pre_only', 'ls_only', 'early_key', 'tomb', 'k1', 'k2']) {
        if (chain.getItem(k) !== (mirrorExpected.get(k) ?? null)) mirrorMatches = false
      }
      let backingStoreSynced = true
      if (chain.tier === 'indexeddb') {
        for (const [k, v] of mirrorExpected) {
          if (idbData.get(`${ns}:${k}`) !== v) backingStoreSynced = false
        }
        for (const k of ['k1', 'k2']) {
          if (!mirrorExpected.has(k) && idbData.has(`${ns}:${k}`)) backingStoreSynced = false
        }
      } else if (chain.tier === 'localstorage') {
        for (const [k, v] of mirrorExpected) {
          if (lsData.get(`${ns}:${k}`) !== v) backingStoreSynced = false
        }
        for (const k of ['k1', 'k2']) {
          if (!mirrorExpected.has(k) && lsData.has(`${ns}:${k}`)) backingStoreSynced = false
        }
      }
      chain.close()
      const idbClosedOnTear = idbFake === null || idbFake.closed()

      // CHAL1-MED-02a: Concurrent write AND tombstone to same keys during suspended while (q.size) drain
      let releaseFirstPut: (() => void) | undefined
      let releaseSecondPut: (() => void) | undefined
      const concIdbMap = new Map<string, string>()
      const concCalls: string[] = []
      const concBackend: AsyncKeyValueBackend = {
        open: () => Promise.resolve(),
        getAll: () => Promise.resolve([]),
        setItem(k, v) {
          concCalls.push(`set:${k}=${v}`)
          if (k === 'ns_c:a' && v === 'v1') {
            return new Promise<void>((res) => {
              releaseFirstPut = () => {
                concIdbMap.set(k, v)
                res()
              }
            })
          }
          if (k === 'ns_c:b' && v === 'v1') {
            return new Promise<void>((res) => {
              releaseSecondPut = () => {
                concIdbMap.set(k, v)
                res()
              }
            })
          }
          concIdbMap.set(k, v)
          return Promise.resolve()
        },
        removeItem(k) {
          concCalls.push(`del:${k}`)
          concIdbMap.delete(k)
          return Promise.resolve()
        },
        close: () => {},
      }
      const concChain = createStorageChain('ns_c', concBackend, null, new FakeClock(0))
      concChain.setItem('a', 'v1')
      concChain.setItem('b', 'v1')
      for (let i = 0; i < 4; i++) await Promise.resolve()
      // While 'a'='v1' is suspended mid-drain, overwrite 'a' -> 'v2' and tombstone 'b'!
      concChain.setItem('a', 'v2')
      concChain.removeItem('b')
      releaseFirstPut?.()
      for (let i = 0; i < 4; i++) await Promise.resolve()
      releaseSecondPut?.()
      await concChain.ready()
      const concDrainOk =
        concChain.tier === 'indexeddb' &&
        concChain.getItem('a') === 'v2' &&
        concChain.getItem('b') === null &&
        concIdbMap.get('ns_c:a') === 'v2' &&
        !concIdbMap.has('ns_c:b') &&
        concCalls.includes('set:ns_c:a=v2') &&
        concCalls.includes('del:ns_c:b')
      concChain.close()
      if (concDrainOk) observe('reach', 'concurrent-q-drain')

      // CHAL1-MED-02b: Partial IDB pre-hydration flush failure AFTER getAll() MUST NOT pull stale LS over fresh IDB!
      const freshIdbMap = new Map<string, string>([['ns_f:fresh', 'FRESH_IDB']])
      const staleLsMap = new Map<string, string>([
        ['ns_f:fresh', 'STALE_LS'],
        ['ns_f:stale_only', 'STALE_ONLY_LS'],
        ['ns_f:deleted_key', 'OLD_IN_LS'],
      ])
      const freshChain = createStorageChain(
        'ns_f',
        makeFakeIdb(freshIdbMap, 'write-fail').backend,
        makeFakeLs(staleLsMap, 'ok'),
        new FakeClock(0),
      )
      freshChain.setItem('trigger_fail', 'val')
      freshChain.removeItem('deleted_key')
      await freshChain.ready()
      const freshIdbPreservedOk =
        freshChain.tier === 'localstorage' &&
        freshChain.getItem('fresh') === 'FRESH_IDB' &&
        freshChain.getItem('stale_only') === null &&
        freshChain.getItem('trigger_fail') === 'val' &&
        freshChain.getItem('deleted_key') === null &&
        staleLsMap.get('ns_f:fresh') === 'FRESH_IDB' &&
        staleLsMap.get('ns_f:trigger_fail') === 'val' &&
        !staleLsMap.has('ns_f:deleted_key')
      freshChain.close()
      if (freshIdbPreservedOk) observe('reach', 'fresh-idb-preserved-over-stale-ls')

      // Re-set after removeItem clears del tombstone so fallback does NOT delete re-created key from LS
      const unsetDelLs = new Map<string, string>([['ns_re:k', 'old']])
      const unsetDelRemoved: string[] = []
      const unsetDelChain = createStorageChain(
        'ns_re',
        makeFakeIdb(new Map(), 'write-fail').backend,
        makeFakeLs(unsetDelLs, 'ok', undefined, unsetDelRemoved),
        new FakeClock(0),
      )
      await unsetDelChain.ready()
      unsetDelChain.removeItem('k')
      unsetDelChain.setItem('k', 'reborn')
      await Promise.resolve()
      await Promise.resolve()
      const rebornKeyOk =
        unsetDelChain.tier === 'localstorage' &&
        unsetDelChain.getItem('k') === 'reborn' &&
        unsetDelLs.get('ns_re:k') === 'reborn' &&
        !unsetDelRemoved.includes('ns_re:k')
      unsetDelChain.close()

      // Post-hydration removeItem followed by IDB write-fail migration deletes key from LS (kills M42 v===null -> false!)
      const rmMigLsMap = new Map<string, string>([['ns_rm:stale', 'OLD']])
      const rmMigRemoved: string[] = []
      let rmMigSetNull = false
      const rmMigLs: SyncStorageLike = {
        get length() {
          return rmMigLsMap.size
        },
        key: (i) => [...rmMigLsMap.keys()][i] ?? null,
        getItem: (k) => rmMigLsMap.get(k) ?? null,
        setItem(k, v) {
          if (v === null) rmMigSetNull = true
          rmMigLsMap.set(k, v)
        },
        removeItem(k) {
          rmMigRemoved.push(k)
          rmMigLsMap.delete(k)
        },
      }
      const rmMigChain = createStorageChain(
        'ns_rm',
        makeFakeIdb(new Map([['ns_rm:stale', 'OLD']]), 'write-fail').backend,
        rmMigLs,
        new FakeClock(0),
      )
      await rmMigChain.ready()
      rmMigChain.removeItem('stale')
      await Promise.resolve()
      await Promise.resolve()
      const rmMigOk =
        rmMigChain.tier === 'localstorage' &&
        !rmMigLsMap.has('ns_rm:stale') &&
        rmMigRemoved.includes('ns_rm:stale') &&
        !rmMigSetNull
      rmMigChain.close()

      // Concurrent double post-hydration IDB write failure -> idempotent fall() closes IDB ONCE & probes LS ONCE
      const dblIdb = makeFakeIdb(new Map(), 'write-fail')
      const dblLsMap = new Map<string, string>()
      const dblRemoved: string[] = []
      const dblChain = createStorageChain(
        'ns_dbl',
        dblIdb.backend,
        makeFakeLs(dblLsMap, 'ok', undefined, dblRemoved),
        new FakeClock(0),
      )
      await dblChain.ready()
      dblChain.setItem('a', '1')
      dblChain.setItem('b', '2')
      await Promise.resolve()
      await Promise.resolve()
      const dblOk =
        dblChain.tier === 'localstorage' &&
        dblIdb.closeCalls() === 1 &&
        dblRemoved.filter((k) => k === 'ns_dbl:_').length === 1 &&
        dblLsMap.get('ns_dbl:a') === '1' &&
        dblLsMap.get('ns_dbl:b') === '2'
      dblChain.close()

      // Quirky LS: key(0)===null, key(1)==='ns_q:ghost' (getItem->null), key(2)==='ns_q:real', OOB key(3)
      // Fallback from IDB open-fail must NOT store null for 'ns_q:ghost' into c (would trigger ls.removeItem('ns_q:ghost')!)
      const quirkyRemoved: string[] = []
      const quirkyLs: SyncStorageLike = {
        length: 3,
        key: (i) => (i === 0 ? null : i === 1 ? 'ns_q:ghost' : i === 2 ? 'ns_q:real' : 'ns_q:oob'),
        getItem: (k) => (k === null ? 'boom' : k === 'ns_q:real' ? 'ok' : k === 'ns_q:oob' ? 'bad_oob' : null),
        setItem: () => {},
        removeItem: (k) => {
          quirkyRemoved.push(k)
        },
      }
      const quirkyChain = createStorageChain(
        'ns_q',
        makeFakeIdb(new Map(), 'open-fail').backend,
        quirkyLs,
        new FakeClock(0),
      )
      await quirkyChain.ready()
      const quirkyOk =
        quirkyChain.tier === 'localstorage' &&
        quirkyChain.getItem('real') === 'ok' &&
        quirkyChain.getItem('ghost') === null &&
        quirkyChain.getItem('oob') === null &&
        !quirkyRemoved.includes('ns_q:ghost') &&
        rmMigOk
      quirkyChain.close()

      // Default clock & default timeoutMs (2000ms) tested deterministically with useOracleClock (ZERO real timers!)
      const clockGuard = useOracleClock({ maxTimers: 50 })
      let defClockOk = false
      try {
        const defChain = createStorageChain('ns_def', makeFakeIdb(new Map(), 'hang').backend, null)
        await vi.advanceTimersByTimeAsync(SPEC_IDB_OPEN_TIMEOUT_MS - 1)
        const tierBefore: StorageTier = defChain.tier
        await vi.advanceTimersByTimeAsync(1)
        await defChain.ready()
        const tierAfter: StorageTier = defChain.tier
        defClockOk = tierBefore === 'indexeddb' && tierAfter === 'memory'
        defChain.close()
      } finally {
        clockGuard.release()
      }

      // createIdbBackend direct checks: open/upgrade/getAll/setItem/removeItem/close + CHAL1-HIGH-02 (async rejection on sync throw) + CHAL1-LOW-01 (close during pending open)
      const idbBackendData = new Map<string, string>()
      const createdStores: string[] = []
      const txModes: string[] = []
      let rawDbClosed = false
      let throwTxSync = false
      const makeReq = <T>(
        run: (r: {
          result?: T
          error?: unknown
          onsuccess?: () => void
          onerror?: () => void
          onblocked?: () => void
          onupgradeneeded?: () => void
        }) => void,
      ) => {
        const req: {
          result?: T
          error?: unknown
          onsuccess?: () => void
          onerror?: () => void
          onblocked?: () => void
          onupgradeneeded?: () => void
        } = {}
        queueMicrotask(() => run(req))
        return req as unknown as IDBRequest<T>
      }
      const fakeDb = {
        createObjectStore: (s: string) => {
          createdStores.push(s)
        },
        transaction: (store: string, mode: string) => {
          if (throwTxSync) throw new Error('InvalidStateError')
          txModes.push(`${store}:${mode}`)
          return {
            objectStore: (os: string) => {
              if (os !== store) throw new Error('store_mismatch')
              return {
                getAllKeys: () =>
                  makeReq<string[]>((r) => {
                    r.result = [...idbBackendData.keys()]
                    r.onsuccess?.()
                  }),
                getAll: () =>
                  makeReq<string[]>((r) => {
                    r.result = [...idbBackendData.values()]
                    r.onsuccess?.()
                  }),
                put: (v: string, k: string) =>
                  makeReq<void>((r) => {
                    idbBackendData.set(k, v)
                    r.onsuccess?.()
                  }),
                delete: (k: string) =>
                  makeReq<void>((r) => {
                    idbBackendData.delete(k)
                    r.onsuccess?.()
                  }),
              }
            },
          }
        },
        close: () => {
          rawDbClosed = true
        },
      }
      const openNames: string[] = []
      let openVerSeen = 0
      const fakeFactory = {
        open: (name: string, ver: number) => {
          openNames.push(name)
          openVerSeen = ver
          return makeReq((r) => {
            r.result = fakeDb
            r.onupgradeneeded?.()
            r.onsuccess?.()
          }) as unknown as IDBOpenDBRequest
        },
      } as unknown as IDBFactory

      const idbBe = createIdbBackend(fakeFactory, 'ratata_db')
      // CHAL1-HIGH-02: setItem & removeItem BEFORE open() MUST return rejected Promises (never throw synchronously!)
      let preOpenSetRejected = false
      let preOpenRemRejected = false
      let preOpenSyncThrew = false
      try {
        await idbBe.setItem('pre', '1').catch(() => {
          preOpenSetRejected = true
        })
        await idbBe.removeItem('pre').catch(() => {
          preOpenRemRejected = true
        })
      } catch {
        preOpenSyncThrew = true
      }

      idbBe.close() // safe before open(), must NOT block subsequent open()!
      await idbBe.open()
      await idbBe.setItem('a', '1')
      await idbBe.setItem('b', '2')
      await idbBe.removeItem('a')
      const allIdb = await idbBe.getAll()

      // CHAL1-HIGH-02: real createIdbBackend paired with createStorageChain when db.transaction throws synchronously
      const realBeLsMap = new Map<string, string>()
      const realBeChain = createStorageChain(
        'ns_real_be',
        createIdbBackend(fakeFactory, 'ratata_db2'),
        makeFakeLs(realBeLsMap, 'ok'),
        new FakeClock(0),
      )
      // Pre-open write with real createIdbBackend must NOT throw (CHAL1-MED-01)!
      realBeChain.setItem('early', 'ok')
      await realBeChain.ready()
      throwTxSync = true
      let realSyncThrew = false
      try {
        realBeChain.setItem('after_close', 'v2')
      } catch {
        realSyncThrew = true
      }
      await Promise.resolve()
      await Promise.resolve()
      throwTxSync = false
      const realBeSyncFallbackOk =
        !realSyncThrew &&
        realBeChain.tier === 'localstorage' &&
        realBeLsMap.get('ns_real_be:after_close') === 'v2' &&
        realBeLsMap.get('ns_real_be:early') === 'ok'
      realBeChain.close()

      idbBe.close()

      // CHAL1-LOW-01: close() called WHILE open() is pending immediately closes late-opening DB handle!
      let lateDbClosed = false
      let triggerLateOpen!: () => void
      const lateFactory = {
        open: () => {
          const req: { result?: unknown; onsuccess?: () => void } = {}
          triggerLateOpen = () => {
            req.result = {
              close: () => {
                lateDbClosed = true
              },
            }
            req.onsuccess?.()
          }
          return req as unknown as IDBOpenDBRequest
        },
      } as unknown as IDBFactory
      const lateBe = createIdbBackend(lateFactory, 'late_db')
      const lateOpenP = lateBe.open()
      lateBe.close()
      triggerLateOpen()
      await lateOpenP
      let lateWriteRejected = false
      await lateBe.setItem('k', 'v').catch(() => {
        lateWriteRejected = true
      })
      const lateOpenCloseOk = lateDbClosed && lateWriteRejected
      if (lateOpenCloseOk) observe('reach', 'idb-late-open-closed')

      // Error & blocked rejection paths + custom store name
      const errFactory = {
        open: () =>
          makeReq((r) => {
            r.error = { name: 'SecurityError' }
            r.onerror?.()
          }) as unknown as IDBOpenDBRequest,
      } as unknown as IDBFactory
      const blkFactory = {
        open: () =>
          makeReq((r) => {
            r.onblocked?.()
          }) as unknown as IDBOpenDBRequest,
      } as unknown as IDBFactory
      let idbErrRejected = false
      try {
        await createIdbBackend(errFactory, 'db_e', 'custom_s').open()
      } catch (e) {
        idbErrRejected = (e as { name?: string })?.name === 'SecurityError'
      }
      let idbBlkRejected = false
      try {
        await createIdbBackend(blkFactory, 'db_b').open()
      } catch (e) {
        idbBlkRejected = (e as { name?: string })?.name === 'AbortError'
      }
      const idbBackendOk =
        !preOpenSyncThrew &&
        preOpenSetRejected &&
        preOpenRemRejected &&
        openNames[0] === 'ratata_db' &&
        openVerSeen === 1 &&
        createdStores[0] === 'kv' &&
        txModes.every((m) => m === 'kv:readwrite') &&
        allIdb.length === 1 &&
        allIdb[0]![0] === 'b' &&
        allIdb[0]![1] === '2' &&
        rawDbClosed &&
        realBeSyncFallbackOk &&
        lateOpenCloseOk &&
        idbErrRejected &&
        idbBlkRejected

      const rank: Record<StorageTier, number> = { indexeddb: 0, localstorage: 1, memory: 2 }
      let monotonic = true
      for (let i = 1; i < tierHistory.length; i++) {
        if (rank[tierHistory[i]!] < rank[tierHistory[i - 1]!]) monotonic = false
      }
      if (chain.tier === 'indexeddb') observe('reach', 'stayed-idb')
      if (tierHistory.includes('indexeddb') && tierHistory.includes('localstorage')) {
        observe('reach', 'demoted-idb-to-ls')
      }
      if (tierHistory[0] === 'indexeddb' && tierHistory[1] === 'memory') {
        observe('reach', 'demoted-idb-to-mem')
      }
      if (tierHistory[0] === 'memory' && h.idbMode === 'missing' && h.lsMode === 'missing') {
        observe('reach', 'demoted-idb-to-mem')
      }
      if (tierHistory.includes('localstorage') && tierHistory.includes('memory')) {
        observe('reach', 'demoted-ls-to-mem')
      }
      if (h.idbMode === 'hang' && chain.tier !== 'indexeddb') {
        observe('reach', 'open-timeout-demotion')
      }
      if (h.idbMode === 'sync-throw' && !threw && chain.tier !== 'indexeddb') {
        observe('reach', 'sync-throw-demotion')
      }

      // CHAL1-W2-LOW-01: close() during pending open/getAll/writes suppresses all subsequent IDB/LS writes & fallback
      let relOpen1!: () => void
      let closeGetAllCalls = 0
      let closeSetCalls = 0
      const closeLsMap = new Map<string, string>()
      const closeBe1: AsyncKeyValueBackend = {
        open: () => new Promise<void>((r) => { relOpen1 = r }),
        getAll: async () => { closeGetAllCalls++; return [] },
        setItem: async () => { closeSetCalls++ },
        removeItem: async () => { closeSetCalls++ },
        close: () => {},
      }
      const closeCh1 = createStorageChain('ns_cl1', closeBe1, makeFakeLs(closeLsMap, 'ok'), new FakeClock(0))
      closeCh1.close()
      closeCh1.setItem('after_close', 'v')
      relOpen1()
      await closeCh1.ready()

      let rejOpen2!: (e: Error) => void
      const closeLsMap2 = new Map<string, string>()
      const closeBe2: AsyncKeyValueBackend = {
        open: () => new Promise<void>((_r, j) => { rejOpen2 = j }),
        getAll: async () => [],
        setItem: async () => {},
        removeItem: async () => {},
        close: () => {},
      }
      const closeCh2 = createStorageChain('ns_cl2', closeBe2, makeFakeLs(closeLsMap2, 'ok'), new FakeClock(0))
      closeCh2.close()
      rejOpen2(new Error('open_failed_after_close'))
      await closeCh2.ready()

      let relGetAll3!: (rows: ReadonlyArray<readonly [string, string]>) => void
      let close3SetCalls = 0
      const closeBe3: AsyncKeyValueBackend = {
        open: async () => {},
        getAll: () => new Promise((r) => { relGetAll3 = r }),
        setItem: async () => { close3SetCalls++ },
        removeItem: async () => { close3SetCalls++ },
        close: () => {},
      }
      const closeCh3 = createStorageChain('ns_cl3', closeBe3, null, new FakeClock(0))
      closeCh3.setItem('queued_k', 'v')
      await Promise.resolve()
      await Promise.resolve()
      closeCh3.close()
      relGetAll3([['ns_cl3:old', '1']])
      await closeCh3.ready()

      // CHAL1-W2-LOW-02 & INFO-2: onblocked followed by late onsuccess closes leaked DB; existing objectStore skipped
      let lateBlkDbClosed = false
      let existingStoreCreateCalls = 0
      const blkLateFactory = {
        open() {
          const req: Record<string, unknown> = {}
          queueMicrotask(() => {
            const db = {
              objectStoreNames: { contains: () => true },
              createObjectStore: () => { existingStoreCreateCalls++; return {} },
              close: () => { lateBlkDbClosed = true },
            }
            req['result'] = db
            ;(req['onupgradeneeded'] as (() => void) | undefined)?.()
            ;(req['onblocked'] as (() => void) | undefined)?.()
            queueMicrotask(() => {
              ;(req['onsuccess'] as (() => void) | undefined)?.()
            })
          })
          return req as unknown as IDBOpenDBRequest
        },
      } as unknown as IDBFactory
      let blkLateRejected = false
      try {
        await createIdbBackend(blkLateFactory, 'db_blk_late').open()
      } catch (e) {
        blkLateRejected = (e as { name?: string })?.name === 'AbortError'
      }
      await Promise.resolve()
      await Promise.resolve()

      let relPut4!: () => void
      let close4SetCalls = 0
      const closeBe4: AsyncKeyValueBackend = {
        open: async () => {},
        getAll: async () => [],
        setItem: () => {
          close4SetCalls++
          return close4SetCalls === 1 ? new Promise<void>((r) => { relPut4 = r }) : Promise.resolve()
        },
        removeItem: async () => { close4SetCalls++ },
        close: () => {},
      }
      const closeCh4 = createStorageChain('ns_cl4', closeBe4, null, new FakeClock(0))
      closeCh4.setItem('q1', '1')
      closeCh4.setItem('q2', '2')
      for (let i = 0; i < 4; i++) await Promise.resolve()
      closeCh4.close()
      relPut4()
      await closeCh4.ready()

      let putErrRejected = false
      const putErrFactory = {
        open() {
          const req: Record<string, unknown> = {}
          queueMicrotask(() => {
            req['result'] = {
              objectStoreNames: { contains: () => true },
              transaction: () => ({
                objectStore: () => ({
                  put: () => {
                    const pr: Record<string, unknown> = {}
                    queueMicrotask(() => {
                      pr['error'] = new Error('put_err')
                      ;(pr['onerror'] as (() => void) | undefined)?.()
                    })
                    return pr
                  },
                }),
              }),
              close: () => {},
            }
            ;(req['onsuccess'] as (() => void) | undefined)?.()
          })
          return req as unknown as IDBOpenDBRequest
        },
      } as unknown as IDBFactory
      const putErrBe = createIdbBackend(putErrFactory, 'db_put_err')
      await putErrBe.open()
      try {
        await putErrBe.setItem('k', 'v')
      } catch (e) {
        putErrRejected = (e as Error)?.message === 'put_err'
      }
      putErrBe.close()

      const wave3CloseAndIdbOk =
        closeGetAllCalls === 0 &&
        closeSetCalls === 0 &&
        closeLsMap.size === 0 &&
        closeCh1.getItem('after_close') === null &&
        closeLsMap2.size === 0 &&
        closeCh2.tier === 'indexeddb' &&
        close3SetCalls === 0 &&
        closeCh3.getItem('old') === null &&
        close4SetCalls === 1 &&
        blkLateRejected &&
        lateBlkDbClosed &&
        existingStoreCreateCalls === 0 &&
        putErrRejected

      const subChecks = {
        readyIsPromise,
        noTimeoutZeroTimersOk,
        idbMissingNoRewriteOk,
        timerClearedOk,
        probeCleanedOk,
        hydratedValuesOk,
        memoryTierNoLsWriteOk,
        concDrainOk,
        freshIdbPreservedOk,
        rebornKeyOk,
        dblOk,
        quirkyOk,
        defClockOk,
        idbBackendOk,
        wave3CloseAndIdbOk,
      }
      const failedSubChecks = Object.entries(subChecks)
        .filter(([, ok]) => !ok)
        .map(([k]) => k)

      observe('result', {
        defaultTimeout: DEFAULT_IDB_OPEN_TIMEOUT_MS,
        monotonic,
        threw,
        mirrorMatches,
        backingStoreSynced,
        idbClosedOnTear,
        failedSubChecks,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'monotonic tier demotion', crash, undefined) ?? pass
    const actual = getObs(trace, 'result') as
      | {
          defaultTimeout: number
          monotonic: boolean
          threw: boolean
          mirrorMatches: boolean
          backingStoreSynced: boolean
          idbClosedOnTear: boolean
          failedSubChecks: string[]
        }
      | undefined
    if (!actual) return differs('result', 'storage chain result present', actual, expected) ?? pass
    if (!actual.monotonic) return differs('monotonic', 'monotonic tier demotion', actual.monotonic, true) ?? pass
    if (actual.threw) return differs('threw', 'storage chain never throws', actual.threw, false) ?? pass
    if (!actual.mirrorMatches) return differs('mirrorMatches', 'sync mirror consistency', actual.mirrorMatches, true) ?? pass
    if (!actual.backingStoreSynced || !actual.idbClosedOnTear || actual.failedSubChecks.length > 0) {
      return (
        differs(
          'storageInvariants',
          'storage chain invariants',
          {
            backingStoreSynced: actual.backingStoreSynced,
            idbClosedOnTear: actual.idbClosedOnTear,
            failedSubChecks: actual.failedSubChecks,
          },
          {
            backingStoreSynced: true,
            idbClosedOnTear: true,
            failedSubChecks: [],
          },
        ) ?? pass
      )
    }
    return (
      differs(
        'constants',
        'storage chain timeout & rank order',
        { defaultTimeout: actual.defaultTimeout, rankOrderValid: true },
        expected,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects non-monotonic tier flap',
      law: 'monotonic tier demotion',
      history: { constructed: 'idb-hang-timeout-to-ls' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), monotonic: false } }
            : o,
        ),
    },
  ],
})
