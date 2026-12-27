//! Deterministic generator for canonical cross-language `RTRP` v1 golden vectors
//! under `spec/rtrp-vectors/`.
//!
//! Run with: `cargo run -p ratata-core --example gen_rtrp_vectors`

use flate2::write::DeflateEncoder;
use flate2::{Compression as FlateCompression, GzBuilder};
use ratata_core::rtrp::{
    decode_chunk, decode_chunk_detailed, encode_chunk, encode_svarint, encode_uvarint, CaptureMode,
    Compression, DirtyTile, LifecycleState, MaskBox, MaskReason, NavType, NodeBorder, NodeKind,
    NodeScroll, NodeText, NodeUpdate, Orientation, Platform, RecordPayload, RtrpChunk,
    RtrpChunkHeader, RtrpPayload, RtrpRecord, SwipeDetails, SwipeDirection, TileFormat, TouchPhase,
    WindowSnapshot, WireframeNode, CHG_FLAGS, CHG_SCROLL, DEVICE_FLAG_LOW_RAM,
    DEVICE_FLAG_POWER_SAVE, MASK_POLICY_ALL_TEXT_INPUTS, MASK_POLICY_PII_SCRUBBER,
    MAX_COMPRESSED_LEN, MAX_UNCOMPRESSED_LEN, NODE_FLAG_CLICKABLE, NODE_FLAG_HAS_BG,
    NODE_FLAG_HAS_SCROLL, NODE_FLAG_HAS_TEXT, NODE_FLAG_MASKED, NODE_FLAG_OPACITY_LT_1,
    NODE_FLAG_VISIBLE, RECORD_DELTA_FRAME, RECORD_KEYFRAME, RECORD_STRING_TABLE_APPEND, RTRP_MAGIC,
    RTRP_MIN_HEADER_LEN, RTRP_VERSION, WIN_FLAG_DIALOG, WIN_FLAG_FOCUSED,
    WIN_FLAG_HAS_DIM_BACKDROP, WIN_FLAG_SECURE, ZSTD_DEFAULT_LEVEL,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Serialize)]
struct Manifest {
    spec_version: u8,
    protocol: String,
    valid: Vec<ValidVectorEntry>,
    invalid: Vec<InvalidVectorEntry>,
}

#[derive(Serialize)]
struct ValidVectorEntry {
    name: String,
    file: String,
    expected_json: String,
    description: String,
    file_bytes: usize,
    file_sha256: String,
    uncompressed_len: u32,
    compressed_len: u32,
    uncompressed_payload_sha256: String,
    compression: Compression,
    capture_mode: CaptureMode,
    has_crc32: bool,
    deterministic_wire_bytes: bool,
}

#[derive(Serialize)]
struct InvalidVectorEntry {
    name: String,
    file: String,
    description: String,
    file_bytes: usize,
    file_sha256: String,
    expected_error: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn uuid_bytes(s: &str) -> [u8; 16] {
    *Uuid::parse_str(s).expect("valid constant UUID").as_bytes()
}

struct RawFrameSpec<'a> {
    magic: [u8; 4],
    version: u8,
    flags: u8,
    session_id: [u8; 16],
    window_id: [u8; 16],
    chunk_seq: u32,
    base_ts_ms: u64,
    end_ts_ms: u64,
    platform: u8,
    sdk_ver: &'a str,
    uncompressed_len: u32,
    compressed_len: u32,
    payload: &'a [u8],
    append_crc: bool,
}

impl<'a> RawFrameSpec<'a> {
    fn base(session_id: [u8; 16], ts: u64) -> Self {
        Self {
            magic: RTRP_MAGIC,
            version: RTRP_VERSION,
            flags: 0x10,
            session_id,
            window_id: [0u8; 16],
            chunk_seq: 0,
            base_ts_ms: ts,
            end_ts_ms: ts,
            platform: 1,
            sdk_ver: "0.1.0",
            uncompressed_len: 0,
            compressed_len: 0,
            payload: &[],
            append_crc: true,
        }
    }

    fn build(&self) -> Vec<u8> {
        let sdk_bytes = self.sdk_ver.as_bytes();
        let header_len = (RTRP_MIN_HEADER_LEN + sdk_bytes.len()) as u16;
        let mut out = Vec::new();
        out.extend_from_slice(&self.magic);
        out.push(self.version);
        out.push(self.flags);
        out.extend_from_slice(&header_len.to_le_bytes());
        out.extend_from_slice(&self.session_id);
        out.extend_from_slice(&self.window_id);
        out.extend_from_slice(&self.chunk_seq.to_le_bytes());
        out.extend_from_slice(&self.base_ts_ms.to_le_bytes());
        out.extend_from_slice(&self.end_ts_ms.to_le_bytes());
        out.push(self.platform);
        out.extend_from_slice(&390u16.to_le_bytes()); // viewport_w
        out.extend_from_slice(&844u16.to_le_bytes()); // viewport_h
        out.extend_from_slice(&300u16.to_le_bytes()); // density_x100
        out.push(0); // orientation = Portrait
        out.push(sdk_bytes.len() as u8);
        out.extend_from_slice(sdk_bytes);
        out.extend_from_slice(&self.uncompressed_len.to_le_bytes());
        out.extend_from_slice(&self.compressed_len.to_le_bytes());
        out.extend_from_slice(self.payload);
        if self.append_crc {
            let crc = crc32fast::hash(&out);
            out.extend_from_slice(&crc.to_le_bytes());
        }
        out
    }
}

fn valid_vectors() -> Vec<(&'static str, &'static str, bool, RtrpChunk)> {
    let sess_1 = uuid_bytes("01941234-5678-7000-8000-000000000001");
    let sess_2 = uuid_bytes("01941234-5678-7000-8000-000000000002");
    let sess_3 = uuid_bytes("01941234-5678-7000-8000-000000000003");
    let sess_4 = uuid_bytes("01941234-5678-7000-8000-000000000004");
    let win_web = uuid_bytes("01941234-5678-7000-8000-0000000000aa");
    let ev_uuid = uuid_bytes("01941234-5678-7000-8000-0000000000ff");

    // 1. 01_empty_minimal.rtrp (exact 86-byte minimal frame)
    let v1 = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::None,
            capture_mode: CaptureMode::MobileWireframe,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: false,
            session_id: sess_1,
            window_id: [0u8; 16],
            chunk_seq: 0,
            base_ts_ms: 1_766_289_600_000,
            end_ts_ms: 1_766_289_600_000,
            platform: Platform::Android,
            viewport_w: 360,
            viewport_h: 800,
            density_x100: 275,
            orientation: Orientation::Portrait,
            sdk_ver: "0.1.0".into(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::Mobile(Vec::new()),
    };

    // 2. 02_mobile_full_session_deflate.rtrp (ALL 12 record types, UTF-8 multi-byte, negative svarints, all 16 node flag bits)
    let v2 = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::DeflateRaw,
            capture_mode: CaptureMode::MobileWireframeTiles,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: true,
            session_id: sess_2,
            window_id: [0u8; 16],
            chunk_seq: 1,
            base_ts_ms: 1_766_289_600_000,
            end_ts_ms: 1_766_289_612_500,
            platform: Platform::ReactNativeAndroid,
            viewport_w: 390,
            viewport_h: 844,
            density_x100: 300,
            orientation: Orientation::Portrait,
            sdk_ver: "rn-0.1.0".into(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::Mobile(vec![
            RtrpRecord {
                delta_ts_ms: 0,
                payload: RecordPayload::StringTableAppend {
                    strings: vec![
                        "Android 14".into(),       // sid 1
                        "Unisoc T606".into(),      // sid 2
                        "2.4.1".into(),            // sid 3
                        "Café ✓".into(),           // sid 4 (9 UTF-8 bytes vs 6 UTF-16 code units!)
                        "btn_checkout".into(),     // sid 5
                        "/checkout".into(),        // sid 6
                        "/cart".into(),            // sid 7
                        "checkout_started".into(), // sid 8
                        "Updated Label".into(),    // sid 9
                    ],
                },
            },
            RtrpRecord {
                delta_ts_ms: 5,
                payload: RecordPayload::SessionMeta {
                    os_ver_sid: 1,
                    device_model_sid: 2,
                    app_ver_sid: 3,
                    total_ram_mb: 2048,
                    device_flags: DEVICE_FLAG_LOW_RAM | DEVICE_FLAG_POWER_SAVE,
                    mask_policy: MASK_POLICY_ALL_TEXT_INPUTS | MASK_POLICY_PII_SCRUBBER,
                    clock_skew_hint_ms: -1250,
                },
            },
            RtrpRecord {
                delta_ts_ms: 100,
                payload: RecordPayload::Keyframe {
                    windows: vec![
                        WindowSnapshot {
                            win_id: 1,
                            win_flags: WIN_FLAG_FOCUSED,
                            x: 0,
                            y: 0,
                            w: 390,
                            h: 844,
                            dim_alpha: 0,
                            nodes: vec![
                                // Scrollable root with all styling & non-masked flags
                                WireframeNode {
                                    node_id: 1,
                                    parent_id: 0,
                                    kind: NodeKind::Scroll,
                                    visible: true,
                                    masked: false,
                                    clipped: true,
                                    clickable: false,
                                    focused: false,
                                    checked: false,
                                    disabled: false,
                                    x: -12,
                                    y: 0,
                                    w: 402,
                                    h: 844,
                                    bg_rgba: Some(0xFF_FF_FF_FF),
                                    fg_rgba: Some(0x11_18_27_FF),
                                    border: Some(NodeBorder {
                                        rgba: 0xE5_E7_EB_FF,
                                        width_dp: 1,
                                    }),
                                    radius_dp: Some(8),
                                    opacity: Some(250),
                                    text: None,
                                    scroll: Some(NodeScroll { x: 0, y: -480 }),
                                    test_id_sid: Some(5),
                                    mask_reason: None,
                                },
                                // Text node with UTF-8 multi-byte "Café ✓"
                                WireframeNode {
                                    node_id: 2,
                                    parent_id: 1,
                                    kind: NodeKind::Text,
                                    visible: true,
                                    masked: false,
                                    clipped: false,
                                    clickable: true,
                                    focused: false,
                                    checked: true,
                                    disabled: false,
                                    x: 16,
                                    y: 48,
                                    w: 220,
                                    h: 32,
                                    bg_rgba: None,
                                    fg_rgba: Some(0x0F_17_2A_FF),
                                    border: None,
                                    radius_dp: None,
                                    opacity: None,
                                    text: Some(NodeText {
                                        text_sid: 4,
                                        font_sp: 18,
                                        style: 0x05, // center(1) | bold(4)
                                    }),
                                    scroll: None,
                                    test_id_sid: None,
                                    mask_reason: None,
                                },
                                // Masked password Input node: masked=true => text MUST be None!
                                WireframeNode {
                                    node_id: 3,
                                    parent_id: 1,
                                    kind: NodeKind::Input,
                                    visible: true,
                                    masked: true,
                                    clipped: false,
                                    clickable: true,
                                    focused: true,
                                    checked: false,
                                    disabled: true,
                                    x: 16,
                                    y: 100,
                                    w: 358,
                                    h: 44,
                                    bg_rgba: Some(0xF3_F4_F6_FF),
                                    fg_rgba: None,
                                    border: Some(NodeBorder {
                                        rgba: 0x9C_A3_AF_FF,
                                        width_dp: 1,
                                    }),
                                    radius_dp: Some(6),
                                    opacity: None,
                                    text: None,
                                    scroll: None,
                                    test_id_sid: None,
                                    mask_reason: Some(MaskReason::PasswordInput),
                                },
                            ],
                        },
                        // Dimmed dialog window
                        WindowSnapshot {
                            win_id: 2,
                            win_flags: WIN_FLAG_DIALOG
                                | WIN_FLAG_HAS_DIM_BACKDROP
                                | WIN_FLAG_FOCUSED,
                            x: 24,
                            y: 200,
                            w: 342,
                            h: 240,
                            dim_alpha: 180,
                            nodes: vec![WireframeNode {
                                node_id: 10,
                                parent_id: 0,
                                kind: NodeKind::Modal,
                                visible: true,
                                masked: false,
                                clipped: false,
                                clickable: false,
                                focused: false,
                                checked: false,
                                disabled: false,
                                x: 0,
                                y: 0,
                                w: 342,
                                h: 240,
                                bg_rgba: Some(0xFF_FF_FF_FF),
                                fg_rgba: None,
                                border: None,
                                radius_dp: Some(12),
                                opacity: None,
                                text: None,
                                scroll: None,
                                test_id_sid: None,
                                mask_reason: None,
                            }],
                        },
                        // FLAG_SECURE window: win_flags.is_secure = 1 => MUST have 0 nodes!
                        WindowSnapshot {
                            win_id: 3,
                            win_flags: WIN_FLAG_SECURE,
                            x: 0,
                            y: 0,
                            w: 390,
                            h: 844,
                            dim_alpha: 255,
                            nodes: Vec::new(),
                        },
                    ],
                },
            },
            RtrpRecord {
                delta_ts_ms: 450,
                payload: RecordPayload::DeltaFrame {
                    win_id: 1,
                    removed_ids: vec![3],
                    added_nodes: vec![WireframeNode {
                        node_id: 4,
                        parent_id: 1,
                        kind: NodeKind::Button,
                        visible: true,
                        masked: false,
                        clipped: false,
                        clickable: true,
                        focused: false,
                        checked: false,
                        disabled: false,
                        x: 16,
                        y: 160,
                        w: 358,
                        h: 48,
                        bg_rgba: Some(0x25_63_EB_FF),
                        fg_rgba: Some(0xFF_FF_FF_FF),
                        border: None,
                        radius_dp: Some(8),
                        opacity: None,
                        text: Some(NodeText {
                            text_sid: 9,
                            font_sp: 16,
                            style: 0x05,
                        }),
                        scroll: None,
                        test_id_sid: Some(5),
                        mask_reason: None,
                    }],
                    updated_nodes: vec![NodeUpdate {
                        node_id: 2,
                        parent_id: None,
                        kind: None,
                        flags: Some(
                            NODE_FLAG_VISIBLE
                                | NODE_FLAG_CLICKABLE
                                | NODE_FLAG_HAS_BG
                                | NODE_FLAG_OPACITY_LT_1
                                | NODE_FLAG_HAS_TEXT
                                | NODE_FLAG_HAS_SCROLL,
                        ),
                        pos: Some((20, 52)),
                        size: Some((240, 36)),
                        bg_rgba: Some(0xFE_F3_C7_FF),
                        fg_rgba: None,
                        border: None,
                        radius_dp: None,
                        opacity: Some(220),
                        text: Some(NodeText {
                            text_sid: 9,
                            font_sp: 16,
                            style: 0x04,
                        }),
                        scroll: Some(NodeScroll { x: -4, y: 12 }),
                        test_id_sid: None,
                        mask_reason: None,
                    }],
                },
            },
            RtrpRecord {
                delta_ts_ms: 800,
                payload: RecordPayload::TouchEvent {
                    phase: TouchPhase::Tap,
                    pointer_id: 0,
                    x_dp: 195,
                    y_dp: 184,
                    swipe: None,
                    target_node_id: 4,
                },
            },
            RtrpRecord {
                delta_ts_ms: 1200,
                payload: RecordPayload::TouchEvent {
                    phase: TouchPhase::Swipe,
                    pointer_id: 0,
                    x_dp: 300,
                    y_dp: 500,
                    swipe: Some(SwipeDetails {
                        end_x_dp: 80,
                        end_y_dp: 500,
                        direction: SwipeDirection::Left,
                    }),
                    target_node_id: 1,
                },
            },
            RtrpRecord {
                delta_ts_ms: 1500,
                payload: RecordPayload::ScrollEvent {
                    node_id: 1,
                    scroll_x: 0,
                    scroll_y: -320,
                    viewport_h: 844,
                    content_h: 2400,
                },
            },
            RtrpRecord {
                delta_ts_ms: 2100,
                payload: RecordPayload::NavigationEvent {
                    route_sid: 6,
                    prev_route_sid: 7,
                    nav_type: NavType::Push,
                },
            },
            RtrpRecord {
                delta_ts_ms: 2400,
                payload: RecordPayload::ViewportEvent {
                    w_dp: 390,
                    h_dp: 844,
                    orientation: Orientation::Portrait,
                    kb_visible: true,
                    kb_h_dp: 288,
                    safe_top: 47,
                    safe_bottom: 34,
                },
            },
            RtrpRecord {
                delta_ts_ms: 2600,
                payload: RecordPayload::MaskRegion {
                    win_id: 1,
                    boxes: vec![MaskBox {
                        x: 16,
                        y: 100,
                        w: 358,
                        h: 44,
                        reason: MaskReason::ExplicitMask,
                    }],
                },
            },
            RtrpRecord {
                delta_ts_ms: 3000,
                payload: RecordPayload::DirtyTileFrame {
                    win_id: 1,
                    fmt: TileFormat::Webp,
                    scale_x100: 50,
                    tiles: vec![DirtyTile {
                        x: 16,
                        y: 220,
                        w: 128,
                        h: 64,
                        data: vec![0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00],
                    }],
                },
            },
            RtrpRecord {
                delta_ts_ms: 5000,
                payload: RecordPayload::LifecycleEvent {
                    state: LifecycleState::LowMemoryThrottle,
                    dropped_count: 3,
                },
            },
            RtrpRecord {
                delta_ts_ms: 6000,
                payload: RecordPayload::CustomMarker {
                    event_uuid: ev_uuid,
                    event_name_sid: 8,
                },
            },
        ]),
    };

    // 3. 03_mobile_zstd.rtrp (Zstd codec cross-language parity w/ JS fzstd)
    let v3 = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::Zstd,
            capture_mode: CaptureMode::MobileWireframe,
            has_crc32: true,
            is_final: true,
            has_full_snapshot: false,
            session_id: sess_3,
            window_id: [0u8; 16],
            chunk_seq: 2,
            base_ts_ms: 1_766_289_620_000,
            end_ts_ms: 1_766_289_625_000,
            platform: Platform::ReactNativeIos,
            viewport_w: 393,
            viewport_h: 852,
            density_x100: 300,
            orientation: Orientation::Portrait,
            sdk_ver: "rn-ios-0.1.0".into(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::Mobile(vec![
            RtrpRecord {
                delta_ts_ms: 0,
                payload: RecordPayload::StringTableAppend {
                    strings: vec!["Order Confirmed".into()],
                },
            },
            RtrpRecord {
                delta_ts_ms: 250,
                payload: RecordPayload::DeltaFrame {
                    win_id: 1,
                    removed_ids: vec![],
                    added_nodes: vec![],
                    updated_nodes: vec![NodeUpdate {
                        node_id: 2,
                        text: Some(NodeText {
                            text_sid: 1,
                            font_sp: 20,
                            style: 0x04,
                        }),
                        ..Default::default()
                    }],
                },
            },
            RtrpRecord {
                delta_ts_ms: 4800,
                payload: RecordPayload::LifecycleEvent {
                    state: LifecycleState::Background,
                    dropped_count: 0,
                },
            },
        ]),
    };

    // 4. 04_web_rrweb_gzip.rtrp (Web rrweb NDJSON + deterministic gzip)
    let v4 = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::Gzip,
            capture_mode: CaptureMode::WebRrwebNdjson,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: true,
            session_id: sess_4,
            window_id: win_web,
            chunk_seq: 0,
            base_ts_ms: 1_766_289_600_000,
            end_ts_ms: 1_766_289_603_000,
            platform: Platform::Web,
            viewport_w: 1440,
            viewport_h: 900,
            density_x100: 200,
            orientation: Orientation::LandscapeLeft,
            sdk_ver: "web-0.1.0".into(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::WebRrwebNdjson(vec![
            r#"{"type":4,"data":{"href":"https://app.example.com/pricing","width":1440,"height":900},"timestamp":1766289600000}"#.into(),
            r#"{"type":2,"data":{"node":{"type":0,"childNodes":[{"type":1,"name":"html","publicId":"","systemId":"","id":2}],"id":1},"initialOffset":{"left":0,"top":0}},"timestamp":1766289600100}"#.into(),
            r#"{"type":3,"data":{"source":2,"type":2,"id":2,"x":420,"y":310},"timestamp":1766289602500}"#.into(),
        ]),
    };

    // 5. 05_unknown_record_and_header_ext.rtrp (forward compatibility)
    let v5 = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::None,
            capture_mode: CaptureMode::MobileWireframe,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: false,
            session_id: sess_1,
            window_id: [0u8; 16],
            chunk_seq: 3,
            base_ts_ms: 1_766_289_630_000,
            end_ts_ms: 1_766_289_631_000,
            platform: Platform::Ios,
            viewport_w: 390,
            viewport_h: 844,
            density_x100: 300,
            orientation: Orientation::Portrait,
            sdk_ver: "ios-0.1.0".into(),
            extensions: vec![0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02],
        },
        payload: RtrpPayload::Mobile(vec![
            RtrpRecord {
                delta_ts_ms: 0,
                payload: RecordPayload::LifecycleEvent {
                    state: LifecycleState::Foreground,
                    dropped_count: 0,
                },
            },
            RtrpRecord {
                delta_ts_ms: 500,
                payload: RecordPayload::Unknown {
                    record_type: 0x7E,
                    raw_payload: vec![0xCA, 0xFE, 0xBA, 0xBE, 0x42],
                },
            },
            RtrpRecord {
                delta_ts_ms: 1000,
                payload: RecordPayload::LifecycleEvent {
                    state: LifecycleState::Background,
                    dropped_count: 0,
                },
            },
        ]),
    };

    // 6. 06_no_crc32_none.rtrp (optional CRC trailer omitted)
    let v6 = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::None,
            capture_mode: CaptureMode::MobileWireframe,
            has_crc32: false,
            is_final: true,
            has_full_snapshot: false,
            session_id: sess_1,
            window_id: [0u8; 16],
            chunk_seq: 4,
            base_ts_ms: 1_766_289_640_000,
            end_ts_ms: 1_766_289_640_500,
            platform: Platform::Android,
            viewport_w: 360,
            viewport_h: 800,
            density_x100: 200,
            orientation: Orientation::Portrait,
            sdk_ver: "0.1.0".into(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::Mobile(vec![RtrpRecord {
            delta_ts_ms: 500,
            payload: RecordPayload::LifecycleEvent {
                state: LifecycleState::Paused,
                dropped_count: 0,
            },
        }]),
    };

    vec![
        (
            "01_empty_minimal",
            "Minimal 86-byte empty mobile_wireframe frame (none + CRC-32)",
            true,
            v1,
        ),
        (
            "02_mobile_full_session_deflate",
            "Full mobile_wireframe_tiles session exercising all 12 record types, UTF-8 multi-byte strings, negative svarints, all 16 WireframeNode flags, masked password input, FLAG_SECURE window, and DeltaFrame",
            false,
            v2,
        ),
        (
            "03_mobile_zstd",
            "Mobile wireframe Zstd-compressed final chunk (rn_ios) verifying Zstd cross-language parity",
            false,
            v3,
        ),
        (
            "04_web_rrweb_gzip",
            "Web rrweb NDJSON chunk (capture_mode=2, deterministic gzip mtime=0 os=255)",
            false,
            v4,
        ),
        (
            "05_unknown_record_and_header_ext",
            "Forward-compatibility vector with 6 header extension bytes and unknown record type 0x7E sandwiched between LifecycleEvents",
            true,
            v5,
        ),
        (
            "06_no_crc32_none",
            "Valid mobile chunk with optional CRC-32 trailer disabled (has_crc32=false)",
            true,
            v6,
        ),
    ]
}

fn invalid_vectors(
    minimal_valid_bytes: &[u8],
) -> Vec<(&'static str, &'static str, &'static str, Vec<u8>)> {
    let sess = uuid_bytes("01941234-5678-7000-8000-000000000099");
    let ts = 1_766_289_600_000u64;

    // 1. bad_magic
    let bad_magic = RawFrameSpec {
        magic: *b"XXXX",
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 2. bad_version
    let bad_version = RawFrameSpec {
        version: 2,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 3. bad_crc32
    let mut bad_crc32 = minimal_valid_bytes.to_vec();
    let last = bad_crc32.len() - 1;
    bad_crc32[last] ^= 0xFF;

    // 4. reserved_flag_bit (bit 7 = 1, has_crc32 = 1 -> 0x90)
    let reserved_flag_bit = RawFrameSpec {
        flags: 0x90,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 5. invalid_capture_mode (capture_mode = 3 -> bits 3:2 = 0b11 -> 0x0C | 0x10 = 0x1C)
    let invalid_capture_mode = RawFrameSpec {
        flags: 0x1C,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 6. header_uncompressed_over_cap (uncompressed_len = MAX + 1, compressed_len = 0, valid CRC)
    let header_uncompressed_over_cap = RawFrameSpec {
        flags: 0x12, // deflate_raw + has_crc32
        uncompressed_len: MAX_UNCOMPRESSED_LEN + 1,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 7. header_compressed_over_cap (compressed_len = MAX + 1, header-only, rejected in O(1))
    let header_compressed_over_cap = RawFrameSpec {
        flags: 0x10, // none + has_crc32
        uncompressed_len: MAX_COMPRESSED_LEN + 1,
        compressed_len: MAX_COMPRESSED_LEN + 1,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 8. zip_bomb_actual_overflow (deflate-raw of 2,200,000 zeros, lying header claims 1,024, valid CRC)
    let zeros = vec![0u8; 2_200_000];
    let mut def_enc = DeflateEncoder::new(Vec::new(), FlateCompression::best());
    def_enc.write_all(&zeros).unwrap();
    let deflate_bomb = def_enc.finish().unwrap();
    let zip_bomb_actual_overflow = RawFrameSpec {
        flags: 0x12, // deflate_raw + has_crc32
        uncompressed_len: 1_024,
        compressed_len: deflate_bomb.len() as u32,
        payload: &deflate_bomb,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 9. zip_bomb_zstd_actual_overflow (zstd of 2,200,000 zeros, header claims MAX_UNCOMPRESSED_LEN, valid CRC)
    let zstd_bomb = zstd::bulk::compress(&zeros, ZSTD_DEFAULT_LEVEL).unwrap();
    let zip_bomb_zstd_actual_overflow = RawFrameSpec {
        flags: 0x11, // zstd + has_crc32
        uncompressed_len: MAX_UNCOMPRESSED_LEN,
        compressed_len: zstd_bomb.len() as u32,
        payload: &zstd_bomb,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 10. privacy_masked_with_text (raw mobile payload violating masked=1 && has_text=1, valid CRC)
    let mut bad_payload = Vec::new();
    // Record 1: StringTableAppend(["SECRET_PASSWORD_123"])
    let secret = b"SECRET_PASSWORD_123";
    let mut str_rec = Vec::new();
    encode_uvarint(1, &mut str_rec);
    encode_uvarint(secret.len() as u64, &mut str_rec);
    str_rec.extend_from_slice(secret);
    bad_payload.push(RECORD_STRING_TABLE_APPEND);
    encode_uvarint(0, &mut bad_payload);
    encode_uvarint(str_rec.len() as u64, &mut bad_payload);
    bad_payload.extend_from_slice(&str_rec);

    // Record 2: Keyframe with 1 window, 1 node setting NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT
    let mut kf_rec = Vec::new();
    encode_uvarint(1, &mut kf_rec); // window_count
    encode_uvarint(1, &mut kf_rec); // win_id
    kf_rec.push(0); // win_flags
    encode_svarint(0, &mut kf_rec); // x
    encode_svarint(0, &mut kf_rec); // y
    encode_uvarint(390, &mut kf_rec); // w
    encode_uvarint(844, &mut kf_rec); // h
    kf_rec.push(0); // dim_alpha
    encode_uvarint(1, &mut kf_rec); // node_count
                                    // Node core
    encode_uvarint(42, &mut kf_rec); // node_id
    encode_uvarint(0, &mut kf_rec); // parent_id
    kf_rec.push(NodeKind::Input.to_u8());
    let illegal_flags: u16 = NODE_FLAG_VISIBLE | NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT;
    kf_rec.extend_from_slice(&illegal_flags.to_le_bytes());
    encode_svarint(10, &mut kf_rec);
    encode_svarint(20, &mut kf_rec);
    encode_uvarint(200, &mut kf_rec);
    encode_uvarint(44, &mut kf_rec);
    // Text optional field (text_sid=1, font_sp=14, style=0)
    encode_uvarint(1, &mut kf_rec);
    kf_rec.push(14);
    kf_rec.push(0);

    bad_payload.push(RECORD_KEYFRAME);
    encode_uvarint(10, &mut bad_payload);
    encode_uvarint(kf_rec.len() as u64, &mut bad_payload);
    bad_payload.extend_from_slice(&kf_rec);

    let privacy_masked_with_text = RawFrameSpec {
        flags: 0x50, // none + has_crc32 + has_full_snapshot
        end_ts_ms: ts + 10,
        uncompressed_len: bad_payload.len() as u32,
        compressed_len: bad_payload.len() as u32,
        payload: &bad_payload,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 11. truncated_payload (declares uncompressed=64, compressed=64, has_crc32=1, ends after 10 payload bytes)
    let trunc_bytes = [0xAAu8; 10];
    let truncated_payload = RawFrameSpec {
        flags: 0x10,
        uncompressed_len: 64,
        compressed_len: 64,
        payload: &trunc_bytes,
        append_crc: false,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 12. privacy_secure_window_with_nodes (WIN_FLAG_SECURE=1 with node_count=1, valid CRC)
    let mut sec_kf_body = Vec::new();
    encode_uvarint(1, &mut sec_kf_body); // window_count
    encode_uvarint(1, &mut sec_kf_body); // win_id
    sec_kf_body.push(WIN_FLAG_SECURE); // win_flags: is_secure=1
    encode_svarint(0, &mut sec_kf_body);
    encode_svarint(0, &mut sec_kf_body);
    encode_uvarint(390, &mut sec_kf_body);
    encode_uvarint(844, &mut sec_kf_body);
    sec_kf_body.push(255); // dim_alpha
    encode_uvarint(1, &mut sec_kf_body); // illegal node_count=1 on secure window
    encode_uvarint(1, &mut sec_kf_body); // node_id
    encode_uvarint(0, &mut sec_kf_body); // parent_id
    sec_kf_body.push(NodeKind::Container.to_u8());
    sec_kf_body.extend_from_slice(&NODE_FLAG_VISIBLE.to_le_bytes());
    encode_svarint(0, &mut sec_kf_body);
    encode_svarint(0, &mut sec_kf_body);
    encode_uvarint(100, &mut sec_kf_body);
    encode_uvarint(100, &mut sec_kf_body);

    let mut sec_payload = Vec::new();
    sec_payload.push(RECORD_KEYFRAME);
    encode_uvarint(0, &mut sec_payload);
    encode_uvarint(sec_kf_body.len() as u64, &mut sec_payload);
    sec_payload.extend_from_slice(&sec_kf_body);
    let privacy_secure_window_with_nodes = RawFrameSpec {
        flags: 0x50, // none + has_crc32 + has_full_snapshot
        uncompressed_len: sec_payload.len() as u32,
        compressed_len: sec_payload.len() as u32,
        payload: &sec_payload,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 13. inconsistent_delta_flags (DeltaFrame NodeUpdate sets CHG_FLAGS clearing NODE_FLAG_HAS_SCROLL while setting CHG_SCROLL)
    let mut delta_body = Vec::new();
    encode_uvarint(1, &mut delta_body); // win_id
    encode_uvarint(0, &mut delta_body); // removed_count
    encode_uvarint(0, &mut delta_body); // added_count
    encode_uvarint(1, &mut delta_body); // updated_count
    encode_uvarint(7, &mut delta_body); // node_id=7
    let mask: u16 = CHG_FLAGS | CHG_SCROLL;
    delta_body.extend_from_slice(&mask.to_le_bytes());
    delta_body.extend_from_slice(&NODE_FLAG_VISIBLE.to_le_bytes()); // clears NODE_FLAG_HAS_SCROLL
    encode_svarint(-4, &mut delta_body); // scroll.x
    encode_svarint(12, &mut delta_body); // scroll.y

    let mut delta_payload = Vec::new();
    delta_payload.push(RECORD_DELTA_FRAME);
    encode_uvarint(100, &mut delta_payload);
    encode_uvarint(delta_body.len() as u64, &mut delta_payload);
    delta_payload.extend_from_slice(&delta_body);
    let inconsistent_delta_flags = RawFrameSpec {
        flags: 0x10, // none + has_crc32
        uncompressed_len: delta_payload.len() as u32,
        compressed_len: delta_payload.len() as u32,
        payload: &delta_payload,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    // 14. gzip_multimember_zip_bomb (gzip(71 B valid NDJSON) || gzip(2.2 MB zeros), lying header claims 71 B, valid CRC)
    let ok_ndjson = br#"{"type":4,"data":{"href":"https://ok.test"},"timestamp":1766289600000}
"#;
    let mut gz_m1 = GzBuilder::new()
        .mtime(0)
        .operating_system(255)
        .write(Vec::new(), FlateCompression::default());
    gz_m1.write_all(ok_ndjson).unwrap();
    let mut multi_gz_bomb = gz_m1.finish().unwrap();
    let mut gz_m2 = GzBuilder::new()
        .mtime(0)
        .operating_system(255)
        .write(Vec::new(), FlateCompression::best());
    gz_m2.write_all(&zeros).unwrap();
    multi_gz_bomb.extend_from_slice(&gz_m2.finish().unwrap());
    let gzip_multimember_zip_bomb = RawFrameSpec {
        flags: 0x1B, // gzip(3) | web_rrweb_ndjson(2<<2=8) | has_crc32(0x10)
        uncompressed_len: ok_ndjson.len() as u32,
        compressed_len: multi_gz_bomb.len() as u32,
        payload: &multi_gz_bomb,
        ..RawFrameSpec::base(sess, ts)
    }
    .build();

    vec![
        ("bad_magic", "Magic bytes b\"XXXX\" instead of b\"RTRP\" (valid CRC)", "invalid_magic", bad_magic),
        ("bad_version", "Unsupported protocol version 2 (valid CRC)", "unsupported_version", bad_version),
        ("bad_crc32", "Valid 01_empty_minimal.rtrp with flipped final CRC-32 byte", "crc_mismatch", bad_crc32),
        ("reserved_flag_bit", "Reserved prefix flag bit 7 set (flags=0x90, valid CRC)", "reserved_flag_bit_set", reserved_flag_bit),
        ("invalid_capture_mode", "Reserved capture_mode=3 (flags=0x1C, valid CRC)", "invalid_capture_mode", invalid_capture_mode),
        ("header_uncompressed_over_cap", "Header declares uncompressed_len = MAX_UNCOMPRESSED_LEN + 1 (valid CRC)", "uncompressed_too_large", header_uncompressed_over_cap),
        ("header_compressed_over_cap", "Header declares compressed_len = MAX_COMPRESSED_LEN + 1 (O(1) rejection before reading payload)", "compressed_too_large", header_compressed_over_cap),
        ("zip_bomb_actual_overflow", "Deflate-raw zip bomb (2.2 MB zeros) with lying header claiming 1,024 bytes (valid CRC)", "decompressed_overflow", zip_bomb_actual_overflow),
        ("zip_bomb_zstd_actual_overflow", "Zstd zip bomb (2.2 MB zeros) with header claiming 2 MiB exact cap (valid CRC)", "decompressed_overflow", zip_bomb_zstd_actual_overflow),
        ("privacy_masked_with_text", "WireframeNode sets BOTH NODE_FLAG_MASKED and NODE_FLAG_HAS_TEXT with secret text (valid CRC)", "privacy_violation", privacy_masked_with_text),
        ("truncated_payload", "Header declares 64-byte payload + CRC-32 but frame ends after 10 payload bytes", "truncated", truncated_payload),
        ("privacy_secure_window_with_nodes", "WindowSnapshot sets WIN_FLAG_SECURE=1 with non-empty nodes (valid CRC)", "privacy_violation", privacy_secure_window_with_nodes),
        ("inconsistent_delta_flags", "DeltaFrame NodeUpdate sets CHG_FLAGS clearing NODE_FLAG_HAS_SCROLL while setting CHG_SCROLL (valid CRC)", "inconsistent_delta_flags", inconsistent_delta_flags),
        ("gzip_multimember_zip_bomb", "RFC 1952 2-member gzip smuggling 2.2 MB zeros in member 2 behind valid 71-byte NDJSON member 1 (valid CRC)", "decompressed_overflow", gzip_multimember_zip_bomb),
    ]
}

fn main() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let out_dir = manifest_dir.join("../../spec/rtrp-vectors");
    let invalid_dir = out_dir.join("invalid");
    fs::create_dir_all(&invalid_dir).expect("create spec/rtrp-vectors/invalid");

    let mut manifest_valid = Vec::new();
    let mut minimal_bytes = Vec::new();

    for (name, description, deterministic_wire_bytes, chunk) in valid_vectors() {
        let wire = encode_chunk(&chunk).unwrap_or_else(|e| panic!("encode {name} failed: {e}"));
        let (wh, decoded, raw_payload) =
            decode_chunk_detailed(&wire).unwrap_or_else(|e| panic!("decode {name} failed: {e}"));
        assert_eq!(decoded, chunk, "roundtrip mismatch for {name}");

        if name == "01_empty_minimal" {
            assert_eq!(wire.len(), 86, "01_empty_minimal MUST be exact 86 bytes");
            minimal_bytes = wire.clone();
        }

        let rtrp_filename = format!("{name}.rtrp");
        let json_filename = format!("{name}.expected.json");

        fs::write(out_dir.join(&rtrp_filename), &wire).expect("write valid .rtrp");
        let pretty_json =
            serde_json::to_string_pretty(&decoded).expect("serialize .expected.json") + "\n";
        fs::write(out_dir.join(&json_filename), pretty_json).expect("write .expected.json");

        manifest_valid.push(ValidVectorEntry {
            name: name.to_owned(),
            file: rtrp_filename,
            expected_json: json_filename,
            description: description.to_owned(),
            file_bytes: wire.len(),
            file_sha256: sha256_hex(&wire),
            uncompressed_len: wh.uncompressed_len,
            compressed_len: wh.compressed_len,
            uncompressed_payload_sha256: sha256_hex(&raw_payload),
            compression: wh.meta.compression,
            capture_mode: wh.meta.capture_mode,
            has_crc32: wh.meta.has_crc32,
            deterministic_wire_bytes,
        });
    }

    let mut manifest_invalid = Vec::new();
    for (name, description, expected_error, bytes) in invalid_vectors(&minimal_bytes) {
        let err =
            decode_chunk(&bytes).expect_err(&format!("invalid vector {name} unexpectedly decoded"));
        assert_eq!(
            err.code(),
            expected_error,
            "invalid vector {name} returned wrong error code: got {}, expected {}",
            err.code(),
            expected_error
        );

        let rel_path = format!("invalid/{name}.rtrp");
        fs::write(out_dir.join(&rel_path), &bytes).expect("write invalid .rtrp");

        manifest_invalid.push(InvalidVectorEntry {
            name: name.to_owned(),
            file: rel_path,
            description: description.to_owned(),
            file_bytes: bytes.len(),
            file_sha256: sha256_hex(&bytes),
            expected_error: expected_error.to_owned(),
        });
    }

    let manifest = Manifest {
        spec_version: RTRP_VERSION,
        protocol: "RTRP".into(),
        valid: manifest_valid,
        invalid: manifest_invalid,
    };
    let manifest_json =
        serde_json::to_string_pretty(&manifest).expect("serialize manifest.json") + "\n";
    fs::write(out_dir.join("manifest.json"), manifest_json).expect("write manifest.json");

    println!(
        "Generated {} valid and {} invalid canonical RTRP v1 golden vectors in {}",
        manifest.valid.len(),
        manifest.invalid.len(),
        out_dir.display()
    );
}
