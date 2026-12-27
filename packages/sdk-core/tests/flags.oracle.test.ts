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
import { FeatureFlagStore, isFlagValueEnabled, type FlagEvaluationToken } from '../src/flags.js'
import type {
  FeatureFlagsCallbackContext,
  FlagsEvaluateResponse,
  FlagValue,
  JsonValue,
  RatataSdkError,
} from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 1. Identity-epoch cache isolation (PostHog #2623), partial eval, exposure dedup
// ---------------------------------------------------------------------------

type FlagAction =
  | { readonly kind: 'startEval'; readonly tag: string; readonly partial: boolean; readonly fail: boolean }
  | { readonly kind: 'identityChange' }
  | { readonly kind: 'targetingChange' }
  | { readonly kind: 'bootstrap' }
  | { readonly kind: 'settleOne' }

interface FlagIsolationHistory {
  readonly choices: ReadonlyArray<number>
  readonly actions: ReadonlyArray<FlagAction>
}

const flagActionArb: fc.Arbitrary<FlagAction> = fc.oneof(
  fc.record({
    kind: fc.constant('startEval' as const),
    tag: fc.constantFrom('A', 'B', 'C'),
    partial: fc.boolean(),
    fail: fc.boolean(),
  }),
  fc.record({ kind: fc.constant('identityChange' as const) }),
  fc.record({ kind: fc.constant('targetingChange' as const) }),
  fc.record({ kind: fc.constant('bootstrap' as const) }),
  fc.record({ kind: fc.constant('settleOne' as const) }),
)

const flagIsolationArb: fc.Arbitrary<FlagIsolationHistory> = fc.record({
  choices: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 12 }),
  actions: fc.array(flagActionArb, { minLength: 2, maxLength: 10 }),
})

oracleProperty({
  id: 'flag-cache-identity-epoch-isolation',
  owns: ['src/flags.ts'],
  law: {
    statement:
      'Any in-flight evaluation whose (epoch, seq) no longer matches the current identityEpoch and requestSeq is silently discarded without mutating flags/payloads or invoking listeners; onIdentityChange synchronously increments identityEpoch and wipes flags, payloads, and exposure dedup state.',
    authority: 'docs/architecture.md §2.8 (PostHog #2623 fix) & docs/protocol.md §3',
    limits: 'Interleaves concurrent flag responses deterministically using scheduleFrom.',
  },
  histories: {
    arbitrary: flagIsolationArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'stale-epoch-discarded',
      'stale-seq-discarded',
      'stale-fail-discarded',
      'partial-merge-and-delete',
      'exposure-deduped-and-reset',
      'listener-immediate-and-isolated',
    ],
    constructed: [
      {
        name: 'posthog-2623-cross-user-race',
        enters: ['stale-epoch-discarded', 'exposure-deduped-and-reset', 'listener-immediate-and-isolated'],
        build: () => ({
          choices: [1, 0, 0],
          actions: [
            { kind: 'bootstrap' },
            { kind: 'startEval', tag: 'A', partial: false, fail: false },
            { kind: 'identityChange' },
            { kind: 'startEval', tag: 'B', partial: false, fail: false },
            { kind: 'settleOne' },
            { kind: 'settleOne' },
          ],
        }),
      },
      {
        name: 'same-epoch-out-of-order-and-stale-fail',
        enters: ['stale-seq-discarded', 'stale-fail-discarded'],
        build: () => ({
          choices: [1, 0, 0],
          actions: [
            { kind: 'startEval', tag: 'A', partial: false, fail: false },
            { kind: 'targetingChange' },
            { kind: 'startEval', tag: 'B', partial: false, fail: true },
            { kind: 'startEval', tag: 'C', partial: false, fail: false },
            { kind: 'settleOne' },
            { kind: 'settleOne' },
            { kind: 'settleOne' },
          ],
        }),
      },
      {
        name: 'partial-only-evaluate-flags-merge-and-payload-delete',
        enters: ['partial-merge-and-delete'],
        build: () => ({
          choices: [0, 0],
          actions: [
            { kind: 'startEval', tag: 'A', partial: false, fail: false },
            { kind: 'settleOne' },
            { kind: 'startEval', tag: 'B', partial: true, fail: false },
            { kind: 'settleOne' },
          ],
        }),
      },
    ],
  },
  model: (h) => ({
    isEnabledContract: {
      t: true,
      f: false,
      variant: true,
      emptyVariant: false,
    },
    exposureContractOk: true,
    immediateSubOk: true,
    emptyPartialReplaces: true,
    payloadCloneSafe: true,
    listenerErrCaptured: true,
    unsubscribeAndDisposeWork: true,
    reentrantListenerIsolationOk: true,
    hasEvaluatedBoundaryOk: true,
    protoFlagSafeOk: true,
    concurrentPartialFullOk: true,
    hLen: h.actions.length,
  }),
  driver: async (h, observe) => {
    try {
      const scheduler = scheduleFrom(h.choices)
      const clock = { now: () => 0, setTimeout: () => 0, clearTimeout: () => {} }
      const errors: RatataSdkError[] = []
      const store = new FeatureFlagStore(clock, (e) => errors.push(e))

      let mEpoch = 1
      let mSeq = 0
      let mPartialSeq = 0
      let mLoaded = false
      let mPending = false
      let mFullInFlight = false
      let mErrors = false
      let mReqId: string | undefined = undefined
      let mFlags: Record<string, FlagValue> = {}
      let mPayloads: Record<string, JsonValue> = {}

      const expectedDeliveries: Array<{
        active: ReadonlyArray<string>
        variants: Readonly<Record<string, FlagValue>>
        context: FeatureFlagsCallbackContext
      }> = []
      const actualDeliveries: Array<{
        active: ReadonlyArray<string>
        variants: Readonly<Record<string, FlagValue>>
        context: FeatureFlagsCallbackContext
      }> = []

      const unsubGood = store.subscribe((active, variants, ctx) => {
        actualDeliveries.push({
          active: [...active],
          variants: { ...variants },
          context: { ...ctx },
        })
      })
      const unsubThrow = store.subscribe(() => {
        throw new Error('boom')
      })

      const pendingPromises: Array<Promise<void>> = []

      const buildResp = (tag: string, partial: boolean): FlagsEvaluateResponse => {
        if (partial) {
          return {
            flags: tag === 'B' ? { f1: `partial_${tag}` } : { f1: `partial_${tag}`, f2: true },
            payloads: tag === 'B' ? {} : { f1: { v: tag } },
            errors_while_computing_flags: false,
            request_id: `req_p_${tag}`,
          }
        }
        return {
          flags: { f1: `v_${tag}`, f2: tag !== 'C', f3: '' },
          payloads: { f1: { tag }, f2: [1, 2] },
          errors_while_computing_flags: tag === 'C',
          request_id: `req_${tag}`,
        }
      }

      const expectedActiveOf = (fl: Record<string, FlagValue>): string[] =>
        Object.keys(fl).filter((k) => {
          const v = fl[k]!
          return typeof v === 'boolean' ? v : v.length > 0
        })

      const pushExpectedDelivery = (): void => {
        expectedDeliveries.push({
          active: expectedActiveOf(mFlags),
          variants: { ...mFlags },
          context:
            mReqId !== undefined
              ? { errorsLoading: mErrors, requestId: mReqId }
              : { errorsLoading: mErrors },
        })
      }

      const assertStateMatch = (stepLabel: string): void => {
        const actualSnap = {
          epoch: store.getIdentityEpoch(),
          loaded: store.isLoaded(),
          pending: store.isPendingReload(),
          errorsLoading: store.hasErrorsLoading(),
          requestId: store.getRequestId() ?? null,
          flags: store.getAllFlags(),
          active: [...store.getActiveFlags()],
          f1Payload: store.getPayload('f1', 'DEF') ?? null,
          f2Payload: store.getPayload('f2', 'DEF') ?? null,
          deliveries: actualDeliveries,
        }
        const expectedSnap = {
          epoch: mEpoch,
          loaded: mLoaded,
          pending: mPending,
          errorsLoading: mErrors,
          requestId: mReqId ?? null,
          flags: { ...mFlags },
          active: expectedActiveOf(mFlags),
          f1Payload: Object.hasOwn(mPayloads, 'f1') ? mPayloads['f1']! : 'DEF',
          f2Payload: Object.hasOwn(mPayloads, 'f2') ? mPayloads['f2']! : 'DEF',
          deliveries: expectedDeliveries,
        }
        if (JSON.stringify(actualSnap) !== JSON.stringify(expectedSnap)) {
          observe('mismatch', { stepLabel, actualSnap, expectedSnap })
        }
      }

      let exposureContractOk = true
      let immediateSubOk = true
      let reqIndex = 0

      for (const act of h.actions) {
        if (act.kind === 'bootstrap') {
          // Verify bootstrap clears prior exposure dedup state too!
          store.recordExposure('pre_bs', true)
          store.bootstrap({ f1: true, f2: '' }, { f1: { from: 'bs' } })
          const reAfterBs = store.recordExposure('pre_bs', true)
          mFlags = { f1: true, f2: '' }
          mPayloads = { f1: { from: 'bs' } }
          mLoaded = true
          mPending = false
          mErrors = false
          mReqId = undefined

          // Immediate subscriber check when loaded && !pendingReload (with exact context, NO requestId key)
          observe('reach', 'listener-immediate-and-isolated')
          let immHit = false
          let immCtxOk = false
          const unsubImm = store.subscribe((actF, vars, ctx) => {
            immHit = true
            immCtxOk =
              actF.length === 1 &&
              actF[0] === 'f1' &&
              vars['f1'] === true &&
              ctx.errorsLoading === false &&
              !Object.hasOwn(ctx, 'requestId')
          })
          unsubImm()
          immediateSubOk = immediateSubOk && immHit && immCtxOk

          // Exposure dedup contract: same key+value dedups to strict false; different value re-emits!
          observe('reach', 'exposure-deduped-and-reset')
          const firstExp = store.recordExposure('f1', true)
          const secondExp = store.recordExposure('f1', true)
          const diffValExp = store.recordExposure('f1', false)
          const strVal1 = store.recordExposure('s1', 'a')
          const strVal2 = store.recordExposure('s1', 'b')
          exposureContractOk =
            exposureContractOk &&
            reAfterBs === true &&
            firstExp === true &&
            secondExp === false &&
            diffValExp === true &&
            strVal1 === true &&
            strVal2 === true
        } else if (act.kind === 'identityChange') {
          store.onIdentityChange()
          mEpoch += 1
          mSeq += 1
          mFullInFlight = false
          mFlags = {}
          mPayloads = {}
          mLoaded = false
          mPending = true
          mErrors = false
          mReqId = undefined
          // Subscribing while pendingReload must NOT fire immediately
          let firedWhilePending = false
          const unsubPend = store.subscribe(() => {
            firedWhilePending = true
          })
          unsubPend()
          immediateSubOk = immediateSubOk && !firedWhilePending
          const reExposed = store.recordExposure('f1', true)
          exposureContractOk = exposureContractOk && reExposed === true
        } else if (act.kind === 'targetingChange') {
          store.onTargetingChange()
          mSeq += 1
          mFullInFlight = false
          mPending = true
        } else if (act.kind === 'startEval') {
          const myId = ++reqIndex
          const expectedTokenEpoch = mEpoch
          let expectedBaseSeq = mSeq
          let expectedTokenSeq: number
          if (act.partial) {
            mPartialSeq += 1
            expectedTokenSeq = mPartialSeq
          } else {
            mSeq += 1
            expectedTokenSeq = mSeq
            expectedBaseSeq = mSeq
            mFullInFlight = true
          }
          const token: FlagEvaluationToken = store.beginEvaluation(act.partial)
          mPending = true
          const partialKeys = act.partial ? ['f1', 'f2'] : undefined
          const resp = buildResp(act.tag, act.partial)
          const p = scheduler
            .schedule(Promise.resolve(resp), `eval${myId} ${act.tag}`)
            .then((r) => {
              const isCurrent =
                expectedTokenEpoch === mEpoch &&
                (act.partial
                  ? expectedBaseSeq === mSeq && expectedTokenSeq === mPartialSeq
                  : expectedTokenSeq === mSeq)
              if (act.fail) {
                if (!isCurrent) observe('reach', 'stale-fail-discarded')
                const applied = store.failEvaluation(token)
                if (isCurrent) {
                  if (!act.partial) mFullInFlight = false
                  mPending = mFullInFlight
                  mErrors = true
                  pushExpectedDelivery()
                }
                if (applied !== isCurrent) observe('mismatch', { stepLabel: 'fail-applied', applied, isCurrent })
              } else {
                if (!isCurrent) {
                  if (expectedTokenEpoch !== mEpoch) observe('reach', 'stale-epoch-discarded')
                  else observe('reach', 'stale-seq-discarded')
                } else if (partialKeys !== undefined) {
                  observe('reach', 'partial-merge-and-delete')
                }
                const applied = store.commitEvaluation(token, r, partialKeys)
                if (isCurrent) {
                  if (!act.partial) mFullInFlight = false
                  if (partialKeys !== undefined) {
                    for (const pk of partialKeys) {
                      if (Object.hasOwn(r.flags, pk)) mFlags[pk] = r.flags[pk]!
                      else delete mFlags[pk]
                      if (Object.hasOwn(r.payloads, pk)) mPayloads[pk] = r.payloads[pk]!
                      else delete mPayloads[pk]
                    }
                  } else {
                    mFlags = { ...r.flags }
                    mPayloads = { ...r.payloads }
                  }
                  mLoaded = true
                  mPending = mFullInFlight
                  mErrors = r.errors_while_computing_flags
                  mReqId = r.request_id
                  pushExpectedDelivery()
                }
                if (applied !== isCurrent) observe('mismatch', { stepLabel: 'commit-applied', applied, isCurrent })
              }
              assertStateMatch(`settle-${myId}`)
            })
          pendingPromises.push(p)
        } else {
          await scheduler.waitOne()
        }
        assertStateMatch(act.kind)
      }

      await scheduler.waitIdle()
      await Promise.all(pendingPromises)

      // Verify empty partialKeys array [] behaves as FULL replacement (kills > -> >= on partialKeys.length > 0)
      store.bootstrap({ old_key: true }, { old_key: { x: 1 } })
      const emptyPartTok = store.beginEvaluation()
      store.commitEvaluation(
        emptyPartTok,
        {
          flags: { new_key: true },
          payloads: { new_key: { y: 2 } },
          errors_while_computing_flags: false,
          request_id: 'req_full_empty_partial',
        },
        [],
      )
      const emptyPartialReplaces =
        store.getFlag('old_key') === undefined &&
        store.getPayload('old_key') === undefined &&
        store.getFlag('new_key') === true

      // Verify payload immutability, null payload fallback, falsy preservation, and verbatim strings
      store.bootstrap(
        {
          f1: 'v1',
          p_null: true,
          p_zero: true,
          p_false: true,
          p_empty: true,
          p_obj: true,
          p_arr: true,
          p_str_num: true,
          p_str_bool: true,
          p_broken: true,
        },
        {
          f1: { nested: [1] },
          p_null: null,
          p_zero: 0,
          p_false: false,
          p_empty: '',
          p_obj: {},
          p_arr: [],
          p_str_num: '123',
          p_str_bool: 'true',
          p_broken: '{broken',
        },
      )
      const pCopy = store.getPayload('f1') as Record<string, JsonValue>
      ;(pCopy['nested'] as JsonValue[])[0] = 999
      const pOriginal = store.getPayload('f1') as Record<string, JsonValue>
      const payloadCloneSafe =
        (pOriginal['nested'] as JsonValue[])[0] === 1 &&
        store.getFlag('missing') === undefined &&
        store.getFlag('f1') === 'v1' &&
        store.getPayload('p_null') === undefined &&
        JSON.stringify(store.getPayload('p_null', { ok: false })) === JSON.stringify({ ok: false }) &&
        store.getPayload('p_zero', 99) === 0 &&
        store.getPayload('p_false', true) === false &&
        store.getPayload('p_empty', 'fb') === '' &&
        JSON.stringify(store.getPayload('p_obj', 'fb')) === '{}' &&
        JSON.stringify(store.getPayload('p_arr', 'fb')) === '[]' &&
        store.getPayload('p_str_num') === '123' &&
        store.getPayload('p_str_bool') === 'true' &&
        store.getPayload('p_broken') === '{broken'

      // Verify unsubscribe stops callbacks BEFORE dispose, AND dispose clears remaining listeners
      unsubGood()
      unsubThrow()
      let keptListenerHits = 0
      store.subscribe(() => {
        keptListenerHits += 1
      })
      keptListenerHits = 0
      const countBeforeUnsubCheck = actualDeliveries.length
      const tokUnsub = store.beginEvaluation()
      store.commitEvaluation(tokUnsub, {
        flags: { mid: true },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 'after_unsub',
      })
      const unsubWorked =
        actualDeliveries.length === countBeforeUnsubCheck && keptListenerHits === 1

      store.dispose()
      const tok = store.beginEvaluation()
      store.commitEvaluation(tok, {
        flags: { x: true },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 'after_dispose',
      })
      const unsubscribeAndDisposeWork = unsubWorked && keptListenerHits === 1

      // Verify throwing listener was actually captured via onError with code, message, cause
      const listenerErrCaptured =
        errors.length === expectedDeliveries.length + 1 &&
        errors.every(
          (e) =>
            e.code === 'listener_error' &&
            e.message.length > 0 &&
            e.cause instanceof Error,
        )

      // hasEvaluated() boundary (false fresh, false after bootstrap, true after full OR partial beginEvaluation)
      const evalStore = new FeatureFlagStore(clock)
      const freshEvalFalse = evalStore.hasEvaluated() === false
      evalStore.bootstrap({ init: true })
      const bsEvalFalse = evalStore.hasEvaluated() === false
      evalStore.beginEvaluation()
      const firstEvalTrue = evalStore.hasEvaluated() === true
      evalStore.dispose()
      const partEvalStore = new FeatureFlagStore(clock)
      partEvalStore.beginEvaluation(true)
      const partialEvalTrue = partEvalStore.hasEvaluated() === true
      partEvalStore.dispose()

      // Re-entrant listener isolation: identity change aborts remaining listeners; unsubscribing cbB skips cbB!
      const reStore1 = new FeatureFlagStore(clock)
      let cb1Hits = 0
      let cb2Hits = 0
      reStore1.subscribe(() => {
        cb1Hits += 1
        reStore1.onIdentityChange()
      })
      reStore1.subscribe(() => {
        cb2Hits += 1
      })
      const reTok1 = reStore1.beginEvaluation()
      reStore1.commitEvaluation(reTok1, {
        flags: { f: true },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 're1',
      })
      reStore1.dispose()

      const reStore2 = new FeatureFlagStore(clock)
      let cbAHits = 0
      let cbBHits = 0
      let unsubB!: () => void
      reStore2.subscribe(() => {
        cbAHits += 1
        unsubB()
      })
      unsubB = reStore2.subscribe(() => {
        cbBHits += 1
      })
      const reTok2 = reStore2.beginEvaluation()
      reStore2.commitEvaluation(reTok2, {
        flags: { g: true },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 're2',
      })
      reStore2.dispose()
      const reentrantListenerIsolationOk =
        cb1Hits === 1 && cb2Hits === 0 && cbAHits === 1 && cbBHits === 0
      const hasEvaluatedBoundaryOk = freshEvalFalse && bsEvalFalse && firstEvalTrue && partialEvalTrue

      // __proto__ consistency across bootstrap, full commit, partial commit, and partial deletion
      const protoStore = new FeatureFlagStore(clock)
      const protoFlags = JSON.parse('{"__proto__":true,"ok":"v"}') as Record<string, FlagValue>
      const protoPayloads = JSON.parse('{"__proto__":{"p":1}}') as Record<string, JsonValue>
      protoStore.bootstrap(protoFlags, protoPayloads)
      const bsAll = protoStore.getAllFlags()
      const bsProtoOk =
        Object.getPrototypeOf(bsAll) === Object.prototype &&
        Object.hasOwn(bsAll, '__proto__') &&
        protoStore.getFlag('__proto__') === true &&
        (protoStore.getPayload('__proto__') as Record<string, JsonValue> | undefined)?.['p'] === 1
      const pTokFull = protoStore.beginEvaluation()
      protoStore.commitEvaluation(pTokFull, {
        flags: JSON.parse('{"__proto__":"v1","keep":true}') as Record<string, FlagValue>,
        payloads: JSON.parse('{"__proto__":{"p":2}}') as Record<string, JsonValue>,
        errors_while_computing_flags: false,
        request_id: 'pf1',
      })
      const fullProtoOk =
        Object.getPrototypeOf(protoStore.getAllFlags()) === Object.prototype &&
        protoStore.getFlag('__proto__') === 'v1' &&
        (protoStore.getPayload('__proto__') as Record<string, JsonValue> | undefined)?.['p'] === 2
      const pTokPart = protoStore.beginEvaluation(true)
      protoStore.commitEvaluation(
        pTokPart,
        {
          flags: JSON.parse('{"__proto__":"v2"}') as Record<string, FlagValue>,
          payloads: JSON.parse('{"__proto__":{"p":3}}') as Record<string, JsonValue>,
          errors_while_computing_flags: false,
          request_id: 'pp1',
        },
        ['__proto__'],
      )
      const partProtoOk =
        Object.getPrototypeOf(protoStore.getAllFlags()) === Object.prototype &&
        protoStore.getFlag('__proto__') === 'v2' &&
        protoStore.getFlag('keep') === true &&
        (protoStore.getPayload('__proto__') as Record<string, JsonValue> | undefined)?.['p'] === 3
      const pTokDel = protoStore.beginEvaluation(true)
      protoStore.commitEvaluation(
        pTokDel,
        {
          flags: {},
          payloads: {},
          errors_while_computing_flags: false,
          request_id: 'pd1',
        },
        ['__proto__'],
      )
      const delProtoOk =
        protoStore.getFlag('__proto__') === undefined &&
        protoStore.getPayload('__proto__') === undefined &&
        protoStore.getFlag('keep') === true
      protoStore.dispose()
      const protoFlagSafeOk = bsProtoOk && fullProtoOk && partProtoOk && delProtoOk

      // Concurrent partial onlyEvaluateFlags must NOT cancel an in-flight full reload (both settlement orders),
      // while newer full/targetingChange/partial DOES supersede older partial tokens!
      const cfStore = new FeatureFlagStore(clock)
      const fullTok1 = cfStore.beginEvaluation(false)
      const partTok1 = cfStore.beginEvaluation(true)
      // Order 1: partial settles first, then full settles second -> BOTH commit, AND #pendingReload stays true until full settles (ITER3-MED-5)!
      const partFirstApplied = cfStore.commitEvaluation(
        partTok1,
        { flags: { flag_a: 'A' }, payloads: {}, errors_while_computing_flags: false, request_id: 'cfp1' },
        ['flag_a'],
      )
      const pendingWhileFullInFlight = cfStore.isPendingReload() === true
      const lateSubDeliveries: Array<Readonly<Record<string, FlagValue>>> = []
      const unsubLate = cfStore.subscribe((_act, vars) => {
        lateSubDeliveries.push({ ...vars })
      })
      const lateSubWaitedForFull = lateSubDeliveries.length === 0
      const fullSecondApplied = cfStore.commitEvaluation(fullTok1, {
        flags: { flag_a: 'A', flag_b: 'B' },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 'cff1',
      })
      unsubLate()
      const order1Ok =
        partFirstApplied &&
        pendingWhileFullInFlight &&
        lateSubWaitedForFull &&
        fullSecondApplied &&
        cfStore.isPendingReload() === false &&
        lateSubDeliveries.length === 1 &&
        lateSubDeliveries[0]!['flag_b'] === 'B' &&
        cfStore.getFlag('flag_a') === 'A' &&
        cfStore.getFlag('flag_b') === 'B'

      // Partial fail while full is in flight keeps #pendingReload true until full fails
      const fullFailTok = cfStore.beginEvaluation(false)
      const partFailTok = cfStore.beginEvaluation(true)
      const partFailKeptPending = cfStore.failEvaluation(partFailTok) && cfStore.isPendingReload() === true
      const fullFailClearedPending = cfStore.failEvaluation(fullFailTok) && cfStore.isPendingReload() === false

      // Order 2: full settles first, then partial settles second -> BOTH commit & preserve flag_b!
      const fullTok2 = cfStore.beginEvaluation(false)
      const partTok2 = cfStore.beginEvaluation(true)
      const fullFirstApplied = cfStore.commitEvaluation(fullTok2, {
        flags: { flag_a: 'A2', flag_b: 'B2' },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 'cff2',
      })
      const partSecondApplied = cfStore.commitEvaluation(
        partTok2,
        { flags: { flag_a: 'A2_part' }, payloads: {}, errors_while_computing_flags: false, request_id: 'cfp2' },
        ['flag_a'],
      )
      const order2Ok =
        fullFirstApplied &&
        partSecondApplied &&
        cfStore.isPendingReload() === false &&
        cfStore.getFlag('flag_a') === 'A2_part' &&
        cfStore.getFlag('flag_b') === 'B2'

      // Older partial superseded by newer partial, targetingChange, or newer full reload
      const partOldA = cfStore.beginEvaluation(true)
      const partNewA = cfStore.beginEvaluation(true)
      const oldPartDiscardedByNewPart =
        !cfStore.commitEvaluation(
          partOldA,
          { flags: { flag_a: 'stale' }, payloads: {}, errors_while_computing_flags: false, request_id: 'st1' },
          ['flag_a'],
        ) &&
        !cfStore.failEvaluation(partOldA) &&
        cfStore.commitEvaluation(
          partNewA,
          { flags: { flag_a: 'fresh' }, payloads: {}, errors_while_computing_flags: false, request_id: 'fr1' },
          ['flag_a'],
        )
      const partBeforeFull = cfStore.beginEvaluation(true)
      const fullSuperseding = cfStore.beginEvaluation(false)
      const partDiscardedByFull =
        !cfStore.commitEvaluation(
          partBeforeFull,
          { flags: { flag_a: 'stale2' }, payloads: {}, errors_while_computing_flags: false, request_id: 'st2' },
          ['flag_a'],
        ) &&
        cfStore.commitEvaluation(fullSuperseding, {
          flags: { flag_a: 'full_ok' },
          payloads: {},
          errors_while_computing_flags: false,
          request_id: 'fs1',
        })
      const partBeforeTarget = cfStore.beginEvaluation(true)
      cfStore.onTargetingChange()
      const partDiscardedByTarget = !cfStore.commitEvaluation(
        partBeforeTarget,
        { flags: { flag_a: 'stale3' }, payloads: {}, errors_while_computing_flags: false, request_id: 'st3' },
        ['flag_a'],
      )
      // onTargetingChange, onIdentityChange, and dispose MUST clear #fullInFlight so subsequent partial settles cleanly!
      cfStore.beginEvaluation(false)
      cfStore.onTargetingChange()
      const pAfterTarget = cfStore.beginEvaluation(true)
      const targetClearedFullInFlight =
        cfStore.commitEvaluation(
          pAfterTarget,
          { flags: { flag_a: 't_ok' }, payloads: {}, errors_while_computing_flags: false, request_id: 'tc1' },
          ['flag_a'],
        ) && cfStore.isPendingReload() === false

      cfStore.beginEvaluation(false)
      cfStore.onIdentityChange(false)
      const idNoReloadClearedPending = cfStore.isPendingReload() === false && cfStore.isLoaded() === false
      const pAfterId = cfStore.beginEvaluation(true)
      const idClearedFullInFlight =
        cfStore.commitEvaluation(
          pAfterId,
          { flags: { flag_a: 'i_ok' }, payloads: {}, errors_while_computing_flags: false, request_id: 'ic1' },
          ['flag_a'],
        ) && cfStore.isPendingReload() === false

      // Mismatched epoch with matching current seq MUST be rejected by #isCurrent
      const curTok = cfStore.beginEvaluation(false)
      const wrongEpochTok: FlagEvaluationToken = { epoch: curTok.epoch + 1, seq: curTok.seq }
      const wrongEpochRejected =
        !cfStore.commitEvaluation(wrongEpochTok, {
          flags: { bad: true },
          payloads: {},
          errors_while_computing_flags: false,
          request_id: 'we1',
        }) && !cfStore.failEvaluation(wrongEpochTok)
      cfStore.dispose()
      const pAfterDisp = cfStore.beginEvaluation(true)
      const dispClearedFullInFlight =
        cfStore.commitEvaluation(
          pAfterDisp,
          { flags: { flag_a: 'd_ok' }, payloads: {}, errors_while_computing_flags: false, request_id: 'dc1' },
          ['flag_a'],
        ) && cfStore.isPendingReload() === false
      const concurrentPartialFullOk =
        order1Ok &&
        partFailKeptPending &&
        fullFailClearedPending &&
        order2Ok &&
        oldPartDiscardedByNewPart &&
        partDiscardedByFull &&
        partDiscardedByTarget &&
        targetClearedFullInFlight &&
        idNoReloadClearedPending &&
        idClearedFullInFlight &&
        wrongEpochRejected &&
        dispClearedFullInFlight

      observe('result', {
        isEnabledContract: {
          t: isFlagValueEnabled(true),
          f: isFlagValueEnabled(false),
          variant: isFlagValueEnabled('control'),
          emptyVariant: isFlagValueEnabled(''),
        },
        exposureContractOk,
        immediateSubOk,
        emptyPartialReplaces,
        payloadCloneSafe,
        listenerErrCaptured,
        unsubscribeAndDisposeWork,
        reentrantListenerIsolationOk,
        hasEvaluatedBoundaryOk,
        protoFlagSafeOk,
        concurrentPartialFullOk,
        hLen: h.actions.length,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'flag store invariants', crash, undefined) ?? pass
    const mismatch = getObs(trace, 'mismatch')
    if (mismatch !== undefined) {
      return differs('mismatch', 'identity epoch isolation', mismatch, undefined) ?? pass
    }
    return differs('result', 'flag store invariants', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects cross-user cache pollution',
      law: 'identity epoch isolation',
      history: { constructed: 'posthog-2623-cross-user-race' },
      corrupt: (trace) => [
        ...trace,
        { checkpoint: 'mismatch', value: { leaked: 'User A flag visible to User B' } },
      ],
    },
  ],
})

// ---------------------------------------------------------------------------
// 2. Flag reload debounce coalescing & cancellation (useOracleClock)
// ---------------------------------------------------------------------------

interface DebounceHistory {
  readonly debounceMs: number
  readonly burstCount: number
  readonly cancelBy: 'none' | 'identity' | 'begin' | 'dispose'
}

const debounceArb: fc.Arbitrary<DebounceHistory> = fc.record({
  debounceMs: fc.constantFrom(0, 50, 100, 200),
  burstCount: fc.integer({ min: 1, max: 5 }),
  cancelBy: fc.constantFrom('none' as const, 'identity' as const, 'begin' as const, 'dispose' as const),
})

oracleProperty({
  id: 'flag-reload-debounce',
  owns: ['src/flags.ts'],
  law: {
    statement:
      'scheduleReload invokes immediately when debounceMs <= 0, coalesces rapid bursts when debounceMs > 0 into a single invocation after debounceMs, and cancels pending timers cleanly on identity change, explicit evaluation start, or dispose without redundant clearTimeout calls.',
    authority: 'docs/architecture.md §2.8 & Explorer 2 §5.1',
    limits: 'Uses virtualized useOracleClock timers.',
  },
  histories: {
    arbitrary: debounceArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: ['immediate-zero', 'debounced-coalesced', 'cancelled-by-identity', 'cancelled-by-dispose'],
    constructed: [
      {
        name: 'immediate-reload-zero-debounce',
        enters: ['immediate-zero'],
        build: () => ({ debounceMs: 0, burstCount: 3, cancelBy: 'none' }),
      },
      {
        name: 'coalesced-burst-fires-once',
        enters: ['debounced-coalesced'],
        build: () => ({ debounceMs: 100, burstCount: 4, cancelBy: 'none' }),
      },
      {
        name: 'cancelled-by-identity-change',
        enters: ['cancelled-by-identity'],
        build: () => ({ debounceMs: 100, burstCount: 2, cancelBy: 'identity' }),
      },
      {
        name: 'cancelled-by-dispose',
        enters: ['cancelled-by-dispose'],
        build: () => ({ debounceMs: 100, burstCount: 2, cancelBy: 'dispose' }),
      },
    ],
  },
  model: (h) => {
    if (h.debounceMs <= 0) {
      return {
        callsBeforeAdvance: h.burstCount,
        callsAfterAdvance: h.burstCount,
        clearCalls: 0,
        partialPreservesDebounceOk: true,
        nanImmediateOk: true,
      }
    }
    const expectedAfter = h.cancelBy === 'none' ? 1 : 0
    // burstCount-1 clears from coalescing + 1 clear if cancelled before firing
    const clearCalls = h.burstCount - 1 + (h.cancelBy === 'none' ? 0 : 1)
    return {
      callsBeforeAdvance: 0,
      callsAfterAdvance: expectedAfter,
      clearCalls,
      partialPreservesDebounceOk: true,
      nanImmediateOk: true,
    }
  },
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 200 })
    let store: FeatureFlagStore | undefined
    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()
      let clearCalls = 0
      const spyClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => baseClock.setTimeout(fn, ms),
        clearTimeout: (handle: unknown) => {
          clearCalls += 1
          baseClock.clearTimeout(handle)
        },
      }
      store = new FeatureFlagStore(spyClock)
      let calls = 0
      for (let i = 0; i < h.burstCount; i++) {
        store.scheduleReload(h.debounceMs, () => {
          calls += 1
        })
      }
      const callsBeforeAdvance = calls
      if (h.debounceMs > 0) {
        if (h.cancelBy === 'identity') {
          store.onIdentityChange()
          observe('reach', 'cancelled-by-identity')
        } else if (h.cancelBy === 'begin') {
          store.beginEvaluation()
        } else if (h.cancelBy === 'dispose') {
          store.dispose()
          observe('reach', 'cancelled-by-dispose')
        }
        await vi.advanceTimersByTimeAsync(h.debounceMs + 10)
      }

      // Partial evaluation preserves pending debounced full reload across commit & fail
      let pClearCalls = 0
      let pSetCalls = 0
      const pClock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => {
          pSetCalls += 1
          return baseClock.setTimeout(fn, ms)
        },
        clearTimeout: (handle: unknown) => {
          pClearCalls += 1
          baseClock.clearTimeout(handle)
        },
      }
      const pStore = new FeatureFlagStore(pClock)
      let fullReloadHits = 0
      pStore.scheduleReload(100, () => {
        fullReloadHits += 1
      })
      const clearsBeforePartial = pClearCalls
      const pTok1 = pStore.beginEvaluation(true)
      const noClearOnPartial = pClearCalls === clearsBeforePartial
      pStore.commitEvaluation(
        pTok1,
        { flags: { a: true }, payloads: {}, errors_while_computing_flags: false, request_id: 'pr1' },
        ['a'],
      )
      const stillPendingAfterCommit = pStore.isPendingReload() === true
      const pTok2 = pStore.beginEvaluation(true)
      pStore.failEvaluation(pTok2)
      const stillPendingAfterFail = pStore.isPendingReload() === true
      await vi.advanceTimersByTimeAsync(110)
      const fullFiredAfterAdvance = fullReloadHits === 1
      const fullTok = pStore.beginEvaluation(false)
      pStore.commitEvaluation(fullTok, {
        flags: { a: true },
        payloads: {},
        errors_while_computing_flags: false,
        request_id: 'fr1',
      })
      const clearedAfterFull = pStore.isPendingReload() === false
      const setsBeforeNan = pSetCalls
      let nanHits = 0
      pStore.scheduleReload(Number.NaN, () => {
        nanHits += 1
      })
      pStore.scheduleReload(Number.POSITIVE_INFINITY, () => {
        nanHits += 1
      })
      let cappedDebounceDelay = -1
      const capStore = new FeatureFlagStore({
        now: () => baseClock.now(),
        setTimeout: (fn, ms) => {
          cappedDebounceDelay = ms
          return baseClock.setTimeout(fn, ms)
        },
        clearTimeout: (hnd) => baseClock.clearTimeout(hnd),
      })
      capStore.scheduleReload(5_000_000_000, () => {})
      capStore.dispose()
      const nanImmediateOk =
        nanHits === 2 && pSetCalls === setsBeforeNan && cappedDebounceDelay === 2_147_483_647
      pStore.dispose()
      const partialPreservesDebounceOk =
        noClearOnPartial &&
        stillPendingAfterCommit &&
        stillPendingAfterFail &&
        fullFiredAfterAdvance &&
        clearedAfterFull

      if (h.debounceMs <= 0) observe('reach', 'immediate-zero')
      if (h.debounceMs > 0 && h.cancelBy === 'none') observe('reach', 'debounced-coalesced')
      observe('result', {
        callsBeforeAdvance,
        callsAfterAdvance: calls,
        clearCalls,
        partialPreservesDebounceOk,
        nanImmediateOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      store?.dispose()
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'flag reload debounce', crash, undefined) ?? pass
    return differs('result', 'flag reload debounce', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects uncoalesced debounce burst',
      law: 'flag reload debounce',
      history: { constructed: 'coalesced-burst-fires-once' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { callsBeforeAdvance: 0, callsAfterAdvance: 4, clearCalls: 3 } }
            : o,
        ),
    },
  ],
})
