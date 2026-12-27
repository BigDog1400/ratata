//! Unified `RTRP` v1 binary session replay encoder, decoder, and privacy invariant verifier.
//!
//! Bit-for-bit single source of truth matching `docs/protocol.md` §4 and `spec/rtrp-vectors/`.

use flate2::bufread::{DeflateDecoder, MultiGzDecoder};
use flate2::write::DeflateEncoder;
use flate2::{Compression as FlateCompression, GzBuilder};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::io::{Read, Write};
use uuid::Uuid;

// ============================================================================
// Wire Constants & Hard Anti-OOM Caps
// ============================================================================

pub const RTRP_MAGIC: [u8; 4] = *b"RTRP";
pub const RTRP_VERSION: u8 = 1;
pub const RTRP_PREFIX_LEN: usize = 6;
pub const RTRP_HEADER_LEN_FIELD_SIZE: usize = 2;
pub const RTRP_MIN_HEADER_LEN: usize = 69;
pub const RTRP_MIN_CHUNK_LEN: usize =
    RTRP_PREFIX_LEN + RTRP_HEADER_LEN_FIELD_SIZE + RTRP_MIN_HEADER_LEN; // 77 bytes
pub const RTRP_CRC32_LEN: usize = 4;

pub const MAX_UNCOMPRESSED_LEN: u32 = 2_097_152; // 2 MiB
pub const MAX_COMPRESSED_LEN: u32 = 524_288; // 512 KiB
pub const MAX_SDK_VER_LEN: usize = 32;
pub const MAX_VARINT_LEN: usize = 10;
pub const ZSTD_DEFAULT_LEVEL: i32 = 3;
/// 4 MiB max Zstd sliding window prevents 2 GB window-memory OOM attacks on 256 MB RAM servers.
pub const ZSTD_WINDOW_LOG_MAX: u32 = 22;

pub const MAX_PREALLOC_CAP: usize = 256;
pub const MAX_DECOMPRESS_INITIAL_CAP: usize = 65_536;
pub const MAX_RECORDS_PER_CHUNK: usize = 65_536;
pub const MAX_WINDOWS_PER_KEYFRAME: usize = 64;
pub const MAX_NODES_PER_WINDOW: usize = 4_096;
pub const MAX_MASK_REGIONS_PER_RECORD: usize = 1_024;
pub const MAX_TILES_PER_FRAME: usize = 256;
pub const MAX_STRINGS_PER_APPEND: usize = 4_096;
pub const MAX_STRING_BYTE_LEN: usize = 4_096;

// WireframeNode.flags (u16 LE)
pub const NODE_FLAG_VISIBLE: u16 = 0x0001;
pub const NODE_FLAG_MASKED: u16 = 0x0002;
pub const NODE_FLAG_CLIPPED: u16 = 0x0004;
pub const NODE_FLAG_CLICKABLE: u16 = 0x0008;
pub const NODE_FLAG_HAS_BG: u16 = 0x0010;
pub const NODE_FLAG_HAS_FG: u16 = 0x0020;
pub const NODE_FLAG_HAS_BORDER: u16 = 0x0040;
pub const NODE_FLAG_HAS_RADIUS: u16 = 0x0080;
pub const NODE_FLAG_OPACITY_LT_1: u16 = 0x0100;
pub const NODE_FLAG_HAS_TEXT: u16 = 0x0200;
pub const NODE_FLAG_HAS_SCROLL: u16 = 0x0400;
pub const NODE_FLAG_HAS_TEST_ID: u16 = 0x0800;
pub const NODE_FLAG_HAS_MASK_REASON: u16 = 0x1000;
pub const NODE_FLAG_FOCUSED: u16 = 0x2000;
pub const NODE_FLAG_CHECKED: u16 = 0x4000;
pub const NODE_FLAG_DISABLED: u16 = 0x8000;

// WindowSnapshot.win_flags (u8)
pub const WIN_FLAG_DIALOG: u8 = 0x01;
pub const WIN_FLAG_SECURE: u8 = 0x02;
pub const WIN_FLAG_HAS_DIM_BACKDROP: u8 = 0x04;
pub const WIN_FLAG_FOCUSED: u8 = 0x08;

// SessionMeta flags
pub const DEVICE_FLAG_LOW_RAM: u8 = 0x01;
pub const DEVICE_FLAG_POWER_SAVE: u8 = 0x02;
pub const DEVICE_FLAG_THERMAL_THROTTLED: u8 = 0x04;

pub const MASK_POLICY_ALL_TEXT_INPUTS: u8 = 0x01;
pub const MASK_POLICY_ALL_TEXT: u8 = 0x02;
pub const MASK_POLICY_ALL_IMAGES: u8 = 0x04;
pub const MASK_POLICY_PII_SCRUBBER: u8 = 0x08;

// DeltaFrame NodeUpdate.changed_mask (u16 LE)
pub const CHG_PARENT: u16 = 0x0001;
pub const CHG_KIND: u16 = 0x0002;
pub const CHG_FLAGS: u16 = 0x0004;
pub const CHG_POS: u16 = 0x0008;
pub const CHG_SIZE: u16 = 0x0010;
pub const CHG_BG: u16 = 0x0020;
pub const CHG_FG: u16 = 0x0040;
pub const CHG_BORDER: u16 = 0x0080;
pub const CHG_RADIUS: u16 = 0x0100;
pub const CHG_OPACITY: u16 = 0x0200;
pub const CHG_TEXT: u16 = 0x0400;
pub const CHG_SCROLL: u16 = 0x0800;
pub const CHG_TEST_ID: u16 = 0x1000;
pub const CHG_MASK_REASON: u16 = 0x2000;
pub const CHG_RESERVED_MASK: u16 = 0xC000;

// Record type tags
pub const RECORD_SESSION_META: u8 = 0x00;
pub const RECORD_KEYFRAME: u8 = 0x01;
pub const RECORD_DELTA_FRAME: u8 = 0x02;
pub const RECORD_TOUCH_EVENT: u8 = 0x03;
pub const RECORD_SCROLL_EVENT: u8 = 0x04;
pub const RECORD_NAVIGATION_EVENT: u8 = 0x05;
pub const RECORD_VIEWPORT_EVENT: u8 = 0x06;
pub const RECORD_MASK_REGION: u8 = 0x07;
pub const RECORD_DIRTY_TILE_FRAME: u8 = 0x08;
pub const RECORD_LIFECYCLE_EVENT: u8 = 0x09;
pub const RECORD_CUSTOM_MARKER: u8 = 0x0A;
pub const RECORD_STRING_TABLE_APPEND: u8 = 0x0F;

// ============================================================================
// Typed Errors & Cross-Language Canonical Error Codes
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RtrpError {
    #[error("invalid RTRP magic bytes")]
    InvalidMagic,
    #[error("unsupported RTRP version {0}")]
    UnsupportedVersion(u8),
    #[error("reserved prefix flag bit set: 0x{0:02x}")]
    ReservedFlagBitSet(u8),
    #[error("invalid capture mode {0}")]
    InvalidCaptureMode(u8),
    #[error("header length {actual} is smaller than minimum required {min_required}")]
    HeaderTooShort { actual: u16, min_required: u16 },
    #[error("header length {0} exceeds u16::MAX")]
    HeaderTooLong(usize),
    #[error("invalid chunk time range: end_ts_ms ({end_ts_ms}) < base_ts_ms ({base_ts_ms})")]
    InvalidTimeRange { base_ts_ms: u64, end_ts_ms: u64 },
    #[error("invalid platform code {0}")]
    InvalidPlatform(u8),
    #[error("invalid orientation code {0}")]
    InvalidOrientation(u8),
    #[error("sdk_ver length {0} exceeds max {MAX_SDK_VER_LEN}")]
    SdkVersionTooLong(usize),
    #[error("invalid UTF-8 sequence")]
    InvalidUtf8,
    #[error("uncompressed payload length {actual} exceeds hard cap {max}")]
    UncompressedTooLarge { actual: u32, max: u32 },
    #[error("compressed payload length {actual} exceeds hard cap {max}")]
    CompressedTooLarge { actual: u32, max: u32 },
    #[error("uncompressed compression mode length mismatch: uncompressed={uncompressed}, compressed={compressed}")]
    LengthMismatch { uncompressed: u32, compressed: u32 },
    #[error("truncated RTRP frame: expected at least {expected} bytes, got {actual}")]
    Truncated { expected: usize, actual: usize },
    #[error("unexpected trailing bytes after RTRP frame: expected {expected}, got {actual}")]
    TrailingBytes { expected: usize, actual: usize },
    #[error("CRC-32 mismatch: expected 0x{expected:08x}, computed 0x{actual:08x}")]
    CrcMismatch { expected: u32, actual: u32 },
    #[error("decompressed payload exceeded declared/cap limit (declared={declared}, max={max})")]
    DecompressedOverflow { declared: u32, max: u32 },
    #[error("decompressed length mismatch: declared {declared}, actual {actual}")]
    DecompressedLengthMismatch { declared: u32, actual: usize },
    #[error("decompression failed: {0}")]
    DecompressionFailed(String),
    #[error("compression failed: {0}")]
    CompressionFailed(String),
    #[error("LEB128 varint overflow (> 64 bits)")]
    VarintOverflow,
    #[error("unexpected EOF while decoding RTRP record")]
    UnexpectedEof,
    #[error("integer value out of target range")]
    IntegerOutOfRange,
    #[error("invalid enum value {value} for {field}")]
    InvalidEnumValue { field: &'static str, value: u8 },
    #[error("collection limit exceeded for {field}: count={count}, max={max}")]
    CollectionLimitExceeded {
        field: &'static str,
        count: usize,
        max: usize,
    },
    #[error("trailing {remaining} unconsumed bytes inside record type 0x{record_type:02x}")]
    TrailingRecordBytes { record_type: u8, remaining: usize },
    #[error("privacy invariant violated for node_id={node_id}")]
    PrivacyViolation { node_id: u32 },
    #[error("reserved DeltaFrame changed_mask bit set: 0x{0:04x}")]
    ReservedDeltaMaskBitSet(u16),
    #[error("inconsistent DeltaFrame flags for node_id={node_id}")]
    InconsistentDeltaFlags { node_id: u32 },
    #[error("touch swipe details mismatch with touch phase")]
    InvalidTouchSwipe,
    #[error("invalid web rrweb NDJSON line: {0}")]
    InvalidNdjson(String),
    #[error("payload variant does not match header capture_mode")]
    PayloadModeMismatch,
}

impl RtrpError {
    /// Stable cross-language canonical error code matching `spec/rtrp-vectors/manifest.json`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidMagic => "invalid_magic",
            Self::UnsupportedVersion(_) => "unsupported_version",
            Self::ReservedFlagBitSet(_) => "reserved_flag_bit_set",
            Self::InvalidCaptureMode(_) => "invalid_capture_mode",
            Self::HeaderTooShort { .. } => "header_too_short",
            Self::HeaderTooLong(_) => "header_too_long",
            Self::InvalidTimeRange { .. } => "invalid_time_range",
            Self::InvalidPlatform(_) => "invalid_platform",
            Self::InvalidOrientation(_) => "invalid_orientation",
            Self::SdkVersionTooLong(_) => "sdk_version_too_long",
            Self::InvalidUtf8 => "invalid_utf8",
            Self::UncompressedTooLarge { .. } => "uncompressed_too_large",
            Self::CompressedTooLarge { .. } => "compressed_too_large",
            Self::LengthMismatch { .. } => "length_mismatch",
            Self::Truncated { .. } => "truncated",
            Self::TrailingBytes { .. } => "trailing_bytes",
            Self::CrcMismatch { .. } => "crc_mismatch",
            Self::DecompressedOverflow { .. } => "decompressed_overflow",
            Self::DecompressedLengthMismatch { .. } => "decompressed_length_mismatch",
            Self::DecompressionFailed(_) => "decompression_failed",
            Self::CompressionFailed(_) => "compression_failed",
            Self::VarintOverflow => "varint_overflow",
            Self::UnexpectedEof => "unexpected_eof",
            Self::IntegerOutOfRange => "integer_out_of_range",
            Self::InvalidEnumValue { .. } => "invalid_enum_value",
            Self::CollectionLimitExceeded { .. } => "collection_limit_exceeded",
            Self::TrailingRecordBytes { .. } => "trailing_record_bytes",
            Self::PrivacyViolation { .. } => "privacy_violation",
            Self::ReservedDeltaMaskBitSet(_) => "reserved_delta_mask_bit_set",
            Self::InconsistentDeltaFlags { .. } => "inconsistent_delta_flags",
            Self::InvalidTouchSwipe => "invalid_touch_swipe",
            Self::InvalidNdjson(_) => "invalid_ndjson",
            Self::PayloadModeMismatch => "payload_mode_mismatch",
        }
    }
}

// ============================================================================
// Serde Helpers Matching Canonical Cross-Language JSON Contract
// ============================================================================

mod serde_uuid_bytes {
    use super::*;

    pub fn serialize<S: Serializer>(bytes: &[u8; 16], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&Uuid::from_bytes(*bytes).hyphenated().to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; 16], D::Error> {
        let s = String::deserialize(d)?;
        let u = Uuid::parse_str(&s).map_err(serde::de::Error::custom)?;
        Ok(*u.as_bytes())
    }
}

mod serde_hex_bytes {
    use super::*;

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        let mut hex = String::with_capacity(bytes.len() * 2);
        for &b in bytes {
            use std::fmt::Write as _;
            let _ = write!(hex, "{b:02x}");
        }
        s.serialize_str(&hex)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let s = String::deserialize(d)?;
        if !s.len().is_multiple_of(2) {
            return Err(serde::de::Error::custom("odd hex string length"));
        }
        let mut out = Vec::with_capacity(s.len() / 2);
        let bytes = s.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let pair = std::str::from_utf8(&bytes[i..i + 2]).map_err(serde::de::Error::custom)?;
            let b = u8::from_str_radix(pair, 16).map_err(serde::de::Error::custom)?;
            out.push(b);
            i += 2;
        }
        Ok(out)
    }
}

// ============================================================================
// Enumerations & Domain AST Types
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Compression {
    None,
    Zstd,
    DeflateRaw,
    Gzip,
}

impl Compression {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::None => 0,
            Self::Zstd => 1,
            Self::DeflateRaw => 2,
            Self::Gzip => 3,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::None),
            1 => Ok(Self::Zstd),
            2 => Ok(Self::DeflateRaw),
            3 => Ok(Self::Gzip),
            _ => Err(RtrpError::InvalidEnumValue {
                field: "compression",
                value: v,
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureMode {
    MobileWireframe,
    MobileWireframeTiles,
    WebRrwebNdjson,
}

impl CaptureMode {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::MobileWireframe => 0,
            Self::MobileWireframeTiles => 1,
            Self::WebRrwebNdjson => 2,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::MobileWireframe),
            1 => Ok(Self::MobileWireframeTiles),
            2 => Ok(Self::WebRrwebNdjson),
            other => Err(RtrpError::InvalidCaptureMode(other)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Android,
    Ios,
    Web,
    #[serde(rename = "rn_android")]
    ReactNativeAndroid,
    #[serde(rename = "rn_ios")]
    ReactNativeIos,
}

impl Platform {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Android => 1,
            Self::Ios => 2,
            Self::Web => 3,
            Self::ReactNativeAndroid => 4,
            Self::ReactNativeIos => 5,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            1 => Ok(Self::Android),
            2 => Ok(Self::Ios),
            3 => Ok(Self::Web),
            4 => Ok(Self::ReactNativeAndroid),
            5 => Ok(Self::ReactNativeIos),
            other => Err(RtrpError::InvalidPlatform(other)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Orientation {
    Portrait,
    LandscapeLeft,
    PortraitUpsideDown,
    LandscapeRight,
}

impl Orientation {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Portrait => 0,
            Self::LandscapeLeft => 1,
            Self::PortraitUpsideDown => 2,
            Self::LandscapeRight => 3,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::Portrait),
            1 => Ok(Self::LandscapeLeft),
            2 => Ok(Self::PortraitUpsideDown),
            3 => Ok(Self::LandscapeRight),
            other => Err(RtrpError::InvalidOrientation(other)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NodeKind {
    Container,
    Text,
    Input,
    Button,
    Image,
    Scroll,
    Switch,
    CheckRadio,
    Slider,
    WebView,
    Modal,
    NavBar,
    Icon,
    Masked,
    MediaSurface,
    ListItem,
    Unknown(u8),
}

impl NodeKind {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Container => 0,
            Self::Text => 1,
            Self::Input => 2,
            Self::Button => 3,
            Self::Image => 4,
            Self::Scroll => 5,
            Self::Switch => 6,
            Self::CheckRadio => 7,
            Self::Slider => 8,
            Self::WebView => 9,
            Self::Modal => 10,
            Self::NavBar => 11,
            Self::Icon => 12,
            Self::Masked => 13,
            Self::MediaSurface => 14,
            Self::ListItem => 15,
            Self::Unknown(v) => v,
        }
    }

    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Container,
            1 => Self::Text,
            2 => Self::Input,
            3 => Self::Button,
            4 => Self::Image,
            5 => Self::Scroll,
            6 => Self::Switch,
            7 => Self::CheckRadio,
            8 => Self::Slider,
            9 => Self::WebView,
            10 => Self::Modal,
            11 => Self::NavBar,
            12 => Self::Icon,
            13 => Self::Masked,
            14 => Self::MediaSurface,
            15 => Self::ListItem,
            other => Self::Unknown(other),
        }
    }
}

impl Serialize for NodeKind {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Container => s.serialize_str("container"),
            Self::Text => s.serialize_str("text"),
            Self::Input => s.serialize_str("input"),
            Self::Button => s.serialize_str("button"),
            Self::Image => s.serialize_str("image"),
            Self::Scroll => s.serialize_str("scroll"),
            Self::Switch => s.serialize_str("switch"),
            Self::CheckRadio => s.serialize_str("check_radio"),
            Self::Slider => s.serialize_str("slider"),
            Self::WebView => s.serialize_str("web_view"),
            Self::Modal => s.serialize_str("modal"),
            Self::NavBar => s.serialize_str("nav_bar"),
            Self::Icon => s.serialize_str("icon"),
            Self::Masked => s.serialize_str("masked"),
            Self::MediaSurface => s.serialize_str("media_surface"),
            Self::ListItem => s.serialize_str("list_item"),
            Self::Unknown(v) => s.serialize_str(&format!("unknown_{v}")),
        }
    }
}

impl<'de> Deserialize<'de> for NodeKind {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        match s.as_str() {
            "container" => Ok(Self::Container),
            "text" => Ok(Self::Text),
            "input" => Ok(Self::Input),
            "button" => Ok(Self::Button),
            "image" => Ok(Self::Image),
            "scroll" => Ok(Self::Scroll),
            "switch" => Ok(Self::Switch),
            "check_radio" => Ok(Self::CheckRadio),
            "slider" => Ok(Self::Slider),
            "web_view" => Ok(Self::WebView),
            "modal" => Ok(Self::Modal),
            "nav_bar" => Ok(Self::NavBar),
            "icon" => Ok(Self::Icon),
            "masked" => Ok(Self::Masked),
            "media_surface" => Ok(Self::MediaSurface),
            "list_item" => Ok(Self::ListItem),
            other => {
                if let Some(num) = other.strip_prefix("unknown_") {
                    let v: u8 = num.parse().map_err(serde::de::Error::custom)?;
                    Ok(Self::from_u8(v))
                } else {
                    Err(serde::de::Error::custom(format!(
                        "unknown NodeKind: {other}"
                    )))
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MaskReason {
    Unspecified,
    PasswordInput,
    SensitiveInput,
    TextInputDefault,
    ExplicitMask,
    FlagSecure,
    WebViewOrMedia,
    AllTextPolicy,
    AllImagesPolicy,
    PiiScrubber,
    FailClosedError,
    Unknown(u8),
}

impl MaskReason {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Unspecified => 0,
            Self::PasswordInput => 1,
            Self::SensitiveInput => 2,
            Self::TextInputDefault => 3,
            Self::ExplicitMask => 4,
            Self::FlagSecure => 5,
            Self::WebViewOrMedia => 6,
            Self::AllTextPolicy => 7,
            Self::AllImagesPolicy => 8,
            Self::PiiScrubber => 9,
            Self::FailClosedError => 10,
            Self::Unknown(v) => v,
        }
    }

    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Unspecified,
            1 => Self::PasswordInput,
            2 => Self::SensitiveInput,
            3 => Self::TextInputDefault,
            4 => Self::ExplicitMask,
            5 => Self::FlagSecure,
            6 => Self::WebViewOrMedia,
            7 => Self::AllTextPolicy,
            8 => Self::AllImagesPolicy,
            9 => Self::PiiScrubber,
            10 => Self::FailClosedError,
            other => Self::Unknown(other),
        }
    }
}

impl Serialize for MaskReason {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Unspecified => s.serialize_str("unspecified"),
            Self::PasswordInput => s.serialize_str("password_input"),
            Self::SensitiveInput => s.serialize_str("sensitive_input"),
            Self::TextInputDefault => s.serialize_str("text_input_default"),
            Self::ExplicitMask => s.serialize_str("explicit_mask"),
            Self::FlagSecure => s.serialize_str("flag_secure"),
            Self::WebViewOrMedia => s.serialize_str("web_view_or_media"),
            Self::AllTextPolicy => s.serialize_str("all_text_policy"),
            Self::AllImagesPolicy => s.serialize_str("all_images_policy"),
            Self::PiiScrubber => s.serialize_str("pii_scrubber"),
            Self::FailClosedError => s.serialize_str("fail_closed_error"),
            Self::Unknown(v) => s.serialize_str(&format!("unknown_{v}")),
        }
    }
}

impl<'de> Deserialize<'de> for MaskReason {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        match s.as_str() {
            "unspecified" => Ok(Self::Unspecified),
            "password_input" => Ok(Self::PasswordInput),
            "sensitive_input" => Ok(Self::SensitiveInput),
            "text_input_default" => Ok(Self::TextInputDefault),
            "explicit_mask" => Ok(Self::ExplicitMask),
            "flag_secure" => Ok(Self::FlagSecure),
            "web_view_or_media" => Ok(Self::WebViewOrMedia),
            "all_text_policy" => Ok(Self::AllTextPolicy),
            "all_images_policy" => Ok(Self::AllImagesPolicy),
            "pii_scrubber" => Ok(Self::PiiScrubber),
            "fail_closed_error" => Ok(Self::FailClosedError),
            other => {
                if let Some(num) = other.strip_prefix("unknown_") {
                    let v: u8 = num.parse().map_err(serde::de::Error::custom)?;
                    Ok(Self::from_u8(v))
                } else {
                    Err(serde::de::Error::custom(format!(
                        "unknown MaskReason: {other}"
                    )))
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TouchPhase {
    Down,
    Move,
    Up,
    Cancel,
    Tap,
    LongPress,
    Swipe,
}

impl TouchPhase {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Down => 0,
            Self::Move => 1,
            Self::Up => 2,
            Self::Cancel => 3,
            Self::Tap => 4,
            Self::LongPress => 5,
            Self::Swipe => 6,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::Down),
            1 => Ok(Self::Move),
            2 => Ok(Self::Up),
            3 => Ok(Self::Cancel),
            4 => Ok(Self::Tap),
            5 => Ok(Self::LongPress),
            6 => Ok(Self::Swipe),
            other => Err(RtrpError::InvalidEnumValue {
                field: "touch_phase",
                value: other,
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SwipeDirection {
    Up,
    Down,
    Left,
    Right,
}

impl SwipeDirection {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Up => 0,
            Self::Down => 1,
            Self::Left => 2,
            Self::Right => 3,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::Up),
            1 => Ok(Self::Down),
            2 => Ok(Self::Left),
            3 => Ok(Self::Right),
            other => Err(RtrpError::InvalidEnumValue {
                field: "swipe_direction",
                value: other,
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NavType {
    Push,
    Pop,
    Replace,
    Tab,
    Modal,
    DeepLink,
}

impl NavType {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Push => 0,
            Self::Pop => 1,
            Self::Replace => 2,
            Self::Tab => 3,
            Self::Modal => 4,
            Self::DeepLink => 5,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::Push),
            1 => Ok(Self::Pop),
            2 => Ok(Self::Replace),
            3 => Ok(Self::Tab),
            4 => Ok(Self::Modal),
            5 => Ok(Self::DeepLink),
            other => Err(RtrpError::InvalidEnumValue {
                field: "nav_type",
                value: other,
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TileFormat {
    Webp,
    Png,
}

impl TileFormat {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Webp => 1,
            Self::Png => 2,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            1 => Ok(Self::Webp),
            2 => Ok(Self::Png),
            other => Err(RtrpError::InvalidEnumValue {
                field: "tile_format",
                value: other,
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleState {
    Foreground,
    Background,
    Inactive,
    LowMemoryThrottle,
    LowBatteryThrottle,
    Paused,
    Resumed,
    FramesDropped,
}

impl LifecycleState {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::Foreground => 0,
            Self::Background => 1,
            Self::Inactive => 2,
            Self::LowMemoryThrottle => 3,
            Self::LowBatteryThrottle => 4,
            Self::Paused => 5,
            Self::Resumed => 6,
            Self::FramesDropped => 7,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self, RtrpError> {
        match v {
            0 => Ok(Self::Foreground),
            1 => Ok(Self::Background),
            2 => Ok(Self::Inactive),
            3 => Ok(Self::LowMemoryThrottle),
            4 => Ok(Self::LowBatteryThrottle),
            5 => Ok(Self::Paused),
            6 => Ok(Self::Resumed),
            7 => Ok(Self::FramesDropped),
            other => Err(RtrpError::InvalidEnumValue {
                field: "lifecycle_state",
                value: other,
            }),
        }
    }
}

// ============================================================================
// Wireframe & Record Structs
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeBorder {
    pub rgba: u32,
    pub width_dp: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeText {
    pub text_sid: u32,
    pub font_sp: u8,
    pub style: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeScroll {
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireframeNode {
    pub node_id: u32,
    pub parent_id: u32,
    pub kind: NodeKind,
    pub visible: bool,
    pub masked: bool,
    pub clipped: bool,
    pub clickable: bool,
    pub focused: bool,
    pub checked: bool,
    pub disabled: bool,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_rgba: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fg_rgba: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border: Option<NodeBorder>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radius_dp: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<NodeText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll: Option<NodeScroll>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_id_sid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_reason: Option<MaskReason>,
}

impl WireframeNode {
    /// Computes the canonical `u16` wire bitmask from node fields.
    pub fn flags_u16(&self) -> u16 {
        let mut f = 0u16;
        if self.visible {
            f |= NODE_FLAG_VISIBLE;
        }
        if self.masked {
            f |= NODE_FLAG_MASKED;
        }
        if self.clipped {
            f |= NODE_FLAG_CLIPPED;
        }
        if self.clickable {
            f |= NODE_FLAG_CLICKABLE;
        }
        if self.bg_rgba.is_some() {
            f |= NODE_FLAG_HAS_BG;
        }
        if self.fg_rgba.is_some() {
            f |= NODE_FLAG_HAS_FG;
        }
        if self.border.is_some() {
            f |= NODE_FLAG_HAS_BORDER;
        }
        if self.radius_dp.is_some() {
            f |= NODE_FLAG_HAS_RADIUS;
        }
        if self.opacity.is_some() {
            f |= NODE_FLAG_OPACITY_LT_1;
        }
        if self.text.is_some() {
            f |= NODE_FLAG_HAS_TEXT;
        }
        if self.scroll.is_some() {
            f |= NODE_FLAG_HAS_SCROLL;
        }
        if self.test_id_sid.is_some() {
            f |= NODE_FLAG_HAS_TEST_ID;
        }
        if self.mask_reason.is_some() {
            f |= NODE_FLAG_HAS_MASK_REASON;
        }
        if self.focused {
            f |= NODE_FLAG_FOCUSED;
        }
        if self.checked {
            f |= NODE_FLAG_CHECKED;
        }
        if self.disabled {
            f |= NODE_FLAG_DISABLED;
        }
        f
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowSnapshot {
    pub win_id: u32,
    pub win_flags: u8,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub dim_alpha: u8,
    pub nodes: Vec<WireframeNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NodeUpdate {
    pub node_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<NodeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flags: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pos: Option<(i32, i32)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<(u32, u32)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_rgba: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fg_rgba: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border: Option<NodeBorder>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radius_dp: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<NodeText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll: Option<NodeScroll>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_id_sid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_reason: Option<MaskReason>,
}

impl NodeUpdate {
    /// Computes the `u16` wire `changed_mask` for this delta update.
    pub fn changed_mask(&self) -> u16 {
        let mut m = 0u16;
        if self.parent_id.is_some() {
            m |= CHG_PARENT;
        }
        if self.kind.is_some() {
            m |= CHG_KIND;
        }
        if self.flags.is_some() {
            m |= CHG_FLAGS;
        }
        if self.pos.is_some() {
            m |= CHG_POS;
        }
        if self.size.is_some() {
            m |= CHG_SIZE;
        }
        if self.bg_rgba.is_some() {
            m |= CHG_BG;
        }
        if self.fg_rgba.is_some() {
            m |= CHG_FG;
        }
        if self.border.is_some() {
            m |= CHG_BORDER;
        }
        if self.radius_dp.is_some() {
            m |= CHG_RADIUS;
        }
        if self.opacity.is_some() {
            m |= CHG_OPACITY;
        }
        if self.text.is_some() {
            m |= CHG_TEXT;
        }
        if self.scroll.is_some() {
            m |= CHG_SCROLL;
        }
        if self.test_id_sid.is_some() {
            m |= CHG_TEST_ID;
        }
        if self.mask_reason.is_some() {
            m |= CHG_MASK_REASON;
        }
        m
    }

    fn validate_consistency(&self) -> Result<(), RtrpError> {
        if let Some(f) = self.flags {
            // Hard privacy invariant MUST be checked before general consistency errors.
            if (f & NODE_FLAG_MASKED) != 0 && ((f & NODE_FLAG_HAS_TEXT) != 0 || self.text.is_some())
            {
                return Err(RtrpError::PrivacyViolation {
                    node_id: self.node_id,
                });
            }

            let inconsistent = ((f & NODE_FLAG_HAS_BG) == 0 && self.bg_rgba.is_some())
                || ((f & NODE_FLAG_HAS_FG) == 0 && self.fg_rgba.is_some())
                || ((f & NODE_FLAG_HAS_BORDER) == 0 && self.border.is_some())
                || ((f & NODE_FLAG_HAS_RADIUS) == 0 && self.radius_dp.is_some())
                || ((f & NODE_FLAG_OPACITY_LT_1) == 0 && self.opacity.is_some())
                || ((f & NODE_FLAG_HAS_TEXT) == 0 && self.text.is_some())
                || ((f & NODE_FLAG_HAS_SCROLL) == 0 && self.scroll.is_some())
                || ((f & NODE_FLAG_HAS_TEST_ID) == 0 && self.test_id_sid.is_some())
                || ((f & NODE_FLAG_HAS_MASK_REASON) == 0 && self.mask_reason.is_some());

            if inconsistent {
                return Err(RtrpError::InconsistentDeltaFlags {
                    node_id: self.node_id,
                });
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwipeDetails {
    pub end_x_dp: i32,
    pub end_y_dp: i32,
    pub direction: SwipeDirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MaskBox {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub reason: MaskReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirtyTile {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
    #[serde(with = "serde_hex_bytes")]
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RecordPayload {
    SessionMeta {
        os_ver_sid: u32,
        device_model_sid: u32,
        app_ver_sid: u32,
        total_ram_mb: u32,
        device_flags: u8,
        mask_policy: u8,
        clock_skew_hint_ms: i64,
    },
    Keyframe {
        windows: Vec<WindowSnapshot>,
    },
    DeltaFrame {
        win_id: u32,
        removed_ids: Vec<u32>,
        added_nodes: Vec<WireframeNode>,
        updated_nodes: Vec<NodeUpdate>,
    },
    TouchEvent {
        phase: TouchPhase,
        pointer_id: u8,
        x_dp: i32,
        y_dp: i32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        swipe: Option<SwipeDetails>,
        target_node_id: u32,
    },
    ScrollEvent {
        node_id: u32,
        scroll_x: i32,
        scroll_y: i32,
        viewport_h: u32,
        content_h: u32,
    },
    NavigationEvent {
        route_sid: u32,
        prev_route_sid: u32,
        nav_type: NavType,
    },
    ViewportEvent {
        w_dp: u16,
        h_dp: u16,
        orientation: Orientation,
        kb_visible: bool,
        kb_h_dp: u16,
        safe_top: u8,
        safe_bottom: u8,
    },
    MaskRegion {
        win_id: u32,
        boxes: Vec<MaskBox>,
    },
    DirtyTileFrame {
        win_id: u32,
        fmt: TileFormat,
        scale_x100: u16,
        tiles: Vec<DirtyTile>,
    },
    LifecycleEvent {
        state: LifecycleState,
        dropped_count: u32,
    },
    CustomMarker {
        #[serde(with = "serde_uuid_bytes")]
        event_uuid: [u8; 16],
        event_name_sid: u32,
    },
    StringTableAppend {
        strings: Vec<String>,
    },
    Unknown {
        record_type: u8,
        #[serde(with = "serde_hex_bytes")]
        raw_payload: Vec<u8>,
    },
}

impl RecordPayload {
    pub fn record_type(&self) -> u8 {
        match self {
            Self::SessionMeta { .. } => RECORD_SESSION_META,
            Self::Keyframe { .. } => RECORD_KEYFRAME,
            Self::DeltaFrame { .. } => RECORD_DELTA_FRAME,
            Self::TouchEvent { .. } => RECORD_TOUCH_EVENT,
            Self::ScrollEvent { .. } => RECORD_SCROLL_EVENT,
            Self::NavigationEvent { .. } => RECORD_NAVIGATION_EVENT,
            Self::ViewportEvent { .. } => RECORD_VIEWPORT_EVENT,
            Self::MaskRegion { .. } => RECORD_MASK_REGION,
            Self::DirtyTileFrame { .. } => RECORD_DIRTY_TILE_FRAME,
            Self::LifecycleEvent { .. } => RECORD_LIFECYCLE_EVENT,
            Self::CustomMarker { .. } => RECORD_CUSTOM_MARKER,
            Self::StringTableAppend { .. } => RECORD_STRING_TABLE_APPEND,
            Self::Unknown { record_type, .. } => *record_type,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RtrpRecord {
    pub delta_ts_ms: u64,
    pub payload: RecordPayload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RtrpChunkHeader {
    pub compression: Compression,
    pub capture_mode: CaptureMode,
    pub has_crc32: bool,
    pub is_final: bool,
    pub has_full_snapshot: bool,
    #[serde(with = "serde_uuid_bytes")]
    pub session_id: [u8; 16],
    #[serde(with = "serde_uuid_bytes")]
    pub window_id: [u8; 16],
    pub chunk_seq: u32,
    pub base_ts_ms: u64,
    pub end_ts_ms: u64,
    pub platform: Platform,
    pub viewport_w: u16,
    pub viewport_h: u16,
    pub density_x100: u16,
    pub orientation: Orientation,
    pub sdk_ver: String,
    #[serde(default, with = "serde_hex_bytes")]
    pub extensions: Vec<u8>,
}

/// Result of O(1) header parsing without touching or decompressing the payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtrpWireHeader {
    pub meta: RtrpChunkHeader,
    pub header_len: u16,
    pub uncompressed_len: u32,
    pub compressed_len: u32,
    pub payload_offset: usize,
    pub total_wire_len: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum RtrpPayload {
    Mobile(Vec<RtrpRecord>),
    WebRrwebNdjson(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RtrpChunk {
    pub header: RtrpChunkHeader,
    pub payload: RtrpPayload,
}

// ============================================================================
// Primitive Wire Encodings: LEB128 (`uvarint`) & ZigZag (`svarint`)
// ============================================================================

/// Encodes `u64` using canonical minimal unsigned LEB128 (1..=10 bytes).
pub fn encode_uvarint(mut val: u64, out: &mut Vec<u8>) {
    loop {
        let mut byte = (val & 0x7F) as u8;
        val >>= 7;
        if val != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if val == 0 {
            break;
        }
    }
}

/// Decodes unsigned LEB128 returning `(value, bytes_consumed)`.
pub fn decode_uvarint(buf: &[u8]) -> Result<(u64, usize), RtrpError> {
    let mut val: u64 = 0;
    for i in 0..MAX_VARINT_LEN {
        if i >= buf.len() {
            return Err(RtrpError::UnexpectedEof);
        }
        let byte = buf[i];
        if i == 9 && byte > 0x01 {
            return Err(RtrpError::VarintOverflow);
        }
        val |= u64::from(byte & 0x7F) << (i * 7);
        if (byte & 0x80) == 0 {
            return Ok((val, i + 1));
        }
    }
    Err(RtrpError::VarintOverflow)
}

/// ZigZag-encodes signed `i64` into unsigned `u64` (`0->0, -1->1, 1->2, -2->3, ...`).
pub fn zigzag_encode(val: i64) -> u64 {
    ((val << 1) ^ (val >> 63)) as u64
}

/// ZigZag-decodes unsigned `u64` back into signed `i64`.
pub fn zigzag_decode(val: u64) -> i64 {
    ((val >> 1) as i64) ^ 0i64.wrapping_sub((val & 1) as i64)
}

/// Encodes signed `i64` via ZigZag + unsigned LEB128.
pub fn encode_svarint(val: i64, out: &mut Vec<u8>) {
    encode_uvarint(zigzag_encode(val), out);
}

/// Decodes ZigZag + unsigned LEB128 returning `(value, bytes_consumed)`.
pub fn decode_svarint(buf: &[u8]) -> Result<(i64, usize), RtrpError> {
    let (u, consumed) = decode_uvarint(buf)?;
    Ok((zigzag_decode(u), consumed))
}

// ============================================================================
// Internal Byte Cursor Helpers
// ============================================================================

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    fn read_u8(&mut self) -> Result<u8, RtrpError> {
        if self.pos >= self.buf.len() {
            return Err(RtrpError::UnexpectedEof);
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn read_u16_le(&mut self) -> Result<u16, RtrpError> {
        let slice = self.read_exact(2)?;
        Ok(u16::from_le_bytes([slice[0], slice[1]]))
    }

    fn read_u32_le(&mut self) -> Result<u32, RtrpError> {
        let slice = self.read_exact(4)?;
        Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
    }

    fn read_exact(&mut self, len: usize) -> Result<&'a [u8], RtrpError> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or(RtrpError::IntegerOutOfRange)?;
        if end > self.buf.len() {
            return Err(RtrpError::UnexpectedEof);
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn read_uvarint_u64(&mut self) -> Result<u64, RtrpError> {
        let (v, used) = decode_uvarint(&self.buf[self.pos..])?;
        self.pos += used;
        Ok(v)
    }

    fn read_uvarint_u32(&mut self) -> Result<u32, RtrpError> {
        let v = self.read_uvarint_u64()?;
        u32::try_from(v).map_err(|_| RtrpError::IntegerOutOfRange)
    }

    fn read_svarint_i64(&mut self) -> Result<i64, RtrpError> {
        let (v, used) = decode_svarint(&self.buf[self.pos..])?;
        self.pos += used;
        Ok(v)
    }

    fn read_svarint_i32(&mut self) -> Result<i32, RtrpError> {
        let v = self.read_svarint_i64()?;
        i32::try_from(v).map_err(|_| RtrpError::IntegerOutOfRange)
    }
}

// ============================================================================
// WireframeNode & Record Binary Codecs
// ============================================================================

fn encode_wireframe_node(node: &WireframeNode, out: &mut Vec<u8>) -> Result<(), RtrpError> {
    if node.masked && node.text.is_some() {
        return Err(RtrpError::PrivacyViolation {
            node_id: node.node_id,
        });
    }
    let flags = node.flags_u16();
    encode_uvarint(u64::from(node.node_id), out);
    encode_uvarint(u64::from(node.parent_id), out);
    out.push(node.kind.to_u8());
    out.extend_from_slice(&flags.to_le_bytes());
    encode_svarint(i64::from(node.x), out);
    encode_svarint(i64::from(node.y), out);
    encode_uvarint(u64::from(node.w), out);
    encode_uvarint(u64::from(node.h), out);

    if let Some(bg) = node.bg_rgba {
        out.extend_from_slice(&bg.to_le_bytes());
    }
    if let Some(fg) = node.fg_rgba {
        out.extend_from_slice(&fg.to_le_bytes());
    }
    if let Some(border) = node.border {
        out.extend_from_slice(&border.rgba.to_le_bytes());
        out.push(border.width_dp);
    }
    if let Some(radius) = node.radius_dp {
        out.push(radius);
    }
    if let Some(opacity) = node.opacity {
        out.push(opacity);
    }
    if let Some(text) = node.text {
        encode_uvarint(u64::from(text.text_sid), out);
        out.push(text.font_sp);
        out.push(text.style);
    }
    if let Some(scroll) = node.scroll {
        encode_svarint(i64::from(scroll.x), out);
        encode_svarint(i64::from(scroll.y), out);
    }
    if let Some(test_id_sid) = node.test_id_sid {
        encode_uvarint(u64::from(test_id_sid), out);
    }
    if let Some(reason) = node.mask_reason {
        out.push(reason.to_u8());
    }
    Ok(())
}

fn decode_wireframe_node(cur: &mut Cursor<'_>) -> Result<WireframeNode, RtrpError> {
    let node_id = cur.read_uvarint_u32()?;
    let parent_id = cur.read_uvarint_u32()?;
    let kind = NodeKind::from_u8(cur.read_u8()?);
    let flags = cur.read_u16_le()?;

    // Enforce hard privacy invariant immediately on flags decode!
    if (flags & NODE_FLAG_MASKED) != 0 && (flags & NODE_FLAG_HAS_TEXT) != 0 {
        return Err(RtrpError::PrivacyViolation { node_id });
    }

    let x = cur.read_svarint_i32()?;
    let y = cur.read_svarint_i32()?;
    let w = cur.read_uvarint_u32()?;
    let h = cur.read_uvarint_u32()?;

    let bg_rgba = if (flags & NODE_FLAG_HAS_BG) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };
    let fg_rgba = if (flags & NODE_FLAG_HAS_FG) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };
    let border = if (flags & NODE_FLAG_HAS_BORDER) != 0 {
        Some(NodeBorder {
            rgba: cur.read_u32_le()?,
            width_dp: cur.read_u8()?,
        })
    } else {
        None
    };
    let radius_dp = if (flags & NODE_FLAG_HAS_RADIUS) != 0 {
        Some(cur.read_u8()?)
    } else {
        None
    };
    let opacity = if (flags & NODE_FLAG_OPACITY_LT_1) != 0 {
        Some(cur.read_u8()?)
    } else {
        None
    };
    let text = if (flags & NODE_FLAG_HAS_TEXT) != 0 {
        Some(NodeText {
            text_sid: cur.read_uvarint_u32()?,
            font_sp: cur.read_u8()?,
            style: cur.read_u8()?,
        })
    } else {
        None
    };
    let scroll = if (flags & NODE_FLAG_HAS_SCROLL) != 0 {
        Some(NodeScroll {
            x: cur.read_svarint_i32()?,
            y: cur.read_svarint_i32()?,
        })
    } else {
        None
    };
    let test_id_sid = if (flags & NODE_FLAG_HAS_TEST_ID) != 0 {
        Some(cur.read_uvarint_u32()?)
    } else {
        None
    };
    let mask_reason = if (flags & NODE_FLAG_HAS_MASK_REASON) != 0 {
        Some(MaskReason::from_u8(cur.read_u8()?))
    } else {
        None
    };

    Ok(WireframeNode {
        node_id,
        parent_id,
        kind,
        visible: (flags & NODE_FLAG_VISIBLE) != 0,
        masked: (flags & NODE_FLAG_MASKED) != 0,
        clipped: (flags & NODE_FLAG_CLIPPED) != 0,
        clickable: (flags & NODE_FLAG_CLICKABLE) != 0,
        focused: (flags & NODE_FLAG_FOCUSED) != 0,
        checked: (flags & NODE_FLAG_CHECKED) != 0,
        disabled: (flags & NODE_FLAG_DISABLED) != 0,
        x,
        y,
        w,
        h,
        bg_rgba,
        fg_rgba,
        border,
        radius_dp,
        opacity,
        text,
        scroll,
        test_id_sid,
        mask_reason,
    })
}

fn encode_node_update(upd: &NodeUpdate, out: &mut Vec<u8>) -> Result<(), RtrpError> {
    upd.validate_consistency()?;
    let mask = upd.changed_mask();
    encode_uvarint(u64::from(upd.node_id), out);
    out.extend_from_slice(&mask.to_le_bytes());

    if let Some(parent_id) = upd.parent_id {
        encode_uvarint(u64::from(parent_id), out);
    }
    if let Some(kind) = upd.kind {
        out.push(kind.to_u8());
    }
    if let Some(flags) = upd.flags {
        out.extend_from_slice(&flags.to_le_bytes());
    }
    if let Some((x, y)) = upd.pos {
        encode_svarint(i64::from(x), out);
        encode_svarint(i64::from(y), out);
    }
    if let Some((w, h)) = upd.size {
        encode_uvarint(u64::from(w), out);
        encode_uvarint(u64::from(h), out);
    }
    if let Some(bg) = upd.bg_rgba {
        out.extend_from_slice(&bg.to_le_bytes());
    }
    if let Some(fg) = upd.fg_rgba {
        out.extend_from_slice(&fg.to_le_bytes());
    }
    if let Some(border) = upd.border {
        out.extend_from_slice(&border.rgba.to_le_bytes());
        out.push(border.width_dp);
    }
    if let Some(radius) = upd.radius_dp {
        out.push(radius);
    }
    if let Some(opacity) = upd.opacity {
        out.push(opacity);
    }
    if let Some(text) = upd.text {
        encode_uvarint(u64::from(text.text_sid), out);
        out.push(text.font_sp);
        out.push(text.style);
    }
    if let Some(scroll) = upd.scroll {
        encode_svarint(i64::from(scroll.x), out);
        encode_svarint(i64::from(scroll.y), out);
    }
    if let Some(test_id_sid) = upd.test_id_sid {
        encode_uvarint(u64::from(test_id_sid), out);
    }
    if let Some(reason) = upd.mask_reason {
        out.push(reason.to_u8());
    }
    Ok(())
}

fn decode_node_update(cur: &mut Cursor<'_>) -> Result<NodeUpdate, RtrpError> {
    let node_id = cur.read_uvarint_u32()?;
    let mask = cur.read_u16_le()?;
    if (mask & CHG_RESERVED_MASK) != 0 {
        return Err(RtrpError::ReservedDeltaMaskBitSet(mask));
    }

    let parent_id = if (mask & CHG_PARENT) != 0 {
        Some(cur.read_uvarint_u32()?)
    } else {
        None
    };
    let kind = if (mask & CHG_KIND) != 0 {
        Some(NodeKind::from_u8(cur.read_u8()?))
    } else {
        None
    };
    let flags = if (mask & CHG_FLAGS) != 0 {
        Some(cur.read_u16_le()?)
    } else {
        None
    };
    let pos = if (mask & CHG_POS) != 0 {
        Some((cur.read_svarint_i32()?, cur.read_svarint_i32()?))
    } else {
        None
    };
    let size = if (mask & CHG_SIZE) != 0 {
        Some((cur.read_uvarint_u32()?, cur.read_uvarint_u32()?))
    } else {
        None
    };
    let bg_rgba = if (mask & CHG_BG) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };
    let fg_rgba = if (mask & CHG_FG) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };
    let border = if (mask & CHG_BORDER) != 0 {
        Some(NodeBorder {
            rgba: cur.read_u32_le()?,
            width_dp: cur.read_u8()?,
        })
    } else {
        None
    };
    let radius_dp = if (mask & CHG_RADIUS) != 0 {
        Some(cur.read_u8()?)
    } else {
        None
    };
    let opacity = if (mask & CHG_OPACITY) != 0 {
        Some(cur.read_u8()?)
    } else {
        None
    };
    let text = if (mask & CHG_TEXT) != 0 {
        Some(NodeText {
            text_sid: cur.read_uvarint_u32()?,
            font_sp: cur.read_u8()?,
            style: cur.read_u8()?,
        })
    } else {
        None
    };
    let scroll = if (mask & CHG_SCROLL) != 0 {
        Some(NodeScroll {
            x: cur.read_svarint_i32()?,
            y: cur.read_svarint_i32()?,
        })
    } else {
        None
    };
    let test_id_sid = if (mask & CHG_TEST_ID) != 0 {
        Some(cur.read_uvarint_u32()?)
    } else {
        None
    };
    let mask_reason = if (mask & CHG_MASK_REASON) != 0 {
        Some(MaskReason::from_u8(cur.read_u8()?))
    } else {
        None
    };

    let upd = NodeUpdate {
        node_id,
        parent_id,
        kind,
        flags,
        pos,
        size,
        bg_rgba,
        fg_rgba,
        border,
        radius_dp,
        opacity,
        text,
        scroll,
        test_id_sid,
        mask_reason,
    };
    upd.validate_consistency()?;
    Ok(upd)
}

fn encode_record_payload(payload: &RecordPayload, out: &mut Vec<u8>) -> Result<(), RtrpError> {
    match payload {
        RecordPayload::SessionMeta {
            os_ver_sid,
            device_model_sid,
            app_ver_sid,
            total_ram_mb,
            device_flags,
            mask_policy,
            clock_skew_hint_ms,
        } => {
            encode_uvarint(u64::from(*os_ver_sid), out);
            encode_uvarint(u64::from(*device_model_sid), out);
            encode_uvarint(u64::from(*app_ver_sid), out);
            encode_uvarint(u64::from(*total_ram_mb), out);
            out.push(*device_flags);
            out.push(*mask_policy);
            encode_svarint(*clock_skew_hint_ms, out);
        }
        RecordPayload::Keyframe { windows } => {
            if windows.len() > MAX_WINDOWS_PER_KEYFRAME {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "windows",
                    count: windows.len(),
                    max: MAX_WINDOWS_PER_KEYFRAME,
                });
            }
            encode_uvarint(windows.len() as u64, out);
            for win in windows {
                if (win.win_flags & WIN_FLAG_SECURE) != 0 && !win.nodes.is_empty() {
                    return Err(RtrpError::PrivacyViolation { node_id: 0 });
                }
                if win.nodes.len() > MAX_NODES_PER_WINDOW {
                    return Err(RtrpError::CollectionLimitExceeded {
                        field: "nodes",
                        count: win.nodes.len(),
                        max: MAX_NODES_PER_WINDOW,
                    });
                }
                encode_uvarint(u64::from(win.win_id), out);
                out.push(win.win_flags);
                encode_svarint(i64::from(win.x), out);
                encode_svarint(i64::from(win.y), out);
                encode_uvarint(u64::from(win.w), out);
                encode_uvarint(u64::from(win.h), out);
                out.push(win.dim_alpha);
                encode_uvarint(win.nodes.len() as u64, out);
                for node in &win.nodes {
                    encode_wireframe_node(node, out)?;
                }
            }
        }
        RecordPayload::DeltaFrame {
            win_id,
            removed_ids,
            added_nodes,
            updated_nodes,
        } => {
            if removed_ids.len() > MAX_NODES_PER_WINDOW {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "removed_ids",
                    count: removed_ids.len(),
                    max: MAX_NODES_PER_WINDOW,
                });
            }
            if added_nodes.len() > MAX_NODES_PER_WINDOW {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "added_nodes",
                    count: added_nodes.len(),
                    max: MAX_NODES_PER_WINDOW,
                });
            }
            if updated_nodes.len() > MAX_NODES_PER_WINDOW {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "updated_nodes",
                    count: updated_nodes.len(),
                    max: MAX_NODES_PER_WINDOW,
                });
            }
            encode_uvarint(u64::from(*win_id), out);
            encode_uvarint(removed_ids.len() as u64, out);
            for &id in removed_ids {
                encode_uvarint(u64::from(id), out);
            }
            encode_uvarint(added_nodes.len() as u64, out);
            for node in added_nodes {
                encode_wireframe_node(node, out)?;
            }
            encode_uvarint(updated_nodes.len() as u64, out);
            for upd in updated_nodes {
                encode_node_update(upd, out)?;
            }
        }
        RecordPayload::TouchEvent {
            phase,
            pointer_id,
            x_dp,
            y_dp,
            swipe,
            target_node_id,
        } => {
            out.push(phase.to_u8());
            out.push(*pointer_id);
            encode_svarint(i64::from(*x_dp), out);
            encode_svarint(i64::from(*y_dp), out);
            match (phase, swipe) {
                (TouchPhase::Swipe, Some(s)) => {
                    encode_svarint(i64::from(s.end_x_dp), out);
                    encode_svarint(i64::from(s.end_y_dp), out);
                    out.push(s.direction.to_u8());
                }
                (TouchPhase::Swipe, None) => return Err(RtrpError::InvalidTouchSwipe),
                (_, Some(_)) => return Err(RtrpError::InvalidTouchSwipe),
                (_, None) => {}
            }
            encode_uvarint(u64::from(*target_node_id), out);
        }
        RecordPayload::ScrollEvent {
            node_id,
            scroll_x,
            scroll_y,
            viewport_h,
            content_h,
        } => {
            encode_uvarint(u64::from(*node_id), out);
            encode_svarint(i64::from(*scroll_x), out);
            encode_svarint(i64::from(*scroll_y), out);
            encode_uvarint(u64::from(*viewport_h), out);
            encode_uvarint(u64::from(*content_h), out);
        }
        RecordPayload::NavigationEvent {
            route_sid,
            prev_route_sid,
            nav_type,
        } => {
            encode_uvarint(u64::from(*route_sid), out);
            encode_uvarint(u64::from(*prev_route_sid), out);
            out.push(nav_type.to_u8());
        }
        RecordPayload::ViewportEvent {
            w_dp,
            h_dp,
            orientation,
            kb_visible,
            kb_h_dp,
            safe_top,
            safe_bottom,
        } => {
            out.extend_from_slice(&w_dp.to_le_bytes());
            out.extend_from_slice(&h_dp.to_le_bytes());
            out.push(orientation.to_u8());
            out.push(u8::from(*kb_visible));
            out.extend_from_slice(&kb_h_dp.to_le_bytes());
            out.push(*safe_top);
            out.push(*safe_bottom);
        }
        RecordPayload::MaskRegion { win_id, boxes } => {
            if boxes.len() > MAX_MASK_REGIONS_PER_RECORD {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "mask_regions",
                    count: boxes.len(),
                    max: MAX_MASK_REGIONS_PER_RECORD,
                });
            }
            encode_uvarint(u64::from(*win_id), out);
            encode_uvarint(boxes.len() as u64, out);
            for b in boxes {
                encode_svarint(i64::from(b.x), out);
                encode_svarint(i64::from(b.y), out);
                encode_uvarint(u64::from(b.w), out);
                encode_uvarint(u64::from(b.h), out);
                out.push(b.reason.to_u8());
            }
        }
        RecordPayload::DirtyTileFrame {
            win_id,
            fmt,
            scale_x100,
            tiles,
        } => {
            if tiles.len() > MAX_TILES_PER_FRAME {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "tiles",
                    count: tiles.len(),
                    max: MAX_TILES_PER_FRAME,
                });
            }
            encode_uvarint(u64::from(*win_id), out);
            out.push(fmt.to_u8());
            out.extend_from_slice(&scale_x100.to_le_bytes());
            encode_uvarint(tiles.len() as u64, out);
            for tile in tiles {
                out.extend_from_slice(&tile.x.to_le_bytes());
                out.extend_from_slice(&tile.y.to_le_bytes());
                out.extend_from_slice(&tile.w.to_le_bytes());
                out.extend_from_slice(&tile.h.to_le_bytes());
                let data_len =
                    u32::try_from(tile.data.len()).map_err(|_| RtrpError::IntegerOutOfRange)?;
                encode_uvarint(u64::from(data_len), out);
                out.extend_from_slice(&tile.data);
            }
        }
        RecordPayload::LifecycleEvent {
            state,
            dropped_count,
        } => {
            out.push(state.to_u8());
            encode_uvarint(u64::from(*dropped_count), out);
        }
        RecordPayload::CustomMarker {
            event_uuid,
            event_name_sid,
        } => {
            out.extend_from_slice(event_uuid);
            encode_uvarint(u64::from(*event_name_sid), out);
        }
        RecordPayload::StringTableAppend { strings } => {
            if strings.len() > MAX_STRINGS_PER_APPEND {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "strings",
                    count: strings.len(),
                    max: MAX_STRINGS_PER_APPEND,
                });
            }
            encode_uvarint(strings.len() as u64, out);
            for s in strings {
                let bytes = s.as_bytes();
                if bytes.len() > MAX_STRING_BYTE_LEN {
                    return Err(RtrpError::CollectionLimitExceeded {
                        field: "string_bytes",
                        count: bytes.len(),
                        max: MAX_STRING_BYTE_LEN,
                    });
                }
                encode_uvarint(bytes.len() as u64, out);
                out.extend_from_slice(bytes);
            }
        }
        RecordPayload::Unknown {
            record_type,
            raw_payload,
        } => {
            if is_known_record_type(*record_type) {
                return Err(RtrpError::InvalidEnumValue {
                    field: "unknown_record_type",
                    value: *record_type,
                });
            }
            out.extend_from_slice(raw_payload);
        }
    }
    Ok(())
}

const fn is_known_record_type(record_type: u8) -> bool {
    matches!(
        record_type,
        RECORD_SESSION_META
            | RECORD_KEYFRAME
            | RECORD_DELTA_FRAME
            | RECORD_TOUCH_EVENT
            | RECORD_SCROLL_EVENT
            | RECORD_NAVIGATION_EVENT
            | RECORD_VIEWPORT_EVENT
            | RECORD_MASK_REGION
            | RECORD_DIRTY_TILE_FRAME
            | RECORD_LIFECYCLE_EVENT
            | RECORD_CUSTOM_MARKER
            | RECORD_STRING_TABLE_APPEND
    )
}

fn decode_record_payload(record_type: u8, slice: &[u8]) -> Result<RecordPayload, RtrpError> {
    let mut cur = Cursor::new(slice);
    let payload = match record_type {
        RECORD_SESSION_META => RecordPayload::SessionMeta {
            os_ver_sid: cur.read_uvarint_u32()?,
            device_model_sid: cur.read_uvarint_u32()?,
            app_ver_sid: cur.read_uvarint_u32()?,
            total_ram_mb: cur.read_uvarint_u32()?,
            device_flags: cur.read_u8()?,
            mask_policy: cur.read_u8()?,
            clock_skew_hint_ms: cur.read_svarint_i64()?,
        },
        RECORD_KEYFRAME => {
            let win_count = cur.read_uvarint_u32()? as usize;
            if win_count > MAX_WINDOWS_PER_KEYFRAME {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "windows",
                    count: win_count,
                    max: MAX_WINDOWS_PER_KEYFRAME,
                });
            }
            let mut windows = Vec::with_capacity(win_count.min(MAX_PREALLOC_CAP));
            for _ in 0..win_count {
                let win_id = cur.read_uvarint_u32()?;
                let win_flags = cur.read_u8()?;
                let x = cur.read_svarint_i32()?;
                let y = cur.read_svarint_i32()?;
                let w = cur.read_uvarint_u32()?;
                let h = cur.read_uvarint_u32()?;
                let dim_alpha = cur.read_u8()?;
                let node_count = cur.read_uvarint_u32()? as usize;
                if (win_flags & WIN_FLAG_SECURE) != 0 && node_count > 0 {
                    return Err(RtrpError::PrivacyViolation { node_id: 0 });
                }
                if node_count > MAX_NODES_PER_WINDOW {
                    return Err(RtrpError::CollectionLimitExceeded {
                        field: "nodes",
                        count: node_count,
                        max: MAX_NODES_PER_WINDOW,
                    });
                }
                let mut nodes = Vec::with_capacity(node_count.min(MAX_PREALLOC_CAP));
                for _ in 0..node_count {
                    nodes.push(decode_wireframe_node(&mut cur)?);
                }
                windows.push(WindowSnapshot {
                    win_id,
                    win_flags,
                    x,
                    y,
                    w,
                    h,
                    dim_alpha,
                    nodes,
                });
            }
            RecordPayload::Keyframe { windows }
        }
        RECORD_DELTA_FRAME => {
            let win_id = cur.read_uvarint_u32()?;
            let removed_count = cur.read_uvarint_u32()? as usize;
            if removed_count > MAX_NODES_PER_WINDOW {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "removed_ids",
                    count: removed_count,
                    max: MAX_NODES_PER_WINDOW,
                });
            }
            let mut removed_ids = Vec::with_capacity(removed_count.min(MAX_PREALLOC_CAP));
            for _ in 0..removed_count {
                removed_ids.push(cur.read_uvarint_u32()?);
            }

            let added_count = cur.read_uvarint_u32()? as usize;
            if added_count > MAX_NODES_PER_WINDOW {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "added_nodes",
                    count: added_count,
                    max: MAX_NODES_PER_WINDOW,
                });
            }
            let mut added_nodes = Vec::with_capacity(added_count.min(MAX_PREALLOC_CAP));
            for _ in 0..added_count {
                added_nodes.push(decode_wireframe_node(&mut cur)?);
            }

            let updated_count = cur.read_uvarint_u32()? as usize;
            if updated_count > MAX_NODES_PER_WINDOW {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "updated_nodes",
                    count: updated_count,
                    max: MAX_NODES_PER_WINDOW,
                });
            }
            let mut updated_nodes = Vec::with_capacity(updated_count.min(MAX_PREALLOC_CAP));
            for _ in 0..updated_count {
                updated_nodes.push(decode_node_update(&mut cur)?);
            }

            RecordPayload::DeltaFrame {
                win_id,
                removed_ids,
                added_nodes,
                updated_nodes,
            }
        }
        RECORD_TOUCH_EVENT => {
            let phase = TouchPhase::from_u8(cur.read_u8()?)?;
            let pointer_id = cur.read_u8()?;
            let x_dp = cur.read_svarint_i32()?;
            let y_dp = cur.read_svarint_i32()?;
            let swipe = if phase == TouchPhase::Swipe {
                let end_x_dp = cur.read_svarint_i32()?;
                let end_y_dp = cur.read_svarint_i32()?;
                let direction = SwipeDirection::from_u8(cur.read_u8()?)?;
                Some(SwipeDetails {
                    end_x_dp,
                    end_y_dp,
                    direction,
                })
            } else {
                None
            };
            let target_node_id = cur.read_uvarint_u32()?;
            RecordPayload::TouchEvent {
                phase,
                pointer_id,
                x_dp,
                y_dp,
                swipe,
                target_node_id,
            }
        }
        RECORD_SCROLL_EVENT => RecordPayload::ScrollEvent {
            node_id: cur.read_uvarint_u32()?,
            scroll_x: cur.read_svarint_i32()?,
            scroll_y: cur.read_svarint_i32()?,
            viewport_h: cur.read_uvarint_u32()?,
            content_h: cur.read_uvarint_u32()?,
        },
        RECORD_NAVIGATION_EVENT => RecordPayload::NavigationEvent {
            route_sid: cur.read_uvarint_u32()?,
            prev_route_sid: cur.read_uvarint_u32()?,
            nav_type: NavType::from_u8(cur.read_u8()?)?,
        },
        RECORD_VIEWPORT_EVENT => {
            let w_dp = cur.read_u16_le()?;
            let h_dp = cur.read_u16_le()?;
            let orientation = Orientation::from_u8(cur.read_u8()?)?;
            let kb_raw = cur.read_u8()?;
            let kb_visible = match kb_raw {
                0 => false,
                1 => true,
                other => {
                    return Err(RtrpError::InvalidEnumValue {
                        field: "kb_visible",
                        value: other,
                    })
                }
            };
            let kb_h_dp = cur.read_u16_le()?;
            let safe_top = cur.read_u8()?;
            let safe_bottom = cur.read_u8()?;
            RecordPayload::ViewportEvent {
                w_dp,
                h_dp,
                orientation,
                kb_visible,
                kb_h_dp,
                safe_top,
                safe_bottom,
            }
        }
        RECORD_MASK_REGION => {
            let win_id = cur.read_uvarint_u32()?;
            let count = cur.read_uvarint_u32()? as usize;
            if count > MAX_MASK_REGIONS_PER_RECORD {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "mask_regions",
                    count,
                    max: MAX_MASK_REGIONS_PER_RECORD,
                });
            }
            let mut boxes = Vec::with_capacity(count.min(MAX_PREALLOC_CAP));
            for _ in 0..count {
                boxes.push(MaskBox {
                    x: cur.read_svarint_i32()?,
                    y: cur.read_svarint_i32()?,
                    w: cur.read_uvarint_u32()?,
                    h: cur.read_uvarint_u32()?,
                    reason: MaskReason::from_u8(cur.read_u8()?),
                });
            }
            RecordPayload::MaskRegion { win_id, boxes }
        }
        RECORD_DIRTY_TILE_FRAME => {
            let win_id = cur.read_uvarint_u32()?;
            let fmt = TileFormat::from_u8(cur.read_u8()?)?;
            let scale_x100 = cur.read_u16_le()?;
            let tile_count = cur.read_uvarint_u32()? as usize;
            if tile_count > MAX_TILES_PER_FRAME {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "tiles",
                    count: tile_count,
                    max: MAX_TILES_PER_FRAME,
                });
            }
            let mut tiles = Vec::with_capacity(tile_count.min(MAX_PREALLOC_CAP));
            for _ in 0..tile_count {
                let x = cur.read_u16_le()?;
                let y = cur.read_u16_le()?;
                let w = cur.read_u16_le()?;
                let h = cur.read_u16_le()?;
                let data_len = cur.read_uvarint_u32()? as usize;
                let data = cur.read_exact(data_len)?.to_vec();
                tiles.push(DirtyTile { x, y, w, h, data });
            }
            RecordPayload::DirtyTileFrame {
                win_id,
                fmt,
                scale_x100,
                tiles,
            }
        }
        RECORD_LIFECYCLE_EVENT => RecordPayload::LifecycleEvent {
            state: LifecycleState::from_u8(cur.read_u8()?)?,
            dropped_count: cur.read_uvarint_u32()?,
        },
        RECORD_CUSTOM_MARKER => {
            let mut event_uuid = [0u8; 16];
            event_uuid.copy_from_slice(cur.read_exact(16)?);
            let event_name_sid = cur.read_uvarint_u32()?;
            RecordPayload::CustomMarker {
                event_uuid,
                event_name_sid,
            }
        }
        RECORD_STRING_TABLE_APPEND => {
            let count = cur.read_uvarint_u32()? as usize;
            if count > MAX_STRINGS_PER_APPEND {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "strings",
                    count,
                    max: MAX_STRINGS_PER_APPEND,
                });
            }
            let mut strings = Vec::with_capacity(count.min(MAX_PREALLOC_CAP));
            for _ in 0..count {
                let byte_len = cur.read_uvarint_u32()? as usize;
                if byte_len > MAX_STRING_BYTE_LEN {
                    return Err(RtrpError::CollectionLimitExceeded {
                        field: "string_bytes",
                        count: byte_len,
                        max: MAX_STRING_BYTE_LEN,
                    });
                }
                let raw = cur.read_exact(byte_len)?;
                let s = std::str::from_utf8(raw).map_err(|_| RtrpError::InvalidUtf8)?;
                strings.push(s.to_owned());
            }
            RecordPayload::StringTableAppend { strings }
        }
        // Unknown record types are forward-compatible and skipped cleanly by payload_len!
        other => {
            return Ok(RecordPayload::Unknown {
                record_type: other,
                raw_payload: slice.to_vec(),
            });
        }
    };

    if cur.remaining() > 0 {
        return Err(RtrpError::TrailingRecordBytes {
            record_type,
            remaining: cur.remaining(),
        });
    }
    Ok(payload)
}

// ============================================================================
// Compression & Streaming Zip-Bomb-Safe Decompression
// ============================================================================

fn compress_bytes(raw: &[u8], codec: Compression) -> Result<Vec<u8>, RtrpError> {
    match codec {
        Compression::None => Ok(raw.to_vec()),
        Compression::Zstd => zstd::bulk::compress(raw, ZSTD_DEFAULT_LEVEL)
            .map_err(|e| RtrpError::CompressionFailed(e.to_string())),
        Compression::DeflateRaw => {
            let mut enc = DeflateEncoder::new(Vec::new(), FlateCompression::default());
            enc.write_all(raw)
                .map_err(|e| RtrpError::CompressionFailed(e.to_string()))?;
            enc.finish()
                .map_err(|e| RtrpError::CompressionFailed(e.to_string()))
        }
        Compression::Gzip => {
            // Deterministic header (mtime=0, os=255) for reproducible cross-platform bytes.
            let mut enc = GzBuilder::new()
                .mtime(0)
                .operating_system(255)
                .write(Vec::new(), FlateCompression::default());
            enc.write_all(raw)
                .map_err(|e| RtrpError::CompressionFailed(e.to_string()))?;
            enc.finish()
                .map_err(|e| RtrpError::CompressionFailed(e.to_string()))
        }
    }
}

const ZSTD_FRAME_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

/// Reads decompressed bytes using a fixed stack buffer, capping `out.capacity()` strictly
/// at `cap` (never doubling `2 MiB -> 4 MiB` on `declared = MAX_UNCOMPRESSED_LEN`) and
/// probing 1 sentinel byte on the stack when `out.len() == cap` to detect zip bombs and
/// force full consumption of frame trailers/CRC checks.
fn read_bounded_strict<R: Read>(
    reader: &mut R,
    cap: usize,
    declared_uncompressed_len: u32,
) -> Result<Vec<u8>, RtrpError> {
    let initial_cap = cap.min(MAX_DECOMPRESS_INITIAL_CAP);
    let mut out = Vec::with_capacity(initial_cap);
    let mut chunk = [0u8; 8192];

    loop {
        let remaining = cap - out.len();
        if remaining == 0 {
            let mut probe = [0u8; 1];
            loop {
                match reader.read(&mut probe) {
                    Ok(0) => return Ok(out),
                    Ok(_) => {
                        return Err(RtrpError::DecompressedOverflow {
                            declared: declared_uncompressed_len,
                            max: MAX_UNCOMPRESSED_LEN,
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(RtrpError::DecompressionFailed(e.to_string())),
                }
            }
        }

        let to_read = chunk.len().min(remaining);
        let n = match reader.read(&mut chunk[..to_read]) {
            Ok(0) => return Ok(out),
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(RtrpError::DecompressionFailed(e.to_string())),
        };

        if out.len() + n > cap {
            return Err(RtrpError::DecompressedOverflow {
                declared: declared_uncompressed_len,
                max: MAX_UNCOMPRESSED_LEN,
            });
        }

        if out.capacity() < out.len() + n {
            let doubled = out
                .capacity()
                .max(MAX_DECOMPRESS_INITIAL_CAP)
                .saturating_mul(2);
            let target = doubled.min(cap).max(out.len() + n);
            out.reserve_exact(target - out.len());
        }
        out.extend_from_slice(&chunk[..n]);
    }
}

fn decompress_bounded(
    compressed: &[u8],
    codec: Compression,
    declared_uncompressed_len: u32,
) -> Result<Vec<u8>, RtrpError> {
    let declared = declared_uncompressed_len as usize;
    let max_cap = MAX_UNCOMPRESSED_LEN as usize;
    let cap = declared.min(max_cap);

    let out = match codec {
        Compression::None => {
            if compressed.len() != declared {
                return Err(RtrpError::LengthMismatch {
                    uncompressed: declared_uncompressed_len,
                    compressed: compressed.len() as u32,
                });
            }
            let mut buf = Vec::with_capacity(compressed.len());
            buf.extend_from_slice(compressed);
            buf
        }
        Compression::DeflateRaw => {
            if compressed.is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "empty deflate stream".into(),
                ));
            }
            let mut dec = DeflateDecoder::new(compressed);
            let buf = read_bounded_strict(&mut dec, cap, declared_uncompressed_len)?;
            if !dec.into_inner().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after deflate stream".into(),
                ));
            }
            buf
        }
        Compression::Gzip => {
            if compressed.is_empty() {
                return Err(RtrpError::DecompressionFailed("empty gzip stream".into()));
            }
            // RFC 1952 multi-member decoder prevents silent smuggling of 2nd-member zip bombs
            // or privacy violations past server-side validation.
            let mut dec = MultiGzDecoder::new(compressed);
            let buf = read_bounded_strict(&mut dec, cap, declared_uncompressed_len)?;
            if !dec.into_inner().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after gzip stream".into(),
                ));
            }
            buf
        }
        Compression::Zstd => {
            if compressed.len() < 4 || compressed[..4] != ZSTD_FRAME_MAGIC {
                return Err(RtrpError::DecompressionFailed(
                    "invalid or non-standard zstd frame header".into(),
                ));
            }
            let mut inner = zstd::stream::read::Decoder::with_buffer(compressed)
                .map_err(|e| RtrpError::DecompressionFailed(e.to_string()))?;
            inner
                .window_log_max(ZSTD_WINDOW_LOG_MAX)
                .map_err(|e| RtrpError::DecompressionFailed(e.to_string()))?;
            let mut inner = inner.single_frame();
            let buf = read_bounded_strict(&mut inner, cap, declared_uncompressed_len)?;
            if !inner.finish().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after zstd frame".into(),
                ));
            }
            buf
        }
    };

    if out.len() > declared || out.len() > max_cap {
        return Err(RtrpError::DecompressedOverflow {
            declared: declared_uncompressed_len,
            max: MAX_UNCOMPRESSED_LEN,
        });
    }
    if out.len() < declared {
        return Err(RtrpError::DecompressedLengthMismatch {
            declared: declared_uncompressed_len,
            actual: out.len(),
        });
    }
    Ok(out)
}

// ============================================================================
// Public Envelope Encode / Decode API
// ============================================================================

/// Encodes logical payload bytes (uncompressed) for either mobile records or web rrweb NDJSON.
pub fn encode_payload_raw(payload: &RtrpPayload) -> Result<Vec<u8>, RtrpError> {
    let mut raw = Vec::new();
    match payload {
        RtrpPayload::Mobile(records) => {
            if records.len() > MAX_RECORDS_PER_CHUNK {
                return Err(RtrpError::CollectionLimitExceeded {
                    field: "records",
                    count: records.len(),
                    max: MAX_RECORDS_PER_CHUNK,
                });
            }
            let mut rec_buf = Vec::new();
            for rec in records {
                rec_buf.clear();
                encode_record_payload(&rec.payload, &mut rec_buf)?;
                let payload_len =
                    u32::try_from(rec_buf.len()).map_err(|_| RtrpError::IntegerOutOfRange)?;
                raw.push(rec.payload.record_type());
                encode_uvarint(rec.delta_ts_ms, &mut raw);
                encode_uvarint(u64::from(payload_len), &mut raw);
                raw.extend_from_slice(&rec_buf);
            }
        }
        RtrpPayload::WebRrwebNdjson(lines) => {
            for line in lines {
                if line.is_empty() || line.contains('\n') || line.contains('\r') {
                    return Err(RtrpError::InvalidNdjson(
                        "NDJSON line must be non-empty without embedded newlines".into(),
                    ));
                }
                let parsed: serde_json::Value = serde_json::from_str(line)
                    .map_err(|e| RtrpError::InvalidNdjson(e.to_string()))?;
                if !parsed.is_object() {
                    return Err(RtrpError::InvalidNdjson(
                        "NDJSON line must be a JSON object".into(),
                    ));
                }
                raw.extend_from_slice(line.as_bytes());
                raw.push(b'\n');
            }
        }
    }
    Ok(raw)
}

fn decode_payload_raw(capture_mode: CaptureMode, raw: &[u8]) -> Result<RtrpPayload, RtrpError> {
    match capture_mode {
        CaptureMode::WebRrwebNdjson => {
            let text = std::str::from_utf8(raw).map_err(|_| RtrpError::InvalidUtf8)?;
            if text.is_empty() {
                return Ok(RtrpPayload::WebRrwebNdjson(Vec::new()));
            }
            let stripped = text.strip_suffix('\n').unwrap_or(text);
            let mut lines = Vec::new();
            for raw_line in stripped.split('\n') {
                let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                if line.is_empty() {
                    return Err(RtrpError::InvalidNdjson("empty NDJSON line".into()));
                }
                let parsed: serde_json::Value = serde_json::from_str(line)
                    .map_err(|e| RtrpError::InvalidNdjson(e.to_string()))?;
                if !parsed.is_object() {
                    return Err(RtrpError::InvalidNdjson(
                        "NDJSON line must be a JSON object".into(),
                    ));
                }
                lines.push(line.to_owned());
            }
            Ok(RtrpPayload::WebRrwebNdjson(lines))
        }
        CaptureMode::MobileWireframe | CaptureMode::MobileWireframeTiles => {
            let mut cur = Cursor::new(raw);
            let mut records = Vec::new();
            while cur.remaining() > 0 {
                if records.len() >= MAX_RECORDS_PER_CHUNK {
                    return Err(RtrpError::CollectionLimitExceeded {
                        field: "records",
                        count: records.len() + 1,
                        max: MAX_RECORDS_PER_CHUNK,
                    });
                }
                let record_type = cur.read_u8()?;
                let delta_ts_ms = cur.read_uvarint_u64()?;
                let payload_len = cur.read_uvarint_u32()? as usize;
                let rec_slice = cur.read_exact(payload_len)?;
                let payload = decode_record_payload(record_type, rec_slice)?;
                records.push(RtrpRecord {
                    delta_ts_ms,
                    payload,
                });
            }
            Ok(RtrpPayload::Mobile(records))
        }
    }
}

/// Encodes a complete [`RtrpChunk`] into canonical `RTRP` v1 wire bytes.
pub fn encode_chunk(chunk: &RtrpChunk) -> Result<Vec<u8>, RtrpError> {
    let header = &chunk.header;
    match (header.capture_mode, &chunk.payload) {
        (CaptureMode::WebRrwebNdjson, RtrpPayload::WebRrwebNdjson(_))
        | (
            CaptureMode::MobileWireframe | CaptureMode::MobileWireframeTiles,
            RtrpPayload::Mobile(_),
        ) => {}
        _ => return Err(RtrpError::PayloadModeMismatch),
    }

    if header.end_ts_ms < header.base_ts_ms {
        return Err(RtrpError::InvalidTimeRange {
            base_ts_ms: header.base_ts_ms,
            end_ts_ms: header.end_ts_ms,
        });
    }
    let sdk_ver_bytes = header.sdk_ver.as_bytes();
    if sdk_ver_bytes.len() > MAX_SDK_VER_LEN {
        return Err(RtrpError::SdkVersionTooLong(sdk_ver_bytes.len()));
    }

    let raw_payload = encode_payload_raw(&chunk.payload)?;
    let uncompressed_len =
        u32::try_from(raw_payload.len()).map_err(|_| RtrpError::UncompressedTooLarge {
            actual: u32::MAX,
            max: MAX_UNCOMPRESSED_LEN,
        })?;
    if uncompressed_len > MAX_UNCOMPRESSED_LEN {
        return Err(RtrpError::UncompressedTooLarge {
            actual: uncompressed_len,
            max: MAX_UNCOMPRESSED_LEN,
        });
    }

    let compressed = compress_bytes(&raw_payload, header.compression)?;
    let compressed_len =
        u32::try_from(compressed.len()).map_err(|_| RtrpError::CompressedTooLarge {
            actual: u32::MAX,
            max: MAX_COMPRESSED_LEN,
        })?;
    if compressed_len > MAX_COMPRESSED_LEN {
        return Err(RtrpError::CompressedTooLarge {
            actual: compressed_len,
            max: MAX_COMPRESSED_LEN,
        });
    }

    encode_envelope_with_compressed(header, uncompressed_len, &compressed)
}

fn encode_envelope_with_compressed(
    header: &RtrpChunkHeader,
    uncompressed_len: u32,
    compressed: &[u8],
) -> Result<Vec<u8>, RtrpError> {
    let sdk_ver_bytes = header.sdk_ver.as_bytes();
    let header_len_usize = RTRP_MIN_HEADER_LEN + sdk_ver_bytes.len() + header.extensions.len();
    let header_len =
        u16::try_from(header_len_usize).map_err(|_| RtrpError::HeaderTooLong(header_len_usize))?;

    let mut flags: u8 =
        (header.compression.to_u8() & 0x03) | ((header.capture_mode.to_u8() & 0x03) << 2);
    if header.has_crc32 {
        flags |= 0x10;
    }
    if header.is_final {
        flags |= 0x20;
    }
    if header.has_full_snapshot {
        flags |= 0x40;
    }

    let trailer_len = if header.has_crc32 { RTRP_CRC32_LEN } else { 0 };
    let total_len = RTRP_PREFIX_LEN
        + RTRP_HEADER_LEN_FIELD_SIZE
        + header_len_usize
        + compressed.len()
        + trailer_len;
    let mut out = Vec::with_capacity(total_len);

    // Prefix (6 bytes)
    out.extend_from_slice(&RTRP_MAGIC);
    out.push(RTRP_VERSION);
    out.push(flags);

    // Header length + header body
    out.extend_from_slice(&header_len.to_le_bytes());
    out.extend_from_slice(&header.session_id);
    out.extend_from_slice(&header.window_id);
    out.extend_from_slice(&header.chunk_seq.to_le_bytes());
    out.extend_from_slice(&header.base_ts_ms.to_le_bytes());
    out.extend_from_slice(&header.end_ts_ms.to_le_bytes());
    out.push(header.platform.to_u8());
    out.extend_from_slice(&header.viewport_w.to_le_bytes());
    out.extend_from_slice(&header.viewport_h.to_le_bytes());
    out.extend_from_slice(&header.density_x100.to_le_bytes());
    out.push(header.orientation.to_u8());
    out.push(sdk_ver_bytes.len() as u8);
    out.extend_from_slice(sdk_ver_bytes);
    out.extend_from_slice(&uncompressed_len.to_le_bytes());
    out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
    out.extend_from_slice(&header.extensions);

    // Payload
    out.extend_from_slice(compressed);

    // Optional IEEE CRC-32 trailer
    if header.has_crc32 {
        let crc = crc32fast::hash(&out);
        out.extend_from_slice(&crc.to_le_bytes());
    }

    Ok(out)
}

/// O(1) header parser enforcing magic, version, flags, field bounds, and zip-bomb length caps
/// without decompressing the payload. Accepts stream buffers where `bytes.len() >= total_wire_len`.
pub fn parse_header(bytes: &[u8]) -> Result<RtrpWireHeader, RtrpError> {
    let min_prefix_and_len = RTRP_PREFIX_LEN + RTRP_HEADER_LEN_FIELD_SIZE;
    if bytes.len() < min_prefix_and_len {
        return Err(RtrpError::Truncated {
            expected: min_prefix_and_len,
            actual: bytes.len(),
        });
    }

    if bytes[0..4] != RTRP_MAGIC {
        return Err(RtrpError::InvalidMagic);
    }
    let version = bytes[4];
    if version != RTRP_VERSION {
        return Err(RtrpError::UnsupportedVersion(version));
    }

    let flags = bytes[5];
    if (flags & 0x80) != 0 {
        return Err(RtrpError::ReservedFlagBitSet(flags));
    }
    let compression = Compression::from_u8(flags & 0x03)?;
    let capture_mode = CaptureMode::from_u8((flags >> 2) & 0x03)?;
    let has_crc32 = (flags & 0x10) != 0;
    let is_final = (flags & 0x20) != 0;
    let has_full_snapshot = (flags & 0x40) != 0;

    let header_len = u16::from_le_bytes([bytes[6], bytes[7]]);
    if usize::from(header_len) < RTRP_MIN_HEADER_LEN {
        return Err(RtrpError::HeaderTooShort {
            actual: header_len,
            min_required: RTRP_MIN_HEADER_LEN as u16,
        });
    }

    let payload_offset = min_prefix_and_len + usize::from(header_len);
    if bytes.len() < payload_offset {
        return Err(RtrpError::Truncated {
            expected: payload_offset,
            actual: bytes.len(),
        });
    }

    let h = &bytes[min_prefix_and_len..payload_offset];
    let mut session_id = [0u8; 16];
    session_id.copy_from_slice(&h[0..16]);
    let mut window_id = [0u8; 16];
    window_id.copy_from_slice(&h[16..32]);
    let chunk_seq = u32::from_le_bytes([h[32], h[33], h[34], h[35]]);
    let base_ts_ms = u64::from_le_bytes([h[36], h[37], h[38], h[39], h[40], h[41], h[42], h[43]]);
    let end_ts_ms = u64::from_le_bytes([h[44], h[45], h[46], h[47], h[48], h[49], h[50], h[51]]);
    if end_ts_ms < base_ts_ms {
        return Err(RtrpError::InvalidTimeRange {
            base_ts_ms,
            end_ts_ms,
        });
    }
    let platform = Platform::from_u8(h[52])?;
    let viewport_w = u16::from_le_bytes([h[53], h[54]]);
    let viewport_h = u16::from_le_bytes([h[55], h[56]]);
    let density_x100 = u16::from_le_bytes([h[57], h[58]]);
    let orientation = Orientation::from_u8(h[59])?;
    let sdk_ver_len = usize::from(h[60]);
    if sdk_ver_len > MAX_SDK_VER_LEN {
        return Err(RtrpError::SdkVersionTooLong(sdk_ver_len));
    }

    let min_required = RTRP_MIN_HEADER_LEN + sdk_ver_len;
    if usize::from(header_len) < min_required {
        return Err(RtrpError::HeaderTooShort {
            actual: header_len,
            min_required: min_required as u16,
        });
    }

    let sdk_ver_end = 61 + sdk_ver_len;
    let sdk_ver = std::str::from_utf8(&h[61..sdk_ver_end])
        .map_err(|_| RtrpError::InvalidUtf8)?
        .to_owned();

    let uncompressed_len = u32::from_le_bytes([
        h[sdk_ver_end],
        h[sdk_ver_end + 1],
        h[sdk_ver_end + 2],
        h[sdk_ver_end + 3],
    ]);
    let compressed_len = u32::from_le_bytes([
        h[sdk_ver_end + 4],
        h[sdk_ver_end + 5],
        h[sdk_ver_end + 6],
        h[sdk_ver_end + 7],
    ]);

    // Check hard caps in O(1) BEFORE payload length / truncation checks!
    if uncompressed_len > MAX_UNCOMPRESSED_LEN {
        return Err(RtrpError::UncompressedTooLarge {
            actual: uncompressed_len,
            max: MAX_UNCOMPRESSED_LEN,
        });
    }
    if compressed_len > MAX_COMPRESSED_LEN {
        return Err(RtrpError::CompressedTooLarge {
            actual: compressed_len,
            max: MAX_COMPRESSED_LEN,
        });
    }
    if compression == Compression::None && compressed_len != uncompressed_len {
        return Err(RtrpError::LengthMismatch {
            uncompressed: uncompressed_len,
            compressed: compressed_len,
        });
    }

    let extensions = h[sdk_ver_end + 8..].to_vec();

    let payload_end = payload_offset
        .checked_add(compressed_len as usize)
        .ok_or(RtrpError::IntegerOutOfRange)?;
    let trailer_len = if has_crc32 { RTRP_CRC32_LEN } else { 0 };
    let total_wire_len = payload_end
        .checked_add(trailer_len)
        .ok_or(RtrpError::IntegerOutOfRange)?;

    if bytes.len() < total_wire_len {
        return Err(RtrpError::Truncated {
            expected: total_wire_len,
            actual: bytes.len(),
        });
    }

    Ok(RtrpWireHeader {
        meta: RtrpChunkHeader {
            compression,
            capture_mode,
            has_crc32,
            is_final,
            has_full_snapshot,
            session_id,
            window_id,
            chunk_seq,
            base_ts_ms,
            end_ts_ms,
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
    })
}

fn verify_crc(bytes: &[u8], wire_header: &RtrpWireHeader) -> Result<(), RtrpError> {
    if wire_header.meta.has_crc32 {
        let payload_end = wire_header.payload_offset + wire_header.compressed_len as usize;
        let expected = u32::from_le_bytes([
            bytes[payload_end],
            bytes[payload_end + 1],
            bytes[payload_end + 2],
            bytes[payload_end + 3],
        ]);
        let actual = crc32fast::hash(&bytes[..payload_end]);
        if actual != expected {
            return Err(RtrpError::CrcMismatch { expected, actual });
        }
    }
    Ok(())
}

/// O(1) ingest validation verifying exact frame bounds, header caps, and optional IEEE CRC-32
/// without decompressing the payload.
pub fn validate_header_and_crc(bytes: &[u8]) -> Result<RtrpWireHeader, RtrpError> {
    let wh = parse_header(bytes)?;
    if bytes.len() > wh.total_wire_len {
        return Err(RtrpError::TrailingBytes {
            expected: wh.total_wire_len,
            actual: bytes.len(),
        });
    }
    verify_crc(bytes, &wh)?;
    Ok(wh)
}

/// Decodes a single exact `RTRP` v1 chunk, returning parsed wire header, logical chunk,
/// and exact decompressed raw payload bytes.
pub fn decode_chunk_detailed(
    bytes: &[u8],
) -> Result<(RtrpWireHeader, RtrpChunk, Vec<u8>), RtrpError> {
    let wh = validate_header_and_crc(bytes)?;
    let payload_end = wh.payload_offset + wh.compressed_len as usize;
    let compressed = &bytes[wh.payload_offset..payload_end];
    let raw = decompress_bounded(compressed, wh.meta.compression, wh.uncompressed_len)?;
    let payload = decode_payload_raw(wh.meta.capture_mode, &raw)?;
    let chunk = RtrpChunk {
        header: wh.meta.clone(),
        payload,
    };
    Ok((wh, chunk, raw))
}

/// Decodes a single exact `RTRP` v1 chunk (rejecting trailing bytes).
pub fn decode_chunk(bytes: &[u8]) -> Result<RtrpChunk, RtrpError> {
    let (_, chunk, _) = decode_chunk_detailed(bytes)?;
    Ok(chunk)
}

/// Decodes the first `RTRP` v1 chunk from a stream buffer, returning `(chunk, bytes_consumed)`.
pub fn decode_chunk_prefix(bytes: &[u8]) -> Result<(RtrpChunk, usize), RtrpError> {
    let wh = parse_header(bytes)?;
    let slice = &bytes[..wh.total_wire_len];
    verify_crc(slice, &wh)?;
    let payload_end = wh.payload_offset + wh.compressed_len as usize;
    let compressed = &slice[wh.payload_offset..payload_end];
    let raw = decompress_bounded(compressed, wh.meta.compression, wh.uncompressed_len)?;
    let payload = decode_payload_raw(wh.meta.capture_mode, &raw)?;
    Ok((
        RtrpChunk {
            header: wh.meta,
            payload,
        },
        wh.total_wire_len,
    ))
}

/// Decodes zero or more back-to-back concatenated `RTRP` v1 chunks.
pub fn decode_stream(bytes: &[u8]) -> Result<Vec<RtrpChunk>, RtrpError> {
    let mut chunks = Vec::new();
    let mut offset = 0;
    while offset < bytes.len() {
        let (chunk, consumed) = decode_chunk_prefix(&bytes[offset..])?;
        chunks.push(chunk);
        offset += consumed;
    }
    Ok(chunks)
}

/// Re-encodes a validated `RTRP` v1 chunk using a target compression codec (e.g., `DeflateRaw -> Zstd`
/// during `.rpack` compaction) while preserving header metadata, extensions, and exact payload bytes.
pub fn transcode_compression(bytes: &[u8], target: Compression) -> Result<Vec<u8>, RtrpError> {
    let (wh, _chunk, raw) = decode_chunk_detailed(bytes)?;
    if wh.meta.compression == target {
        return Ok(bytes.to_vec());
    }
    let mut new_header = wh.meta;
    new_header.compression = target;
    let compressed = compress_bytes(&raw, target)?;
    if compressed.len() > MAX_COMPRESSED_LEN as usize {
        return Err(RtrpError::CompressedTooLarge {
            actual: compressed.len() as u32,
            max: MAX_COMPRESSED_LEN,
        });
    }
    encode_envelope_with_compressed(&new_header, wh.uncompressed_len, &compressed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_header(compression: Compression, capture_mode: CaptureMode) -> RtrpChunkHeader {
        RtrpChunkHeader {
            compression,
            capture_mode,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: true,
            session_id: [1u8; 16],
            window_id: [0u8; 16],
            chunk_seq: 0,
            base_ts_ms: 1_766_289_600_000,
            end_ts_ms: 1_766_289_605_000,
            platform: Platform::ReactNativeAndroid,
            viewport_w: 390,
            viewport_h: 844,
            density_x100: 300,
            orientation: Orientation::Portrait,
            sdk_ver: "0.1.0".into(),
            extensions: Vec::new(),
        }
    }

    #[test]
    fn uvarint_and_svarint_boundaries_roundtrip() {
        for v in [0u64, 1, 127, 128, 16_383, 16_384, u32::MAX as u64, u64::MAX] {
            let mut buf = Vec::new();
            encode_uvarint(v, &mut buf);
            assert!((1..=10).contains(&buf.len()));
            assert_eq!(decode_uvarint(&buf), Ok((v, buf.len())));
        }
        for s in [i64::MIN, -1_000_000, -2, -1, 0, 1, 2, 1_000_000, i64::MAX] {
            let mut buf = Vec::new();
            encode_svarint(s, &mut buf);
            assert_eq!(decode_svarint(&buf), Ok((s, buf.len())));
        }
        // 10th byte overflow
        let overflow = [0xFFu8, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x02];
        assert_eq!(decode_uvarint(&overflow), Err(RtrpError::VarintOverflow));
    }

    #[test]
    fn minimal_empty_chunk_is_exact_86_bytes() {
        let mut hdr = sample_header(Compression::None, CaptureMode::MobileWireframe);
        hdr.has_full_snapshot = false;
        hdr.end_ts_ms = hdr.base_ts_ms;
        let chunk = RtrpChunk {
            header: hdr,
            payload: RtrpPayload::Mobile(Vec::new()),
        };
        let wire = encode_chunk(&chunk).unwrap();
        // 6 prefix + 2 header_len + (69 + 5) header + 0 payload + 4 crc = 86 bytes
        assert_eq!(wire.len(), 86);
        assert_eq!(decode_chunk(&wire).unwrap(), chunk);
    }

    #[test]
    fn privacy_invariant_blocks_masked_with_text_and_secure_window_nodes() {
        let bad_node = WireframeNode {
            node_id: 7,
            parent_id: 0,
            kind: NodeKind::Input,
            visible: true,
            masked: true,
            clipped: false,
            clickable: true,
            focused: true,
            checked: false,
            disabled: false,
            x: 10,
            y: 20,
            w: 100,
            h: 40,
            bg_rgba: None,
            fg_rgba: None,
            border: None,
            radius_dp: None,
            opacity: None,
            text: Some(NodeText {
                text_sid: 1,
                font_sp: 14,
                style: 0,
            }),
            scroll: None,
            test_id_sid: None,
            mask_reason: Some(MaskReason::PasswordInput),
        };
        let chunk = RtrpChunk {
            header: sample_header(Compression::None, CaptureMode::MobileWireframe),
            payload: RtrpPayload::Mobile(vec![RtrpRecord {
                delta_ts_ms: 0,
                payload: RecordPayload::Keyframe {
                    windows: vec![WindowSnapshot {
                        win_id: 1,
                        win_flags: 0,
                        x: 0,
                        y: 0,
                        w: 390,
                        h: 844,
                        dim_alpha: 0,
                        nodes: vec![bad_node],
                    }],
                },
            }]),
        };
        assert_eq!(
            encode_chunk(&chunk),
            Err(RtrpError::PrivacyViolation { node_id: 7 })
        );
    }

    #[test]
    fn gzip_multimember_zip_bomb_privacy_bypass_and_valid_two_member() {
        let line1 = br#"{"type":4,"data":{"href":"https://ok.test"},"timestamp":1766289600000}
"#;
        let line2 = br#"{"type":3,"data":{"source":2,"x":10,"y":20},"timestamp":1766289600500}
"#;

        // 1A. Gzip multi-member 10 MiB zip-bomb smuggling MUST fail with DecompressedOverflow
        let mut smuggled = compress_bytes(line1, Compression::Gzip).unwrap();
        let bomb_10m = compress_bytes(&vec![0u8; 10 * 1024 * 1024], Compression::Gzip).unwrap();
        smuggled.extend_from_slice(&bomb_10m);
        let hdr_web = sample_header(Compression::Gzip, CaptureMode::WebRrwebNdjson);
        let wire_bomb =
            encode_envelope_with_compressed(&hdr_web, line1.len() as u32, &smuggled).unwrap();
        assert!(matches!(
            decode_chunk(&wire_bomb),
            Err(RtrpError::DecompressedOverflow { .. })
        ));

        // 1B. Gzip multi-member mobile privacy bypass MUST fail
        let mut bad_kf_payload = Vec::new();
        let mut kf_body = Vec::new();
        encode_uvarint(1, &mut kf_body);
        encode_uvarint(1, &mut kf_body);
        kf_body.push(0);
        encode_svarint(0, &mut kf_body);
        encode_svarint(0, &mut kf_body);
        encode_uvarint(390, &mut kf_body);
        encode_uvarint(844, &mut kf_body);
        kf_body.push(0);
        encode_uvarint(1, &mut kf_body);
        encode_uvarint(99, &mut kf_body);
        encode_uvarint(0, &mut kf_body);
        kf_body.push(NodeKind::Input.to_u8());
        kf_body.extend_from_slice(
            &(NODE_FLAG_VISIBLE | NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT).to_le_bytes(),
        );
        encode_svarint(0, &mut kf_body);
        encode_svarint(0, &mut kf_body);
        encode_uvarint(100, &mut kf_body);
        encode_uvarint(40, &mut kf_body);
        encode_uvarint(1, &mut kf_body);
        kf_body.push(14);
        kf_body.push(0);
        bad_kf_payload.push(RECORD_KEYFRAME);
        encode_uvarint(0, &mut bad_kf_payload);
        encode_uvarint(kf_body.len() as u64, &mut bad_kf_payload);
        bad_kf_payload.extend_from_slice(&kf_body);

        let mut priv_smuggle = compress_bytes(&[], Compression::Gzip).unwrap();
        priv_smuggle
            .extend_from_slice(&compress_bytes(&bad_kf_payload, Compression::Gzip).unwrap());
        let hdr_mob = sample_header(Compression::Gzip, CaptureMode::MobileWireframe);
        let wire_priv_zero = encode_envelope_with_compressed(&hdr_mob, 0, &priv_smuggle).unwrap();
        assert!(matches!(
            decode_chunk(&wire_priv_zero),
            Err(RtrpError::DecompressedOverflow { .. })
        ));
        let wire_priv_exact =
            encode_envelope_with_compressed(&hdr_mob, bad_kf_payload.len() as u32, &priv_smuggle)
                .unwrap();
        assert_eq!(
            decode_chunk(&wire_priv_exact),
            Err(RtrpError::PrivacyViolation { node_id: 99 })
        );

        // 1C. Legitimate RFC 1952 2-member gzip stream decodes both members cleanly
        let mut two_member = compress_bytes(line1, Compression::Gzip).unwrap();
        two_member.extend_from_slice(&compress_bytes(line2, Compression::Gzip).unwrap());
        let wire_ok = encode_envelope_with_compressed(
            &hdr_web,
            (line1.len() + line2.len()) as u32,
            &two_member,
        )
        .unwrap();
        let decoded = decode_chunk(&wire_ok).unwrap();
        match decoded.payload {
            RtrpPayload::WebRrwebNdjson(lines) => assert_eq!(lines.len(), 2),
            other => panic!("expected WebRrwebNdjson, got {other:?}"),
        }
    }

    #[test]
    fn trailing_bytes_and_smuggled_frames_rejected_for_deflate_gzip_and_zstd() {
        let line1 = br#"{"type":4,"data":{"href":"https://ok.test"},"timestamp":1766289600000}
"#;

        // 1. DeflateRaw + trailing ASCII garbage
        let mut def_garbage = compress_bytes(line1, Compression::DeflateRaw).unwrap();
        def_garbage.extend_from_slice(b"ARBITRARY_TRAILING_GARBAGE_IN_DEFLATE_RAW");
        let hdr_def = sample_header(Compression::DeflateRaw, CaptureMode::WebRrwebNdjson);
        let wire_def_g =
            encode_envelope_with_compressed(&hdr_def, line1.len() as u32, &def_garbage).unwrap();
        assert!(matches!(
            decode_chunk(&wire_def_g),
            Err(RtrpError::DecompressionFailed(_))
        ));

        // 2. DeflateRaw + trailing 10 MiB deflate stream
        let mut def_bomb2 = compress_bytes(line1, Compression::DeflateRaw).unwrap();
        def_bomb2.extend_from_slice(
            &compress_bytes(&vec![0u8; 10 * 1024 * 1024], Compression::DeflateRaw).unwrap(),
        );
        let wire_def_b2 =
            encode_envelope_with_compressed(&hdr_def, line1.len() as u32, &def_bomb2).unwrap();
        assert!(matches!(
            decode_chunk(&wire_def_b2),
            Err(RtrpError::DecompressionFailed(_))
        ));

        // 3. Gzip + trailing non-gzip garbage
        let mut gz_garbage = compress_bytes(line1, Compression::Gzip).unwrap();
        gz_garbage.extend_from_slice(b"ARBITRARY_TRAILING_GARBAGE_BYTES_NOT_EVEN_GZIP");
        let hdr_gz = sample_header(Compression::Gzip, CaptureMode::WebRrwebNdjson);
        let wire_gz_g =
            encode_envelope_with_compressed(&hdr_gz, line1.len() as u32, &gz_garbage).unwrap();
        assert!(matches!(
            decode_chunk(&wire_gz_g),
            Err(RtrpError::DecompressionFailed(_))
        ));

        // 4. Zstd + trailing 0xDEADBEEF
        let zstd_valid = compress_bytes(line1, Compression::Zstd).unwrap();
        let hdr_zstd = sample_header(Compression::Zstd, CaptureMode::WebRrwebNdjson);
        let mut zstd_garbage = zstd_valid.clone();
        zstd_garbage.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);
        let wire_zstd_g =
            encode_envelope_with_compressed(&hdr_zstd, line1.len() as u32, &zstd_garbage).unwrap();
        assert!(matches!(
            decode_chunk(&wire_zstd_g),
            Err(RtrpError::DecompressionFailed(_))
        ));

        // 5. Zstd + trailing 4 KiB RFC 8878 skippable frame (magic 0x184D2A50 LE)
        let mut skip_frame = Vec::with_capacity(8 + 4096);
        skip_frame.extend_from_slice(&0x184D_2A50u32.to_le_bytes());
        skip_frame.extend_from_slice(&4096u32.to_le_bytes());
        skip_frame.extend(std::iter::repeat_n(0xAAu8, 4096));

        let mut zstd_trailing_skip = zstd_valid.clone();
        zstd_trailing_skip.extend_from_slice(&skip_frame);
        let wire_zstd_ts =
            encode_envelope_with_compressed(&hdr_zstd, line1.len() as u32, &zstd_trailing_skip)
                .unwrap();
        assert!(matches!(
            decode_chunk(&wire_zstd_ts),
            Err(RtrpError::DecompressionFailed(_))
        ));

        // 6. Zstd + leading RFC 8878 skippable frame
        let mut zstd_leading_skip = skip_frame;
        zstd_leading_skip.extend_from_slice(&zstd_valid);
        let wire_zstd_ls =
            encode_envelope_with_compressed(&hdr_zstd, line1.len() as u32, &zstd_leading_skip)
                .unwrap();
        assert!(matches!(
            decode_chunk(&wire_zstd_ls),
            Err(RtrpError::DecompressionFailed(_))
        ));

        // 7. Zstd + trailing empty frame & trailing 2nd bomb frame
        let mut zstd_trailing_empty = zstd_valid.clone();
        zstd_trailing_empty.extend_from_slice(&compress_bytes(&[], Compression::Zstd).unwrap());
        let wire_zstd_te =
            encode_envelope_with_compressed(&hdr_zstd, line1.len() as u32, &zstd_trailing_empty)
                .unwrap();
        assert!(matches!(
            decode_chunk(&wire_zstd_te),
            Err(RtrpError::DecompressionFailed(_))
        ));

        let mut zstd_bomb2 = zstd_valid;
        let mut enc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
        enc.window_log(20).unwrap();
        enc.write_all(&vec![0u8; 2 * 1024 * 1024]).unwrap();
        let bomb_frame = enc.finish().unwrap();
        zstd_bomb2.extend_from_slice(&bomb_frame);
        let wire_zstd_b2 =
            encode_envelope_with_compressed(&hdr_zstd, line1.len() as u32, &zstd_bomb2).unwrap();
        assert!(decode_chunk(&wire_zstd_b2).is_err());

        // 8. Empty compressed stream rejected for all compressed codecs
        for codec in [
            Compression::DeflateRaw,
            Compression::Gzip,
            Compression::Zstd,
        ] {
            assert!(matches!(
                decompress_bounded(&[], codec, 0),
                Err(RtrpError::DecompressionFailed(_))
            ));
        }
    }

    #[test]
    fn decompress_bounded_never_exceeds_cap_capacity() {
        // Exact MAX_UNCOMPRESSED_LEN (2 MiB) valid payload across all 3 compressed codecs:
        // `out.capacity()` MUST remain strictly <= 2_097_152 (never doubling to 4 MiB!).
        let exact_2m = vec![0x42u8; MAX_UNCOMPRESSED_LEN as usize];
        for codec in [
            Compression::DeflateRaw,
            Compression::Gzip,
            Compression::Zstd,
        ] {
            let compressed = compress_bytes(&exact_2m, codec).unwrap();
            let out = decompress_bounded(&compressed, codec, MAX_UNCOMPRESSED_LEN).unwrap();
            assert_eq!(out.len(), MAX_UNCOMPRESSED_LEN as usize);
            assert!(
                out.capacity() <= MAX_UNCOMPRESSED_LEN as usize,
                "codec={codec:?} capacity={} exceeded cap={MAX_UNCOMPRESSED_LEN}",
                out.capacity()
            );
        }

        // Exact cap zip bomb (2 MiB + 1 byte) MUST fail with DecompressedOverflow
        let over_2m = vec![0x42u8; MAX_UNCOMPRESSED_LEN as usize + 1];
        for codec in [
            Compression::DeflateRaw,
            Compression::Gzip,
            Compression::Zstd,
        ] {
            let compressed = compress_bytes(&over_2m, codec).unwrap();
            let err = decompress_bounded(&compressed, codec, MAX_UNCOMPRESSED_LEN).unwrap_err();
            assert!(
                matches!(err, RtrpError::DecompressedOverflow { .. }),
                "codec={codec:?} got {err:?}"
            );
        }
    }

    #[test]
    fn node_update_validate_consistency_checks_all_9_optional_flags_and_unknown_rejects_known_tags()
    {
        let base_flags = NODE_FLAG_VISIBLE;
        let cases: Vec<NodeUpdate> = vec![
            NodeUpdate {
                node_id: 1,
                flags: Some(base_flags),
                bg_rgba: Some(0xFF00_00FF),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 2,
                flags: Some(base_flags),
                fg_rgba: Some(0x00FF_00FF),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 3,
                flags: Some(base_flags),
                border: Some(NodeBorder {
                    rgba: 0x0000_FFFF,
                    width_dp: 1,
                }),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 4,
                flags: Some(base_flags),
                radius_dp: Some(8),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 5,
                flags: Some(base_flags),
                opacity: Some(128),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 6,
                flags: Some(base_flags),
                text: Some(NodeText {
                    text_sid: 1,
                    font_sp: 14,
                    style: 0,
                }),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 7,
                flags: Some(base_flags),
                scroll: Some(NodeScroll { x: 0, y: 10 }),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 8,
                flags: Some(base_flags),
                test_id_sid: Some(3),
                ..Default::default()
            },
            NodeUpdate {
                node_id: 9,
                flags: Some(base_flags),
                mask_reason: Some(MaskReason::ExplicitMask),
                ..Default::default()
            },
        ];

        for upd in cases {
            let nid = upd.node_id;
            let chunk = RtrpChunk {
                header: sample_header(Compression::None, CaptureMode::MobileWireframe),
                payload: RtrpPayload::Mobile(vec![RtrpRecord {
                    delta_ts_ms: 0,
                    payload: RecordPayload::DeltaFrame {
                        win_id: 1,
                        removed_ids: vec![],
                        added_nodes: vec![],
                        updated_nodes: vec![upd],
                    },
                }]),
            };
            assert_eq!(
                encode_chunk(&chunk),
                Err(RtrpError::InconsistentDeltaFlags { node_id: nid })
            );
        }

        // PrivacyViolation MUST take precedence over InconsistentDeltaFlags when masked=1 & text=Some
        let masked_with_text = NodeUpdate {
            node_id: 55,
            flags: Some(NODE_FLAG_VISIBLE | NODE_FLAG_MASKED),
            text: Some(NodeText {
                text_sid: 1,
                font_sp: 14,
                style: 0,
            }),
            ..Default::default()
        };
        assert_eq!(
            masked_with_text.validate_consistency(),
            Err(RtrpError::PrivacyViolation { node_id: 55 })
        );

        // RecordPayload::Unknown MUST reject all 12 known record tags on encode
        for known_tag in [
            RECORD_SESSION_META,
            RECORD_KEYFRAME,
            RECORD_DELTA_FRAME,
            RECORD_TOUCH_EVENT,
            RECORD_SCROLL_EVENT,
            RECORD_NAVIGATION_EVENT,
            RECORD_VIEWPORT_EVENT,
            RECORD_MASK_REGION,
            RECORD_DIRTY_TILE_FRAME,
            RECORD_LIFECYCLE_EVENT,
            RECORD_CUSTOM_MARKER,
            RECORD_STRING_TABLE_APPEND,
        ] {
            let bad_unknown = RtrpChunk {
                header: sample_header(Compression::None, CaptureMode::MobileWireframe),
                payload: RtrpPayload::Mobile(vec![RtrpRecord {
                    delta_ts_ms: 0,
                    payload: RecordPayload::Unknown {
                        record_type: known_tag,
                        raw_payload: vec![0x01, 0x02],
                    },
                }]),
            };
            assert_eq!(
                encode_chunk(&bad_unknown),
                Err(RtrpError::InvalidEnumValue {
                    field: "unknown_record_type",
                    value: known_tag,
                })
            );
        }
    }
}
