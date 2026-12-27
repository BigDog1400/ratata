import {
  buildMobileReplayIndex,
  buildUnifiedTimeline,
  decodeStream,
  deduplicateAndSortChunks,
  reconstructAt,
} from '@ratata/replay-protocol'
import type {
  BuildTimelineOptions,
  MobileReplayIndex,
  ProductAnalyticsEvent,
  ReconstructOptions,
  ReconstructedState,
  ReplayTimelineMode,
  RtrpChunk,
  UnifiedTimeline,
} from '@ratata/replay-protocol'
import type { EventRecord } from '../api/types.js'

export interface LoadedReplaySession {
  readonly mode: ReplayTimelineMode
  readonly chunks: readonly RtrpChunk[]
  readonly deduplicatedChunkCount: number
  readonly timeline: UnifiedTimeline
  readonly mobileIndex: MobileReplayIndex | null
  readonly canMountRrwebReplayer: boolean
  readonly durationMs: number
  readonly activeDurationMs: number
}

export function eventRecordToProductAnalyticsEvent(ev: EventRecord): ProductAnalyticsEvent {
  return {
    uuid: ev.uuid,
    event: ev.event,
    tsMs: ev.ts_ms,
    seq: ev.seq,
    properties: ev.properties,
  }
}

export function loadReplaySession(
  streamBytes: Uint8Array,
  events: readonly EventRecord[],
  options?: BuildTimelineOptions,
): LoadedReplaySession {
  const rawChunks = streamBytes.byteLength === 0 ? [] : decodeStream(streamBytes)
  const productEvents = events.map(eventRecordToProductAnalyticsEvent)
  const timeline = buildUnifiedTimeline(rawChunks, productEvents, options)
  const deduped = deduplicateAndSortChunks(rawChunks)
  const mobileIndex = timeline.mode === 'mobile' ? buildMobileReplayIndex(deduped.chunks) : null

  return {
    mode: timeline.mode,
    chunks: deduped.chunks,
    deduplicatedChunkCount: deduped.deduplicatedCount,
    timeline,
    mobileIndex,
    canMountRrwebReplayer: timeline.canMountRrwebReplayer,
    durationMs: timeline.durationMs,
    activeDurationMs: timeline.activeDurationMs,
  }
}

export function reconstructMobileFrameAt(
  session: LoadedReplaySession,
  sessionTsMs: number,
  prevState?: ReconstructedState,
  options?: ReconstructOptions,
): ReconstructedState | null {
  if (session.mobileIndex === null) {
    return null
  }
  return reconstructAt(session.mobileIndex, sessionTsMs, prevState, options)
}
