import { compressPayload, decompressPayload } from './compress.js'
import { crc32 } from './crc32.js'
import { RtrpError } from './errors.js'
import {
  CHG_BG,
  CHG_BORDER,
  CHG_FG,
  CHG_FLAGS,
  CHG_KIND,
  CHG_MASK_REASON,
  CHG_OPACITY,
  CHG_PARENT,
  CHG_POS,
  CHG_RADIUS,
  CHG_RESERVED_MASK,
  CHG_SCROLL,
  CHG_SIZE,
  CHG_TEST_ID,
  CHG_TEXT,
  MAX_COMPRESSED_LEN,
  MAX_MASK_REGIONS_PER_RECORD,
  MAX_NODES_PER_WINDOW,
  MAX_RECORDS_PER_CHUNK,
  MAX_SDK_VER_LEN,
  MAX_STRING_BYTE_LEN,
  MAX_STRINGS_PER_APPEND,
  MAX_TILES_PER_FRAME,
  MAX_UNCOMPRESSED_LEN,
  MAX_WINDOWS_PER_KEYFRAME,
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
  RECORD_CUSTOM_MARKER,
  RECORD_DELTA_FRAME,
  RECORD_DIRTY_TILE_FRAME,
  RECORD_KEYFRAME,
  RECORD_LIFECYCLE_EVENT,
  RECORD_MASK_REGION,
  RECORD_NAVIGATION_EVENT,
  RECORD_SCROLL_EVENT,
  RECORD_SESSION_META,
  RECORD_STRING_TABLE_APPEND,
  RECORD_TOUCH_EVENT,
  RECORD_VIEWPORT_EVENT,
  RTRP_CRC32_LEN,
  RTRP_HEADER_LEN_FIELD_SIZE,
  RTRP_MIN_HEADER_LEN,
  RTRP_PREFIX_LEN,
  RTRP_VERSION,
  WIN_FLAG_SECURE,
} from './types.js'
import type {
  CaptureMode,
  Compression,
  DirtyTile,
  LifecycleState,
  MaskBox,
  MaskReason,
  NavType,
  NodeBorder,
  NodeKind,
  NodeScroll,
  NodeText,
  NodeUpdate,
  Orientation,
  Platform,
  RecordPayload,
  RecordPayloadJson,
  RtrpChunk,
  RtrpChunkHeader,
  RtrpChunkJson,
  RtrpDecodedDetailed,
  RtrpPayload,
  RtrpRecord,
  RtrpRecordJson,
  RtrpWireHeader,
  SwipeDetails,
  SwipeDirection,
  TileFormat,
  TouchPhase,
  WindowSnapshot,
  WireframeNode,
} from './types.js'
import {
  decodeSvarint,
  decodeSvarint32,
  decodeUvarint,
  decodeUvarint32,
  encodeSvarint,
  encodeSvarint32,
  encodeUvarint,
  encodeUvarint32,
  MAX_SAFE_U64,
  MIN_SAFE_I64,
} from './varint.js'

export const RTRP_MAGIC = new Uint8Array([0x52, 0x54, 0x52, 0x50])

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const HEX_CHARS = '0123456789abcdef'

const KNOWN_NODE_KINDS: readonly NodeKind[] = [
  'container',
  'text',
  'input',
  'button',
  'image',
  'scroll',
  'switch',
  'check_radio',
  'slider',
  'web_view',
  'modal',
  'nav_bar',
  'icon',
  'masked',
  'media_surface',
  'list_item',
]

const NODE_KIND_TO_U8 = new Map<string, number>(KNOWN_NODE_KINDS.map((k, i) => [k, i]))

const KNOWN_MASK_REASONS: readonly MaskReason[] = [
  'unspecified',
  'password_input',
  'sensitive_input',
  'text_input_default',
  'explicit_mask',
  'flag_secure',
  'web_view_or_media',
  'all_text_policy',
  'all_images_policy',
  'pii_scrubber',
  'fail_closed_error',
]

const MASK_REASON_TO_U8 = new Map<string, number>(KNOWN_MASK_REASONS.map((r, i) => [r, i]))

const UNKNOWN_ENUM_RE = /^unknown_(0|[1-9]\d*)$/
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const HEX_RE = /^[0-9a-fA-F]*$/

const TOUCH_PHASES: readonly TouchPhase[] = [
  'down',
  'move',
  'up',
  'cancel',
  'tap',
  'long_press',
  'swipe',
]

const SWIPE_DIRECTIONS: readonly SwipeDirection[] = ['up', 'down', 'left', 'right']

const NAV_TYPES: readonly NavType[] = ['push', 'pop', 'replace', 'tab', 'modal', 'deep_link']

const LIFECYCLE_STATES: readonly LifecycleState[] = [
  'foreground',
  'background',
  'inactive',
  'low_memory_throttle',
  'low_battery_throttle',
  'paused',
  'resumed',
  'frames_dropped',
]

const ORIENTATIONS: readonly Orientation[] = [
  'portrait',
  'landscape_left',
  'portrait_upside_down',
  'landscape_right',
]

const PLATFORMS: readonly Platform[] = ['android', 'ios', 'web', 'rn_android', 'rn_ios']

const COMPRESSIONS: readonly Compression[] = ['none', 'zstd', 'deflate_raw', 'gzip']

const CAPTURE_MODES: readonly CaptureMode[] = [
  'mobile_wireframe',
  'mobile_wireframe_tiles',
  'web_rrweb_ndjson',
]

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!
  }
  return out
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
    throw new RtrpError('integer_out_of_range', 'invalid hex string')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i !== out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function bytesToUuid(bytes: Uint8Array, offset = 0): string {
  const hex = bytesToHex(bytes.subarray(offset, offset + 16))
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function uuidToBytes(uuid: string): Uint8Array {
  if (!UUID_RE.test(uuid)) {
    throw new RtrpError('integer_out_of_range', 'invalid UUID format')
  }
  return hexToBytes(uuid.replaceAll('-', ''))
}

export function isKnownRecordType(recordType: number): boolean {
  return (recordType >= RECORD_SESSION_META && recordType <= RECORD_CUSTOM_MARKER) || recordType === RECORD_STRING_TABLE_APPEND
}

export function recordPayloadType(payload: RecordPayload): number {
  switch (payload.type) {
    case 'session_meta':
      return RECORD_SESSION_META
    case 'keyframe':
      return RECORD_KEYFRAME
    case 'delta_frame':
      return RECORD_DELTA_FRAME
    case 'touch_event':
      return RECORD_TOUCH_EVENT
    case 'scroll_event':
      return RECORD_SCROLL_EVENT
    case 'navigation_event':
      return RECORD_NAVIGATION_EVENT
    case 'viewport_event':
      return RECORD_VIEWPORT_EVENT
    case 'mask_region':
      return RECORD_MASK_REGION
    case 'dirty_tile_frame':
      return RECORD_DIRTY_TILE_FRAME
    case 'lifecycle_event':
      return RECORD_LIFECYCLE_EVENT
    case 'custom_marker':
      return RECORD_CUSTOM_MARKER
    case 'string_table_append':
      return RECORD_STRING_TABLE_APPEND
    default:
      return payload.record_type
  }
}

export function wireframeNodeFlagsU16(node: WireframeNode): number {
  let f = 0
  if (node.visible) f |= NODE_FLAG_VISIBLE
  if (node.masked) f |= NODE_FLAG_MASKED
  if (node.clipped) f |= NODE_FLAG_CLIPPED
  if (node.clickable) f |= NODE_FLAG_CLICKABLE
  if (node.bg_rgba !== undefined) f |= NODE_FLAG_HAS_BG
  if (node.fg_rgba !== undefined) f |= NODE_FLAG_HAS_FG
  if (node.border !== undefined) f |= NODE_FLAG_HAS_BORDER
  if (node.radius_dp !== undefined) f |= NODE_FLAG_HAS_RADIUS
  if (node.opacity !== undefined) f |= NODE_FLAG_OPACITY_LT_1
  if (node.text !== undefined) f |= NODE_FLAG_HAS_TEXT
  if (node.scroll !== undefined) f |= NODE_FLAG_HAS_SCROLL
  if (node.test_id_sid !== undefined) f |= NODE_FLAG_HAS_TEST_ID
  if (node.mask_reason !== undefined) f |= NODE_FLAG_HAS_MASK_REASON
  if (node.focused) f |= NODE_FLAG_FOCUSED
  if (node.checked) f |= NODE_FLAG_CHECKED
  if (node.disabled) f |= NODE_FLAG_DISABLED
  return f
}

export function nodeUpdateChangedMask(upd: NodeUpdate): number {
  let m = 0
  if (upd.parent_id !== undefined) m |= CHG_PARENT
  if (upd.kind !== undefined) m |= CHG_KIND
  if (upd.flags !== undefined) m |= CHG_FLAGS
  if (upd.pos !== undefined) m |= CHG_POS
  if (upd.size !== undefined) m |= CHG_SIZE
  if (upd.bg_rgba !== undefined) m |= CHG_BG
  if (upd.fg_rgba !== undefined) m |= CHG_FG
  if (upd.border !== undefined) m |= CHG_BORDER
  if (upd.radius_dp !== undefined) m |= CHG_RADIUS
  if (upd.opacity !== undefined) m |= CHG_OPACITY
  if (upd.text !== undefined) m |= CHG_TEXT
  if (upd.scroll !== undefined) m |= CHG_SCROLL
  if (upd.test_id_sid !== undefined) m |= CHG_TEST_ID
  if (upd.mask_reason !== undefined) m |= CHG_MASK_REASON
  return m
}

export function validateNodeUpdateConsistency(upd: NodeUpdate): void {
  if (upd.flags === undefined) {
    return
  }
  const f = upd.flags
  if ((f & NODE_FLAG_MASKED) !== 0 && ((f & NODE_FLAG_HAS_TEXT) !== 0 || upd.text !== undefined)) {
    throw new RtrpError('privacy_violation', `privacy invariant violated for node_id=${upd.node_id}`)
  }
  const inconsistent =
    ((f & NODE_FLAG_HAS_BG) === 0 && upd.bg_rgba !== undefined) ||
    ((f & NODE_FLAG_HAS_FG) === 0 && upd.fg_rgba !== undefined) ||
    ((f & NODE_FLAG_HAS_BORDER) === 0 && upd.border !== undefined) ||
    ((f & NODE_FLAG_HAS_RADIUS) === 0 && upd.radius_dp !== undefined) ||
    ((f & NODE_FLAG_OPACITY_LT_1) === 0 && upd.opacity !== undefined) ||
    ((f & NODE_FLAG_HAS_TEXT) === 0 && upd.text !== undefined) ||
    ((f & NODE_FLAG_HAS_SCROLL) === 0 && upd.scroll !== undefined) ||
    ((f & NODE_FLAG_HAS_TEST_ID) === 0 && upd.test_id_sid !== undefined) ||
    ((f & NODE_FLAG_HAS_MASK_REASON) === 0 && upd.mask_reason !== undefined)

  if (inconsistent) {
    throw new RtrpError(
      'inconsistent_delta_flags',
      `inconsistent DeltaFrame flags for node_id=${upd.node_id}`,
    )
  }
}

function assertNoLoneSurrogate(s: string, code: 'invalid_utf8' | 'invalid_ndjson'): void {
  for (let i = 0; i !== s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff) {
        const next = s.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1
          continue
        }
      }
      throw new RtrpError(code, 'unpaired UTF-16 surrogate')
    }
  }
}

function encodeUtf8Strict(s: string): Uint8Array {
  assertNoLoneSurrogate(s, 'invalid_utf8')
  return UTF8_ENCODER.encode(s)
}

function assertSafeUnsignedInt(val: number, field: string): void {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new RtrpError('integer_out_of_range', `${field} must be a non-negative safe integer`)
  }
}

function decodeUtf8Strict(bytes: Uint8Array): string {
  try {
    return UTF8_DECODER.decode(bytes)
  } catch {
    throw new RtrpError('invalid_utf8', 'invalid UTF-8 sequence')
  }
}

function nodeKindFromU8(v: number): NodeKind {
  return v < KNOWN_NODE_KINDS.length ? KNOWN_NODE_KINDS[v]! : `unknown_${v}`
}

function nodeKindToU8(kind: NodeKind): number {
  const known = NODE_KIND_TO_U8.get(kind)
  if (known !== undefined) {
    return known
  }
  const match = UNKNOWN_ENUM_RE.exec(kind)
  if (match !== null) {
    const n = Number(match[1]!)
    if (n <= 255) {
      return n
    }
  }
  throw new RtrpError('invalid_enum_value', `invalid node_kind: ${kind}`)
}

function maskReasonFromU8(v: number): MaskReason {
  return v < KNOWN_MASK_REASONS.length ? KNOWN_MASK_REASONS[v]! : `unknown_${v}`
}

function maskReasonToU8(reason: MaskReason): number {
  const known = MASK_REASON_TO_U8.get(reason)
  if (known !== undefined) {
    return known
  }
  const match = UNKNOWN_ENUM_RE.exec(reason)
  if (match !== null) {
    const n = Number(match[1]!)
    if (n <= 255) {
      return n
    }
  }
  throw new RtrpError('invalid_enum_value', `invalid mask_reason: ${reason}`)
}

function compressionToU8(c: Compression): number {
  return COMPRESSIONS.indexOf(c)
}

function captureModeToU8(m: CaptureMode): number {
  return CAPTURE_MODES.indexOf(m)
}

function platformToU8(p: Platform): number {
  return PLATFORMS.indexOf(p) + 1
}

function orientationToU8(o: Orientation): number {
  return ORIENTATIONS.indexOf(o)
}

function touchPhaseToU8(p: TouchPhase): number {
  return TOUCH_PHASES.indexOf(p)
}

function swipeDirectionToU8(d: SwipeDirection): number {
  return SWIPE_DIRECTIONS.indexOf(d)
}

function navTypeToU8(n: NavType): number {
  return NAV_TYPES.indexOf(n)
}

function tileFormatToU8(fmt: TileFormat): number {
  return fmt === 'webp' ? 1 : 2
}

function lifecycleStateToU8(state: LifecycleState): number {
  return LIFECYCLE_STATES.indexOf(state)
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8)
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  )
}

function readU64LEBigInt(buf: Uint8Array, offset: number): bigint {
  return BigInt(readU32LE(buf, offset)) | (BigInt(readU32LE(buf, offset + 4)) << 32n)
}

function pushU16LE(out: number[], v: number): void {
  out.push(v & 0xff, (v >>> 8) & 0xff)
}

function pushU32LE(out: number[], v: number): void {
  out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff)
}

function pushU64LE(out: number[], v: bigint): void {
  pushU32LE(out, Number(v & 0xffff_ffffn))
  pushU32LE(out, Number((v >> 32n) & 0xffff_ffffn))
}

function pushBytes(out: number[], bytes: Uint8Array): void {
  for (let i = 0; i < bytes.length; i++) {
    out.push(bytes[i]!)
  }
}

class ByteCursor {
  readonly buf: Uint8Array
  pos = 0

  constructor(buf: Uint8Array) {
    this.buf = buf
  }

  remaining(): number {
    return this.buf.length - this.pos
  }

  readU8(): number {
    if (this.pos >= this.buf.length) {
      throw new RtrpError('unexpected_eof', 'unexpected EOF reading u8')
    }
    const v = this.buf[this.pos]!
    this.pos += 1
    return v
  }

  readU16LE(): number {
    const start = this.advance(2)
    return readU16LE(this.buf, start)
  }

  readU32LE(): number {
    const start = this.advance(4)
    return readU32LE(this.buf, start)
  }

  readExact(len: number): Uint8Array {
    const start = this.advance(len)
    return this.buf.subarray(start, start + len)
  }

  readUvarintSafe(): number {
    const { value, bytesRead } = decodeUvarint(this.buf, this.pos)
    this.pos += bytesRead
    if (value > MAX_SAFE_U64) {
      throw new RtrpError('integer_out_of_range', 'u64 exceeds Number.MAX_SAFE_INTEGER')
    }
    return Number(value)
  }

  readUvarint32(): number {
    const { value, bytesRead } = decodeUvarint32(this.buf, this.pos)
    this.pos += bytesRead
    return value
  }

  readSvarintSafe(): number {
    const { value, bytesRead } = decodeSvarint(this.buf, this.pos)
    this.pos += bytesRead
    if (value < MIN_SAFE_I64 || value > MAX_SAFE_U64) {
      throw new RtrpError('integer_out_of_range', 'i64 exceeds JS safe integer range')
    }
    return Number(value)
  }

  readSvarint32(): number {
    const { value, bytesRead } = decodeSvarint32(this.buf, this.pos)
    this.pos += bytesRead
    return value
  }

  private advance(len: number): number {
    if (this.pos + len > this.buf.length) {
      throw new RtrpError('unexpected_eof', 'unexpected EOF reading bytes')
    }
    const start = this.pos
    this.pos += len
    return start
  }
}

function encodeWireframeNode(node: WireframeNode, out: number[]): void {
  if (node.masked && node.text !== undefined) {
    throw new RtrpError('privacy_violation', `privacy invariant violated for node_id=${node.node_id}`)
  }
  const flags = wireframeNodeFlagsU16(node)
  encodeUvarint32(node.node_id, out)
  encodeUvarint32(node.parent_id, out)
  out.push(nodeKindToU8(node.kind))
  pushU16LE(out, flags)
  encodeSvarint32(node.x, out)
  encodeSvarint32(node.y, out)
  encodeUvarint32(node.w, out)
  encodeUvarint32(node.h, out)

  if (node.bg_rgba !== undefined) pushU32LE(out, node.bg_rgba)
  if (node.fg_rgba !== undefined) pushU32LE(out, node.fg_rgba)
  if (node.border !== undefined) {
    pushU32LE(out, node.border.rgba)
    out.push(node.border.width_dp)
  }
  if (node.radius_dp !== undefined) out.push(node.radius_dp)
  if (node.opacity !== undefined) out.push(node.opacity)
  if (node.text !== undefined) {
    encodeUvarint32(node.text.text_sid, out)
    out.push(node.text.font_sp, node.text.style)
  }
  if (node.scroll !== undefined) {
    encodeSvarint32(node.scroll.x, out)
    encodeSvarint32(node.scroll.y, out)
  }
  if (node.test_id_sid !== undefined) encodeUvarint32(node.test_id_sid, out)
  if (node.mask_reason !== undefined) out.push(maskReasonToU8(node.mask_reason))
}

function decodeWireframeNode(cur: ByteCursor): WireframeNode {
  const node_id = cur.readUvarint32()
  const parent_id = cur.readUvarint32()
  const kind = nodeKindFromU8(cur.readU8())
  const flags = cur.readU16LE()

  if ((flags & NODE_FLAG_MASKED) !== 0 && (flags & NODE_FLAG_HAS_TEXT) !== 0) {
    throw new RtrpError('privacy_violation', `privacy invariant violated for node_id=${node_id}`)
  }

  const x = cur.readSvarint32()
  const y = cur.readSvarint32()
  const w = cur.readUvarint32()
  const h = cur.readUvarint32()

  const node: {
    node_id: number
    parent_id: number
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
    bg_rgba?: number
    fg_rgba?: number
    border?: NodeBorder
    radius_dp?: number
    opacity?: number
    text?: NodeText
    scroll?: NodeScroll
    test_id_sid?: number
    mask_reason?: MaskReason
  } = {
    node_id,
    parent_id,
    kind,
    visible: (flags & NODE_FLAG_VISIBLE) !== 0,
    masked: (flags & NODE_FLAG_MASKED) !== 0,
    clipped: (flags & NODE_FLAG_CLIPPED) !== 0,
    clickable: (flags & NODE_FLAG_CLICKABLE) !== 0,
    focused: (flags & NODE_FLAG_FOCUSED) !== 0,
    checked: (flags & NODE_FLAG_CHECKED) !== 0,
    disabled: (flags & NODE_FLAG_DISABLED) !== 0,
    x,
    y,
    w,
    h,
  }

  if ((flags & NODE_FLAG_HAS_BG) !== 0) node.bg_rgba = cur.readU32LE()
  if ((flags & NODE_FLAG_HAS_FG) !== 0) node.fg_rgba = cur.readU32LE()
  if ((flags & NODE_FLAG_HAS_BORDER) !== 0) {
    node.border = { rgba: cur.readU32LE(), width_dp: cur.readU8() }
  }
  if ((flags & NODE_FLAG_HAS_RADIUS) !== 0) node.radius_dp = cur.readU8()
  if ((flags & NODE_FLAG_OPACITY_LT_1) !== 0) node.opacity = cur.readU8()
  if ((flags & NODE_FLAG_HAS_TEXT) !== 0) {
    node.text = {
      text_sid: cur.readUvarint32(),
      font_sp: cur.readU8(),
      style: cur.readU8(),
    }
  }
  if ((flags & NODE_FLAG_HAS_SCROLL) !== 0) {
    node.scroll = { x: cur.readSvarint32(), y: cur.readSvarint32() }
  }
  if ((flags & NODE_FLAG_HAS_TEST_ID) !== 0) node.test_id_sid = cur.readUvarint32()
  if ((flags & NODE_FLAG_HAS_MASK_REASON) !== 0) node.mask_reason = maskReasonFromU8(cur.readU8())

  return node
}

function encodeNodeUpdate(upd: NodeUpdate, out: number[]): void {
  validateNodeUpdateConsistency(upd)
  const mask = nodeUpdateChangedMask(upd)
  encodeUvarint32(upd.node_id, out)
  pushU16LE(out, mask)

  if (upd.parent_id !== undefined) encodeUvarint32(upd.parent_id, out)
  if (upd.kind !== undefined) out.push(nodeKindToU8(upd.kind))
  if (upd.flags !== undefined) pushU16LE(out, upd.flags)
  if (upd.pos !== undefined) {
    encodeSvarint32(upd.pos[0], out)
    encodeSvarint32(upd.pos[1], out)
  }
  if (upd.size !== undefined) {
    encodeUvarint32(upd.size[0], out)
    encodeUvarint32(upd.size[1], out)
  }
  if (upd.bg_rgba !== undefined) pushU32LE(out, upd.bg_rgba)
  if (upd.fg_rgba !== undefined) pushU32LE(out, upd.fg_rgba)
  if (upd.border !== undefined) {
    pushU32LE(out, upd.border.rgba)
    out.push(upd.border.width_dp)
  }
  if (upd.radius_dp !== undefined) out.push(upd.radius_dp)
  if (upd.opacity !== undefined) out.push(upd.opacity)
  if (upd.text !== undefined) {
    encodeUvarint32(upd.text.text_sid, out)
    out.push(upd.text.font_sp, upd.text.style)
  }
  if (upd.scroll !== undefined) {
    encodeSvarint32(upd.scroll.x, out)
    encodeSvarint32(upd.scroll.y, out)
  }
  if (upd.test_id_sid !== undefined) encodeUvarint32(upd.test_id_sid, out)
  if (upd.mask_reason !== undefined) out.push(maskReasonToU8(upd.mask_reason))
}

function decodeNodeUpdate(cur: ByteCursor): NodeUpdate {
  const node_id = cur.readUvarint32()
  const mask = cur.readU16LE()
  if ((mask & CHG_RESERVED_MASK) !== 0) {
    throw new RtrpError('reserved_delta_mask_bit_set', 'reserved DeltaFrame changed_mask bit set')
  }

  const upd: {
    node_id: number
    parent_id?: number
    kind?: NodeKind
    flags?: number
    pos?: [number, number]
    size?: [number, number]
    bg_rgba?: number
    fg_rgba?: number
    border?: NodeBorder
    radius_dp?: number
    opacity?: number
    text?: NodeText
    scroll?: NodeScroll
    test_id_sid?: number
    mask_reason?: MaskReason
  } = { node_id }

  if ((mask & CHG_PARENT) !== 0) upd.parent_id = cur.readUvarint32()
  if ((mask & CHG_KIND) !== 0) upd.kind = nodeKindFromU8(cur.readU8())
  if ((mask & CHG_FLAGS) !== 0) upd.flags = cur.readU16LE()
  if ((mask & CHG_POS) !== 0) upd.pos = [cur.readSvarint32(), cur.readSvarint32()]
  if ((mask & CHG_SIZE) !== 0) upd.size = [cur.readUvarint32(), cur.readUvarint32()]
  if ((mask & CHG_BG) !== 0) upd.bg_rgba = cur.readU32LE()
  if ((mask & CHG_FG) !== 0) upd.fg_rgba = cur.readU32LE()
  if ((mask & CHG_BORDER) !== 0) {
    upd.border = { rgba: cur.readU32LE(), width_dp: cur.readU8() }
  }
  if ((mask & CHG_RADIUS) !== 0) upd.radius_dp = cur.readU8()
  if ((mask & CHG_OPACITY) !== 0) upd.opacity = cur.readU8()
  if ((mask & CHG_TEXT) !== 0) {
    upd.text = {
      text_sid: cur.readUvarint32(),
      font_sp: cur.readU8(),
      style: cur.readU8(),
    }
  }
  if ((mask & CHG_SCROLL) !== 0) {
    upd.scroll = { x: cur.readSvarint32(), y: cur.readSvarint32() }
  }
  if ((mask & CHG_TEST_ID) !== 0) upd.test_id_sid = cur.readUvarint32()
  if ((mask & CHG_MASK_REASON) !== 0) upd.mask_reason = maskReasonFromU8(cur.readU8())

  validateNodeUpdateConsistency(upd)
  return upd
}

function encodeRecordPayload(
  payload: Exclude<RecordPayload, { readonly type: 'unknown' }>,
  out: number[],
): void {
  switch (payload.type) {
    case 'session_meta':
      encodeUvarint32(payload.os_ver_sid, out)
      encodeUvarint32(payload.device_model_sid, out)
      encodeUvarint32(payload.app_ver_sid, out)
      encodeUvarint32(payload.total_ram_mb, out)
      out.push(payload.device_flags, payload.mask_policy)
      if (!Number.isSafeInteger(payload.clock_skew_hint_ms)) {
        throw new RtrpError('integer_out_of_range', 'clock_skew_hint_ms must be a safe integer')
      }
      encodeSvarint(BigInt(payload.clock_skew_hint_ms), out)
      break
    case 'keyframe':
      if (payload.windows.length > MAX_WINDOWS_PER_KEYFRAME) {
        throw new RtrpError('collection_limit_exceeded', 'windows count exceeded limit')
      }
      encodeUvarint32(payload.windows.length, out)
      for (const win of payload.windows) {
        if ((win.win_flags & WIN_FLAG_SECURE) !== 0 && win.nodes.length > 0) {
          throw new RtrpError('privacy_violation', 'secure window must have zero nodes')
        }
        if (win.nodes.length > MAX_NODES_PER_WINDOW) {
          throw new RtrpError('collection_limit_exceeded', 'window nodes count exceeded limit')
        }
        encodeUvarint32(win.win_id, out)
        out.push(win.win_flags)
        encodeSvarint32(win.x, out)
        encodeSvarint32(win.y, out)
        encodeUvarint32(win.w, out)
        encodeUvarint32(win.h, out)
        out.push(win.dim_alpha)
        encodeUvarint32(win.nodes.length, out)
        for (const node of win.nodes) {
          encodeWireframeNode(node, out)
        }
      }
      break
    case 'delta_frame':
      if (payload.removed_ids.length > MAX_NODES_PER_WINDOW) {
        throw new RtrpError('collection_limit_exceeded', 'removed_ids count exceeded limit')
      }
      if (payload.added_nodes.length > MAX_NODES_PER_WINDOW) {
        throw new RtrpError('collection_limit_exceeded', 'added_nodes count exceeded limit')
      }
      if (payload.updated_nodes.length > MAX_NODES_PER_WINDOW) {
        throw new RtrpError('collection_limit_exceeded', 'updated_nodes count exceeded limit')
      }
      encodeUvarint32(payload.win_id, out)
      encodeUvarint32(payload.removed_ids.length, out)
      for (const id of payload.removed_ids) {
        encodeUvarint32(id, out)
      }
      encodeUvarint32(payload.added_nodes.length, out)
      for (const node of payload.added_nodes) {
        encodeWireframeNode(node, out)
      }
      encodeUvarint32(payload.updated_nodes.length, out)
      for (const upd of payload.updated_nodes) {
        encodeNodeUpdate(upd, out)
      }
      break
    case 'touch_event':
      out.push(touchPhaseToU8(payload.phase), payload.pointer_id)
      encodeSvarint32(payload.x_dp, out)
      encodeSvarint32(payload.y_dp, out)
      if (payload.phase === 'swipe') {
        if (payload.swipe === undefined) {
          throw new RtrpError('invalid_touch_swipe', 'swipe phase requires swipe details')
        }
        encodeSvarint32(payload.swipe.end_x_dp, out)
        encodeSvarint32(payload.swipe.end_y_dp, out)
        out.push(swipeDirectionToU8(payload.swipe.direction))
      } else if (payload.swipe !== undefined) {
        throw new RtrpError('invalid_touch_swipe', 'non-swipe phase must omit swipe details')
      }
      encodeUvarint32(payload.target_node_id, out)
      break
    case 'scroll_event':
      encodeUvarint32(payload.node_id, out)
      encodeSvarint32(payload.scroll_x, out)
      encodeSvarint32(payload.scroll_y, out)
      encodeUvarint32(payload.viewport_h, out)
      encodeUvarint32(payload.content_h, out)
      break
    case 'navigation_event':
      encodeUvarint32(payload.route_sid, out)
      encodeUvarint32(payload.prev_route_sid, out)
      out.push(navTypeToU8(payload.nav_type))
      break
    case 'viewport_event':
      pushU16LE(out, payload.w_dp)
      pushU16LE(out, payload.h_dp)
      out.push(orientationToU8(payload.orientation), payload.kb_visible ? 1 : 0)
      pushU16LE(out, payload.kb_h_dp)
      out.push(payload.safe_top, payload.safe_bottom)
      break
    case 'mask_region':
      if (payload.boxes.length > MAX_MASK_REGIONS_PER_RECORD) {
        throw new RtrpError('collection_limit_exceeded', 'mask_regions count exceeded limit')
      }
      encodeUvarint32(payload.win_id, out)
      encodeUvarint32(payload.boxes.length, out)
      for (const box of payload.boxes) {
        encodeSvarint32(box.x, out)
        encodeSvarint32(box.y, out)
        encodeUvarint32(box.w, out)
        encodeUvarint32(box.h, out)
        out.push(maskReasonToU8(box.reason))
      }
      break
    case 'dirty_tile_frame':
      if (payload.tiles.length > MAX_TILES_PER_FRAME) {
        throw new RtrpError('collection_limit_exceeded', 'tiles count exceeded limit')
      }
      encodeUvarint32(payload.win_id, out)
      out.push(tileFormatToU8(payload.fmt))
      pushU16LE(out, payload.scale_x100)
      encodeUvarint32(payload.tiles.length, out)
      for (const tile of payload.tiles) {
        pushU16LE(out, tile.x)
        pushU16LE(out, tile.y)
        pushU16LE(out, tile.w)
        pushU16LE(out, tile.h)
        encodeUvarint32(tile.data.length, out)
        pushBytes(out, tile.data)
      }
      break
    case 'lifecycle_event':
      out.push(lifecycleStateToU8(payload.state))
      encodeUvarint32(payload.dropped_count, out)
      break
    case 'custom_marker':
      pushBytes(out, uuidToBytes(payload.event_uuid))
      encodeUvarint32(payload.event_name_sid, out)
      break
    case 'string_table_append':
      if (payload.strings.length > MAX_STRINGS_PER_APPEND) {
        throw new RtrpError('collection_limit_exceeded', 'strings count exceeded limit')
      }
      encodeUvarint32(payload.strings.length, out)
      for (const str of payload.strings) {
        const bytes = encodeUtf8Strict(str)
        if (bytes.length > MAX_STRING_BYTE_LEN) {
          throw new RtrpError('collection_limit_exceeded', 'string byte length exceeded limit')
        }
        encodeUvarint32(bytes.length, out)
        pushBytes(out, bytes)
      }
      break
  }
}

function decodeRecordPayload(recordType: number, slice: Uint8Array): RecordPayload {
  const cur = new ByteCursor(slice)
  let payload: RecordPayload

  switch (recordType) {
    case RECORD_SESSION_META:
      payload = {
        type: 'session_meta',
        os_ver_sid: cur.readUvarint32(),
        device_model_sid: cur.readUvarint32(),
        app_ver_sid: cur.readUvarint32(),
        total_ram_mb: cur.readUvarint32(),
        device_flags: cur.readU8(),
        mask_policy: cur.readU8(),
        clock_skew_hint_ms: cur.readSvarintSafe(),
      }
      break
    case RECORD_KEYFRAME: {
      const winCount = cur.readUvarint32()
      if (winCount > MAX_WINDOWS_PER_KEYFRAME) {
        throw new RtrpError('collection_limit_exceeded', 'windows count exceeded limit')
      }
      const windows: WindowSnapshot[] = []
      for (let i = 0; i < winCount; i++) {
        const win_id = cur.readUvarint32()
        const win_flags = cur.readU8()
        const x = cur.readSvarint32()
        const y = cur.readSvarint32()
        const w = cur.readUvarint32()
        const h = cur.readUvarint32()
        const dim_alpha = cur.readU8()
        const nodeCount = cur.readUvarint32()
        if ((win_flags & WIN_FLAG_SECURE) !== 0 && nodeCount > 0) {
          throw new RtrpError('privacy_violation', 'secure window must have zero nodes')
        }
        if (nodeCount > MAX_NODES_PER_WINDOW) {
          throw new RtrpError('collection_limit_exceeded', 'window nodes count exceeded limit')
        }
        const nodes: WireframeNode[] = []
        for (let n = 0; n < nodeCount; n++) {
          nodes.push(decodeWireframeNode(cur))
        }
        windows.push({ win_id, win_flags, x, y, w, h, dim_alpha, nodes })
      }
      payload = { type: 'keyframe', windows }
      break
    }
    case RECORD_DELTA_FRAME: {
      const win_id = cur.readUvarint32()
      const removedCount = cur.readUvarint32()
      if (removedCount > MAX_NODES_PER_WINDOW) {
        throw new RtrpError('collection_limit_exceeded', 'removed_ids count exceeded limit')
      }
      const removed_ids: number[] = []
      for (let i = 0; i < removedCount; i++) {
        removed_ids.push(cur.readUvarint32())
      }
      const addedCount = cur.readUvarint32()
      if (addedCount > MAX_NODES_PER_WINDOW) {
        throw new RtrpError('collection_limit_exceeded', 'added_nodes count exceeded limit')
      }
      const added_nodes: WireframeNode[] = []
      for (let i = 0; i < addedCount; i++) {
        added_nodes.push(decodeWireframeNode(cur))
      }
      const updatedCount = cur.readUvarint32()
      if (updatedCount > MAX_NODES_PER_WINDOW) {
        throw new RtrpError('collection_limit_exceeded', 'updated_nodes count exceeded limit')
      }
      const updated_nodes: NodeUpdate[] = []
      for (let i = 0; i < updatedCount; i++) {
        updated_nodes.push(decodeNodeUpdate(cur))
      }
      payload = { type: 'delta_frame', win_id, removed_ids, added_nodes, updated_nodes }
      break
    }
    case RECORD_TOUCH_EVENT: {
      const phaseRaw = cur.readU8()
      if (phaseRaw >= TOUCH_PHASES.length) {
        throw new RtrpError('invalid_enum_value', 'invalid touch_phase')
      }
      const phase = TOUCH_PHASES[phaseRaw]!
      const pointer_id = cur.readU8()
      const x_dp = cur.readSvarint32()
      const y_dp = cur.readSvarint32()
      let swipe: SwipeDetails | undefined
      if (phase === 'swipe') {
        const end_x_dp = cur.readSvarint32()
        const end_y_dp = cur.readSvarint32()
        const dirRaw = cur.readU8()
        if (dirRaw >= SWIPE_DIRECTIONS.length) {
          throw new RtrpError('invalid_enum_value', 'invalid swipe_direction')
        }
        swipe = { end_x_dp, end_y_dp, direction: SWIPE_DIRECTIONS[dirRaw]! }
      }
      const target_node_id = cur.readUvarint32()
      payload =
        swipe !== undefined
          ? { type: 'touch_event', phase, pointer_id, x_dp, y_dp, swipe, target_node_id }
          : { type: 'touch_event', phase, pointer_id, x_dp, y_dp, target_node_id }
      break
    }
    case RECORD_SCROLL_EVENT:
      payload = {
        type: 'scroll_event',
        node_id: cur.readUvarint32(),
        scroll_x: cur.readSvarint32(),
        scroll_y: cur.readSvarint32(),
        viewport_h: cur.readUvarint32(),
        content_h: cur.readUvarint32(),
      }
      break
    case RECORD_NAVIGATION_EVENT: {
      const route_sid = cur.readUvarint32()
      const prev_route_sid = cur.readUvarint32()
      const navRaw = cur.readU8()
      if (navRaw >= NAV_TYPES.length) {
        throw new RtrpError('invalid_enum_value', 'invalid nav_type')
      }
      payload = {
        type: 'navigation_event',
        route_sid,
        prev_route_sid,
        nav_type: NAV_TYPES[navRaw]!,
      }
      break
    }
    case RECORD_VIEWPORT_EVENT: {
      const w_dp = cur.readU16LE()
      const h_dp = cur.readU16LE()
      const orientRaw = cur.readU8()
      if (orientRaw >= ORIENTATIONS.length) {
        throw new RtrpError('invalid_orientation', 'invalid viewport orientation')
      }
      const kbRaw = cur.readU8()
      if (kbRaw > 1) {
        throw new RtrpError('invalid_enum_value', 'invalid kb_visible')
      }
      payload = {
        type: 'viewport_event',
        w_dp,
        h_dp,
        orientation: ORIENTATIONS[orientRaw]!,
        kb_visible: kbRaw === 1,
        kb_h_dp: cur.readU16LE(),
        safe_top: cur.readU8(),
        safe_bottom: cur.readU8(),
      }
      break
    }
    case RECORD_MASK_REGION: {
      const win_id = cur.readUvarint32()
      const count = cur.readUvarint32()
      if (count > MAX_MASK_REGIONS_PER_RECORD) {
        throw new RtrpError('collection_limit_exceeded', 'mask_regions count exceeded limit')
      }
      const boxes: MaskBox[] = []
      for (let i = 0; i < count; i++) {
        boxes.push({
          x: cur.readSvarint32(),
          y: cur.readSvarint32(),
          w: cur.readUvarint32(),
          h: cur.readUvarint32(),
          reason: maskReasonFromU8(cur.readU8()),
        })
      }
      payload = { type: 'mask_region', win_id, boxes }
      break
    }
    case RECORD_DIRTY_TILE_FRAME: {
      const win_id = cur.readUvarint32()
      const fmtRaw = cur.readU8()
      if (fmtRaw !== 1 && fmtRaw !== 2) {
        throw new RtrpError('invalid_enum_value', 'invalid tile_format')
      }
      const fmt: TileFormat = fmtRaw === 1 ? 'webp' : 'png'
      const scale_x100 = cur.readU16LE()
      const tileCount = cur.readUvarint32()
      if (tileCount > MAX_TILES_PER_FRAME) {
        throw new RtrpError('collection_limit_exceeded', 'tiles count exceeded limit')
      }
      const tiles: DirtyTile[] = []
      for (let i = 0; i < tileCount; i++) {
        const x = cur.readU16LE()
        const y = cur.readU16LE()
        const w = cur.readU16LE()
        const h = cur.readU16LE()
        const dataLen = cur.readUvarint32()
        const data = cur.readExact(dataLen).slice()
        tiles.push({ x, y, w, h, data })
      }
      payload = { type: 'dirty_tile_frame', win_id, fmt, scale_x100, tiles }
      break
    }
    case RECORD_LIFECYCLE_EVENT: {
      const stateRaw = cur.readU8()
      if (stateRaw >= LIFECYCLE_STATES.length) {
        throw new RtrpError('invalid_enum_value', 'invalid lifecycle_state')
      }
      payload = {
        type: 'lifecycle_event',
        state: LIFECYCLE_STATES[stateRaw]!,
        dropped_count: cur.readUvarint32(),
      }
      break
    }
    case RECORD_CUSTOM_MARKER: {
      const event_uuid = bytesToUuid(cur.readExact(16))
      const event_name_sid = cur.readUvarint32()
      payload = { type: 'custom_marker', event_uuid, event_name_sid }
      break
    }
    case RECORD_STRING_TABLE_APPEND: {
      const count = cur.readUvarint32()
      if (count > MAX_STRINGS_PER_APPEND) {
        throw new RtrpError('collection_limit_exceeded', 'strings count exceeded limit')
      }
      const strings: string[] = []
      for (let i = 0; i < count; i++) {
        const byteLen = cur.readUvarint32()
        if (byteLen > MAX_STRING_BYTE_LEN) {
          throw new RtrpError('collection_limit_exceeded', 'string byte length exceeded limit')
        }
        strings.push(decodeUtf8Strict(cur.readExact(byteLen)))
      }
      payload = { type: 'string_table_append', strings }
      break
    }
    default:
      return {
        type: 'unknown',
        record_type: recordType,
        raw_payload: slice.slice(),
      }
  }

  if (cur.remaining() > 0) {
    throw new RtrpError('trailing_record_bytes', 'trailing unconsumed bytes inside known record')
  }
  return payload
}

function validateJsonObjectLine(line: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new RtrpError('invalid_ndjson', 'malformed JSON in web rrweb NDJSON line')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RtrpError('invalid_ndjson', 'NDJSON line must be a JSON object')
  }
  const stack: unknown[] = [parsed]
  while (stack.length > 0) {
    const curr = stack.pop()
    if (typeof curr === 'string') {
      assertNoLoneSurrogate(curr, 'invalid_ndjson')
    } else if (typeof curr === 'object' && curr !== null) {
      for (const [k, v] of Object.entries(curr)) {
        stack.push(k, v)
      }
    }
  }
}

/** Encodes uncompressed logical payload bytes for mobile records or web rrweb NDJSON. */
export function encodePayloadRaw(payload: RtrpPayload): Uint8Array {
  if (payload.kind === 'mobile') {
    if (payload.data.length > MAX_RECORDS_PER_CHUNK) {
      throw new RtrpError('collection_limit_exceeded', 'records count exceeded limit')
    }
    const parts: Uint8Array[] = []
    let totalLen = 0
    for (const rec of payload.data) {
      assertSafeUnsignedInt(rec.delta_ts_ms, 'delta_ts_ms')
      const hdr: number[] = [recordPayloadType(rec.payload)]
      encodeUvarint(BigInt(rec.delta_ts_ms), hdr)
      let bodyBytes: Uint8Array
      if (rec.payload.type === 'unknown') {
        const rt = rec.payload.record_type
        if ((rt & 0xff) !== rt || isKnownRecordType(rt)) {
          throw new RtrpError('invalid_enum_value', 'unknown record must not use known or out-of-range record tag')
        }
        bodyBytes = rec.payload.raw_payload
      } else {
        const recBuf: number[] = []
        encodeRecordPayload(rec.payload, recBuf)
        bodyBytes = new Uint8Array(recBuf)
      }
      encodeUvarint32(bodyBytes.length, hdr)
      const hdrBytes = new Uint8Array(hdr)
      parts.push(hdrBytes, bodyBytes)
      totalLen += hdrBytes.length + bodyBytes.length
    }
    const out = new Uint8Array(totalLen)
    let off = 0
    for (const part of parts) {
      out.set(part, off)
      off += part.length
    }
    return out
  }
  const raw: number[] = []
  for (const line of payload.data) {
    if (line.length === 0 || line.includes('\n') || line.includes('\r')) {
      throw new RtrpError(
        'invalid_ndjson',
        'NDJSON line must be non-empty without embedded newlines',
      )
    }
    const lineBytes = encodeUtf8Strict(line)
    validateJsonObjectLine(line)
    pushBytes(raw, lineBytes)
    raw.push(0x0a)
  }
  return new Uint8Array(raw)
}

/** Decodes uncompressed logical payload bytes according to `captureMode`. */
export function decodePayloadRaw(captureMode: CaptureMode, raw: Uint8Array): RtrpPayload {
  if (captureMode === 'web_rrweb_ndjson') {
    const text = decodeUtf8Strict(raw)
    if (text.length === 0) {
      return { kind: 'web_rrweb_ndjson', data: [] }
    }
    const stripped = text.endsWith('\n') ? text.slice(0, -1) : text
    const lines: string[] = []
    for (const rawLine of stripped.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      validateJsonObjectLine(line)
      lines.push(line)
    }
    return { kind: 'web_rrweb_ndjson', data: lines }
  }

  const cur = new ByteCursor(raw)
  const records: RtrpRecord[] = []
  while (cur.remaining() > 0) {
    if (records.length >= MAX_RECORDS_PER_CHUNK) {
      throw new RtrpError('collection_limit_exceeded', 'records count exceeded limit')
    }
    const recordType = cur.readU8()
    const delta_ts_ms = cur.readUvarintSafe()
    const payloadLen = cur.readUvarint32()
    const recSlice = cur.readExact(payloadLen)
    const payload = decodeRecordPayload(recordType, recSlice)
    records.push({ delta_ts_ms, payload })
  }
  return { kind: 'mobile', data: records }
}

function encodeEnvelopeWithCompressed(
  header: RtrpChunkHeader,
  uncompressedLen: number,
  compressed: Uint8Array,
): Uint8Array {
  const sdkVerBytes = UTF8_ENCODER.encode(header.sdk_ver)
  const headerLen = RTRP_MIN_HEADER_LEN + sdkVerBytes.length + header.extensions.length
  if (headerLen > 0xffff) {
    throw new RtrpError('header_too_long', 'header length exceeds u16::MAX')
  }

  let flags =
    (compressionToU8(header.compression) & 0x03) | ((captureModeToU8(header.capture_mode) & 0x03) << 2)
  if (header.has_crc32) flags |= 0x10
  if (header.is_final) flags |= 0x20
  if (header.has_full_snapshot) flags |= 0x40

  const out: number[] = []
  pushBytes(out, RTRP_MAGIC)
  out.push(RTRP_VERSION, flags)
  pushU16LE(out, headerLen)
  pushBytes(out, uuidToBytes(header.session_id))
  pushBytes(out, uuidToBytes(header.window_id))
  pushU32LE(out, header.chunk_seq)
  pushU64LE(out, BigInt(header.base_ts_ms))
  pushU64LE(out, BigInt(header.end_ts_ms))
  out.push(platformToU8(header.platform))
  pushU16LE(out, header.viewport_w)
  pushU16LE(out, header.viewport_h)
  pushU16LE(out, header.density_x100)
  out.push(orientationToU8(header.orientation), sdkVerBytes.length)
  pushBytes(out, sdkVerBytes)
  pushU32LE(out, uncompressedLen)
  pushU32LE(out, compressed.length)

  const extOffset = out.length
  const payloadOffset = extOffset + header.extensions.length
  const bodyLen = payloadOffset + compressed.length
  if (header.has_crc32) {
    const frame = new Uint8Array(bodyLen + RTRP_CRC32_LEN)
    frame.set(out, 0)
    frame.set(header.extensions, extOffset)
    frame.set(compressed, payloadOffset)
    const checksum = crc32(frame, 0, bodyLen)
    frame[bodyLen] = checksum & 0xff
    frame[bodyLen + 1] = (checksum >>> 8) & 0xff
    frame[bodyLen + 2] = (checksum >>> 16) & 0xff
    frame[bodyLen + 3] = (checksum >>> 24) & 0xff
    return frame
  }
  const frame = new Uint8Array(bodyLen)
  frame.set(out, 0)
  frame.set(header.extensions, extOffset)
  frame.set(compressed, payloadOffset)
  return frame
}

/** Encodes a complete `RtrpChunk` into canonical `RTRP` v1 wire bytes. */
export function encodeChunk(chunk: RtrpChunk): Uint8Array {
  const { header, payload } = chunk
  const isWeb = header.capture_mode === 'web_rrweb_ndjson'
  if (isWeb !== (payload.kind === 'web_rrweb_ndjson')) {
    throw new RtrpError('payload_mode_mismatch', 'payload variant does not match header capture_mode')
  }
  assertSafeUnsignedInt(header.base_ts_ms, 'base_ts_ms')
  assertSafeUnsignedInt(header.end_ts_ms, 'end_ts_ms')
  if (header.end_ts_ms < header.base_ts_ms) {
    throw new RtrpError('invalid_time_range', 'end_ts_ms must be >= base_ts_ms')
  }
  const sdkVerBytes = encodeUtf8Strict(header.sdk_ver)
  if (sdkVerBytes.length > MAX_SDK_VER_LEN) {
    throw new RtrpError('sdk_version_too_long', 'sdk_ver exceeds MAX_SDK_VER_LEN')
  }

  const rawPayload = encodePayloadRaw(payload)
  if (rawPayload.length > MAX_UNCOMPRESSED_LEN) {
    throw new RtrpError('uncompressed_too_large', 'uncompressed payload exceeds hard cap')
  }

  const compressed = compressPayload(rawPayload, header.compression)
  if (compressed.length > MAX_COMPRESSED_LEN) {
    throw new RtrpError('compressed_too_large', 'compressed payload exceeds hard cap')
  }

  return encodeEnvelopeWithCompressed(header, rawPayload.length, compressed)
}

/**
 * O(1) header parser enforcing magic, version, flags, field bounds, and zip-bomb caps
 * BEFORE truncation checks and WITHOUT touching or decompressing the payload.
 */
export function parseHeader(bytes: Uint8Array): RtrpWireHeader {
  const minPrefixAndLen = RTRP_PREFIX_LEN + RTRP_HEADER_LEN_FIELD_SIZE
  if (bytes.length < minPrefixAndLen) {
    throw new RtrpError('truncated', 'truncated RTRP prefix')
  }

  if (
    bytes[0]! !== RTRP_MAGIC[0]! ||
    bytes[1]! !== RTRP_MAGIC[1]! ||
    bytes[2]! !== RTRP_MAGIC[2]! ||
    bytes[3]! !== RTRP_MAGIC[3]!
  ) {
    throw new RtrpError('invalid_magic', 'invalid RTRP magic bytes')
  }

  if (bytes[4]! !== RTRP_VERSION) {
    throw new RtrpError('unsupported_version', 'unsupported RTRP version')
  }

  const flags = bytes[5]!
  if ((flags & 0x80) !== 0) {
    throw new RtrpError('reserved_flag_bit_set', 'reserved prefix flag bit set')
  }

  const compression = COMPRESSIONS[flags & 0x03]!
  const captureModeRaw = (flags >>> 2) & 0x03
  if (captureModeRaw >= CAPTURE_MODES.length) {
    throw new RtrpError('invalid_capture_mode', 'invalid capture mode')
  }
  const capture_mode = CAPTURE_MODES[captureModeRaw]!
  const has_crc32 = (flags & 0x10) !== 0
  const is_final = (flags & 0x20) !== 0
  const has_full_snapshot = (flags & 0x40) !== 0

  const header_len = readU16LE(bytes, 6)
  if (header_len < RTRP_MIN_HEADER_LEN) {
    throw new RtrpError('header_too_short', 'header_len smaller than minimum required')
  }

  const payload_offset = minPrefixAndLen + header_len
  if (bytes.length < payload_offset) {
    throw new RtrpError('truncated', 'truncated RTRP header')
  }

  const h = bytes.subarray(minPrefixAndLen, payload_offset)
  const session_id = bytesToUuid(h, 0)
  const window_id = bytesToUuid(h, 16)
  const chunk_seq = readU32LE(h, 32)
  const baseTsBig = readU64LEBigInt(h, 36)
  const endTsBig = readU64LEBigInt(h, 44)
  if (endTsBig < baseTsBig) {
    throw new RtrpError('invalid_time_range', 'end_ts_ms < base_ts_ms')
  }
  if (baseTsBig > MAX_SAFE_U64 || endTsBig > MAX_SAFE_U64) {
    throw new RtrpError('integer_out_of_range', 'timestamp exceeds Number.MAX_SAFE_INTEGER')
  }

  const platformRaw = h[52]!
  if (platformRaw < 1 || platformRaw > PLATFORMS.length) {
    throw new RtrpError('invalid_platform', 'invalid platform code')
  }
  const platform = PLATFORMS[platformRaw - 1]!
  const viewport_w = readU16LE(h, 53)
  const viewport_h = readU16LE(h, 55)
  const density_x100 = readU16LE(h, 57)

  const orientRaw = h[59]!
  if (orientRaw >= ORIENTATIONS.length) {
    throw new RtrpError('invalid_orientation', 'invalid orientation code')
  }
  const orientation = ORIENTATIONS[orientRaw]!

  const sdkVerLen = h[60]!
  if (sdkVerLen > MAX_SDK_VER_LEN) {
    throw new RtrpError('sdk_version_too_long', 'sdk_ver exceeds MAX_SDK_VER_LEN')
  }

  const minRequired = RTRP_MIN_HEADER_LEN + sdkVerLen
  if (header_len < minRequired) {
    throw new RtrpError('header_too_short', 'header_len smaller than minimum required for sdk_ver')
  }

  const sdkVerEnd = 61 + sdkVerLen
  const sdk_ver = decodeUtf8Strict(h.subarray(61, sdkVerEnd))
  const uncompressed_len = readU32LE(h, sdkVerEnd)
  const compressed_len = readU32LE(h, sdkVerEnd + 4)

  if (uncompressed_len > MAX_UNCOMPRESSED_LEN) {
    throw new RtrpError('uncompressed_too_large', 'uncompressed_len exceeds hard cap')
  }
  if (compressed_len > MAX_COMPRESSED_LEN) {
    throw new RtrpError('compressed_too_large', 'compressed_len exceeds hard cap')
  }
  if (compression === 'none' && compressed_len !== uncompressed_len) {
    throw new RtrpError('length_mismatch', 'uncompressed mode compressed_len !== uncompressed_len')
  }

  const extensions = h.slice(sdkVerEnd + 8)
  const total_wire_len = payload_offset + compressed_len + (has_crc32 ? RTRP_CRC32_LEN : 0)

  if (bytes.length < total_wire_len) {
    throw new RtrpError('truncated', 'truncated RTRP frame')
  }

  return {
    meta: {
      compression,
      capture_mode,
      has_crc32,
      is_final,
      has_full_snapshot,
      session_id,
      window_id,
      chunk_seq,
      base_ts_ms: Number(baseTsBig),
      end_ts_ms: Number(endTsBig),
      platform,
      viewport_w,
      viewport_h,
      density_x100,
      orientation,
      sdk_ver,
      extensions,
    },
    header_len,
    uncompressed_len,
    compressed_len,
    payload_offset,
    total_wire_len,
  }
}

function verifyCrc(bytes: Uint8Array, wh: RtrpWireHeader): void {
  if (wh.meta.has_crc32) {
    const payloadEnd = wh.payload_offset + wh.compressed_len
    const expected = readU32LE(bytes, payloadEnd)
    const actual = crc32(bytes, 0, payloadEnd)
    if (actual !== expected) {
      throw new RtrpError('crc_mismatch', 'CRC-32 mismatch')
    }
  }
}

/** O(1) ingest validation verifying exact frame bounds, header caps, and CRC-32 before decompression. */
export function validateHeaderAndCrc(bytes: Uint8Array): RtrpWireHeader {
  const wh = parseHeader(bytes)
  if (bytes.length > wh.total_wire_len) {
    throw new RtrpError('trailing_bytes', 'unexpected trailing bytes after RTRP frame')
  }
  verifyCrc(bytes, wh)
  return wh
}

function decodeValidatedFrame(bytes: Uint8Array, wh: RtrpWireHeader): RtrpDecodedDetailed {
  const payloadEnd = wh.payload_offset + wh.compressed_len
  const compressed = bytes.subarray(wh.payload_offset, payloadEnd)
  const rawPayload = decompressPayload(compressed, wh.meta.compression, wh.uncompressed_len)
  const payload = decodePayloadRaw(wh.meta.capture_mode, rawPayload)
  return {
    wireHeader: wh,
    chunk: { header: wh.meta, payload },
    rawPayload,
  }
}

/** Decodes a single exact `RTRP` v1 chunk, returning wire header, logical chunk, and raw decompressed payload. */
export function decodeChunkDetailed(bytes: Uint8Array): RtrpDecodedDetailed {
  const wh = validateHeaderAndCrc(bytes)
  return decodeValidatedFrame(bytes, wh)
}

/** Decodes a single exact `RTRP` v1 chunk (rejecting trailing bytes). */
export function decodeChunk(bytes: Uint8Array): RtrpChunk {
  return decodeChunkDetailed(bytes).chunk
}

/** Decodes the first `RTRP` v1 chunk from a stream buffer, returning `{ chunk, bytesConsumed }`. */
export function decodeChunkPrefix(
  bytes: Uint8Array,
): { readonly chunk: RtrpChunk; readonly bytesConsumed: number } {
  const wh = parseHeader(bytes)
  const slice = bytes.subarray(0, wh.total_wire_len)
  verifyCrc(slice, wh)
  const { chunk } = decodeValidatedFrame(slice, wh)
  return { chunk, bytesConsumed: wh.total_wire_len }
}

/** Decodes zero or more back-to-back concatenated `RTRP` v1 chunks. */
export function decodeStream(bytes: Uint8Array): RtrpChunk[] {
  const chunks: RtrpChunk[] = []
  let offset = 0
  while (offset < bytes.length) {
    const { chunk, bytesConsumed } = decodeChunkPrefix(bytes.subarray(offset))
    chunks.push(chunk)
    offset += bytesConsumed
  }
  return chunks
}

/** Re-encodes a validated `RTRP` v1 chunk under a target compression codec while preserving exact payload bytes. */
export function transcodeCompression(bytes: Uint8Array, target: Compression): Uint8Array {
  const { wireHeader, rawPayload } = decodeChunkDetailed(bytes)
  if (wireHeader.meta.compression === target) {
    return bytes.slice()
  }
  const compressed = compressPayload(rawPayload, target)
  if (compressed.length > MAX_COMPRESSED_LEN) {
    throw new RtrpError('compressed_too_large', 'transcoded payload exceeds hard cap')
  }
  return encodeEnvelopeWithCompressed(
    { ...wireHeader.meta, compression: target },
    wireHeader.uncompressed_len,
    compressed,
  )
}

function recordPayloadToJson(payload: RecordPayload): RecordPayloadJson {
  if (payload.type === 'dirty_tile_frame') {
    return {
      type: 'dirty_tile_frame',
      win_id: payload.win_id,
      fmt: payload.fmt,
      scale_x100: payload.scale_x100,
      tiles: payload.tiles.map((t) => ({
        x: t.x,
        y: t.y,
        w: t.w,
        h: t.h,
        data: bytesToHex(t.data),
      })),
    }
  }
  if (payload.type === 'unknown') {
    return {
      type: 'unknown',
      record_type: payload.record_type,
      raw_payload: bytesToHex(payload.raw_payload),
    }
  }
  return payload
}

function recordPayloadFromJson(payload: RecordPayloadJson): RecordPayload {
  if (payload.type === 'dirty_tile_frame') {
    return {
      type: 'dirty_tile_frame',
      win_id: payload.win_id,
      fmt: payload.fmt,
      scale_x100: payload.scale_x100,
      tiles: payload.tiles.map((t) => ({
        x: t.x,
        y: t.y,
        w: t.w,
        h: t.h,
        data: hexToBytes(t.data),
      })),
    }
  }
  if (payload.type === 'unknown') {
    return {
      type: 'unknown',
      record_type: payload.record_type,
      raw_payload: hexToBytes(payload.raw_payload),
    }
  }
  return payload
}

/** Converts an `RtrpChunk` to canonical JSON matching `spec/rtrp-vectors/*.expected.json`. */
export function chunkToJson(chunk: RtrpChunk): RtrpChunkJson {
  return {
    header: {
      ...chunk.header,
      extensions: bytesToHex(chunk.header.extensions),
    },
    payload:
      chunk.payload.kind === 'mobile'
        ? {
            kind: 'mobile',
            data: chunk.payload.data.map(
              (rec): RtrpRecordJson => ({
                delta_ts_ms: rec.delta_ts_ms,
                payload: recordPayloadToJson(rec.payload),
              }),
            ),
          }
        : {
            kind: 'web_rrweb_ndjson',
            data: [...chunk.payload.data],
          },
  }
}

/** Converts canonical JSON (`spec/rtrp-vectors/*.expected.json`) back into an `RtrpChunk`. */
export function chunkFromJson(json: RtrpChunkJson): RtrpChunk {
  return {
    header: {
      ...json.header,
      extensions: hexToBytes(json.header.extensions),
    },
    payload:
      json.payload.kind === 'mobile'
        ? {
            kind: 'mobile',
            data: json.payload.data.map(
              (rec): RtrpRecord => ({
                delta_ts_ms: rec.delta_ts_ms,
                payload: recordPayloadFromJson(rec.payload),
              }),
            ),
          }
        : {
            kind: 'web_rrweb_ndjson',
            data: [...json.payload.data],
          },
  }
}
