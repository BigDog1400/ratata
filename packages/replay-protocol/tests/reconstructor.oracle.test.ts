/*
 * Contract — O(log K) Mobile Replay Keyframe Seek & DeltaFrame Reconstructor
 *
 * Owns:
 *   - src/reconstructor.ts
 *
 * Contract at a glance:
 *   const idx = buildMobileReplayIndex(chunks)                    // -> deduped, chunk-local string-resolved index
 *   const kf = findKeyframeIndexAtOrBefore(idx.keyframes, tsMs)   // -> rightmost keyframe <= tsMs in O(log K)
 *   const st = reconstructAt(idx, tsMs, prevState?, options?)     // -> exact state matching naive O(N) full replay
 *
 * Laws verified:
 *   1. reconstructor-seek-matches-naive-replay: For every multi-chunk mobile RTRP session,
 *      both the built MobileReplayIndex metadata/arrays AND reconstructAt(idx, t) match an
 *      independent naive O(N) full replay without mutating prevState or input tile buffers.
 *   2. reconstructor-incremental-fast-path: Sequential forward steps inside one keyframe segment
 *      reuse prevState (including exact same-timestamp reuse t === prev.tsMs) in O(1) per step.
 *   3. reconstructor-error-guards-and-binary-search: Invalid mode, non-finite targetTsMs, and invalid
 *      touchTrailWindowMs reject cleanly; 64-keyframe binary search matches linear scan at every edge.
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
  buildMobileReplayIndex,
  compareStrings,
  deduplicateAndSortChunks,
  findKeyframeIndexAtOrBefore,
  reconstructAt,
  resolveSid,
} from '../src/reconstructor.js'
import type {
  ActiveDirtyTile,
  MobileReplayIndex,
  ReconstructedState,
  ResolvedSessionMeta,
  ResolvedWindowSnapshot,
  ResolvedWireframeNode,
  ViewportState,
} from '../src/reconstructor.js'
import type {
  LifecycleState,
  MaskBox,
  NodeUpdate,
  RtrpChunk,
  RtrpRecord,
  WireframeNode,
} from '../src/types.js'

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

function normalizeIndex(idx: MobileReplayIndex): Record<string, unknown> {
  return {
    startTsMs: idx.startTsMs,
    endTsMs: idx.endTsMs,
    durationMs: idx.durationMs,
    chunkCount: idx.chunkCount,
    deduplicatedChunks: idx.deduplicatedChunks,
    initialViewport: idx.initialViewport,
    keyframeMeta: idx.keyframes.map((k) => ({
      keyframeIndex: k.keyframeIndex,
      tsMs: k.tsMs,
      entryIndex: k.entryIndex,
      chunkSeq: k.chunkSeq,
      windows: k.windows,
    })),
    entryOrder: idx.entries.map((e) => ({
      tsMs: e.tsMs,
      chunkSeq: e.chunkSeq,
      recordIndex: e.recordIndex,
      type: e.record.type,
      deltaUpdates:
        e.record.type === 'delta_frame' ? e.record.updatedNodes : undefined,
      dirtyTiles:
        e.record.type === 'dirty_tile_frame'
          ? e.record.tiles.map((t) => ({
              x: t.x,
              y: t.y,
              w: t.w,
              h: t.h,
              data: Array.from(t.data),
            }))
          : undefined,
    })),
    touches: idx.touches,
    navigations: idx.navigations,
    markers: idx.markers,
    lifecycleEvents: idx.lifecycleEvents,
    viewports: idx.viewports,
  }
}

function normalizeState(st: ReconstructedState): Record<string, unknown> {
  const dirtyTiles: Record<string, unknown[]> = {}
  for (const [k, tiles] of Object.entries(st.dirtyTiles)) {
    dirtyTiles[k] = tiles.map((t: ActiveDirtyTile) => ({
      fmt: t.fmt,
      scaleX100: t.scaleX100,
      x: t.x,
      y: t.y,
      w: t.w,
      h: t.h,
      data: Array.from(t.data),
    }))
  }
  return {
    tsMs: st.tsMs,
    keyframeIndex: st.keyframeIndex,
    appliedEntryIndex: st.appliedEntryIndex,
    sessionMeta: st.sessionMeta,
    viewport: st.viewport,
    windows: st.windows,
    maskRegions: st.maskRegions,
    dirtyTiles,
    activeTouches: st.activeTouches,
    currentRoute: st.currentRoute,
    prevRoute: st.prevRoute,
    lifecycleState: st.lifecycleState,
    totalDroppedFrames: st.totalDroppedFrames,
  }
}

// ---------------------------------------------------------------------------
// Independent naive O(N) reference model (ZERO runtime imports from src/)
// ---------------------------------------------------------------------------

function refCompareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function refSid(table: readonly string[], sid: number | undefined): string {
  return typeof sid === 'number' && Number.isInteger(sid) && sid >= 0 && sid < table.length
    ? (table[sid] ?? '')
    : ''
}

function refResolveNode(n: WireframeNode, tbl: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    nodeId: n.node_id,
    parentId: n.parent_id,
    kind: n.kind,
    visible: n.visible,
    masked: n.masked,
    clipped: n.clipped,
    clickable: n.clickable,
    focused: n.focused,
    checked: n.checked,
    disabled: n.disabled,
    x: n.x,
    y: n.y,
    w: n.w,
    h: n.h,
  }
  if (n.bg_rgba !== undefined) out['bgRgba'] = n.bg_rgba
  if (n.fg_rgba !== undefined) out['fgRgba'] = n.fg_rgba
  if (n.border !== undefined) out['border'] = { ...n.border }
  if (n.radius_dp !== undefined) out['radiusDp'] = n.radius_dp
  if (n.opacity !== undefined) out['opacity'] = n.opacity
  if (n.text !== undefined && !n.masked) {
    out['text'] = {
      value: refSid(tbl, n.text.text_sid),
      fontSp: n.text.font_sp,
      style: n.text.style,
    }
  }
  if (n.scroll !== undefined) out['scroll'] = { ...n.scroll }
  if (n.test_id_sid !== undefined) out['testId'] = refSid(tbl, n.test_id_sid)
  if (n.mask_reason !== undefined) out['maskReason'] = n.mask_reason
  return out
}

function refResolveUpdate(u: NodeUpdate, tbl: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { nodeId: u.node_id }
  if (u.parent_id !== undefined) out['parentId'] = u.parent_id
  if (u.kind !== undefined) out['kind'] = u.kind
  if (u.flags !== undefined) out['flags'] = u.flags
  if (u.pos !== undefined) out['pos'] = [u.pos[0], u.pos[1]]
  if (u.size !== undefined) out['size'] = [u.size[0], u.size[1]]
  if (u.bg_rgba !== undefined) out['bgRgba'] = u.bg_rgba
  if (u.fg_rgba !== undefined) out['fgRgba'] = u.fg_rgba
  if (u.border !== undefined) out['border'] = { ...u.border }
  if (u.radius_dp !== undefined) out['radiusDp'] = u.radius_dp
  if (u.opacity !== undefined) out['opacity'] = u.opacity
  if (u.text !== undefined) {
    out['text'] = {
      value: refSid(tbl, u.text.text_sid),
      fontSp: u.text.font_sp,
      style: u.text.style,
    }
  }
  if (u.scroll !== undefined) out['scroll'] = { ...u.scroll }
  if (u.test_id_sid !== undefined) out['testId'] = refSid(tbl, u.test_id_sid)
  if (u.mask_reason !== undefined) out['maskReason'] = u.mask_reason
  return out
}

function naiveReplay(
  chunks: readonly RtrpChunk[],
  seekTargetsMs: readonly number[],
  touchWindowMs: number,
) {
  const seen = new Set<string>()
  const unique: RtrpChunk[] = []
  let dedupChunks = 0
  for (const c of chunks) {
    const key = `${c.header.session_id}:${c.header.window_id}:${c.header.chunk_seq}`
    if (seen.has(key)) {
      dedupChunks += 1
    } else {
      seen.add(key)
      unique.push(c)
    }
  }
  unique.sort(
    (a, b) =>
      a.header.chunk_seq - b.header.chunk_seq ||
      a.header.base_ts_ms - b.header.base_ts_ms ||
      refCompareStr(a.header.window_id, b.header.window_id),
  )

  const initialViewport: ViewportState =
    unique.length === 0
      ? {
          wDp: 0,
          hDp: 0,
          densityX100: 100,
          orientation: 'portrait',
          kbVisible: false,
          kbHDp: 0,
          safeTop: 0,
          safeBottom: 0,
        }
      : {
          wDp: unique[0]!.header.viewport_w,
          hDp: unique[0]!.header.viewport_h,
          densityX100: unique[0]!.header.density_x100,
          orientation: unique[0]!.header.orientation,
          kbVisible: false,
          kbHDp: 0,
          safeTop: 0,
          safeBottom: 0,
        }

  interface FlatRec {
    readonly tsMs: number
    readonly chunkSeq: number
    readonly recordIndex: number
    readonly stringTable: readonly string[]
    readonly rec: RtrpRecord
  }
  let startTsMs = unique.length === 0 ? 0 : Infinity
  let endTsMs = unique.length === 0 ? 0 : -Infinity
  const flat: FlatRec[] = []
  for (const c of unique) {
    startTsMs = Math.min(startTsMs, c.header.base_ts_ms)
    endTsMs = Math.max(endTsMs, c.header.end_ts_ms)
    const table: string[] = ['']
    if (c.payload.kind !== 'mobile') continue
    for (let i = 0; i < c.payload.data.length; i++) {
      const rec = c.payload.data[i]!
      if (rec.payload.type === 'string_table_append') {
        table.push(...rec.payload.strings)
        continue
      }
      if (rec.payload.type === 'unknown') continue
      const tsMs = c.header.base_ts_ms + rec.delta_ts_ms
      endTsMs = Math.max(endTsMs, tsMs)
      flat.push({
        tsMs,
        chunkSeq: c.header.chunk_seq,
        recordIndex: i,
        stringTable: [...table],
        rec,
      })
    }
  }
  flat.sort((a, b) => a.tsMs - b.tsMs || a.chunkSeq - b.chunkSeq || a.recordIndex - b.recordIndex)

  const keyframeMeta: Record<string, unknown>[] = []
  const touches: Record<string, unknown>[] = []
  const navigations: Record<string, unknown>[] = []
  const markers: Record<string, unknown>[] = []
  const lifecycleEvents: Record<string, unknown>[] = []
  const viewports: Record<string, unknown>[] = []
  const entryOrder: Record<string, unknown>[] = []

  for (let i = 0; i < flat.length; i++) {
    const f = flat[i]!
    const p = f.rec.payload
    entryOrder.push({
      tsMs: f.tsMs,
      chunkSeq: f.chunkSeq,
      recordIndex: f.recordIndex,
      type: p.type,
      deltaUpdates:
        p.type === 'delta_frame'
          ? p.updated_nodes.map((u) => refResolveUpdate(u, f.stringTable))
          : undefined,
      dirtyTiles:
        p.type === 'dirty_tile_frame'
          ? p.tiles.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h, data: Array.from(t.data) }))
          : undefined,
    })
    if (p.type === 'keyframe') {
      keyframeMeta.push({
        keyframeIndex: keyframeMeta.length,
        tsMs: f.tsMs,
        entryIndex: i,
        chunkSeq: f.chunkSeq,
        windows: p.windows.map((w) => {
          const isSecure = (w.win_flags & 2) !== 0
          return {
            winId: w.win_id,
            winFlags: w.win_flags,
            isDialog: (w.win_flags & 1) !== 0,
            isSecure,
            hasDimBackdrop: (w.win_flags & 4) !== 0,
            isFocused: (w.win_flags & 8) !== 0,
            x: w.x,
            y: w.y,
            w: w.w,
            h: w.h,
            dimAlpha: w.dim_alpha,
            nodes: isSecure ? [] : w.nodes.map((n) => refResolveNode(n, f.stringTable)),
          }
        }),
      })
    } else if (p.type === 'touch_event') {
      const tObj: Record<string, unknown> = {
        tsMs: f.tsMs,
        chunkSeq: f.chunkSeq,
        recordIndex: f.recordIndex,
        phase: p.phase,
        pointerId: p.pointer_id,
        xDp: p.x_dp,
        yDp: p.y_dp,
        targetNodeId: p.target_node_id,
      }
      if (p.swipe !== undefined) tObj['swipe'] = { ...p.swipe }
      touches.push(tObj)
    } else if (p.type === 'navigation_event') {
      navigations.push({
        tsMs: f.tsMs,
        chunkSeq: f.chunkSeq,
        recordIndex: f.recordIndex,
        route: refSid(f.stringTable, p.route_sid),
        prevRoute: refSid(f.stringTable, p.prev_route_sid),
        navType: p.nav_type,
      })
    } else if (p.type === 'custom_marker') {
      markers.push({
        tsMs: f.tsMs,
        chunkSeq: f.chunkSeq,
        recordIndex: f.recordIndex,
        eventUuid: p.event_uuid,
        eventName: refSid(f.stringTable, p.event_name_sid),
      })
    } else if (p.type === 'lifecycle_event') {
      lifecycleEvents.push({
        tsMs: f.tsMs,
        chunkSeq: f.chunkSeq,
        recordIndex: f.recordIndex,
        state: p.state,
        droppedCount: p.dropped_count,
      })
    } else if (p.type === 'viewport_event') {
      viewports.push({
        tsMs: f.tsMs,
        chunkSeq: f.chunkSeq,
        recordIndex: f.recordIndex,
        wDp: p.w_dp,
        hDp: p.h_dp,
        orientation: p.orientation,
        kbVisible: p.kb_visible,
        kbHDp: p.kb_h_dp,
        safeTop: p.safe_top,
        safeBottom: p.safe_bottom,
      })
    }
  }

  const indexSummary = {
    startTsMs,
    endTsMs,
    durationMs: endTsMs - startTsMs,
    chunkCount: unique.length,
    deduplicatedChunks: dedupChunks,
    initialViewport,
    keyframeMeta,
    entryOrder,
    touches,
    navigations,
    markers,
    lifecycleEvents,
    viewports,
  }

  const reconstructOne = (targetTsMs: number): Record<string, unknown> => {
    let keyframeIndex = -1
    let seenKeyframes = 0
    let appliedEntryIndex = -1
    let sessionMeta: ResolvedSessionMeta | null = null
    let viewport: ViewportState = initialViewport
    let currentRoute: string | null = null
    let prevRoute: string | null = null
    let lifecycleState: LifecycleState = 'foreground'
    let totalDroppedFrames = 0

    interface RefWin {
      winId: number
      winFlags: number
      isDialog: boolean
      isSecure: boolean
      hasDimBackdrop: boolean
      isFocused: boolean
      x: number
      y: number
      w: number
      h: number
      dimAlpha: number
      nodes: Map<number, Record<string, unknown>>
    }
    let wins = new Map<number, RefWin>()
    const maskRegions = new Map<number, MaskBox[]>()
    const dirtyTiles = new Map<number, Record<string, unknown>[]>()

    for (let idx = 0; idx < flat.length; idx++) {
      const f = flat[idx]!
      if (f.tsMs > targetTsMs) break
      appliedEntryIndex = idx
      const p = f.rec.payload
      if (p.type === 'session_meta') {
        sessionMeta = {
          osVer: refSid(f.stringTable, p.os_ver_sid),
          deviceModel: refSid(f.stringTable, p.device_model_sid),
          appVer: refSid(f.stringTable, p.app_ver_sid),
          totalRamMb: p.total_ram_mb,
          deviceFlags: p.device_flags,
          lowRam: (p.device_flags & 1) !== 0,
          powerSave: (p.device_flags & 2) !== 0,
          thermalThrottled: (p.device_flags & 4) !== 0,
          maskPolicy: p.mask_policy,
          clockSkewHintMs: p.clock_skew_hint_ms,
        }
      } else if (p.type === 'keyframe') {
        keyframeIndex = seenKeyframes
        seenKeyframes += 1
        wins = new Map()
        maskRegions.clear()
        dirtyTiles.clear()
        for (const w of p.windows) {
          const isSecure = (w.win_flags & 2) !== 0
          const nmap = new Map<number, Record<string, unknown>>()
          if (!isSecure) {
            for (const n of w.nodes) {
              nmap.set(n.node_id, refResolveNode(n, f.stringTable))
            }
          }
          wins.set(w.win_id, {
            winId: w.win_id,
            winFlags: w.win_flags,
            isDialog: (w.win_flags & 1) !== 0,
            isSecure,
            hasDimBackdrop: (w.win_flags & 4) !== 0,
            isFocused: (w.win_flags & 8) !== 0,
            x: w.x,
            y: w.y,
            w: w.w,
            h: w.h,
            dimAlpha: w.dim_alpha,
            nodes: nmap,
          })
        }
      } else if (p.type === 'delta_frame') {
        const w = wins.get(p.win_id)
        if (w !== undefined && !w.isSecure) {
          for (const id of p.removed_ids) w.nodes.delete(id)
          for (const n of p.added_nodes) w.nodes.set(n.node_id, refResolveNode(n, f.stringTable))
          for (const u of p.updated_nodes) {
            const node = w.nodes.get(u.node_id)
            if (node === undefined) continue
            if (u.parent_id !== undefined) node['parentId'] = u.parent_id
            if (u.kind !== undefined) node['kind'] = u.kind
            if (u.flags !== undefined) {
              const fl = u.flags
              node['visible'] = (fl & 0x0001) !== 0
              node['masked'] = (fl & 0x0002) !== 0
              node['clipped'] = (fl & 0x0004) !== 0
              node['clickable'] = (fl & 0x0008) !== 0
              node['focused'] = (fl & 0x2000) !== 0
              node['checked'] = (fl & 0x4000) !== 0
              node['disabled'] = (fl & 0x8000) !== 0
              if ((fl & 0x0010) === 0) delete node['bgRgba']
              if ((fl & 0x0020) === 0) delete node['fgRgba']
              if ((fl & 0x0040) === 0) delete node['border']
              if ((fl & 0x0080) === 0) delete node['radiusDp']
              if ((fl & 0x0100) === 0) delete node['opacity']
              if ((fl & 0x0200) === 0 || node['masked'] === true) delete node['text']
              if ((fl & 0x0400) === 0) {
                delete node['scroll']
                delete node['scrollViewportH']
                delete node['scrollContentH']
              }
              if ((fl & 0x0800) === 0) delete node['testId']
              if ((fl & 0x1000) === 0) delete node['maskReason']
            }
            if (u.pos !== undefined) {
              node['x'] = u.pos[0]
              node['y'] = u.pos[1]
            }
            if (u.size !== undefined) {
              node['w'] = u.size[0]
              node['h'] = u.size[1]
            }
            if (u.bg_rgba !== undefined) node['bgRgba'] = u.bg_rgba
            if (u.fg_rgba !== undefined) node['fgRgba'] = u.fg_rgba
            if (u.border !== undefined) node['border'] = { ...u.border }
            if (u.radius_dp !== undefined) node['radiusDp'] = u.radius_dp
            if (u.opacity !== undefined) node['opacity'] = u.opacity
            if (u.text !== undefined && node['masked'] !== true) {
              node['text'] = {
                value: refSid(f.stringTable, u.text.text_sid),
                fontSp: u.text.font_sp,
                style: u.text.style,
              }
            }
            if (u.scroll !== undefined) node['scroll'] = { ...u.scroll }
            if (u.test_id_sid !== undefined) node['testId'] = refSid(f.stringTable, u.test_id_sid)
            if (u.mask_reason !== undefined) node['maskReason'] = u.mask_reason
          }
        }
      } else if (p.type === 'scroll_event') {
        for (const w of wins.values()) {
          const n = w.nodes.get(p.node_id)
          if (n !== undefined) {
            n['scroll'] = { x: p.scroll_x, y: p.scroll_y }
            n['scrollViewportH'] = p.viewport_h
            n['scrollContentH'] = p.content_h
          }
        }
      } else if (p.type === 'viewport_event') {
        viewport = {
          wDp: p.w_dp,
          hDp: p.h_dp,
          densityX100: viewport.densityX100,
          orientation: p.orientation,
          kbVisible: p.kb_visible,
          kbHDp: p.kb_h_dp,
          safeTop: p.safe_top,
          safeBottom: p.safe_bottom,
        }
      } else if (p.type === 'mask_region') {
        if (p.boxes.length === 0) maskRegions.delete(p.win_id)
        else maskRegions.set(p.win_id, p.boxes.map((b) => ({ ...b })))
      } else if (p.type === 'dirty_tile_frame') {
        const list = dirtyTiles.get(p.win_id) ?? []
        for (const t of p.tiles) {
          const patch = {
            fmt: p.fmt,
            scaleX100: p.scale_x100,
            x: t.x,
            y: t.y,
            w: t.w,
            h: t.h,
            data: Array.from(t.data),
          }
          const ei = list.findIndex(
            (x) => x['x'] === t.x && x['y'] === t.y && x['w'] === t.w && x['h'] === t.h,
          )
          if (ei >= 0) list[ei] = patch
          else list.push(patch)
        }
        dirtyTiles.set(p.win_id, list)
      } else if (p.type === 'navigation_event') {
        currentRoute = refSid(f.stringTable, p.route_sid)
        prevRoute = refSid(f.stringTable, p.prev_route_sid)
      } else if (p.type === 'lifecycle_event') {
        lifecycleState = p.state
        totalDroppedFrames += p.dropped_count
      }
    }

    const activeTouches = touches
      .filter((t) => (t['tsMs'] as number) >= targetTsMs - touchWindowMs && (t['tsMs'] as number) <= targetTsMs)
      .map((t) => {
        const ageMs = targetTsMs - (t['tsMs'] as number)
        const opacity = touchWindowMs === 0 ? 1 : 1 - ageMs / touchWindowMs
        return { ...t, ageMs, opacity }
      })

    const outWins: ResolvedWindowSnapshot[] = []
    for (const w of wins.values()) {
      outWins.push({
        winId: w.winId,
        winFlags: w.winFlags,
        isDialog: w.isDialog,
        isSecure: w.isSecure,
        hasDimBackdrop: w.hasDimBackdrop,
        isFocused: w.isFocused,
        x: w.x,
        y: w.y,
        w: w.w,
        h: w.h,
        dimAlpha: w.dimAlpha,
        nodes: Array.from(w.nodes.values()) as unknown as ResolvedWireframeNode[],
      })
    }

    const outMask: Record<number, MaskBox[]> = {}
    for (const [k, v] of maskRegions.entries()) outMask[k] = v
    const outTiles: Record<string, Record<string, unknown>[]> = {}
    for (const [k, v] of dirtyTiles.entries()) outTiles[String(k)] = v

    return {
      tsMs: targetTsMs,
      keyframeIndex,
      appliedEntryIndex,
      sessionMeta,
      viewport,
      windows: outWins,
      maskRegions: outMask,
      dirtyTiles: outTiles,
      activeTouches,
      currentRoute,
      prevRoute,
      lifecycleState,
      totalDroppedFrames,
    }
  }

  const states = seekTargetsMs.map(reconstructOne)
  return {
    indexSummary,
    incrementalMatchesNaive: states,
    freshMatchesNaive: states,
    prevNeverMutated: true,
  }
}

// ---------------------------------------------------------------------------
// Property 1: reconstructor-seek-matches-naive-replay
// ---------------------------------------------------------------------------

interface ReconHistory {
  readonly scenario:
    | 'empty'
    | 'full_session'
    | 'cross_chunk_string_reset'
    | 'delta_all_14_and_clear'
    | 'secure_and_unknown_win_delta'
    | 'duplicate_kf_ts'
    | 'touch_window_zero'
    | 'cross_index_prev'
    | 'random_ops'
  readonly baseTsMs: number
  readonly reverseChunks: boolean
  readonly duplicateFirstChunk: boolean
  readonly seekOffsets: readonly number[]
  readonly touchTrailWindowMs: number
}

const arbReconHistory: fc.Arbitrary<ReconHistory> = fc.record({
  scenario: fc.constantFrom(
    'empty' as const,
    'full_session' as const,
    'cross_chunk_string_reset' as const,
    'delta_all_14_and_clear' as const,
    'secure_and_unknown_win_delta' as const,
    'duplicate_kf_ts' as const,
    'touch_window_zero' as const,
    'cross_index_prev' as const,
    'random_ops' as const,
  ),
  baseTsMs: fc.integer({ min: 10_000, max: 100_000 }),
  reverseChunks: fc.boolean(),
  duplicateFirstChunk: fc.boolean(),
  seekOffsets: fc.array(fc.integer({ min: -200, max: 3500 }), { minLength: 1, maxLength: 10 }),
  touchTrailWindowMs: fc.constantFrom(0, 300, 600),
})

function makeMobileChunk(
  seq: number,
  baseTsMs: number,
  endTsMs: number,
  records: readonly RtrpRecord[],
  windowId = '00000000-0000-0000-0000-000000000000',
): RtrpChunk {
  return {
    header: {
      compression: 'none',
      capture_mode: 'mobile_wireframe_tiles',
      has_crc32: true,
      is_final: false,
      has_full_snapshot: true,
      session_id: '01941234-5678-7000-8000-000000000001',
      window_id: windowId,
      chunk_seq: seq,
      base_ts_ms: baseTsMs,
      end_ts_ms: endTsMs,
      platform: 'android',
      viewport_w: 390,
      viewport_h: 844,
      density_x100: 300,
      orientation: 'portrait',
      sdk_ver: '0.1.0',
      extensions: new Uint8Array(0),
    },
    payload: { kind: 'mobile', data: records },
  }
}

interface ReconPlan {
  readonly chunks: readonly RtrpChunk[]
  readonly seekTargetsMs: readonly number[]
  readonly touchTrailWindowMs: number
  readonly useDefaultOptions: boolean
  readonly useCrossIndexPrev: boolean
  readonly reachedStates: readonly string[]
}

const RECON_STATES = [
  'empty-chunks',
  'before-first-keyframe',
  'delta-all-14-and-clear',
  'cross-chunk-string-table-reset',
  'backward-seek',
  'secure-and-unknown-delta',
  'duplicate-kf-ts',
  'touch-window-zero',
  'cross-index-prev',
  'duplicate-chunk-dedup',
] as const

/*
 * Model: Independent naive replay checking MobileReplayIndex summary + every seek state.
 */
oracleProperty({
  id: 'reconstructor-seek-matches-naive-replay',
  owns: ['src/reconstructor.ts'],
  law: {
    statement:
      'For every sequence of mobile RTRP chunks (including duplicates, permutations, out-of-order timestamps, chunk-local string tables, all 14 DeltaFrame mutations and flag preserves/clears, FLAG_SECURE windows, and overlays) and every sequence of seeks, buildMobileReplayIndex and reconstructAt match naive full replay from t=0 without mutating prevState.',
    authority: 'PROJECT.md §25 and docs/protocol.md §4.5',
    limits: 'Covers mobile_wireframe and mobile_wireframe_tiles chunks.',
  },
  histories: {
    arbitrary: arbReconHistory,
    runs: 35,
    fixedSeeds: [42, 1337],
    bases: 2,
    states: [...RECON_STATES],
    constructed: [
      {
        name: 'empty-chunks',
        enters: ['empty-chunks'],
        build: (): ReconHistory => ({
          scenario: 'empty',
          baseTsMs: 10_000,
          reverseChunks: false,
          duplicateFirstChunk: false,
          seekOffsets: [0, 500],
          touchTrailWindowMs: 600,
        }),
      },
      {
        name: 'full-session-forward-backward',
        enters: ['before-first-keyframe', 'backward-seek', 'duplicate-chunk-dedup'],
        build: (): ReconHistory => ({
          scenario: 'full_session',
          baseTsMs: 10_000,
          reverseChunks: true,
          duplicateFirstChunk: true,
          seekOffsets: [10, 100, 300, 700, 1200, 100, 2200, 50],
          touchTrailWindowMs: 600,
        }),
      },
      {
        name: 'delta-all-14-and-clear',
        enters: ['delta-all-14-and-clear'],
        build: (): ReconHistory => ({
          scenario: 'delta_all_14_and_clear',
          baseTsMs: 20_000,
          reverseChunks: false,
          duplicateFirstChunk: false,
          seekOffsets: [100, 150, 200, 300, 350, 400, 200],
          touchTrailWindowMs: 600,
        }),
      },
      {
        name: 'cross-chunk-string-table-reset',
        enters: ['cross-chunk-string-table-reset'],
        build: (): ReconHistory => ({
          scenario: 'cross_chunk_string_reset',
          baseTsMs: 30_000,
          reverseChunks: true,
          duplicateFirstChunk: false,
          seekOffsets: [100, 1100, 100],
          touchTrailWindowMs: 600,
        }),
      },
      {
        name: 'secure-and-unknown-delta',
        enters: ['secure-and-unknown-delta'],
        build: (): ReconHistory => ({
          scenario: 'secure_and_unknown_win_delta',
          baseTsMs: 40_000,
          reverseChunks: false,
          duplicateFirstChunk: false,
          seekOffsets: [100, 200, 300],
          touchTrailWindowMs: 600,
        }),
      },
      {
        name: 'duplicate-kf-ts',
        enters: ['duplicate-kf-ts'],
        build: (): ReconHistory => ({
          scenario: 'duplicate_kf_ts',
          baseTsMs: 50_000,
          reverseChunks: false,
          duplicateFirstChunk: false,
          seekOffsets: [99, 100, 101],
          touchTrailWindowMs: 600,
        }),
      },
      {
        name: 'touch-window-zero',
        enters: ['touch-window-zero'],
        build: (): ReconHistory => ({
          scenario: 'touch_window_zero',
          baseTsMs: 60_000,
          reverseChunks: false,
          duplicateFirstChunk: false,
          seekOffsets: [500, 501],
          touchTrailWindowMs: 0,
        }),
      },
      {
        name: 'cross-index-prev',
        enters: ['cross-index-prev'],
        build: (): ReconHistory => ({
          scenario: 'cross_index_prev',
          baseTsMs: 70_000,
          reverseChunks: false,
          duplicateFirstChunk: false,
          seekOffsets: [100, 500],
          touchTrailWindowMs: 600,
        }),
      },
    ],
  },
  resolve: (h): ReconPlan => {
    const b = h.baseTsMs
    const richNode: WireframeNode = {
      node_id: 1,
      parent_id: 0,
      kind: 'text',
      visible: true,
      masked: false,
      clipped: true,
      clickable: true,
      focused: true,
      checked: true,
      disabled: true,
      x: 10,
      y: 20,
      w: 100,
      h: 40,
      bg_rgba: 0x112233ff,
      fg_rgba: 0x445566ff,
      border: { rgba: 0x778899ff, width_dp: 2 },
      radius_dp: 8,
      opacity: 200,
      text: { text_sid: 1, font_sp: 14, style: 1 },
      scroll: { x: 0, y: 10 },
      test_id_sid: 2,
      mask_reason: 'unspecified',
    }
    const bareUnmaskedNode: WireframeNode = {
      node_id: 5,
      parent_id: 0,
      kind: 'container',
      visible: true,
      masked: false,
      clipped: false,
      clickable: false,
      focused: false,
      checked: false,
      disabled: false,
      x: 0,
      y: 0,
      w: 50,
      h: 50,
    }
    const maskedNodeWithUnvalidatedText: WireframeNode = {
      node_id: 2,
      parent_id: 1,
      kind: 'input',
      visible: true,
      masked: true,
      clipped: false,
      clickable: true,
      focused: false,
      checked: false,
      disabled: false,
      x: 10,
      y: 70,
      w: 100,
      h: 40,
      text: { text_sid: 1, font_sp: 12, style: 0 },
      mask_reason: 'password_input',
    }

    let rawChunks: RtrpChunk[] = []
    if (h.scenario === 'empty') {
      rawChunks = []
    } else if (h.scenario === 'duplicate_kf_ts') {
      rawChunks = [
        makeMobileChunk(0, b, b + 500, [
          { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['first', 'second'] } },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'keyframe',
              windows: [
                { win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [richNode] },
              ],
            },
          },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0,
                  x: 0,
                  y: 0,
                  w: 100,
                  h: 100,
                  dim_alpha: 0,
                  nodes: [{ ...richNode, text: { text_sid: 2, font_sp: 16, style: 0 } }],
                },
              ],
            },
          },
        ]),
      ]
    } else if (h.scenario === 'delta_all_14_and_clear') {
      // Step 150: keep ALL 9 optional attributes via flags=0x1ff1 WITHOUT re-sending their CHG_* fields!
      const keepAllFlags: NodeUpdate = { node_id: 1, flags: 0x1ff1 }
      // Step 200: clear ALL 9 optional attributes via flags=0x0001!
      const clearAllFlags: NodeUpdate = { node_id: 1, flags: 0x0001 }
      // Step 300: set ALL 14 fields including NEW parent_id=2!
      const setAll14: NodeUpdate = {
        node_id: 1,
        parent_id: 2,
        kind: 'button',
        flags: 0x1ff1,
        pos: [50, 60],
        size: [200, 80],
        bg_rgba: 0xaabbccff,
        fg_rgba: 0x111111ff,
        border: { rgba: 0x222222ff, width_dp: 3 },
        radius_dp: 12,
        opacity: 150,
        text: { text_sid: 2, font_sp: 20, style: 4 },
        scroll: { x: -5, y: 25 },
        test_id_sid: 1,
        mask_reason: 'explicit_mask',
      }
      // Step 350: minimal update (only pos) on node 1 — verifies none of the optional attrs are overwritten with undefined!
      const posOnlyUpdate: NodeUpdate = { node_id: 1, pos: [55, 65] }
      // Step 400: mask node 1 (clears text via flags)
      const maskNode1: NodeUpdate = { node_id: 1, flags: 0x0003 }
      const tryTextOnMasked: NodeUpdate = {
        node_id: 2,
        text: { text_sid: 1, font_sp: 12, style: 0 },
      }
      const missingNodeUpdate: NodeUpdate = { node_id: 999, pos: [1, 2] }
      rawChunks = [
        makeMobileChunk(0, b, b + 500, [
          { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['A', 'B'] } },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [richNode, maskedNodeWithUnvalidatedText, bareUnmaskedNode],
                },
              ],
            },
          },
          {
            delta_ts_ms: 150,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [],
              added_nodes: [],
              updated_nodes: [keepAllFlags],
            },
          },
          {
            delta_ts_ms: 200,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [],
              added_nodes: [],
              updated_nodes: [clearAllFlags, tryTextOnMasked, missingNodeUpdate],
            },
          },
          {
            delta_ts_ms: 300,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [],
              added_nodes: [],
              updated_nodes: [setAll14],
            },
          },
          {
            delta_ts_ms: 350,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [],
              added_nodes: [],
              updated_nodes: [posOnlyUpdate],
            },
          },
          {
            delta_ts_ms: 400,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [],
              added_nodes: [],
              updated_nodes: [maskNode1],
            },
          },
        ]),
      ]
    } else if (h.scenario === 'secure_and_unknown_win_delta') {
      rawChunks = [
        makeMobileChunk(0, b, b + 400, [
          { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['s1'] } },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'keyframe',
              windows: [
                { win_id: 1, win_flags: 0x02, x: 0, y: 0, w: 100, h: 100, dim_alpha: 255, nodes: [] },
                { win_id: 2, win_flags: 0x0d, x: 0, y: 0, w: 100, h: 100, dim_alpha: 120, nodes: [richNode] },
              ],
            },
          },
          {
            delta_ts_ms: 200,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [],
              added_nodes: [richNode],
              updated_nodes: [],
            },
          },
          {
            delta_ts_ms: 250,
            payload: {
              type: 'delta_frame',
              win_id: 99,
              removed_ids: [],
              added_nodes: [richNode],
              updated_nodes: [],
            },
          },
          {
            delta_ts_ms: 300,
            payload: {
              type: 'scroll_event',
              node_id: 1,
              scroll_x: 10,
              scroll_y: 20,
              viewport_h: 100,
              content_h: 500,
            },
          },
        ]),
      ]
    } else {
      // Multi-chunk session with out-of-order delta_ts_ms AND cross-chunk timestamp tie (b + 1000)
      const c0 = makeMobileChunk(
        0,
        b,
        b + 1000,
        [
          { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['Chunk0', 'id0', '/home', '/'] } },
          // Deliberately put delta_ts=20 BEFORE delta_ts=10 to test entries.sort!
          {
            delta_ts_ms: 20,
            payload: {
              type: 'viewport_event',
              w_dp: 390,
              h_dp: 844,
              orientation: 'portrait',
              kb_visible: true,
              kb_h_dp: 250,
              safe_top: 44,
              safe_bottom: 34,
            },
          },
          {
            delta_ts_ms: 5,
            payload: {
              type: 'session_meta',
              os_ver_sid: 1,
              device_model_sid: 2,
              app_ver_sid: 3,
              total_ram_mb: 2048,
              device_flags: 7,
              mask_policy: 1,
              clock_skew_hint_ms: -50,
            },
          },
          {
            delta_ts_ms: 10,
            payload: { type: 'navigation_event', route_sid: 3, prev_route_sid: 4, nav_type: 'push' },
          },
          {
            delta_ts_ms: 30,
            payload: { type: 'lifecycle_event', state: 'low_memory_throttle', dropped_count: 2 },
          },
          {
            delta_ts_ms: 40,
            payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array([1, 2]) },
          },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [richNode, maskedNodeWithUnvalidatedText, bareUnmaskedNode],
                },
                {
                  win_id: 2,
                  win_flags: 0x02,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 255,
                  nodes: [],
                },
              ],
            },
          },
          {
            delta_ts_ms: 250,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 1, y: 2, w: 30, h: 40, reason: 'explicit_mask' }],
            },
          },
          {
            delta_ts_ms: 300,
            payload: {
              type: 'dirty_tile_frame',
              win_id: 1,
              fmt: 'webp',
              scale_x100: 50,
              tiles: [
                { x: 0, y: 0, w: 32, h: 32, data: new Uint8Array([1, 2, 3]) },
                { x: 32, y: 0, w: 32, h: 32, data: new Uint8Array([4, 5]) },
              ],
            },
          },
          {
            delta_ts_ms: 400,
            payload: {
              type: 'dirty_tile_frame',
              win_id: 1,
              fmt: 'png',
              scale_x100: 100,
              tiles: [{ x: 0, y: 0, w: 32, h: 32, data: new Uint8Array([9, 9]) }],
            },
          },
          {
            delta_ts_ms: 500,
            payload: {
              type: 'touch_event',
              phase: 'tap',
              pointer_id: 0,
              x_dp: 50,
              y_dp: 60,
              target_node_id: 1,
            },
          },
          {
            delta_ts_ms: 550,
            payload: {
              type: 'touch_event',
              phase: 'swipe',
              pointer_id: 1,
              x_dp: 100,
              y_dp: 200,
              swipe: { end_x_dp: 20, end_y_dp: 200, direction: 'left' },
              target_node_id: 1,
            },
          },
          {
            delta_ts_ms: 600,
            payload: {
              type: 'scroll_event',
              node_id: 1,
              scroll_x: -5,
              scroll_y: 120,
              viewport_h: 844,
              content_h: 2000,
            },
          },
          {
            delta_ts_ms: 650,
            payload: {
              type: 'scroll_event',
              node_id: 999,
              scroll_x: 1,
              scroll_y: 2,
              viewport_h: 100,
              content_h: 200,
            },
          },
          {
            delta_ts_ms: 700,
            payload: { type: 'mask_region', win_id: 1, boxes: [] },
          },
          // Same tsMs = b + 1000 as chunk 1's first record -> tests chunkSeq tie-break!
          {
            delta_ts_ms: 1000,
            payload: {
              type: 'custom_marker',
              event_uuid: '01941234-5678-7000-8000-0000000000aa',
              event_name_sid: 1,
            },
          },
          {
            delta_ts_ms: 1000,
            payload: { type: 'lifecycle_event', state: 'resumed', dropped_count: 1 },
          },
        ],
        '00000000-0000-0000-0000-000000000001',
      )
      const c1 = makeMobileChunk(
        1,
        b + 1000,
        b + 2000,
        [
          { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['Chunk1_Reset', 'id1', '/checkout'] } },
          {
            delta_ts_ms: 0,
            payload: { type: 'lifecycle_event', state: 'foreground', dropped_count: 0 },
          },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [richNode],
                },
              ],
            },
          },
          {
            delta_ts_ms: 300,
            payload: {
              type: 'delta_frame',
              win_id: 1,
              removed_ids: [1],
              added_nodes: [{ ...richNode, node_id: 3, text: { text_sid: 1, font_sp: 18, style: 0 } }],
              updated_nodes: [],
            },
          },
          {
            delta_ts_ms: 500,
            payload: { type: 'navigation_event', route_sid: 3, prev_route_sid: 99, nav_type: 'replace' },
          },
          {
            delta_ts_ms: 700,
            payload: {
              type: 'viewport_event',
              w_dp: 844,
              h_dp: 390,
              orientation: 'landscape_left',
              kb_visible: false,
              kb_h_dp: 0,
              safe_top: 0,
              safe_bottom: 21,
            },
          },
          {
            delta_ts_ms: 900,
            payload: { type: 'lifecycle_event', state: 'frames_dropped', dropped_count: 4 },
          },
          // Record exceeding chunk header end_ts_ms (b + 2000) -> tests Math.max(endTsMs, tsMs)!
          {
            delta_ts_ms: 1200,
            payload: {
              type: 'session_meta',
              os_ver_sid: 1,
              device_model_sid: 2,
              app_ver_sid: 0,
              total_ram_mb: 4096,
              device_flags: 0,
              mask_policy: 0,
              clock_skew_hint_ms: 0,
            },
          },
        ],
        '00000000-0000-0000-0000-000000000002',
      )
      const ordered = h.reverseChunks ? [c1, c0] : [c0, c1]
      rawChunks = h.duplicateFirstChunk ? [...ordered, c0] : ordered
    }

    const seekTargetsMs = h.seekOffsets.map((off) => b + off)
    const states: string[] = []
    if (h.scenario === 'empty') states.push('empty-chunks')
    if (h.scenario === 'delta_all_14_and_clear') states.push('delta-all-14-and-clear')
    if (h.scenario === 'cross_chunk_string_reset') states.push('cross-chunk-string-table-reset')
    if (h.scenario === 'secure_and_unknown_win_delta') states.push('secure-and-unknown-delta')
    if (h.scenario === 'duplicate_kf_ts') states.push('duplicate-kf-ts')
    if (h.touchTrailWindowMs === 0) states.push('touch-window-zero')
    if (h.scenario === 'cross_index_prev') states.push('cross-index-prev')
    if (h.duplicateFirstChunk && rawChunks.length > 1) states.push('duplicate-chunk-dedup')
    if (rawChunks.length > 0 && seekTargetsMs.some((t) => t < b + 100)) {
      states.push('before-first-keyframe')
    }
    for (let i = 1; i < seekTargetsMs.length; i++) {
      if (seekTargetsMs[i]! < seekTargetsMs[i - 1]!) {
        states.push('backward-seek')
        break
      }
    }

    return {
      chunks: rawChunks,
      seekTargetsMs,
      touchTrailWindowMs: h.touchTrailWindowMs,
      useDefaultOptions: h.touchTrailWindowMs === 600 && h.scenario === 'full_session',
      useCrossIndexPrev: h.scenario === 'cross_index_prev',
      reachedStates: states,
    }
  },
  reached: (plan) => plan.reachedStates,
  model: (plan) => ({
    ok: true as const,
    value: naiveReplay(plan.chunks, plan.seekTargetsMs, plan.touchTrailWindowMs),
  }),
  driver: (plan, observe) => {
    const res = captureCall(() => {
      const idx = buildMobileReplayIndex(plan.chunks)
      const otherIdx = plan.useCrossIndexPrev ? buildMobileReplayIndex([]) : null
      const opts = plan.useDefaultOptions ? undefined : { touchTrailWindowMs: plan.touchTrailWindowMs }

      const incResults: Record<string, unknown>[] = []
      const freshResults: Record<string, unknown>[] = []
      let prev: ReconstructedState | undefined =
        otherIdx !== null ? reconstructAt(otherIdx, plan.seekTargetsMs[0]!) : undefined
      let prevNeverMutated = true

      for (const t of plan.seekTargetsMs) {
        const snapshotBefore = prev !== undefined ? JSON.stringify(normalizeState(prev)) : null
        const stInc = reconstructAt(idx, t, prev, opts)
        if (prev !== undefined && JSON.stringify(normalizeState(prev)) !== snapshotBefore) {
          prevNeverMutated = false
        }
        const stFresh = reconstructAt(idx, t, undefined, opts)
        incResults.push(normalizeState(stInc))
        freshResults.push(normalizeState(stFresh))
        prev = stInc
      }

      return {
        indexSummary: normalizeIndex(idx),
        incrementalMatchesNaive: incResults,
        freshMatchesNaive: freshResults,
        prevNeverMutated,
      }
    })
    observe('result', res)
  },
  check: (_plan, trace, expected) =>
    differs('result', 'reconstructor-state', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'stale-string-table-across-chunks',
      law: 'reconstructor-state',
      history: { constructed: 'cross-chunk-string-table-reset' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: true, value: { incrementalMatchesNaive: [], freshMatchesNaive: [], prevNeverMutated: true } } }
            : obs,
        ),
    },
    {
      name: 'prev-state-mutated',
      law: 'reconstructor-state',
      history: { constructed: 'full-session-forward-backward' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'result') return obs
          const v = obs.value as { ok: true; value: Record<string, unknown> }
          return { ...obs, value: { ok: true, value: { ...v.value, prevNeverMutated: false } } }
        }),
    },
  ],
  timeout: 30_000,
})

// ---------------------------------------------------------------------------
// Property 2: reconstructor-incremental-fast-path (kills canReusePrev extra-work)
// ---------------------------------------------------------------------------

interface FastPathCase {
  readonly id: string
  readonly steps: number
  readonly repeatSameTs: boolean
}

const FAST_PATH_CASES: readonly FastPathCase[] = [
  { id: 'forward-40-steps', steps: 40, repeatSameTs: false },
  { id: 'same-ts-repeat-40-steps', steps: 40, repeatSameTs: true },
]

oracleProperty({
  id: 'reconstructor-incremental-fast-path',
  owns: ['src/reconstructor.ts'],
  law: {
    statement:
      'Stepping sequentially forward within a single keyframe segment (including exact same-timestamp calls t === prev.tsMs) reuses prevState in O(1) per step instead of replaying from the keyframe.',
    authority: 'PROJECT.md §25',
    limits: 'Single-keyframe chunk with 40 sequential delta frames.',
  },
  work: { ratio: 1.5 },
  histories: {
    enumerated: FAST_PATH_CASES,
    states: ['forward-reuse', 'same-ts-reuse'],
  },
  label: (c) => c.id,
  reached: (c) => [c.repeatSameTs ? 'same-ts-reuse' : 'forward-reuse'],
  model: (c) => ({ ok: true as const, value: c.steps }),
  driver: (c, observe) => {
    const res = captureCall(() => {
      const records: RtrpRecord[] = [
        {
          delta_ts_ms: 0,
          payload: {
            type: 'keyframe',
            windows: [
              {
                win_id: 1,
                win_flags: 0,
                x: 0,
                y: 0,
                w: 100,
                h: 100,
                dim_alpha: 0,
                nodes: [
                  {
                    node_id: 1,
                    parent_id: 0,
                    kind: 'container',
                    visible: true,
                    masked: false,
                    clipped: false,
                    clickable: false,
                    focused: false,
                    checked: false,
                    disabled: false,
                    x: 0,
                    y: 0,
                    w: 10,
                    h: 10,
                  },
                ],
              },
            ],
          },
        },
      ]
      for (let i = 1; i <= c.steps; i++) {
        records.push({
          delta_ts_ms: i * 10,
          payload: {
            type: 'delta_frame',
            win_id: 1,
            removed_ids: [],
            added_nodes: [],
            updated_nodes: [{ node_id: 1, pos: [i, i] }],
          },
        })
      }
      const idx = buildMobileReplayIndex([makeMobileChunk(0, 1000, 2000, records)])
      let prev = reconstructAt(idx, 1000 + c.steps * 10)
      if (c.repeatSameTs) {
        for (let i = 0; i < c.steps; i++) {
          prev = reconstructAt(idx, 1000 + c.steps * 10, prev)
        }
        return prev.windows[0]!.nodes[0]!.x
      }
      prev = reconstructAt(idx, 1000)
      for (let i = 1; i <= c.steps; i++) {
        prev = reconstructAt(idx, 1000 + i * 10, prev)
      }
      return prev.windows[0]!.nodes[0]!.x
    })
    observe('finalX', res)
  },
  check: (_c, trace, expected) =>
    differs('finalX', 'incremental-fast-path', getObs(trace, 'finalX'), expected) ?? pass,
  calibrations: [
    {
      name: 'wrong-final-x',
      law: 'incremental-fast-path',
      history: { enumerated: 'forward-40-steps' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'finalX' ? { ...obs, value: { ok: true, value: 0 } } : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ---------------------------------------------------------------------------
// Property 3: reconstructor-error-guards-and-binary-search
// ---------------------------------------------------------------------------

interface ReconEdgeCase {
  readonly id: string
  readonly expectedOk: boolean
  readonly expectedErrorKind?: 'rtrp' | 'range'
  readonly expectedCode?: string
}

const RECON_EDGE_CASES: readonly ReconEdgeCase[] = [
  { id: 'reject-web-chunk', expectedOk: false, expectedErrorKind: 'rtrp', expectedCode: 'payload_mode_mismatch' },
  { id: 'reject-nan-target', expectedOk: false, expectedErrorKind: 'range' },
  { id: 'reject-inf-target', expectedOk: false, expectedErrorKind: 'range' },
  { id: 'reject-neg-touch-window', expectedOk: false, expectedErrorKind: 'range' },
  { id: 'reject-nan-touch-window', expectedOk: false, expectedErrorKind: 'range' },
  { id: 'binary-search-64-keyframes', expectedOk: true },
  { id: 'helpers-compare-sid-dedup-tie', expectedOk: true },
]

oracleProperty({
  id: 'reconstructor-error-guards-and-binary-search',
  owns: ['src/reconstructor.ts'],
  law: {
    statement:
      'buildMobileReplayIndex rejects web chunks with payload_mode_mismatch; reconstructAt rejects non-finite targetTsMs and invalid touchTrailWindowMs with RangeError; findKeyframeIndexAtOrBefore matches linear scan across 64 keyframes.',
    authority: 'PROJECT.md §25 and docs/protocol.md §4.5',
    limits: 'Enumerated guard and 64-keyframe binary search edge matrix.',
  },
  histories: {
    enumerated: RECON_EDGE_CASES,
    states: ['guard-rejected', 'edge-ok'],
  },
  label: (c) => c.id,
  reached: (c) => [c.expectedOk ? 'edge-ok' : 'guard-rejected'],
  model: (c) => {
    if (c.expectedOk) return { ok: true as const, value: true }
    if (c.expectedErrorKind === 'rtrp') {
      return { ok: false as const, errorKind: 'rtrp' as const, code: c.expectedCode! }
    }
    return { ok: false as const, errorKind: 'range' as const }
  },
  driver: (c, observe) => {
    const res = captureCall(() => {
      switch (c.id) {
        case 'reject-web-chunk':
          buildMobileReplayIndex([
            {
              header: {
                compression: 'none',
                capture_mode: 'web_rrweb_ndjson',
                has_crc32: false,
                is_final: false,
                has_full_snapshot: false,
                session_id: '01941234-5678-7000-8000-000000000001',
                window_id: '00000000-0000-0000-0000-000000000000',
                chunk_seq: 0,
                base_ts_ms: 1000,
                end_ts_ms: 1000,
                platform: 'web',
                viewport_w: 100,
                viewport_h: 100,
                density_x100: 100,
                orientation: 'portrait',
                sdk_ver: '0.1',
                extensions: new Uint8Array(0),
              },
              payload: { kind: 'web_rrweb_ndjson', data: [] },
            },
          ])
          return true
        case 'reject-nan-target':
          reconstructAt(buildMobileReplayIndex([]), Number.NaN)
          return true
        case 'reject-inf-target':
          reconstructAt(buildMobileReplayIndex([]), Number.POSITIVE_INFINITY)
          return true
        case 'reject-neg-touch-window':
          reconstructAt(buildMobileReplayIndex([]), 100, undefined, { touchTrailWindowMs: -1 })
          return true
        case 'reject-nan-touch-window':
          reconstructAt(buildMobileReplayIndex([]), 100, undefined, { touchTrailWindowMs: Number.NaN })
          return true
        case 'binary-search-64-keyframes': {
          const records: RtrpRecord[] = Array.from({ length: 64 }, (_, i) => ({
            delta_ts_ms: i * 100,
            payload: { type: 'keyframe', windows: [] },
          }))
          const idx = buildMobileReplayIndex([makeMobileChunk(0, 1000, 10_000, records)])
          const probes = [999, 1000, 1050, 1100, 4100, 4200, 7200, 7300, 9999]
          for (const t of probes) {
            let expected = -1
            for (let i = 0; i < idx.keyframes.length; i++) {
              if (idx.keyframes[i]!.tsMs <= t) expected = i
            }
            if (findKeyframeIndexAtOrBefore(idx.keyframes, t) !== expected) return false
          }
          return idx.keyframes.length === 64
        }
        default: {
          const cA = makeMobileChunk(0, 2000, 2000, [], '00000000-0000-0000-0000-000000000002')
          const cB = makeMobileChunk(0, 1000, 1000, [], '00000000-0000-0000-0000-000000000001')
          const cC = makeMobileChunk(0, 1000, 1000, [], '00000000-0000-0000-0000-000000000003')
          const d = deduplicateAndSortChunks([cA, cC, cB, cB])
          const sparse: string[] = []
          sparse[1] = 'hi'
          const fracTbl = Object.assign(['zero', 'hi'], { '0.5': 'frac', '-1': 'neg' })
          const fakeLenTbl = {
            0: 'zero',
            1: 'hi',
            2: 'oob',
            length: 2,
          } as unknown as readonly string[]
          return (
            compareStrings('a', 'b') === -1 &&
            compareStrings('b', 'a') === 1 &&
            compareStrings('a', 'a') === 0 &&
            resolveSid(['zero', 'hi'], 0) === 'zero' &&
            resolveSid(['zero', 'hi'], -0) === 'zero' &&
            resolveSid(['zero', 'hi'], 1) === 'hi' &&
            resolveSid(['zero', 'hi'], -1) === '' &&
            resolveSid(['zero', 'hi'], 0.5) === '' &&
            resolveSid(['zero', 'hi'], 2) === '' &&
            resolveSid(['zero', 'hi'], undefined) === '' &&
            resolveSid(['zero', 'hi'], Number.NaN) === '' &&
            resolveSid(['zero', 'hi'], Number.POSITIVE_INFINITY) === '' &&
            resolveSid(['zero', 'hi'], '1' as unknown as number) === '' &&
            resolveSid(['zero', 'hi'], 'length' as unknown as number) === '' &&
            resolveSid(['zero', 'hi'], 'constructor' as unknown as number) === '' &&
            resolveSid(['zero', 'hi'], 'toString' as unknown as number) === '' &&
            resolveSid(['zero', 'hi'], '__proto__' as unknown as number) === '' &&
            resolveSid(['zero', 'hi'], Symbol.iterator as unknown as number) === '' &&
            resolveSid(['zero', 'hi'], { toString: () => 'join' } as unknown as number) === '' &&
            resolveSid(sparse, 0) === '' &&
            resolveSid(sparse, 1) === 'hi' &&
            resolveSid(fracTbl, 0.5) === '' &&
            resolveSid(fracTbl, -1) === '' &&
            resolveSid(fakeLenTbl, 2) === '' &&
            d.deduplicatedCount === 1 &&
            d.chunks.length === 3 &&
            d.chunks[0]!.header.window_id.endsWith('01') &&
            d.chunks[1]!.header.window_id.endsWith('03') &&
            d.chunks[2]!.header.window_id.endsWith('02')
          )
        }
      }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'reconstructor-guards', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'accepts-web-chunk',
      law: 'reconstructor-guards',
      history: { enumerated: 'reject-web-chunk' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result' ? { ...obs, value: { ok: true, value: true } } : obs,
        ),
    },
  ],
  timeout: 30_000,
})
