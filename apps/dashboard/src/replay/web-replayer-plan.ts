import type { UnifiedTimeline } from '@ratata/replay-protocol'

export interface RrwebReplayerPlanOptions {
  readonly speed?: number
  readonly skipInactive?: boolean
  readonly root?: unknown
}

export interface RrwebReplayerConfigPlan {
  readonly speed: number
  readonly skipInactive: boolean
  readonly root?: unknown
  readonly UNSAFE_replayCanvas: false
  readonly showWarning: false
  readonly showDebug: false
  readonly pauseAnimation: true
}

export type WebReplayerMountReason = 'ready' | 'not_web_mode' | 'insufficient_events'

export interface WebReplayerMountStatus {
  readonly canMount: boolean
  readonly reason: WebReplayerMountReason
  readonly eventCount: number
}

export interface WebReplayScaleResult {
  readonly scale: number
  readonly offsetX: number
  readonly offsetY: number
  readonly scaledW: number
  readonly scaledH: number
}

export function buildRrwebReplayerConfig(
  options?: RrwebReplayerPlanOptions,
): RrwebReplayerConfigPlan {
  const speed =
    options?.speed !== undefined && Number.isFinite(options.speed) && options.speed > 0
      ? options.speed
      : 1
  const skipInactive = options?.skipInactive === true
  return {
    speed,
    skipInactive,
    ...(options?.root !== undefined ? { root: options.root } : {}),
    UNSAFE_replayCanvas: false,
    showWarning: false,
    showDebug: false,
    pauseAnimation: true,
  }
}

export function evaluateWebReplayerMount(timeline: UnifiedTimeline): WebReplayerMountStatus {
  if (timeline.mode !== 'web') {
    return {
      canMount: false,
      reason: 'not_web_mode',
      eventCount: timeline.rrwebEventCount,
    }
  }
  if (!timeline.canMountRrwebReplayer) {
    return {
      canMount: false,
      reason: 'insufficient_events',
      eventCount: timeline.rrwebEventCount,
    }
  }
  return {
    canMount: true,
    reason: 'ready',
    eventCount: timeline.rrwebEventCount,
  }
}

export function computeWebReplayScale(
  containerW: number,
  containerH: number,
  iframeW: number,
  iframeH: number,
): WebReplayScaleResult {
  if (
    !Number.isFinite(containerW) ||
    !Number.isFinite(containerH) ||
    !Number.isFinite(iframeW) ||
    !Number.isFinite(iframeH) ||
    containerW <= 0 ||
    containerH <= 0 ||
    iframeW <= 0 ||
    iframeH <= 0
  ) {
    return { scale: 1, offsetX: 0, offsetY: 0, scaledW: 0, scaledH: 0 }
  }
  const scale = Math.min(containerW / iframeW, containerH / iframeH)
  const scaledW = iframeW * scale
  const scaledH = iframeH * scale
  return {
    scale,
    offsetX: (containerW - scaledW) / 2,
    offsetY: (containerH - scaledH) / 2,
    scaledW,
    scaledH,
  }
}
