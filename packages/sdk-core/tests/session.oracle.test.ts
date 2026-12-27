import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  DEFAULT_SESSION_MAX_DURATION_MS,
  SessionManager,
  type SessionState,
} from '../src/session.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

type SessionAction =
  | { readonly kind: 'ensure'; readonly deltaMs: number }
  | { readonly kind: 'record'; readonly deltaMs: number }
  | { readonly kind: 'reset'; readonly deltaMs: number }
  | { readonly kind: 'restore'; readonly seq: number; readonly ageMs: number }

interface SessionHistory {
  readonly idleTimeoutMs: number
  readonly maxDurationMs: number
  readonly startMs: number
  readonly useInitialRestored: boolean
  readonly actions: ReadonlyArray<SessionAction>
}

const actionArb: fc.Arbitrary<SessionAction> = fc.oneof(
  fc.record({
    kind: fc.constant('ensure' as const),
    deltaMs: fc.integer({ min: -10_000, max: 3_000_000 }),
  }),
  fc.record({
    kind: fc.constant('record' as const),
    deltaMs: fc.integer({ min: -10_000, max: 3_000_000 }),
  }),
  fc.record({
    kind: fc.constant('reset' as const),
    deltaMs: fc.integer({ min: 0, max: 50_000 }),
  }),
  fc.record({
    kind: fc.constant('restore' as const),
    seq: fc.integer({ min: 0, max: 5 }),
    ageMs: fc.integer({ min: 0, max: 20_000 }),
  }),
)

const sessionHistoryArb: fc.Arbitrary<SessionHistory> = fc.record({
  idleTimeoutMs: fc.constantFrom(1_800_000, 10_000),
  maxDurationMs: fc.constantFrom(86_400_000, 50_000, 25_000),
  startMs: fc.constant(1_700_000_000_000),
  useInitialRestored: fc.boolean(),
  actions: fc.array(actionArb, { minLength: 1, maxLength: 12 }),
})

oracleProperty({
  id: 'session-timeout-cap-and-seq',
  owns: ['src/session.ts'],
  law: {
    statement:
      'Sessions rotate sessionId (preserving windowId and resetting seq) at exact idle timeout (30m default) or max duration (24h default), resist backward clock jumps, rotate both sessionId and windowId on reset, and emit strictly increasing per-session seq starting at 1.',
    authority: 'docs/architecture.md §2.2 & PROJECT.md Feature #13',
    limits: 'Uses injected monotonic ID counter and simulated timestamps.',
  },
  histories: {
    arbitrary: sessionHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'idle-below-boundary',
      'idle-at-boundary',
      'max-below-boundary',
      'max-at-boundary',
      'backward-clock',
      'reset-rotates-window',
      'restored-initial',
    ],
    constructed: [
      {
        name: 'exact-30m-idle-boundary',
        enters: ['idle-below-boundary', 'idle-at-boundary'],
        build: () => ({
          idleTimeoutMs: 1_800_000,
          maxDurationMs: 86_400_000,
          startMs: 1_700_000_000_000,
          useInitialRestored: false,
          actions: [
            { kind: 'record', deltaMs: 0 },
            { kind: 'record', deltaMs: 1_799_999 },
            { kind: 'record', deltaMs: 1_800_000 },
            { kind: 'record', deltaMs: 1 },
          ],
        }),
      },
      {
        name: 'exact-max-duration-with-activity',
        enters: ['max-below-boundary', 'max-at-boundary', 'restored-initial'],
        build: () => ({
          idleTimeoutMs: 10_000,
          maxDurationMs: 25_000,
          startMs: 1_700_000_000_000,
          useInitialRestored: true,
          actions: [
            { kind: 'record', deltaMs: 9_000 },
            { kind: 'record', deltaMs: 9_000 },
            { kind: 'record', deltaMs: 6_999 }, // total 24_999 -> below max
            { kind: 'record', deltaMs: 1 }, // total 25_000 -> at max!
          ],
        }),
      },
      {
        name: 'backward-clock-and-reset',
        enters: ['backward-clock', 'reset-rotates-window'],
        build: () => ({
          idleTimeoutMs: 1_800_000,
          maxDurationMs: 86_400_000,
          startMs: 1_700_000_000_000,
          useInitialRestored: false,
          actions: [
            { kind: 'record', deltaMs: 5_000 },
            { kind: 'record', deltaMs: -4_000 },
            { kind: 'ensure', deltaMs: 1_000 },
            { kind: 'restore', seq: 3, ageMs: 100 },
            { kind: 'reset', deltaMs: 500 },
            { kind: 'record', deltaMs: 0 },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    let seqId = 0
    const nextId = (): string => `id-${++seqId}`
    let st: SessionState = h.useInitialRestored
      ? {
          sessionId: 'restored-s',
          windowId: 'restored-w',
          startedAtMs: h.startMs,
          lastActivityAtMs: h.startMs,
          seq: 2,
        }
      : {
          sessionId: nextId(),
          windowId: nextId(),
          startedAtMs: h.startMs,
          lastActivityAtMs: h.startMs,
          seq: 0,
        }
    let now = h.startMs
    const steps: Array<Record<string, unknown>> = []

    const advanceEnsure = (t: number): boolean => {
      if (t - st.lastActivityAtMs >= h.idleTimeoutMs || t - st.startedAtMs >= h.maxDurationMs) {
        st = { sessionId: nextId(), windowId: st.windowId, startedAtMs: t, lastActivityAtMs: t, seq: 0 }
        return true
      }
      st = { ...st, lastActivityAtMs: Math.max(st.lastActivityAtMs, t) }
      return false
    }

    for (const a of h.actions) {
      if (a.kind === 'ensure') {
        now += a.deltaMs
        const rotated = advanceEnsure(now)
        steps.push({ kind: 'ensure', rotated, state: { ...st } })
      } else if (a.kind === 'record') {
        now += a.deltaMs
        const rotated = advanceEnsure(now)
        st = { ...st, seq: st.seq + 1 }
        steps.push({
          kind: 'record',
          rec: { sessionId: st.sessionId, windowId: st.windowId, seq: st.seq, rotated },
          state: { ...st },
        })
      } else if (a.kind === 'reset') {
        now += a.deltaMs
        st = { sessionId: nextId(), windowId: nextId(), startedAtMs: now, lastActivityAtMs: now, seq: 0 }
        steps.push({ kind: 'reset', state: { ...st } })
      } else {
        st = {
          sessionId: `ext-s-${a.seq}`,
          windowId: `ext-w-${a.seq}`,
          startedAtMs: now - a.ageMs,
          lastActivityAtMs: now - a.ageMs,
          seq: a.seq,
        }
        steps.push({ kind: 'restore', state: { ...st } })
      }
    }

    return {
      defaults: { idle: 1_800_000, max: 86_400_000 },
      steps,
    }
  },
  driver: (h, observe) => {
    try {
      let seqId = 0
      const nextId = (): string => `id-${++seqId}`
      const initialRestored: SessionState | undefined = h.useInitialRestored
        ? {
            sessionId: 'restored-s',
            windowId: 'restored-w',
            startedAtMs: h.startMs,
            lastActivityAtMs: h.startMs,
            seq: 2,
          }
        : undefined
      if (h.useInitialRestored) observe('reach', 'restored-initial')

      const mgr = new SessionManager(
        { idleTimeoutMs: h.idleTimeoutMs, maxDurationMs: h.maxDurationMs },
        nextId,
        h.startMs,
        initialRestored,
      )
      let now = h.startMs
      const steps: Array<Record<string, unknown>> = []

      for (const a of h.actions) {
        const before = mgr.getState()
        if (a.kind === 'ensure' || a.kind === 'record') {
          now += a.deltaMs
          const idleGap = now - before.lastActivityAtMs
          const durGap = now - before.startedAtMs
          if (now < before.lastActivityAtMs) observe('reach', 'backward-clock')
          if (idleGap === h.idleTimeoutMs - 1) observe('reach', 'idle-below-boundary')
          if (idleGap >= h.idleTimeoutMs) observe('reach', 'idle-at-boundary')
          if (durGap === h.maxDurationMs - 1 && idleGap < h.idleTimeoutMs) {
            observe('reach', 'max-below-boundary')
          }
          if (durGap >= h.maxDurationMs && idleGap < h.idleTimeoutMs) {
            observe('reach', 'max-at-boundary')
          }
          if (a.kind === 'ensure') {
            const res = mgr.ensureActiveSession(now)
            steps.push({ kind: 'ensure', rotated: res.rotated, state: { ...res.state } })
          } else {
            const rec = mgr.recordEvent(now)
            steps.push({ kind: 'record', rec: { ...rec }, state: { ...mgr.getState() } })
          }
        } else if (a.kind === 'reset') {
          now += a.deltaMs
          const after = mgr.reset(now)
          if (after.windowId !== before.windowId && after.sessionId !== before.sessionId) {
            observe('reach', 'reset-rotates-window')
          }
          steps.push({ kind: 'reset', state: { ...after } })
        } else {
          const ext: SessionState = {
            sessionId: `ext-s-${a.seq}`,
            windowId: `ext-w-${a.seq}`,
            startedAtMs: now - a.ageMs,
            lastActivityAtMs: now - a.ageMs,
            seq: a.seq,
          }
          mgr.restore(ext)
          steps.push({ kind: 'restore', state: { ...mgr.getState() } })
        }
      }

      observe('result', {
        defaults: {
          idle: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
          max: DEFAULT_SESSION_MAX_DURATION_MS,
        },
        steps,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'session state machine', crash, undefined) ?? pass
    return differs('result', 'session state machine', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects missed idle rotation',
      law: 'session state machine',
      history: { constructed: 'exact-30m-idle-boundary' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), steps: [] } }
            : o,
        ),
    },
  ],
})
