// Pure type definitions and scalar wire protocol constants for RTRP v1.
// Bit-for-bit aligned with docs/protocol.md §4 and crates/ratata-core/src/rtrp.rs.

export const RTRP_VERSION = 1
export const RTRP_PREFIX_LEN = 6
export const RTRP_HEADER_LEN_FIELD_SIZE = 2
export const RTRP_MIN_HEADER_LEN = 69
export const RTRP_MIN_CHUNK_LEN = 77
export const RTRP_CRC32_LEN = 4

export const MAX_UNCOMPRESSED_LEN = 2_097_152
export const MAX_COMPRESSED_LEN = 524_288
export const MAX_SDK_VER_LEN = 32
export const MAX_VARINT_LEN = 10
export const ZSTD_DEFAULT_LEVEL = 3
export const ZSTD_WINDOW_LOG_MAX = 22

export const MAX_RECORDS_PER_CHUNK = 65_536
export const MAX_WINDOWS_PER_KEYFRAME = 64
export const MAX_NODES_PER_WINDOW = 4_096
export const MAX_MASK_REGIONS_PER_RECORD = 1_024
export const MAX_TILES_PER_FRAME = 256
export const MAX_STRINGS_PER_APPEND = 4_096
export const MAX_STRING_BYTE_LEN = 4_096
export const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

// WireframeNode.flags (u16 LE)
export const NODE_FLAG_VISIBLE = 0x0001
export const NODE_FLAG_MASKED = 0x0002
export const NODE_FLAG_CLIPPED = 0x0004
export const NODE_FLAG_CLICKABLE = 0x0008
export const NODE_FLAG_HAS_BG = 0x0010
export const NODE_FLAG_HAS_FG = 0x0020
export const NODE_FLAG_HAS_BORDER = 0x0040
export const NODE_FLAG_HAS_RADIUS = 0x0080
export const NODE_FLAG_OPACITY_LT_1 = 0x0100
export const NODE_FLAG_HAS_TEXT = 0x0200
export const NODE_FLAG_HAS_SCROLL = 0x0400
export const NODE_FLAG_HAS_TEST_ID = 0x0800
export const NODE_FLAG_HAS_MASK_REASON = 0x1000
export const NODE_FLAG_FOCUSED = 0x2000
export const NODE_FLAG_CHECKED = 0x4000
export const NODE_FLAG_DISABLED = 0x8000

// WindowSnapshot.win_flags (u8)
export const WIN_FLAG_DIALOG = 0x01
export const WIN_FLAG_SECURE = 0x02
export const WIN_FLAG_HAS_DIM_BACKDROP = 0x04
export const WIN_FLAG_FOCUSED = 0x08

// SessionMeta flags
export const DEVICE_FLAG_LOW_RAM = 0x01
export const DEVICE_FLAG_POWER_SAVE = 0x02
export const DEVICE_FLAG_THERMAL_THROTTLED = 0x04

export const MASK_POLICY_ALL_TEXT_INPUTS = 0x01
export const MASK_POLICY_ALL_TEXT = 0x02
export const MASK_POLICY_ALL_IMAGES = 0x04
export const MASK_POLICY_PII_SCRUBBER = 0x08

// DeltaFrame NodeUpdate.changed_mask (u16 LE)
export const CHG_PARENT = 0x0001
export const CHG_KIND = 0x0002
export const CHG_FLAGS = 0x0004
export const CHG_POS = 0x0008
export const CHG_SIZE = 0x0010
export const CHG_BG = 0x0020
export const CHG_FG = 0x0040
export const CHG_BORDER = 0x0080
export const CHG_RADIUS = 0x0100
export const CHG_OPACITY = 0x0200
export const CHG_TEXT = 0x0400
export const CHG_SCROLL = 0x0800
export const CHG_TEST_ID = 0x1000
export const CHG_MASK_REASON = 0x2000
export const CHG_RESERVED_MASK = 0xc000

// Record type tags (u8)
export const RECORD_SESSION_META = 0x00
export const RECORD_KEYFRAME = 0x01
export const RECORD_DELTA_FRAME = 0x02
export const RECORD_TOUCH_EVENT = 0x03
export const RECORD_SCROLL_EVENT = 0x04
export const RECORD_NAVIGATION_EVENT = 0x05
export const RECORD_VIEWPORT_EVENT = 0x06
export const RECORD_MASK_REGION = 0x07
export const RECORD_DIRTY_TILE_FRAME = 0x08
export const RECORD_LIFECYCLE_EVENT = 0x09
export const RECORD_CUSTOM_MARKER = 0x0a
export const RECORD_STRING_TABLE_APPEND = 0x0f

export type Compression = 'none' | 'zstd' | 'deflate_raw' | 'gzip'
export type CaptureMode = 'mobile_wireframe' | 'mobile_wireframe_tiles' | 'web_rrweb_ndjson'
export type Platform = 'android' | 'ios' | 'web' | 'rn_android' | 'rn_ios'
export type Orientation = 'portrait' | 'landscape_left' | 'portrait_upside_down' | 'landscape_right'

export type KnownNodeKind =
  | 'container'
  | 'text'
  | 'input'
  | 'button'
  | 'image'
  | 'scroll'
  | 'switch'
  | 'check_radio'
  | 'slider'
  | 'web_view'
  | 'modal'
  | 'nav_bar'
  | 'icon'
  | 'masked'
  | 'media_surface'
  | 'list_item'

export type NodeKind = KnownNodeKind | `unknown_${number}`

export type KnownMaskReason =
  | 'unspecified'
  | 'password_input'
  | 'sensitive_input'
  | 'text_input_default'
  | 'explicit_mask'
  | 'flag_secure'
  | 'web_view_or_media'
  | 'all_text_policy'
  | 'all_images_policy'
  | 'pii_scrubber'
  | 'fail_closed_error'

export type MaskReason = KnownMaskReason | `unknown_${number}`

export type TouchPhase = 'down' | 'move' | 'up' | 'cancel' | 'tap' | 'long_press' | 'swipe'
export type SwipeDirection = 'up' | 'down' | 'left' | 'right'
export type NavType = 'push' | 'pop' | 'replace' | 'tab' | 'modal' | 'deep_link'
export type TileFormat = 'webp' | 'png'
export type LifecycleState =
  | 'foreground'
  | 'background'
  | 'inactive'
  | 'low_memory_throttle'
  | 'low_battery_throttle'
  | 'paused'
  | 'resumed'
  | 'frames_dropped'

export interface NodeBorder {
  readonly rgba: number
  readonly width_dp: number
}

export interface NodeText {
  readonly text_sid: number
  readonly font_sp: number
  readonly style: number
}

export interface NodeScroll {
  readonly x: number
  readonly y: number
}

export interface WireframeNode {
  readonly node_id: number
  readonly parent_id: number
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
  readonly bg_rgba?: number
  readonly fg_rgba?: number
  readonly border?: NodeBorder
  readonly radius_dp?: number
  readonly opacity?: number
  readonly text?: NodeText
  readonly scroll?: NodeScroll
  readonly test_id_sid?: number
  readonly mask_reason?: MaskReason
}

export interface WindowSnapshot {
  readonly win_id: number
  readonly win_flags: number
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly dim_alpha: number
  readonly nodes: readonly WireframeNode[]
}

export interface NodeUpdate {
  readonly node_id: number
  readonly parent_id?: number
  readonly kind?: NodeKind
  readonly flags?: number
  readonly pos?: readonly [number, number]
  readonly size?: readonly [number, number]
  readonly bg_rgba?: number
  readonly fg_rgba?: number
  readonly border?: NodeBorder
  readonly radius_dp?: number
  readonly opacity?: number
  readonly text?: NodeText
  readonly scroll?: NodeScroll
  readonly test_id_sid?: number
  readonly mask_reason?: MaskReason
}

export interface SwipeDetails {
  readonly end_x_dp: number
  readonly end_y_dp: number
  readonly direction: SwipeDirection
}

export interface MaskBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly reason: MaskReason
}

export interface DirtyTile {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly data: Uint8Array
}

export interface DirtyTileJson {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly data: string
}

export type RecordPayload =
  | {
      readonly type: 'session_meta'
      readonly os_ver_sid: number
      readonly device_model_sid: number
      readonly app_ver_sid: number
      readonly total_ram_mb: number
      readonly device_flags: number
      readonly mask_policy: number
      readonly clock_skew_hint_ms: number
    }
  | {
      readonly type: 'keyframe'
      readonly windows: readonly WindowSnapshot[]
    }
  | {
      readonly type: 'delta_frame'
      readonly win_id: number
      readonly removed_ids: readonly number[]
      readonly added_nodes: readonly WireframeNode[]
      readonly updated_nodes: readonly NodeUpdate[]
    }
  | {
      readonly type: 'touch_event'
      readonly phase: TouchPhase
      readonly pointer_id: number
      readonly x_dp: number
      readonly y_dp: number
      readonly swipe?: SwipeDetails
      readonly target_node_id: number
    }
  | {
      readonly type: 'scroll_event'
      readonly node_id: number
      readonly scroll_x: number
      readonly scroll_y: number
      readonly viewport_h: number
      readonly content_h: number
    }
  | {
      readonly type: 'navigation_event'
      readonly route_sid: number
      readonly prev_route_sid: number
      readonly nav_type: NavType
    }
  | {
      readonly type: 'viewport_event'
      readonly w_dp: number
      readonly h_dp: number
      readonly orientation: Orientation
      readonly kb_visible: boolean
      readonly kb_h_dp: number
      readonly safe_top: number
      readonly safe_bottom: number
    }
  | {
      readonly type: 'mask_region'
      readonly win_id: number
      readonly boxes: readonly MaskBox[]
    }
  | {
      readonly type: 'dirty_tile_frame'
      readonly win_id: number
      readonly fmt: TileFormat
      readonly scale_x100: number
      readonly tiles: readonly DirtyTile[]
    }
  | {
      readonly type: 'lifecycle_event'
      readonly state: LifecycleState
      readonly dropped_count: number
    }
  | {
      readonly type: 'custom_marker'
      readonly event_uuid: string
      readonly event_name_sid: number
    }
  | {
      readonly type: 'string_table_append'
      readonly strings: readonly string[]
    }
  | {
      readonly type: 'unknown'
      readonly record_type: number
      readonly raw_payload: Uint8Array
    }

export type RecordPayloadJson =
  | Exclude<RecordPayload, { readonly type: 'dirty_tile_frame' | 'unknown' }>
  | {
      readonly type: 'dirty_tile_frame'
      readonly win_id: number
      readonly fmt: TileFormat
      readonly scale_x100: number
      readonly tiles: readonly DirtyTileJson[]
    }
  | {
      readonly type: 'unknown'
      readonly record_type: number
      readonly raw_payload: string
    }

export interface RtrpRecord {
  readonly delta_ts_ms: number
  readonly payload: RecordPayload
}

export interface RtrpRecordJson {
  readonly delta_ts_ms: number
  readonly payload: RecordPayloadJson
}

export interface RtrpChunkHeader {
  readonly compression: Compression
  readonly capture_mode: CaptureMode
  readonly has_crc32: boolean
  readonly is_final: boolean
  readonly has_full_snapshot: boolean
  readonly session_id: string
  readonly window_id: string
  readonly chunk_seq: number
  readonly base_ts_ms: number
  readonly end_ts_ms: number
  readonly platform: Platform
  readonly viewport_w: number
  readonly viewport_h: number
  readonly density_x100: number
  readonly orientation: Orientation
  readonly sdk_ver: string
  readonly extensions: Uint8Array
}

export type RtrpHeader = RtrpChunkHeader

export interface RtrpChunkHeaderJson extends Omit<RtrpChunkHeader, 'extensions'> {
  readonly extensions: string
}

export interface RtrpWireHeader {
  readonly meta: RtrpChunkHeader
  readonly header_len: number
  readonly uncompressed_len: number
  readonly compressed_len: number
  readonly payload_offset: number
  readonly total_wire_len: number
}

export type RtrpPayload =
  | { readonly kind: 'mobile'; readonly data: readonly RtrpRecord[] }
  | { readonly kind: 'web_rrweb_ndjson'; readonly data: readonly string[] }

export type RtrpPayloadJson =
  | { readonly kind: 'mobile'; readonly data: readonly RtrpRecordJson[] }
  | { readonly kind: 'web_rrweb_ndjson'; readonly data: readonly string[] }

export interface RtrpChunk {
  readonly header: RtrpChunkHeader
  readonly payload: RtrpPayload
}

export interface RtrpChunkJson {
  readonly header: RtrpChunkHeaderJson
  readonly payload: RtrpPayloadJson
}

export interface RtrpDecodedDetailed {
  readonly wireHeader: RtrpWireHeader
  readonly chunk: RtrpChunk
  readonly rawPayload: Uint8Array
}
