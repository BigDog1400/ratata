import {
  mapPlaybackTime,
  mapSessionTsToPlaybackTime,
  seekToEvent,
} from '@ratata/replay-protocol'
import type { SeekToEventResult, UnifiedTimeline } from '@ratata/replay-protocol'

export const PLAYBACK_SPEEDS = [0.5, 1, 2, 4, 8] as const

export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number]

export interface PlaybackState {
  readonly playing: boolean
  readonly speed: PlaybackSpeed
  readonly skipInactive: boolean
  readonly playbackTimeMs: number
  readonly sessionTsMs: number
  readonly activeTimelineItemIndex: number
  readonly effectiveDurationMs: number
}

export interface CreatePlaybackOptions {
  readonly speed?: PlaybackSpeed
  readonly skipInactive?: boolean
  readonly playing?: boolean
}

export interface SeekEventOutcome {
  readonly state: PlaybackState
  readonly match: SeekToEventResult
}

function getEffectiveDurationMs(timeline: UnifiedTimeline, skipInactive: boolean): number {
  return skipInactive ? timeline.activeDurationMs : timeline.durationMs
}

export function findActiveTimelineItemIndex(
  timeline: UnifiedTimeline,
  sessionTsMs: number,
): number {
  if (!Number.isFinite(sessionTsMs)) {
    return -1
  }
  const items = timeline.items
  let lo = 0
  let hi = items.length - 1
  let result = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (items[mid]!.tsMs <= sessionTsMs) {
      result = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return result
}

export function createPlaybackState(
  timeline: UnifiedTimeline,
  options?: CreatePlaybackOptions,
): PlaybackState {
  const skipInactive = options?.skipInactive === true
  const speed: PlaybackSpeed = options?.speed ?? 1
  const playing = options?.playing === true
  const effectiveDurationMs = getEffectiveDurationMs(timeline, skipInactive)
  const sessionTsMs = mapPlaybackTime(timeline, 0, skipInactive)
  return {
    playing,
    speed,
    skipInactive,
    playbackTimeMs: 0,
    sessionTsMs,
    activeTimelineItemIndex: findActiveTimelineItemIndex(timeline, sessionTsMs),
    effectiveDurationMs,
  }
}

export function playPlayback(state: PlaybackState, timeline: UnifiedTimeline): PlaybackState {
  if (state.playbackTimeMs >= state.effectiveDurationMs) {
    const sessionTsMs = mapPlaybackTime(timeline, 0, state.skipInactive)
    return {
      ...state,
      playing: true,
      playbackTimeMs: 0,
      sessionTsMs,
      activeTimelineItemIndex: findActiveTimelineItemIndex(timeline, sessionTsMs),
    }
  }
  return {
    ...state,
    playing: true,
  }
}

export function pausePlayback(state: PlaybackState): PlaybackState {
  return { ...state, playing: false }
}

export function togglePlayback(state: PlaybackState, timeline: UnifiedTimeline): PlaybackState {
  return state.playing ? pausePlayback(state) : playPlayback(state, timeline)
}

export function setPlaybackSpeed(state: PlaybackState, speed: PlaybackSpeed): PlaybackState {
  return { ...state, speed }
}

export function setSkipInactive(
  state: PlaybackState,
  timeline: UnifiedTimeline,
  skipInactive: boolean,
): PlaybackState {
  const effectiveDurationMs = getEffectiveDurationMs(timeline, skipInactive)
  const playbackTimeMs = mapSessionTsToPlaybackTime(timeline, state.sessionTsMs, skipInactive)
  return {
    ...state,
    skipInactive,
    playbackTimeMs,
    effectiveDurationMs,
  }
}

export function seekPlaybackTime(
  state: PlaybackState,
  timeline: UnifiedTimeline,
  playbackTimeMs: number,
): PlaybackState {
  const clampedTime = Number.isFinite(playbackTimeMs)
    ? Math.min(state.effectiveDurationMs, Math.max(0, playbackTimeMs))
    : 0
  const sessionTsMs = mapPlaybackTime(timeline, clampedTime, state.skipInactive)
  return {
    ...state,
    playbackTimeMs: clampedTime,
    sessionTsMs,
    activeTimelineItemIndex: findActiveTimelineItemIndex(timeline, sessionTsMs),
  }
}

export function seekSessionTimestamp(
  state: PlaybackState,
  timeline: UnifiedTimeline,
  sessionTsMs: number,
): PlaybackState {
  const clampedTs = Number.isFinite(sessionTsMs)
    ? Math.min(timeline.endTsMs, Math.max(timeline.startTsMs, sessionTsMs))
    : timeline.startTsMs
  const playbackTimeMs = mapSessionTsToPlaybackTime(timeline, clampedTs, state.skipInactive)
  return {
    ...state,
    playbackTimeMs,
    sessionTsMs: clampedTs,
    activeTimelineItemIndex: findActiveTimelineItemIndex(timeline, clampedTs),
  }
}

export function seekToProductEvent(
  state: PlaybackState,
  timeline: UnifiedTimeline,
  eventUuid: string,
): SeekEventOutcome | null {
  const match = seekToEvent(timeline, eventUuid, state.skipInactive)
  if (match === null) {
    return null
  }
  return {
    match,
    state: {
      ...state,
      playbackTimeMs: match.playbackTimeMs,
      sessionTsMs: match.sessionTsMs,
      activeTimelineItemIndex: match.itemIndex,
    },
  }
}

export function advancePlayback(
  state: PlaybackState,
  timeline: UnifiedTimeline,
  deltaWallMs: number,
): PlaybackState {
  if (!state.playing || !Number.isFinite(deltaWallMs) || deltaWallMs <= 0) {
    return state
  }
  const rawNext = state.playbackTimeMs + deltaWallMs * state.speed
  const reachedEnd = rawNext >= state.effectiveDurationMs
  const nextPlaybackTime = reachedEnd ? state.effectiveDurationMs : rawNext
  const sessionTsMs = mapPlaybackTime(timeline, nextPlaybackTime, state.skipInactive)
  return {
    ...state,
    playing: !reachedEnd,
    playbackTimeMs: nextPlaybackTime,
    sessionTsMs,
    activeTimelineItemIndex: findActiveTimelineItemIndex(timeline, sessionTsMs),
  }
}
