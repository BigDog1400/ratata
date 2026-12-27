/*
 * Contract — Unified Web/Mobile + Product-Event Timeline Merger & Skip-Inactivity Mapping
 *
 * Owns:
 *   - src/timeline.ts
 *
 * Contract at a glance:
 *   const tl = buildUnifiedTimeline(chunks, productEvents, options?)
 *   const sessionTs = mapPlaybackTime(tl, activeTimeMs, skipInactive)
 *   const playbackMs = mapSessionTsToPlaybackTime(tl, sessionTsMs, skipInactive)
 *   const hit = seekToEvent(tl, eventUuid, skipInactive?)
 *
 * Laws verified:
 *   1. unified-timeline-merge-dedup-gaps: For every Web rrweb (1 or multi-chunk), Mobile RTRP
 *      (1 or multi-chunk), or empty session merged with product events, buildUnifiedTimeline matches
 *      a naive concat→dedup→sort→gap model, is permutation-invariant on productEvents, guards
 *      canMountRrwebReplayer === (mode === 'web' && rrwebEventCount >= 2), maintains invertible
 *      active↔session mapping, and answers seekToEvent identically to linear scan.
 *   2. timeline-validation-and-edge-guards: Mixed web+mobile chunks reject with payload_mode_mismatch;
 *      invalid threshold/clockOffset/activeTime/sessionTs reject with RangeError.
 */
import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
} from '@tanstack/oracles'
import { RtrpError } from '../src/errors.js'
import {
  buildUnifiedTimeline,
  mapPlaybackTime,
  mapSessionTsToPlaybackTime,
  seekToEvent,
} from '../src/timeline.js'
import type {
  InactivityGap,
  InactivityGapReason,
  OutOfBoundsEventPolicy,
  ProductAnalyticsEvent,
  ReplayTimelineMode,
  TimelineItem,
} from '../src/timeline.js'
import type { LifecycleState, RtrpChunk, RtrpRecord } from '../src/types.js'

type CallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errorKind: 'rtrp'; readonly code: string }
  | { readonly ok: false; readonly errorKind: 'range' }
  | { readonly ok: false; readonly errorKind: 'unexpected'; readonly name: string; readonly message: string }

function captureCall<T>(fn: () => T): CallResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    if (err instanceof RtrpError) {
      return { ok: false, errorKind: 'rtrp', code: err.code }
    }
    if (err instanceof RangeError) {
      return { ok: false, errorKind: 'range' }
    }
    return {
      ok: false,
      errorKind: 'unexpected',
      name: err instanceof Error ? err.name : typeof err,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Independent naive reference model (ZERO runtime imports from src/)
// ---------------------------------------------------------------------------

const REF_GAP_PRIO: Record<InactivityGapReason, number> = {
  idle: 0,
  paused: 1,
  background: 2,
}

function refStrCmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function refPad(n: number): string {
  return String(n).padStart(10, '0')
}

function refRrwebLabel(t: number): string {
  const labels: Record<number, string> = {
    0: 'rrweb:dom_content_loaded',
    1: 'rrweb:load',
    2: 'rrweb:full_snapshot',
    3: 'rrweb:incremental_snapshot',
    4: 'rrweb:meta',
    5: 'rrweb:custom',
    6: 'rrweb:plugin',
  }
  return labels[t] ?? `rrweb:type_${t}`
}

function naiveBuildTimeline(
  chunks: readonly RtrpChunk[],
  productEvents: readonly ProductAnalyticsEvent[],
  inactivityThresholdMs: number,
  clockOffsetMs: number,
  outOfBoundsPolicy: OutOfBoundsEventPolicy,
) {
  const mode: ReplayTimelineMode =
    chunks.length === 0
      ? 'empty'
      : chunks[0]!.payload.kind === 'web_rrweb_ndjson'
        ? 'web'
        : 'mobile'

  const seenC = new Set<string>()
  const dedupChunks: RtrpChunk[] = []
  for (const c of chunks) {
    const k = `${c.header.session_id}:${c.header.window_id}:${c.header.chunk_seq}`
    if (!seenC.has(k)) {
      seenC.add(k)
      dedupChunks.push(c)
    }
  }
  dedupChunks.sort(
    (a, b) =>
      a.header.chunk_seq - b.header.chunk_seq ||
      a.header.base_ts_ms - b.header.base_ts_ms ||
      refStrCmp(a.header.window_id, b.header.window_id),
  )

  let startTsMs = Infinity
  let endTsMs = -Infinity
  const activity: number[] = []
  const items: TimelineItem[] = []
  const rrwebEntries: { ts: number; seq: number; idx: number; ev: { type: number; timestamp: number; data: unknown; raw: Record<string, unknown> } }[] = []
  const lifecycles: { ts: number; state: LifecycleState }[] = []
  const markers = new Map<string, { ts: number; seq: number; idx: number; name: string }>()
  let dedupCount = 0

  for (const c of dedupChunks) {
    startTsMs = Math.min(startTsMs, c.header.base_ts_ms)
    endTsMs = Math.max(endTsMs, c.header.end_ts_ms)
    if (c.payload.kind === 'web_rrweb_ndjson') {
      for (let i = 0; i < c.payload.data.length; i++) {
        const obj = JSON.parse(c.payload.data[i]!) as Record<string, unknown>
        const ts = Number.isFinite(obj['timestamp']) ? (obj['timestamp'] as number) : c.header.base_ts_ms
        const t = Number.isFinite(obj['type']) ? (obj['type'] as number) : -1
        startTsMs = Math.min(startTsMs, ts)
        endTsMs = Math.max(endTsMs, ts)
        activity.push(ts)
        rrwebEntries.push({
          ts,
          seq: c.header.chunk_seq,
          idx: i,
          ev: { type: t, timestamp: ts, data: obj['data'], raw: obj },
        })
        items.push({
          kind: 'rrweb',
          tsMs: ts,
          rawTsMs: ts,
          wasClamped: false,
          sourceRank: 2,
          sortKey: `${refPad(c.header.chunk_seq)}:${refPad(i)}`,
          label: refRrwebLabel(t),
          data: { rrwebType: t, chunkSeq: c.header.chunk_seq, lineIndex: i },
        })
      }
    } else {
      const tbl = ['']
      for (let i = 0; i < c.payload.data.length; i++) {
        const rec = c.payload.data[i]!
        const ts = c.header.base_ts_ms + rec.delta_ts_ms
        const p = rec.payload
        if (p.type === 'string_table_append') {
          tbl.push(...p.strings)
          continue
        }
        if (p.type === 'unknown') continue
        endTsMs = Math.max(endTsMs, ts)
        if (p.type === 'keyframe' || p.type === 'delta_frame' || p.type === 'scroll_event' || p.type === 'viewport_event') {
          activity.push(ts)
        } else if (p.type === 'touch_event') {
          activity.push(ts)
          items.push({
            kind: 'mobile_touch',
            tsMs: ts,
            rawTsMs: ts,
            wasClamped: false,
            sourceRank: 3,
            sortKey: `${refPad(c.header.chunk_seq)}:${refPad(i)}`,
            label: `touch:${p.phase}`,
            data: { phase: p.phase, pointerId: p.pointer_id, xDp: p.x_dp, yDp: p.y_dp, targetNodeId: p.target_node_id },
          })
        } else if (p.type === 'navigation_event') {
          activity.push(ts)
          const route = p.route_sid < tbl.length ? tbl[p.route_sid]! : ''
          const prevRoute = p.prev_route_sid < tbl.length ? tbl[p.prev_route_sid]! : ''
          items.push({
            kind: 'mobile_navigation',
            tsMs: ts,
            rawTsMs: ts,
            wasClamped: false,
            sourceRank: 1,
            sortKey: `${refPad(c.header.chunk_seq)}:${refPad(i)}`,
            label: route,
            data: { route, prevRoute, navType: p.nav_type },
          })
        } else if (p.type === 'lifecycle_event') {
          if (p.state === 'foreground' || p.state === 'resumed') activity.push(ts)
          lifecycles.push({ ts, state: p.state })
          items.push({
            kind: 'mobile_lifecycle',
            tsMs: ts,
            rawTsMs: ts,
            wasClamped: false,
            sourceRank: 0,
            sortKey: `${refPad(c.header.chunk_seq)}:${refPad(i)}`,
            label: `lifecycle:${p.state}`,
            data: { state: p.state, droppedCount: p.dropped_count },
          })
        } else if (p.type === 'custom_marker') {
          activity.push(ts)
          const name = p.event_name_sid < tbl.length ? tbl[p.event_name_sid]! : ''
          const ex = markers.get(p.event_uuid)
          if (ex !== undefined) {
            dedupCount += 1
            if (ts < ex.ts) markers.set(p.event_uuid, { ts, seq: c.header.chunk_seq, idx: i, name })
          } else {
            markers.set(p.event_uuid, { ts, seq: c.header.chunk_seq, idx: i, name })
          }
        }
      }
    }
  }

  rrwebEntries.sort((a, b) => a.ts - b.ts || a.seq - b.seq || a.idx - b.idx)
  const rrwebEvents = rrwebEntries.map((x) => x.ev)

  const refSeqTier = (v: number | undefined): number => {
    if (v === undefined) return 1
    return Number.isNaN(v) ? 2 : 0
  }
  const refCompareSeq = (a: number | undefined, b: number | undefined): number => {
    const td = refSeqTier(a) - refSeqTier(b)
    if (td !== 0) return td
    return a! < b! ? -1 : a! > b! ? 1 : 0
  }

  const dedupProd = new Map<string, ProductAnalyticsEvent>()
  for (const ev of productEvents) {
    const ex = dedupProd.get(ev.uuid)
    if (ex !== undefined) {
      dedupCount += 1
      const cmp =
        ev.tsMs - ex.tsMs ||
        refCompareSeq(ev.seq, ex.seq) ||
        refStrCmp(ev.event, ex.event)
      if (cmp < 0) dedupProd.set(ev.uuid, ev)
    } else {
      dedupProd.set(ev.uuid, ev)
    }
  }

  const keptProdUuids = new Set<string>()
  const rStart = startTsMs
  const rEnd = endTsMs
  for (const ev of dedupProd.values()) {
    const adj = ev.tsMs + clockOffsetMs
    let finalTs = adj
    let clamped = false
    if (mode !== 'empty') {
      if (outOfBoundsPolicy === 'filter') {
        if (adj < rStart || adj > rEnd) continue
      } else if (outOfBoundsPolicy === 'clamp') {
        finalTs = Math.min(rEnd, Math.max(rStart, adj))
        clamped = finalTs !== adj
      } else {
        startTsMs = Math.min(startTsMs, adj)
        endTsMs = Math.max(endTsMs, adj)
      }
    }
    keptProdUuids.add(ev.uuid)
    activity.push(finalTs)
    const item: TimelineItem =
      ev.seq !== undefined
        ? {
            kind: 'product_event',
            tsMs: finalTs,
            rawTsMs: adj,
            wasClamped: clamped,
            sourceRank: 5,
            sortKey: ev.uuid,
            seq: ev.seq,
            uuid: ev.uuid,
            label: ev.event,
            data: ev.properties ? { ...ev.properties } : {},
          }
        : {
            kind: 'product_event',
            tsMs: finalTs,
            rawTsMs: adj,
            wasClamped: clamped,
            sourceRank: 5,
            sortKey: ev.uuid,
            uuid: ev.uuid,
            label: ev.event,
            data: ev.properties ? { ...ev.properties } : {},
          }
    items.push(item)
  }

  for (const [uuid, m] of markers.entries()) {
    if (keptProdUuids.has(uuid)) {
      dedupCount += 1
      continue
    }
    items.push({
      kind: 'mobile_marker',
      tsMs: m.ts,
      rawTsMs: m.ts,
      wasClamped: false,
      sourceRank: 4,
      sortKey: uuid,
      uuid,
      label: m.name,
      data: { chunkSeq: m.seq, recordIndex: m.idx },
    })
  }

  items.sort(
    (a, b) =>
      a.tsMs - b.tsMs ||
      a.sourceRank - b.sourceRank ||
      refCompareSeq(a.seq, b.seq) ||
      refStrCmp(a.sortKey, b.sortKey),
  )

  if (mode === 'empty') {
    if (items.length === 0) {
      startTsMs = 0
      endTsMs = 0
    } else {
      startTsMs = items[0]!.tsMs
      endTsMs = items[items.length - 1]!.tsMs
    }
  }

  const durationMs = endTsMs - startTsMs
  const cands: { startTsMs: number; endTsMs: number; reason: InactivityGapReason }[] = []
  const act = activity.map((t) => Math.min(endTsMs, Math.max(startTsMs, t))).sort((a, b) => a - b)
  if (act.length === 0) {
    if (durationMs > inactivityThresholdMs) cands.push({ startTsMs, endTsMs, reason: 'idle' })
  } else {
    if (act[0]! - startTsMs > inactivityThresholdMs) {
      cands.push({ startTsMs, endTsMs: act[0]!, reason: 'idle' })
    }
    for (let i = 0; i < act.length - 1; i++) {
      if (act[i + 1]! - act[i]! > inactivityThresholdMs) {
        cands.push({ startTsMs: act[i]!, endTsMs: act[i + 1]!, reason: 'idle' })
      }
    }
    if (endTsMs - act[act.length - 1]! > inactivityThresholdMs) {
      cands.push({ startTsMs: act[act.length - 1]!, endTsMs, reason: 'idle' })
    }
  }

  lifecycles.sort((a, b) => a.ts - b.ts)
  let open: { start: number; reason: 'background' | 'paused' } | null = null
  for (const lc of lifecycles) {
    if (lc.state === 'background' || lc.state === 'paused') {
      if (open === null) open = { start: lc.ts, reason: lc.state }
    } else if (lc.state === 'foreground' || lc.state === 'resumed') {
      if (open !== null) {
        const s = Math.max(startTsMs, open.start)
        const e = Math.min(endTsMs, lc.ts)
        if (e > s) cands.push({ startTsMs: s, endTsMs: e, reason: open.reason })
        open = null
      }
    }
  }
  if (open !== null) {
    const s = Math.max(startTsMs, open.start)
    if (endTsMs > s) cands.push({ startTsMs: s, endTsMs, reason: open.reason })
  }

  cands.sort((a, b) => a.startTsMs - b.startTsMs || a.endTsMs - b.endTsMs)
  const gaps: InactivityGap[] = []
  for (const c of cands) {
    const prev = gaps[gaps.length - 1]
    if (prev !== undefined && c.startTsMs <= prev.endTsMs) {
      const end = Math.max(prev.endTsMs, c.endTsMs)
      const reason = REF_GAP_PRIO[c.reason] > REF_GAP_PRIO[prev.reason] ? c.reason : prev.reason
      gaps[gaps.length - 1] = { startTsMs: prev.startTsMs, endTsMs: end, durationMs: end - prev.startTsMs, reason }
    } else {
      gaps.push({ startTsMs: c.startTsMs, endTsMs: c.endTsMs, durationMs: c.endTsMs - c.startTsMs, reason: c.reason })
    }
  }

  const totalGap = gaps.reduce((acc, g) => acc + g.durationMs, 0)
  const activeDurationMs = durationMs - totalGap

  return {
    mode,
    startTsMs,
    endTsMs,
    durationMs,
    activeDurationMs,
    items,
    inactivityGaps: gaps,
    rrwebEvents,
    rrwebEventCount: rrwebEvents.length,
    canMountRrwebReplayer: mode === 'web' && rrwebEvents.length >= 2,
    deduplicatedEventCount: dedupCount,
  }
}

function refMapPlaybackTime(
  tl: { startTsMs: number; endTsMs: number; durationMs: number; activeDurationMs: number; inactivityGaps: readonly InactivityGap[] },
  activeTimeMs: number,
  skipInactive: boolean,
): number {
  if (!skipInactive) return tl.startTsMs + Math.min(tl.durationMs, Math.max(0, activeTimeMs))
  if (tl.activeDurationMs === 0) return tl.startTsMs
  let rem = Math.min(tl.activeDurationMs, Math.max(0, activeTimeMs))
  let cur = tl.startTsMs
  for (const g of tl.inactivityGaps) {
    const seg = g.startTsMs - cur
    if (rem < seg) return cur + rem
    rem -= seg
    cur = g.endTsMs
  }
  return Math.min(tl.endTsMs, cur + rem)
}

function refMapSessionTs(
  tl: { startTsMs: number; endTsMs: number; inactivityGaps: readonly InactivityGap[] },
  sessionTsMs: number,
  skipInactive: boolean,
): number {
  const clamped = Math.min(tl.endTsMs, Math.max(tl.startTsMs, sessionTsMs))
  const raw = clamped - tl.startTsMs
  if (!skipInactive) return raw
  let skipped = 0
  for (const g of tl.inactivityGaps) {
    if (clamped > g.startTsMs) {
      skipped += Math.min(clamped, g.endTsMs) - g.startTsMs
    }
  }
  return raw - skipped
}

// ---------------------------------------------------------------------------
// Property 1: unified-timeline-merge-dedup-gaps
// ---------------------------------------------------------------------------

type TimelineScenario =
  | 'empty_all'
  | 'empty_chunks_with_products'
  | 'web_0_events'
  | 'web_1_event_no_mount'
  | 'web_two_chunks_all_types_and_ties'
  | 'mobile_spaced_activity_and_bg_priority'
  | 'all_idle_session_zero_active'
  | 'exact_threshold_leading_interior_trailing'
  | 'oob_policies_and_tie_break'
  | 'mixed_seq_cycle_rotations'
  | 'seq_sentinel_and_nonfinite_edges'

interface TimelineHistory {
  readonly scenario: TimelineScenario
  readonly baseTsMs: number
  readonly inactivityThresholdMs: number
  readonly clockOffsetMs: number
  readonly outOfBoundsPolicy: OutOfBoundsEventPolicy
  readonly reverseProducts: boolean
  readonly useDefaultOpts: boolean
}

const arbTimelineHistory: fc.Arbitrary<TimelineHistory> = fc.record({
  scenario: fc.constantFrom(
    'empty_all' as const,
    'empty_chunks_with_products' as const,
    'web_0_events' as const,
    'web_1_event_no_mount' as const,
    'web_two_chunks_all_types_and_ties' as const,
    'mobile_spaced_activity_and_bg_priority' as const,
    'all_idle_session_zero_active' as const,
    'exact_threshold_leading_interior_trailing' as const,
    'oob_policies_and_tie_break' as const,
    'mixed_seq_cycle_rotations' as const,
    'seq_sentinel_and_nonfinite_edges' as const,
  ),
  baseTsMs: fc.integer({ min: 100_000, max: 200_000 }),
  inactivityThresholdMs: fc.constantFrom(5_000, 10_000),
  clockOffsetMs: fc.integer({ min: -1000, max: 1000 }),
  outOfBoundsPolicy: fc.constantFrom('clamp' as const, 'filter' as const, 'include' as const),
  reverseProducts: fc.boolean(),
  useDefaultOpts: fc.boolean(),
})

function makeWebChunk(seq: number, baseTsMs: number, endTsMs: number, lines: readonly string[]): RtrpChunk {
  return {
    header: {
      compression: 'none',
      capture_mode: 'web_rrweb_ndjson',
      has_crc32: false,
      is_final: false,
      has_full_snapshot: true,
      session_id: '01941234-5678-7000-8000-000000000001',
      window_id: '00000000-0000-0000-0000-000000000000',
      chunk_seq: seq,
      base_ts_ms: baseTsMs,
      end_ts_ms: endTsMs,
      platform: 'web',
      viewport_w: 1440,
      viewport_h: 900,
      density_x100: 200,
      orientation: 'landscape_left',
      sdk_ver: '0.1',
      extensions: new Uint8Array(0),
    },
    payload: { kind: 'web_rrweb_ndjson', data: lines },
  }
}

function makeMobChunk(seq: number, baseTsMs: number, endTsMs: number, records: readonly RtrpRecord[]): RtrpChunk {
  return {
    header: {
      compression: 'none',
      capture_mode: 'mobile_wireframe',
      has_crc32: false,
      is_final: false,
      has_full_snapshot: true,
      session_id: '01941234-5678-7000-8000-000000000001',
      window_id: '00000000-0000-0000-0000-000000000000',
      chunk_seq: seq,
      base_ts_ms: baseTsMs,
      end_ts_ms: endTsMs,
      platform: 'android',
      viewport_w: 390,
      viewport_h: 844,
      density_x100: 300,
      orientation: 'portrait',
      sdk_ver: '0.1',
      extensions: new Uint8Array(0),
    },
    payload: { kind: 'mobile', data: records },
  }
}

interface TimelinePlan {
  readonly chunks: readonly RtrpChunk[]
  readonly productEvents: readonly ProductAnalyticsEvent[]
  readonly inactivityThresholdMs: number
  readonly clockOffsetMs: number
  readonly outOfBoundsPolicy: OutOfBoundsEventPolicy
  readonly useDefaultOpts: boolean
  readonly seekUuid: string
  readonly probeActiveTimes: readonly number[]
  readonly probeSessionTs: readonly number[]
  readonly reachedStates: readonly string[]
}

const TIMELINE_STATES = [
  'empty-all',
  'empty-chunks-with-products',
  'web-single-event-no-mount',
  'web-multi-chunk-mount',
  'mobile-spaced-bg-priority',
  'all-idle-zero-active',
  'exact-threshold-edges',
  'oob-filter',
  'oob-clamp',
  'oob-include',
  'mixed-seq-cycle',
  'seq-sentinel-and-nonfinite',
] as const

/*
 * Model: Independent naive concat/dedup/sort/gap/mapping reference verifying permutation
 * invariance, exact inactivity boundaries, rrweb mount guard, and invertible time mapping.
 */
oracleProperty({
  id: 'unified-timeline-merge-dedup-gaps',
  owns: ['src/timeline.ts'],
  law: {
    statement:
      'For every Web rrweb, Mobile RTRP, or empty session merged with product events, buildUnifiedTimeline matches a naive concat→dedup→sort→gap model, is permutation-invariant on productEvents, sets canMountRrwebReplayer === (mode === "web" && rrwebEventCount >= 2), maintains invertible active↔session mapping, and answers seekToEvent identically to linear scan.',
    authority: 'PROJECT.md §25 and docs/protocol.md §2.2',
    limits: 'Operates on finite millisecond timestamps and valid RTRP chunks.',
  },
  histories: {
    arbitrary: arbTimelineHistory,
    runs: 35,
    fixedSeeds: [42, 1337],
    bases: 2,
    states: [...TIMELINE_STATES],
    constructed: [
      {
        name: 'empty-all',
        enters: ['empty-all'],
        build: (): TimelineHistory => ({
          scenario: 'empty_all',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: true,
        }),
      },
      {
        name: 'empty-chunks-with-products',
        enters: ['empty-chunks-with-products'],
        build: (): TimelineHistory => ({
          scenario: 'empty_chunks_with_products',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: true,
          useDefaultOpts: true,
        }),
      },
      {
        name: 'web-single-event-no-mount',
        enters: ['web-single-event-no-mount'],
        build: (): TimelineHistory => ({
          scenario: 'web_1_event_no_mount',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'web-multi-chunk-mount',
        enters: ['web-multi-chunk-mount'],
        build: (): TimelineHistory => ({
          scenario: 'web_two_chunks_all_types_and_ties',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'mobile-spaced-bg-priority',
        enters: ['mobile-spaced-bg-priority'],
        build: (): TimelineHistory => ({
          scenario: 'mobile_spaced_activity_and_bg_priority',
          baseTsMs: 100_000,
          inactivityThresholdMs: 5_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: true,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'all-idle-zero-active',
        enters: ['all-idle-zero-active'],
        build: (): TimelineHistory => ({
          scenario: 'all_idle_session_zero_active',
          baseTsMs: 100_000,
          inactivityThresholdMs: 5_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'exact-threshold-edges',
        enters: ['exact-threshold-edges'],
        build: (): TimelineHistory => ({
          scenario: 'exact_threshold_leading_interior_trailing',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'oob-filter',
        enters: ['oob-filter'],
        build: (): TimelineHistory => ({
          scenario: 'oob_policies_and_tie_break',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'filter',
          reverseProducts: false,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'oob-clamp',
        enters: ['oob-clamp'],
        build: (): TimelineHistory => ({
          scenario: 'oob_policies_and_tie_break',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: -100,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: true,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'oob-include',
        enters: ['oob-include'],
        build: (): TimelineHistory => ({
          scenario: 'oob_policies_and_tie_break',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'include',
          reverseProducts: false,
          useDefaultOpts: false,
        }),
      },
      {
        name: 'mixed-seq-cycle',
        enters: ['mixed-seq-cycle'],
        build: (): TimelineHistory => ({
          scenario: 'mixed_seq_cycle_rotations',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: true,
        }),
      },
      {
        name: 'seq-sentinel-and-nonfinite',
        enters: ['seq-sentinel-and-nonfinite'],
        build: (): TimelineHistory => ({
          scenario: 'seq_sentinel_and_nonfinite_edges',
          baseTsMs: 100_000,
          inactivityThresholdMs: 10_000,
          clockOffsetMs: 0,
          outOfBoundsPolicy: 'clamp',
          reverseProducts: false,
          useDefaultOpts: true,
        }),
      },
    ],
  },
  resolve: (h): TimelinePlan => {
    const b = h.baseTsMs
    const thr = h.useDefaultOpts ? 10_000 : h.inactivityThresholdMs
    const offset = h.useDefaultOpts ? 0 : h.clockOffsetMs
    const oob: OutOfBoundsEventPolicy = h.useDefaultOpts ? 'clamp' : h.outOfBoundsPolicy

    let chunks: RtrpChunk[] = []
    let products: ProductAnalyticsEvent[] = []
    let seekUuid = 'uuid-1'

    switch (h.scenario) {
      case 'empty_all':
        chunks = []
        products = []
        break
      case 'empty_chunks_with_products':
        chunks = []
        products = [
          { uuid: 'uuid-1', event: 'ev_b', tsMs: b + 100, seq: 2, properties: { x: 1 } },
          { uuid: 'uuid-1', event: 'ev_a', tsMs: b + 100, seq: 1, properties: { x: 2 } },
          { uuid: 'uuid-2', event: 'ev_c', tsMs: b + 20_000, properties: { first: true } },
          { uuid: 'uuid-2', event: 'ev_b', tsMs: b + 20_000, properties: { second: true } },
          // Identical (tsMs, seq, event) duplicate with different properties -> tests compareProductEvents === 0!
          { uuid: 'uuid-3', event: 'same', tsMs: b + 5_000, seq: 1, properties: { copy: 1 } },
          { uuid: 'uuid-3', event: 'same', tsMs: b + 5_000, seq: 1, properties: { copy: 2 } },
        ]
        break
      case 'web_0_events':
        chunks = [makeWebChunk(0, b, b + 5_000, [])]
        break
      case 'web_1_event_no_mount':
        chunks = [
          makeWebChunk(0, b, b + 2_000, [
            JSON.stringify({ type: 4, data: { href: 'https://a.test' }, timestamp: b + 100 }),
          ]),
        ]
        break
      case 'web_two_chunks_all_types_and_ties':
        // Two web chunks (kills mode !== chunkMode -> true!) + same timestamp across chunks & lines (kills chunkSeq/lineIndex sort!)
        chunks = [
          makeWebChunk(0, b, b + 20_000, [
            JSON.stringify({ type: 0, data: {}, timestamp: b + 10 }),
            JSON.stringify({ type: 1, data: {}, timestamp: b + 10 }),
            JSON.stringify({ type: 2, data: {}, timestamp: b + 30 }),
            JSON.stringify({ type: 3, data: {}, timestamp: b + 40 }),
            JSON.stringify({ type: 4, data: {}, timestamp: b + 50 }),
            JSON.stringify({ type: 5, data: {}, timestamp: b + 60 }),
            JSON.stringify({ type: 6, data: {}, timestamp: b + 70 }),
            JSON.stringify({ type: 99, data: {}, timestamp: b + 80 }),
            JSON.stringify({ data: { noTsOrType: true } }),
            '{"data":{"overflowTs":true},"timestamp":1e309,"type":1e309}',
          ]),
          makeWebChunk(1, b + 10, b + 25_000, [
            JSON.stringify({ type: 3, data: { fromChunk1: true }, timestamp: b + 10 }),
          ]),
        ]
        // Product event at exact same tsMs = b + 10 as rrweb items -> kills sourceRank tie-breaker!
        products = [{ uuid: 'uuid-1', event: '$pageview', tsMs: b + 10, seq: 1 }]
        break
      case 'mobile_spaced_activity_and_bg_priority':
        // Multi-chunk mobile session where EVERY lifecycle & merge branch is directly observable:
        // 1. Leading idle gap [b, b + thr + 1000]
        // 2. Active spaced chain (thr+1000..5*thr+1000) with standalone foreground (openSpan===null),
        //    standalone 0-duration bg->fg (spanEnd===spanStart NOT in any gap!),
        //    standalone out-of-order resumed(t+800) before bg(t+200) WITH low_memory_throttle(t+400) inside!
        //    standalone nested paused(t+1100) + bg(t+1300) + fg(t+1600) NOT hidden by any idle gap!
        // 3. Idle gap [5*thr+1000, 7*thr+2000] overlapped by background [5*thr+1500, 6*thr+1500] (idle < background)
        //    AND low_memory_throttle alone inside [6*thr+1500, 7*thr+2000]
        // 4. Idle gap [7*thr+2000, 8*thr+3000] overlapped by paused [7*thr+2200, 8*thr+2500] (idle < paused)
        // 5. Trailing open paused span [9*thr+500, 10*thr] (endTsMs > spanStart)
        chunks = [
          makeMobChunk(0, b, b + thr * 10, [
            { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['/home', '/cart', 'checkout_ev', 'solo_a', 'solo_b', 'unique_ev'] } },
            { delta_ts_ms: thr * 20, payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array([1]) } },
            { delta_ts_ms: thr + 1000, payload: { type: 'keyframe', windows: [] } },
            // Standalone foreground with NO openSpan (kills openSpan !== null -> true!)
            { delta_ts_ms: thr + 1100, payload: { type: 'lifecycle_event', state: 'foreground', dropped_count: 0 } },
            // Standalone 0-duration background -> foreground in active region (kills spanEnd > spanStart -> true and >=!)
            { delta_ts_ms: thr + 1200, payload: { type: 'lifecycle_event', state: 'background', dropped_count: 0 } },
            { delta_ts_ms: thr + 1200, payload: { type: 'lifecycle_event', state: 'foreground', dropped_count: 0 } },
            // Standalone short out-of-order bg span [thr+1400, thr+2000] with low_memory_throttle inside (kills sort, lc.state === 'foreground'||'resumed', === -> !==)
            { delta_ts_ms: thr + 2000, payload: { type: 'lifecycle_event', state: 'resumed', dropped_count: 0 } },
            { delta_ts_ms: thr + 1400, payload: { type: 'lifecycle_event', state: 'background', dropped_count: 0 } },
            { delta_ts_ms: thr + 1600, payload: { type: 'lifecycle_event', state: 'low_memory_throttle', dropped_count: 1 } },
            // Standalone short nested paused [thr+2400, thr+3000] + ADJACENT background [thr+3000, thr+3200] (next.startTsMs === currEnd!)
            { delta_ts_ms: thr + 2400, payload: { type: 'lifecycle_event', state: 'paused', dropped_count: 0 } },
            { delta_ts_ms: thr + 2700, payload: { type: 'lifecycle_event', state: 'background', dropped_count: 0 } },
            { delta_ts_ms: thr + 3000, payload: { type: 'lifecycle_event', state: 'foreground', dropped_count: 0 } },
            { delta_ts_ms: thr + 3000, payload: { type: 'lifecycle_event', state: 'background', dropped_count: 0 } },
            { delta_ts_ms: thr + 3200, payload: { type: 'lifecycle_event', state: 'foreground', dropped_count: 0 } },
            // Spaced activity chain where deleting touch/nav/marker opens a bogus idle gap:
            { delta_ts_ms: thr * 2 + 3200, payload: { type: 'touch_event', phase: 'tap', pointer_id: 0, x_dp: 10, y_dp: 20, target_node_id: 1 } },
            { delta_ts_ms: thr * 3 + 3200, payload: { type: 'navigation_event', route_sid: 1, prev_route_sid: 2, nav_type: 'push' } },
            { delta_ts_ms: thr * 4 + 3250, payload: { type: 'custom_marker', event_uuid: 'marker-solo', event_name_sid: 5 } },
            { delta_ts_ms: thr * 4 + 3200, payload: { type: 'custom_marker', event_uuid: 'marker-solo', event_name_sid: 4 } },
            { delta_ts_ms: thr * 4 + 3200, payload: { type: 'custom_marker', event_uuid: 'marker-solo', event_name_sid: 5 } },
            { delta_ts_ms: thr * 4 + 3300, payload: { type: 'custom_marker', event_uuid: 'marker-solo', event_name_sid: 5 } },
            { delta_ts_ms: thr * 4 + 3220, payload: { type: 'custom_marker', event_uuid: 'marker-unique', event_name_sid: 6 } },
            { delta_ts_ms: thr * 4 + 3210, payload: { type: 'custom_marker', event_uuid: 'uuid-1', event_name_sid: 3 } },
            { delta_ts_ms: thr * 5 + 3200, payload: { type: 'scroll_event', node_id: 1, scroll_x: 0, scroll_y: 10, viewport_h: 100, content_h: 200 } },
            { delta_ts_ms: thr * 5 + 3200, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [] } },
            { delta_ts_ms: thr * 5 + 3200, payload: { type: 'viewport_event', w_dp: 390, h_dp: 844, orientation: 'portrait', kb_visible: false, kb_h_dp: 0, safe_top: 0, safe_bottom: 0 } },
            { delta_ts_ms: thr * 5 + 3200, payload: { type: 'mask_region', win_id: 1, boxes: [] } },
            // Idle gap [5*thr+3200, 7*thr+3700] overlapped by background [5*thr+3700, 6*thr+3700] (idle -> background!)
            // plus low_memory_throttle alone in [6*thr+3700, 7*thr+3700]
            { delta_ts_ms: thr * 5 + 3700, payload: { type: 'lifecycle_event', state: 'background', dropped_count: 0 } },
            { delta_ts_ms: thr * 6 + 3700, payload: { type: 'lifecycle_event', state: 'resumed', dropped_count: 0 } },
            { delta_ts_ms: thr * 6 + 4200, payload: { type: 'lifecycle_event', state: 'low_memory_throttle', dropped_count: 1 } },
            { delta_ts_ms: thr * 7 + 3700, payload: { type: 'keyframe', windows: [] } },
            // Idle gap [7*thr+3700, 8*thr+4200] overlapped by paused [7*thr+3900, 8*thr+4000] (idle -> paused!)
            { delta_ts_ms: thr * 7 + 3900, payload: { type: 'lifecycle_event', state: 'paused', dropped_count: 0 } },
            { delta_ts_ms: thr * 8 + 4000, payload: { type: 'lifecycle_event', state: 'foreground', dropped_count: 0 } },
            { delta_ts_ms: thr * 8 + 4200, payload: { type: 'keyframe', windows: [] } },
            // Trailing open paused span [9*thr+500, 10*thr]
            { delta_ts_ms: thr * 9 + 500, payload: { type: 'lifecycle_event', state: 'paused', dropped_count: 0 } },
          ]),
          makeMobChunk(1, b + thr * 10, b + thr * 10, []),
        ]
        products = [
          { uuid: 'uuid-1', event: 'checkout_ev', tsMs: b + thr * 4 + 3210, seq: 1, properties: { ok: true } },
        ]
        seekUuid = 'marker-unique'
        break
      case 'all_idle_session_zero_active':
        // Also includes an open background at exact endTsMs (endTsMs === spanStart -> NOT added!)
        chunks = [
          makeMobChunk(0, b, b + thr + 5_000, [
            { delta_ts_ms: thr + 5_000, payload: { type: 'lifecycle_event', state: 'background', dropped_count: 0 } },
          ]),
        ]
        break
      case 'exact_threshold_leading_interior_trailing':
        // Leading = exact `thr` (NOT gap!), interior 1 = exact `thr` (NOT gap!), interior 2 = `thr + 1` (IS gap!), trailing = `thr` (NOT gap!)
        chunks = [
          makeMobChunk(0, b, b + thr * 4 + 1, [
            { delta_ts_ms: thr, payload: { type: 'keyframe', windows: [] } },
            { delta_ts_ms: thr * 2, payload: { type: 'keyframe', windows: [] } },
            { delta_ts_ms: thr * 3 + 1, payload: { type: 'keyframe', windows: [] } },
          ]),
        ]
        break
      case 'mixed_seq_cycle_rotations':
        // Exact 3-event transitivity cycle counterexample [A(seq=10), B(seq=undef), C(seq=1)]:
        // under a non-transitive comparator A<B<C<A, all 3 cyclic rotations yield different orders.
        chunks = []
        products = [
          { uuid: 'uuid-a', event: 'ev', tsMs: b + 1_000, seq: 10 },
          { uuid: 'uuid-b', event: 'ev', tsMs: b + 1_000 },
          { uuid: 'uuid-c', event: 'ev', tsMs: b + 1_000, seq: 1 },
        ]
        seekUuid = 'uuid-c'
        break
      case 'seq_sentinel_and_nonfinite_edges':
        // Challenger 2 D4 counterexamples + full IEEE-754 total-order & dedup invariance:
        // -Infinity < 0 < MAX_SAFE_INTEGER < 2**60 < +Infinity < undefined < NaN.
        chunks = []
        products = [
          { uuid: 'uuid-dup-max', event: 'ev', tsMs: b + 1_000, seq: Number.MAX_SAFE_INTEGER },
          { uuid: 'uuid-dup-max', event: 'ev', tsMs: b + 1_000 },
          { uuid: 'uuid-dup-nan', event: 'ev', tsMs: b + 1_000, seq: Number.NaN },
          { uuid: 'uuid-dup-nan', event: 'ev', tsMs: b + 1_000 },
          { uuid: 'uuid-dup-num', event: 'ev_b', tsMs: b + 1_000, seq: 1 },
          { uuid: 'uuid-dup-num', event: 'ev_a', tsMs: b + 1_000 },
          { uuid: 'uuid-6-neginf', event: 'ev', tsMs: b + 1_000, seq: Number.NEGATIVE_INFINITY },
          { uuid: 'uuid-5-zero', event: 'ev', tsMs: b + 1_000, seq: 0 },
          { uuid: 'uuid-4-max', event: 'ev', tsMs: b + 1_000, seq: Number.MAX_SAFE_INTEGER },
          { uuid: 'uuid-3-u64', event: 'ev', tsMs: b + 1_000, seq: 2 ** 60 },
          { uuid: 'uuid-2-inf', event: 'ev', tsMs: b + 1_000, seq: Number.POSITIVE_INFINITY },
          { uuid: 'uuid-1-undef', event: 'ev', tsMs: b + 1_000 },
          { uuid: 'uuid-0-nan', event: 'ev', tsMs: b + 1_000, seq: Number.NaN },
          { uuid: 'uuid-00-nan2', event: 'ev', tsMs: b + 1_000, seq: Number.NaN },
        ]
        seekUuid = 'uuid-4-max'
        break
      default:
        // oob_policies_and_tie_break:
        // - duplicate uuid-ts-diff with DIFFERENT tsMs, SAME seq, SAME event (kills compareProductEvents || -> &&!)
        // - mixed seq & no-seq at exact same tsMs (uuid-mix-a has seq: 1, uuid-mix-b has no seq!)
        chunks = [
          makeWebChunk(0, b + 1_000, b + 5_000, [
            JSON.stringify({ type: 4, data: {}, timestamp: b + 1_000 }),
            JSON.stringify({ type: 2, data: {}, timestamp: b + 2_000 }),
          ]),
        ]
        products = [
          { uuid: 'uuid-early', event: 'early', tsMs: b + 100, seq: 1 },
          { uuid: 'uuid-exact-start', event: 'edge_start', tsMs: b + 1_000, seq: 1 },
          { uuid: 'uuid-exact-end', event: 'edge_end', tsMs: b + 5_000, seq: 1 },
          { uuid: 'uuid-late', event: 'late', tsMs: b + 9_000, seq: 4 },
          { uuid: 'uuid-tie-a', event: 'tie', tsMs: b + 2_000, seq: 2 },
          { uuid: 'uuid-tie-z', event: 'tie', tsMs: b + 2_000, seq: 1 },
          { uuid: 'uuid-tie-same-seq-b', event: 'tie', tsMs: b + 2_000, seq: 5 },
          { uuid: 'uuid-tie-same-seq-a', event: 'tie', tsMs: b + 2_000, seq: 5 },
          { uuid: 'uuid-tie-noseq-b', event: 'tie', tsMs: b + 2_000 },
          { uuid: 'uuid-tie-noseq-a', event: 'tie', tsMs: b + 2_000 },
          { uuid: 'uuid-ts-diff', event: 'same', tsMs: b + 3_000, seq: 7 },
          { uuid: 'uuid-ts-diff', event: 'same', tsMs: b + 2_500, seq: 7 },
        ]
        seekUuid = 'uuid-tie-z'
        break
    }

    const orderedProducts = h.reverseProducts ? [...products].reverse() : products

    const states: string[] = []
    if (h.scenario === 'empty_all') states.push('empty-all')
    if (h.scenario === 'empty_chunks_with_products') states.push('empty-chunks-with-products')
    if (h.scenario === 'web_1_event_no_mount') states.push('web-single-event-no-mount')
    if (h.scenario === 'web_two_chunks_all_types_and_ties') states.push('web-multi-chunk-mount')
    if (h.scenario === 'mobile_spaced_activity_and_bg_priority') states.push('mobile-spaced-bg-priority')
    if (h.scenario === 'all_idle_session_zero_active') states.push('all-idle-zero-active')
    if (h.scenario === 'exact_threshold_leading_interior_trailing') states.push('exact-threshold-edges')
    if (h.scenario === 'mixed_seq_cycle_rotations') states.push('mixed-seq-cycle')
    if (h.scenario === 'seq_sentinel_and_nonfinite_edges') states.push('seq-sentinel-and-nonfinite')
    if (h.scenario === 'oob_policies_and_tie_break') {
      if (oob === 'filter') states.push('oob-filter')
      else if (oob === 'clamp') states.push('oob-clamp')
      else states.push('oob-include')
    }

    return {
      chunks,
      productEvents: orderedProducts,
      inactivityThresholdMs: thr,
      clockOffsetMs: offset,
      outOfBoundsPolicy: oob,
      useDefaultOpts: h.useDefaultOpts,
      seekUuid,
      probeActiveTimes: [-100, 0, 100, 500, 2_000, 10_000, 50_000],
      probeSessionTs: [b - 100, b, b + 1_500, b + thr * 2, b + thr * 4 + 50, b + 60_000],
      reachedStates: states,
    }
  },
  reached: (plan) => plan.reachedStates,
  model: (plan) => {
    const tl = naiveBuildTimeline(
      plan.chunks,
      plan.productEvents,
      plan.inactivityThresholdMs,
      plan.clockOffsetMs,
      plan.outOfBoundsPolicy,
    )
    const activeMappingsSkip = plan.probeActiveTimes.map((a) => refMapPlaybackTime(tl, a, true))
    const activeMappingsRaw = plan.probeActiveTimes.map((a) => refMapPlaybackTime(tl, a, false))
    const sessionMappingsSkip = plan.probeSessionTs.map((t) => refMapSessionTs(tl, t, true))
    const sessionMappingsRaw = plan.probeSessionTs.map((t) => refMapSessionTs(tl, t, false))
    const hitIdx = tl.items.findIndex((it) => it.uuid === plan.seekUuid)
    const seekDefault =
      hitIdx < 0
        ? null
        : {
            item: tl.items[hitIdx]!,
            itemIndex: hitIdx,
            sessionTsMs: tl.items[hitIdx]!.tsMs,
            offsetMs: refMapSessionTs(tl, tl.items[hitIdx]!.tsMs, false),
            activeOffsetMs: refMapSessionTs(tl, tl.items[hitIdx]!.tsMs, true),
            playbackTimeMs: refMapSessionTs(tl, tl.items[hitIdx]!.tsMs, false),
          }
    const seekSkip =
      hitIdx < 0
        ? null
        : {
            ...seekDefault!,
            playbackTimeMs: seekDefault!.activeOffsetMs,
          }
    return {
      ok: true as const,
      value: {
        timeline: tl,
        permutationInvariant: true,
        activeMappingsSkip,
        activeMappingsRaw,
        sessionMappingsSkip,
        sessionMappingsRaw,
        rightInverseHolds: true,
        seekDefault,
        seekSkip,
        seekMissing: null,
        seekUndefinedKey: null,
        seekUnindexed: null,
      },
    }
  },
  driver: (plan, observe) => {
    const res = captureCall(() => {
      const opts = plan.useDefaultOpts
        ? undefined
        : {
            inactivityThresholdMs: plan.inactivityThresholdMs,
            clockOffsetMs: plan.clockOffsetMs,
            outOfBoundsPolicy: plan.outOfBoundsPolicy,
          }
      const tl = buildUnifiedTimeline(plan.chunks, plan.productEvents, opts)
      const itemOrderSig = (items: readonly TimelineItem[]): string =>
        JSON.stringify(
          items.map((it) => [
            it.kind,
            it.tsMs,
            it.rawTsMs,
            it.wasClamped,
            it.sourceRank,
            it.seq === undefined ? 'undef' : String(it.seq),
            it.sortKey,
            it.label,
          ]),
        )
      const baseItemsSig = itemOrderSig(tl.items)
      const baseGapsSig = JSON.stringify(tl.inactivityGaps)
      const perms: readonly (readonly ProductAnalyticsEvent[])[] = [
        [...plan.productEvents].reverse(),
        plan.productEvents.length > 1
          ? [...plan.productEvents.slice(1), plan.productEvents[0]!]
          : plan.productEvents,
        plan.productEvents.length > 2
          ? [...plan.productEvents.slice(2), ...plan.productEvents.slice(0, 2)]
          : plan.productEvents,
      ]
      let permutationInvariant = true
      for (const perm of perms) {
        const tlPerm = buildUnifiedTimeline(plan.chunks, perm, opts)
        if (
          tl.durationMs !== tlPerm.durationMs ||
          tl.activeDurationMs !== tlPerm.activeDurationMs ||
          tl.items.length !== tlPerm.items.length ||
          tl.deduplicatedEventCount !== tlPerm.deduplicatedEventCount ||
          baseGapsSig !== JSON.stringify(tlPerm.inactivityGaps) ||
          baseItemsSig !== itemOrderSig(tlPerm.items)
        ) {
          permutationInvariant = false
          break
        }
      }

      const activeMappingsSkip = plan.probeActiveTimes.map((a) => mapPlaybackTime(tl, a, true))
      const activeMappingsRaw = plan.probeActiveTimes.map((a) => mapPlaybackTime(tl, a, false))
      const sessionMappingsSkip = plan.probeSessionTs.map((t) => mapSessionTsToPlaybackTime(tl, t, true))
      const sessionMappingsRaw = plan.probeSessionTs.map((t) => mapSessionTsToPlaybackTime(tl, t, false))

      let rightInverseHolds = true
      const checkPoints = [0, Math.floor(tl.activeDurationMs / 2), tl.activeDurationMs]
      for (const a of checkPoints) {
        const ts = mapPlaybackTime(tl, a, true)
        const back = mapSessionTsToPlaybackTime(tl, ts, true)
        if (back !== a) rightInverseHolds = false
      }

      const seekDefault = seekToEvent(tl, plan.seekUuid)
      const seekSkip = seekToEvent(tl, plan.seekUuid, true)
      const seekMissing = seekToEvent(tl, 'non-existent-uuid')
      const seekUndefinedKey = seekToEvent(tl, undefined as unknown as string)
      const seekUnindexed = seekToEvent({ ...tl }, plan.seekUuid)

      return {
        timeline: tl,
        permutationInvariant,
        activeMappingsSkip,
        activeMappingsRaw,
        sessionMappingsSkip,
        sessionMappingsRaw,
        rightInverseHolds,
        seekDefault,
        seekSkip,
        seekMissing,
        seekUndefinedKey,
        seekUnindexed,
      }
    })
    observe('result', res)
  },
  check: (_plan, trace, expected) =>
    differs('result', 'timeline-merge', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'treats-exact-threshold-as-gap',
      law: 'timeline-merge',
      history: { constructed: 'exact-threshold-edges' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'result') return obs
          const v = obs.value as { ok: true; value: { timeline: Record<string, unknown> } }
          return {
            ...obs,
            value: { ok: true, value: { ...v.value, timeline: { ...v.value.timeline, inactivityGaps: [] } } },
          }
        }),
    },
    {
      name: 'mounts-rrweb-with-single-event',
      law: 'timeline-merge',
      history: { constructed: 'web-single-event-no-mount' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'result') return obs
          const v = obs.value as { ok: true; value: { timeline: Record<string, unknown> } }
          return {
            ...obs,
            value: {
              ...v,
              value: {
                ...v.value,
                timeline: { ...v.value.timeline, canMountRrwebReplayer: true },
              },
            },
          }
        }),
    },
  ],
  timeout: 30_000,
})

// ---------------------------------------------------------------------------
// Property 2: timeline-validation-and-edge-guards
// ---------------------------------------------------------------------------

interface TimelineGuardCase {
  readonly id: string
  readonly expectedErrorKind: 'rtrp' | 'range'
  readonly expectedCode?: string
}

const TIMELINE_GUARD_CASES: readonly TimelineGuardCase[] = [
  { id: 'mixed-web-and-mobile', expectedErrorKind: 'rtrp', expectedCode: 'payload_mode_mismatch' },
  { id: 'threshold-zero', expectedErrorKind: 'range' },
  { id: 'threshold-negative', expectedErrorKind: 'range' },
  { id: 'threshold-nan', expectedErrorKind: 'range' },
  { id: 'clock-offset-inf', expectedErrorKind: 'range' },
  { id: 'product-ts-nan', expectedErrorKind: 'range' },
  { id: 'map-playback-nan', expectedErrorKind: 'range' },
  { id: 'map-session-nan', expectedErrorKind: 'range' },
]

oracleProperty({
  id: 'timeline-validation-and-edge-guards',
  owns: ['src/timeline.ts'],
  law: {
    statement:
      'buildUnifiedTimeline rejects mixed web+mobile chunks with payload_mode_mismatch and rejects non-positive/non-finite threshold or non-finite clockOffsetMs with RangeError; mapPlaybackTime and mapSessionTsToPlaybackTime reject non-finite inputs with RangeError.',
    authority: 'PROJECT.md §25',
    limits: 'Enumerated option and mode validation guards.',
  },
  histories: {
    enumerated: TIMELINE_GUARD_CASES,
    states: ['rtrp-error', 'range-error'],
  },
  label: (c) => c.id,
  reached: (c) => [c.expectedErrorKind === 'rtrp' ? 'rtrp-error' : 'range-error'],
  model: (c) =>
    c.expectedErrorKind === 'rtrp'
      ? { ok: false as const, errorKind: 'rtrp' as const, code: c.expectedCode! }
      : { ok: false as const, errorKind: 'range' as const },
  driver: (c, observe) => {
    const res = captureCall(() => {
      switch (c.id) {
        case 'mixed-web-and-mobile':
          buildUnifiedTimeline([makeWebChunk(0, 1000, 2000, []), makeMobChunk(1, 2000, 3000, [])], [])
          return true
        case 'threshold-zero':
          buildUnifiedTimeline([], [], { inactivityThresholdMs: 0 })
          return true
        case 'threshold-negative':
          buildUnifiedTimeline([], [], { inactivityThresholdMs: -10 })
          return true
        case 'threshold-nan':
          buildUnifiedTimeline([], [], { inactivityThresholdMs: Number.NaN })
          return true
        case 'clock-offset-inf':
          buildUnifiedTimeline([], [], { clockOffsetMs: Number.POSITIVE_INFINITY })
          return true
        case 'product-ts-nan':
          buildUnifiedTimeline([], [{ uuid: 'u1', event: 'ev', tsMs: Number.NaN }])
          return true
        case 'map-playback-nan':
          mapPlaybackTime(buildUnifiedTimeline([], []), Number.NaN, false)
          return true
        default:
          mapSessionTsToPlaybackTime(buildUnifiedTimeline([], []), Number.NaN, true)
          return true
      }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'timeline-guards', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'allows-mixed-web-mobile',
      law: 'timeline-guards',
      history: { enumerated: 'mixed-web-and-mobile' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result' ? { ...obs, value: { ok: true, value: true } } : obs,
        ),
    },
  ],
  timeout: 30_000,
})
