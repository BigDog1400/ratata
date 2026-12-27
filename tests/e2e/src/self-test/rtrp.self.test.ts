import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  DeltaChangeMask,
  DirtyTileFormat,
  LifecycleState,
  MaskReason,
  NavigationType,
  RtrpCaptureMode,
  RtrpCompression,
  RtrpError,
  RtrpOrientation,
  RtrpPlatform,
  SwipeDirection,
  TouchPhase,
  WindowFlag,
  WireframeNodeFlag,
  WireframeNodeKind,
  assertPasswordLengthInvariance,
  buildBadMagicFrame,
  buildBadVersionFrame,
  buildCorruptedCrcFrame,
  buildDeceptiveZipBombFrame,
  buildForbiddenMaskedTextFrame,
  buildGoldenMobileTilesFrame,
  buildGoldenMobileWireframeFrame,
  buildGoldenWebRrwebFrame,
  buildHeaderExtensionFrame,
  buildHeaderZipBombFrame,
  buildOversizedCompressedFrame,
  buildReservedFlagSetFrame,
  buildTruncatedFrame,
  buildUnknownRecordTypeFrame,
  computeCrc32,
  decodeMobileRecords,
  decodeRtrpFrame,
  decodeSvarint,
  decodeUvarint,
  encodeMobileRecords,
  encodeRpackContainer,
  encodeRtrpFrame,
  encodeSvarint,
  encodeUvarint,
  generateUuidV7,
  inspectRpackObject,
  inspectRtrpHeader,
  parseRpackContainer,
  scanBytesForCanaries,
  uuidToBytes,
} from '../harness/rtrp.js';
import { getRepoRoot } from '../harness/server.js';

function expectRtrpCode(fn: () => unknown, expectedCode: string): void {
  try {
    fn();
    throw new Error(`Expected RtrpError(${expectedCode}) but succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(RtrpError);
    expect((err as RtrpError).code).toBe(expectedCode);
  }
}

describe('RTRP v1 Binary Protocol Codec & Privacy Verifier (rtrp.ts)', () => {
  it('verifies exact byte-offset layout per docs/protocol.md § 4.3', () => {
    const sessionId = '01941234-5678-7abc-8def-0123456789ab';
    const windowId = '01941234-0000-7000-8000-000000000002';
    const baseTsMs = 1_766_289_600_000;
    const endTsMs = 1_766_289_605_000;

    const frame = encodeRtrpFrame({
      sessionId,
      windowId,
      chunkSeq: 0x01020304,
      baseTsMs,
      endTsMs,
      platform: RtrpPlatform.RnAndroid,
      captureMode: RtrpCaptureMode.MobileWireframe,
      compression: RtrpCompression.DeflateRaw,
      viewportW: 390,
      viewportH: 844,
      densityX100: 275,
      orientation: RtrpOrientation.LandscapeLeft,
      sdkVer: '0.1.0',
      hasCrc32: true,
      isFinal: true,
      hasFullSnapshot: true,
      mobileRecords: [
        {
          type: 0x09,
          kind: 'LifecycleEvent',
          deltaTsMs: 0,
          state: LifecycleState.Foreground,
          droppedCount: 0,
        },
      ],
    });

    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect([...frame.subarray(0, 4)]).toEqual([0x52, 0x54, 0x52, 0x50]); // "RTRP"
    expect(frame[4]).toBe(1);
    expect(frame[5]).toBe(0x72); // 2 | (0<<2) | 0x10 | 0x20 | 0x40
    expect(view.getUint16(6, true)).toBe(74); // 69 + 5
    expect(Buffer.compare(frame.subarray(8, 24), uuidToBytes(sessionId))).toBe(0);
    expect(Buffer.compare(frame.subarray(24, 40), uuidToBytes(windowId))).toBe(0);
    expect(view.getUint32(40, true)).toBe(0x01020304);
    expect(view.getBigUint64(44, true)).toBe(BigInt(baseTsMs));
    expect(view.getBigUint64(52, true)).toBe(BigInt(endTsMs));
    expect(frame[60]).toBe(4);
    expect(view.getUint16(61, true)).toBe(390);
    expect(view.getUint16(63, true)).toBe(844);
    expect(view.getUint16(65, true)).toBe(275);
    expect(frame[67]).toBe(1);
    expect(frame[68]).toBe(5);
    expect(Buffer.from(frame.subarray(69, 74)).toString('utf8')).toBe('0.1.0');

    const uncompressedLen = view.getUint32(74, true);
    const compressedLen = view.getUint32(78, true);
    expect(uncompressedLen).toBeGreaterThan(0);
    expect(compressedLen).toBeGreaterThan(0);
    expect(frame.byteLength).toBe(82 + compressedLen + 4);

    const crcStored = view.getUint32(82 + compressedLen, true);
    const crcExpected = zlib.crc32(frame.subarray(0, 82 + compressedLen)) >>> 0;
    expect(crcStored).toBe(crcExpected);
  });

  it('encodes and decodes LEB128 uvarint, ZigZag svarint, and IEEE CRC-32 test vectors accurately', () => {
    expect(computeCrc32(Buffer.from('123456789', 'ascii'))).toBe(0xcbf43926);

    const uVectors = [0, 1, 127, 128, 300, 16_384, 0xffffffff, 2 ** 52];
    for (const v of uVectors) {
      const out: number[] = [];
      encodeUvarint(v, out);
      const decoded = decodeUvarint(new Uint8Array(out), 0);
      expect(decoded.value).toBe(v);
      expect(decoded.nextOffset).toBe(out.length);
    }

    const sVectors: Array<[number, number]> = [
      [0, 0],
      [-1, 1],
      [1, 2],
      [-2, 3],
      [2, 4],
      [-64, 127],
      [64, 128],
      [-2_147_483_648, 4_294_967_295],
      [2_147_483_647, 4_294_967_294],
    ];
    for (const [signedVal, expectedZigzag] of sVectors) {
      const out: number[] = [];
      encodeSvarint(signedVal, out);
      const zigzag = decodeUvarint(new Uint8Array(out), 0).value;
      expect(zigzag).toBe(expectedZigzag);
      const decoded = decodeSvarint(new Uint8Array(out), 0);
      expect(decoded.value).toBe(signedVal);
    }
  });

  it('round-trips all 4 compression codecs (incl. fzstd cross-check), all 3 capture modes, all 12 mobile records, and non-zero byteOffset slices', () => {
    for (const compression of [
      RtrpCompression.None,
      RtrpCompression.Zstd,
      RtrpCompression.DeflateRaw,
      RtrpCompression.Gzip,
    ]) {
      const golden = buildGoldenMobileWireframeFrame({ compression });
      // Slice from a padded buffer to prove non-zero byteOffset DataView safety!
      const padded = new Uint8Array(golden.bytes.byteLength + 37);
      padded.set(golden.bytes, 19);
      const subSlice = padded.subarray(19, 19 + golden.bytes.byteLength);

      const decoded = decodeRtrpFrame(subSlice, { verifyFzstd: true });
      expect(decoded.header.sessionId).toBe(golden.sessionId);
      expect(decoded.header.flags.compression).toBe(compression);
      if (compression === RtrpCompression.Zstd) {
        expect(decoded.fzstdVerified).toBe(true);
      }
      expect(decoded.mobileRecords?.length).toBe(golden.records.length);
      // 1-based string table invariant: sid=0 is ALWAYS ""
      expect(decoded.stringTable?.[0]).toBe('');
      expect(decoded.stringTable?.[1]).toBe('Android 14');
      expect(decoded.stringTable?.[8]).toBe('/checkout');
      const swipeRec = decoded.mobileRecords?.find(
        (r) => r.kind === 'TouchEvent' && r.phase === TouchPhase.Swipe,
      );
      expect(swipeRec?.kind === 'TouchEvent' ? swipeRec.swipe?.direction : undefined).toBe(
        SwipeDirection.Left,
      );
      const navRec = decoded.mobileRecords?.find((r) => r.kind === 'NavigationEvent');
      expect(navRec?.kind === 'NavigationEvent' ? navRec.navType : undefined).toBe(
        NavigationType.Push,
      );
    }

    // Mobile tiles mode (0x08 DirtyTileFrame)
    const tiles = buildGoldenMobileTilesFrame({ compression: RtrpCompression.Zstd });
    const decodedTiles = decodeRtrpFrame(tiles.bytes, { verifyFzstd: true });
    expect(decodedTiles.header.flags.captureMode).toBe(RtrpCaptureMode.MobileWireframeTiles);
    const tileRec = decodedTiles.mobileRecords?.[0];
    expect(tileRec?.kind).toBe('DirtyTileFrame');
    if (tileRec?.kind === 'DirtyTileFrame') {
      expect(tileRec.winId).toBe(1);
      expect(tileRec.fmt).toBe(DirtyTileFormat.Webp);
      expect(tileRec.scaleX100).toBe(50);
      expect(tileRec.tiles).toHaveLength(1);
    }

    // Web rrweb NDJSON mode (capture_mode = 2)
    const web = buildGoldenWebRrwebFrame({ compression: RtrpCompression.Gzip });
    const decodedWeb = decodeRtrpFrame(web.bytes);
    expect(decodedWeb.header.flags.captureMode).toBe(RtrpCaptureMode.WebRrwebNdjson);
    expect(decodedWeb.rrwebEvents?.length).toBe(3);
    expect(decodedWeb.rrwebEvents?.[0]?.type).toBe(4);
  });

  it('supports forward compatibility for unknown record types (0x7E) and header extension bytes', () => {
    const unknownFrame = buildUnknownRecordTypeFrame({ unknownType: 0x7e });
    const decodedUnknown = decodeRtrpFrame(unknownFrame);
    expect(decodedUnknown.mobileRecords?.map((r) => r.kind)).toEqual([
      'Keyframe',
      'Unknown',
      'TouchEvent',
    ]);
    expect(decodedUnknown.mobileRecords?.[1]?.type).toBe(0x7e);

    const extBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const extFrame = buildHeaderExtensionFrame(extBytes);
    const decodedExt = decodeRtrpFrame(extFrame);
    expect(Buffer.compare(decodedExt.header.headerExtension, extBytes)).toBe(0);
    expect(decodedExt.mobileRecords?.length).toBeGreaterThan(5);
  });

  it('rejects all adversarial & corrupt frames (header zip-bomb, deceptive 3 MiB zip-bomb, oversized, bad magic/ver/CRC, reserved flag, truncated, masked+text)', () => {
    expectRtrpCode(() => inspectRtrpHeader(buildHeaderZipBombFrame()), 'UNCOMPRESSED_LEN_EXCEEDS_CAP');

    // Deceptive zip-bomb: header claims 1024 B, CRC is 100% valid, but expands to 3 MiB!
    const deceptive = buildDeceptiveZipBombFrame();
    const deceptiveInspect = inspectRtrpHeader(deceptive);
    expect(deceptiveInspect.crc32Valid).toBe(true);
    expect(deceptiveInspect.header.uncompressedLen).toBe(1_024);
    expectRtrpCode(() => decodeRtrpFrame(deceptive), 'ZIP_BOMB_DETECTED');

    expectRtrpCode(() => inspectRtrpHeader(buildOversizedCompressedFrame()), 'COMPRESSED_LEN_EXCEEDS_CAP');
    expectRtrpCode(() => decodeRtrpFrame(buildBadMagicFrame()), 'INVALID_MAGIC');
    expectRtrpCode(() => decodeRtrpFrame(buildBadVersionFrame(99)), 'UNSUPPORTED_VERSION');
    expectRtrpCode(() => decodeRtrpFrame(buildCorruptedCrcFrame()), 'CRC32_MISMATCH');
    expectRtrpCode(
      () => decodeRtrpFrame(buildCorruptedCrcFrame({ flipPayloadInstead: true })),
      'CRC32_MISMATCH',
    );
    expectRtrpCode(() => decodeRtrpFrame(buildReservedFlagSetFrame()), 'RESERVED_FLAG_SET');

    const valid = buildGoldenMobileWireframeFrame().bytes;
    expectRtrpCode(() => decodeRtrpFrame(buildTruncatedFrame(valid, 4)), 'TRUNCATED_PREFIX');
    expectRtrpCode(() => decodeRtrpFrame(buildTruncatedFrame(valid, 20)), 'TRUNCATED_HEADER');
    expectRtrpCode(
      () => decodeRtrpFrame(buildTruncatedFrame(valid, valid.byteLength - 2)),
      'TRUNCATED_FRAME',
    );

    const forbidden = buildForbiddenMaskedTextFrame({ canaryText: 'SECRET_MASKED_LEAK_77' });
    expectRtrpCode(() => decodeRtrpFrame(forbidden), 'FORBIDDEN_MASKED_TEXT');

    const scanForbidden = scanBytesForCanaries(forbidden, ['SECRET_MASKED_LEAK_77']);
    expect(scanForbidden.clean).toBe(false);
    expect(scanForbidden.leaks.length).toBeGreaterThan(0);
    expect(scanForbidden.maskedTextViolations.length).toBe(1);
  });

  it('inspects multi-session .rpack bundles (concat & Zstd-wrapped) and verifies privacy zero-leak + password-length invariance', () => {
    const s1 = buildGoldenWebRrwebFrame({ compression: RtrpCompression.Zstd });
    const s2 = buildGoldenMobileWireframeFrame({ compression: RtrpCompression.Zstd });
    const concatRpack = Buffer.concat([s1.bytes, s2.bytes]);

    const concatInspected = inspectRpackObject(concatRpack);
    expect(concatInspected.format).toBe('rtrp-concat');
    expect(concatInspected.frames).toHaveLength(2);
    expect(concatInspected.sessionIds).toEqual([s1.sessionId, s2.sessionId]);
    expect(concatInspected.fzstdVerified).toBe(true);

    // Range-slicing exact frame offsets decodes each session losslessly
    const secondMeta = concatInspected.frames[1];
    expect(secondMeta).toBeDefined();
    if (secondMeta !== undefined) {
      const sliced = concatRpack.subarray(
        secondMeta.byteOffset,
        secondMeta.byteOffset + secondMeta.byteLength,
      );
      expect(decodeRtrpFrame(sliced).header.sessionId).toBe(s2.sessionId);
    }

    // Zstd-wrapped .rpack
    const zstdWrapped = zlib.zstdCompressSync(concatRpack);
    const wrappedInspected = inspectRpackObject(zstdWrapped);
    expect(wrappedInspected.format).toBe('zstd-wrapped-rtrp');
    expect(wrappedInspected.frames).toHaveLength(2);
    expect(wrappedInspected.fzstdVerified).toBe(true);

    // Canary inside compressed Zstd web frame MUST be caught even when invisible on raw wire
    const canary = 'CANARY_SECRET_4242_CARD_4111';
    const leakyFrame = buildGoldenWebRrwebFrame({
      compression: RtrpCompression.Zstd,
      events: [{ type: 3, timestamp: 1000, data: { text: canary } }],
    }).bytes;
    const leakScan = scanBytesForCanaries(leakyFrame, [canary]);
    expect(leakScan.clean).toBe(false);
    expect(leakScan.leaks.some((l) => l.layer.startsWith('decompressed-rtrp'))).toBe(true);

    // Password-length invariance: 4-char vs 40-char masked input produces byte-identical frames
    const sharedSid = generateUuidV7();
    const sharedWid = generateUuidV7();
    const buildMaskedPasswordFrame = (): Uint8Array =>
      encodeRtrpFrame({
        sessionId: sharedSid,
        windowId: sharedWid,
        chunkSeq: 0,
        baseTsMs: 1_766_289_600_000,
        endTsMs: 1_766_289_601_000,
        platform: RtrpPlatform.RnAndroid,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 390,
        viewportH: 844,
        mobileRecords: [
          {
            type: 0x01,
            kind: 'Keyframe',
            deltaTsMs: 0,
            windows: [
              {
                winId: 1,
                winFlags: WindowFlag.IsFocused,
                x: 0,
                y: 0,
                w: 390,
                h: 844,
                dimAlpha: 0,
                nodes: [
                  {
                    nodeId: 1,
                    parentId: 0,
                    kind: WireframeNodeKind.Input,
                    flags:
                      WireframeNodeFlag.Visible |
                      WireframeNodeFlag.Masked |
                      WireframeNodeFlag.HasMaskReason,
                    x: 20,
                    y: 100,
                    w: 350,
                    h: 48,
                    maskReason: MaskReason.PasswordInput,
                  },
                ],
              },
            ],
          },
        ],
      });

    const shortPwFrame = buildMaskedPasswordFrame();
    const longPwFrame = buildMaskedPasswordFrame();
    expect(() =>
      assertPasswordLengthInvariance(shortPwFrame, longPwFrame, ['abc1', 'SuperLongPassword!1234567890']),
    ).not.toThrow();

    // Positive control: leaking password length via different string payload MUST fail invariance
    const leakyShort = encodeRtrpFrame({
      sessionId: sharedSid,
      windowId: sharedWid,
      chunkSeq: 0,
      baseTsMs: 1_766_289_600_000,
      endTsMs: 1_766_289_601_000,
      platform: RtrpPlatform.RnAndroid,
      captureMode: RtrpCaptureMode.MobileWireframe,
      compression: RtrpCompression.DeflateRaw,
      viewportW: 390,
      viewportH: 844,
      mobileRecords: [
        { type: 0x0f, kind: 'StringTableAppend', deltaTsMs: 0, strings: ['****'] },
      ],
    });
    const leakyLong = encodeRtrpFrame({
      sessionId: sharedSid,
      windowId: sharedWid,
      chunkSeq: 0,
      baseTsMs: 1_766_289_600_000,
      endTsMs: 1_766_289_601_000,
      platform: RtrpPlatform.RnAndroid,
      captureMode: RtrpCaptureMode.MobileWireframe,
      compression: RtrpCompression.DeflateRaw,
      viewportW: 390,
      viewportH: 844,
      mobileRecords: [
        { type: 0x0f, kind: 'StringTableAppend', deltaTsMs: 0, strings: ['*'.repeat(40)] },
      ],
    });
    expect(() =>
      assertPasswordLengthInvariance(leakyShort, leakyLong, ['abc1', 'SuperLongPassword!1234567890']),
    ).toThrow(RtrpError);
  });

  it('cross-decodes and re-encodes all published spec/rtrp-vectors/ golden valid & invalid binary vectors bit-for-bit', () => {
    const vecDir = path.join(getRepoRoot(), 'spec', 'rtrp-vectors');
    const manifestPath = path.join(vecDir, 'manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      readonly valid: readonly {
        readonly name: string;
        readonly file: string;
        readonly expected_json: string;
        readonly uncompressed_payload_sha256: string;
        readonly deterministic_wire_bytes: boolean;
      }[];
      readonly invalid: readonly {
        readonly name: string;
        readonly file: string;
        readonly expected_error: string;
      }[];
    };

    expect(manifest.valid.length).toBeGreaterThanOrEqual(6);
    expect(manifest.invalid.length).toBeGreaterThanOrEqual(11);

    for (const v of manifest.valid) {
      const raw = fs.readFileSync(path.join(vecDir, v.file));
      const expected = JSON.parse(fs.readFileSync(path.join(vecDir, v.expected_json), 'utf8')) as {
        readonly header: {
          readonly session_id: string;
          readonly window_id: string;
          readonly chunk_seq: number;
          readonly base_ts_ms: number;
          readonly end_ts_ms: number;
          readonly sdk_ver: string;
        };
        readonly payload: { readonly kind: string; readonly data: readonly unknown[] };
      };

      const decoded = decodeRtrpFrame(raw, { verifyFzstd: true });
      expect(decoded.header.sessionId, v.name).toBe(expected.header.session_id);
      expect(decoded.header.windowId, v.name).toBe(expected.header.window_id);
      expect(decoded.header.chunkSeq, v.name).toBe(expected.header.chunk_seq);
      expect(decoded.header.baseTsMs, v.name).toBe(expected.header.base_ts_ms);
      expect(decoded.header.endTsMs, v.name).toBe(expected.header.end_ts_ms);
      expect(decoded.header.sdkVer, v.name).toBe(expected.header.sdk_ver);

      const reencoded = encodeRtrpFrame({
        sessionId: decoded.header.sessionId,
        windowId: decoded.header.windowId,
        chunkSeq: decoded.header.chunkSeq,
        baseTsMs: decoded.header.baseTsMs,
        endTsMs: decoded.header.endTsMs,
        platform: decoded.header.platform,
        captureMode: decoded.header.flags.captureMode,
        compression: decoded.header.flags.compression,
        viewportW: decoded.header.viewportW,
        viewportH: decoded.header.viewportH,
        densityX100: decoded.header.densityX100,
        orientation: decoded.header.orientation,
        sdkVer: decoded.header.sdkVer,
        hasCrc32: decoded.header.flags.hasCrc32,
        isFinal: decoded.header.flags.isFinal,
        hasFullSnapshot: decoded.header.flags.hasFullSnapshot,
        headerExtension: decoded.header.headerExtension,
        mobileRecords: decoded.mobileRecords,
        rrwebEvents: decoded.rrwebEvents,
      });

      if (v.deterministic_wire_bytes) {
        expect(Buffer.compare(raw, reencoded), `${v.name} deterministic wire bytes`).toBe(0);
      }

      const reDecoded = decodeRtrpFrame(reencoded, { verifyFzstd: true });
      const actualPayloadSha = createHash('sha256').update(reDecoded.rawPayload).digest('hex');
      if (v.name !== '04_web_rrweb_gzip') {
        expect(actualPayloadSha, `${v.name} uncompressed payload sha256`).toBe(
          v.uncompressed_payload_sha256,
        );
      } else {
        expect(reDecoded.rrwebEvents?.length).toBe(expected.payload.data.length);
      }

      if (v.name === '02_mobile_full_session_deflate') {
        expect(decoded.mobileRecords).toHaveLength(13);
        expect(decoded.stringTable?.[0]).toBe('');
        expect(decoded.stringTable?.[4]).toBe('Café ✓');
      }
    }

    const expectedCodeMap: Record<string, string> = {
      invalid_magic: 'INVALID_MAGIC',
      unsupported_version: 'UNSUPPORTED_VERSION',
      crc_mismatch: 'CRC32_MISMATCH',
      reserved_flag_bit_set: 'RESERVED_FLAG_SET',
      invalid_capture_mode: 'INVALID_CAPTURE_MODE',
      uncompressed_too_large: 'UNCOMPRESSED_LEN_EXCEEDS_CAP',
      compressed_too_large: 'COMPRESSED_LEN_EXCEEDS_CAP',
      decompressed_overflow: 'ZIP_BOMB_DETECTED',
      privacy_violation: 'FORBIDDEN_MASKED_TEXT',
      inconsistent_delta_flags: 'INCONSISTENT_DELTA_FLAGS',
      truncated: 'TRUNCATED_FRAME',
    };

    for (const inv of manifest.invalid) {
      const raw = fs.readFileSync(path.join(vecDir, inv.file));
      const mapped = expectedCodeMap[inv.expected_error];
      expect(mapped, inv.name).toBeDefined();
      expectRtrpCode(() => decodeRtrpFrame(raw, { verifyFzstd: true }), mapped ?? '');
    }
  });

  it('enforces WIN_FLAG_SECURE zero-node invariant, DeltaFrame NodeUpdate privacy/consistency/reserved-mask checks, and exact record byte consumption', () => {
    // 1. WIN_FLAG_SECURE (0x02) with node_count > 0 MUST fail on encode and strict decode
    const secureWithNodes = [
      {
        type: 0x01 as const,
        kind: 'Keyframe' as const,
        deltaTsMs: 0,
        windows: [
          {
            winId: 9,
            winFlags: WindowFlag.IsSecure,
            x: 0,
            y: 0,
            w: 390,
            h: 844,
            dimAlpha: 255,
            nodes: [
              {
                nodeId: 1,
                parentId: 0,
                kind: WireframeNodeKind.Container,
                flags: WireframeNodeFlag.Visible,
                x: 0,
                y: 0,
                w: 390,
                h: 844,
              },
            ],
          },
        ],
      },
    ];
    expectRtrpCode(() => encodeMobileRecords(secureWithNodes), 'FORBIDDEN_MASKED_TEXT');
    const rawSecureLeak = encodeMobileRecords(secureWithNodes, { allowForbiddenMaskedText: true });
    expectRtrpCode(
      () => decodeMobileRecords(rawSecureLeak, { strictPrivacyInvariant: true }),
      'FORBIDDEN_MASKED_TEXT',
    );
    const nonStrictSecure = decodeMobileRecords(rawSecureLeak, { strictPrivacyInvariant: false });
    expect(nonStrictSecure.privacyViolations).toHaveLength(1);
    const kfRec = nonStrictSecure.records[0];
    expect(kfRec?.kind === 'Keyframe' ? kfRec.windows[0]?.nodes : undefined).toEqual([]);

    // 2. DeltaFrame NodeUpdate: Masked + CHG_TEXT -> FORBIDDEN_MASKED_TEXT
    const maskedDeltaUpdate = [
      {
        type: 0x02 as const,
        kind: 'DeltaFrame' as const,
        deltaTsMs: 10,
        winId: 1,
        removedIds: [],
        addedNodes: [],
        updatedNodes: [
          {
            nodeId: 2,
            flags: WireframeNodeFlag.Visible | WireframeNodeFlag.Masked | WireframeNodeFlag.HasText,
            text: { textSid: 1, fontSp: 14, style: 0 },
          },
        ],
      },
    ];
    expectRtrpCode(() => encodeMobileRecords(maskedDeltaUpdate), 'FORBIDDEN_MASKED_TEXT');
    const rawMaskedDelta = encodeMobileRecords(maskedDeltaUpdate, { allowForbiddenMaskedText: true });
    expectRtrpCode(
      () => decodeMobileRecords(rawMaskedDelta, { strictPrivacyInvariant: true }),
      'FORBIDDEN_MASKED_TEXT',
    );

    // 3. DeltaFrame NodeUpdate: CHG_FLAGS without HAS_TEXT + CHG_TEXT -> INCONSISTENT_DELTA_FLAGS
    expectRtrpCode(
      () =>
        encodeMobileRecords([
          {
            type: 0x02,
            kind: 'DeltaFrame',
            deltaTsMs: 20,
            winId: 1,
            removedIds: [],
            addedNodes: [],
            updatedNodes: [
              {
                nodeId: 2,
                flags: WireframeNodeFlag.Visible,
                text: { textSid: 1, fontSp: 14, style: 0 },
              },
            ],
          },
        ]),
      'INCONSISTENT_DELTA_FLAGS',
    );

    // 4. DeltaFrame NodeUpdate with reserved changed_mask bit 14/15 set -> RESERVED_DELTA_MASK_BIT_SET
    const badDeltaPayload = new Uint8Array([
      0x02, // DeltaFrame
      0x00, // delta_ts_ms = 0
      0x08, // payload_len = 8
      0x01, // win_id = 1
      0x00, // removed_count = 0
      0x00, // added_count = 0
      0x01, // updated_count = 1
      0x02, // node_id = 2
      0x00, // changed_mask lo
      (DeltaChangeMask.ReservedMask >>> 8) & 0xff, // changed_mask hi (0xc0)
      0x00, // padding
    ]);
    expectRtrpCode(() => decodeMobileRecords(badDeltaPayload), 'RESERVED_DELTA_MASK_BIT_SET');

    // 5. Known record with trailing unconsumed bytes -> TRAILING_RECORD_BYTES
    const trailingLifecycle = new Uint8Array([
      0x09, // LifecycleEvent
      0x00, // delta_ts_ms = 0
      0x03, // payload_len = 3 (LifecycleEvent only consumes 2 bytes: state + droppedCount=0)
      0x00, // state = foreground
      0x00, // droppedCount = 0
      0xff, // extra trailing garbage
    ]);
    expectRtrpCode(() => decodeMobileRecords(trailingLifecycle), 'TRAILING_RECORD_BYTES');
  });

  it('enforces header end_ts_ms >= base_ts_ms, compression=none length equality, tight decompression cap, empty compressed frames, and default platform derivation', () => {
    const sid = generateUuidV7();
    const wid = generateUuidV7();

    // 1. end_ts_ms < base_ts_ms rejected on encode & raw header inspection
    expectRtrpCode(
      () =>
        encodeRtrpFrame({
          sessionId: sid,
          windowId: wid,
          chunkSeq: 0,
          baseTsMs: 2_000,
          endTsMs: 1_000,
          platform: RtrpPlatform.Android,
          captureMode: RtrpCaptureMode.MobileWireframe,
          compression: RtrpCompression.None,
          viewportW: 390,
          viewportH: 844,
          mobileRecords: [],
        }),
      'INVALID_TIME_RANGE',
    );

    const validNone = encodeRtrpFrame({
      sessionId: sid,
      windowId: wid,
      chunkSeq: 0,
      baseTsMs: 2_000,
      endTsMs: 3_000,
      platform: RtrpPlatform.Android,
      captureMode: RtrpCaptureMode.MobileWireframe,
      compression: RtrpCompression.None,
      viewportW: 390,
      viewportH: 844,
      mobileRecords: [],
    });

    const flippedRange = Uint8Array.from(validNone);
    new DataView(flippedRange.buffer).setBigUint64(52, 1_500n, true);
    expectRtrpCode(() => inspectRtrpHeader(flippedRange), 'INVALID_TIME_RANGE');

    // 2. compression=None with compressed_len != uncompressed_len -> LENGTH_MISMATCH
    const mismatchedNone = Uint8Array.from(validNone);
    new DataView(mismatchedNone.buffer).setUint32(69 + 5, 16, true); // uncompressed_len=16, compressed_len=0
    expectRtrpCode(() => inspectRtrpHeader(mismatchedNone), 'LENGTH_MISMATCH');

    // 3. Tight decompression cap: claimed 1024 B, actual 4096 B (<= 2 MiB) fails immediately with ZIP_BOMB_DETECTED
    const subtleOverflow = buildDeceptiveZipBombFrame({
      claimedUncompressedLen: 1_024,
      actualExpandedLen: 4_096,
      compression: RtrpCompression.DeflateRaw,
    });
    expect(inspectRtrpHeader(subtleOverflow).header.platform).toBe(RtrpPlatform.Android);
    expectRtrpCode(() => decodeRtrpFrame(subtleOverflow), 'ZIP_BOMB_DETECTED');

    // 4. Under-sized expansion: claimed 4096 B, actual 512 B -> UNCOMPRESSED_LEN_MISMATCH
    const underExpanded = buildDeceptiveZipBombFrame({
      claimedUncompressedLen: 4_096,
      actualExpandedLen: 512,
      compression: RtrpCompression.Gzip,
    });
    expectRtrpCode(() => decodeRtrpFrame(underExpanded), 'UNCOMPRESSED_LEN_MISMATCH');

    // 5. Empty compressed payload (uncompressed_len = 0) works across all 4 codecs without ERR_OUT_OF_RANGE
    for (const compression of [
      RtrpCompression.None,
      RtrpCompression.Zstd,
      RtrpCompression.DeflateRaw,
      RtrpCompression.Gzip,
    ]) {
      const emptyFrame = encodeRtrpFrame({
        sessionId: sid,
        windowId: wid,
        chunkSeq: 0,
        baseTsMs: 2_000,
        endTsMs: 2_000,
        platform: RtrpPlatform.Android,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression,
        viewportW: 390,
        viewportH: 844,
        mobileRecords: [],
      });
      const decoded = decodeRtrpFrame(emptyFrame, { verifyFzstd: true });
      expect(decoded.rawPayload.byteLength).toBe(0);
      expect(decoded.mobileRecords).toEqual([]);
    }
  });

  it('encodes, parses, Range-slices, and rejects corrupted canonical "RPAK"/"KAPR" .rpack containers per docs/protocol.md § 5', () => {
    const s1 = buildGoldenWebRrwebFrame({ compression: RtrpCompression.Gzip });
    const s2 = buildGoldenMobileWireframeFrame({ compression: RtrpCompression.DeflateRaw });
    const rpackBytes = encodeRpackContainer([s1.bytes, s2.bytes], {
      createdAtMs: 1_766_289_700_000,
      hasIndexCrc32: true,
    });

    const parsed = parseRpackContainer(rpackBytes, { verifyFzstd: true });
    expect(parsed.header.version).toBe(1);
    expect(parsed.header.hasIndexCrc32).toBe(true);
    expect(parsed.header.createdAtMs).toBe(1_766_289_700_000);
    expect(parsed.indexCrcValid).toBe(true);
    expect(parsed.indexEntries).toHaveLength(2);
    expect(parsed.indexEntries[0]?.sessionId).toBe(s1.sessionId);
    expect(parsed.indexEntries[1]?.sessionId).toBe(s2.sessionId);

    // Exact Range slice per index entry decodes directly via decodeRtrpFrame
    const entry1 = parsed.indexEntries[1];
    expect(entry1).toBeDefined();
    if (entry1 !== undefined) {
      const sliced = rpackBytes.subarray(entry1.byteOffset, entry1.byteOffset + entry1.byteLen);
      expect(decodeRtrpFrame(sliced).header.sessionId).toBe(s2.sessionId);
    }

    // inspectRpackObject identifies format='rpak' and populates rpak metadata
    const inspected = inspectRpackObject(rpackBytes);
    expect(inspected.format).toBe('rpak');
    expect(inspected.sessionIds).toEqual([s1.sessionId, s2.sessionId]);
    expect(inspected.rpakIndexCrcValid).toBe(true);
    expect(inspected.rpakEntries).toHaveLength(2);

    // Corrupt index_crc32 -> CRC32_MISMATCH
    const badIndexCrc = Uint8Array.from(rpackBytes);
    const crcIdx = badIndexCrc.byteLength - 24 + 12;
    badIndexCrc[crcIdx] = (badIndexCrc[crcIdx] ?? 0) ^ 0xff;
    expectRtrpCode(() => parseRpackContainer(badIndexCrc), 'CRC32_MISMATCH');

    // Corrupt "KAPR" tail magic -> INVALID_RPACK
    const badTail = Uint8Array.from(rpackBytes);
    const tailMagicIdx = badTail.byteLength - 8;
    badTail[tailMagicIdx] = 0x58;
    expectRtrpCode(() => parseRpackContainer(badTail), 'INVALID_RPACK');
  });

  it('decodes multi-frame concatenated Zstd .rpack streams without dropping sessions 2..N, bounds Zstd bombs, and catches Session-2 compressed canary leaks', () => {
    const secretCanary = 'SESSION2_SECRET_CANARY_999';
    const s1 = buildGoldenWebRrwebFrame({ compression: RtrpCompression.DeflateRaw });
    const s2 = buildGoldenMobileWireframeFrame({
      compression: RtrpCompression.DeflateRaw,
      extraRecords: [
        {
          type: 0x0f,
          kind: 'StringTableAppend',
          deltaTsMs: 4_000,
          strings: [secretCanary],
        },
      ],
    });

    const multiZstd = Buffer.concat([
      zlib.zstdCompressSync(s1.bytes),
      zlib.zstdCompressSync(s2.bytes),
    ]);

    const inspected = inspectRpackObject(multiZstd);
    expect(inspected.format).toBe('zstd-wrapped-rtrp');
    expect(inspected.frames).toHaveLength(2);
    expect(inspected.sessionIds).toEqual([s1.sessionId, s2.sessionId]);
    expect(inspected.fzstdVerified).toBe(true);

    // Canary inside Session 2's DeflateRaw RTRP inside 2nd concatenated Zstd frame MUST be caught!
    const scan = scanBytesForCanaries(multiZstd, [secretCanary]);
    expect(scan.clean).toBe(false);
    expect(scan.leaks.some((l) => l.canary === secretCanary)).toBe(true);

    // Tiny Frame 1 + 2 MiB Zstd bomb Frame 2 must abort within maxDecompressedBytes without unbounded fzstd
    const tinyZ1 = zlib.zstdCompressSync(Buffer.from('tiny'));
    const bombZ2 = zlib.zstdCompressSync(Buffer.alloc(1024 * 1024));
    const mixedBomb = Buffer.concat([tinyZ1, bombZ2]);
    expectRtrpCode(
      () => inspectRpackObject(mixedBomb, { maxDecompressedBytes: 64 * 1024 }),
      'ZIP_BOMB_DETECTED',
    );
  });

  it('detects utf8-lower and base64-unpadded canary leaks in scanBytesForCanaries (parity with assertions.ts)', () => {
    const canary = 'MySecretCanary7!'; // base64 has trailing "==" padding -> unpadded differs
    const lowerLeak = canary.toLowerCase();
    const unpaddedB64Leak = Buffer.from(canary, 'utf8').toString('base64').replace(/=+$/, '');
    expect(unpaddedB64Leak).not.toBe(Buffer.from(canary, 'utf8').toString('base64'));

    // 1. Lowercase leak in raw wire AND compressed RTRP frame
    const rawLowerScan = scanBytesForCanaries(Buffer.from(`prefix ${lowerLeak} suffix`, 'utf8'), [
      canary,
    ]);
    expect(rawLowerScan.clean).toBe(false);
    expect(rawLowerScan.leaks.some((l) => l.encoding === 'utf8-lower')).toBe(true);

    const compLowerFrame = buildGoldenWebRrwebFrame({
      compression: RtrpCompression.DeflateRaw,
      events: [{ type: 3, timestamp: 1000, data: { note: lowerLeak } }],
    }).bytes;
    const compLowerScan = scanBytesForCanaries(compLowerFrame, [canary]);
    expect(compLowerScan.clean).toBe(false);
    expect(compLowerScan.leaks.some((l) => l.encoding === 'utf8-lower')).toBe(true);

    // 2. Unpadded Base64 leak in raw wire AND compressed RTRP frame
    const rawB64Scan = scanBytesForCanaries(Buffer.from(`blob:${unpaddedB64Leak}:end`, 'utf8'), [
      canary,
    ]);
    expect(rawB64Scan.clean).toBe(false);
    expect(rawB64Scan.leaks.some((l) => l.encoding === 'base64-unpadded')).toBe(true);

    const compB64Frame = buildGoldenWebRrwebFrame({
      compression: RtrpCompression.Zstd,
      events: [{ type: 3, timestamp: 1000, data: { blob: unpaddedB64Leak } }],
    }).bytes;
    const compB64Scan = scanBytesForCanaries(compB64Frame, [canary]);
    expect(compB64Scan.clean).toBe(false);
    expect(compB64Scan.leaks.some((l) => l.encoding === 'base64-unpadded')).toBe(true);
  });

  it('catches canaries inside corrupted-CRC Zstd & Gzip RTRP frames and custom containers wrapping embedded Zstd/RPAK streams with trailing bytes', () => {
    // 1. Corrupted-CRC Zstd RTRP frame (4-byte trailing CRC after Zstd payload MUST NOT discard decompressed canary)
    const zstdCanary = 'CANARY_ZSTD_TRAIL_991';
    const validZstdFrame = buildGoldenWebRrwebFrame({
      compression: RtrpCompression.Zstd,
      events: [{ type: 3, timestamp: 1_000, data: { secret: zstdCanary.repeat(3) } }],
    }).bytes;
    const corruptCrcZstd = Uint8Array.from(validZstdFrame);
    corruptCrcZstd[corruptCrcZstd.byteLength - 1] = (corruptCrcZstd[corruptCrcZstd.byteLength - 1] ?? 0) ^ 0xff;
    expectRtrpCode(() => decodeRtrpFrame(corruptCrcZstd), 'CRC32_MISMATCH');
    const zstdScan = scanBytesForCanaries(corruptCrcZstd, [zstdCanary]);
    expect(zstdScan.clean).toBe(false);
    expect(zstdScan.leaks.some((l) => l.canary === zstdCanary && l.layer.startsWith('embedded-zstd@'))).toBe(true);

    // 2. Corrupted-CRC Gzip RTRP frame (4-byte trailing CRC after Gzip member MUST NOT discard decompressed canary)
    const gzipCanary = 'CANARY_GZIP_TRAIL_772';
    const validGzipFrame = buildGoldenWebRrwebFrame({
      compression: RtrpCompression.Gzip,
      events: [{ type: 3, timestamp: 1_000, data: { secret: gzipCanary.repeat(3) } }],
    }).bytes;
    const corruptCrcGzip = Uint8Array.from(validGzipFrame);
    corruptCrcGzip[corruptCrcGzip.byteLength - 1] = (corruptCrcGzip[corruptCrcGzip.byteLength - 1] ?? 0) ^ 0xff;
    expectRtrpCode(() => decodeRtrpFrame(corruptCrcGzip), 'CRC32_MISMATCH');
    const gzipScan = scanBytesForCanaries(corruptCrcGzip, [gzipCanary]);
    expect(gzipScan.clean).toBe(false);
    expect(gzipScan.leaks.some((l) => l.canary === gzipCanary && l.layer.startsWith('embedded-gzip@'))).toBe(true);

    // 3. Custom container [CUSTOM_HDR][zstd(f1+f2)][CUSTOM_TAIL] with canary in f2 (DeflateRaw)
    const tailCanary = 'CANARY_WRAPPED_F2_883';
    const f1 = buildGoldenWebRrwebFrame({ compression: RtrpCompression.DeflateRaw });
    const f2 = buildGoldenMobileWireframeFrame({
      compression: RtrpCompression.DeflateRaw,
      extraRecords: [
        {
          type: 0x0f,
          kind: 'StringTableAppend',
          deltaTsMs: 2_500,
          strings: [tailCanary],
        },
      ],
    });
    const customWrapped = Buffer.concat([
      Buffer.from('CUSTOM_HDR_V1\x00\x01\x02', 'binary'),
      zlib.zstdCompressSync(Buffer.concat([f1.bytes, f2.bytes])),
      Buffer.from('CUSTOM_TAIL_FOOTER_BYTES', 'ascii'),
    ]);
    const wrappedInspect = inspectRpackObject(customWrapped);
    expect(wrappedInspect.format).toBe('zstd-wrapped-rtrp');
    expect(wrappedInspect.frames).toHaveLength(2);
    expect(wrappedInspect.sessionIds).toEqual([f1.sessionId, f2.sessionId]);
    expect(wrappedInspect.fzstdVerified).toBe(true);

    const wrappedScan = scanBytesForCanaries(customWrapped, [tailCanary]);
    expect(wrappedScan.clean).toBe(false);
    expect(wrappedScan.leaks.some((l) => l.canary === tailCanary)).toBe(true);

    // 4. Multiple separated embedded Zstd streams in one custom container are ALL discovered (no early break)
    const separatedWrapped = Buffer.concat([
      Buffer.from('HDR1', 'ascii'),
      zlib.zstdCompressSync(f1.bytes),
      Buffer.from('MID_SEPARATOR_NON_ZSTD', 'ascii'),
      zlib.zstdCompressSync(f2.bytes),
      Buffer.from('END_TAIL', 'ascii'),
    ]);
    const separatedInspect = inspectRpackObject(separatedWrapped);
    expect(separatedInspect.format).toBe('zstd-wrapped-rtrp');
    expect(separatedInspect.fzstdVerified).toBe(true);
    expect(separatedInspect.frames).toHaveLength(2);
    expect(separatedInspect.sessionIds).toEqual([f1.sessionId, f2.sessionId]);

    // 4b. [HDR][zstd(f1+f2)][MID][zstd(f3)][TAIL] where zstd(f3) emits a Zstd RAW block (Block_Type=0):
    // MUST NOT short-circuit or drop f1/f2, MUST report zstd-wrapped-rtrp + fzstdVerified=true, and catch both canaries
    const f3Canary = 'CANARY_ZSTD_RAWBLOCK_F3_614';
    const f3 = buildGoldenMobileWireframeFrame({
      compression: RtrpCompression.DeflateRaw,
      extraRecords: [
        {
          type: 0x0f,
          kind: 'StringTableAppend',
          deltaTsMs: 3_500,
          strings: [f3Canary],
        },
      ],
    });
    const z12 = zlib.zstdCompressSync(Buffer.concat([f1.bytes, f2.bytes]));
    const z3 = zlib.zstdCompressSync(f3.bytes);
    // Confirm z12 is compressed (not raw) while z3 genuinely emits a Zstd RAW block containing verbatim f3 bytes
    expect(Buffer.from(z12).indexOf(Buffer.from(f1.bytes))).toBe(-1);
    expect(Buffer.from(z3).indexOf(Buffer.from(f3.bytes))).not.toBe(-1);
    const rawBlockMixedZstd = Buffer.concat([
      Buffer.from('HDR_RAWBLOCK', 'ascii'),
      z12,
      Buffer.from('MID_SEPARATOR_NON_ZSTD', 'ascii'),
      z3,
      Buffer.from('TAIL_RAWBLOCK', 'ascii'),
    ]);
    const rawBlockInspect = inspectRpackObject(rawBlockMixedZstd);
    expect(rawBlockInspect.format).toBe('zstd-wrapped-rtrp');
    expect(rawBlockInspect.fzstdVerified).toBe(true);
    expect(rawBlockInspect.frames).toHaveLength(3);
    expect(rawBlockInspect.sessionIds).toEqual([f1.sessionId, f2.sessionId, f3.sessionId]);
    const rawBlockScan = scanBytesForCanaries(rawBlockMixedZstd, [tailCanary, f3Canary]);
    expect(rawBlockScan.clean).toBe(false);
    expect(rawBlockScan.leaks.some((l) => l.canary === tailCanary)).toBe(true);
    expect(rawBlockScan.leaks.some((l) => l.canary === f3Canary)).toBe(true);

    // 4c. Mixed container [HDR][raw_f1][MID][zstd(f2+f3)][TAIL] recovers ALL 3 frames in wire order
    const mixedRawAndZstd = Buffer.concat([
      Buffer.from('MIXED_HDR', 'ascii'),
      f1.bytes,
      Buffer.from('MID_MIXED_SEP', 'ascii'),
      zlib.zstdCompressSync(Buffer.concat([f2.bytes, f3.bytes])),
      Buffer.from('MIXED_TAIL', 'ascii'),
    ]);
    const mixedInspect = inspectRpackObject(mixedRawAndZstd);
    expect(mixedInspect.format).toBe('zstd-wrapped-rtrp');
    expect(mixedInspect.fzstdVerified).toBe(true);
    expect(mixedInspect.frames).toHaveLength(3);
    expect(mixedInspect.sessionIds).toEqual([f1.sessionId, f2.sessionId, f3.sessionId]);
    const mixedScan = scanBytesForCanaries(mixedRawAndZstd, [tailCanary, f3Canary]);
    expect(mixedScan.clean).toBe(false);
    expect(mixedScan.leaks.some((l) => l.canary === tailCanary)).toBe(true);
    expect(mixedScan.leaks.some((l) => l.canary === f3Canary)).toBe(true);

    // 4d. Raw Zstd-compressed RTRP frame inside [HDR][raw_zstd_rtrp][TAIL]: unmatched inner Zstd payload
    // MUST remain uncovered so the enclosing raw RTRP frame is still decoded cleanly
    const rawZstdRtrp = buildGoldenWebRrwebFrame({ compression: RtrpCompression.Zstd });
    const wrappedRawZstdRtrp = Buffer.concat([
      Buffer.from('RAW_ZSTD_HDR', 'ascii'),
      rawZstdRtrp.bytes,
      Buffer.from('RAW_ZSTD_TAIL', 'ascii'),
    ]);
    const rawZstdInspect = inspectRpackObject(wrappedRawZstdRtrp);
    expect(rawZstdInspect.format).toBe('rtrp-concat');
    expect(rawZstdInspect.fzstdVerified).toBe(true);
    expect(rawZstdInspect.frames).toHaveLength(1);
    expect(rawZstdInspect.sessionIds).toEqual([rawZstdRtrp.sessionId]);

    // 5. Embedded Zstd wrapping canonical "RPAK" container with trailing bytes
    const rpakInsideZstd = Buffer.concat([
      Buffer.from('WRAP_RPAK', 'ascii'),
      zlib.zstdCompressSync(encodeRpackContainer([f1.bytes, f2.bytes])),
      Buffer.from('WRAP_END', 'ascii'),
    ]);
    const rpakZstdInspect = inspectRpackObject(rpakInsideZstd);
    expect(rpakZstdInspect.format).toBe('zstd-wrapped-rtrp');
    expect(rpakZstdInspect.fzstdVerified).toBe(true);
    expect(rpakZstdInspect.frames).toHaveLength(2);
    expect(rpakZstdInspect.sessionIds).toEqual([f1.sessionId, f2.sessionId]);
    expect(scanBytesForCanaries(rpakInsideZstd, [tailCanary]).clean).toBe(false);
  });

  it('rejects 0-byte Zstd payloads, Zstd windowLog>22 bombs, oversized headerLen, CRC-corrupt RPAK inputs, tampered .rpack index metadata, and detects inner-RTRP leaks in corrupt RPAK', () => {
    // 1. 0-byte compression=Zstd payload MUST be rejected with DECOMPRESSION_FAILED (parity with DeflateRaw/Gzip)
    const sid = generateUuidV7();
    const wid = generateUuidV7();
    const zeroNone = encodeRtrpFrame({
      sessionId: sid,
      windowId: wid,
      chunkSeq: 0,
      baseTsMs: 1_000,
      endTsMs: 2_000,
      platform: RtrpPlatform.Android,
      captureMode: RtrpCaptureMode.MobileWireframe,
      compression: RtrpCompression.None,
      viewportW: 390,
      viewportH: 844,
      mobileRecords: [],
    });
    const zeroZstd = Uint8Array.from(zeroNone);
    // Change compression bits (bits 1:0) from None(0) to Zstd(1), keeping compressed_len=0, uncompressed_len=0, and recompute CRC
    zeroZstd[5] = ((zeroZstd[5] ?? 0) & ~0x03) | RtrpCompression.Zstd;
    const crcPos = zeroZstd.byteLength - 4;
    new DataView(zeroZstd.buffer).setUint32(crcPos, computeCrc32(zeroZstd.subarray(0, crcPos)), true);
    expectRtrpCode(() => decodeRtrpFrame(zeroZstd), 'DECOMPRESSION_FAILED');

    // 2. Zstd sliding-window memory bomb (windowLog=25 > 22) MUST be rejected with ZIP_BOMB_DETECTED
    const highWindowZstd = zlib.zstdCompressSync(Buffer.alloc(6 * 1024 * 1024, 0x42), {
      params: { [zlib.constants.ZSTD_c_windowLog]: 25 },
    });
    expectRtrpCode(
      () => inspectRpackObject(highWindowZstd, { maxDecompressedBytes: 16 * 1024 * 1024 }),
      'ZIP_BOMB_DETECTED',
    );

    // 3. encodeRtrpFrame rejects headerLen > 0xffff with HEADER_TOO_LARGE
    expectRtrpCode(
      () =>
        encodeRtrpFrame({
          sessionId: sid,
          windowId: wid,
          chunkSeq: 0,
          baseTsMs: 1_000,
          endTsMs: 2_000,
          platform: RtrpPlatform.Android,
          captureMode: RtrpCaptureMode.MobileWireframe,
          compression: RtrpCompression.None,
          viewportW: 390,
          viewportH: 844,
          headerExtension: new Uint8Array(65_500),
          mobileRecords: [],
        }),
      'HEADER_TOO_LARGE',
    );

    // 4. encodeRpackContainer rejects CRC-corrupted input RTRP frame with CRC32_MISMATCH
    const badCrcFrame = buildCorruptedCrcFrame();
    expectRtrpCode(() => encodeRpackContainer([badCrcFrame]), 'CRC32_MISMATCH');

    // 5. parseRpackContainer cross-checks all 10 footer index entry metadata fields against decoded RTRP header
    const innerSecret = 'CORRUPT_RPAK_DEFLATE_CANARY_551';
    const goodFrame = buildGoldenMobileWireframeFrame({
      compression: RtrpCompression.DeflateRaw,
      extraRecords: [
        {
          type: 0x0f,
          kind: 'StringTableAppend',
          deltaTsMs: 3_000,
          strings: [innerSecret],
        },
      ],
    });
    const rpack = encodeRpackContainer([goodFrame.bytes]);
    const parsedOk = parseRpackContainer(rpack);
    const indexOffset = parsedOk.tail.indexOffset;
    const indexLen = parsedOk.tail.indexLen;
    const tailOffset = indexOffset + indexLen;

    const recomputeIndexCrc = (buf: Uint8Array): Uint8Array => {
      const crc = computeCrc32(buf.subarray(indexOffset, indexOffset + indexLen));
      new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(tailOffset + 12, crc, true);
      return buf;
    };

    // Tamper chunk_seq inside footer index entry (valid chunk_crc32 & valid recomputed index_crc32)
    const tamperedSeq = Uint8Array.from(rpack);
    new DataView(tamperedSeq.buffer).setUint32(indexOffset + 4 + 32, 999, true);
    recomputeIndexCrc(tamperedSeq);
    expectRtrpCode(() => parseRpackContainer(tamperedSeq), 'INVALID_RPACK');

    // Tamper session_id inside footer index entry (valid recomputed index_crc32)
    const tamperedSession = Uint8Array.from(rpack);
    tamperedSession[indexOffset + 4] = (tamperedSession[indexOffset + 4] ?? 0) ^ 0xff;
    recomputeIndexCrc(tamperedSession);
    expectRtrpCode(() => parseRpackContainer(tamperedSession), 'INVALID_RPACK');

    // Tamper platform inside footer index entry (valid platform enum value, disagrees with RTRP header)
    const tamperedPlatform = Uint8Array.from(rpack);
    tamperedPlatform[indexOffset + 4 + 67] =
      goodFrame.header.platform === RtrpPlatform.Web ? RtrpPlatform.Android : RtrpPlatform.Web;
    recomputeIndexCrc(tamperedPlatform);
    expectRtrpCode(() => parseRpackContainer(tamperedPlatform), 'INVALID_RPACK');

    // 6. Corrupted "RPAK" (bad index_crc32) containing DeflateRaw RTRP canary MUST STILL be caught by scanBytesForCanaries Layer 3
    const corruptRpak = Uint8Array.from(rpack);
    corruptRpak[tailOffset + 12] = (corruptRpak[tailOffset + 12] ?? 0) ^ 0xff;
    expectRtrpCode(() => parseRpackContainer(corruptRpak), 'CRC32_MISMATCH');
    const corruptRpakScan = scanBytesForCanaries(corruptRpak, [innerSecret]);
    expect(corruptRpakScan.clean).toBe(false);
    expect(
      corruptRpakScan.leaks.some((l) => l.canary === innerSecret && l.layer.startsWith('embedded-rtrp@')),
    ).toBe(true);

    // 7. When hasIndexCrc32 === false, index_crc32 MUST be 0 (docs/protocol.md § 5.1)
    const rpackNoIndexCrc = encodeRpackContainer([goodFrame.bytes], { hasIndexCrc32: false });
    const parsedNoCrc = parseRpackContainer(rpackNoIndexCrc);
    expect(parsedNoCrc.header.hasIndexCrc32).toBe(false);
    expect(parsedNoCrc.tail.indexCrc32).toBe(0);
    const badZeroCrc = Uint8Array.from(rpackNoIndexCrc);
    new DataView(badZeroCrc.buffer).setUint32(badZeroCrc.byteLength - 24 + 12, 0xdeadbeef, true);
    expectRtrpCode(() => parseRpackContainer(badZeroCrc), 'INVALID_RPACK');
  });
});
