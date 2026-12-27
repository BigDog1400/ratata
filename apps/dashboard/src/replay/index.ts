export {
  eventRecordToProductAnalyticsEvent,
  loadReplaySession,
  reconstructMobileFrameAt,
} from './session-loader.js'
export type { LoadedReplaySession } from './session-loader.js'

export {
  PLAYBACK_SPEEDS,
  advancePlayback,
  createPlaybackState,
  findActiveTimelineItemIndex,
  pausePlayback,
  playPlayback,
  seekPlaybackTime,
  seekSessionTimestamp,
  seekToProductEvent,
  setPlaybackSpeed,
  setSkipInactive,
  togglePlayback,
} from './playback-controller.js'
export type {
  CreatePlaybackOptions,
  PlaybackSpeed,
  PlaybackState,
  SeekEventOutcome,
} from './playback-controller.js'

export {
  MASK_REASON_METADATA,
  buildMobileCanvasDrawPlan,
  decodeTextStyleFlags,
  fitViewportToCanvas,
  getMaskReasonMetadata,
  hitTestMobileCanvas,
} from './mobile-canvas.js'
export type {
  CanvasRect,
  DecodedTextStyle,
  DirtyTileDrawOp,
  KeyboardOverlayDrawOp,
  MaskOverlayDrawOp,
  MaskReasonMetadata,
  MobileCanvasDrawPlan,
  MobileCanvasHitResult,
  MobileCanvasPlanOptions,
  MobileNodeHit,
  NodeTextDrawOp,
  TextAlignMode,
  TouchDrawOp,
  TouchSwipeDrawOp,
  ViewportTransform,
  WindowDrawOp,
  WireframeNodeDrawOp,
} from './mobile-canvas.js'

export { renderDrawPlanTo2dContext } from './canvas-renderer.js'
export type { Canvas2DLike, RenderSummary } from './canvas-renderer.js'

export {
  buildRrwebReplayerConfig,
  computeWebReplayScale,
  evaluateWebReplayerMount,
} from './web-replayer-plan.js'
export type {
  RrwebReplayerConfigPlan,
  RrwebReplayerPlanOptions,
  WebReplayScaleResult,
  WebReplayerMountReason,
  WebReplayerMountStatus,
} from './web-replayer-plan.js'
