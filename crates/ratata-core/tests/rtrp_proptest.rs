//! Property-based & adversarial fuzz tests (`proptest`) for `RTRP` v1 and `.rpack`.

use flate2::write::DeflateEncoder;
use flate2::{Compression as FlateCompression, GzBuilder};
use proptest::prelude::*;
use ratata_core::rpack::{
    extract_entry_chunk, extract_entry_slice, pack_chunks_grouped, read_index,
    read_index_from_reader,
};
use ratata_core::rtrp::{
    decode_chunk, decode_stream, decode_svarint, decode_uvarint, encode_chunk, encode_svarint,
    encode_uvarint, parse_header, validate_header_and_crc, zigzag_decode, zigzag_encode,
    CaptureMode, Compression, DirtyTile, LifecycleState, MaskBox, MaskReason, NavType, NodeBorder,
    NodeKind, NodeScroll, NodeText, NodeUpdate, Orientation, Platform, RecordPayload, RtrpChunk,
    RtrpChunkHeader, RtrpError, RtrpPayload, RtrpRecord, SwipeDetails, SwipeDirection, TileFormat,
    TouchPhase, WindowSnapshot, WireframeNode, MAX_UNCOMPRESSED_LEN, NODE_FLAG_HAS_TEXT,
    NODE_FLAG_MASKED, NODE_FLAG_VISIBLE, RECORD_KEYFRAME, RTRP_MAGIC, RTRP_MIN_HEADER_LEN,
    RTRP_VERSION, WIN_FLAG_SECURE, ZSTD_DEFAULT_LEVEL,
};
use std::io::{Cursor, Write};

fn arb_compression() -> impl Strategy<Value = Compression> {
    prop_oneof![
        Just(Compression::None),
        Just(Compression::Zstd),
        Just(Compression::DeflateRaw),
        Just(Compression::Gzip),
    ]
}

fn arb_platform() -> impl Strategy<Value = Platform> {
    prop_oneof![
        Just(Platform::Android),
        Just(Platform::Ios),
        Just(Platform::Web),
        Just(Platform::ReactNativeAndroid),
        Just(Platform::ReactNativeIos),
    ]
}

fn arb_orientation() -> impl Strategy<Value = Orientation> {
    prop_oneof![
        Just(Orientation::Portrait),
        Just(Orientation::LandscapeLeft),
        Just(Orientation::PortraitUpsideDown),
        Just(Orientation::LandscapeRight),
    ]
}

fn arb_mask_reason() -> impl Strategy<Value = MaskReason> {
    (0u8..=15u8).prop_map(MaskReason::from_u8)
}

fn arb_valid_wireframe_node() -> impl Strategy<Value = WireframeNode> {
    (
        (
            1u32..10_000,
            0u32..10_000,
            0u8..=20u8,
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
        ),
        (-1000i32..2000, -1000i32..2000, 0u32..2000, 0u32..2000),
        (
            prop::option::of(any::<u32>()),
            prop::option::of(any::<u32>()),
            prop::option::of((any::<u32>(), any::<u8>())),
            prop::option::of(any::<u8>()),
            prop::option::of(any::<u8>()),
            prop::option::of((0u32..500, any::<u8>(), 0u8..64)),
            prop::option::of((-500i32..500, -500i32..500)),
            prop::option::of(0u32..500),
            prop::option::of(arb_mask_reason()),
        ),
    )
        .prop_map(
            |(
                (
                    node_id,
                    parent_id,
                    kind_raw,
                    visible,
                    masked,
                    clipped,
                    clickable,
                    focused,
                    checked,
                    disabled,
                ),
                (x, y, w, h),
                (
                    bg_rgba,
                    fg_rgba,
                    border,
                    radius_dp,
                    opacity,
                    text_raw,
                    scroll_raw,
                    test_id_sid,
                    mask_reason,
                ),
            )| {
                // Enforce valid privacy invariant: masked => text is None
                let text = if masked {
                    None
                } else {
                    text_raw.map(|(text_sid, font_sp, style)| NodeText {
                        text_sid,
                        font_sp,
                        style,
                    })
                };
                WireframeNode {
                    node_id,
                    parent_id,
                    kind: NodeKind::from_u8(kind_raw),
                    visible,
                    masked,
                    clipped,
                    clickable,
                    focused,
                    checked,
                    disabled,
                    x,
                    y,
                    w,
                    h,
                    bg_rgba,
                    fg_rgba,
                    border: border.map(|(rgba, width_dp)| NodeBorder { rgba, width_dp }),
                    radius_dp,
                    opacity,
                    text,
                    scroll: scroll_raw.map(|(sx, sy)| NodeScroll { x: sx, y: sy }),
                    test_id_sid,
                    mask_reason,
                }
            },
        )
}

fn arb_mobile_record() -> impl Strategy<Value = RtrpRecord> {
    let payload_strat = prop_oneof![
        (
            0u32..100,
            0u32..100,
            0u32..100,
            512u32..16384,
            0u8..8,
            0u8..16,
            -60_000i64..60_000
        )
            .prop_map(
                |(
                    os_ver_sid,
                    device_model_sid,
                    app_ver_sid,
                    total_ram_mb,
                    device_flags,
                    mask_policy,
                    clock_skew_hint_ms,
                )| {
                    RecordPayload::SessionMeta {
                        os_ver_sid,
                        device_model_sid,
                        app_ver_sid,
                        total_ram_mb,
                        device_flags,
                        mask_policy,
                        clock_skew_hint_ms,
                    }
                }
            ),
        (
            0u32..4,
            prop::bool::ANY,
            prop::collection::vec(arb_valid_wireframe_node(), 0..=4),
        )
            .prop_map(|(win_id, is_secure, nodes)| {
                let win_flags = if is_secure { WIN_FLAG_SECURE } else { 0 };
                let nodes = if is_secure { Vec::new() } else { nodes };
                RecordPayload::Keyframe {
                    windows: vec![WindowSnapshot {
                        win_id,
                        win_flags,
                        x: 0,
                        y: 0,
                        w: 390,
                        h: 844,
                        dim_alpha: 0,
                        nodes,
                    }],
                }
            }),
        (
            0u32..4,
            prop::collection::vec(1u32..100, 0..=3),
            prop::collection::vec(arb_valid_wireframe_node(), 0..=2),
            1u32..100,
            -50i32..50,
            -50i32..50,
            any::<u32>(),
        )
            .prop_map(|(win_id, removed_ids, added_nodes, upd_id, px, py, bg)| {
                RecordPayload::DeltaFrame {
                    win_id,
                    removed_ids,
                    added_nodes,
                    updated_nodes: vec![NodeUpdate {
                        node_id: upd_id,
                        pos: Some((px, py)),
                        bg_rgba: Some(bg),
                        ..Default::default()
                    }],
                }
            }),
        (
            0u8..=6u8,
            any::<u8>(),
            -100i32..1000,
            -100i32..1000,
            0u8..=3u8,
            0u32..500
        )
            .prop_map(
                |(phase_u8, pointer_id, x_dp, y_dp, dir_u8, target_node_id)| {
                    let phase = TouchPhase::from_u8(phase_u8).unwrap();
                    let swipe = if phase == TouchPhase::Swipe {
                        Some(SwipeDetails {
                            end_x_dp: x_dp + 40,
                            end_y_dp: y_dp - 10,
                            direction: SwipeDirection::from_u8(dir_u8).unwrap(),
                        })
                    } else {
                        None
                    };
                    RecordPayload::TouchEvent {
                        phase,
                        pointer_id,
                        x_dp,
                        y_dp,
                        swipe,
                        target_node_id,
                    }
                },
            ),
        (
            1u32..100,
            -500i32..500,
            -500i32..500,
            100u32..1000,
            100u32..5000
        )
            .prop_map(|(node_id, scroll_x, scroll_y, viewport_h, content_h)| {
                RecordPayload::ScrollEvent {
                    node_id,
                    scroll_x,
                    scroll_y,
                    viewport_h,
                    content_h,
                }
            },),
        (0u32..100, 0u32..100, 0u8..=5u8).prop_map(|(route_sid, prev_route_sid, nav)| {
            RecordPayload::NavigationEvent {
                route_sid,
                prev_route_sid,
                nav_type: NavType::from_u8(nav).unwrap(),
            }
        }),
        (
            100u16..1000,
            100u16..2000,
            arb_orientation(),
            any::<bool>(),
            0u16..400,
            0u8..80,
            0u8..80
        )
            .prop_map(
                |(w_dp, h_dp, orientation, kb_visible, kb_h_dp, safe_top, safe_bottom)| {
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
            ),
        (
            0u32..4,
            -20i32..200,
            -20i32..200,
            10u32..300,
            10u32..300,
            arb_mask_reason()
        )
            .prop_map(|(win_id, x, y, w, h, reason)| RecordPayload::MaskRegion {
                win_id,
                boxes: vec![MaskBox { x, y, w, h, reason }],
            },),
        (
            0u32..4,
            prop::bool::ANY,
            prop::collection::vec(any::<u8>(), 0..=16)
        )
            .prop_map(|(win_id, is_png, data)| RecordPayload::DirtyTileFrame {
                win_id,
                fmt: if is_png {
                    TileFormat::Png
                } else {
                    TileFormat::Webp
                },
                scale_x100: 50,
                tiles: vec![DirtyTile {
                    x: 0,
                    y: 0,
                    w: 64,
                    h: 64,
                    data
                }],
            },),
        (0u8..=7u8, 0u32..100).prop_map(|(st, dropped_count)| RecordPayload::LifecycleEvent {
            state: LifecycleState::from_u8(st).unwrap(),
            dropped_count,
        }),
        (any::<[u8; 16]>(), 0u32..100).prop_map(|(event_uuid, event_name_sid)| {
            RecordPayload::CustomMarker {
                event_uuid,
                event_name_sid,
            }
        }),
        prop::collection::vec("[a-zA-Z0-9 Café✓]{0,24}", 0..=6)
            .prop_map(|strings| RecordPayload::StringTableAppend { strings }),
        (0x10u8..=0xFEu8, prop::collection::vec(any::<u8>(), 0..=16)).prop_map(
            |(record_type, raw_payload)| RecordPayload::Unknown {
                record_type,
                raw_payload,
            },
        ),
    ];

    (0u64..10_000_000, payload_strat).prop_map(|(delta_ts_ms, payload)| RtrpRecord {
        delta_ts_ms,
        payload,
    })
}

fn arb_valid_chunk() -> impl Strategy<Value = RtrpChunk> {
    (
        (
            arb_compression(),
            0u8..=2u8,
            any::<bool>(),
            any::<bool>(),
            any::<bool>(),
            any::<[u8; 16]>(),
            any::<[u8; 16]>(),
            0u32..1000,
        ),
        (
            1_700_000_000_000u64..1_800_000_000_000u64,
            0u64..60_000u64,
            arb_platform(),
            arb_orientation(),
            "[a-z0-9.-]{0,16}",
            prop::collection::vec(any::<u8>(), 0..=16),
        ),
        (
            prop::collection::vec(arb_mobile_record(), 0..=6),
            0usize..=4usize,
        ),
    )
        .prop_map(
            |(
                (
                    compression,
                    mode_u8,
                    has_crc32,
                    is_final,
                    has_full_snapshot,
                    session_id,
                    window_id,
                    chunk_seq,
                ),
                (base_ts_ms, dur_ms, platform, orientation, sdk_ver, extensions),
                (records, ndjson_count),
            )| {
                let capture_mode = CaptureMode::from_u8(mode_u8).unwrap();
                let payload = match capture_mode {
                    CaptureMode::WebRrwebNdjson => {
                        let lines = (0..ndjson_count)
                            .map(|i| {
                                format!(
                                    r#"{{"type":3,"data":{{"i":{i}}},"timestamp":{}}}"#,
                                    base_ts_ms + i as u64
                                )
                            })
                            .collect();
                        RtrpPayload::WebRrwebNdjson(lines)
                    }
                    CaptureMode::MobileWireframe | CaptureMode::MobileWireframeTiles => {
                        RtrpPayload::Mobile(records)
                    }
                };
                RtrpChunk {
                    header: RtrpChunkHeader {
                        compression,
                        capture_mode,
                        has_crc32,
                        is_final,
                        has_full_snapshot,
                        session_id,
                        window_id,
                        chunk_seq,
                        base_ts_ms,
                        end_ts_ms: base_ts_ms + dur_ms,
                        platform,
                        viewport_w: 390,
                        viewport_h: 844,
                        density_x100: 300,
                        orientation,
                        sdk_ver,
                        extensions,
                    },
                    payload,
                }
            },
        )
}

fn craft_raw_frame(flags: u8, uncompressed_len: u32, payload: &[u8]) -> Vec<u8> {
    let sdk = b"0.1.0";
    let header_len = (RTRP_MIN_HEADER_LEN + sdk.len()) as u16;
    let mut out = Vec::new();
    out.extend_from_slice(&RTRP_MAGIC);
    out.push(RTRP_VERSION);
    out.push(flags);
    out.extend_from_slice(&header_len.to_le_bytes());
    out.extend_from_slice(&[1u8; 16]); // session_id
    out.extend_from_slice(&[0u8; 16]); // window_id
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&1_766_289_600_000u64.to_le_bytes());
    out.extend_from_slice(&1_766_289_600_000u64.to_le_bytes());
    out.push(1); // Android
    out.extend_from_slice(&390u16.to_le_bytes());
    out.extend_from_slice(&844u16.to_le_bytes());
    out.extend_from_slice(&300u16.to_le_bytes());
    out.push(0); // Portrait
    out.push(sdk.len() as u8);
    out.extend_from_slice(sdk);
    out.extend_from_slice(&uncompressed_len.to_le_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    let crc = crc32fast::hash(&out);
    out.extend_from_slice(&crc.to_le_bytes());
    out
}

proptest! {
    #[test]
    fn prop_uvarint_roundtrip_and_canonical(
        v in prop_oneof![
            Just(0u64), Just(1), Just(127), Just(128), Just(16_383), Just(16_384),
            Just(u32::MAX as u64), Just(u64::MAX),
            any::<u64>(),
        ]
    ) {
        let mut buf = Vec::new();
        encode_uvarint(v, &mut buf);
        prop_assert!((1..=10).contains(&buf.len()));
        if buf.len() > 1 {
            prop_assert_ne!(*buf.last().unwrap(), 0);
        }
        prop_assert_eq!(decode_uvarint(&buf), Ok((v, buf.len())));
    }

    #[test]
    fn prop_uvarint_rejects_overflow_and_eof(
        tenth in 2u8..=255u8,
        trunc_len in 1usize..=9usize,
    ) {
        let mut overflow = [0x80u8; 10];
        overflow[9] = tenth;
        prop_assert_eq!(decode_uvarint(&overflow), Err(RtrpError::VarintOverflow));

        let trunc = vec![0x81u8; trunc_len];
        prop_assert_eq!(decode_uvarint(&trunc), Err(RtrpError::UnexpectedEof));
    }

    #[test]
    fn prop_svarint_zigzag_roundtrip_and_i32_parity(
        v in prop_oneof![Just(i64::MIN), Just(i64::MAX), Just(-1), Just(0), Just(1), any::<i64>()],
        x32 in any::<i32>(),
    ) {
        prop_assert_eq!(zigzag_decode(zigzag_encode(v)), v);
        let mut buf = Vec::new();
        encode_svarint(v, &mut buf);
        prop_assert_eq!(decode_svarint(&buf), Ok((v, buf.len())));

        let zz32 = u64::from(((x32 << 1) ^ (x32 >> 31)) as u32);
        prop_assert_eq!(zigzag_encode(i64::from(x32)), zz32);
    }

    #[test]
    fn prop_rtrp_roundtrip_all_4_codecs(chunk in arb_valid_chunk()) {
        let wire = encode_chunk(&chunk).unwrap();
        let wh = parse_header(&wire).unwrap();
        prop_assert_eq!(wh.total_wire_len, wire.len());
        let decoded = decode_chunk(&wire).unwrap();
        prop_assert_eq!(decoded, chunk);
    }

    #[test]
    fn prop_rtrp_arbitrary_bytes_no_panic(data in prop::collection::vec(any::<u8>(), 0..=512)) {
        let _ = parse_header(&data);
        let _ = validate_header_and_crc(&data);
        let _ = decode_chunk(&data);
        let _ = decode_stream(&data);
        let _ = read_index(&data);
    }

    #[test]
    fn prop_rtrp_single_bit_flip_detected(
        mut chunk in arb_valid_chunk(),
        bit_seed in any::<usize>(),
    ) {
        chunk.header.has_crc32 = true;
        let mut wire = encode_chunk(&chunk).unwrap();
        let total_bits = wire.len() * 8;
        let bit_idx = bit_seed % total_bits;
        wire[bit_idx / 8] ^= 1 << (bit_idx % 8);
        prop_assert!(decode_chunk(&wire).is_err());
    }

    #[test]
    fn prop_rtrp_zip_bomb_bounded_rejection(
        codec_idx in 0u8..3u8,
        declared in 0u32..=4096u32,
        extra in 1usize..=8192usize,
    ) {
        let actual_len = (declared as usize) + extra;
        let zeros = vec![0u8; actual_len];
        let (flags, compressed) = match codec_idx {
            0 => {
                let mut enc = DeflateEncoder::new(Vec::new(), FlateCompression::fast());
                enc.write_all(&zeros).unwrap();
                (0x12u8, enc.finish().unwrap())
            }
            1 => {
                let mut enc = GzBuilder::new().mtime(0).operating_system(255).write(Vec::new(), FlateCompression::fast());
                enc.write_all(&zeros).unwrap();
                (0x13u8, enc.finish().unwrap())
            }
            _ => (0x11u8, zstd::bulk::compress(&zeros, ZSTD_DEFAULT_LEVEL).unwrap()),
        };

        let wire = craft_raw_frame(flags, declared, &compressed);
        let err = decode_chunk(&wire).expect_err("zip bomb must be rejected");
        prop_assert!(
            matches!(err, RtrpError::DecompressedOverflow { .. }),
            "expected DecompressedOverflow, got {err:?}"
        );
    }

    #[test]
    fn prop_rtrp_privacy_invariant_never_bypassed(
        node_id in 1u32..50_000u32,
        text_sid in 1u32..1000u32,
    ) {
        // 1. WireframeNode masked=true & text=Some(...)
        let bad_node = WireframeNode {
            node_id,
            parent_id: 0,
            kind: NodeKind::Input,
            visible: true,
            masked: true,
            clipped: false,
            clickable: false,
            focused: false,
            checked: false,
            disabled: false,
            x: 0,
            y: 0,
            w: 100,
            h: 40,
            bg_rgba: None,
            fg_rgba: None,
            border: None,
            radius_dp: None,
            opacity: None,
            text: Some(NodeText { text_sid, font_sp: 14, style: 0 }),
            scroll: None,
            test_id_sid: None,
            mask_reason: Some(MaskReason::PasswordInput),
        };
        let chunk = RtrpChunk {
            header: RtrpChunkHeader {
                compression: Compression::None,
                capture_mode: CaptureMode::MobileWireframe,
                has_crc32: true,
                is_final: false,
                has_full_snapshot: true,
                session_id: [1u8; 16],
                window_id: [0u8; 16],
                chunk_seq: 0,
                base_ts_ms: 1_766_289_600_000,
                end_ts_ms: 1_766_289_600_000,
                platform: Platform::Android,
                viewport_w: 360,
                viewport_h: 800,
                density_x100: 200,
                orientation: Orientation::Portrait,
                sdk_ver: "0.1.0".into(),
                extensions: Vec::new(),
            },
            payload: RtrpPayload::Mobile(vec![RtrpRecord {
                delta_ts_ms: 0,
                payload: RecordPayload::Keyframe {
                    windows: vec![WindowSnapshot {
                        win_id: 1,
                        win_flags: 0,
                        x: 0,
                        y: 0,
                        w: 360,
                        h: 800,
                        dim_alpha: 0,
                        nodes: vec![bad_node],
                    }],
                },
            }]),
        };
        prop_assert_eq!(encode_chunk(&chunk), Err(RtrpError::PrivacyViolation { node_id }));

        // 2. Crafted raw wire bytes violating masked=1 && has_text=1 with valid CRC
        let mut kf_body = Vec::new();
        encode_uvarint(1, &mut kf_body);
        encode_uvarint(1, &mut kf_body);
        kf_body.push(0);
        encode_svarint(0, &mut kf_body);
        encode_svarint(0, &mut kf_body);
        encode_uvarint(360, &mut kf_body);
        encode_uvarint(800, &mut kf_body);
        kf_body.push(0);
        encode_uvarint(1, &mut kf_body);
        encode_uvarint(u64::from(node_id), &mut kf_body);
        encode_uvarint(0, &mut kf_body);
        kf_body.push(NodeKind::Input.to_u8());
        kf_body.extend_from_slice(&(NODE_FLAG_VISIBLE | NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT).to_le_bytes());
        encode_svarint(0, &mut kf_body);
        encode_svarint(0, &mut kf_body);
        encode_uvarint(100, &mut kf_body);
        encode_uvarint(40, &mut kf_body);
        encode_uvarint(u64::from(text_sid), &mut kf_body);
        kf_body.push(14);
        kf_body.push(0);

        let mut payload = Vec::new();
        payload.push(RECORD_KEYFRAME);
        encode_uvarint(0, &mut payload);
        encode_uvarint(kf_body.len() as u64, &mut payload);
        payload.extend_from_slice(&kf_body);
        let wire = craft_raw_frame(0x10, payload.len() as u32, &payload);
        prop_assert_eq!(decode_chunk(&wire), Err(RtrpError::PrivacyViolation { node_id }));

        // 3. DeltaFrame NodeUpdate with masked & text
        let bad_delta = RtrpChunk {
            header: chunk.header.clone(),
            payload: RtrpPayload::Mobile(vec![RtrpRecord {
                delta_ts_ms: 10,
                payload: RecordPayload::DeltaFrame {
                    win_id: 1,
                    removed_ids: vec![],
                    added_nodes: vec![],
                    updated_nodes: vec![NodeUpdate {
                        node_id,
                        flags: Some(NODE_FLAG_VISIBLE | NODE_FLAG_MASKED),
                        text: Some(NodeText { text_sid, font_sp: 14, style: 0 }),
                        ..Default::default()
                    }],
                },
            }]),
        };
        prop_assert_eq!(encode_chunk(&bad_delta), Err(RtrpError::PrivacyViolation { node_id }));

        // 4. FLAG_SECURE window with non-empty nodes
        let mut safe_node = WireframeNode {
            node_id,
            parent_id: 0,
            kind: NodeKind::Container,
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
            bg_rgba: None,
            fg_rgba: None,
            border: None,
            radius_dp: None,
            opacity: None,
            text: None,
            scroll: None,
            test_id_sid: None,
            mask_reason: None,
        };
        safe_node.visible = true;
        let bad_secure = RtrpChunk {
            header: chunk.header,
            payload: RtrpPayload::Mobile(vec![RtrpRecord {
                delta_ts_ms: 0,
                payload: RecordPayload::Keyframe {
                    windows: vec![WindowSnapshot {
                        win_id: 1,
                        win_flags: WIN_FLAG_SECURE,
                        x: 0,
                        y: 0,
                        w: 360,
                        h: 800,
                        dim_alpha: 0,
                        nodes: vec![safe_node],
                    }],
                },
            }]),
        };
        prop_assert_eq!(encode_chunk(&bad_secure), Err(RtrpError::PrivacyViolation { node_id: 0 }));
    }

    #[test]
    fn prop_rpack_multi_session_roundtrip_and_range_slice(
        session_count in 1usize..=5usize,
        chunks_per_session in 1usize..=3usize,
        flip_seed in any::<usize>(),
    ) {
        let mut raw_chunks = Vec::new();
        for s in 0..session_count {
            let sid = [(s + 1) as u8; 16];
            // Push chunks in reverse order to verify grouping/sorting!
            for seq in (0..chunks_per_session as u32).rev() {
                let codec = match (s + seq as usize) % 4 {
                    0 => Compression::None,
                    1 => Compression::Zstd,
                    2 => Compression::DeflateRaw,
                    _ => Compression::Gzip,
                };
                let chunk = RtrpChunk {
                    header: RtrpChunkHeader {
                        compression: codec,
                        capture_mode: CaptureMode::MobileWireframe,
                        has_crc32: true,
                        is_final: seq + 1 == chunks_per_session as u32,
                        has_full_snapshot: seq == 0,
                        session_id: sid,
                        window_id: [0u8; 16],
                        chunk_seq: seq,
                        base_ts_ms: 1_766_289_600_000 + u64::from(seq) * 1_000,
                        end_ts_ms: 1_766_289_600_500 + u64::from(seq) * 1_000,
                        platform: Platform::ReactNativeAndroid,
                        viewport_w: 390,
                        viewport_h: 844,
                        density_x100: 300,
                        orientation: Orientation::Portrait,
                        sdk_ver: "0.1.0".into(),
                        extensions: Vec::new(),
                    },
                    payload: RtrpPayload::Mobile(vec![RtrpRecord {
                        delta_ts_ms: u64::from(seq) * 50,
                        payload: RecordPayload::LifecycleEvent {
                            state: LifecycleState::Foreground,
                            dropped_count: seq,
                        },
                    }]),
                };
                raw_chunks.push(encode_chunk(&chunk).unwrap());
            }
        }

        let (pack, manifest) = pack_chunks_grouped(&raw_chunks, 1_766_289_700_000, None).unwrap();
        let idx_mem = read_index(&pack).unwrap();
        let mut cur = Cursor::new(&pack);
        let idx_seek = read_index_from_reader(&mut cur).unwrap();
        prop_assert_eq!(&manifest, &idx_mem);
        prop_assert_eq!(&manifest, &idx_seek);

        // Every entry slice verifies chunk_crc32 and decodes cleanly
        for entry in &manifest.entries {
            let slice = extract_entry_slice(&pack, entry).unwrap();
            prop_assert_eq!(slice.len(), entry.byte_len as usize);
            let decoded = extract_entry_chunk(&pack, entry).unwrap();
            prop_assert_eq!(decoded.header.session_id, entry.session_id);
            prop_assert_eq!(decoded.header.chunk_seq, entry.chunk_seq);
        }

        // Every session has exactly 1 contiguous byte range decoding to ordered chunks 0..chunks_per_session
        for s in 0..session_count {
            let sid = [(s + 1) as u8; 16];
            let ranges = manifest.session_byte_ranges(sid);
            prop_assert_eq!(ranges.len(), 1);
            let r = &ranges[0];
            prop_assert_eq!(r.chunk_count, chunks_per_session as u32);
            let span = &pack[r.byte_offset as usize..(r.byte_offset + r.byte_len) as usize];
            let decoded_stream = decode_stream(span).unwrap();
            prop_assert_eq!(decoded_stream.len(), chunks_per_session);
            for (i, ch) in decoded_stream.iter().enumerate() {
                prop_assert_eq!(ch.header.chunk_seq, i as u32);
            }
        }

        // Any 1-bit flip in header/data/index/tail is detected either by read_index or extract_entry_slice
        let mut corrupted = pack.clone();
        let total_bits = corrupted.len() * 8;
        let bit_idx = flip_seed % total_bits;
        corrupted[bit_idx / 8] ^= 1 << (bit_idx % 8);
        let detected = match read_index(&corrupted) {
            Err(_) => true,
            Ok(m) => {
                m.entries.iter().any(|e| extract_entry_chunk(&corrupted, e).is_err())
                    || m.created_at_ms != manifest.created_at_ms
            }
        };
        prop_assert!(detected);
    }
}

#[test]
fn zstd_exact_cap_overflow_rejected() {
    let over_cap = vec![0u8; MAX_UNCOMPRESSED_LEN as usize + 128];
    let compressed = zstd::bulk::compress(&over_cap, ZSTD_DEFAULT_LEVEL).unwrap();
    let wire = craft_raw_frame(0x11, MAX_UNCOMPRESSED_LEN, &compressed);
    let err = decode_chunk(&wire).expect_err("over-cap zstd must fail");
    assert!(matches!(err, RtrpError::DecompressedOverflow { .. }));
}

#[test]
fn wire_decoded_delta_frame_rejects_privacy_violation_and_inconsistent_flags() {
    use ratata_core::rtrp::{CHG_BG, CHG_FLAGS, CHG_TEXT, RECORD_DELTA_FRAME};

    // 1. Wire-decoded DeltaFrame NodeUpdate with NODE_FLAG_MASKED + CHG_TEXT -> PrivacyViolation
    let mut body = Vec::new();
    encode_uvarint(1, &mut body); // win_id
    encode_uvarint(0, &mut body); // removed
    encode_uvarint(0, &mut body); // added
    encode_uvarint(1, &mut body); // updated
    encode_uvarint(77, &mut body); // node_id
    body.extend_from_slice(&(CHG_FLAGS | CHG_TEXT).to_le_bytes());
    body.extend_from_slice(&(NODE_FLAG_VISIBLE | NODE_FLAG_MASKED).to_le_bytes());
    encode_uvarint(1, &mut body); // text_sid
    body.push(14); // font_sp
    body.push(0); // style

    let mut payload = Vec::new();
    payload.push(RECORD_DELTA_FRAME);
    encode_uvarint(50, &mut payload);
    encode_uvarint(body.len() as u64, &mut payload);
    payload.extend_from_slice(&body);
    let wire = craft_raw_frame(0x10, payload.len() as u32, &payload);
    assert_eq!(
        decode_chunk(&wire),
        Err(RtrpError::PrivacyViolation { node_id: 77 })
    );

    // 2. Wire-decoded DeltaFrame NodeUpdate with CHG_FLAGS (no HAS_BG) + CHG_BG -> InconsistentDeltaFlags
    let mut body2 = Vec::new();
    encode_uvarint(1, &mut body2);
    encode_uvarint(0, &mut body2);
    encode_uvarint(0, &mut body2);
    encode_uvarint(1, &mut body2);
    encode_uvarint(88, &mut body2);
    body2.extend_from_slice(&(CHG_FLAGS | CHG_BG).to_le_bytes());
    body2.extend_from_slice(&NODE_FLAG_VISIBLE.to_le_bytes());
    body2.extend_from_slice(&0x1122_3344u32.to_le_bytes());

    let mut payload2 = Vec::new();
    payload2.push(RECORD_DELTA_FRAME);
    encode_uvarint(50, &mut payload2);
    encode_uvarint(body2.len() as u64, &mut payload2);
    payload2.extend_from_slice(&body2);
    let wire2 = craft_raw_frame(0x10, payload2.len() as u32, &payload2);
    assert_eq!(
        decode_chunk(&wire2),
        Err(RtrpError::InconsistentDeltaFlags { node_id: 88 })
    );
}
