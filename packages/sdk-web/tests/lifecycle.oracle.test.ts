import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { attachBrowserLifecycle } from '../src/lifecycle.js'
import type { DocumentLifecycleTarget, LifecycleEventTarget } from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

type LifeAction =
  | { readonly kind: 'visibility'; readonly state: 'hidden' | 'visible' | 'prerender' }
  | { readonly kind: 'pagehide'; readonly persisted: boolean | 'missing-ev' }
  | { readonly kind: 'pageshow'; readonly persisted: boolean | 'missing-ev' }
  | { readonly kind: 'online' }
  | { readonly kind: 'offline' }
  | { readonly kind: 'detach' }

interface LifeHistory {
  readonly capturePageleave: boolean | undefined
  readonly hasWin: boolean
  readonly hasDoc: boolean
  readonly actions: ReadonlyArray<LifeAction>
}

const lifeActionArb: fc.Arbitrary<LifeAction> = fc.oneof(
  fc.record({
    kind: fc.constant('visibility' as const),
    state: fc.constantFrom('hidden' as const, 'visible' as const, 'prerender' as const),
  }),
  fc.record({
    kind: fc.constant('pagehide' as const),
    persisted: fc.constantFrom(true, false, 'missing-ev' as const),
  }),
  fc.record({
    kind: fc.constant('pageshow' as const),
    persisted: fc.constantFrom(true, false, 'missing-ev' as const),
  }),
  fc.record({ kind: fc.constant('online' as const) }),
  fc.record({ kind: fc.constant('offline' as const) }),
  fc.record({ kind: fc.constant('detach' as const) }),
)

const lifeHistoryArb: fc.Arbitrary<LifeHistory> = fc.record({
  capturePageleave: fc.constantFrom(true, false, undefined),
  hasWin: fc.boolean(),
  hasDoc: fc.boolean(),
  actions: fc.array(lifeActionArb, { minLength: 1, maxLength: 12 }),
})

function makeTarget(): {
  target: LifecycleEventTarget & { visibilityState?: string }
  emit: (type: string, ev?: unknown) => void
  count: () => number
  removeCalls: () => number
} {
  const map = new Map<string, Set<(ev?: unknown) => void>>()
  let removes = 0
  return {
    target: {
      visibilityState: 'visible',
      addEventListener(type, fn) {
        let s = map.get(type)
        if (!s) map.set(type, (s = new Set()))
        s.add(fn)
      },
      removeEventListener(type, fn) {
        removes++
        map.get(type)?.delete(fn)
      },
    },
    emit(type, ev) {
      for (const fn of [...(map.get(type) ?? [])]) fn(ev)
    },
    count() {
      let n = 0
      for (const s of map.values()) n += s.size
      return n
    },
    removeCalls() {
      return removes
    },
  }
}

oracleProperty({
  id: 'browser-lifecycle-coalescing-and-cleanup',
  owns: ['src/lifecycle.ts'],
  law: {
    statement:
      'attachBrowserLifecycle fires $pageleave once per visibility-hidden/pagehide cycle (re-armed on visibilitychange:visible OR BFCache pageshow({ persisted: true }), NOT on prerender or non-persisted pageshow; suppressed when capturePageleave=false), passes isFinal=!ev?.persisted on pagehide (including undefined event) and isFinal=false on visibilitychange:hidden, tolerates missing window or document targets, forwards online/offline transitions, and removes all listeners idempotently on detach.',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/lifecycle.ts',
    limits: 'Uses deterministic mock window/document EventTarget pairs.',
  },
  histories: {
    arbitrary: lifeHistoryArb,
    runs: 15,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'coalesced-pageleave',
      'rearmed-on-visible',
      'rearmed-on-bfcache-pageshow',
      'non-persisted-pageshow-keeps-coalesced',
      'prerender-keeps-coalesced',
      'bfcache-persisted-pagehide',
      'final-pagehide',
      'missing-event-pagehide',
      'online-offline-toggled',
      'detached-zero-listeners',
      'capture-pageleave-disabled',
      'missing-win-safe',
      'missing-doc-safe',
    ],
    constructed: [
      {
        name: 'hidden-prerender-pagehide-rearm-and-detach',
        enters: [
          'coalesced-pageleave',
          'prerender-keeps-coalesced',
          'rearmed-on-visible',
          'bfcache-persisted-pagehide',
          'final-pagehide',
          'missing-event-pagehide',
          'online-offline-toggled',
          'detached-zero-listeners',
        ],
        build: () => ({
          capturePageleave: true,
          hasWin: true,
          hasDoc: true,
          actions: [
            { kind: 'visibility' as const, state: 'hidden' as const },
            { kind: 'visibility' as const, state: 'prerender' as const },
            { kind: 'pagehide' as const, persisted: true },
            { kind: 'visibility' as const, state: 'visible' as const },
            { kind: 'pagehide' as const, persisted: 'missing-ev' as const },
            { kind: 'offline' as const },
            { kind: 'online' as const },
            { kind: 'detach' as const },
            { kind: 'detach' as const },
            { kind: 'pagehide' as const, persisted: false },
          ],
        }),
      },
      {
        name: 'bfcache-pageshow-rearms-pageleave-without-visibilitychange',
        enters: [
          'bfcache-persisted-pagehide',
          'non-persisted-pageshow-keeps-coalesced',
          'rearmed-on-bfcache-pageshow',
          'final-pagehide',
          'detached-zero-listeners',
        ],
        build: () => ({
          capturePageleave: undefined,
          hasWin: true,
          hasDoc: true,
          actions: [
            { kind: 'pagehide' as const, persisted: true },
            { kind: 'pageshow' as const, persisted: false },
            { kind: 'pageshow' as const, persisted: 'missing-ev' as const },
            { kind: 'pagehide' as const, persisted: true },
            { kind: 'pageshow' as const, persisted: true },
            { kind: 'pagehide' as const, persisted: false },
            { kind: 'detach' as const },
          ],
        }),
      },
      {
        name: 'capture-pageleave-false-missing-doc',
        enters: ['capture-pageleave-disabled', 'final-pagehide', 'missing-doc-safe', 'detached-zero-listeners'],
        build: () => ({
          capturePageleave: false,
          hasWin: true,
          hasDoc: false,
          actions: [
            { kind: 'pagehide' as const, persisted: false },
            { kind: 'detach' as const },
          ],
        }),
      },
      {
        name: 'missing-win-doc-only',
        enters: ['missing-win-safe', 'detached-zero-listeners'],
        build: () => ({
          capturePageleave: true,
          hasWin: false,
          hasDoc: true,
          actions: [
            { kind: 'visibility' as const, state: 'hidden' as const },
            { kind: 'visibility' as const, state: 'visible' as const },
            { kind: 'detach' as const },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    const capLeave = h.capturePageleave !== false
    let detached = false
    let left = false
    let leaves = 0
    const leaveSteps: number[] = []
    const unloads: boolean[] = []
    const onlineChanges: boolean[] = []

    for (const a of h.actions) {
      if (a.kind === 'detach') {
        detached = true
        leaveSteps.push(leaves)
        continue
      }
      if (detached) {
        leaveSteps.push(leaves)
        continue
      }
      if (a.kind === 'visibility') {
        if (h.hasDoc) {
          if (a.state === 'hidden') {
            if (capLeave && !left) {
              left = true
              leaves++
            }
            unloads.push(false)
          } else if (a.state === 'visible') {
            left = false
          }
        }
      } else if (a.kind === 'pagehide') {
        if (h.hasWin) {
          if (capLeave && !left) {
            left = true
            leaves++
          }
          unloads.push(a.persisted === 'missing-ev' ? true : !a.persisted)
        }
      } else if (a.kind === 'pageshow') {
        if (h.hasWin && a.persisted === true) left = false
      } else if (a.kind === 'online') {
        if (h.hasWin) onlineChanges.push(true)
      } else {
        if (h.hasWin) onlineChanges.push(false)
      }
      leaveSteps.push(leaves)
    }
    return { leaves, leaveSteps, unloads, onlineChanges, detached }
  },
  driver: (h, observe) => {
    try {
      const win = makeTarget()
      const doc = makeTarget()
      const winTarget = h.hasWin ? win.target : undefined
      const docTarget = h.hasDoc ? (doc.target as DocumentLifecycleTarget) : undefined
      let leaves = 0
      const leaveSteps: number[] = []
      const unloads: boolean[] = []
      const onlineChanges: boolean[] = []

      if (!h.hasWin) observe('reach', 'missing-win-safe')
      if (!h.hasDoc) observe('reach', 'missing-doc-safe')

      const detach = attachBrowserLifecycle(
        { window: winTarget, document: docTarget },
        () => leaves++,
        (isFinal) => unloads.push(isFinal),
        (on) => onlineChanges.push(on),
        h.capturePageleave,
      )

      let detached = false
      let sawHidden = false
      let sawPrerenderAfterHidden = false
      let sawPagehideLeft = false
      let sawNonPersistedShowAfterLeave = false
      let sawPersistedShowAfterLeave = false
      let idempotentDetachOk = true

      for (const a of h.actions) {
        if (a.kind === 'detach') {
          const beforeRem = win.removeCalls() + doc.removeCalls()
          detach()
          const afterRem = win.removeCalls() + doc.removeCalls()
          if (detached && afterRem !== beforeRem) idempotentDetachOk = false
          detached = true
          if (win.count() === 0 && doc.count() === 0) observe('reach', 'detached-zero-listeners')
          leaveSteps.push(leaves)
          continue
        }
        if (a.kind === 'visibility') {
          doc.target.visibilityState = a.state
          doc.emit('visibilitychange')
          if (!detached && h.hasDoc) {
            if (a.state === 'hidden') sawHidden = true
            else if (a.state === 'prerender' && sawHidden) sawPrerenderAfterHidden = true
            else if (a.state === 'visible' && sawHidden) observe('reach', 'rearmed-on-visible')
          }
        } else if (a.kind === 'pagehide') {
          const beforeLeaves = leaves
          win.emit('pagehide', a.persisted === 'missing-ev' ? undefined : { persisted: a.persisted })
          if (!detached && h.hasWin) {
            if (a.persisted === 'missing-ev') {
              observe('reach', 'missing-event-pagehide')
              observe('reach', 'final-pagehide')
            } else if (a.persisted) {
              observe('reach', 'bfcache-persisted-pagehide')
            } else {
              observe('reach', 'final-pagehide')
            }
            if (sawHidden && h.capturePageleave !== false && leaves === beforeLeaves) {
              observe('reach', 'coalesced-pageleave')
              if (sawPrerenderAfterHidden) observe('reach', 'prerender-keeps-coalesced')
            }
            if (sawNonPersistedShowAfterLeave && h.capturePageleave !== false && leaves === beforeLeaves) {
              observe('reach', 'non-persisted-pageshow-keeps-coalesced')
            }
            if (sawPersistedShowAfterLeave && h.capturePageleave !== false && leaves === beforeLeaves + 1) {
              observe('reach', 'rearmed-on-bfcache-pageshow')
              sawPersistedShowAfterLeave = false
            }
            if (leaves > beforeLeaves) sawPagehideLeft = true
          }
        } else if (a.kind === 'pageshow') {
          win.emit('pageshow', a.persisted === 'missing-ev' ? undefined : { persisted: a.persisted })
          if (!detached && h.hasWin && sawPagehideLeft) {
            if (a.persisted === true) {
              sawPersistedShowAfterLeave = true
              sawNonPersistedShowAfterLeave = false
            } else {
              sawNonPersistedShowAfterLeave = true
            }
          }
        } else if (a.kind === 'online') {
          win.emit('online')
          if (!detached && h.hasWin) observe('reach', 'online-offline-toggled')
        } else {
          win.emit('offline')
          if (!detached && h.hasWin) observe('reach', 'online-offline-toggled')
        }
        leaveSteps.push(leaves)
      }
      if (h.capturePageleave === false && unloads.length > 0 && leaves === 0) {
        observe('reach', 'capture-pageleave-disabled')
      }
      detach()
      const remAfterFirstFinalDetach = win.removeCalls() + doc.removeCalls()
      detach()
      if (win.removeCalls() + doc.removeCalls() !== remAfterFirstFinalDetach) {
        idempotentDetachOk = false
      }

      observe('result', {
        leaves,
        leaveSteps,
        unloads,
        onlineChanges,
        detached,
        remainingListeners: win.count() + doc.count(),
        idempotentDetachOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'browser lifecycle state machine', crash, undefined) ?? pass
    const actual = getObs(trace, 'result') as
      | {
          leaves: number
          leaveSteps: number[]
          unloads: boolean[]
          onlineChanges: boolean[]
          detached: boolean
          remainingListeners: number
          idempotentDetachOk: boolean
        }
      | undefined
    if (!actual) return differs('result', 'lifecycle result present', actual, expected) ?? pass
    if (actual.remainingListeners !== 0) {
      return differs('remainingListeners', 'detach removes all listeners', actual.remainingListeners, 0) ?? pass
    }
    if (!actual.idempotentDetachOk) {
      return differs('idempotentDetachOk', 'detach is idempotent', actual.idempotentDetachOk, true) ?? pass
    }
    return (
      differs(
        'lifecycle',
        'browser lifecycle state machine',
        {
          leaves: actual.leaves,
          leaveSteps: actual.leaveSteps,
          unloads: actual.unloads,
          onlineChanges: actual.onlineChanges,
          detached: actual.detached,
        },
        expected,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects double pageleave without visible reset',
      law: 'browser lifecycle state machine',
      history: { constructed: 'hidden-prerender-pagehide-rearm-and-detach' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), leaves: 99 } }
            : o,
        ),
    },
  ],
})
