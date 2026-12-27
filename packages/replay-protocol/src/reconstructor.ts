import { RtrpError } from './errors.js'
import {
  DEVICE_FLAG_LOW_RAM,
  DEVICE_FLAG_POWER_SAVE,
  DEVICE_FLAG_THERMAL_THROTTLED,
  NODE_FLAG_CHECKED,
  NODE_FLAG_CLICKABLE,
  NODE_FLAG_CLIPPED,
  NODE_FLAG_DISABLED,
  NODE_FLAG_FOCUSED,
  NODE_FLAG_HAS_BG,
  NODE_FLAG_HAS_BORDER,
  NODE_FLAG_HAS_FG,
  NODE_FLAG_HAS_MASK_REASON,
  NODE_FLAG_HAS_RADIUS,
  NODE_FLAG_HAS_SCROLL,
  NODE_FLAG_HAS_TEST_ID,
  NODE_FLAG_HAS_TEXT,
  NODE_FLAG_MASKED,
  NODE_FLAG_OPACITY_LT_1,
  NODE_FLAG_VISIBLE,
  WIN_FLAG_DIALOG,
  WIN_FLAG_FOCUSED,
  WIN_FLAG_HAS_DIM_BACKDROP,
  WIN_FLAG_SECURE,
} from './types.js'
import type {
  DirtyTile,
  LifecycleState,
  MaskBox,
  MaskReason,
  NavType,
  NodeBorder,
  NodeKind,
  NodeScroll,
  NodeUpdate,
  Orientation,
  RtrpChunk,
  SwipeDetails,
  TileFormat,
  TouchPhase,
  WindowSnapshot,
  WireframeNode,
} from './types.js'

export const DEFAULT_TOUCH_TRAIL_WINDOW_MS = 600

export interface ResolvedSessionMeta {
  readonly osVer: string
  readonly deviceModel: string
  readonly appVer: string
  readonly totalRamMb: number
  readonly deviceFlags: number
  readonly lowRam: boolean
  readonly powerSave: boolean
  readonly thermalThrottled: boolean
  readonly maskPolicy: number
  readonly clockSkewHintMs: number
}

export interface ResolvedNodeText {
  readonly value: string
  readonly fontSp: number
  readonly style: number
}

export interface ResolvedWireframeNode {
  readonly nodeId: number
  readonly parentId: number
  readonly kind: NodeKind
  readonly visible: boolean
  readonly masked: boolean
  readonly clipped: boolean
  readonly clickable: boolean
  readonly focused: boolean
  readonly checked: boolean
  readonly disabled: boolean
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly bgRgba?: number
  readonly fgRgba?: number
  readonly border?: NodeBorder
  readonly radiusDp?: number
  readonly opacity?: number
  readonly text?: ResolvedNodeText
  readonly scroll?: NodeScroll
  readonly scrollViewportH?: number
  readonly scrollContentH?: number
  readonly testId?: string
  readonly maskReason?: MaskReason
}

export interface ResolvedWindowSnapshot {
  readonly winId: number
  readonly winFlags: number
  readonly isDialog: boolean
  readonly isSecure: boolean
  readonly hasDimBackdrop: boolean
  readonly isFocused: boolean
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly dimAlpha: number
  readonly nodes: readonly ResolvedWireframeNode[]
}

export interface ResolvedNodeUpdate {
  readonly nodeId: number
  readonly parentId?: number
  readonly kind?: NodeKind
  readonly flags?: number
  readonly pos?: readonly [number, number]
  readonly size?: readonly [number, number]
  readonly bgRgba?: number
  readonly fgRgba?: number
  readonly border?: NodeBorder
  readonly radiusDp?: number
  readonly opacity?: number
  readonly text?: ResolvedNodeText
  readonly scroll?: NodeScroll
  readonly testId?: string
  readonly maskReason?: MaskReason
}

export interface ViewportState {
  readonly wDp: number
  readonly hDp: number
  readonly densityX100: number
  readonly orientation: Orientation
  readonly kbVisible: boolean
  readonly kbHDp: number
  readonly safeTop: number
  readonly safeBottom: number
}

export interface IndexedTouchEvent {
  readonly tsMs: number
  readonly chunkSeq: number
  readonly recordIndex: number
  readonly phase: TouchPhase
  readonly pointerId: number
  readonly xDp: number
  readonly yDp: number
  readonly swipe?: SwipeDetails
  readonly targetNodeId: number
}

export interface ActiveTouchPoint extends IndexedTouchEvent {
  readonly ageMs: number
  readonly opacity: number
}

export interface IndexedNavigationEvent {
  readonly tsMs: number
  readonly chunkSeq: number
  readonly recordIndex: number
  readonly route: string
  readonly prevRoute: string
  readonly navType: NavType
}

export interface IndexedCustomMarker {
  readonly tsMs: number
  readonly chunkSeq: number
  readonly recordIndex: number
  readonly eventUuid: string
  readonly eventName: string
}

export interface IndexedLifecycleEvent {
  readonly tsMs: number
  readonly chunkSeq: number
  readonly recordIndex: number
  readonly state: LifecycleState
  readonly droppedCount: number
}

export interface IndexedViewportEvent {
  readonly tsMs: number
  readonly chunkSeq: number
  readonly recordIndex: number
  readonly wDp: number
  readonly hDp: number
  readonly orientation: Orientation
  readonly kbVisible: boolean
  readonly kbHDp: number
  readonly safeTop: number
  readonly safeBottom: number
}

export interface ActiveDirtyTile {
  readonly fmt: TileFormat
  readonly scaleX100: number
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly data: Uint8Array
}

export type ResolvedMobileRecord =
  | { readonly type: 'session_meta'; readonly meta: ResolvedSessionMeta }
  | { readonly type: 'keyframe'; readonly windows: readonly ResolvedWindowSnapshot[] }
  | {
      readonly type: 'delta_frame'
      readonly winId: number
      readonly removedIds: readonly number[]
      readonly addedNodes: readonly ResolvedWireframeNode[]
      readonly updatedNodes: readonly ResolvedNodeUpdate[]
    }
  | { readonly type: 'touch_event'; readonly touch: IndexedTouchEvent }
  | {
      readonly type: 'scroll_event'
      readonly nodeId: number
      readonly scrollX: number
      readonly scrollY: number
      readonly viewportH: number
      readonly contentH: number
    }
  | { readonly type: 'navigation_event'; readonly navigation: IndexedNavigationEvent }
  | { readonly type: 'viewport_event'; readonly viewport: IndexedViewportEvent }
  | { readonly type: 'mask_region'; readonly winId: number; readonly boxes: readonly MaskBox[] }
  | {
      readonly type: 'dirty_tile_frame'
      readonly winId: number
      readonly fmt: TileFormat
      readonly scaleX100: number
      readonly tiles: readonly DirtyTile[]
    }
  | { readonly type: 'lifecycle_event'; readonly lifecycle: IndexedLifecycleEvent }
  | { readonly type: 'custom_marker'; readonly marker: IndexedCustomMarker }

export interface IndexedTimelineEntry {
  readonly tsMs: number
  readonly chunkSeq: number
  readonly recordIndex: number
  readonly record: ResolvedMobileRecord
}

export interface KeyframeIndexEntry {
  readonly keyframeIndex: number
  readonly tsMs: number
  readonly entryIndex: number
  readonly chunkSeq: number
  readonly windows: readonly ResolvedWindowSnapshot[]
  readonly sessionMeta: ResolvedSessionMeta | null
  readonly viewport: ViewportState
  readonly currentRoute: string | null
  readonly prevRoute: string | null
  readonly lifecycleState: LifecycleState
  readonly totalDroppedFrames: number
}

export interface MobileReplayIndex {
  readonly startTsMs: number
  readonly endTsMs: number
  readonly durationMs: number
  readonly chunkCount: number
  readonly deduplicatedChunks: number
  readonly initialViewport: ViewportState
  readonly entries: readonly IndexedTimelineEntry[]
  readonly keyframes: readonly KeyframeIndexEntry[]
  readonly touches: readonly IndexedTouchEvent[]
  readonly navigations: readonly IndexedNavigationEvent[]
  readonly markers: readonly IndexedCustomMarker[]
  readonly lifecycleEvents: readonly IndexedLifecycleEvent[]
  readonly viewports: readonly IndexedViewportEvent[]
}

export interface ReconstructOptions {
  readonly touchTrailWindowMs?: number
}

export interface ReconstructedState {
  readonly tsMs: number
  readonly keyframeIndex: number
  readonly appliedEntryIndex: number
  readonly sessionMeta: ResolvedSessionMeta | null
  readonly viewport: ViewportState
  readonly windows: readonly ResolvedWindowSnapshot[]
  readonly maskRegions: Readonly<Record<number, readonly MaskBox[]>>
  readonly dirtyTiles: Readonly<Record<number, readonly ActiveDirtyTile[]>>
  readonly activeTouches: readonly ActiveTouchPoint[]
  readonly currentRoute: string | null
  readonly prevRoute: string | null
  readonly lifecycleState: LifecycleState
  readonly totalDroppedFrames: number
}

interface MutableWireframeNode {
  nodeId: number
  parentId: number
  kind: NodeKind
  visible: boolean
  masked: boolean
  clipped: boolean
  clickable: boolean
  focused: boolean
  checked: boolean
  disabled: boolean
  x: number
  y: number
  w: number
  h: number
  bgRgba?: number
  fgRgba?: number
  border?: NodeBorder
  radiusDp?: number
  opacity?: number
  text?: ResolvedNodeText
  scroll?: NodeScroll
  scrollViewportH?: number
  scrollContentH?: number
  testId?: string
  maskReason?: MaskReason
}

interface MutableWindow {
  readonly winId: number
  readonly winFlags: number
  readonly isDialog: boolean
  readonly isSecure: boolean
  readonly hasDimBackdrop: boolean
  readonly isFocused: boolean
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly dimAlpha: number
  readonly nodesMap: Map<number, MutableWireframeNode>
}

const DEFAULT_VIEWPORT: ViewportState = {
  wDp: 0,
  hDp: 0,
  densityX100: 100,
  orientation: 'portrait',
  kbVisible: false,
  kbHDp: 0,
  safeTop: 0,
  safeBottom: 0,
}

const stateIndexRegistry = new WeakMap<ReconstructedState, MobileReplayIndex>()

/** Deterministic locale-independent string comparator. */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/** Resolves a chunk-local string table ID (`sid = 0` is always `""`). */
export function resolveSid(table: readonly string[], sid: number | undefined): string {
  return typeof sid === 'number' && Number.isInteger(sid) && sid >= 0 && sid < table.length
    ? (table[sid] ?? '')
    : ''
}

/** Deduplicates chunks by `(session_id, window_id, chunk_seq)` and sorts canonically. */
export function deduplicateAndSortChunks(chunks: readonly RtrpChunk[]): {
  readonly chunks: RtrpChunk[]
  readonly deduplicatedCount: number
} {
  const seen = new Set<string>()
  const unique: RtrpChunk[] = []
  let deduplicatedCount = 0

  for (const chunk of chunks) {
    const key = `${chunk.header.session_id}:${chunk.header.window_id}:${chunk.header.chunk_seq}`
    if (seen.has(key)) {
      deduplicatedCount += 1
      continue
    }
    seen.add(key)
    unique.push(chunk)
  }

  unique.sort(
    (a, b) =>
      a.header.chunk_seq - b.header.chunk_seq ||
      a.header.base_ts_ms - b.header.base_ts_ms ||
      compareStrings(a.header.window_id, b.header.window_id),
  )

  return { chunks: unique, deduplicatedCount }
}

function resolveWireframeNode(
  node: WireframeNode,
  stringTable: readonly string[],
): ResolvedWireframeNode {
  const out: MutableWireframeNode = {
    nodeId: node.node_id,
    parentId: node.parent_id,
    kind: node.kind,
    visible: node.visible,
    masked: node.masked,
    clipped: node.clipped,
    clickable: node.clickable,
    focused: node.focused,
    checked: node.checked,
    disabled: node.disabled,
    x: node.x,
    y: node.y,
    w: node.w,
    h: node.h,
  }
  if (node.bg_rgba !== undefined) out.bgRgba = node.bg_rgba
  if (node.fg_rgba !== undefined) out.fgRgba = node.fg_rgba
  if (node.border !== undefined) out.border = { ...node.border }
  if (node.radius_dp !== undefined) out.radiusDp = node.radius_dp
  if (node.opacity !== undefined) out.opacity = node.opacity
  if (node.text !== undefined && !node.masked) {
    out.text = {
      value: resolveSid(stringTable, node.text.text_sid),
      fontSp: node.text.font_sp,
      style: node.text.style,
    }
  }
  if (node.scroll !== undefined) out.scroll = { ...node.scroll }
  if (node.test_id_sid !== undefined) out.testId = resolveSid(stringTable, node.test_id_sid)
  if (node.mask_reason !== undefined) out.maskReason = node.mask_reason
  return out
}

function resolveWindowSnapshot(
  win: WindowSnapshot,
  stringTable: readonly string[],
): ResolvedWindowSnapshot {
  const isSecure = (win.win_flags & WIN_FLAG_SECURE) !== 0
  return {
    winId: win.win_id,
    winFlags: win.win_flags,
    isDialog: (win.win_flags & WIN_FLAG_DIALOG) !== 0,
    isSecure,
    hasDimBackdrop: (win.win_flags & WIN_FLAG_HAS_DIM_BACKDROP) !== 0,
    isFocused: (win.win_flags & WIN_FLAG_FOCUSED) !== 0,
    x: win.x,
    y: win.y,
    w: win.w,
    h: win.h,
    dimAlpha: win.dim_alpha,
    nodes: isSecure ? [] : win.nodes.map((n) => resolveWireframeNode(n, stringTable)),
  }
}

function resolveNodeUpdate(
  upd: NodeUpdate,
  stringTable: readonly string[],
): ResolvedNodeUpdate {
  const out: {
    nodeId: number
    parentId?: number
    kind?: NodeKind
    flags?: number
    pos?: readonly [number, number]
    size?: readonly [number, number]
    bgRgba?: number
    fgRgba?: number
    border?: NodeBorder
    radiusDp?: number
    opacity?: number
    text?: ResolvedNodeText
    scroll?: NodeScroll
    testId?: string
    maskReason?: MaskReason
  } = { nodeId: upd.node_id }

  if (upd.parent_id !== undefined) out.parentId = upd.parent_id
  if (upd.kind !== undefined) out.kind = upd.kind
  if (upd.flags !== undefined) out.flags = upd.flags
  if (upd.pos !== undefined) out.pos = [upd.pos[0], upd.pos[1]]
  if (upd.size !== undefined) out.size = [upd.size[0], upd.size[1]]
  if (upd.bg_rgba !== undefined) out.bgRgba = upd.bg_rgba
  if (upd.fg_rgba !== undefined) out.fgRgba = upd.fg_rgba
  if (upd.border !== undefined) out.border = { ...upd.border }
  if (upd.radius_dp !== undefined) out.radiusDp = upd.radius_dp
  if (upd.opacity !== undefined) out.opacity = upd.opacity
  if (upd.text !== undefined) {
    out.text = {
      value: resolveSid(stringTable, upd.text.text_sid),
      fontSp: upd.text.font_sp,
      style: upd.text.style,
    }
  }
  if (upd.scroll !== undefined) out.scroll = { ...upd.scroll }
  if (upd.test_id_sid !== undefined) out.testId = resolveSid(stringTable, upd.test_id_sid)
  if (upd.mask_reason !== undefined) out.maskReason = upd.mask_reason
  return out
}

/** Builds an immutable O(log K) Keyframe seek index over mobile RTRP chunks. */
export function buildMobileReplayIndex(chunks: readonly RtrpChunk[]): MobileReplayIndex {
  for (const chunk of chunks) {
    if (chunk.payload.kind !== 'mobile') {
      throw new RtrpError(
        'payload_mode_mismatch',
        'buildMobileReplayIndex requires mobile RTRP chunks',
      )
    }
  }

  const { chunks: deduped, deduplicatedCount } = deduplicateAndSortChunks(chunks)
  if (deduped.length === 0) {
    return {
      startTsMs: 0,
      endTsMs: 0,
      durationMs: 0,
      chunkCount: 0,
      deduplicatedChunks: deduplicatedCount,
      initialViewport: DEFAULT_VIEWPORT,
      entries: [],
      keyframes: [],
      touches: [],
      navigations: [],
      markers: [],
      lifecycleEvents: [],
      viewports: [],
    }
  }

  const firstHdr = deduped[0]!.header
  const initialViewport: ViewportState = {
    wDp: firstHdr.viewport_w,
    hDp: firstHdr.viewport_h,
    densityX100: firstHdr.density_x100,
    orientation: firstHdr.orientation,
    kbVisible: false,
    kbHDp: 0,
    safeTop: 0,
    safeBottom: 0,
  }

  let startTsMs = Infinity
  let endTsMs = -Infinity
  const entries: IndexedTimelineEntry[] = []

  for (const chunk of deduped) {
    startTsMs = Math.min(startTsMs, chunk.header.base_ts_ms)
    endTsMs = Math.max(endTsMs, chunk.header.end_ts_ms)

    const stringTable: string[] = ['']
    const records = chunk.payload.kind === 'mobile' ? chunk.payload.data : []

    for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
      const rec = records[recordIndex]!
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

      let resolved: ResolvedMobileRecord
      switch (p.type) {
        case 'session_meta':
          resolved = {
            type: 'session_meta',
            meta: {
              osVer: resolveSid(stringTable, p.os_ver_sid),
              deviceModel: resolveSid(stringTable, p.device_model_sid),
              appVer: resolveSid(stringTable, p.app_ver_sid),
              totalRamMb: p.total_ram_mb,
              deviceFlags: p.device_flags,
              lowRam: (p.device_flags & DEVICE_FLAG_LOW_RAM) !== 0,
              powerSave: (p.device_flags & DEVICE_FLAG_POWER_SAVE) !== 0,
              thermalThrottled: (p.device_flags & DEVICE_FLAG_THERMAL_THROTTLED) !== 0,
              maskPolicy: p.mask_policy,
              clockSkewHintMs: p.clock_skew_hint_ms,
            },
          }
          break
        case 'keyframe':
          resolved = {
            type: 'keyframe',
            windows: p.windows.map((w) => resolveWindowSnapshot(w, stringTable)),
          }
          break
        case 'delta_frame':
          resolved = {
            type: 'delta_frame',
            winId: p.win_id,
            removedIds: [...p.removed_ids],
            addedNodes: p.added_nodes.map((n) => resolveWireframeNode(n, stringTable)),
            updatedNodes: p.updated_nodes.map((u) => resolveNodeUpdate(u, stringTable)),
          }
          break
        case 'touch_event':
          resolved = {
            type: 'touch_event',
            touch:
              p.swipe !== undefined
                ? {
                    tsMs,
                    chunkSeq: chunk.header.chunk_seq,
                    recordIndex,
                    phase: p.phase,
                    pointerId: p.pointer_id,
                    xDp: p.x_dp,
                    yDp: p.y_dp,
                    swipe: { ...p.swipe },
                    targetNodeId: p.target_node_id,
                  }
                : {
                    tsMs,
                    chunkSeq: chunk.header.chunk_seq,
                    recordIndex,
                    phase: p.phase,
                    pointerId: p.pointer_id,
                    xDp: p.x_dp,
                    yDp: p.y_dp,
                    targetNodeId: p.target_node_id,
                  },
          }
          break
        case 'scroll_event':
          resolved = {
            type: 'scroll_event',
            nodeId: p.node_id,
            scrollX: p.scroll_x,
            scrollY: p.scroll_y,
            viewportH: p.viewport_h,
            contentH: p.content_h,
          }
          break
        case 'navigation_event':
          resolved = {
            type: 'navigation_event',
            navigation: {
              tsMs,
              chunkSeq: chunk.header.chunk_seq,
              recordIndex,
              route: resolveSid(stringTable, p.route_sid),
              prevRoute: resolveSid(stringTable, p.prev_route_sid),
              navType: p.nav_type,
            },
          }
          break
        case 'viewport_event':
          resolved = {
            type: 'viewport_event',
            viewport: {
              tsMs,
              chunkSeq: chunk.header.chunk_seq,
              recordIndex,
              wDp: p.w_dp,
              hDp: p.h_dp,
              orientation: p.orientation,
              kbVisible: p.kb_visible,
              kbHDp: p.kb_h_dp,
              safeTop: p.safe_top,
              safeBottom: p.safe_bottom,
            },
          }
          break
        case 'mask_region':
          resolved = {
            type: 'mask_region',
            winId: p.win_id,
            boxes: p.boxes.map((b) => ({ ...b })),
          }
          break
        case 'dirty_tile_frame':
          resolved = {
            type: 'dirty_tile_frame',
            winId: p.win_id,
            fmt: p.fmt,
            scaleX100: p.scale_x100,
            tiles: p.tiles.map((t) => ({
              x: t.x,
              y: t.y,
              w: t.w,
              h: t.h,
              data: t.data.slice(),
            })),
          }
          break
        case 'lifecycle_event':
          resolved = {
            type: 'lifecycle_event',
            lifecycle: {
              tsMs,
              chunkSeq: chunk.header.chunk_seq,
              recordIndex,
              state: p.state,
              droppedCount: p.dropped_count,
            },
          }
          break
        default:
          resolved = {
            type: 'custom_marker',
            marker: {
              tsMs,
              chunkSeq: chunk.header.chunk_seq,
              recordIndex,
              eventUuid: p.event_uuid,
              eventName: resolveSid(stringTable, p.event_name_sid),
            },
          }
          break
      }

      endTsMs = Math.max(endTsMs, tsMs)
      entries.push({ tsMs, chunkSeq: chunk.header.chunk_seq, recordIndex, record: resolved })
    }
  }

  entries.sort(
    (a, b) => a.tsMs - b.tsMs || a.chunkSeq - b.chunkSeq || a.recordIndex - b.recordIndex,
  )

  const keyframes: KeyframeIndexEntry[] = []
  const touches: IndexedTouchEvent[] = []
  const navigations: IndexedNavigationEvent[] = []
  const markers: IndexedCustomMarker[] = []
  const lifecycleEvents: IndexedLifecycleEvent[] = []
  const viewports: IndexedViewportEvent[] = []

  let sessionMeta: ResolvedSessionMeta | null = null
  let viewport: ViewportState = initialViewport
  let currentRoute: string | null = null
  let prevRoute: string | null = null
  let lifecycleState: LifecycleState = 'foreground'
  let totalDroppedFrames = 0

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const entry = entries[entryIndex]!
    const r = entry.record
    switch (r.type) {
      case 'session_meta':
        sessionMeta = r.meta
        break
      case 'viewport_event':
        viewports.push(r.viewport)
        viewport = {
          wDp: r.viewport.wDp,
          hDp: r.viewport.hDp,
          densityX100: viewport.densityX100,
          orientation: r.viewport.orientation,
          kbVisible: r.viewport.kbVisible,
          kbHDp: r.viewport.kbHDp,
          safeTop: r.viewport.safeTop,
          safeBottom: r.viewport.safeBottom,
        }
        break
      case 'navigation_event':
        navigations.push(r.navigation)
        currentRoute = r.navigation.route
        prevRoute = r.navigation.prevRoute
        break
      case 'lifecycle_event':
        lifecycleEvents.push(r.lifecycle)
        lifecycleState = r.lifecycle.state
        totalDroppedFrames += r.lifecycle.droppedCount
        break
      case 'touch_event':
        touches.push(r.touch)
        break
      case 'custom_marker':
        markers.push(r.marker)
        break
      case 'keyframe':
        keyframes.push({
          keyframeIndex: keyframes.length,
          tsMs: entry.tsMs,
          entryIndex,
          chunkSeq: entry.chunkSeq,
          windows: r.windows,
          sessionMeta,
          viewport,
          currentRoute,
          prevRoute,
          lifecycleState,
          totalDroppedFrames,
        })
        break
      default:
        break
    }
  }

  return {
    startTsMs,
    endTsMs,
    durationMs: endTsMs - startTsMs,
    chunkCount: deduped.length,
    deduplicatedChunks: deduplicatedCount,
    initialViewport,
    entries,
    keyframes,
    touches,
    navigations,
    markers,
    lifecycleEvents,
    viewports,
  }
}

/** O(log K) binary search for the rightmost keyframe with `tsMs <= targetTsMs` (`-1` if none). */
export function findKeyframeIndexAtOrBefore(
  keyframes: readonly KeyframeIndexEntry[],
  targetTsMs: number,
): number {
  let lo = 0
  let hi = keyframes.length - 1
  let result = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (keyframes[mid]!.tsMs <= targetTsMs) {
      result = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return result
}

function findFirstTouchAtOrAfter(touches: readonly IndexedTouchEvent[], minTsMs: number): number {
  let lo = 0
  let hi = touches.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (touches[mid]!.tsMs < minTsMs) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function cloneNode(node: ResolvedWireframeNode): MutableWireframeNode {
  return { ...node }
}

function cloneWindowsToMap(windows: readonly ResolvedWindowSnapshot[]): Map<number, MutableWindow> {
  const map = new Map<number, MutableWindow>()
  for (const win of windows) {
    const nodesMap = new Map<number, MutableWireframeNode>()
    for (const node of win.nodes) {
      nodesMap.set(node.nodeId, cloneNode(node))
    }
    map.set(win.winId, {
      winId: win.winId,
      winFlags: win.winFlags,
      isDialog: win.isDialog,
      isSecure: win.isSecure,
      hasDimBackdrop: win.hasDimBackdrop,
      isFocused: win.isFocused,
      x: win.x,
      y: win.y,
      w: win.w,
      h: win.h,
      dimAlpha: win.dimAlpha,
      nodesMap,
    })
  }
  return map
}

function applyDeltaFrame(
  windowsMap: Map<number, MutableWindow>,
  winId: number,
  removedIds: readonly number[],
  addedNodes: readonly ResolvedWireframeNode[],
  updatedNodes: readonly ResolvedNodeUpdate[],
): void {
  const win = windowsMap.get(winId)
  if (win === undefined || win.isSecure) {
    return
  }

  for (const id of removedIds) {
    win.nodesMap.delete(id)
  }

  for (const node of addedNodes) {
    win.nodesMap.set(node.nodeId, cloneNode(node))
  }

  for (const upd of updatedNodes) {
    const node = win.nodesMap.get(upd.nodeId)
    if (node === undefined) {
      continue
    }
    if (upd.parentId !== undefined) node.parentId = upd.parentId
    if (upd.kind !== undefined) node.kind = upd.kind
    if (upd.flags !== undefined) {
      const f = upd.flags
      node.visible = (f & NODE_FLAG_VISIBLE) !== 0
      node.masked = (f & NODE_FLAG_MASKED) !== 0
      node.clipped = (f & NODE_FLAG_CLIPPED) !== 0
      node.clickable = (f & NODE_FLAG_CLICKABLE) !== 0
      node.focused = (f & NODE_FLAG_FOCUSED) !== 0
      node.checked = (f & NODE_FLAG_CHECKED) !== 0
      node.disabled = (f & NODE_FLAG_DISABLED) !== 0

      if ((f & NODE_FLAG_HAS_BG) === 0) delete node.bgRgba
      if ((f & NODE_FLAG_HAS_FG) === 0) delete node.fgRgba
      if ((f & NODE_FLAG_HAS_BORDER) === 0) delete node.border
      if ((f & NODE_FLAG_HAS_RADIUS) === 0) delete node.radiusDp
      if ((f & NODE_FLAG_OPACITY_LT_1) === 0) delete node.opacity
      if ((f & NODE_FLAG_HAS_TEXT) === 0 || node.masked) delete node.text
      if ((f & NODE_FLAG_HAS_SCROLL) === 0) {
        delete node.scroll
        delete node.scrollViewportH
        delete node.scrollContentH
      }
      if ((f & NODE_FLAG_HAS_TEST_ID) === 0) delete node.testId
      if ((f & NODE_FLAG_HAS_MASK_REASON) === 0) delete node.maskReason
    }
    if (upd.pos !== undefined) {
      node.x = upd.pos[0]
      node.y = upd.pos[1]
    }
    if (upd.size !== undefined) {
      node.w = upd.size[0]
      node.h = upd.size[1]
    }
    if (upd.bgRgba !== undefined) node.bgRgba = upd.bgRgba
    if (upd.fgRgba !== undefined) node.fgRgba = upd.fgRgba
    if (upd.border !== undefined) node.border = { ...upd.border }
    if (upd.radiusDp !== undefined) node.radiusDp = upd.radiusDp
    if (upd.opacity !== undefined) node.opacity = upd.opacity
    if (upd.text !== undefined && !node.masked) node.text = { ...upd.text }
    if (upd.scroll !== undefined) node.scroll = { ...upd.scroll }
    if (upd.testId !== undefined) node.testId = upd.testId
    if (upd.maskReason !== undefined) node.maskReason = upd.maskReason
  }
}

/**
 * Reconstructs mobile UI wireframe state at `targetTsMs` via O(log K) Keyframe seek
 * (with pure incremental forward-step fast path when `prevState` belongs to `index` and
 * shares the same keyframe segment).
 */
export function reconstructAt(
  index: MobileReplayIndex,
  targetTsMs: number,
  prevState?: ReconstructedState,
  options?: ReconstructOptions,
): ReconstructedState {
  if (!Number.isFinite(targetTsMs)) {
    throw new RangeError('targetTsMs must be a finite number')
  }
  const touchWindowMs =
    options !== undefined && options.touchTrailWindowMs !== undefined
      ? options.touchTrailWindowMs
      : DEFAULT_TOUCH_TRAIL_WINDOW_MS
  if (!Number.isFinite(touchWindowMs) || touchWindowMs < 0) {
    throw new RangeError('touchTrailWindowMs must be a finite non-negative number')
  }

  const targetKfIdx = findKeyframeIndexAtOrBefore(index.keyframes, targetTsMs)
  const canReusePrev =
    prevState !== undefined &&
    stateIndexRegistry.get(prevState) === index &&
    targetTsMs >= prevState.tsMs &&
    targetKfIdx === prevState.keyframeIndex

  let windowsMap: Map<number, MutableWindow>
  const maskRegionsMap = new Map<number, MaskBox[]>()
  const dirtyTilesMap = new Map<number, ActiveDirtyTile[]>()
  let sessionMeta: ResolvedSessionMeta | null
  let viewport: ViewportState
  let currentRoute: string | null
  let prevRoute: string | null
  let lifecycleState: LifecycleState
  let totalDroppedFrames: number
  let startEntryIndex: number
  let appliedEntryIndex: number

  if (canReusePrev) {
    windowsMap = cloneWindowsToMap(prevState.windows)
    for (const [k, boxes] of Object.entries(prevState.maskRegions)) {
      maskRegionsMap.set(Number(k), [...boxes])
    }
    for (const [k, tiles] of Object.entries(prevState.dirtyTiles)) {
      dirtyTilesMap.set(
        Number(k),
        tiles.map((t) => ({ ...t })),
      )
    }
    sessionMeta = prevState.sessionMeta
    viewport = prevState.viewport
    currentRoute = prevState.currentRoute
    prevRoute = prevState.prevRoute
    lifecycleState = prevState.lifecycleState
    totalDroppedFrames = prevState.totalDroppedFrames
    startEntryIndex = prevState.appliedEntryIndex + 1
    appliedEntryIndex = prevState.appliedEntryIndex
  } else if (targetKfIdx >= 0) {
    const kf = index.keyframes[targetKfIdx]!
    windowsMap = cloneWindowsToMap(kf.windows)
    sessionMeta = kf.sessionMeta
    viewport = kf.viewport
    currentRoute = kf.currentRoute
    prevRoute = kf.prevRoute
    lifecycleState = kf.lifecycleState
    totalDroppedFrames = kf.totalDroppedFrames
    startEntryIndex = kf.entryIndex + 1
    appliedEntryIndex = kf.entryIndex
  } else {
    windowsMap = new Map()
    sessionMeta = null
    viewport = index.initialViewport
    currentRoute = null
    prevRoute = null
    lifecycleState = 'foreground'
    totalDroppedFrames = 0
    startEntryIndex = 0
    appliedEntryIndex = -1
  }

  for (let i = startEntryIndex; i < index.entries.length; i++) {
    const entry = index.entries[i]!
    if (entry.tsMs > targetTsMs) {
      break
    }
    const r = entry.record
    switch (r.type) {
      case 'session_meta':
        sessionMeta = r.meta
        break
      case 'delta_frame':
        applyDeltaFrame(windowsMap, r.winId, r.removedIds, r.addedNodes, r.updatedNodes)
        break
      case 'scroll_event':
        for (const win of windowsMap.values()) {
          const node = win.nodesMap.get(r.nodeId)
          if (node !== undefined) {
            node.scroll = { x: r.scrollX, y: r.scrollY }
            node.scrollViewportH = r.viewportH
            node.scrollContentH = r.contentH
          }
        }
        break
      case 'viewport_event':
        viewport = {
          wDp: r.viewport.wDp,
          hDp: r.viewport.hDp,
          densityX100: viewport.densityX100,
          orientation: r.viewport.orientation,
          kbVisible: r.viewport.kbVisible,
          kbHDp: r.viewport.kbHDp,
          safeTop: r.viewport.safeTop,
          safeBottom: r.viewport.safeBottom,
        }
        break
      case 'mask_region':
        if (r.boxes.length === 0) {
          maskRegionsMap.delete(r.winId)
        } else {
          maskRegionsMap.set(r.winId, [...r.boxes])
        }
        break
      case 'dirty_tile_frame': {
        const list = dirtyTilesMap.get(r.winId) ?? []
        for (const tile of r.tiles) {
          const patch: ActiveDirtyTile = {
            fmt: r.fmt,
            scaleX100: r.scaleX100,
            x: tile.x,
            y: tile.y,
            w: tile.w,
            h: tile.h,
            data: tile.data,
          }
          const existingIdx = list.findIndex(
            (t) => t.x === tile.x && t.y === tile.y && t.w === tile.w && t.h === tile.h,
          )
          if (existingIdx >= 0) {
            list[existingIdx] = patch
          } else {
            list.push(patch)
          }
        }
        dirtyTilesMap.set(r.winId, list)
        break
      }
      case 'navigation_event':
        currentRoute = r.navigation.route
        prevRoute = r.navigation.prevRoute
        break
      case 'lifecycle_event':
        lifecycleState = r.lifecycle.state
        totalDroppedFrames += r.lifecycle.droppedCount
        break
      default:
        break
    }
    appliedEntryIndex = i
  }

  const minTouchTs = targetTsMs - touchWindowMs
  const activeTouches: ActiveTouchPoint[] = []
  let touchIdx = findFirstTouchAtOrAfter(index.touches, minTouchTs)
  while (touchIdx < index.touches.length && index.touches[touchIdx]!.tsMs <= targetTsMs) {
    const touch = index.touches[touchIdx]!
    const ageMs = targetTsMs - touch.tsMs
    const opacity = touchWindowMs === 0 ? 1 : 1 - ageMs / touchWindowMs
    activeTouches.push({ ...touch, ageMs, opacity })
    touchIdx += 1
  }

  const windows: ResolvedWindowSnapshot[] = []
  for (const win of windowsMap.values()) {
    const nodes: ResolvedWireframeNode[] = []
    for (const node of win.nodesMap.values()) {
      nodes.push(cloneNode(node))
    }
    windows.push({
      winId: win.winId,
      winFlags: win.winFlags,
      isDialog: win.isDialog,
      isSecure: win.isSecure,
      hasDimBackdrop: win.hasDimBackdrop,
      isFocused: win.isFocused,
      x: win.x,
      y: win.y,
      w: win.w,
      h: win.h,
      dimAlpha: win.dimAlpha,
      nodes,
    })
  }

  const maskRegions: Record<number, readonly MaskBox[]> = {}
  for (const [winId, boxes] of maskRegionsMap.entries()) {
    maskRegions[winId] = boxes
  }

  const dirtyTiles: Record<number, readonly ActiveDirtyTile[]> = {}
  for (const [winId, tiles] of dirtyTilesMap.entries()) {
    dirtyTiles[winId] = tiles
  }

  const state: ReconstructedState = {
    tsMs: targetTsMs,
    keyframeIndex: targetKfIdx,
    appliedEntryIndex,
    sessionMeta,
    viewport,
    windows,
    maskRegions,
    dirtyTiles,
    activeTouches,
    currentRoute,
    prevRoute,
    lifecycleState,
    totalDroppedFrames,
  }
  stateIndexRegistry.set(state, index)
  return state
}
