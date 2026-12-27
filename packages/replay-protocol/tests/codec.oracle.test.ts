/*
 * Contract — RTRP v1 Binary Framing, Record Codec, Streaming, Transcoding & Validation
 *
 * Owns:
 *   - src/errors.ts
 *   - src/codec.ts
 *
 * Contract at a glance:
 *   encodeChunk(chunk) / decodeChunk(wire) / decodeStream(buf) // -> exact AST identity + 5-step validation
 *   parseHeader(wire) / validateHeaderAndCrc(wire)             // -> O(1) ingest validation before decompress
 *   transcodeCompression(wire, target) / chunkToJson/FromJson  // -> lossless codec transcode & JSON bridge
 *
 * Laws verified:
 *   1. rtrp-codec-roundtrip-and-header-wire: full RTRP v1 roundtrip across all capture modes,
 *      compressions, 12 mobile record types + unknown skip, JSON bridge, streaming, and transcoding.
 *   2. rtrp-codec-validation-and-limits: exact 5-step validation precedence, all 33 error codes,
 *      all collection caps (N pass vs N+1 fail), all 9 inconsistent DeltaFrame flags, and privacy invariants.
 */
import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
} from '@tanstack/oracles'
import {
  bytesToHex,
  bytesToUuid,
  chunkFromJson,
  chunkToJson,
  decodeChunk,
  decodeChunkDetailed,
  decodeChunkPrefix,
  decodePayloadRaw,
  decodeStream,
  encodeChunk,
  encodePayloadRaw,
  hexToBytes,
  isKnownRecordType,
  nodeUpdateChangedMask,
  parseHeader,
  recordPayloadType,
  transcodeCompression,
  uuidToBytes,
  validateHeaderAndCrc,
  validateNodeUpdateConsistency,
  wireframeNodeFlagsU16,
} from '../src/codec.js'
import { RTRP_ERROR_CODES, RtrpError } from '../src/errors.js'
import { encodeSvarint, encodeUvarint, encodeUvarint32 } from '../src/varint.js'
import type {
  CaptureMode,
  Compression,
  MaskReason,
  NodeKind,
  NodeUpdate,
  Orientation,
  Platform,
  RecordPayload,
  RtrpChunk,
  RtrpRecord,
  WireframeNode,
} from '../src/types.js'

type CallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errorKind: 'rtrp'; readonly code: string }
  | { readonly ok: false; readonly errorKind: 'unexpected'; readonly name: string; readonly message: string }

function captureCall<T>(fn: () => T): CallResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    if (err instanceof RtrpError) {
      return { ok: false, errorKind: 'rtrp', code: err.code }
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

function refBytesToHex(bytes: readonly number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
}

function refBytesToUuid(bytes: readonly number[]): string {
  const h = refBytesToHex(bytes)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function sanitizePlain(val: unknown): unknown {
  if (val instanceof Uint8Array) return Array.from(val)
  if (Array.isArray(val)) return val.map(sanitizePlain)
  if (val !== null && typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val)) {
      out[k] = sanitizePlain(v)
    }
    return out
  }
  return val
}
// ===========================================================================
// Property 4: rtrp-codec-roundtrip-and-header-wire (owns src/codec.ts)
// ===========================================================================

interface RoundtripHistory {
  readonly compression: Compression
  readonly captureMode: CaptureMode
  readonly hasCrc32: boolean
  readonly isFinal: boolean
  readonly hasFullSnapshot: boolean
  readonly sessionIdBytes: readonly number[]
  readonly windowIdBytes: readonly number[]
  readonly chunkSeq: number
  readonly baseTsMs: number
  readonly durationMs: number
  readonly platform: Platform
  readonly viewportW: number
  readonly viewportH: number
  readonly densityX100: number
  readonly orientation: Orientation
  readonly sdkVer: string
  readonly prefixBom: boolean
  readonly extensions: readonly number[]
  readonly recordVariant:
    | 'empty'
    | 'all_12_and_unknown'
    | 'all_16_node_flags'
    | 'all_14_delta_bits'
    | 'unknown_enums'
    | 'web_lines'
    | 'web_empty'
  readonly includeSecondChunk: boolean
  readonly transcodeTarget: Compression
}

const arbRoundtripHistory: fc.Arbitrary<RoundtripHistory> = fc.record({
  compression: fc.constantFrom('none' as const, 'zstd' as const, 'deflate_raw' as const, 'gzip' as const),
  captureMode: fc.constantFrom(
    'mobile_wireframe' as const,
    'mobile_wireframe_tiles' as const,
    'web_rrweb_ndjson' as const,
  ),
  hasCrc32: fc.boolean(),
  isFinal: fc.boolean(),
  hasFullSnapshot: fc.boolean(),
  sessionIdBytes: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 16, maxLength: 16 }),
  windowIdBytes: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 16, maxLength: 16 }),
  chunkSeq: fc.integer({ min: 0, max: 100_000 }),
  baseTsMs: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  durationMs: fc.integer({ min: 0, max: 60_000 }),
  platform: fc.constantFrom(
    'android' as const,
    'ios' as const,
    'web' as const,
    'rn_android' as const,
    'rn_ios' as const,
  ),
  viewportW: fc.integer({ min: 0, max: 65535 }),
  viewportH: fc.integer({ min: 0, max: 65535 }),
  densityX100: fc.integer({ min: 0, max: 65535 }),
  orientation: fc.constantFrom(
    'portrait' as const,
    'landscape_left' as const,
    'portrait_upside_down' as const,
    'landscape_right' as const,
  ),
  sdkVer: fc.string({ unit: 'grapheme-ascii', maxLength: 32 }),
  prefixBom: fc.boolean(),
  extensions: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 8 }),
  recordVariant: fc.constantFrom(
    'empty' as const,
    'all_12_and_unknown' as const,
    'all_16_node_flags' as const,
    'all_14_delta_bits' as const,
    'unknown_enums' as const,
    'web_lines' as const,
    'web_empty' as const,
  ),
  includeSecondChunk: fc.boolean(),
  transcodeTarget: fc.constantFrom('none' as const, 'zstd' as const, 'deflate_raw' as const, 'gzip' as const),
})

function buildFullRecordSet(sessionUuid: string): RtrpRecord[] {
  const fullNode: WireframeNode = {
    node_id: 1,
    parent_id: 0,
    kind: 'scroll',
    visible: true,
    masked: false,
    clipped: true,
    clickable: true,
    focused: true,
    checked: true,
    disabled: true,
    x: -120,
    y: -45,
    w: 390,
    h: 844,
    bg_rgba: 0x112233ff,
    fg_rgba: 0x445566ff,
    border: { rgba: 0x778899ff, width_dp: 2 },
    radius_dp: 12,
    opacity: 200,
    text: { text_sid: 1, font_sp: 16, style: 5 },
    scroll: { x: -10, y: -250 },
    test_id_sid: 2,
    mask_reason: 'unspecified',
  }
  const maskedNode: WireframeNode = {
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
    x: 16,
    y: 40,
    w: 200,
    h: 44,
    mask_reason: 'password_input',
  }
  const all14Update: NodeUpdate = {
    node_id: 1,
    parent_id: 0,
    kind: 'button',
    flags: 0x1ff1,
    pos: [-5, 10],
    size: [120, 48],
    bg_rgba: 0x111111ff,
    fg_rgba: 0x222222ff,
    border: { rgba: 0x333333ff, width_dp: 1 },
    radius_dp: 6,
    opacity: 180,
    text: { text_sid: 1, font_sp: 14, style: 3 },
    scroll: { x: -2, y: 8 },
    test_id_sid: 2,
    mask_reason: 'explicit_mask',
  }

  return [
    {
      delta_ts_ms: 0,
      payload: {
        type: 'string_table_append',
        strings: ['\uFEFFCafé ✓', 'btn_ok', '/home', '/login', 'purchase'],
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
        mask_policy: 15,
        clock_skew_hint_ms: -4200,
      },
    },
    {
      delta_ts_ms: 10,
      payload: {
        type: 'keyframe',
        windows: [
          {
            win_id: 1,
            win_flags: 0x09,
            x: 0,
            y: 0,
            w: 390,
            h: 844,
            dim_alpha: 0,
            nodes: [fullNode, maskedNode],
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
      delta_ts_ms: 20,
      payload: {
        type: 'delta_frame',
        win_id: 1,
        removed_ids: [2],
        added_nodes: [maskedNode],
        updated_nodes: [all14Update, { node_id: 2 }, { node_id: 2, bg_rgba: 0x010203ff }],
      },
    },
    {
      delta_ts_ms: 30,
      payload: {
        type: 'touch_event',
        phase: 'tap',
        pointer_id: 0,
        x_dp: 100,
        y_dp: -20,
        target_node_id: 1,
      },
    },
    {
      delta_ts_ms: 40,
      payload: {
        type: 'touch_event',
        phase: 'swipe',
        pointer_id: 1,
        x_dp: 200,
        y_dp: 300,
        swipe: { end_x_dp: 50, end_y_dp: 300, direction: 'left' },
        target_node_id: 1,
      },
    },
    {
      delta_ts_ms: 50,
      payload: {
        type: 'scroll_event',
        node_id: 1,
        scroll_x: -4,
        scroll_y: 120,
        viewport_h: 844,
        content_h: 2400,
      },
    },
    {
      delta_ts_ms: 60,
      payload: {
        type: 'navigation_event',
        route_sid: 3,
        prev_route_sid: 4,
        nav_type: 'deep_link',
      },
    },
    {
      delta_ts_ms: 70,
      payload: {
        type: 'viewport_event',
        w_dp: 844,
        h_dp: 390,
        orientation: 'landscape_right',
        kb_visible: true,
        kb_h_dp: 260,
        safe_top: 44,
        safe_bottom: 21,
      },
    },
    {
      delta_ts_ms: 75,
      payload: {
        type: 'viewport_event',
        w_dp: 390,
        h_dp: 844,
        orientation: 'portrait',
        kb_visible: false,
        kb_h_dp: 0,
        safe_top: 47,
        safe_bottom: 34,
      },
    },
    {
      delta_ts_ms: 80,
      payload: {
        type: 'mask_region',
        win_id: 1,
        boxes: [{ x: -5, y: 10, w: 100, h: 40, reason: 'pii_scrubber' }],
      },
    },
    {
      delta_ts_ms: 90,
      payload: {
        type: 'dirty_tile_frame',
        win_id: 1,
        fmt: 'webp',
        scale_x100: 50,
        tiles: [{ x: 0, y: 0, w: 64, h: 64, data: new Uint8Array([0x52, 0x49, 0x46, 0x46]) }],
      },
    },
    {
      delta_ts_ms: 95,
      payload: {
        type: 'dirty_tile_frame',
        win_id: 1,
        fmt: 'png',
        scale_x100: 100,
        tiles: [{ x: 64, y: 0, w: 32, h: 32, data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
      },
    },
    {
      delta_ts_ms: 100,
      payload: {
        type: 'lifecycle_event',
        state: 'frames_dropped',
        dropped_count: 7,
      },
    },
    {
      delta_ts_ms: 110,
      payload: {
        type: 'custom_marker',
        event_uuid: sessionUuid,
        event_name_sid: 5,
      },
    },
    {
      delta_ts_ms: 120,
      payload: {
        type: 'unknown',
        record_type: 0x7e,
        raw_payload: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
      },
    },
  ]
}

interface RoundtripPlan {
  readonly chunk: RtrpChunk
  readonly secondChunk: RtrpChunk | null
  readonly transcodeTarget: Compression
  readonly expectedPrefixFlags: number
  readonly expectedHeaderLen: number
  readonly reachedStates: readonly string[]
}

const ROUNDTRIP_STATES = [
  'mode-mobile-wireframe',
  'mode-mobile-tiles',
  'mode-web-rrweb',
  'all-12-mobile-records',
  'unknown-enums',
  'no-crc32',
  'header-extensions',
  'web-empty-payload',
  'multi-chunk-stream',
  'boundary-end-eq-base-ts',
  'boundary-sdk-ver-32-bytes',
] as const

const ZERO_16 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
const ONE_16 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]

function clampUtf8To32(s: string): string {
  const enc = new TextEncoder()
  const cps = Array.from(s)
  while (enc.encode(cps.join('')).length > 32) {
    cps.pop()
  }
  return cps.join('')
}

function refNormalizeChunk(chunk: RtrpChunk): unknown {
  const recToPlain = (p: RecordPayload): unknown => {
    if (p.type === 'dirty_tile_frame') {
      return {
        ...p,
        tiles: p.tiles.map((t) => ({ ...t, data: refBytesToHex(Array.from(t.data)) })),
      }
    }
    if (p.type === 'unknown') {
      return {
        type: 'unknown',
        record_type: p.record_type,
        raw_payload: refBytesToHex(Array.from(p.raw_payload)),
      }
    }
    return p
  }
  return {
    header: {
      ...chunk.header,
      extensions: refBytesToHex(Array.from(chunk.header.extensions)),
    },
    payload:
      chunk.payload.kind === 'mobile'
        ? {
            kind: chunk.payload.kind,
            data: chunk.payload.data.map((r) => ({
              delta_ts_ms: r.delta_ts_ms,
              payload: recToPlain(r.payload),
            })),
          }
        : { kind: chunk.payload.kind, data: [...chunk.payload.data] },
  }
}

/*
 * Model: Predicts exact wire prefix flags, header length, semantic roundtrip identity,
 * JSON bridge equivalence, multi-chunk stream decoding, and compression transcoding.
 */
oracleProperty({
  id: 'rtrp-codec-roundtrip-and-header-wire',
  owns: ['src/codec.ts'],
  law: {
    statement:
      'For every valid RTRP v1 chunk across all capture modes, compressions, header flags, extensions, 12 mobile record types + unknown records, and web NDJSON payloads, encodeChunk→decodeChunk, chunkToJson↔chunkFromJson, decodeStream, and transcodeCompression preserve exact semantics.',
    authority: 'docs/protocol.md §4.3–4.5',
    limits: 'Valid RTRP v1 chunks only; error precedence and limits are verified by rtrp-codec-validation-and-limits.',
  },
  histories: {
    arbitrary: arbRoundtripHistory,
    runs: 25,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [...ROUNDTRIP_STATES],
    constructed: [
      {
        name: 'mode-mobile-wireframe',
        enters: ['mode-mobile-wireframe', 'all-12-mobile-records', 'header-extensions', 'multi-chunk-stream'],
        build: (): RoundtripHistory => ({
          compression: 'deflate_raw',
          captureMode: 'mobile_wireframe',
          hasCrc32: true,
          isFinal: false,
          hasFullSnapshot: true,
          sessionIdBytes: ONE_16,
          windowIdBytes: ZERO_16,
          chunkSeq: 1,
          baseTsMs: 1_766_289_600_000,
          durationMs: 5000,
          platform: 'rn_android',
          viewportW: 390,
          viewportH: 844,
          densityX100: 300,
          orientation: 'portrait',
          sdkVer: 'rn-0.1',
          prefixBom: true,
          extensions: [0xde, 0xad, 0xbe, 0xef],
          recordVariant: 'all_12_and_unknown',
          includeSecondChunk: true,
          transcodeTarget: 'zstd',
        }),
      },
      {
        name: 'mode-mobile-tiles',
        enters: ['mode-mobile-tiles', 'unknown-enums'],
        build: (): RoundtripHistory => ({
          compression: 'zstd',
          captureMode: 'mobile_wireframe_tiles',
          hasCrc32: true,
          isFinal: true,
          hasFullSnapshot: true,
          sessionIdBytes: ONE_16,
          windowIdBytes: ONE_16,
          chunkSeq: 2,
          baseTsMs: 1_766_289_610_000,
          durationMs: 1000,
          platform: 'rn_ios',
          viewportW: 393,
          viewportH: 852,
          densityX100: 300,
          orientation: 'landscape_left',
          sdkVer: '0.1.0',
          prefixBom: false,
          extensions: [],
          recordVariant: 'unknown_enums',
          includeSecondChunk: false,
          transcodeTarget: 'zstd',
        }),
      },
      {
        name: 'mode-web-rrweb',
        enters: ['mode-web-rrweb'],
        build: (): RoundtripHistory => ({
          compression: 'gzip',
          captureMode: 'web_rrweb_ndjson',
          hasCrc32: true,
          isFinal: false,
          hasFullSnapshot: true,
          sessionIdBytes: ONE_16,
          windowIdBytes: ONE_16,
          chunkSeq: 0,
          baseTsMs: 1_766_289_600_000,
          durationMs: 2500,
          platform: 'web',
          viewportW: 1440,
          viewportH: 900,
          densityX100: 200,
          orientation: 'landscape_right',
          sdkVer: 'web-0.1.0',
          prefixBom: false,
          extensions: [],
          recordVariant: 'web_lines',
          includeSecondChunk: true,
          transcodeTarget: 'none',
        }),
      },
      {
        name: 'no-crc32',
        enters: ['no-crc32', 'boundary-end-eq-base-ts', 'boundary-sdk-ver-32-bytes'],
        build: (): RoundtripHistory => ({
          compression: 'none',
          captureMode: 'mobile_wireframe',
          hasCrc32: false,
          isFinal: true,
          hasFullSnapshot: false,
          sessionIdBytes: ONE_16,
          windowIdBytes: ZERO_16,
          chunkSeq: 0,
          baseTsMs: 1_766_289_600_000,
          durationMs: 0,
          platform: 'android',
          viewportW: 360,
          viewportH: 800,
          densityX100: 200,
          orientation: 'portrait_upside_down',
          sdkVer: '0123456789abcdef0123456789abcdef',
          prefixBom: false,
          extensions: [],
          recordVariant: 'empty',
          includeSecondChunk: false,
          transcodeTarget: 'deflate_raw',
        }),
      },
      {
        name: 'web-empty-payload',
        enters: ['web-empty-payload'],
        build: (): RoundtripHistory => ({
          compression: 'none',
          captureMode: 'web_rrweb_ndjson',
          hasCrc32: true,
          isFinal: false,
          hasFullSnapshot: false,
          sessionIdBytes: ONE_16,
          windowIdBytes: ZERO_16,
          chunkSeq: 0,
          baseTsMs: 1000,
          durationMs: 0,
          platform: 'web',
          viewportW: 800,
          viewportH: 600,
          densityX100: 100,
          orientation: 'portrait',
          sdkVer: 'w',
          prefixBom: false,
          extensions: [],
          recordVariant: 'web_empty',
          includeSecondChunk: false,
          transcodeTarget: 'gzip',
        }),
      },
    ],
  },
  resolve: (h): RoundtripPlan => {
    const sessionId = refBytesToUuid(h.sessionIdBytes)
    const windowId = refBytesToUuid(h.windowIdBytes)
    const sdkVer = clampUtf8To32(h.prefixBom ? `\uFEFF${h.sdkVer}` : h.sdkVer)
    const sdkVerLen = new TextEncoder().encode(sdkVer).length
    const header = {
      compression: h.compression,
      capture_mode: h.captureMode,
      has_crc32: h.hasCrc32,
      is_final: h.isFinal,
      has_full_snapshot: h.hasFullSnapshot,
      session_id: sessionId,
      window_id: windowId,
      chunk_seq: h.chunkSeq,
      base_ts_ms: h.baseTsMs,
      end_ts_ms: h.baseTsMs + h.durationMs,
      platform: h.platform,
      viewport_w: h.viewportW,
      viewport_h: h.viewportH,
      density_x100: h.densityX100,
      orientation: h.orientation,
      sdk_ver: sdkVer,
      extensions: new Uint8Array(h.extensions),
    }

    let payload: RtrpChunk['payload']
    if (h.captureMode === 'web_rrweb_ndjson') {
      payload =
        h.recordVariant === 'web_empty'
          ? { kind: 'web_rrweb_ndjson', data: [] }
          : {
              kind: 'web_rrweb_ndjson',
              data: [
                '{"type":4,"data":{"href":"https://app.test"},"timestamp":1000}',
                '{"type":2,"data":{"node":{"id":1}},"timestamp":1100}',
              ],
            }
    } else if (h.recordVariant === 'all_12_and_unknown') {
      payload = { kind: 'mobile', data: buildFullRecordSet(sessionId) }
    } else if (h.recordVariant === 'unknown_enums') {
      payload = {
        kind: 'mobile',
        data: [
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
                      kind: 'unknown_16',
                      visible: false,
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
                      mask_reason: 'unknown_11',
                    },
                    {
                      node_id: 2,
                      parent_id: 0,
                      kind: 'unknown_255',
                      visible: false,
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
                      mask_reason: 'unknown_255',
                    },
                  ],
                },
              ],
            },
          },
        ],
      }
    } else if (h.recordVariant === 'all_16_node_flags' || h.recordVariant === 'all_14_delta_bits') {
      payload = { kind: 'mobile', data: buildFullRecordSet(sessionId).slice(0, 4) }
    } else {
      payload = { kind: 'mobile', data: [] }
    }

    const chunk: RtrpChunk = { header, payload }
    const secondChunk: RtrpChunk | null = h.includeSecondChunk
      ? {
          header: { ...header, chunk_seq: (header.chunk_seq + 1) >>> 0, extensions: new Uint8Array(0) },
          payload:
            h.captureMode === 'web_rrweb_ndjson'
              ? { kind: 'web_rrweb_ndjson', data: [] }
              : { kind: 'mobile', data: [] },
        }
      : null

    const compCode =
      h.compression === 'none'
        ? 0
        : h.compression === 'zstd'
          ? 1
          : h.compression === 'deflate_raw'
            ? 2
            : 3
    const modeCode =
      h.captureMode === 'mobile_wireframe'
        ? 0
        : h.captureMode === 'mobile_wireframe_tiles'
          ? 1
          : 2
    const expectedPrefixFlags =
      compCode |
      (modeCode << 2) |
      (h.hasCrc32 ? 0x10 : 0) |
      (h.isFinal ? 0x20 : 0) |
      (h.hasFullSnapshot ? 0x40 : 0)

    const states: string[] = []
    if (h.captureMode === 'mobile_wireframe') states.push('mode-mobile-wireframe')
    if (h.captureMode === 'mobile_wireframe_tiles') states.push('mode-mobile-tiles')
    if (h.captureMode === 'web_rrweb_ndjson') states.push('mode-web-rrweb')
    if (h.captureMode !== 'web_rrweb_ndjson' && h.recordVariant === 'all_12_and_unknown') {
      states.push('all-12-mobile-records')
    }
    if (h.captureMode !== 'web_rrweb_ndjson' && h.recordVariant === 'unknown_enums') {
      states.push('unknown-enums')
    }
    if (!h.hasCrc32) states.push('no-crc32')
    if (h.extensions.length > 0) states.push('header-extensions')
    if (h.captureMode === 'web_rrweb_ndjson' && payload.data.length === 0) {
      states.push('web-empty-payload')
    }
    if (secondChunk !== null) states.push('multi-chunk-stream')
    if (h.durationMs === 0) states.push('boundary-end-eq-base-ts')
    if (sdkVerLen === 32) states.push('boundary-sdk-ver-32-bytes')

    return {
      chunk,
      secondChunk,
      transcodeTarget: h.transcodeTarget,
      expectedPrefixFlags,
      expectedHeaderLen: 69 + sdkVerLen + h.extensions.length,
      reachedStates: states,
    }
  },
  reached: (plan) => plan.reachedStates,
  model: (plan) => {
    const normChunk = refNormalizeChunk(plan.chunk)
    const normTranscoded = refNormalizeChunk({
      ...plan.chunk,
      header: { ...plan.chunk.header, compression: plan.transcodeTarget },
    })
    const normStream =
      plan.secondChunk !== null
        ? [normChunk, refNormalizeChunk(plan.secondChunk)]
        : [normChunk]
    return {
      ok: true as const,
      value: {
        prefixFlags: plan.expectedPrefixFlags,
        headerLen: plan.expectedHeaderLen,
        decodedKind: plan.chunk.payload.kind,
        fromJsonKind: plan.chunk.payload.kind,
        decoded: normChunk,
        jsonRoundtrip: normChunk,
        transcoded: normTranscoded,
        stream: normStream,
        prefixConsumedMatches: true,
      },
    }
  },
  driver: (plan, observe) => {
    const res = captureCall(() => {
      const wire = encodeChunk(plan.chunk)
      const wh = validateHeaderAndCrc(wire)
      const decoded = decodeChunk(wire)
      const fromJson = chunkFromJson(chunkToJson(decoded))
      const jsonRoundtrip = chunkToJson(fromJson)
      const transcodedWire = transcodeCompression(wire, plan.transcodeTarget)
      const transcoded = decodeChunk(transcodedWire)

      let streamWire = wire
      if (plan.secondChunk !== null) {
        const w2 = encodeChunk(plan.secondChunk)
        streamWire = new Uint8Array(wire.length + w2.length)
        streamWire.set(wire, 0)
        streamWire.set(w2, wire.length)
      }
      const prefix = decodeChunkPrefix(streamWire)
      const stream = decodeStream(streamWire)

      return {
        prefixFlags: wire[5]!,
        headerLen: wh.header_len,
        decodedKind: decoded.payload.kind,
        fromJsonKind: fromJson.payload.kind,
        decoded: sanitizePlain(chunkToJson(decoded)),
        jsonRoundtrip: sanitizePlain(jsonRoundtrip),
        transcoded: sanitizePlain(chunkToJson(transcoded)),
        stream: stream.map((c) => sanitizePlain(chunkToJson(c))),
        prefixConsumedMatches: prefix.bytesConsumed === wire.length,
      }
    })
    observe('result', res)
  },
  check: (_plan, trace, expected) =>
    differs('result', 'rtrp-codec-roundtrip', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'corrupted-prefix-flags',
      law: 'rtrp-codec-roundtrip',
      history: { constructed: 'mode-mobile-wireframe' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'result') return obs
          const v = obs.value as { ok: true; value: Record<string, unknown> }
          return { ...obs, value: { ok: true, value: { ...v.value, prefixFlags: 0 } } }
        }),
    },
    {
      name: 'dropped-stream-chunk',
      law: 'rtrp-codec-roundtrip',
      history: { constructed: 'mode-web-rrweb' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'result') return obs
          const v = obs.value as { ok: true; value: Record<string, unknown> }
          return { ...obs, value: { ok: true, value: { ...v.value, stream: [] } } }
        }),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 5: rtrp-codec-validation-and-limits (owns src/errors.ts, src/codec.ts)
// ===========================================================================

interface FaultCase {
  readonly id: string
  readonly expectedOk: boolean
  readonly expectedCode?: string
}

const VALIDATION_FAULT_CASES: readonly FaultCase[] = [
  // Prefix & header validation
  { id: 'truncated-prefix-7', expectedOk: false, expectedCode: 'truncated' },
  { id: 'invalid-magic-0', expectedOk: false, expectedCode: 'invalid_magic' },
  { id: 'invalid-magic-1', expectedOk: false, expectedCode: 'invalid_magic' },
  { id: 'invalid-magic-2', expectedOk: false, expectedCode: 'invalid_magic' },
  { id: 'invalid-magic-3', expectedOk: false, expectedCode: 'invalid_magic' },
  { id: 'unsupported-version', expectedOk: false, expectedCode: 'unsupported_version' },
  { id: 'reserved-flag-bit', expectedOk: false, expectedCode: 'reserved_flag_bit_set' },
  { id: 'invalid-capture-mode', expectedOk: false, expectedCode: 'invalid_capture_mode' },
  { id: 'header-too-short-68', expectedOk: false, expectedCode: 'header_too_short' },
  { id: 'header-too-short-8bytes-only', expectedOk: false, expectedCode: 'header_too_short' },
  { id: 'header-len-exact-69-ok', expectedOk: true },
  { id: 'header-len-exact-65535-ok', expectedOk: true },
  { id: 'ts-exact-max-safe-ok', expectedOk: true },
  { id: 'transcode-same-codec-preserves-bytes-ok', expectedOk: true },
  { id: 'truncated-header-body', expectedOk: false, expectedCode: 'truncated' },
  { id: 'invalid-time-range-decode', expectedOk: false, expectedCode: 'invalid_time_range' },
  { id: 'invalid-time-range-encode', expectedOk: false, expectedCode: 'invalid_time_range' },
  { id: 'ts-over-max-safe-base', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'ts-over-max-safe-end', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'ts-encode-zero-ok', expectedOk: true },
  { id: 'ts-encode-neg-base', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'ts-encode-neg-end', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'ts-encode-nan-base', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'ts-encode-unsafe-end', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'invalid-platform-0', expectedOk: false, expectedCode: 'invalid_platform' },
  { id: 'invalid-platform-6', expectedOk: false, expectedCode: 'invalid_platform' },
  { id: 'invalid-orientation-4', expectedOk: false, expectedCode: 'invalid_orientation' },
  { id: 'sdk-ver-too-long-decode', expectedOk: false, expectedCode: 'sdk_version_too_long' },
  { id: 'sdk-ver-too-long-encode', expectedOk: false, expectedCode: 'sdk_version_too_long' },
  { id: 'header-too-short-for-sdk', expectedOk: false, expectedCode: 'header_too_short' },
  { id: 'header-too-long-encode', expectedOk: false, expectedCode: 'header_too_long' },
  { id: 'invalid-utf8-sdk-ver', expectedOk: false, expectedCode: 'invalid_utf8' },
  { id: 'sdk-ver-encode-lone-surrogate', expectedOk: false, expectedCode: 'invalid_utf8' },
  { id: 'string-table-encode-lone-surrogate', expectedOk: false, expectedCode: 'invalid_utf8' },
  { id: 'uncompressed-over-cap-decode', expectedOk: false, expectedCode: 'uncompressed_too_large' },
  { id: 'uncompressed-exact-cap-header-ok', expectedOk: true },
  { id: 'uncompressed-exact-cap-encode-ok', expectedOk: true },
  { id: 'compressed-over-cap-decode', expectedOk: false, expectedCode: 'compressed_too_large' },
  { id: 'compressed-exact-cap-header-ok', expectedOk: true },
  { id: 'uncompressed-over-cap-encode', expectedOk: false, expectedCode: 'uncompressed_too_large' },
  { id: 'compressed-over-cap-encode', expectedOk: false, expectedCode: 'compressed_too_large' },
  { id: 'transcode-compressed-exact-cap-ok', expectedOk: true },
  { id: 'transcode-compressed-over-cap', expectedOk: false, expectedCode: 'compressed_too_large' },
  { id: 'length-mismatch-none', expectedOk: false, expectedCode: 'length_mismatch' },
  { id: 'truncated-payload', expectedOk: false, expectedCode: 'truncated' },
  { id: 'trailing-bytes', expectedOk: false, expectedCode: 'trailing_bytes' },
  { id: 'precedence-crc-before-decompress', expectedOk: false, expectedCode: 'crc_mismatch' },
  { id: 'prefix-crc-mismatch', expectedOk: false, expectedCode: 'crc_mismatch' },
  // Mode & NDJSON validation
  { id: 'payload-mode-mismatch-web-mob', expectedOk: false, expectedCode: 'payload_mode_mismatch' },
  { id: 'payload-mode-mismatch-mob-web', expectedOk: false, expectedCode: 'payload_mode_mismatch' },
  { id: 'ndjson-encode-empty-line', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-encode-embedded-lf', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-encode-embedded-cr', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-encode-malformed-json', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-encode-array', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-encode-null', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-encode-primitive', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-valid-surrogates-ok', expectedOk: true },
  { id: 'ndjson-encode-raw-lone-surrogate', expectedOk: false, expectedCode: 'invalid_utf8' },
  { id: 'ndjson-encode-escaped-lone-high', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-escaped-lone-high-followed-dbff', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-escaped-lone-high-followed-e000', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-escaped-lone-low-array', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-escaped-double-low-surrogate', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-escaped-lone-low-dfff', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-escaped-lone-key', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-crlf-no-trailing-lf-ok', expectedOk: true },
  { id: 'ndjson-decode-empty-middle-line', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-malformed-json', expectedOk: false, expectedCode: 'invalid_ndjson' },
  { id: 'ndjson-decode-invalid-utf8', expectedOk: false, expectedCode: 'invalid_utf8' },
  // Enum, helper & record framing validation
  { id: 'hex-odd-len', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'hex-bad-char', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'uuid-bad-format', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'uuid-bad-hyphens-32hex', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'node-kind-invalid-str', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'node-kind-unknown-256', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'mask-reason-invalid-str', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'mask-reason-unknown-256', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'unknown-record-known-tag-0x00', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'unknown-record-known-tag-0x0f', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'unknown-record-tag-255-ok', expectedOk: true },
  { id: 'unknown-record-tag-256', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'unknown-record-tag-neg', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'unknown-record-tag-float', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-touch-phase', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-swipe-dir', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-nav-type', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-viewport-orient', expectedOk: false, expectedCode: 'invalid_orientation' },
  { id: 'decode-invalid-kb-visible', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-tile-fmt-0', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-tile-fmt-3', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'decode-invalid-lifecycle', expectedOk: false, expectedCode: 'invalid_enum_value' },
  { id: 'touch-swipe-missing-details', expectedOk: false, expectedCode: 'invalid_touch_swipe' },
  { id: 'touch-non-swipe-with-details', expectedOk: false, expectedCode: 'invalid_touch_swipe' },
  { id: 'trailing-record-bytes', expectedOk: false, expectedCode: 'trailing_record_bytes' },
  { id: 'unexpected-eof-u8', expectedOk: false, expectedCode: 'unexpected_eof' },
  { id: 'unexpected-eof-bytes', expectedOk: false, expectedCode: 'unexpected_eof' },
  { id: 'safe-int-exact-bounds-ok', expectedOk: true },
  { id: 'delta-ts-over-max-safe', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'delta-ts-encode-neg', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'delta-ts-encode-float', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'skew-hint-over-max-safe', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'skew-hint-under-min-safe', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'skew-hint-encode-unsafe', expectedOk: false, expectedCode: 'integer_out_of_range' },
  { id: 'reserved-delta-mask-bit', expectedOk: false, expectedCode: 'reserved_delta_mask_bit_set' },
  // Privacy invariants & all 9 inconsistent DeltaFrame flags
  { id: 'privacy-node-encode', expectedOk: false, expectedCode: 'privacy_violation' },
  { id: 'privacy-node-decode', expectedOk: false, expectedCode: 'privacy_violation' },
  { id: 'privacy-secure-win-encode', expectedOk: false, expectedCode: 'privacy_violation' },
  { id: 'privacy-secure-win-decode', expectedOk: false, expectedCode: 'privacy_violation' },
  { id: 'privacy-delta-flags-has-text', expectedOk: false, expectedCode: 'privacy_violation' },
  { id: 'privacy-delta-flags-chg-text', expectedOk: false, expectedCode: 'privacy_violation' },
  { id: 'inconsistent-delta-encode', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-decode', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-bg', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-fg', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-border', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-radius', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-opacity', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-text', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-scroll', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-test-id', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  { id: 'inconsistent-delta-mask-reason', expectedOk: false, expectedCode: 'inconsistent_delta_flags' },
  // Collection caps: exact N pass AND N+1 reject on encode & decode
  { id: 'cap-windows-exact-ok', expectedOk: true },
  { id: 'cap-windows-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-windows-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-nodes-exact-ok', expectedOk: true },
  { id: 'cap-nodes-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-nodes-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-removed-exact-ok', expectedOk: true },
  { id: 'cap-removed-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-removed-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-added-exact-ok', expectedOk: true },
  { id: 'cap-added-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-added-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-updated-exact-ok', expectedOk: true },
  { id: 'cap-updated-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-updated-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-mask-regions-exact-ok', expectedOk: true },
  { id: 'cap-mask-regions-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-mask-regions-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-tiles-exact-ok', expectedOk: true },
  { id: 'cap-tiles-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-tiles-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-strings-exact-ok', expectedOk: true },
  { id: 'cap-strings-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-strings-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-string-bytes-exact-ok', expectedOk: true },
  { id: 'cap-string-bytes-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-string-bytes-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-records-exact-ok', expectedOk: true },
  { id: 'cap-records-over-encode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  { id: 'cap-records-over-decode', expectedOk: false, expectedCode: 'collection_limit_exceeded' },
  // Helpers & error catalog checks
  { id: 'helpers-direct-ok', expectedOk: true },
]

function makeBaseHeader(): RtrpChunk['header'] {
  return {
    compression: 'none',
    capture_mode: 'mobile_wireframe',
    has_crc32: true,
    is_final: false,
    has_full_snapshot: false,
    session_id: '01941234-5678-7000-8000-000000000001',
    window_id: '00000000-0000-0000-0000-000000000000',
    chunk_seq: 0,
    base_ts_ms: 1000,
    end_ts_ms: 1000,
    platform: 'android',
    viewport_w: 360,
    viewport_h: 800,
    density_x100: 200,
    orientation: 'portrait',
    sdk_ver: '0.1',
    extensions: new Uint8Array(0),
  }
}

function makeSimpleNode(nodeId = 1): WireframeNode {
  return {
    node_id: nodeId,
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
  }
}

function patchU32LE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = val & 0xff
  buf[offset + 1] = (val >>> 8) & 0xff
  buf[offset + 2] = (val >>> 16) & 0xff
  buf[offset + 3] = (val >>> 24) & 0xff
}

function wrapRecordBytes(recordType: number, body: readonly number[]): Uint8Array {
  const out: number[] = [recordType, 0]
  encodeUvarint32(body.length, out)
  out.push(...body)
  return new Uint8Array(out)
}

function makeMinimalValidWire(): Uint8Array {
  return encodeChunk({ header: makeBaseHeader(), payload: { kind: 'mobile', data: [] } })
}

/*
 * Model: Maps each enumerated fault/boundary case to exact expected success or canonical RtrpErrorCode.
 */
oracleProperty({
  id: 'rtrp-codec-validation-and-limits',
  owns: ['src/errors.ts', 'src/codec.ts'],
  law: {
    statement:
      'For every invalid RTRP v1 frame, malformed record, privacy violation, inconsistent delta flag, or cap-exceeding collection, the codec enforces the exact validation order and rejects with the exact canonical RtrpErrorCode while accepting exact cap N.',
    authority: 'docs/protocol.md §4.2, §4.3, §4.5, §4.6',
    limits: 'Enumerated boundary and fault matrix covering all 33 canonical error codes and all 10 hard caps.',
  },
  histories: {
    enumerated: VALIDATION_FAULT_CASES,
    states: ['boundary-ok', 'fault-rejected'],
  },
  label: (c) => c.id,
  reached: (c) => [c.expectedOk ? 'boundary-ok' : 'fault-rejected'],
  model: (c) =>
    c.expectedOk
      ? { ok: true as const, value: true }
      : { ok: false as const, errorKind: 'rtrp' as const, code: c.expectedCode! },
  driver: (c, observe) => {
    const res = captureCall(() => {
      const baseHdr = makeBaseHeader()
      switch (c.id) {
        case 'truncated-prefix-7':
          parseHeader(new Uint8Array(7))
          return true
        case 'invalid-magic-0': {
          const w = makeMinimalValidWire()
          w[0] = 0x00
          parseHeader(w)
          return true
        }
        case 'invalid-magic-1': {
          const w = makeMinimalValidWire()
          w[1] = 0x00
          parseHeader(w)
          return true
        }
        case 'invalid-magic-2': {
          const w = makeMinimalValidWire()
          w[2] = 0x00
          parseHeader(w)
          return true
        }
        case 'invalid-magic-3': {
          const w = makeMinimalValidWire()
          w[3] = 0x00
          parseHeader(w)
          return true
        }
        case 'unsupported-version': {
          const w = makeMinimalValidWire()
          w[4] = 2
          parseHeader(w)
          return true
        }
        case 'reserved-flag-bit': {
          const w = makeMinimalValidWire()
          w[5]! |= 0x80
          parseHeader(w)
          return true
        }
        case 'invalid-capture-mode': {
          const w = makeMinimalValidWire()
          w[5] = (w[5]! & ~0x0c) | 0x0c
          parseHeader(w)
          return true
        }
        case 'header-too-short-68': {
          // header_len = 50 (< 69) with valid 58-byte buffer: skipping header_len < 69 hits platform=0 (invalid_platform), NOT header_too_short!
          const w = makeMinimalValidWire()
          w[6] = 50
          w[7] = 0
          w[60] = 0
          parseHeader(w.subarray(0, 58))
          return true
        }
        case 'header-too-short-8bytes-only': {
          // Exact 8 bytes (minPrefixAndLen === 8): kills bytes.length < 8 -> <= 8 (truncated vs header_too_short)!
          parseHeader(new Uint8Array([0x52, 0x54, 0x52, 0x50, 0x01, 0x00, 68, 0]))
          return true
        }
        case 'header-len-exact-69-ok': {
          const w = encodeChunk({
            header: { ...baseHdr, sdk_ver: '' },
            payload: { kind: 'mobile', data: [] },
          })
          return parseHeader(w).header_len === 69
        }
        case 'header-len-exact-65535-ok': {
          const w = encodeChunk({
            header: { ...baseHdr, sdk_ver: '', extensions: new Uint8Array(65_466) },
            payload: { kind: 'mobile', data: [] },
          })
          return parseHeader(w).header_len === 65_535
        }
        case 'ts-exact-max-safe-ok': {
          const w = encodeChunk({
            header: {
              ...baseHdr,
              base_ts_ms: Number.MAX_SAFE_INTEGER,
              end_ts_ms: Number.MAX_SAFE_INTEGER,
            },
            payload: { kind: 'mobile', data: [] },
          })
          const wh = parseHeader(w)
          return (
            wh.meta.base_ts_ms === Number.MAX_SAFE_INTEGER &&
            wh.meta.end_ts_ms === Number.MAX_SAFE_INTEGER
          )
        }
        case 'transcode-same-codec-preserves-bytes-ok': {
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'gzip', has_crc32: false },
            payload: { kind: 'mobile', data: [] },
          })
          const hdrLen = parseHeader(w).payload_offset
          w[hdrLen + 9] = 3
          const out = transcodeCompression(w, 'gzip')
          return out.length === w.length && out[hdrLen + 9] === 3 && out !== w
        }
        case 'truncated-header-body': {
          // 68 bytes (< payload_offset 80) with invalid platform=0 at byte 60:
          // skipping bytes.length < payload_offset hits invalid_platform instead of truncated!
          const w = makeMinimalValidWire()
          w[60] = 0
          parseHeader(w.subarray(0, 68))
          return true
        }
        case 'invalid-time-range-decode': {
          const w = makeMinimalValidWire()
          patchU32LE(w, 44, 2000)
          patchU32LE(w, 52, 1000)
          parseHeader(w)
          return true
        }
        case 'invalid-time-range-encode':
          encodeChunk({
            header: { ...baseHdr, base_ts_ms: 2000, end_ts_ms: 1000 },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'ts-over-max-safe-base': {
          const w = makeMinimalValidWire()
          // base = 2^54, end = 2^54
          patchU32LE(w, 48, 0x0040_0000)
          patchU32LE(w, 56, 0x0040_0000)
          parseHeader(w)
          return true
        }
        case 'ts-over-max-safe-end': {
          const w = makeMinimalValidWire()
          // base = 1000, end = 2^54
          patchU32LE(w, 56, 0x0040_0000)
          parseHeader(w)
          return true
        }
        case 'ts-encode-zero-ok': {
          const w = encodeChunk({
            header: { ...baseHdr, base_ts_ms: 0, end_ts_ms: 0 },
            payload: { kind: 'mobile', data: [] },
          })
          const wh = parseHeader(w)
          return wh.meta.base_ts_ms === 0 && wh.meta.end_ts_ms === 0
        }
        case 'ts-encode-neg-base':
          encodeChunk({
            header: { ...baseHdr, base_ts_ms: -1, end_ts_ms: 0 },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'ts-encode-neg-end':
          encodeChunk({
            header: { ...baseHdr, base_ts_ms: 0, end_ts_ms: -1 },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'ts-encode-nan-base':
          encodeChunk({
            header: { ...baseHdr, base_ts_ms: Number.NaN, end_ts_ms: 0 },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'ts-encode-unsafe-end':
          encodeChunk({
            header: { ...baseHdr, base_ts_ms: 0, end_ts_ms: Number.MAX_SAFE_INTEGER + 2 },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'invalid-platform-0': {
          const w = makeMinimalValidWire()
          w[60] = 0
          parseHeader(w)
          return true
        }
        case 'invalid-platform-6': {
          const w = makeMinimalValidWire()
          w[60] = 6
          parseHeader(w)
          return true
        }
        case 'invalid-orientation-4': {
          const w = makeMinimalValidWire()
          w[67] = 4
          parseHeader(w)
          return true
        }
        case 'sdk-ver-too-long-decode': {
          const w = makeMinimalValidWire()
          w[68] = 33
          parseHeader(w)
          return true
        }
        case 'sdk-ver-too-long-encode':
          encodeChunk({
            header: { ...baseHdr, sdk_ver: 'a'.repeat(33) },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'header-too-short-for-sdk': {
          const w = makeMinimalValidWire()
          // sdk_ver_len=3, set header_len=71 (< 69+3=72)
          w[6] = 71
          w[7] = 0
          parseHeader(w)
          return true
        }
        case 'header-too-long-encode':
          encodeChunk({
            header: { ...baseHdr, extensions: new Uint8Array(65_500) },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'invalid-utf8-sdk-ver': {
          const w = makeMinimalValidWire()
          w[69] = 0xff
          parseHeader(w)
          return true
        }
        case 'sdk-ver-encode-lone-surrogate':
          encodeChunk({
            header: { ...baseHdr, sdk_ver: '\uD800' },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'string-table-encode-lone-surrogate':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['\uD800'] } }],
          })
          return true
        case 'uncompressed-over-cap-decode': {
          const w = makeMinimalValidWire()
          patchU32LE(w, 72, 2_097_153)
          parseHeader(w)
          return true
        }
        case 'uncompressed-exact-cap-header-ok': {
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'deflate_raw', sdk_ver: '' },
            payload: { kind: 'mobile', data: [] },
          })
          patchU32LE(w, 69, 2_097_152)
          return parseHeader(w).uncompressed_len === 2_097_152
        }
        case 'uncompressed-exact-cap-encode-ok': {
          // 1 unknown record: tag(1) + delta_ts(1) + varint_len(3) + 2_097_147 bytes = EXACT 2_097_152 rawPayload!
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'zstd', has_crc32: false },
            payload: {
              kind: 'mobile',
              data: [
                {
                  delta_ts_ms: 0,
                  payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(2_097_147) },
                },
              ],
            },
          })
          return parseHeader(w).uncompressed_len === 2_097_152
        }
        case 'compressed-over-cap-decode': {
          const w = makeMinimalValidWire()
          patchU32LE(w, 76, 524_289)
          parseHeader(w)
          return true
        }
        case 'compressed-exact-cap-header-ok': {
          const raw = new Uint8Array(524_288)
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'none', sdk_ver: '', has_crc32: false },
            payload: {
              kind: 'mobile',
              data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: 0x7e, raw_payload: raw.subarray(0, 524_283) } }],
            },
          })
          return parseHeader(w).compressed_len === 524_288
        }
        case 'uncompressed-over-cap-encode':
          encodeChunk({
            header: { ...baseHdr, compression: 'deflate_raw' },
            payload: {
              kind: 'mobile',
              data: [
                {
                  delta_ts_ms: 0,
                  payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(2_097_153) },
                },
              ],
            },
          })
          return true
        case 'compressed-over-cap-encode':
          encodeChunk({
            header: { ...baseHdr, compression: 'none' },
            payload: {
              kind: 'mobile',
              data: [
                {
                  delta_ts_ms: 0,
                  payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(524_289) },
                },
              ],
            },
          })
          return true
        case 'transcode-compressed-exact-cap-ok': {
          // Zstd RLE chunk with exact 524_288 raw bytes transcoded to 'none' -> compressed.length === 524_288!
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'zstd', has_crc32: false },
            payload: {
              kind: 'mobile',
              data: [
                {
                  delta_ts_ms: 0,
                  payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(524_283) },
                },
              ],
            },
          })
          const out = transcodeCompression(w, 'none')
          return parseHeader(out).compressed_len === 524_288
        }
        case 'transcode-compressed-over-cap': {
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'zstd', has_crc32: false },
            payload: {
              kind: 'mobile',
              data: [
                {
                  delta_ts_ms: 0,
                  payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(530_000) },
                },
              ],
            },
          })
          transcodeCompression(w, 'none')
          return true
        }
        case 'length-mismatch-none': {
          const w = makeMinimalValidWire()
          patchU32LE(w, 72, 10)
          patchU32LE(w, 76, 0)
          parseHeader(w)
          return true
        }
        case 'truncated-payload': {
          const w = makeMinimalValidWire()
          parseHeader(w.subarray(0, w.length - 1))
          return true
        }
        case 'trailing-bytes': {
          const w = makeMinimalValidWire()
          validateHeaderAndCrc(new Uint8Array([...w, 0x00]))
          return true
        }
        case 'precedence-crc-before-decompress': {
          const w = encodeChunk({
            header: { ...baseHdr, compression: 'deflate_raw' },
            payload: { kind: 'mobile', data: [] },
          })
          w[w.length - 5]! ^= 0xff
          decodeChunkDetailed(w)
          return true
        }
        case 'prefix-crc-mismatch': {
          const w = makeMinimalValidWire()
          w[w.length - 1]! ^= 0xff
          decodeChunkPrefix(w)
          return true
        }
        case 'payload-mode-mismatch-web-mob':
          encodeChunk({
            header: { ...baseHdr, capture_mode: 'web_rrweb_ndjson' },
            payload: { kind: 'mobile', data: [] },
          })
          return true
        case 'payload-mode-mismatch-mob-web':
          encodeChunk({
            header: { ...baseHdr, capture_mode: 'mobile_wireframe' },
            payload: { kind: 'web_rrweb_ndjson', data: [] },
          })
          return true
        case 'ndjson-encode-empty-line':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: [''] })
          return true
        case 'ndjson-encode-embedded-lf':
          // Valid JSON with trailing \n so ONLY line.includes('\n') catches it!
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['{"a":1}\n'] })
          return true
        case 'ndjson-encode-embedded-cr':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['{"a":1}\r'] })
          return true
        case 'ndjson-encode-malformed-json':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['{bad'] })
          return true
        case 'ndjson-encode-array':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['[1,2]'] })
          return true
        case 'ndjson-encode-null':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['null'] })
          return true
        case 'ndjson-encode-primitive':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['42'] })
          return true
        case 'ndjson-valid-surrogates-ok': {
          const line =
            '{"k\\uD7FF\\uE000":["\\uD800\\uDC00","\\uDBFF\\uDFFF","\\uD800\\uDFFF","\\uDBFF\\uDC00",null,1],"nested":{"emoji":"\\uD83D\\uDE00"}}'
          const raw = encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: [line] })
          const dec = decodePayloadRaw('web_rrweb_ndjson', raw)
          return dec.kind === 'web_rrweb_ndjson' && dec.data.length === 1 && dec.data[0] === line
        }
        case 'ndjson-encode-raw-lone-surrogate':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['{"s":"\uD800"}'] })
          return true
        case 'ndjson-encode-escaped-lone-high':
          encodePayloadRaw({ kind: 'web_rrweb_ndjson', data: ['{"type":4,"data":{"s":"\\uD800"},"timestamp":1}'] })
          return true
        case 'ndjson-decode-escaped-lone-high-followed-dbff':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"a":"\\uD800\\uDBFF"}\n'))
          return true
        case 'ndjson-decode-escaped-lone-high-followed-e000':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"a":"\\uD800\\uE000"}\n'))
          return true
        case 'ndjson-decode-escaped-lone-low-array':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"arr":["\\uDC00"]}\n'))
          return true
        case 'ndjson-decode-escaped-double-low-surrogate':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"a":"\\uDC00\\uDC00"}\n'))
          return true
        case 'ndjson-decode-escaped-lone-low-dfff':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"k":"\\uDFFF"}\n'))
          return true
        case 'ndjson-decode-escaped-lone-key':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"\\uD800":1}\n'))
          return true
        case 'ndjson-decode-crlf-no-trailing-lf-ok': {
          const dec = decodePayloadRaw(
            'web_rrweb_ndjson',
            new TextEncoder().encode('{"a":1}\r\n{"b":2}'),
          )
          return (
            dec.kind === 'web_rrweb_ndjson' &&
            dec.data.length === 2 &&
            dec.data[0] === '{"a":1}' &&
            dec.data[1] === '{"b":2}'
          )
        }
        case 'ndjson-decode-empty-middle-line':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{"a":1}\n\n{"b":2}\n'))
          return true
        case 'ndjson-decode-malformed-json':
          decodePayloadRaw('web_rrweb_ndjson', new TextEncoder().encode('{bad}\n'))
          return true
        case 'ndjson-decode-invalid-utf8':
          decodePayloadRaw('web_rrweb_ndjson', new Uint8Array([0xff, 0xfe]))
          return true
        case 'hex-odd-len':
          hexToBytes('abc')
          return true
        case 'hex-bad-char':
          hexToBytes('zz')
          return true
        case 'uuid-bad-format':
          uuidToBytes('not-a-uuid')
          return true
        case 'uuid-bad-hyphens-32hex':
          // 32 valid hex chars when hyphens stripped, fails ONLY UUID_RE.test!
          uuidToBytes('019412345678-7000-8000-0000-00000001')
          return true
        case 'node-kind-invalid-str':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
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
                      w: 10,
                      h: 10,
                      dim_alpha: 0,
                      nodes: [{ ...makeSimpleNode(), kind: 'bogus' as NodeKind }],
                    },
                  ],
                },
              },
            ],
          })
          return true
        case 'node-kind-unknown-256':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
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
                      w: 10,
                      h: 10,
                      dim_alpha: 0,
                      nodes: [{ ...makeSimpleNode(), kind: 'unknown_256' }],
                    },
                  ],
                },
              },
            ],
          })
          return true
        case 'mask-reason-invalid-str':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'mask_region',
                  win_id: 1,
                  boxes: [{ x: 0, y: 0, w: 1, h: 1, reason: 'bogus' as MaskReason }],
                },
              },
            ],
          })
          return true
        case 'mask-reason-unknown-256':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'mask_region',
                  win_id: 1,
                  boxes: [{ x: 0, y: 0, w: 1, h: 1, reason: 'unknown_256' }],
                },
              },
            ],
          })
          return true
        case 'unknown-record-known-tag-0x00':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: 0x00, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'unknown-record-known-tag-0x0f':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: 0x0f, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'unknown-record-tag-255-ok': {
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: 255, raw_payload: new Uint8Array([9]) } }],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1 && dec.data[0]!.payload.type === 'unknown' && dec.data[0]!.payload.record_type === 255
        }
        case 'unknown-record-tag-256':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: 256, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'unknown-record-tag-neg':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: -1, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'unknown-record-tag-float':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'unknown', record_type: 12.5, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'decode-invalid-touch-phase':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x03, [7, 0, 0, 0, 0]))
          return true
        case 'decode-invalid-swipe-dir':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x03, [6, 0, 0, 0, 0, 0, 4, 0]))
          return true
        case 'decode-invalid-nav-type':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x05, [0, 0, 6]))
          return true
        case 'decode-invalid-viewport-orient':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x06, [0, 0, 0, 0, 4, 0, 0, 0, 0, 0]))
          return true
        case 'decode-invalid-kb-visible':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x06, [0, 0, 0, 0, 0, 2, 0, 0, 0, 0]))
          return true
        case 'decode-invalid-tile-fmt-0':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x08, [1, 0, 50, 0, 0]))
          return true
        case 'decode-invalid-tile-fmt-3':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x08, [1, 3, 50, 0, 0]))
          return true
        case 'decode-invalid-lifecycle':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x09, [8, 0]))
          return true
        case 'touch-swipe-missing-details':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: { type: 'touch_event', phase: 'swipe', pointer_id: 0, x_dp: 0, y_dp: 0, target_node_id: 1 },
              },
            ],
          })
          return true
        case 'touch-non-swipe-with-details':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'touch_event',
                  phase: 'tap',
                  pointer_id: 0,
                  x_dp: 0,
                  y_dp: 0,
                  swipe: { end_x_dp: 1, end_y_dp: 1, direction: 'up' },
                  target_node_id: 1,
                },
              },
            ],
          })
          return true
        case 'trailing-record-bytes':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x09, [0, 0, 0x99]))
          return true
        case 'unexpected-eof-u8':
          // mask_region with 1 box truncated right before final 1-byte reason (readU8 at exact EOF)!
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x07, [1, 1, 0, 0, 1, 1]))
          return true
        case 'unexpected-eof-bytes':
          // dirty_tile_frame with 1 tile declaring dataLen=4 truncated to 2 bytes (readExact at final bytes)!
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x08, [1, 1, 100, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 4, 0xaa, 0xbb]))
          return true
        case 'safe-int-exact-bounds-ok': {
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: Number.MAX_SAFE_INTEGER,
                payload: {
                  type: 'session_meta',
                  os_ver_sid: 0,
                  device_model_sid: 0,
                  app_ver_sid: 0,
                  total_ram_mb: 0,
                  device_flags: 0,
                  mask_policy: 0,
                  clock_skew_hint_ms: Number.MAX_SAFE_INTEGER,
                },
              },
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'session_meta',
                  os_ver_sid: 0,
                  device_model_sid: 0,
                  app_ver_sid: 0,
                  total_ram_mb: 0,
                  device_flags: 0,
                  mask_policy: 0,
                  clock_skew_hint_ms: Number.MIN_SAFE_INTEGER,
                },
              },
            ],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return (
            dec.kind === 'mobile' &&
            dec.data[0]!.delta_ts_ms === Number.MAX_SAFE_INTEGER &&
            dec.data[0]!.payload.type === 'session_meta' &&
            dec.data[0]!.payload.clock_skew_hint_ms === Number.MAX_SAFE_INTEGER &&
            dec.data[1]!.payload.type === 'session_meta' &&
            dec.data[1]!.payload.clock_skew_hint_ms === Number.MIN_SAFE_INTEGER
          )
        }
        case 'delta-ts-over-max-safe': {
          const out: number[] = [0x09]
          encodeUvarint(0x0040_0000_0000_0000n, out)
          out.push(2, 0, 0)
          decodePayloadRaw('mobile_wireframe', new Uint8Array(out))
          return true
        }
        case 'delta-ts-encode-neg':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: -1, payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'delta-ts-encode-float':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 1.5, payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(0) } }],
          })
          return true
        case 'skew-hint-over-max-safe': {
          const body: number[] = [0, 0, 0, 0, 0, 0]
          encodeSvarint(0x0040_0000_0000_0000n, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x00, body))
          return true
        }
        case 'skew-hint-under-min-safe': {
          const body: number[] = [0, 0, 0, 0, 0, 0]
          encodeSvarint(-0x0040_0000_0000_0000n, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x00, body))
          return true
        }
        case 'skew-hint-encode-unsafe':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'session_meta',
                  os_ver_sid: 0,
                  device_model_sid: 0,
                  app_ver_sid: 0,
                  total_ram_mb: 0,
                  device_flags: 0,
                  mask_policy: 0,
                  clock_skew_hint_ms: Number.MAX_SAFE_INTEGER + 2,
                },
              },
            ],
          })
          return true
        case 'reserved-delta-mask-bit':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x02, [1, 0, 0, 1, 1, 0x00, 0x40]))
          return true
        case 'privacy-node-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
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
                      w: 10,
                      h: 10,
                      dim_alpha: 0,
                      nodes: [
                        { ...makeSimpleNode(), masked: true, text: { text_sid: 1, font_sp: 12, style: 0 } },
                      ],
                    },
                  ],
                },
              },
            ],
          })
          return true
        case 'privacy-node-decode':
          decodePayloadRaw(
            'mobile_wireframe',
            wrapRecordBytes(0x01, [1, 1, 0, 0, 0, 10, 10, 0, 1, 1, 0, 2, 0x03, 0x02, 0, 0, 1, 1, 1, 12, 0]),
          )
          return true
        case 'privacy-secure-win-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [
                    {
                      win_id: 1,
                      win_flags: 0x02,
                      x: 0,
                      y: 0,
                      w: 10,
                      h: 10,
                      dim_alpha: 0,
                      nodes: [makeSimpleNode()],
                    },
                  ],
                },
              },
            ],
          })
          return true
        case 'privacy-secure-win-decode':
          decodePayloadRaw(
            'mobile_wireframe',
            wrapRecordBytes(0x01, [1, 1, 0x02, 0, 0, 10, 10, 0, 1]),
          )
          return true
        case 'privacy-delta-flags-has-text':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0202 })
          return true
        case 'privacy-delta-flags-chg-text':
          validateNodeUpdateConsistency({
            node_id: 1,
            flags: 0x0002,
            text: { text_sid: 1, font_sp: 12, style: 0 },
          })
          return true
        case 'inconsistent-delta-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 1, flags: 0x0001, bg_rgba: 1 }],
                },
              },
            ],
          })
          return true
        case 'inconsistent-delta-decode': {
          // Raw delta_frame with 1 update: node_id=1, mask=CHG_FLAGS|CHG_BG (0x0024), flags=0x0001 (missing HAS_BG!), bg_rgba=1
          decodePayloadRaw(
            'mobile_wireframe',
            wrapRecordBytes(0x02, [1, 0, 0, 1, 1, 0x24, 0x00, 0x01, 0x00, 1, 0, 0, 0]),
          )
          return true
        }
        case 'inconsistent-delta-bg':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, bg_rgba: 1 })
          return true
        case 'inconsistent-delta-fg':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, fg_rgba: 1 })
          return true
        case 'inconsistent-delta-border':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, border: { rgba: 1, width_dp: 1 } })
          return true
        case 'inconsistent-delta-radius':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, radius_dp: 4 })
          return true
        case 'inconsistent-delta-opacity':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, opacity: 100 })
          return true
        case 'inconsistent-delta-text':
          validateNodeUpdateConsistency({
            node_id: 1,
            flags: 0x0001,
            text: { text_sid: 1, font_sp: 12, style: 0 },
          })
          return true
        case 'inconsistent-delta-scroll':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, scroll: { x: 0, y: 1 } })
          return true
        case 'inconsistent-delta-test-id':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, test_id_sid: 1 })
          return true
        case 'inconsistent-delta-mask-reason':
          validateNodeUpdateConsistency({ node_id: 1, flags: 0x0001, mask_reason: 'explicit_mask' })
          return true
        case 'cap-windows-exact-ok': {
          const wins = Array.from({ length: 64 }, (_, i) => ({
            win_id: i,
            win_flags: 0,
            x: 0,
            y: 0,
            w: 1,
            h: 1,
            dim_alpha: 0,
            nodes: [],
          }))
          const raw = encodePayloadRaw({ kind: 'mobile', data: [{ delta_ts_ms: 0, payload: { type: 'keyframe', windows: wins } }] })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-windows-over-encode': {
          const wins = Array.from({ length: 65 }, (_, i) => ({
            win_id: i,
            win_flags: 0,
            x: 0,
            y: 0,
            w: 1,
            h: 1,
            dim_alpha: 0,
            nodes: [],
          }))
          encodePayloadRaw({ kind: 'mobile', data: [{ delta_ts_ms: 0, payload: { type: 'keyframe', windows: wins } }] })
          return true
        }
        case 'cap-windows-over-decode':
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x01, [65]))
          return true
        case 'cap-nodes-exact-ok': {
          const nodes = Array.from({ length: 4096 }, (_, i) => makeSimpleNode(i + 1))
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 1, h: 1, dim_alpha: 0, nodes }],
                },
              },
            ],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-nodes-over-encode': {
          const nodes = Array.from({ length: 4097 }, (_, i) => makeSimpleNode(i + 1))
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 1, h: 1, dim_alpha: 0, nodes }],
                },
              },
            ],
          })
          return true
        }
        case 'cap-nodes-over-decode': {
          const body: number[] = [1, 1, 0, 0, 0, 1, 1, 0]
          encodeUvarint32(4097, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x01, body))
          return true
        }
        case 'cap-removed-exact-ok': {
          const ids = Array.from({ length: 4096 }, (_, i) => i)
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: { type: 'delta_frame', win_id: 1, removed_ids: ids, added_nodes: [], updated_nodes: [] },
              },
            ],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-removed-over-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: Array.from({ length: 4097 }, (_, i) => i),
                  added_nodes: [],
                  updated_nodes: [],
                },
              },
            ],
          })
          return true
        case 'cap-removed-over-decode': {
          const body: number[] = [1]
          encodeUvarint32(4097, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x02, body))
          return true
        }
        case 'cap-added-exact-ok': {
          const nodes = Array.from({ length: 4096 }, (_, i) => makeSimpleNode(i + 1))
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: nodes, updated_nodes: [] },
              },
            ],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-added-over-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: Array.from({ length: 4097 }, (_, i) => makeSimpleNode(i + 1)),
                  updated_nodes: [],
                },
              },
            ],
          })
          return true
        case 'cap-added-over-decode': {
          const body: number[] = [1, 0]
          encodeUvarint32(4097, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x02, body))
          return true
        }
        case 'cap-updated-exact-ok': {
          const upds = Array.from({ length: 4096 }, (_, i) => ({ node_id: i + 1 }))
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: upds },
              },
            ],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-updated-over-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: Array.from({ length: 4097 }, (_, i) => ({ node_id: i + 1 })),
                },
              },
            ],
          })
          return true
        case 'cap-updated-over-decode': {
          const body: number[] = [1, 0, 0]
          encodeUvarint32(4097, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x02, body))
          return true
        }
        case 'cap-mask-regions-exact-ok': {
          const boxes = Array.from({ length: 1024 }, () => ({ x: 0, y: 0, w: 1, h: 1, reason: 'explicit_mask' as const }))
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'mask_region', win_id: 1, boxes } }],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-mask-regions-over-encode': {
          const boxes = Array.from({ length: 1025 }, () => ({ x: 0, y: 0, w: 1, h: 1, reason: 'explicit_mask' as const }))
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'mask_region', win_id: 1, boxes } }],
          })
          return true
        }
        case 'cap-mask-regions-over-decode': {
          const body: number[] = [1]
          encodeUvarint32(1025, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x07, body))
          return true
        }
        case 'cap-tiles-exact-ok': {
          const tiles = Array.from({ length: 256 }, () => ({ x: 0, y: 0, w: 1, h: 1, data: new Uint8Array(0) }))
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'dirty_tile_frame', win_id: 1, fmt: 'webp', scale_x100: 100, tiles } }],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-tiles-over-encode': {
          const tiles = Array.from({ length: 257 }, () => ({ x: 0, y: 0, w: 1, h: 1, data: new Uint8Array(0) }))
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'dirty_tile_frame', win_id: 1, fmt: 'webp', scale_x100: 100, tiles } }],
          })
          return true
        }
        case 'cap-tiles-over-decode': {
          const body: number[] = [1, 1, 100, 0]
          encodeUvarint32(257, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x08, body))
          return true
        }
        case 'cap-strings-exact-ok': {
          const strings = Array.from({ length: 4096 }, () => '')
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'string_table_append', strings } }],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-strings-over-encode': {
          const strings = Array.from({ length: 4097 }, () => '')
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'string_table_append', strings } }],
          })
          return true
        }
        case 'cap-strings-over-decode': {
          const body: number[] = []
          encodeUvarint32(4097, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x0f, body))
          return true
        }
        case 'cap-string-bytes-exact-ok': {
          const raw = encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['a'.repeat(4096)] } }],
          })
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          return dec.kind === 'mobile' && dec.data.length === 1
        }
        case 'cap-string-bytes-over-encode':
          encodePayloadRaw({
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['a'.repeat(4097)] } }],
          })
          return true
        case 'cap-string-bytes-over-decode': {
          const body: number[] = [1]
          encodeUvarint32(4097, body)
          decodePayloadRaw('mobile_wireframe', wrapRecordBytes(0x0f, body))
          return true
        }
        case 'cap-records-exact-ok': {
          const raw = new Uint8Array(65_536 * 3)
          for (let i = 0; i < 65_536; i++) raw[i * 3] = 0x7e
          const dec = decodePayloadRaw('mobile_wireframe', raw)
          const reenc = encodePayloadRaw(dec)
          return dec.kind === 'mobile' && dec.data.length === 65_536 && reenc.length === raw.length
        }
        case 'cap-records-over-encode': {
          const recs: RtrpRecord[] = Array.from({ length: 65_537 }, () => ({
            delta_ts_ms: 0,
            payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(0) },
          }))
          encodePayloadRaw({ kind: 'mobile', data: recs })
          return true
        }
        case 'cap-records-over-decode': {
          const raw = new Uint8Array(65_537 * 3)
          for (let i = 0; i < 65_537; i++) raw[i * 3] = 0x7e
          decodePayloadRaw('mobile_wireframe', raw)
          return true
        }
        default: {
          // Direct checks on helper functions and RtrpError properties.
          const err = new RtrpError('invalid_magic', 'bad magic')
          const u = bytesToUuid(new Uint8Array(16))
          const h = bytesToHex(new Uint8Array([0x0f, 0xa0]))
          const flags = wireframeNodeFlagsU16(makeSimpleNode())
          const mask = nodeUpdateChangedMask({ node_id: 1 })
          const tag = recordPayloadType({ type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(0) })
          const metaTag = recordPayloadType({
            type: 'session_meta',
            os_ver_sid: 0,
            device_model_sid: 0,
            app_ver_sid: 0,
            total_ram_mb: 0,
            device_flags: 0,
            mask_policy: 0,
            clock_skew_hint_ms: 0,
          })
          return (
            err.name === 'RtrpError' &&
            err.code === 'invalid_magic' &&
            err.message === 'bad magic' &&
            RTRP_ERROR_CODES.length === 33 &&
            u === '00000000-0000-0000-0000-000000000000' &&
            h === '0fa0' &&
            flags === 1 &&
            mask === 0 &&
            tag === 0x7e &&
            metaTag === 0 &&
            isKnownRecordType(0x00) &&
            isKnownRecordType(0x0a) &&
            isKnownRecordType(0x0f) &&
            !isKnownRecordType(0x0b) &&
            !isKnownRecordType(0x10)
          )
        }
      }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'rtrp-validation', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'accepts-window-cap-overflow',
      law: 'rtrp-validation',
      history: { enumerated: 'cap-windows-over-encode' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result' ? { ...obs, value: { ok: true, value: true } } : obs,
        ),
    },
    {
      name: 'wrong-precedence-decompress-before-crc',
      law: 'rtrp-validation',
      history: { enumerated: 'precedence-crc-before-decompress' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: false, errorKind: 'rtrp', code: 'decompression_failed' } }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})
