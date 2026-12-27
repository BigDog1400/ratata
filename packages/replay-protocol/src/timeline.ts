import { RtrpError } from './errors.js'
import { compareStrings, deduplicateAndSortChunks, resolveSid } from './reconstructor.js'
import type { LifecycleState, RtrpChunk } from './types.js'

export const DEFAULT_INACTIVITY_THRESHOLD_MS = 10_000

export const TIMELINE_SOURCE_RANK = {
  mobile_lifecycle: 0,
  mobile_navigation: 1,
  rrweb: 2,
  mobile_touch: 3,
  mobile_marker: 4,
  product_event: 5,
} as const

export type TimelineItemKind = keyof typeof TIMELINE_SOURCE_RANK

export interface ProductAnalyticsEvent {
  readonly uuid: string
  readonly event: string
  readonly tsMs: number
  readonly seq?: number
  readonly properties?: Readonly<Record<string, unknown>>
}

export type OutOfBoundsEventPolicy = 'clamp' | 'filter' | 'include'

export interface BuildTimelineOptions {
  readonly inactivityThresholdMs?: number
  readonly clockOffsetMs?: number
  readonly outOfBoundsPolicy?: OutOfBoundsEventPolicy
}

export interface ParsedRrwebEvent {
  readonly type: number
  readonly timestamp: number
  readonly data: unknown
  readonly raw: Readonly<Record<string, unknown>>
}

export type InactivityGapReason = 'idle' | 'background' | 'paused'

export interface InactivityGap {
  readonly startTsMs: number
  readonly endTsMs: number
  readonly durationMs: number
  readonly reason: InactivityGapReason
}

export interface TimelineItem {
  readonly kind: TimelineItemKind
  readonly tsMs: number
  readonly rawTsMs: number
  readonly wasClamped: boolean
  readonly sourceRank: number
  readonly sortKey: string
  readonly seq?: number
  readonly uuid?: string
  readonly label: string
  readonly data: Readonly<Record<string, unknown>>
}

export type ReplayTimelineMode = 'web' | 'mobile' | 'empty'

export interface UnifiedTimeline {
  readonly mode: ReplayTimelineMode
  readonly startTsMs: number
  readonly endTsMs: number
  readonly durationMs: number
  readonly activeDurationMs: number
  readonly items: readonly TimelineItem[]
  readonly inactivityGaps: readonly InactivityGap[]
  readonly rrwebEvents: readonly ParsedRrwebEvent[]
  readonly rrwebEventCount: number
  readonly canMountRrwebReplayer: boolean
  readonly deduplicatedEventCount: number
}

export interface SeekToEventResult {
  readonly item: TimelineItem
  readonly itemIndex: number
  readonly sessionTsMs: number
  readonly offsetMs: number
  readonly activeOffsetMs: number
  readonly playbackTimeMs: number
}

const timelineUuidIndex = new WeakMap<UnifiedTimeline, Map<string, number>>()

const GAP_REASONS: readonly InactivityGapReason[] = ['idle', 'paused', 'background']

const GAP_REASON_PRIORITY: Readonly<Record<InactivityGapReason, number>> = {
  idle: 0,
  paused: 1,
  background: 2,
}

function padNum(n: number): string {
  return String(n).padStart(10, '0')
}

function rrwebTypeLabel(rrwebType: number): string {
  switch (rrwebType) {
    case 0:
      return 'rrweb:dom_content_loaded'
    case 1:
      return 'rrweb:load'
    case 2:
      return 'rrweb:full_snapshot'
    case 3:
      return 'rrweb:incremental_snapshot'
    case 4:
      return 'rrweb:meta'
    case 5:
      return 'rrweb:custom'
    case 6:
      return 'rrweb:plugin'
    default:
      return `rrweb:type_${rrwebType}`
  }
}

function seqTier(v: number | undefined): number {
  if (v === undefined) return 1
  return Number.isNaN(v) ? 2 : 0
}

function compareOptionalSeq(a: number | undefined, b: number | undefined): number {
  const tierDiff = seqTier(a) - seqTier(b)
  if (tierDiff !== 0) return tierDiff
  return a! < b! ? -1 : a! > b! ? 1 : 0
}

function compareProductEvents(a: ProductAnalyticsEvent, b: ProductAnalyticsEvent): number {
  return (
    a.tsMs - b.tsMs ||
    compareOptionalSeq(a.seq, b.seq) ||
    compareStrings(a.event, b.event)
  )
}

function compareTimelineItems(a: TimelineItem, b: TimelineItem): number {
  const base = a.tsMs - b.tsMs || a.sourceRank - b.sourceRank
  if (base !== 0) return base
  const seqDiff = compareOptionalSeq(a.seq, b.seq)
  if (seqDiff !== 0) return seqDiff
  return compareStrings(a.sortKey, b.sortKey)
}

function mergeInactivityGaps(
  candidates: readonly { readonly startTsMs: number; readonly endTsMs: number; readonly reason: InactivityGapReason }[],
): InactivityGap[] {
  if (candidates.length === 0) {
    return []
  }
  const sorted = [...candidates].sort((a, b) => a.startTsMs - b.startTsMs)
  const merged: InactivityGap[] = []
  let currStart = sorted[0]!.startTsMs
  let currEnd = sorted[0]!.endTsMs
  let currReason = sorted[0]!.reason

  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!
    if (next.startTsMs <= currEnd) {
      currEnd = Math.max(currEnd, next.endTsMs)
      currReason =
        GAP_REASONS[Math.max(GAP_REASON_PRIORITY[currReason], GAP_REASON_PRIORITY[next.reason])]!
    } else {
      merged.push({
        startTsMs: currStart,
        endTsMs: currEnd,
        durationMs: currEnd - currStart,
        reason: currReason,
      })
      currStart = next.startTsMs
      currEnd = next.endTsMs
      currReason = next.reason
    }
  }

  merged.push({
    startTsMs: currStart,
    endTsMs: currEnd,
    durationMs: currEnd - currStart,
    reason: currReason,
  })
  return merged
}

/**
 * Merges Web `rrweb` OR Mobile `RTRP` chunks with product analytics events into a unified,
 * permutation-invariant, deduplicated timeline with skip-inactivity gap compression.
 */
export function buildUnifiedTimeline(
  chunks: readonly RtrpChunk[],
  productEvents: readonly ProductAnalyticsEvent[],
  options?: BuildTimelineOptions,
): UnifiedTimeline {
  const inactivityThresholdMs =
    options !== undefined && options.inactivityThresholdMs !== undefined
      ? options.inactivityThresholdMs
      : DEFAULT_INACTIVITY_THRESHOLD_MS
  if (!Number.isFinite(inactivityThresholdMs) || inactivityThresholdMs <= 0) {
    throw new RangeError('inactivityThresholdMs must be a finite positive number')
  }

  const clockOffsetMs =
    options !== undefined && options.clockOffsetMs !== undefined ? options.clockOffsetMs : 0
  if (!Number.isFinite(clockOffsetMs)) {
    throw new RangeError('clockOffsetMs must be a finite number')
  }

  const outOfBoundsPolicy: OutOfBoundsEventPolicy =
    options !== undefined && options.outOfBoundsPolicy !== undefined
      ? options.outOfBoundsPolicy
      : 'clamp'

  let mode: ReplayTimelineMode = 'empty'
  for (const chunk of chunks) {
    const chunkMode: ReplayTimelineMode =
      chunk.payload.kind === 'web_rrweb_ndjson' ? 'web' : 'mobile'
    if (mode === 'empty') {
      mode = chunkMode
    } else if (mode !== chunkMode) {
      throw new RtrpError(
        'payload_mode_mismatch',
        'cannot mix web rrweb and mobile wireframe chunks in one timeline',
      )
    }
  }

  const { chunks: dedupedChunks } = deduplicateAndSortChunks(chunks)

  let startTsMs = Infinity
  let endTsMs = -Infinity
  const activityTimestamps: number[] = []
  const items: TimelineItem[] = []
  const rrwebEvents: ParsedRrwebEvent[] = []
  const mobileLifecycleSpans: { readonly tsMs: number; readonly state: LifecycleState }[] = []
  const mobileMarkersByUuid = new Map<
    string,
    {
      readonly tsMs: number
      readonly chunkSeq: number
      readonly recordIndex: number
      readonly eventName: string
    }
  >()
  let deduplicatedEventCount = 0

  for (const chunk of dedupedChunks) {
    startTsMs = Math.min(startTsMs, chunk.header.base_ts_ms)
    endTsMs = Math.max(endTsMs, chunk.header.end_ts_ms)

    if (chunk.payload.kind === 'web_rrweb_ndjson') {
      for (let lineIndex = 0; lineIndex < chunk.payload.data.length; lineIndex++) {
        const line = chunk.payload.data[lineIndex]!
        const rawObj = JSON.parse(line) as Record<string, unknown>
        const rawTs = rawObj['timestamp']
        const tsMs = Number.isFinite(rawTs) ? (rawTs as number) : chunk.header.base_ts_ms
        const rawType = rawObj['type']
        const rrwebType = Number.isFinite(rawType) ? (rawType as number) : -1

        startTsMs = Math.min(startTsMs, tsMs)
        endTsMs = Math.max(endTsMs, tsMs)
        activityTimestamps.push(tsMs)

        rrwebEvents.push({
          type: rrwebType,
          timestamp: tsMs,
          data: rawObj['data'],
          raw: rawObj,
        })

        items.push({
          kind: 'rrweb',
          tsMs,
          rawTsMs: tsMs,
          wasClamped: false,
          sourceRank: TIMELINE_SOURCE_RANK.rrweb,
          sortKey: `${padNum(chunk.header.chunk_seq)}:${padNum(lineIndex)}`,
          label: rrwebTypeLabel(rrwebType),
          data: { rrwebType, chunkSeq: chunk.header.chunk_seq, lineIndex },
        })
      }
    } else {
      const stringTable: string[] = ['']
      for (let recordIndex = 0; recordIndex < chunk.payload.data.length; recordIndex++) {
        const rec = chunk.payload.data[recordIndex]!
        const tsMs = chunk.header.base_ts_ms + rec.delta_ts_ms
        const p = rec.payload

        if (p.type === 'string_table_append') {
          for (const str of p.strings) {
            stringTable.push(str)
          }
          continue
        }
        if (p.type === 'unknown') {
          continue
        }

        endTsMs = Math.max(endTsMs, tsMs)

        switch (p.type) {
          case 'keyframe':
          case 'delta_frame':
          case 'scroll_event':
          case 'viewport_event':
            activityTimestamps.push(tsMs)
            break
          case 'touch_event':
            activityTimestamps.push(tsMs)
            items.push({
              kind: 'mobile_touch',
              tsMs,
              rawTsMs: tsMs,
              wasClamped: false,
              sourceRank: TIMELINE_SOURCE_RANK.mobile_touch,
              sortKey: `${padNum(chunk.header.chunk_seq)}:${padNum(recordIndex)}`,
              label: `touch:${p.phase}`,
              data: {
                phase: p.phase,
                pointerId: p.pointer_id,
                xDp: p.x_dp,
                yDp: p.y_dp,
                targetNodeId: p.target_node_id,
              },
            })
            break
          case 'navigation_event': {
            activityTimestamps.push(tsMs)
            const route = resolveSid(stringTable, p.route_sid)
            const prevRoute = resolveSid(stringTable, p.prev_route_sid)
            items.push({
              kind: 'mobile_navigation',
              tsMs,
              rawTsMs: tsMs,
              wasClamped: false,
              sourceRank: TIMELINE_SOURCE_RANK.mobile_navigation,
              sortKey: `${padNum(chunk.header.chunk_seq)}:${padNum(recordIndex)}`,
              label: route,
              data: { route, prevRoute, navType: p.nav_type },
            })
            break
          }
          case 'lifecycle_event':
            if (p.state === 'foreground' || p.state === 'resumed') {
              activityTimestamps.push(tsMs)
            }
            mobileLifecycleSpans.push({ tsMs, state: p.state })
            items.push({
              kind: 'mobile_lifecycle',
              tsMs,
              rawTsMs: tsMs,
              wasClamped: false,
              sourceRank: TIMELINE_SOURCE_RANK.mobile_lifecycle,
              sortKey: `${padNum(chunk.header.chunk_seq)}:${padNum(recordIndex)}`,
              label: `lifecycle:${p.state}`,
              data: { state: p.state, droppedCount: p.dropped_count },
            })
            break
          case 'custom_marker': {
            activityTimestamps.push(tsMs)
            const eventName = resolveSid(stringTable, p.event_name_sid)
            const existing = mobileMarkersByUuid.get(p.event_uuid)
            if (existing !== undefined) {
              deduplicatedEventCount += 1
              if (tsMs < existing.tsMs) {
                mobileMarkersByUuid.set(p.event_uuid, {
                  tsMs,
                  chunkSeq: chunk.header.chunk_seq,
                  recordIndex,
                  eventName,
                })
              }
            } else {
              mobileMarkersByUuid.set(p.event_uuid, {
                tsMs,
                chunkSeq: chunk.header.chunk_seq,
                recordIndex,
                eventName,
              })
            }
            break
          }
          default:
            break
        }
      }
    }
  }

  rrwebEvents.sort((a, b) => a.timestamp - b.timestamp)

  // Permutation-invariant product event deduplication by UUID.
  const dedupedProducts = new Map<string, ProductAnalyticsEvent>()
  for (const ev of productEvents) {
    if (!Number.isFinite(ev.tsMs)) {
      throw new RangeError('product event tsMs must be a finite number')
    }
    const existing = dedupedProducts.get(ev.uuid)
    if (existing !== undefined) {
      deduplicatedEventCount += 1
      if (compareProductEvents(ev, existing) < 0) {
        dedupedProducts.set(ev.uuid, ev)
      }
    } else {
      dedupedProducts.set(ev.uuid, ev)
    }
  }

  const keptProductUuids = new Set<string>()
  const replayStartTsMs = startTsMs
  const replayEndTsMs = endTsMs

  for (const ev of dedupedProducts.values()) {
    const adjustedTsMs = ev.tsMs + clockOffsetMs
    let itemTsMs = adjustedTsMs
    let wasClamped = false

    if (mode !== 'empty') {
      if (outOfBoundsPolicy === 'filter') {
        if (adjustedTsMs < replayStartTsMs || adjustedTsMs > replayEndTsMs) {
          continue
        }
      } else if (outOfBoundsPolicy === 'clamp') {
        itemTsMs = Math.min(replayEndTsMs, Math.max(replayStartTsMs, adjustedTsMs))
        wasClamped = itemTsMs !== adjustedTsMs
      } else {
        startTsMs = Math.min(startTsMs, adjustedTsMs)
        endTsMs = Math.max(endTsMs, adjustedTsMs)
      }
    }

    keptProductUuids.add(ev.uuid)
    activityTimestamps.push(itemTsMs)

    const item: {
      kind: TimelineItemKind
      tsMs: number
      rawTsMs: number
      wasClamped: boolean
      sourceRank: number
      sortKey: string
      seq?: number
      uuid: string
      label: string
      data: Readonly<Record<string, unknown>>
    } = {
      kind: 'product_event',
      tsMs: itemTsMs,
      rawTsMs: adjustedTsMs,
      wasClamped,
      sourceRank: TIMELINE_SOURCE_RANK.product_event,
      sortKey: ev.uuid,
      uuid: ev.uuid,
      label: ev.event,
      data: ev.properties !== undefined ? { ...ev.properties } : {},
    }
    if (ev.seq !== undefined) {
      item.seq = ev.seq
    }
    items.push(item)
  }

  for (const [uuid, marker] of mobileMarkersByUuid.entries()) {
    if (keptProductUuids.has(uuid)) {
      deduplicatedEventCount += 1
      continue
    }
    items.push({
      kind: 'mobile_marker',
      tsMs: marker.tsMs,
      rawTsMs: marker.tsMs,
      wasClamped: false,
      sourceRank: TIMELINE_SOURCE_RANK.mobile_marker,
      sortKey: uuid,
      uuid,
      label: marker.eventName,
      data: { chunkSeq: marker.chunkSeq, recordIndex: marker.recordIndex },
    })
  }

  items.sort(compareTimelineItems)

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
  const gapCandidates: {
    readonly startTsMs: number
    readonly endTsMs: number
    readonly reason: InactivityGapReason
  }[] = []

  const clampedActive = activityTimestamps
    .map((t) => Math.min(endTsMs, Math.max(startTsMs, t)))
    .sort((a, b) => a - b)

  if (clampedActive.length === 0) {
    if (durationMs > inactivityThresholdMs) {
      gapCandidates.push({ startTsMs, endTsMs, reason: 'idle' })
    }
  } else {
    let prevActive = clampedActive[0]!
    if (prevActive - startTsMs > inactivityThresholdMs) {
      gapCandidates.push({ startTsMs, endTsMs: prevActive, reason: 'idle' })
    }
    for (let i = 1; i !== clampedActive.length; i++) {
      const curr = clampedActive[i]!
      if (curr - prevActive > inactivityThresholdMs) {
        gapCandidates.push({ startTsMs: prevActive, endTsMs: curr, reason: 'idle' })
      }
      prevActive = curr
    }
    if (endTsMs - prevActive > inactivityThresholdMs) {
      gapCandidates.push({ startTsMs: prevActive, endTsMs, reason: 'idle' })
    }
  }

  mobileLifecycleSpans.sort((a, b) => a.tsMs - b.tsMs)
  let openSpan: { readonly start: number; readonly reason: 'background' | 'paused' } | null = null
  for (const lc of mobileLifecycleSpans) {
    if (lc.state === 'background' || lc.state === 'paused') {
      if (openSpan === null) {
        openSpan = { start: lc.tsMs, reason: lc.state }
      }
    } else if (lc.state === 'foreground' || lc.state === 'resumed') {
      if (openSpan !== null) {
        const spanStart = Math.max(startTsMs, openSpan.start)
        const spanEnd = Math.min(endTsMs, lc.tsMs)
        if (spanEnd > spanStart) {
          gapCandidates.push({ startTsMs: spanStart, endTsMs: spanEnd, reason: openSpan.reason })
        }
        openSpan = null
      }
    }
  }
  if (openSpan !== null) {
    const spanStart = Math.max(startTsMs, openSpan.start)
    if (endTsMs > spanStart) {
      gapCandidates.push({ startTsMs: spanStart, endTsMs, reason: openSpan.reason })
    }
  }

  const inactivityGaps = mergeInactivityGaps(gapCandidates)
  let totalGapMs = 0
  for (const gap of inactivityGaps) {
    totalGapMs += gap.durationMs
  }
  const activeDurationMs = durationMs - totalGapMs

  const timeline: UnifiedTimeline = {
    mode,
    startTsMs,
    endTsMs,
    durationMs,
    activeDurationMs,
    items,
    inactivityGaps,
    rrwebEvents,
    rrwebEventCount: rrwebEvents.length,
    canMountRrwebReplayer: mode === 'web' && rrwebEvents.length >= 2,
    deduplicatedEventCount,
  }

  const uuidMap = new Map<string, number>()
  for (let i = 0; i < items.length; i++) {
    const uuid = items[i]!.uuid
    if (uuid !== undefined) {
      uuidMap.set(uuid, i)
    }
  }
  timelineUuidIndex.set(timeline, uuidMap)

  return timeline
}

/** Maps a playback scrubber offset (in wall or active time) to an absolute session UTC timestamp. */
export function mapPlaybackTime(
  timeline: UnifiedTimeline,
  activeTimeMs: number,
  skipInactive: boolean,
): number {
  if (!Number.isFinite(activeTimeMs)) {
    throw new RangeError('activeTimeMs must be a finite number')
  }
  if (!skipInactive) {
    const clamped = Math.min(timeline.durationMs, Math.max(0, activeTimeMs))
    return timeline.startTsMs + clamped
  }
  if (timeline.activeDurationMs === 0) {
    return timeline.startTsMs
  }
  let remaining = Math.min(timeline.activeDurationMs, Math.max(0, activeTimeMs))
  let cursor = timeline.startTsMs
  for (const gap of timeline.inactivityGaps) {
    const activeBeforeGap = gap.startTsMs - cursor
    if (remaining < activeBeforeGap) {
      return cursor + remaining
    }
    remaining -= activeBeforeGap
    cursor = gap.endTsMs
  }
  return Math.min(timeline.endTsMs, cursor + remaining)
}

/** Maps an absolute session UTC timestamp to playback scrubber offset (wall or active time). */
export function mapSessionTsToPlaybackTime(
  timeline: UnifiedTimeline,
  sessionTsMs: number,
  skipInactive: boolean,
): number {
  if (!Number.isFinite(sessionTsMs)) {
    throw new RangeError('sessionTsMs must be a finite number')
  }
  const clampedTs = Math.min(timeline.endTsMs, Math.max(timeline.startTsMs, sessionTsMs))
  const rawOffset = clampedTs - timeline.startTsMs
  if (!skipInactive) {
    return rawOffset
  }
  let skippedMs = 0
  for (const gap of timeline.inactivityGaps) {
    skippedMs += Math.max(0, Math.min(clampedTs, gap.endTsMs) - gap.startTsMs)
  }
  return rawOffset - skippedMs
}

/** O(1) seek lookup for a product event or mobile custom marker by UUID. */
export function seekToEvent(
  timeline: UnifiedTimeline,
  eventUuid: string,
  skipInactive = false,
): SeekToEventResult | null {
  const indexMap = timelineUuidIndex.get(timeline)
  const itemIndex = indexMap?.get(eventUuid)
  if (itemIndex === undefined) {
    return null
  }
  const item = timeline.items[itemIndex]!
  const sessionTsMs = item.tsMs
  const offsetMs = mapSessionTsToPlaybackTime(timeline, sessionTsMs, false)
  const activeOffsetMs = mapSessionTsToPlaybackTime(timeline, sessionTsMs, true)
  return {
    item,
    itemIndex,
    sessionTsMs,
    offsetMs,
    activeOffsetMs,
    playbackTimeMs: skipInactive ? activeOffsetMs : offsetMs,
  }
}
