import Foundation
import XCTest
@testable import RatataReplayCore

final class RtrpCodecEdgeTests: XCTestCase {
    func testAll33CanonicalErrorCodesExactRawValues() {
        let expected: [String] = [
            "invalid_magic",
            "unsupported_version",
            "reserved_flag_bit_set",
            "invalid_capture_mode",
            "header_too_short",
            "header_too_long",
            "invalid_time_range",
            "invalid_platform",
            "invalid_orientation",
            "sdk_version_too_long",
            "invalid_utf8",
            "uncompressed_too_large",
            "compressed_too_large",
            "length_mismatch",
            "truncated",
            "trailing_bytes",
            "crc_mismatch",
            "decompressed_overflow",
            "decompressed_length_mismatch",
            "decompression_failed",
            "compression_failed",
            "varint_overflow",
            "unexpected_eof",
            "integer_out_of_range",
            "invalid_enum_value",
            "collection_limit_exceeded",
            "trailing_record_bytes",
            "privacy_violation",
            "reserved_delta_mask_bit_set",
            "inconsistent_delta_flags",
            "invalid_touch_swipe",
            "invalid_ndjson",
            "payload_mode_mismatch",
        ]
        XCTAssertEqual(RtrpErrorCode.allCases.count, 33)
        XCTAssertEqual(RtrpErrorCode.allCases.map(\.rawValue), expected)
    }

    func testVarintAndZigZagBoundaries() throws {
        let unsignedCases: [UInt64] = [0, 1, 127, 128, 16_383, 16_384, UInt64(UInt32.max), UInt64(UInt32.max) + 1, UInt64.max - 1, UInt64.max]
        for v in unsignedCases {
            var buf = [UInt8]()
            RtrpVarint.encodeUvarint(v, into: &buf)
            XCTAssertTrue((1...10).contains(buf.count))
            let (decoded, used) = try RtrpVarint.decodeUvarint(buf)
            XCTAssertEqual(decoded, v)
            XCTAssertEqual(used, buf.count)
        }

        // 10th byte > 0x01 MUST throw varint_overflow
        let overflowBytes: [UInt8] = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]
        assertThrowsRtrpError(.varintOverflow) {
            _ = try RtrpVarint.decodeUvarint(overflowBytes)
        }

        // Truncated varint MUST throw unexpected_eof
        assertThrowsRtrpError(.unexpectedEof) {
            _ = try RtrpVarint.decodeUvarint([0x80, 0x80])
        }

        // Narrowing u32 overflow
        var over32 = [UInt8]()
        RtrpVarint.encodeUvarint(UInt64(UInt32.max) + 1, into: &over32)
        assertThrowsRtrpError(.integerOutOfRange) {
            _ = try RtrpVarint.decodeUvarint32(over32)
        }

        // ZigZag exact mapping + Int64.min / Int64.max without trap
        XCTAssertEqual(RtrpVarint.zigzagEncode(0), 0)
        XCTAssertEqual(RtrpVarint.zigzagEncode(-1), 1)
        XCTAssertEqual(RtrpVarint.zigzagEncode(1), 2)
        XCTAssertEqual(RtrpVarint.zigzagEncode(-2), 3)
        XCTAssertEqual(RtrpVarint.zigzagEncode(Int64.max), UInt64.max - 1)
        XCTAssertEqual(RtrpVarint.zigzagEncode(Int64.min), UInt64.max)

        let signedCases: [Int64] = [Int64.min, Int64(Int32.min) - 1, Int64(Int32.min), -128, -2, -1, 0, 1, 2, 127, Int64(Int32.max), Int64(Int32.max) + 1, Int64.max]
        for s in signedCases {
            var buf = [UInt8]()
            RtrpVarint.encodeSvarint(s, into: &buf)
            let (decoded, used) = try RtrpVarint.decodeSvarint(buf)
            XCTAssertEqual(decoded, s)
            XCTAssertEqual(used, buf.count)
        }
    }

    func testStrictRfc3629Utf8Rejection() throws {
        XCTAssertEqual(try RtrpCodec.decodeUtf8Strict(Array("Café ✓ 🚀".utf8)), "Café ✓ 🚀")

        let invalidSequences: [[UInt8]] = [
            [0xC0, 0xAF],                   // Overlong '/'
            [0xC1, 0xBF],                   // Overlong 2-byte
            [0xE0, 0x80, 0xAF],             // Overlong 3-byte
            [0xED, 0xA0, 0x80],             // UTF-16 high surrogate U+D800
            [0xED, 0xBF, 0xBF],             // UTF-16 low surrogate U+DFFF
            [0xF0, 0x80, 0x80, 0xAF],       // Overlong 4-byte
            [0xF4, 0x90, 0x80, 0x80],       // > U+10FFFF
            [0x80],                         // Stray continuation byte
            [0xE2, 0x82],                   // Truncated 3-byte sequence
            [0xF0, 0x9F, 0x9A],             // Truncated 4-byte sequence
            [0xFF],                         // Invalid leading byte
        ]
        for seq in invalidSequences {
            assertThrowsRtrpError(.invalidUtf8) {
                _ = try RtrpCodec.decodeUtf8Strict(seq)
            }
        }
    }

    func testWebRrwebNdjsonRejectsArraysEmptyAndNewlines() throws {
        let baseHeader = RtrpChunkHeader(
            compression: .none,
            captureMode: .webRrwebNdjson,
            hasCrc32: true,
            isFinal: false,
            hasFullSnapshot: false,
            sessionId: "01941234-5678-7000-8000-000000000010",
            windowId: "01941234-5678-7000-8000-000000000020",
            chunkSeq: 0,
            baseTsMs: 1_766_289_600_000,
            endTsMs: 1_766_289_601_000,
            platform: .web,
            viewportW: 1280,
            viewportH: 720,
            densityX100: 200,
            orientation: .landscapeLeft,
            sdkVer: "web-0.1.0"
        )

        // Valid NDJSON object line succeeds
        let validChunk = RtrpChunk(header: baseHeader, payload: .webRrwebNdjson(["{\"type\":4,\"timestamp\":1}"]))
        let encoded = try RtrpCodec.encodeChunk(validChunk)
        let decoded = try RtrpCodec.decodeChunk(encoded)
        XCTAssertEqual(decoded, validChunk)

        // JSON array MUST be rejected with invalid_ndjson (Linux JSONSerialization trap!)
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.encodeChunk(RtrpChunk(header: baseHeader, payload: .webRrwebNdjson(["[1,2,3]"])))
        }
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.decodePayloadRaw(captureMode: .webRrwebNdjson, raw: Array("[1,2,3]\n".utf8))
        }
        // Empty line or embedded newline MUST be rejected
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.encodeChunk(RtrpChunk(header: baseHeader, payload: .webRrwebNdjson([""])))
        }
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.encodeChunk(RtrpChunk(header: baseHeader, payload: .webRrwebNdjson(["{\"a\":1}\n{\"b\":2}"])))
        }
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.encodeChunk(RtrpChunk(header: baseHeader, payload: .webRrwebNdjson(["{\"a\":1}\r"])))
        }
    }

    func testDecodeStreamAndTranscodeAll4x4CodecPairs() throws {
        let records: [RtrpRecord] = [
            RtrpRecord(deltaTsMs: 0, payload: .stringTableAppend(strings: ["Hello", "Ratata", "Café ✓", "Repeated Repeated Repeated Repeated"])),
            RtrpRecord(deltaTsMs: 10, payload: .lifecycleEvent(state: .foreground, droppedCount: 0)),
            RtrpRecord(deltaTsMs: 25, payload: .navigationEvent(routeSid: 1, prevRouteSid: 2, navType: .push)),
            RtrpRecord(deltaTsMs: 50, payload: .unknown(recordType: 0x7E, rawPayload: [0xCA, 0xFE, 0xBA, 0xBE])),
        ]

        var streamBytes = [UInt8]()
        var expectedChunks = [RtrpChunk]()

        for (idx, comp) in RtrpCompression.allCases.enumerated() {
            let chunk = RtrpChunk(
                header: RtrpChunkHeader(
                    compression: comp,
                    captureMode: .mobileWireframe,
                    hasCrc32: true,
                    isFinal: idx == RtrpCompression.allCases.count - 1,
                    hasFullSnapshot: false,
                    sessionId: "01941234-5678-7000-8000-000000000099",
                    windowId: RtrpConstants.zeroUuid,
                    chunkSeq: UInt32(idx),
                    baseTsMs: 1_766_289_600_000 + UInt64(idx * 1000),
                    endTsMs: 1_766_289_600_500 + UInt64(idx * 1000),
                    platform: .rnIos,
                    sdkVer: "rn-ios-0.1.0",
                    extensions: [0xDE, 0xAD, UInt8(idx)]
                ),
                payload: .mobile(records)
            )
            let wire = try RtrpCodec.encodeChunk(chunk)
            streamBytes.append(contentsOf: wire)
            expectedChunks.append(chunk)

            // Transcode from `comp` to EVERY target compression codec (4x4 = 16 pairs)
            let origDetailed = try RtrpCodec.decodeChunkDetailed(wire)
            for target in RtrpCompression.allCases {
                let transcoded = try RtrpCodec.transcodeCompression(wire, to: target)
                let decoded = try RtrpCodec.decodeChunkDetailed(transcoded)
                XCTAssertEqual(decoded.rawPayload, origDetailed.rawPayload)
                XCTAssertEqual(decoded.chunk.header.compression, target)
                XCTAssertEqual(decoded.chunk.header.extensions, chunk.header.extensions)
                XCTAssertEqual(decoded.chunk.payload, chunk.payload)
            }
        }

        let streamed = try RtrpCodec.decodeStream(streamBytes)
        XCTAssertEqual(streamed, expectedChunks)
    }

    func testUnknownRecordRejectsKnownTagsAndPrivacyPrecedesDeltaInconsistency() {
        let header = RtrpChunkHeader(
            compression: .none,
            captureMode: .mobileWireframe,
            sessionId: "01941234-5678-7000-8000-000000000077",
            baseTsMs: 1000,
            endTsMs: 1000
        )

        // Encoder must reject .unknown carrying any known tag (0x00..0x0A, 0x0F)
        for knownTag in (Array(UInt8(0x00)...UInt8(0x0A)) + [UInt8(0x0F)]) {
            let badChunk = RtrpChunk(
                header: header,
                payload: .mobile([RtrpRecord(deltaTsMs: 0, payload: .unknown(recordType: knownTag, rawPayload: [0x01]))])
            )
            assertThrowsRtrpError(.invalidEnumValue) {
                _ = try RtrpCodec.encodeChunk(badChunk)
            }
        }

        // NodeUpdate with MASKED + HAS_TEXT=0 + text != nil must throw privacy_violation BEFORE inconsistent_delta_flags
        let privacyFirstUpdate = NodeUpdate(
            nodeId: 42,
            flags: RtrpConstants.nodeFlagVisible | RtrpConstants.nodeFlagMasked,
            text: NodeText(textSid: 1, fontSp: 14, style: 0)
        )
        assertThrowsRtrpError(.privacyViolation) {
            try privacyFirstUpdate.validateConsistency()
        }

        // Encode WireframeNode with masked && text != nil -> privacy_violation
        let badNode = WireframeNode(
            nodeId: 7, parentId: 0, kind: .input, masked: true, x: 0, y: 0, w: 100, h: 40,
            text: NodeText(textSid: 1, fontSp: 14, style: 0)
        )
        let badWin = WindowSnapshot(winId: 1, w: 390, h: 844, nodes: [badNode])
        assertThrowsRtrpError(.privacyViolation) {
            _ = try RtrpCodec.encodeChunk(RtrpChunk(header: header, payload: .mobile([
                RtrpRecord(deltaTsMs: 0, payload: .keyframe(windows: [badWin]))
            ])))
        }

        // Encode secure window with non-empty nodes -> privacy_violation
        let secureWin = WindowSnapshot(
            winId: 1, winFlags: RtrpConstants.winFlagSecure, w: 390, h: 844,
            nodes: [WireframeNode(nodeId: 1, parentId: 0, kind: .container, x: 0, y: 0, w: 10, h: 10)]
        )
        assertThrowsRtrpError(.privacyViolation) {
            _ = try RtrpCodec.encodeChunk(RtrpChunk(header: header, payload: .mobile([
                RtrpRecord(deltaTsMs: 0, payload: .keyframe(windows: [secureWin]))
            ])))
        }
    }

    func testDeflateEmptyHuffmanTableThrowsDecompressionFailedWithoutCrash() {
        let rawDeflatePayloads: [[UInt8]] = [
            [0x05, 0x00, 0x00, 0x00],
            [0x05, 0x00, 0x00, 0x00, 0x00],
            [0x0d, 0xc0, 0x81, 0x08, 0x00, 0x00, 0x00, 0x00, 0x20, 0x7f, 0xeb, 0x2f],
        ]
        for payload in rawDeflatePayloads {
            assertThrowsRtrpError(.decompressionFailed) {
                _ = try RtrpCompressionCodec.inflateRawBounded(payload, cap: 1024)
            }
        }

        // Gzip wrapping empty dynamic code-length tree [0x05, 0x00, 0x00, 0x00]
        let badGzip: [UInt8] = [
            0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff,
            0x05, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ]
        assertThrowsRtrpError(.decompressionFailed) {
            _ = try RtrpCompressionCodec.gunzipBounded(badGzip, cap: 1024)
        }

        // Full valid-CRC RTRP v1 chunk wrapping [0x05, 0x00, 0x00, 0x00] (deflate_raw)
        var frame: [UInt8] = [
            0x52, 0x54, 0x52, 0x50, // "RTRP"
            0x01,                   // version 1
            0x12,                   // flags: deflate_raw (2) | mobile_wireframe (0) | has_crc32 (0x10)
            0x48, 0x00,             // header_len = 72 (69 min + 3 sdk_ver "ios")
        ]
        frame.append(contentsOf: [UInt8](repeating: 0, count: 16)) // session_id
        frame.append(contentsOf: [UInt8](repeating: 0, count: 16)) // window_id
        frame.append(contentsOf: [0, 0, 0, 0])                     // chunk_seq
        frame.append(contentsOf: [0, 0, 0, 0, 0, 0, 0, 0])         // base_ts_ms
        frame.append(contentsOf: [0, 0, 0, 0, 0, 0, 0, 0])         // end_ts_ms
        frame.append(0x05)                                         // platform = rn_ios
        frame.append(contentsOf: [0, 0, 0, 0, 0, 0, 0])            // viewport_w, viewport_h, density, orientation
        frame.append(0x03)                                         // sdk_ver_len = 3
        frame.append(contentsOf: Array("ios".utf8))
        frame.append(contentsOf: [0x10, 0x00, 0x00, 0x00])         // uncompressed_len = 16
        frame.append(contentsOf: [0x04, 0x00, 0x00, 0x00])         // compressed_len = 4
        frame.append(contentsOf: [0x05, 0x00, 0x00, 0x00])         // malformed deflate payload
        let crc = RtrpCrc32.hash(frame)
        frame.append(UInt8(crc & 0xFF))
        frame.append(UInt8((crc >> 8) & 0xFF))
        frame.append(UInt8((crc >> 16) & 0xFF))
        frame.append(UInt8((crc >> 24) & 0xFF))

        assertThrowsRtrpError(.decompressionFailed) {
            _ = try RtrpCodec.decodeChunk(frame)
        }
    }

    func testWebRrwebNdjsonCrlfDecodingBomRejectionAndOffsetGuards() throws {
        // Single-line CRLF
        let single = try RtrpCodec.decodePayloadRaw(
            captureMode: .webRrwebNdjson,
            raw: Array("{\"type\":1}\r\n".utf8)
        )
        XCTAssertEqual(single, .webRrwebNdjson(["{\"type\":1}"]))

        // Multi-line CRLF
        let multi = try RtrpCodec.decodePayloadRaw(
            captureMode: .webRrwebNdjson,
            raw: Array("{\"type\":4,\"a\":1}\r\n{\"type\":2,\"b\":2}\r\n".utf8)
        )
        XCTAssertEqual(multi, .webRrwebNdjson(["{\"type\":4,\"a\":1}", "{\"type\":2,\"b\":2}"]))

        // Bare embedded '\r' must still be rejected
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.decodePayloadRaw(
                captureMode: .webRrwebNdjson,
                raw: Array("{\"a\":1}\r{\"b\":2}\n".utf8)
            )
        }

        // Double '\r\r\n' must be rejected (only one optional '\r' stripped)
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.decodePayloadRaw(
                captureMode: .webRrwebNdjson,
                raw: Array("{\"a\":1}\r\r\n".utf8)
            )
        }

        // Leading UTF-8 BOM must be rejected on both decode and encode
        let bomBytes: [UInt8] = [0xEF, 0xBB, 0xBF] + Array("{\"type\":1}\n".utf8)
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.decodePayloadRaw(captureMode: .webRrwebNdjson, raw: bomBytes)
        }
        assertThrowsRtrpError(.invalidNdjson) {
            _ = try RtrpCodec.encodePayloadRaw(.webRrwebNdjson(["\u{FEFF}{\"type\":1}"]))
        }

        // Negative / out-of-range offset guards on public entry points
        assertThrowsRtrpError(.unexpectedEof) {
            _ = try RtrpVarint.decodeUvarint([0x01], offset: -1)
        }
        assertThrowsRtrpError(.truncated) {
            _ = try RtrpCodec.parseHeader([0x52, 0x54, 0x52, 0x50], offset: -1)
        }
        assertThrowsRtrpError(.decompressionFailed) {
            _ = try RtrpCompressionCodec.inflateRawBounded([0x03, 0x00], startOffset: -1, cap: 64)
        }
    }

    private func assertThrowsRtrpError(_ expected: RtrpErrorCode, file: StaticString = #filePath, line: UInt = #line, _ block: () throws -> Void) {
        do {
            try block()
            XCTFail("Expected RtrpError(\(expected.rawValue)) but succeeded", file: file, line: line)
        } catch let err as RtrpError {
            XCTAssertEqual(err.code, expected, "Expected \(expected.rawValue), got \(err.code.rawValue)", file: file, line: line)
        } catch {
            XCTFail("Expected RtrpError, got \(error)", file: file, line: line)
        }
    }
}
