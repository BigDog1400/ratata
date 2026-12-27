import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import {
  createFakeAsyncStorage,
  createFakeExpoFs,
  createFakeMmkv,
  FakeClock,
  flushMicrotasks,
  getObs,
} from './test-helpers.js'
import {
  createReactNativeStorageChain,
  decodeStorageFileName,
  DEFAULT_STORAGE_DEBOUNCE_MS,
  encodeStorageFileName,
} from '../src/storage-chain.js'
import type { ReactNativeStorageTier } from '../src/types.js'

const pathKeyArb = fc.oneof(
  fc.string({ minLength: 0, maxLength: 64 }),
  fc.constantFrom(
    'ratata:rat_pk_123:state',
    '../../etc/passwd',
    'a\\b/c:d?e#f%20g_h',
    'emoji_\u{1f680}_日本語_é',
    'k_nested.json',
    '\u0080\u07ff\u0800\uffff\u{10000}\u{10ffff}',
  ),
)

oracleProperty({
  id: 'storage-filename-bijection-and-path-traversal-safety',
  owns: ['src/storage-chain.ts'],
  law: {
    statement:
      'encodeStorageFileName produces a path-traversal-safe filename matching /^k_[0-9A-Za-z_]*\\.json$/ with zero slashes, backslashes, or dot-dot segments, and decodeStorageFileName is its exact inverse while rejecting malformed names and invalid UTF-8 sequences.',
    authority: 'PROJECT.md Feature #21 & SCOPE.md',
    limits: 'Pure UTF-8 string bijection.',
  },
  histories: {
    arbitrary: fc.record({
      keyA: pathKeyArb,
      keyB: pathKeyArb,
      badName: fc.constantFrom(
        'nope.json',
        'k_abc.txt',
        'k_ab_2.json',
        'k_ab_zz.json',
        'k_ab_0z.json',
        'k_ab-cd.json',
        'k__80.json',
        'k__81_90_80_80.json',
        'k__c0_80.json',
        'k__c2.json',
        'k__c2_00.json',
        'k__e0_80.json',
        'k__e0_80_80.json',
        'k__e1_00_80.json',
        'k__e1_80_00.json',
        'k__ed_a0_80.json',
        'k__ed_bf_bf.json',
        'k__f0_80_80.json',
        'k__f0_80_80_80.json',
        'k__f1_00_80_80.json',
        'k__f1_80_00_80.json',
        'k__f1_80_80_00.json',
        'k__f4_90_80_80.json',
        'k__f5_80_80_80.json',
      ),
    }),
    runs: 35,
    fixedSeeds: [42, 99],
    bases: 1,
    states: ['unicode-key', 'traversal-key', 'malformed-rejected'],
    constructed: [
      {
        name: 'traversal-and-4byte-unicode',
        enters: ['unicode-key', 'traversal-key', 'malformed-rejected'],
        build: () => ({
          keyA: '../../etc/passwd',
          keyB: 'emoji_\u{1f680}_日本語_é',
          badName: 'k__ed_a0_80.json',
        }),
      },
      {
        name: 'invalid-utf8-overlong-rejected',
        enters: ['malformed-rejected'],
        build: () => ({
          keyA: '\u0080\u07ff\u0800\uffff\u{10000}\u{10ffff}',
          keyB: '09AZaz_:',
          badName: 'k__c0_80.json',
        }),
      },
    ],
  },
  model: (h) => ({
    safeNames: true,
    decA: h.keyA,
    decB: h.keyB,
    injective: true,
    badDecNull: true,
    utf8BoundariesOk: true,
  }),
  driver: (h, observe) => {
    try {
      const encA = encodeStorageFileName(h.keyA)
      const encB = encodeStorageFileName(h.keyB)
      const decA = decodeStorageFileName(encA)
      const decB = decodeStorageFileName(encB)
      const badDec = decodeStorageFileName(h.badName)
      if (h.keyA.includes('..') || h.keyA.includes('/') || h.keyB.includes('..')) {
        observe('reach', 'traversal-key')
      }
      if (/[^\x00-\x7f]/.test(h.keyA) || /[^\x00-\x7f]/.test(h.keyB)) {
        observe('reach', 'unicode-key')
      }
      observe('reach', 'malformed-rejected')
      const safeRe = /^k_[0-9A-Za-z_]*\.json$/
      const allBadRejected = [
        'nope.json',
        'k_abc.txt',
        'k_ab_2.json',
        'k_ab_zz.json',
        'k_ab_0z.json',
        'k_ab-cd.json',
        'k__80.json',
        'k__81_90_80_80.json',
        'k__c0_80.json',
        'k__c2.json',
        'k__c2_00.json',
        'k__e0_80.json',
        'k__e0_80_80.json',
        'k__e1_00_80.json',
        'k__e1_80_00.json',
        'k__ed_a0_80.json',
        'k__ed_bf_bf.json',
        'k__f0_80_80.json',
        'k__f0_80_80_80.json',
        'k__f1_00_80_80.json',
        'k__f1_80_00_80.json',
        'k__f1_80_80_00.json',
        'k__f4_90_80_80.json',
        'k__f5_80_80_80.json',
      ].every((b) => decodeStorageFileName(b) === null)
      const boundaryStr = '\x0009AZaz\u007f\u0080\u07ff\u0800\ud7ff\ue000\uffff\u{10000}\u{10ffff}'
      const utf8BoundariesOk =
        allBadRejected &&
        decodeStorageFileName('k__00.json') === '\x00' &&
        decodeStorageFileName(encodeStorageFileName(boundaryStr)) === boundaryStr &&
        encodeStorageFileName('09AZaz') === 'k_09AZaz.json'

      observe('result', {
        safeNames: safeRe.test(encA) && safeRe.test(encB),
        decA,
        decB,
        injective: h.keyA === h.keyB || encA !== encB,
        badDecNull: badDec === null,
        utf8BoundariesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'storage filename bijection invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'storage filename bijection invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects unsafe path traversal filename',
      law: 'storage filename bijection invariants',
      history: { constructed: 'traversal-and-4byte-unicode' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), safeNames: false } }
            : o,
        ),
    },
  ],
})

interface StorageChainHistory {
  readonly mmkvMode: 'ok' | 'missing' | 'probe-fail' | 'write-fail' | 'remove-method' | 'no-keys'
  readonly expoMode: 'ok' | 'missing' | 'no-dir' | 'mkdir-fail' | 'write-fail' | 'move-fail' | 'no-readdir'
  readonly asyncMode: 'ok' | 'missing' | 'probe-fail' | 'write-fail' | 'no-keys' | 'no-multiget'
  readonly debounceMs: number
  readonly earlyWrite: boolean
  readonly ops: ReadonlyArray<
    | { readonly op: 'set'; readonly k: string; readonly v: string }
    | { readonly op: 'remove'; readonly k: string }
  >
}

const storageChainHistoryArb: fc.Arbitrary<StorageChainHistory> = fc.record({
  mmkvMode: fc.constantFrom(
    'ok' as const,
    'missing' as const,
    'probe-fail' as const,
    'write-fail' as const,
    'remove-method' as const,
    'no-keys' as const,
  ),
  expoMode: fc.constantFrom(
    'ok' as const,
    'missing' as const,
    'no-dir' as const,
    'mkdir-fail' as const,
    'write-fail' as const,
    'move-fail' as const,
    'no-readdir' as const,
  ),
  asyncMode: fc.constantFrom(
    'ok' as const,
    'missing' as const,
    'probe-fail' as const,
    'write-fail' as const,
    'no-keys' as const,
    'no-multiget' as const,
  ),
  debounceMs: fc.constantFrom(0, DEFAULT_STORAGE_DEBOUNCE_MS),
  earlyWrite: fc.boolean(),
  ops: fc.array(
    fc.oneof(
      fc.record({ op: fc.constant('set' as const), k: fc.constantFrom('state', 'queue'), v: fc.constantFrom('v1', 'v2', 'v3') }),
      fc.record({ op: fc.constant('remove' as const), k: fc.constantFrom('state', 'queue') }),
    ),
    { minLength: 1, maxLength: 6 },
  ),
})

oracleProperty({
  id: 'four-tier-storage-chain-debounce-atomic-tmp-and-demotion',
  owns: ['src/storage-chain.ts'],
  law: {
    statement:
      'createReactNativeStorageChain selects mmkv -> expo-file-system -> async-storage -> memory; preserves hydrated pre-existing entries without clobbering early writes; cleans probe keys; debounces disk writes by debounceMs using injected Clock and coalesces per-key; performs atomic .tmp->target moves on expo-file-system; automatically demotes and migrates cached state on backend write errors; and flushPersistence() flushes immediately.',
    authority: 'PROJECT.md Feature #21 & SCOPE.md',
    limits: 'Uses injected FakeClock and deterministic backend mocks.',
  },
  histories: {
    arbitrary: storageChainHistoryArb,
    runs: 25,
    fixedSeeds: [42, 777],
    bases: 1,
    states: ['tier-mmkv', 'tier-expo-fs', 'tier-async-storage', 'tier-memory', 'demoted'],
    constructed: [
      {
        name: 'mmkv-write-fail-demotes-to-expo-atomic-tmp',
        enters: ['tier-expo-fs', 'demoted'],
        build: () => ({
          mmkvMode: 'write-fail' as const,
          expoMode: 'ok' as const,
          asyncMode: 'ok' as const,
          debounceMs: 100,
          earlyWrite: true,
          ops: [
            { op: 'set' as const, k: 'state', v: 'v1' },
            { op: 'set' as const, k: 'state', v: 'v2' },
            { op: 'set' as const, k: 'queue', v: 'v3' },
            { op: 'remove' as const, k: 'queue' },
          ],
        }),
      },
      {
        name: 'expo-move-fail-demotes-to-async-storage',
        enters: ['tier-async-storage', 'demoted'],
        build: () => ({
          mmkvMode: 'missing' as const,
          expoMode: 'move-fail' as const,
          asyncMode: 'no-multiget' as const,
          debounceMs: 100,
          earlyWrite: false,
          ops: [
            { op: 'set' as const, k: 'state', v: 'v1' },
            { op: 'set' as const, k: 'queue', v: 'v2' },
          ],
        }),
      },
      {
        name: 'async-write-fail-demotes-to-memory',
        enters: ['tier-memory', 'demoted'],
        build: () => ({
          mmkvMode: 'probe-fail' as const,
          expoMode: 'no-dir' as const,
          asyncMode: 'write-fail' as const,
          debounceMs: 0,
          earlyWrite: false,
          ops: [
            { op: 'set' as const, k: 'state', v: 'v1' },
            { op: 'set' as const, k: 'queue', v: 'v2' },
          ],
        }),
      },
      {
        name: 'mmkv-remove-method-and-no-keys-fallback',
        enters: ['tier-mmkv'],
        build: () => ({
          mmkvMode: 'remove-method' as const,
          expoMode: 'missing' as const,
          asyncMode: 'missing' as const,
          debounceMs: 100,
          earlyWrite: false,
          ops: [
            { op: 'set' as const, k: 'state', v: 'v1' },
            { op: 'remove' as const, k: 'state' },
          ],
        }),
      },
      {
        name: 'expo-no-readdir-and-async-no-keys',
        enters: ['tier-expo-fs'],
        build: () => ({
          mmkvMode: 'missing' as const,
          expoMode: 'no-readdir' as const,
          asyncMode: 'no-keys' as const,
          debounceMs: 100,
          earlyWrite: false,
          ops: [{ op: 'set' as const, k: 'queue', v: 'v1' }],
        }),
      },
    ],
  },
  model: (h) => {
    const map = new Map<string, string>()
    const mmkvInit =
      h.mmkvMode === 'ok' ||
      h.mmkvMode === 'remove-method' ||
      h.mmkvMode === 'write-fail' ||
      h.mmkvMode === 'no-keys'
    const expoInit =
      h.expoMode === 'ok' ||
      h.expoMode === 'write-fail' ||
      h.expoMode === 'move-fail' ||
      h.expoMode === 'no-readdir'
    const asyncInit =
      h.asyncMode === 'ok' ||
      h.asyncMode === 'no-multiget' ||
      h.asyncMode === 'write-fail' ||
      h.asyncMode === 'no-keys'
    if (mmkvInit || expoInit || asyncInit) {
      map.set('pre', 'hydrated_val')
      map.set('state', 'stale_disk_state')
    }
    if (h.earlyWrite) {
      map.set('state', 'early_val')
    }
    for (const op of h.ops) {
      if (op.op === 'set') map.set(op.k, op.v)
      else map.delete(op.k)
    }
    return {
      stateVal: map.get('state') ?? null,
      queueVal: map.get('queue') ?? null,
      preVal: map.get('pre') ?? null,
      afterCloseUnchanged: true,
      expoTmpMovesValid: true,
      backingConsistencyOk: true,
      failedEdges: [] as string[],
    }
  },
  driver: async (h, observe) => {
    try {
      const ns = 'ratata:pk'
      const preKey = `${ns}:pre`
      const stateKey = `${ns}:state`
      const preFile = `file:///app/docs/ratata_storage/${encodeStorageFileName(preKey)}`
      const stateFile = `file:///app/docs/ratata_storage/${encodeStorageFileName(stateKey)}`
      const clock = new FakeClock(1_000)

      const fakeMmkv =
        h.mmkvMode === 'missing'
          ? undefined
          : createFakeMmkv({
              initial: [
                [preKey, 'hydrated_val'],
                [stateKey, 'stale_disk_state'],
                ['other:ns:key', 'ignore'],
              ],
              failProbe: h.mmkvMode === 'probe-fail',
              failWriteAfter: h.mmkvMode === 'write-fail' ? 1 : undefined,
              useRemoveInsteadOfDelete: h.mmkvMode === 'remove-method',
              omitGetAllKeys: h.mmkvMode === 'no-keys',
            })

      const fakeExpo =
        h.expoMode === 'missing'
          ? undefined
          : createFakeExpoFs({
              documentDirectory: h.expoMode === 'no-dir' ? null : 'file:///app/docs/',
              cacheDirectory: h.expoMode === 'no-dir' ? null : 'file:///app/cache/',
              initialFiles: [
                [preFile, 'hydrated_val'],
                [stateFile, 'stale_disk_state'],
                ['file:///app/docs/ratata_storage/orphan.tmp', 'ignore'],
                [
                  `file:///app/docs/ratata_storage/${encodeStorageFileName('other:ns:k')}`,
                  'ignore_other',
                ],
              ],
              omitReadDirectory: h.expoMode === 'no-readdir',
              failMkdir: h.expoMode === 'mkdir-fail',
              failWriteAfter: h.expoMode === 'write-fail' ? 1 : undefined,
              failMoveAfter: h.expoMode === 'move-fail' ? 0 : undefined,
            })

      const fakeAsync =
        h.asyncMode === 'missing'
          ? undefined
          : createFakeAsyncStorage({
              initial: [
                [preKey, 'hydrated_val'],
                [stateKey, 'stale_disk_state'],
                ['other:ns:k', 'ignore'],
              ],
              failProbe: h.asyncMode === 'probe-fail',
              failWriteAfter: h.asyncMode === 'write-fail' ? 1 : undefined,
              omitGetAllKeys: h.asyncMode === 'no-keys',
              omitMultiGet: h.asyncMode === 'no-multiget',
            })

      // Compute expected reach from inputs so mutants cannot crash `enters` checks
      const mmkvOk = h.mmkvMode === 'ok' || h.mmkvMode === 'remove-method' || h.mmkvMode === 'no-keys'
      const mmkvInit = mmkvOk || h.mmkvMode === 'write-fail'
      const expoOk = h.expoMode === 'ok' || h.expoMode === 'no-readdir'
      const expoInit = expoOk || h.expoMode === 'write-fail' || h.expoMode === 'move-fail'
      const asyncOk = h.asyncMode === 'ok' || h.asyncMode === 'no-keys' || h.asyncMode === 'no-multiget'
      const asyncInit = asyncOk || h.asyncMode === 'write-fail'
      const expectedInitTier = mmkvInit ? 0 : expoInit ? 1 : asyncInit ? 2 : 3
      const hasSetOp = (() => {
        if (h.earlyWrite && h.debounceMs === 0) return true
        const finalOps = new Map<string, string | null>()
        if (h.earlyWrite) finalOps.set('state', 'early_val')
        for (const o of h.ops) finalOps.set(o.k, o.op === 'set' ? o.v : null)
        return [...finalOps.values()].some((v) => v !== null)
      })()
      const initWillFailWrite =
        hasSetOp &&
        ((expectedInitTier === 0 && h.mmkvMode === 'write-fail') ||
          (expectedInitTier === 1 && (h.expoMode === 'write-fail' || h.expoMode === 'move-fail')) ||
          (expectedInitTier === 2 && h.asyncMode === 'write-fail'))
      const expectedFinalTier = !initWillFailWrite
        ? expectedInitTier
        : expectedInitTier < 1 && expoOk
          ? 1
          : expectedInitTier < 2 && asyncOk
            ? 2
            : 3
      if (expectedFinalTier !== expectedInitTier) observe('reach', 'demoted')
      observe(
        'reach',
        expectedFinalTier === 0
          ? 'tier-mmkv'
          : expectedFinalTier === 1
            ? 'tier-expo-fs'
            : expectedFinalTier === 2
              ? 'tier-async-storage'
              : 'tier-memory',
      )

      const handle = createReactNativeStorageChain({
        namespace: ns,
        mmkv: fakeMmkv?.mmkv,
        expoFileSystem: fakeExpo?.fs,
        asyncStorage: fakeAsync?.asyncStorage,
        clock,
        debounceMs: h.debounceMs,
      })

      // Only do earlyWrite if ops won't immediately overwrite state; test earlyWrite precedence vs disk!
      if (h.earlyWrite) {
        handle.setItem(`${ns}:state`, 'early_val')
      }
      await handle.ready()
      const stateAfterReady = await Promise.resolve(handle.getItem('state'))
      const earlyWritePreserved = !h.earlyWrite || stateAfterReady === 'early_val'

      // Verify probe keys cleaned up from active backing store and other-namespace not hydrated
      const probeCleaned =
        (handle.tier !== 'mmkv' ||
          ![...fakeMmkv!.store.keys()].some((k) => k.endsWith('__probe__'))) &&
        (handle.tier !== 'expo-file-system' ||
          ![...fakeExpo!.files.keys()].some((u) => u.endsWith('__probe__.tmp'))) &&
        (handle.tier !== 'async-storage' ||
          ![...fakeAsync!.store.keys()].some((k) => k.endsWith('__probe__')))
      const otherNsIgnored = (await Promise.resolve(handle.getItem('other:ns:key'))) === null

      for (const op of h.ops) {
        if (op.op === 'set') handle.setItem(op.k, op.v)
        else handle.removeItem(op.k)
      }

      if (h.debounceMs > 0) {
        clock.advance(h.debounceMs)
        await flushMicrotasks(12)
      }
      await handle.flushPersistence()

      const finalTier: ReactNativeStorageTier = handle.tier
      const tierMatchesExpected =
        finalTier ===
        (['mmkv', 'expo-file-system', 'async-storage', 'memory'] as const)[expectedFinalTier]

      const stateVal = await Promise.resolve(handle.getItem('state'))
      const queueVal = await Promise.resolve(handle.getItem('queue'))
      const preVal = await Promise.resolve(handle.getItem('pre'))
      const expoTmpMovesValid =
        !fakeExpo || fakeExpo.moves.every((m) => m.from.endsWith('.tmp') && m.to.endsWith('.json'))

      // Verify backing store actually holds migrated/written state and removed keys are deleted!
      let backingMatches = true
      if (finalTier === 'mmkv' && fakeMmkv) {
        backingMatches =
          (stateVal === null
            ? !fakeMmkv.store.has(stateKey)
            : fakeMmkv.store.get(stateKey) === stateVal) &&
          (queueVal === null
            ? !fakeMmkv.store.has(`${ns}:queue`)
            : fakeMmkv.store.get(`${ns}:queue`) === queueVal)
      } else if (finalTier === 'expo-file-system' && fakeExpo) {
        const qFile = `file:///app/docs/ratata_storage/${encodeStorageFileName(`${ns}:queue`)}`
        backingMatches =
          (stateVal === null
            ? !fakeExpo.files.has(stateFile)
            : fakeExpo.files.get(stateFile) === stateVal) &&
          (queueVal === null ? !fakeExpo.files.has(qFile) : fakeExpo.files.get(qFile) === queueVal)
      } else if (finalTier === 'async-storage' && fakeAsync) {
        backingMatches =
          (stateVal === null
            ? !fakeAsync.store.has(stateKey)
            : fakeAsync.store.get(stateKey) === stateVal) &&
          (queueVal === null
            ? !fakeAsync.store.has(`${ns}:queue`)
            : fakeAsync.store.get(`${ns}:queue`) === queueVal)
      }

      handle.close()
      handle.setItem('state', 'ignored_after_close')
      const afterCloseVal = await Promise.resolve(handle.getItem('state'))
      const backingConsistencyOk =
        earlyWritePreserved && probeCleaned && otherNsIgnored && tierMatchesExpected && backingMatches

      // Exhaustive edge checks:
      // 1) Default resolveClock() with positive debounce + close()
      const defClockHandle = createReactNativeStorageChain({
        namespace: 'defclk',
        mmkv: createFakeMmkv().mmkv,
        debounceMs: 10,
      })
      await defClockHandle.ready()
      defClockHandle.setItem('k', 'v')
      defClockHandle.close()

      // 2) Debounce boundaries (50.9->50, -5/NaN/Infinity/'50'->100), single timer coalescing, removeItem scheduled flush, removeItem after close, clearDebounce on flush, dirty.clear (no duplicate writes on 2nd flush), no clearTimeout when no timer
      let clearCalls = 0
      const baseClock = new FakeClock(500)
      const spyClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => baseClock.setTimeout(fn, ms),
        clearTimeout: (id: unknown) => {
          clearCalls += 1
          baseClock.clearTimeout(id)
        },
      }
      const dMmkv = createFakeMmkv()
      const d50 = createReactNativeStorageChain({
        namespace: 'deb50',
        mmkv: dMmkv.mmkv,
        clock: spyClock,
        debounceMs: 50.9,
      })
      await d50.ready()
      // No timer yet: flushPersistence must NOT call clearTimeout
      await d50.flushPersistence()
      const noSpuriousClear = clearCalls === 0
      const w0 = dMmkv.writes
      d50.setItem('a', '1')
      d50.setItem('a', '2')
      const singleTimerScheduled = baseClock.pendingTimers() === 1
      baseClock.advance(49)
      const notAt49 = dMmkv.writes === w0
      baseClock.advance(1)
      await flushMicrotasks(4)
      const at50 = dMmkv.writes === w0 + 1 && dMmkv.store.get('deb50:a') === '2'
      // Second flushPersistence with empty dirty must NOT re-write!
      const writesAfterFlush1 = dMmkv.writes
      await d50.flushPersistence()
      const dirtyClearedNoDoubleWrite = dMmkv.writes === writesAfterFlush1
      // flushPersistence clears pending debounce timer immediately
      d50.setItem('c', '3')
      await d50.flushPersistence()
      const flushClearedTimer = baseClock.pendingTimers() === 0 && dMmkv.store.get('deb50:c') === '3'
      // removeItem triggers debounced flush cleanly
      d50.removeItem('a')
      baseClock.advance(50)
      await flushMicrotasks(4)
      const removeFlushedByTimer = !dMmkv.store.has('deb50:a')
      // close clears pending debounce timer + clears dirty + blocks further removeItem
      d50.setItem('b', 'pending_before_close')
      d50.close()
      const closeClearedTimer = baseClock.pendingTimers() === 0
      d50.removeItem('c')
      const removeAfterCloseIgnored = d50.getItem('c') === '3'
      await d50.flushPersistence()
      baseClock.advance(500)
      await flushMicrotasks(4)
      const closeNoWrite = !dMmkv.store.has('deb50:b')

      const checkDefault100 = async (badVal: unknown): Promise<boolean> => {
        const c = new FakeClock(0)
        const m = createFakeMmkv()
        const h1 = createReactNativeStorageChain({
          namespace: 'd100',
          mmkv: m.mmkv,
          clock: c,
          debounceMs: badVal as number,
        })
        await h1.ready()
        const wb = m.writes
        h1.setItem('x', '1')
        c.advance(99)
        const before = m.writes === wb
        c.advance(1)
        await flushMicrotasks(4)
        const after = m.writes === wb + 1
        h1.close()
        return before && after
      }
      const badDebounceOk =
        (await checkDefault100(-5)) &&
        (await checkDefault100(Number.NaN)) &&
        (await checkDefault100(Number.POSITIVE_INFINITY)) &&
        (await checkDefault100('50'))

      // 3) MMKV hydration edge: getAllKeys includes undefined-value key + foreign key + early-write key; assert foreign & early keys are NOT fetched via getString during ready(), and undefined key is NOT cached!
      const mmkvHydM = createFakeMmkv({
        initial: [
          ['mh:keep', 'from_disk'],
          ['mh:early', 'stale'],
          ['other:x', 'foreign'],
        ],
      })
      const mmkvReadKeys: string[] = []
      const mmkvHydWrap = {
        ...mmkvHydM.mmkv,
        getString: (k: string) => {
          mmkvReadKeys.push(k)
          return mmkvHydM.mmkv.getString(k)
        },
        getAllKeys: () => ['mh:keep', 'mh:early', 'mh:ghost_undef', 'mh:__p0__probe__', 'other:x'],
      }
      const hMh = createReactNativeStorageChain({
        namespace: 'mh',
        mmkv: mmkvHydWrap,
        clock: baseClock,
        debounceMs: 100,
      })
      await hMh.ready()
      const skippedForeignMmkv =
        !mmkvReadKeys.includes('other:x') && !mmkvReadKeys.includes('mh:__p0__probe__')
      hMh.setItem('early', 'wins')
      const timerScheduledOnDirty = baseClock.pendingTimers() === 1
      mmkvHydM.store.clear()
      mmkvHydM.store.set('mh:ghost_undef', 'late_populated')
      const mhHydrationOk =
        skippedForeignMmkv &&
        timerScheduledOnDirty &&
        hMh.getItem('keep') === 'from_disk' &&
        hMh.getItem('early') === 'wins' &&
        hMh.getItem('ghost_undef') === 'late_populated'
      hMh.close()

      // Ready with NO dirty items schedules 0 timers; MMKV on-demand read caches value
      const mmkvNoKeys = createFakeMmkv({
        initial: [['mnk:k1', 'cached_mmkv']],
        omitGetAllKeys: true,
      })
      const hMnk = createReactNativeStorageChain({
        namespace: 'mnk',
        mmkv: mmkvNoKeys.mmkv,
        clock: baseClock,
        debounceMs: 100,
      })
      await hMnk.ready()
      const noTimerWhenClean = baseClock.pendingTimers() === 0
      const mnkFirst = hMnk.getItem('k1')
      mmkvNoKeys.store.delete('mnk:k1')
      const mnkSecond = hMnk.getItem('k1')
      hMnk.close()

      // 4) ExpoFS: null dirs skips mkdir; debounceMs:100 gated flushPersistence awaits enqueueWrite; mid-getItem cache race
      let nullDirMkdirCalls = 0
      const nullDirExpo = {
        ...createFakeExpoFs({ documentDirectory: null, cacheDirectory: null }).fs,
        async makeDirectoryAsync() {
          nullDirMkdirCalls += 1
        },
      }
      const hNullDir = createReactNativeStorageChain({
        namespace: 'nd',
        expoFileSystem: nullDirExpo,
        clock: baseClock,
      })
      await hNullDir.ready()
      let emptyDirMkdirCalls = 0
      const emptyDirExpo = {
        ...createFakeExpoFs({ documentDirectory: '', cacheDirectory: '' }).fs,
        async makeDirectoryAsync() {
          emptyDirMkdirCalls += 1
        },
      }
      const hEmptyDir = createReactNativeStorageChain({
        namespace: 'ed',
        expoFileSystem: emptyDirExpo,
        clock: baseClock,
      })
      await hEmptyDir.ready()
      const nullDirSkippedMkdir =
        nullDirMkdirCalls === 0 &&
        hNullDir.tier === 'memory' &&
        emptyDirMkdirCalls === 0 &&
        hEmptyDir.tier === 'memory'
      hNullDir.close()
      hEmptyDir.close()

      let mkdirOpts: unknown
      const deleteOpts: unknown[] = []
      const baseExpo = createFakeExpoFs({
        documentDirectory: null,
        cacheDirectory: 'file:///cache///',
        omitReadDirectory: true,
      })
      const kDirectFile = `file:///cache/ratata_storage/${encodeStorageFileName('exp:d1')}`
      const kRaceFile = `file:///cache/ratata_storage/${encodeStorageFileName('exp:race')}`
      baseExpo.files.set(kDirectFile, 'direct_expo_val')
      baseExpo.files.set(kRaceFile, 'old_expo_race')
      let raceReadGate!: () => void
      let writeGate!: () => void
      let holdExpoWrite = false
      let expoWriteCompleted = false
      const spyExpo = {
        ...baseExpo.fs,
        async makeDirectoryAsync(uri: string, opts?: { readonly intermediates?: boolean }) {
          mkdirOpts = opts
          return baseExpo.fs.makeDirectoryAsync(uri, opts)
        },
        async readAsStringAsync(uri: string) {
          const val = await baseExpo.fs.readAsStringAsync(uri)
          if (uri === kRaceFile) {
            await new Promise<void>((res) => { raceReadGate = res })
          }
          return val
        },
        async writeAsStringAsync(uri: string, content: string) {
          if (holdExpoWrite) {
            await new Promise<void>((res) => { writeGate = res })
          }
          await baseExpo.fs.writeAsStringAsync(uri, content)
          if (holdExpoWrite) expoWriteCompleted = true
        },
        async deleteAsync(uri: string, opts?: { readonly idempotent?: boolean }) {
          deleteOpts.push(opts)
          return baseExpo.fs.deleteAsync(uri, opts)
        },
      }
      const hExp = createReactNativeStorageChain({
        namespace: 'exp',
        mmkv: { getString: () => 'wrong', set: () => {} },
        expoFileSystem: spyExpo,
        clock: baseClock,
        debounceMs: 100,
      })
      await hExp.ready()
      const expDirect1 = await Promise.resolve(hExp.getItem('d1'))
      baseExpo.files.delete(kDirectFile)
      const expDirectCached = await Promise.resolve(hExp.getItem('d1'))
      const expMiss = await Promise.resolve(hExp.getItem('nope'))
      const expRaceP = Promise.resolve(hExp.getItem('race'))
      await flushMicrotasks(4)
      hExp.setItem('race', 'fresh')
      raceReadGate()
      await expRaceP
      const expRacePreserved = (await Promise.resolve(hExp.getItem('race'))) === 'fresh'
      await hExp.flushPersistence()
      // debounceMs: 100 so setItem leaves dirty non-empty and flushPersistence MUST await enqueueWrite(next)!
      holdExpoWrite = true
      hExp.setItem('x', 'v')
      const expFlushP = hExp.flushPersistence()
      await flushMicrotasks(6)
      const awaitedBeforeGate = !expoWriteCompleted
      writeGate()
      await expFlushP
      holdExpoWrite = false
      const awaitedAfterGate = expoWriteCompleted
      hExp.removeItem('x')
      await hExp.flushPersistence()
      const expoSpyOk =
        hExp.tier === 'expo-file-system' &&
        (mkdirOpts as { intermediates?: boolean } | undefined)?.intermediates === true &&
        deleteOpts.length >= 2 &&
        deleteOpts.every((o) => (o as { idempotent?: boolean } | undefined)?.idempotent === true) &&
        expDirect1 === 'direct_expo_val' &&
        expDirectCached === 'direct_expo_val' &&
        expMiss === null &&
        expRacePreserved &&
        awaitedBeforeGate &&
        awaitedAfterGate
      hExp.close()

      // ExpoFS hydration: early-write & foreign & bad.tmp are NOT read; migrate=false does 0 moves; mid-hydration race preserved!
      const hydExpo = createFakeExpoFs({
        documentDirectory: 'file:///hd/',
        initialFiles: [
          [`file:///hd/ratata_storage/${encodeStorageFileName('he:r1')}`, 'old_r1'],
          [`file:///hd/ratata_storage/${encodeStorageFileName('he:early')}`, 'stale_early'],
          [`file:///hd/ratata_storage/${encodeStorageFileName('other:f')}`, 'foreign'],
          ['file:///hd/ratata_storage/bad.tmp', 'junk'],
        ],
      })
      const heReadUris: string[] = []
      let heReadGate!: () => void
      const hydExpoWrap = {
        ...hydExpo.fs,
        async readAsStringAsync(uri: string) {
          heReadUris.push(uri)
          if (uri.endsWith(encodeStorageFileName('he:r1'))) {
            await new Promise<void>((res) => { heReadGate = res })
          }
          return hydExpo.fs.readAsStringAsync(uri)
        },
      }
      const hHe = createReactNativeStorageChain({
        namespace: 'he',
        expoFileSystem: hydExpoWrap,
        clock: baseClock,
        debounceMs: 100,
      })
      hHe.setItem('early', 'early_he_wins')
      await flushMicrotasks(8)
      hHe.setItem('r1', 'mid_hyd_wins')
      heReadGate()
      await hHe.ready()
      const expoMidHydWins =
        hydExpo.moves.length === 0 &&
        !heReadUris.some((u) => u.endsWith('bad.tmp') || u.endsWith(encodeStorageFileName('other:f')) || u.endsWith(encodeStorageFileName('he:early'))) &&
        (await Promise.resolve(hHe.getItem('r1'))) === 'mid_hyd_wins' &&
        (await Promise.resolve(hHe.getItem('early'))) === 'early_he_wins'
      hHe.close()

      // 5) AsyncStorage: multiGet keys filter (excludes foreign & early), zero extra setItem on migrate=false, no-multiget caches real & skips null, on-demand getItem snapshots stale value before gate!
      let multiGetCalls = 0
      let emptyAsyncSetCalls = 0
      const emptyAsync = createFakeAsyncStorage()
      const spyEmptyAsync = {
        ...emptyAsync.asyncStorage,
        async setItem(k: string, v: string) {
          emptyAsyncSetCalls += 1
          return emptyAsync.asyncStorage.setItem(k, v)
        },
        async multiGet(keys: ReadonlyArray<string>) {
          multiGetCalls += 1
          return emptyAsync.asyncStorage.multiGet!(keys)
        },
      }
      const hEmptyAsync = createReactNativeStorageChain({
        namespace: 'ea',
        asyncStorage: spyEmptyAsync,
        clock: baseClock,
        debounceMs: 0,
      })
      await hEmptyAsync.ready()
      const emptyMultiGetSkipped =
        multiGetCalls === 0 && emptyAsyncSetCalls === 1 && hEmptyAsync.tier === 'async-storage'
      hEmptyAsync.close()

      let nonEmptyMultiGetCalls = 0
      let mgRequestedKeys: ReadonlyArray<string> = []
      let npSetCalls = 0
      let mgGate!: () => void
      const nullPairAsync = {
        async getItem(k: string) {
          return k.endsWith('__probe__') ? '1' : null
        },
        async setItem() {
          npSetCalls += 1
        },
        async removeItem() {},
        async getAllKeys() {
          return ['np:nullk', 'np:realk', 'np:race', 'np:early', 'np:__p0__probe__', 'other:x']
        },
        async multiGet(keys: ReadonlyArray<string>) {
          nonEmptyMultiGetCalls += 1
          mgRequestedKeys = keys
          await new Promise<void>((res) => { mgGate = res })
          return keys.map((k) => [
            k,
            k === 'np:realk' ? 'rv' : k === 'np:race' ? 'old_mg' : null,
          ] as const)
        },
      }
      const hNullPair = createReactNativeStorageChain({
        namespace: 'np',
        asyncStorage: nullPairAsync,
        clock: baseClock,
        debounceMs: 100,
      })
      hNullPair.setItem('early', 'early_np')
      await flushMicrotasks(8)
      hNullPair.setItem('race', 'fresh_mg')
      mgGate()
      await hNullPair.ready()
      const multiGetUsedAndNullSkipped =
        nonEmptyMultiGetCalls === 1 &&
        npSetCalls === 1 &&
        !mgRequestedKeys.includes('other:x') &&
        !mgRequestedKeys.includes('np:early') &&
        !mgRequestedKeys.includes('np:__p0__probe__') &&
        (await Promise.resolve(hNullPair.getItem('realk'))) === 'rv' &&
        (await Promise.resolve(hNullPair.getItem('nullk'))) === null &&
        (await Promise.resolve(hNullPair.getItem('race'))) === 'fresh_mg' &&
        (await Promise.resolve(hNullPair.getItem('early'))) === 'early_np'
      hNullPair.close()

      // no-multiget hydration: verify real key cached (not re-read after ready) AND null key NOT cached!
      let noMgGate!: () => void
      let noMgAfterReady = false
      const noMgAsync = {
        async getItem(k: string) {
          if (k.endsWith('__probe__')) return '1'
          if (noMgAfterReady) return 'after_ready_val'
          if (k === 'nmg:r1') {
            await new Promise<void>((res) => { noMgGate = res })
            return 'old_nmg'
          }
          return k === 'nmg:real' ? 'real_nmg' : null
        },
        async setItem() {},
        async removeItem() {},
        async getAllKeys() {
          return ['nmg:real', 'nmg:nullk', 'nmg:r1', 'other:z']
        },
      }
      const hNoMg = createReactNativeStorageChain({
        namespace: 'nmg',
        asyncStorage: noMgAsync,
        clock: baseClock,
        debounceMs: 100,
      })
      await flushMicrotasks(8)
      hNoMg.setItem('r1', 'wins_nmg')
      noMgGate()
      await hNoMg.ready()
      noMgAfterReady = true
      const noMgHydOk =
        (await Promise.resolve(hNoMg.getItem('real'))) === 'real_nmg' &&
        (await Promise.resolve(hNoMg.getItem('nullk'))) === 'after_ready_val' &&
        (await Promise.resolve(hNoMg.getItem('r1'))) === 'wins_nmg'
      hNoMg.close()

      // AsyncStorage on-demand getItem: snapshot stale value BEFORE gate so stale resolution cannot overwrite fresh setItem!
      let asyncRaceGate!: () => void
      const noKeysAsync = createFakeAsyncStorage({ omitGetAllKeys: true })
      noKeysAsync.store.set('nka:k1', 'direct_a')
      noKeysAsync.store.set('nka:race', 'old_ar')
      const wrappedNoKeysAsync = {
        ...noKeysAsync.asyncStorage,
        async getItem(k: string) {
          const snap = await noKeysAsync.asyncStorage.getItem(k)
          if (k === 'nka:race') {
            await new Promise<void>((res) => { asyncRaceGate = res })
          }
          return snap
        },
      }
      const hNoKeysAsync = createReactNativeStorageChain({
        namespace: 'nka',
        asyncStorage: wrappedNoKeysAsync,
        clock: baseClock,
        debounceMs: 100,
      })
      await hNoKeysAsync.ready()
      const asyncDirect1 = await Promise.resolve(hNoKeysAsync.getItem('k1'))
      noKeysAsync.store.delete('nka:k1')
      const asyncDirectCached = await Promise.resolve(hNoKeysAsync.getItem('k1'))
      const arP = Promise.resolve(hNoKeysAsync.getItem('race'))
      await flushMicrotasks(4)
      hNoKeysAsync.setItem('race', 'fresh_ar')
      asyncRaceGate()
      await arP
      const asyncRacePreserved = (await Promise.resolve(hNoKeysAsync.getItem('race'))) === 'fresh_ar'
      hNoKeysAsync.close()

      // Close while tier 1 fails before loop reaches tier 2 (kills L220 `if (closed) return`)
      let failExpoGate!: () => void
      let skippedAsyncProbeCalls = 0
      const hCloseLoop = createReactNativeStorageChain({
        namespace: 'cl',
        expoFileSystem: {
          ...createFakeExpoFs().fs,
          makeDirectoryAsync: () =>
            new Promise<void>((_res, rej) => {
              failExpoGate = () => rej(new Error('dir_fail'))
            }),
        },
        asyncStorage: {
          setItem: async () => {
            skippedAsyncProbeCalls += 1
          },
          getItem: async () => '1',
          removeItem: async () => {},
        },
        clock: baseClock,
      })
      hCloseLoop.close()
      failExpoGate()
      await hCloseLoop.ready()
      const closeInLoopSkippedAsync = skippedAsyncProbeCalls === 0 && hCloseLoop.tier === 'memory'

      // Demotion from tier 1 -> tier 2 must NOT re-probe tier 1 (failedTier + 1 vs failedTier - 1), must dedup concurrent demotes, must skip demote if closed mid-write, AND must await demoteFrom inside writeChain!
      let dem1MkdirCount = 0
      let dem1AsyncGate!: () => void
      let dem1AsyncDone = false
      const d1Expo = createFakeExpoFs({ failWriteAfter: 1 })
      const spyD1Expo = {
        ...d1Expo.fs,
        async makeDirectoryAsync(u: string, o?: { readonly intermediates?: boolean }) {
          dem1MkdirCount += 1
          return d1Expo.fs.makeDirectoryAsync(u, o)
        },
      }
      const d1Async = createFakeAsyncStorage()
      const spyD1Async = {
        ...d1Async.asyncStorage,
        async setItem(k: string, v: string) {
          if (k.startsWith('dem1:') && k.endsWith('__probe__')) {
            await new Promise<void>((res) => { dem1AsyncGate = res })
          }
          await d1Async.asyncStorage.setItem(k, v)
          if (k === 'dem1:a') dem1AsyncDone = true
        },
      }
      const hDem1 = createReactNativeStorageChain({
        namespace: 'dem1',
        expoFileSystem: spyD1Expo,
        asyncStorage: spyD1Async,
        clock: baseClock,
        debounceMs: 10,
      })
      await hDem1.ready()
      hDem1.setItem('a', '1')
      // Trigger flush via timer (not flushPersistence) so writeChain awaits demoteFrom directly!
      baseClock.advance(10)
      await flushMicrotasks(8)
      // Trigger second failing write while first demote is gated
      hDem1.setItem('b', '2')
      baseClock.advance(10)
      await flushMicrotasks(4)
      const dem1WaitingOnGate = !dem1AsyncDone
      dem1AsyncGate()
      await hDem1.flushPersistence()
      const singleDemoteOk =
        dem1WaitingOnGate &&
        dem1AsyncDone &&
        hDem1.tier === 'async-storage' &&
        dem1MkdirCount === 1 &&
        d1Async.store.get('dem1:a') === '1' &&
        d1Async.store.get('dem1:b') === '2'
      hDem1.close()

      // Demote skipped if closed before write rejects (kills L321 closed || tierIdx !== failedTier)
      let failWriteGate!: () => void
      let postCloseAsyncProbe = 0
      const dCloseExpo = createFakeExpoFs()
      const hDemClose = createReactNativeStorageChain({
        namespace: 'dc',
        expoFileSystem: {
          ...dCloseExpo.fs,
          async writeAsStringAsync(u: string, c: string) {
            if (!u.endsWith('__probe__.tmp')) {
              return new Promise<void>((_res, rej) => {
                failWriteGate = () => rej(new Error('w_fail'))
              })
            }
            return dCloseExpo.fs.writeAsStringAsync(u, c)
          },
        },
        asyncStorage: {
          setItem: async () => {
            postCloseAsyncProbe += 1
          },
          getItem: async () => '1',
          removeItem: async () => {},
        },
        clock: baseClock,
        debounceMs: 0,
      })
      await hDemClose.ready()
      hDemClose.setItem('k', 'v')
      await flushMicrotasks(6)
      hDemClose.close()
      failWriteGate()
      await flushMicrotasks(8)
      const closedSkippedDemote = postCloseAsyncProbe === 0

      // Close mid-batch prevents writing 2nd key in batch
      let midBatchGate!: () => void
      const midWritten: string[] = []
      const midAsync = {
        async getItem(k: string) {
          return k.endsWith('__probe__') ? '1' : null
        },
        async setItem(k: string, _v: string) {
          if (k === 'mb:k1') {
            await new Promise<void>((res) => { midBatchGate = res })
          }
          if (!k.endsWith('__probe__')) midWritten.push(k)
        },
        async removeItem() {},
      }
      const hMid = createReactNativeStorageChain({
        namespace: 'mb',
        asyncStorage: midAsync,
        clock: baseClock,
        debounceMs: 100,
      })
      await hMid.ready()
      hMid.setItem('k1', '1')
      hMid.setItem('k2', '2')
      const midFlushP = hMid.flushPersistence()
      await flushMicrotasks(6)
      hMid.close()
      midBatchGate()
      await midFlushP
      const closeMidBatchStoppedK2 = midWritten.length === 1 && midWritten[0] === 'mb:k1'

      // Throwing MMKV getString + memory fallback (with non-empty dirty flush!) + early auto flush + close before ready
      const throwReadMmkv = createFakeMmkv({ omitGetAllKeys: true })
      const hThrowRead = createReactNativeStorageChain({
        namespace: 'trm',
        mmkv: {
          ...throwReadMmkv.mmkv,
          getString: (k) => {
            if (k.endsWith('__probe__')) return '1'
            throw new Error('boom')
          },
        },
        clock: baseClock,
      })
      await hThrowRead.ready()
      const mmkvThrowReadNull = hThrowRead.getItem('x') === null
      hThrowRead.close()

      // Close during AsyncStorage probe stays memory (kills L303 closed -> false)
      let asyncProbeGate!: () => void
      const hCloseAsync = createReactNativeStorageChain({
        namespace: 'ca',
        asyncStorage: {
          setItem: () => new Promise<void>((res) => { asyncProbeGate = res }),
          getItem: async () => '1',
          removeItem: async () => {},
        },
        clock: baseClock,
      })
      hCloseAsync.close()
      asyncProbeGate()
      await hCloseAsync.ready()
      const closeDuringAsyncStayedMem = hCloseAsync.tier === 'memory'

      let memAsyncSets = 0
      const memClock = new FakeClock(0)
      const hMemFall = createReactNativeStorageChain({
        namespace: 'mf',
        expoFileSystem: { ...createFakeExpoFs().fs, readAsStringAsync: async () => 'wrong' },
        asyncStorage: {
          getItem: async () => 'wrong',
          setItem: async () => {
            memAsyncSets += 1
          },
          removeItem: async () => {},
        },
        clock: memClock,
        debounceMs: 100,
      })
      await hMemFall.ready()
      const setsAfterProbe = memAsyncSets
      hMemFall.setItem('m', '1')
      const memNoTimer = memClock.pendingTimers() === 0
      await hMemFall.flushPersistence()
      const memFallbackOk =
        hMemFall.tier === 'memory' &&
        memNoTimer &&
        memAsyncSets === setsAfterProbe &&
        hMemFall.getItem('any') === null &&
        hMemFall.getItem('m') === '1'
      hMemFall.close()

      const earlyMmkv = createFakeMmkv()
      const hEarlyFlush = createReactNativeStorageChain({
        namespace: 'ef',
        mmkv: earlyMmkv.mmkv,
        clock: baseClock,
        debounceMs: 0,
      })
      hEarlyFlush.setItem('k', 'early_persisted')
      await hEarlyFlush.ready()
      await flushMicrotasks(8)
      const earlyAutoFlushed = earlyMmkv.store.get('ef:k') === 'early_persisted'
      hEarlyFlush.close()

      const mmkvPreClock = new FakeClock(0)
      const hMmkvPre = createReactNativeStorageChain({
        namespace: 'mp',
        mmkv: createFakeMmkv().mmkv,
        clock: mmkvPreClock,
        debounceMs: 100,
      })
      hMmkvPre.setItem('k', 'v')
      const mmkvPreInitNoTimer = mmkvPreClock.pendingTimers() === 0
      await hMmkvPre.ready()
      const mmkvPostInitHasTimer = mmkvPreClock.pendingTimers() === 1
      hMmkvPre.close()

      let gateMkdir!: () => void
      const preInitClock = new FakeClock(0)
      const hCloseEarly = createReactNativeStorageChain({
        namespace: 'ce',
        expoFileSystem: {
          ...createFakeExpoFs().fs,
          makeDirectoryAsync: () => new Promise<void>((res) => { gateMkdir = res }),
        },
        clock: preInitClock,
        debounceMs: 100,
      })
      hCloseEarly.setItem('k', 'v')
      const preInitNoTimer = preInitClock.pendingTimers() === 0
      hCloseEarly.close()
      gateMkdir()
      await hCloseEarly.ready()
      const closedBeforeReadyStayedMem = preInitNoTimer && hCloseEarly.tier === 'memory'

      // F2-1: Concurrent write + explicit flushPersistence() during mmkv -> expo-file-system migration must NOT silently drop updated value!
      const f2Mmkv = createFakeMmkv()
      const f2Expo = createFakeExpoFs()
      let f2MmkvBreak = false
      let f2GateHeld = false
      let f2ReleaseGate!: () => void
      const k2Enc = encodeStorageFileName('f2a:k2')
      const k1Enc = encodeStorageFileName('f2a:k1')
      const hF2Explicit = createReactNativeStorageChain({
        namespace: 'f2a',
        mmkv: {
          ...f2Mmkv.mmkv,
          set: (k, v) => {
            if (f2MmkvBreak && !k.endsWith('__probe__')) throw new Error('mmkv_full')
            f2Mmkv.mmkv.set(k, v)
          },
        },
        expoFileSystem: {
          ...f2Expo.fs,
          writeAsStringAsync: async (u, c) => {
            if (u.includes(k2Enc) && !f2GateHeld) {
              f2GateHeld = true
              await new Promise<void>((res) => {
                f2ReleaseGate = res
              })
            }
            return f2Expo.fs.writeAsStringAsync(u, c)
          },
        },
        clock: baseClock,
        debounceMs: 0,
      })
      await hF2Explicit.ready()
      hF2Explicit.setItem('k1', 'v1')
      hF2Explicit.setItem('k2', 'b0')
      await hF2Explicit.flushPersistence()
      f2MmkvBreak = true
      hF2Explicit.setItem('k2', 'b1')
      const pF2Demote = hF2Explicit.flushPersistence()
      for (let i = 0; i < 20 && !f2GateHeld; i++) await Promise.resolve()
      hF2Explicit.setItem('k1', 'v2_critical')
      const pF2Flush2 = hF2Explicit.flushPersistence()
      f2ReleaseGate()
      await Promise.all([pF2Demote, pF2Flush2])
      const f2DiskK1 = f2Expo.files.get(`file:///app/docs/ratata_storage/${k1Enc}`)
      const f2ExplicitDemoteDurable =
        f2GateHeld &&
        hF2Explicit.tier === 'expo-file-system' &&
        hF2Explicit.getItem('k1') === 'v2_critical' &&
        f2DiskK1 === 'v2_critical'
      hF2Explicit.close()

      // F2-2: Concurrent write + automatic 100ms debounce timer firing during expo-file-system -> async-storage migration (+ stale key deletion via removeItem during migration)!
      const f2bClock = new FakeClock(0)
      const f2bExpo = createFakeExpoFs()
      const f2bAsync = createFakeAsyncStorage({ initial: [['f2b:stale_del', 'must_be_removed']] })
      let f2bExpoBreak = false
      let f2bHeld = false
      let f2bRelease!: () => void
      const hF2Debounce = createReactNativeStorageChain({
        namespace: 'f2b',
        expoFileSystem: {
          ...f2bExpo.fs,
          writeAsStringAsync: async (u, c) => {
            if (f2bExpoBreak && !u.endsWith('__probe__.tmp')) throw new Error('expo_full')
            return f2bExpo.fs.writeAsStringAsync(u, c)
          },
        },
        asyncStorage: {
          ...f2bAsync.asyncStorage,
          setItem: async (k, v) => {
            if (k === 'f2b:k2' && !f2bHeld) {
              f2bHeld = true
              await new Promise<void>((res) => {
                f2bRelease = res
              })
            }
            return f2bAsync.asyncStorage.setItem(k, v)
          },
        },
        clock: f2bClock,
        debounceMs: 100,
      })
      await hF2Debounce.ready()
      hF2Debounce.setItem('k1', 'v1')
      hF2Debounce.setItem('k2', 'b0')
      hF2Debounce.removeItem('stale_del')
      await hF2Debounce.flushPersistence()
      f2bExpoBreak = true
      hF2Debounce.setItem('k2', 'b1')
      const pF2bDemote = hF2Debounce.flushPersistence()
      for (let i = 0; i < 20 && !f2bHeld; i++) await Promise.resolve()
      hF2Debounce.setItem('k1', 'v2_debounced')
      f2bClock.advance(100)
      await flushMicrotasks(4)
      f2bRelease()
      await pF2bDemote
      await flushMicrotasks(12)
      const f2DebounceDemoteDurable =
        f2bHeld &&
        hF2Debounce.tier === 'async-storage' &&
        hF2Debounce.getItem('k1') === 'v2_debounced' &&
        f2bAsync.store.get('f2b:k1') === 'v2_debounced' &&
        !f2bAsync.store.has('f2b:stale_del')
      hF2Debounce.close()

      // F2-3: Queued flush when prior demotion drops all the way to tierIdx===3 (memory) or handle closes before queued task runs!
      let f2cGate!: () => void
      let f2cAsyncCalls = 0
      const f2cExpo = createFakeExpoFs()
      const hF2MemDrop = createReactNativeStorageChain({
        namespace: 'f2c',
        expoFileSystem: {
          ...f2cExpo.fs,
          writeAsStringAsync: async (u, c) => {
            if (!u.endsWith('__probe__.tmp')) {
              await new Promise<void>((res) => {
                f2cGate = res
              })
              throw new Error('expo_fail_to_mem')
            }
            return f2cExpo.fs.writeAsStringAsync(u, c)
          },
        },
        asyncStorage: {
          setItem: async (k) => {
            f2cAsyncCalls += 1
            if (k.endsWith('__probe__')) throw new Error('async_probe_broken')
          },
          getItem: async () => null,
          removeItem: async () => {},
        },
        clock: baseClock,
        debounceMs: 100,
      })
      await hF2MemDrop.ready()
      hF2MemDrop.setItem('a', '1')
      const pF2c1 = hF2MemDrop.flushPersistence()
      await flushMicrotasks(4)
      hF2MemDrop.setItem('b', '2')
      const pF2c2 = hF2MemDrop.flushPersistence()
      f2cGate()
      await Promise.all([pF2c1, pF2c2])
      const f2MemDropSafe = hF2MemDrop.tier === 'memory' && f2cAsyncCalls === 1
      hF2MemDrop.close()

      // Queued flush skipped cleanly if closed before task starts executing
      let f2dGate!: () => void
      const f2dWrites: string[] = []
      const hF2QueuedClose = createReactNativeStorageChain({
        namespace: 'f2d',
        asyncStorage: {
          getItem: async (k) => (k.endsWith('__probe__') ? '1' : null),
          setItem: async (k) => {
            if (k === 'f2d:k1') {
              await new Promise<void>((res) => {
                f2dGate = res
              })
            }
            if (!k.endsWith('__probe__')) f2dWrites.push(k)
          },
          removeItem: async () => {},
        },
        clock: baseClock,
        debounceMs: 100,
      })
      await hF2QueuedClose.ready()
      hF2QueuedClose.setItem('k1', '1')
      const pF2d1 = hF2QueuedClose.flushPersistence()
      await flushMicrotasks(4)
      hF2QueuedClose.setItem('k2', '2')
      const pF2d2 = hF2QueuedClose.flushPersistence()
      hF2QueuedClose.close()
      f2dGate()
      await Promise.all([pF2d1, pF2d2])
      const f2QueuedCloseSafe = f2dWrites.length === 1 && f2dWrites[0] === 'f2d:k1'

      // G7: Sync-throwing expoFs.readAsStringAsync & asyncStorage.getItem on cache miss MUST return null without throwing!
      const syncThrowExpoBase = createFakeExpoFs()
      const hSyncThrowExpo = createReactNativeStorageChain({
        namespace: 'ste',
        expoFileSystem: {
          ...syncThrowExpoBase.fs,
          readAsStringAsync: (u) => {
            if (u.endsWith('__probe__.tmp')) return syncThrowExpoBase.fs.readAsStringAsync(u)
            throw new Error('sync_expo_read_boom')
          },
        },
        clock: baseClock,
      })
      await hSyncThrowExpo.ready()
      const g7ExpoSyncThrowNull = hSyncThrowExpo.tier === 'expo-file-system' && hSyncThrowExpo.getItem('miss') === null
      hSyncThrowExpo.close()

      const syncThrowAsyncBase = createFakeAsyncStorage()
      const hSyncThrowAsync = createReactNativeStorageChain({
        namespace: 'sta',
        asyncStorage: {
          ...syncThrowAsyncBase.asyncStorage,
          getItem: (k) => {
            if (k.endsWith('__probe__')) return syncThrowAsyncBase.asyncStorage.getItem(k)
            throw new Error('sync_async_get_boom')
          },
        },
        clock: baseClock,
      })
      await hSyncThrowAsync.ready()
      const g7AsyncSyncThrowNull = hSyncThrowAsync.tier === 'async-storage' && hSyncThrowAsync.getItem('miss') === null
      hSyncThrowAsync.close()

      // H4 (W3-1): Hostile throwing expoFileSystem Proxy MUST demote cleanly to async-storage (or memory) on BOTH initial activation (W3-NEW-1a) AND runtime demotion via 100ms debounce (W3-NEW-1b)!
      const hostileExpoFsProxy = new Proxy(
        {},
        {
          get(_target, prop) {
            throw new Error(`h4_expo_fs_proxy_boom:${String(prop)}`)
          },
        },
      ) as unknown as NonNullable<Parameters<typeof createReactNativeStorageChain>[0]['expoFileSystem']>
      const h4InitAsync = createFakeAsyncStorage()
      const h4InitHandle = createReactNativeStorageChain({
        namespace: 'h4a',
        expoFileSystem: hostileExpoFsProxy,
        asyncStorage: h4InitAsync.asyncStorage,
        clock: baseClock,
      })
      await h4InitHandle.ready()
      h4InitHandle.setItem('k1', 'v1')
      await h4InitHandle.flushPersistence()
      const h4InitMemHandle = createReactNativeStorageChain({
        namespace: 'h4m',
        expoFileSystem: hostileExpoFsProxy,
        clock: baseClock,
      })
      await h4InitMemHandle.ready()
      const h4InitialProxyDemoteOk =
        h4InitHandle.tier === 'async-storage' &&
        h4InitAsync.store.get('h4a:k1') === 'v1' &&
        h4InitMemHandle.tier === 'memory'
      h4InitHandle.close()
      h4InitMemHandle.close()

      const h4DemoteClock = new FakeClock(0)
      const h4DemoteMmkv = createFakeMmkv()
      let h4BreakMmkv = false
      const h4DemoteAsync = createFakeAsyncStorage()
      const h4DemoteHandle = createReactNativeStorageChain({
        namespace: 'h4b',
        mmkv: {
          ...h4DemoteMmkv.mmkv,
          set: (k, v) => {
            if (h4BreakMmkv && !k.endsWith('__probe__')) throw new Error('h4_mmkv_write_boom')
            h4DemoteMmkv.mmkv.set(k, v)
          },
        },
        expoFileSystem: hostileExpoFsProxy,
        asyncStorage: h4DemoteAsync.asyncStorage,
        clock: h4DemoteClock,
        debounceMs: 100,
      })
      await h4DemoteHandle.ready()
      const h4TierBefore: ReactNativeStorageTier = h4DemoteHandle.tier
      h4BreakMmkv = true
      h4DemoteHandle.setItem('k2', 'v2_preserved')
      h4DemoteClock.advance(100)
      await flushMicrotasks(12)
      const h4TierAfter: ReactNativeStorageTier = h4DemoteHandle.tier
      const h4RuntimeProxyDemoteOk =
        h4TierBefore === 'mmkv' &&
        h4TierAfter === 'async-storage' &&
        h4DemoteHandle.getItem('k2') === 'v2_preserved' &&
        h4DemoteAsync.store.get('h4b:k2') === 'v2_preserved'
      h4DemoteHandle.close()

      // I4 (Rev 2 minor note): Empty documentDirectory ('') cleanly falls back to valid cacheDirectory ('file:///cache/') -> activates 'expo-file-system'!
      const i4EmptyDocExpo = createFakeExpoFs({
        documentDirectory: '',
        cacheDirectory: 'file:///cache/',
      })
      const i4EmptyDocHandle = createReactNativeStorageChain({
        namespace: 'i4ed',
        expoFileSystem: i4EmptyDocExpo.fs,
        clock: baseClock,
      })
      await i4EmptyDocHandle.ready()
      i4EmptyDocHandle.setItem('k', 'from_cache_fallback')
      await i4EmptyDocHandle.flushPersistence()
      const i4EmptyDocFallbackToCacheOk =
        i4EmptyDocHandle.tier === 'expo-file-system' &&
        i4EmptyDocExpo.files.get(
          `file:///cache/ratata_storage/${encodeStorageFileName('i4ed:k')}`,
        ) === 'from_cache_fallback'
      i4EmptyDocHandle.close()

      // M1 (R2-2 / W8-1): Unique monotonic per-instance probe keys/files prevent concurrent same-namespace & multi-client probe collisions across MMKV, ExpoFileSystem, and AsyncStorage!
      const m1MmkvProbes: string[] = []
      const m1MmkvBase = createFakeMmkv()
      const m1MmkvWrap = {
        ...m1MmkvBase.mmkv,
        set(k: string, v: string) {
          if (k.endsWith('__probe__')) m1MmkvProbes.push(k)
          m1MmkvBase.mmkv.set(k, v)
        },
      }
      const m1Mm1 = createReactNativeStorageChain({ namespace: 'm1mm', mmkv: m1MmkvWrap, clock: baseClock })
      const m1Mm2 = createReactNativeStorageChain({ namespace: 'm1mm', mmkv: m1MmkvWrap, clock: baseClock })
      await Promise.all([m1Mm1.ready(), m1Mm2.ready()])
      const m1SeqMatch1 = /^m1mm:__p([1-9]\d*)__probe__$/.exec(m1MmkvProbes[0] ?? '')
      const m1SeqMatch2 = /^m1mm:__p([1-9]\d*)__probe__$/.exec(m1MmkvProbes[1] ?? '')
      const m1MmkvDistinctOk =
        m1MmkvProbes.length === 2 &&
        m1SeqMatch1 !== null &&
        m1SeqMatch2 !== null &&
        Number(m1SeqMatch2[1]) > Number(m1SeqMatch1[1])
      m1Mm1.close()
      m1Mm2.close()

      let m1AsStaggerOk = true
      for (let waitTicks = 0; waitTicks <= 4; waitTicks++) {
        const backing = createFakeAsyncStorage({ initial: [['m1as:state', 'persisted_as']] })
        const delayedAs = {
          async getItem(k: string) {
            await Promise.resolve()
            return backing.asyncStorage.getItem(k)
          },
          async setItem(k: string, v: string) {
            await Promise.resolve()
            return backing.asyncStorage.setItem(k, v)
          },
          async removeItem(k: string) {
            await Promise.resolve()
            return backing.asyncStorage.removeItem(k)
          },
          async getAllKeys() {
            await Promise.resolve()
            return backing.asyncStorage.getAllKeys!()
          },
          async multiGet(keys: ReadonlyArray<string>) {
            await Promise.resolve()
            return backing.asyncStorage.multiGet!(keys)
          },
        }
        const s1 = createReactNativeStorageChain({
          namespace: 'm1as',
          asyncStorage: delayedAs,
          clock: baseClock,
        })
        for (let t = 0; t < waitTicks; t++) await Promise.resolve()
        s1.close()
        const s2 = createReactNativeStorageChain({
          namespace: 'm1as',
          asyncStorage: delayedAs,
          clock: baseClock,
        })
        await Promise.all([s1.ready(), s2.ready()])
        const noLeftoverProbe = ![...backing.store.keys()].some((k) => k.endsWith('__probe__'))
        const hydrated = (await Promise.resolve(s2.getItem('state'))) === 'persisted_as'
        if (s2.tier !== 'async-storage' || !noLeftoverProbe || !hydrated) {
          m1AsStaggerOk = false
        }
        s2.close()
      }

      let m1ExpoStaggerOk = true
      for (let waitTicks = 0; waitTicks <= 5; waitTicks++) {
        const backing = createFakeExpoFs()
        const delayedFs = {
          ...backing.fs,
          async makeDirectoryAsync(u: string, o?: { readonly intermediates?: boolean }) {
            await Promise.resolve()
            return backing.fs.makeDirectoryAsync(u, o)
          },
          async writeAsStringAsync(u: string, c: string) {
            await Promise.resolve()
            return backing.fs.writeAsStringAsync(u, c)
          },
          async readAsStringAsync(u: string) {
            await Promise.resolve()
            return backing.fs.readAsStringAsync(u)
          },
          async deleteAsync(u: string, o?: { readonly idempotent?: boolean }) {
            await Promise.resolve()
            return backing.fs.deleteAsync(u, o)
          },
          async readDirectoryAsync(u: string) {
            await Promise.resolve()
            return backing.fs.readDirectoryAsync!(u)
          },
        }
        const e1 = createReactNativeStorageChain({
          namespace: 'm1ex',
          expoFileSystem: delayedFs,
          clock: baseClock,
        })
        for (let t = 0; t < waitTicks; t++) await Promise.resolve()
        e1.close()
        const e2 = createReactNativeStorageChain({
          namespace: 'm1ex',
          expoFileSystem: delayedFs,
          clock: baseClock,
        })
        await Promise.all([e1.ready(), e2.ready()])
        const noLeftoverTmp = ![...backing.files.keys()].some((u) => u.endsWith('__probe__.tmp'))
        if (e2.tier !== 'expo-file-system' || !noLeftoverTmp) {
          m1ExpoStaggerOk = false
        }
        e2.close()
      }

      // Two independent clients with different namespaces sharing ExpoFileSystem concurrently stay on expo-file-system!
      const m1SharedExpo = createFakeExpoFs()
      const m1SharedDelayedFs = {
        ...m1SharedExpo.fs,
        async writeAsStringAsync(u: string, c: string) {
          await Promise.resolve()
          return m1SharedExpo.fs.writeAsStringAsync(u, c)
        },
        async readAsStringAsync(u: string) {
          await Promise.resolve()
          return m1SharedExpo.fs.readAsStringAsync(u)
        },
        async deleteAsync(u: string, o?: { readonly idempotent?: boolean }) {
          await Promise.resolve()
          return m1SharedExpo.fs.deleteAsync(u, o)
        },
      }
      const m1ClientA = createReactNativeStorageChain({
        namespace: 'm1_proj_a',
        expoFileSystem: m1SharedDelayedFs,
        clock: baseClock,
      })
      await Promise.resolve()
      const m1ClientB = createReactNativeStorageChain({
        namespace: 'm1_proj_b',
        expoFileSystem: m1SharedDelayedFs,
        clock: baseClock,
      })
      await Promise.all([m1ClientA.ready(), m1ClientB.ready()])
      const m1MultiClientExpoOk =
        m1ClientA.tier === 'expo-file-system' &&
        m1ClientB.tier === 'expo-file-system' &&
        decodeStorageFileName('__p1__probe__.tmp') === null &&
        ![...m1SharedExpo.files.keys()].some((u) => u.endsWith('__probe__.tmp'))
      m1ClientA.close()
      m1ClientB.close()
      const m1ConcurrentProbeIsolationOk =
        m1MmkvDistinctOk && m1AsStaggerOk && m1ExpoStaggerOk && m1MultiClientExpoOk

      // M5 (W8-3 / OBS-1): storage.close() mid-tryActivate(..., migrate: true) stops remaining migration writes immediately on BOTH ExpoFileSystem and AsyncStorage!
      const m5ExpoMmkv = createFakeMmkv()
      const m5ExpoFs = createFakeExpoFs()
      let m5BreakMmkv1 = false
      let m5ExpoMigratedWrites = 0
      let m5ExpoGateEntered = false
      let m5ExpoGate!: () => void
      const hM5Expo = createReactNativeStorageChain({
        namespace: 'm5ex',
        mmkv: {
          ...m5ExpoMmkv.mmkv,
          set: (k, v) => {
            if (m5BreakMmkv1 && !k.endsWith('__probe__')) throw new Error('m5_mmkv_boom1')
            m5ExpoMmkv.mmkv.set(k, v)
          },
        },
        expoFileSystem: {
          ...m5ExpoFs.fs,
          writeAsStringAsync: async (u, c) => {
            if (!u.endsWith('__probe__.tmp')) {
              m5ExpoMigratedWrites += 1
              if (m5ExpoMigratedWrites === 1) {
                m5ExpoGateEntered = true
                await new Promise<void>((res) => { m5ExpoGate = res })
              }
            }
            return m5ExpoFs.fs.writeAsStringAsync(u, c)
          },
        },
        clock: baseClock,
        debounceMs: 100,
      })
      await hM5Expo.ready()
      hM5Expo.setItem('k1', 'v1')
      hM5Expo.setItem('k2', 'v2')
      hM5Expo.setItem('k3', 'v3')
      await hM5Expo.flushPersistence()
      m5BreakMmkv1 = true
      hM5Expo.setItem('k1', 'v1_fail')
      const pM5ExpoFlush = hM5Expo.flushPersistence()
      for (let i = 0; i < 40 && !m5ExpoGateEntered; i++) await Promise.resolve()
      hM5Expo.close()
      m5ExpoGate()
      await pM5ExpoFlush
      const m5ExpoCloseMidMigrateOk =
        m5ExpoGateEntered &&
        m5ExpoMigratedWrites === 1 &&
        hM5Expo.tier === 'mmkv' &&
        !m5ExpoFs.files.has(`file:///app/docs/ratata_storage/${encodeStorageFileName('m5ex:k1')}`) &&
        !m5ExpoFs.files.has(`file:///app/docs/ratata_storage/${encodeStorageFileName('m5ex:k2')}`) &&
        !m5ExpoFs.files.has(`file:///app/docs/ratata_storage/${encodeStorageFileName('m5ex:k3')}`) &&
        ![...m5ExpoFs.files.keys()].some((u) => u.endsWith('.tmp'))

      const m5AsMmkv = createFakeMmkv()
      const m5AsStore = createFakeAsyncStorage({ initial: [['m5as:k3', 'gen2_intact']] })
      let m5BreakMmkv2 = false
      let m5AsMigratedOps = 0
      let m5AsGateEntered = false
      let m5AsGate!: () => void
      const hM5As = createReactNativeStorageChain({
        namespace: 'm5as',
        mmkv: {
          ...m5AsMmkv.mmkv,
          set: (k, v) => {
            if (m5BreakMmkv2 && !k.endsWith('__probe__')) throw new Error('m5_mmkv_boom2')
            m5AsMmkv.mmkv.set(k, v)
          },
        },
        asyncStorage: {
          ...m5AsStore.asyncStorage,
          setItem: async (k, v) => {
            if (!k.endsWith('__probe__')) {
              m5AsMigratedOps += 1
              if (m5AsMigratedOps === 1) {
                m5AsGateEntered = true
                await new Promise<void>((res) => { m5AsGate = res })
              }
            }
            return m5AsStore.asyncStorage.setItem(k, v)
          },
          removeItem: async (k) => {
            if (!k.endsWith('__probe__')) m5AsMigratedOps += 1
            return m5AsStore.asyncStorage.removeItem(k)
          },
        },
        clock: baseClock,
        debounceMs: 100,
      })
      await hM5As.ready()
      hM5As.setItem('k1', 'v1')
      hM5As.setItem('k2', 'v2')
      hM5As.removeItem('k3')
      await hM5As.flushPersistence()
      m5BreakMmkv2 = true
      hM5As.setItem('k1', 'v1_fail')
      const pM5AsFlush = hM5As.flushPersistence()
      for (let i = 0; i < 40 && !m5AsGateEntered; i++) await Promise.resolve()
      hM5As.close()
      m5AsGate()
      await pM5AsFlush
      const m5AsCloseMidMigrateOk =
        m5AsGateEntered &&
        m5AsMigratedOps === 1 &&
        hM5As.tier === 'mmkv' &&
        !m5AsStore.store.has('m5as:k2') &&
        m5AsStore.store.get('m5as:k3') === 'gen2_intact'
      const m5CloseMidMigrationOk = m5ExpoCloseMidMigrateOk && m5AsCloseMidMigrateOk

      // N1 (W9-1 / W9-D1): writeExpoAtomically() scopes tmpUri with probeSeq (.p<probeSeq>.<tmpSeq>.tmp) AND aborts + deletes tmpUri with { idempotent: true } before moveAsync if closed mid-write!
      const n1Clock = new FakeClock(0)
      const n1SharedExpo = createFakeExpoFs()
      const n1MoveFroms: string[] = []
      let n1MoveErrors = 0
      const n1UniformFs = {
        ...n1SharedExpo.fs,
        async writeAsStringAsync(u: string, c: string) {
          await Promise.resolve()
          return n1SharedExpo.fs.writeAsStringAsync(u, c)
        },
        async moveAsync(opts: { readonly from: string; readonly to: string }) {
          await Promise.resolve()
          n1MoveFroms.push(opts.from)
          try {
            await n1SharedExpo.fs.moveAsync(opts)
          } catch (err) {
            n1MoveErrors += 1
            throw err
          }
        },
      }
      const n1S1 = createReactNativeStorageChain({
        namespace: 'n1same',
        expoFileSystem: n1UniformFs,
        clock: n1Clock,
        debounceMs: 100,
      })
      const n1S2 = createReactNativeStorageChain({
        namespace: 'n1same',
        expoFileSystem: n1UniformFs,
        clock: n1Clock,
        debounceMs: 100,
      })
      await Promise.all([n1S1.ready(), n1S2.ready()])
      n1S1.setItem('state', 's1_val')
      n1S2.setItem('state', 's2_val')
      n1Clock.advance(100)
      await flushMicrotasks(12)
      await Promise.all([n1S1.flushPersistence(), n1S2.flushPersistence()])
      n1S1.setItem('queue', 's1_q2')
      await n1S1.flushPersistence()
      const n1StateFile = encodeStorageFileName('n1same:state')
      const n1QueueFile = encodeStorageFileName('n1same:queue')
      const n1StateTmpRe = new RegExp(`/${n1StateFile.replace('.', '\\.')}\\.p([1-9]\\d*)\\.([1-9]\\d*)\\.tmp$`)
      const n1QueueTmpRe = new RegExp(`/${n1QueueFile.replace('.', '\\.')}\\.p([1-9]\\d*)\\.([1-9]\\d*)\\.tmp$`)
      const n1M0 = n1StateTmpRe.exec(n1MoveFroms[0] ?? '')
      const n1M1 = n1StateTmpRe.exec(n1MoveFroms[1] ?? '')
      const n1M2 = n1QueueTmpRe.exec(n1MoveFroms[2] ?? '')
      const n1ConcurrentSameNsOk =
        n1S1.tier === 'expo-file-system' &&
        n1S2.tier === 'expo-file-system' &&
        n1MoveErrors === 0 &&
        n1MoveFroms.length === 3 &&
        n1M0 !== null &&
        n1M1 !== null &&
        n1M2 !== null &&
        n1M0[1] !== n1M1[1] &&
        Number(n1M0[2]) === 1 &&
        Number(n1M1[2]) === 1 &&
        n1M2[1] === n1M0[1] &&
        Number(n1M2[2]) === 2 &&
        decodeStorageFileName(`${n1StateFile}.p1.1.tmp`) === null &&
        ![...n1SharedExpo.files.keys()].some((u) => u.endsWith('.tmp'))
      n1S1.close()
      n1S2.close()

      const n1CloseExpo = createFakeExpoFs()
      const n1TargetUri = `file:///app/docs/ratata_storage/${encodeStorageFileName('n1cl:state')}`
      let n1CapturedTmpUri = ''
      let n1WriteGateEntered = false
      let n1WriteGate: (() => void) | undefined
      let n1DeleteGateEntered = false
      let n1DeleteGate: (() => void) | undefined
      let n1CloseMoveCalls = 0
      const n1CloseDeleteCalls: Array<{ readonly uri: string; readonly opts?: { readonly idempotent?: boolean } }> = []
      const n1CloseHandle = createReactNativeStorageChain({
        namespace: 'n1cl',
        expoFileSystem: {
          ...n1CloseExpo.fs,
          async writeAsStringAsync(u: string, c: string) {
            if (!u.endsWith('__probe__.tmp')) {
              n1CapturedTmpUri = u
              n1WriteGateEntered = true
              await new Promise<void>((res) => {
                n1WriteGate = res
              })
            }
            return n1CloseExpo.fs.writeAsStringAsync(u, c)
          },
          async moveAsync(opts: { readonly from: string; readonly to: string }) {
            n1CloseMoveCalls += 1
            return n1CloseExpo.fs.moveAsync(opts)
          },
          async deleteAsync(u: string, opts?: { readonly idempotent?: boolean }) {
            if (n1CapturedTmpUri !== '' && u === n1CapturedTmpUri) {
              n1CloseDeleteCalls.push({ uri: u, opts })
              n1DeleteGateEntered = true
              await new Promise<void>((res) => {
                n1DeleteGate = res
              })
            }
            return n1CloseExpo.fs.deleteAsync(u, opts)
          },
        },
        clock: baseClock,
        debounceMs: 100,
      })
      await n1CloseHandle.ready()
      n1CloseHandle.setItem('state', 'alice_gen1')
      let n1FlushSettled = false
      const pN1CloseFlush = n1CloseHandle.flushPersistence().then(() => {
        n1FlushSettled = true
      })
      for (let i = 0; i < 20 && !n1WriteGateEntered; i++) await Promise.resolve()
      n1CloseHandle.close()
      // Gen 2 commits bob_gen2 to the same target URI while Gen 1 is suspended in writeAsStringAsync
      n1CloseExpo.files.set(n1TargetUri, 'bob_gen2')
      n1WriteGate?.()
      await flushMicrotasks(8)
      const n1AwaitedDelete = n1DeleteGateEntered && !n1FlushSettled
      n1DeleteGate?.()
      await pN1CloseFlush
      const n1CloseInFlightWriteOk =
        n1WriteGateEntered &&
        n1AwaitedDelete &&
        n1FlushSettled &&
        n1CloseMoveCalls === 0 &&
        n1CloseExpo.files.get(n1TargetUri) === 'bob_gen2' &&
        n1CloseDeleteCalls.length === 1 &&
        n1CloseDeleteCalls[0]!.uri === n1CapturedTmpUri &&
        n1CloseDeleteCalls[0]!.opts?.idempotent === true &&
        ![...n1CloseExpo.files.keys()].some((u) => u.endsWith('.tmp'))

      // C2-2: Concurrent multi-client ExpoFileSystem ENOENT between readDirectoryAsync and readAsStringAsync skips deleted file without demoting healthy ExpoFileSystem tier to 'memory'!
      const c22Root = 'file:///app/docs/ratata_storage/'
      const c22QueueFile = encodeStorageFileName('c22:queue')
      const c22StateFile = encodeStorageFileName('c22:state')
      const c22Expo = createFakeExpoFs({
        initialFiles: [
          [`${c22Root}${c22QueueFile}`, '["ev1"]'],
          [`${c22Root}${c22StateFile}`, 'intact_state'],
        ],
      })
      const c22FallbackAsync = createFakeAsyncStorage()
      const c22Handle = createReactNativeStorageChain({
        namespace: 'c22',
        expoFileSystem: {
          ...c22Expo.fs,
          async readDirectoryAsync(uri: string) {
            const entries = await c22Expo.fs.readDirectoryAsync!(uri)
            // Simulate sibling client flushing queue and deleting queue file right before readAsStringAsync!
            c22Expo.files.delete(`${c22Root}${c22QueueFile}`)
            return entries
          },
        },
        asyncStorage: c22FallbackAsync.asyncStorage,
        clock: baseClock,
      })
      await c22Handle.ready()
      const c22QueueRead = await Promise.resolve(c22Handle.getItem('queue'))
      c22Handle.setItem('after_race', 'persisted_ok')
      await c22Handle.flushPersistence()
      const c22ConcurrentEnoentHydrationOk =
        c22Handle.tier === 'expo-file-system' &&
        c22Handle.getItem('state') === 'intact_state' &&
        c22QueueRead === null &&
        c22Expo.files.get(`${c22Root}${encodeStorageFileName('c22:after_race')}`) === 'persisted_ok'
      c22Handle.close()

      // C2-3: Zero orphan .tmp leaks on ExpoFileSystem moveAsync failure AND probe readAsStringAsync failure (including when deleteAsync itself rejects -> 0 unhandled rejections)!
      const c23Unhandled: unknown[] = []
      const onC23Unhandled = (reason: unknown): void => {
        c23Unhandled.push(reason)
      }
      process.on('unhandledRejection', onC23Unhandled)
      let c23MoveFailCleanOk = false
      let c23MoveDelRejHandled = false
      let c23ProbeFailCleanOk = false
      let c23ProbeDelRejHandled = false
      try {
        const c23MoveExpo = createFakeExpoFs({ failMoveAfter: 0 })
        const c23MoveDeleteOpts: Array<{ readonly uri: string; readonly opts?: { readonly idempotent?: boolean } }> = []
        let c23MoveDelGateEntered = false
        let c23MoveDelGate: (() => void) | undefined
        const c23MoveHandle = createReactNativeStorageChain({
          namespace: 'c23m',
          expoFileSystem: {
            ...c23MoveExpo.fs,
            async deleteAsync(uri: string, opts?: { readonly idempotent?: boolean }) {
              c23MoveDeleteOpts.push({ uri, opts })
              if (!uri.endsWith('__probe__.tmp')) {
                c23MoveDelGateEntered = true
                await new Promise<void>((res) => {
                  c23MoveDelGate = res
                })
              }
              return c23MoveExpo.fs.deleteAsync(uri, opts)
            },
          },
          clock: baseClock,
        })
        await c23MoveHandle.ready()
        c23MoveHandle.setItem('state', 'v1')
        let c23MoveFlushDone = false
        const pC23MoveFlush = c23MoveHandle.flushPersistence().then(() => {
          c23MoveFlushDone = true
        })
        for (let i = 0; i < 20 && !c23MoveDelGateEntered; i++) await Promise.resolve()
        const c23MoveAwaitedDel = c23MoveDelGateEntered && !c23MoveFlushDone
        c23MoveDelGate?.()
        await pC23MoveFlush
        c23MoveFailCleanOk =
          c23MoveAwaitedDel &&
          c23MoveFlushDone &&
          c23MoveHandle.tier === 'memory' &&
          ![...c23MoveExpo.files.keys()].some((u) => u.endsWith('.tmp')) &&
          c23MoveDeleteOpts.some(
            (d) =>
              d.uri.includes(encodeStorageFileName('c23m:state')) &&
              d.uri.endsWith('.tmp') &&
              d.opts?.idempotent === true,
          )
        c23MoveHandle.close()

        const c23MoveDelRejExpo = createFakeExpoFs({ failMoveAfter: 0 })
        let c23MoveDelRejCalled = false
        const c23MoveDelRejHandle = createReactNativeStorageChain({
          namespace: 'c23mr',
          expoFileSystem: {
            ...c23MoveDelRejExpo.fs,
            async deleteAsync(uri: string, opts?: { readonly idempotent?: boolean }) {
              if (!uri.endsWith('__probe__.tmp')) {
                c23MoveDelRejCalled = true
                throw new Error('c23_move_del_boom')
              }
              return c23MoveDelRejExpo.fs.deleteAsync(uri, opts)
            },
          },
          clock: baseClock,
        })
        await c23MoveDelRejHandle.ready()
        c23MoveDelRejHandle.setItem('state', 'v1')
        await c23MoveDelRejHandle.flushPersistence()
        c23MoveDelRejHandled = c23MoveDelRejCalled && c23MoveDelRejHandle.tier === 'memory'
        c23MoveDelRejHandle.close()

        const c23ProbeExpo = createFakeExpoFs()
        const c23ProbeDeleteOpts: Array<{ readonly uri: string; readonly opts?: { readonly idempotent?: boolean } }> = []
        let c23ProbeDelGateEntered = false
        let c23ProbeDelGate: (() => void) | undefined
        const c23ProbeHandle = createReactNativeStorageChain({
          namespace: 'c23p',
          expoFileSystem: {
            ...c23ProbeExpo.fs,
            async readAsStringAsync(_uri: string) {
              throw new Error('probe_read_boom')
            },
            async deleteAsync(uri: string, opts?: { readonly idempotent?: boolean }) {
              c23ProbeDeleteOpts.push({ uri, opts })
              c23ProbeDelGateEntered = true
              await new Promise<void>((res) => {
                c23ProbeDelGate = res
              })
              return c23ProbeExpo.fs.deleteAsync(uri, opts)
            },
          },
          clock: baseClock,
        })
        let c23ProbeReadyDone = false
        const pC23ProbeReady = c23ProbeHandle.ready().then(() => {
          c23ProbeReadyDone = true
        })
        for (let i = 0; i < 20 && !c23ProbeDelGateEntered; i++) await Promise.resolve()
        const c23ProbeAwaitedDel = c23ProbeDelGateEntered && !c23ProbeReadyDone
        c23ProbeDelGate?.()
        await pC23ProbeReady
        c23ProbeFailCleanOk =
          c23ProbeAwaitedDel &&
          c23ProbeReadyDone &&
          c23ProbeHandle.tier === 'memory' &&
          ![...c23ProbeExpo.files.keys()].some((u) => u.endsWith('.tmp')) &&
          c23ProbeDeleteOpts.length === 1 &&
          c23ProbeDeleteOpts[0]!.uri.endsWith('__probe__.tmp') &&
          c23ProbeDeleteOpts[0]!.opts?.idempotent === true
        c23ProbeHandle.close()

        const c23ProbeDelRejExpo = createFakeExpoFs()
        let c23ProbeDelRejCalled = false
        const c23ProbeDelRejHandle = createReactNativeStorageChain({
          namespace: 'c23pr',
          expoFileSystem: {
            ...c23ProbeDelRejExpo.fs,
            async readAsStringAsync(_uri: string) {
              throw new Error('probe_read_boom_2')
            },
            async deleteAsync() {
              c23ProbeDelRejCalled = true
              throw new Error('c23_probe_del_boom')
            },
          },
          clock: baseClock,
        })
        await c23ProbeDelRejHandle.ready()
        c23ProbeDelRejHandled = c23ProbeDelRejCalled && c23ProbeDelRejHandle.tier === 'memory'
        c23ProbeDelRejHandle.close()

        await flushMicrotasks(8)
      } finally {
        process.off('unhandledRejection', onC23Unhandled)
      }

      const c23ZeroOrphanTmpsOk =
        c23MoveFailCleanOk &&
        c23MoveDelRejHandled &&
        c23ProbeFailCleanOk &&
        c23ProbeDelRejHandled &&
        c23Unhandled.length === 0

      const edgeChecks: ReadonlyArray<readonly [string, boolean]> = [
        ['noSpuriousClear', noSpuriousClear],
        ['singleTimerScheduled', singleTimerScheduled],
        ['notAt49', notAt49],
        ['at50', at50],
        ['dirtyClearedNoDoubleWrite', dirtyClearedNoDoubleWrite],
        ['flushClearedTimer', flushClearedTimer],
        ['removeFlushedByTimer', removeFlushedByTimer],
        ['closeClearedTimer', closeClearedTimer],
        ['removeAfterCloseIgnored', removeAfterCloseIgnored],
        ['closeNoWrite', closeNoWrite],
        ['badDebounceOk', badDebounceOk],
        ['mhHydrationOk', mhHydrationOk],
        ['noTimerWhenClean', noTimerWhenClean],
        ['mnkFirst', mnkFirst === 'cached_mmkv'],
        ['mnkSecond', mnkSecond === 'cached_mmkv'],
        ['nullDirSkippedMkdir', nullDirSkippedMkdir],
        ['expoSpyOk', expoSpyOk],
        ['expoMidHydWins', expoMidHydWins],
        ['emptyMultiGetSkipped', emptyMultiGetSkipped],
        ['multiGetUsedAndNullSkipped', multiGetUsedAndNullSkipped],
        ['noMgHydOk', noMgHydOk],
        ['asyncDirect1', asyncDirect1 === 'direct_a'],
        ['asyncDirectCached', asyncDirectCached === 'direct_a'],
        ['asyncRacePreserved', asyncRacePreserved],
        ['closeInLoopSkippedAsync', closeInLoopSkippedAsync],
        ['closeDuringAsyncStayedMem', closeDuringAsyncStayedMem],
        ['singleDemoteOk', singleDemoteOk],
        ['closedSkippedDemote', closedSkippedDemote],
        ['closeMidBatchStoppedK2', closeMidBatchStoppedK2],
        ['mmkvThrowReadNull', mmkvThrowReadNull],
        ['memFallbackOk', memFallbackOk],
        ['earlyAutoFlushed', earlyAutoFlushed],
        ['mmkvPreInitDeferred', mmkvPreInitNoTimer && mmkvPostInitHasTimer],
        ['closedBeforeReadyStayedMem', closedBeforeReadyStayedMem],
        ['f2ExplicitDemoteDurable', f2ExplicitDemoteDurable],
        ['f2DebounceDemoteDurable', f2DebounceDemoteDurable],
        ['f2MemDropSafe', f2MemDropSafe],
        ['f2QueuedCloseSafe', f2QueuedCloseSafe],
        ['g7ExpoSyncThrowNull', g7ExpoSyncThrowNull],
        ['g7AsyncSyncThrowNull', g7AsyncSyncThrowNull],
        ['h4InitialProxyDemoteOk', h4InitialProxyDemoteOk],
        ['h4RuntimeProxyDemoteOk', h4RuntimeProxyDemoteOk],
        ['i4EmptyDocFallbackToCacheOk', i4EmptyDocFallbackToCacheOk],
        ['m1ConcurrentProbeIsolationOk', m1ConcurrentProbeIsolationOk],
        ['m5CloseMidMigrationOk', m5CloseMidMigrationOk],
        ['n1ConcurrentSameNsOk', n1ConcurrentSameNsOk],
        ['n1CloseInFlightWriteOk', n1CloseInFlightWriteOk],
        ['c22ConcurrentEnoentHydrationOk', c22ConcurrentEnoentHydrationOk],
        ['c23ZeroOrphanTmpsOk', c23ZeroOrphanTmpsOk],
      ]
      const failedEdges = edgeChecks.filter(([, ok]) => !ok).map(([name]) => name)

      observe('result', {
        stateVal,
        queueVal,
        preVal,
        afterCloseUnchanged: afterCloseVal === stateVal,
        expoTmpMovesValid,
        backingConsistencyOk,
        failedEdges,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'four-tier storage chain invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'four-tier storage chain invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects non-atomic expo-file-system move',
      law: 'four-tier storage chain invariants',
      history: { constructed: 'mmkv-write-fail-demotes-to-expo-atomic-tmp' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), expoTmpMovesValid: false } }
            : o,
        ),
    },
  ],
})
