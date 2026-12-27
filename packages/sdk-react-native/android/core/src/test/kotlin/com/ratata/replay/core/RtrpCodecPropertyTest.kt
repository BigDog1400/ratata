package com.ratata.replay.core

import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream

class RtrpCodecPropertyTest {

    private fun baseHeader(
        compression: Compression = Compression.NONE,
        captureMode: CaptureMode = CaptureMode.MOBILE_WIREFRAME,
        hasCrc32: Boolean = true,
    ) = RtrpHeader(
        compression = compression,
        captureMode = captureMode,
        hasCrc32 = hasCrc32,
        isFinal = false,
        hasFullSnapshot = false,
        sessionId = "01941234-5678-7000-8000-000000000099",
        windowId = RtrpConstants.ZERO_UUID,
        chunkSeq = 0L,
        baseTsMs = 1766289600000L,
        endTsMs = 1766289605000L,
        platform = Platform.RN_ANDROID,
        viewportW = 390,
        viewportH = 844,
        densityX100 = 300,
        orientation = Orientation.PORTRAIT,
        sdkVer = "rn-android-0.1.0",
    )

    @Test
    fun `all 33 canonical RTRP error codes exist and are unique`() {
        assertEquals(33, RtrpErrorCode.entries.size)
        assertEquals(33, RtrpErrorCode.ALL_CODES.toSet().size)
        assertEquals("payload_mode_mismatch", RtrpErrorCode.PAYLOAD_MODE_MISMATCH.code)
        assertEquals(RtrpErrorCode.PRIVACY_VIOLATION, RtrpErrorCode.fromCode("privacy_violation"))
    }

    @Test
    fun `uvarint and svarint handle full 64-bit boundaries and reject overflow or EOF`() {
        val u64Cases = listOf(0UL, 1UL, 127UL, 128UL, 16383UL, 16384UL, 0xFFFF_FFFFUL, 0x7FFF_FFFF_FFFF_FFFFUL, ULong.MAX_VALUE)
        for (v in u64Cases) {
            val out = ByteArrayOutputStream()
            RtrpVarint.encodeUvarint(v, out)
            val bytes = out.toByteArray()
            val (decoded, read) = RtrpVarint.decodeUvarint(bytes)
            assertEquals(v, decoded)
            assertEquals(bytes.size, read)
        }

        val i64Cases = listOf(0L, -1L, 1L, -2L, 2L, -64L, 64L, Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong(), Long.MIN_VALUE, Long.MAX_VALUE)
        for (v in i64Cases) {
            val out = ByteArrayOutputStream()
            RtrpVarint.encodeSvarint(v, out)
            val bytes = out.toByteArray()
            val (decoded, read) = RtrpVarint.decodeSvarint(bytes)
            assertEquals(v, decoded)
            assertEquals(bytes.size, read)
        }

        // 10th byte > 0x01 => varint_overflow
        val overflowBytes = ByteArray(10) { 0x80.toByte() }.also { it[9] = 0x02 }
        val ov = assertThrows(RtrpException::class.java) { RtrpVarint.decodeUvarint(overflowBytes) }
        assertEquals(RtrpErrorCode.VARINT_OVERFLOW, ov.errorCode)

        // Truncated varint => unexpected_eof
        val eof = assertThrows(RtrpException::class.java) { RtrpVarint.decodeUvarint(byteArrayOf(0x80.toByte())) }
        assertEquals(RtrpErrorCode.UNEXPECTED_EOF, eof.errorCode)

        // u32 narrowing overflow => integer_out_of_range
        val tooBigU32 = ByteArrayOutputStream().also { RtrpVarint.encodeUvarint(0x1_0000_0000UL, it) }.toByteArray()
        val u32Ex = assertThrows(RtrpException::class.java) { RtrpVarint.decodeUvarint32(tooBigU32) }
        assertEquals(RtrpErrorCode.INTEGER_OUT_OF_RANGE, u32Ex.errorCode)

        // i32 narrowing overflow => integer_out_of_range
        val tooBigI32 = ByteArrayOutputStream().also { RtrpVarint.encodeSvarint(Int.MAX_VALUE.toLong() + 1L, it) }.toByteArray()
        val i32Ex = assertThrows(RtrpException::class.java) { RtrpVarint.decodeSvarint32(tooBigI32) }
        assertEquals(RtrpErrorCode.INTEGER_OUT_OF_RANGE, i32Ex.errorCode)
    }

    @Test
    fun `argbToRgba and rgbaToArgb are lossless inverses`() {
        val samples = listOf(0xFF112233.toInt(), 0x00000000, 0x80ABCDEF.toInt(), 0xFFFFFFFF.toInt())
        for (argb in samples) {
            val rgba = argbToRgba(argb)
            assertEquals(argb, rgbaToArgb(rgba))
        }
        assertEquals(0x112233FFL, argbToRgba(0xFF112233.toInt()))
    }

    @Test
    fun `all 4 compression codecs roundtrip and transcodeCompression preserves raw payload`() {
        val chunk = RtrpChunk(
            header = baseHeader(compression = Compression.DEFLATE_RAW),
            payload = RtrpPayload.Mobile(
                listOf(
                    RtrpRecord(0L, RecordPayload.StringTableAppend(listOf("Hello 🌍", "btn_ok", "repeat ".repeat(40)))),
                    RtrpRecord(10L, RecordPayload.LifecycleEvent(LifecycleState.FOREGROUND, 0L)),
                    RtrpRecord(
                        20L,
                        RecordPayload.TouchEvent(
                            phase = TouchPhase.SWIPE,
                            pointerId = 1,
                            xDp = -10,
                            yDp = 200,
                            swipe = SwipeDetails(300, 200, SwipeDirection.RIGHT),
                            targetNodeId = 42L,
                        ),
                    ),
                ),
            ),
        )

        val encodedByCodec = Compression.entries.associateWith { codec ->
            RtrpCodec.encodeChunk(chunk.copy(header = chunk.header.copy(compression = codec)))
        }

        val referenceRaw = RtrpCodec.decodeChunkDetailed(encodedByCodec[Compression.NONE]!!).rawPayload
        for ((codec, bytes) in encodedByCodec) {
            val dec = RtrpCodec.decodeChunkDetailed(bytes)
            assertEquals(chunk.payload, dec.chunk.payload, "codec=$codec")
            assertArrayEquals(referenceRaw, dec.rawPayload, "raw mismatch codec=$codec")

            // Transcode to every other codec
            for (target in Compression.entries) {
                val transcoded = RtrpCodec.transcodeCompression(bytes, target)
                val tDec = RtrpCodec.decodeChunkDetailed(transcoded)
                assertEquals(target, tDec.chunk.header.compression)
                assertArrayEquals(referenceRaw, tDec.rawPayload)
            }
        }
    }

    @Test
    fun `zstd enforces ZSTD_WINDOW_LOG_MAX strictly BEFORE frameContentSize overflow`() {
        // Construct a single-frame zstd header with windowSize = 8 MiB (> 4 MiB cap) AND FCS = 10 MiB (> cap)
        // singleSegment = 0, fcsFlag = 2 (4 bytes), checksum = 0 => fhd = 0x80
        // windowDescriptor: exponent = 13 => windowBase = 1 << 23 = 8 MiB => wd = 13 << 3 = 0x68
        val fcs = 10_000_000
        val zstdBytes = byteArrayOf(
            0x28, 0xB5.toByte(), 0x2F, 0xFD.toByte(),
            0x80.toByte(), // FHD: fcsFlag=2 (4B), singleSegment=0, checksum=0
            0x68, // WD: 8 MiB window > 4 MiB ZSTD_WINDOW_LOG_MAX
            (fcs and 0xFF).toByte(),
            ((fcs ushr 8) and 0xFF).toByte(),
            ((fcs ushr 16) and 0xFF).toByte(),
            ((fcs ushr 24) and 0xFF).toByte(),
            0x01, 0x00, 0x00, // dummy last empty raw block
        )
        val ex = assertThrows(RtrpException::class.java) {
            RtrpZstd.decompressBounded(zstdBytes, 1024)
        }
        // Must report decompression_failed (window too large), NOT decompressed_overflow!
        assertEquals(RtrpErrorCode.DECOMPRESSION_FAILED, ex.errorCode)

        // Now with valid 2 MiB window (wd = 11 << 3 = 0x58) and FCS = 5000 > cap=1024 => decompressed_overflow
        val validWinOverCap = zstdBytes.copyOf().also {
            it[5] = 0x58
            val smallFcs = 5000
            it[6] = (smallFcs and 0xFF).toByte()
            it[7] = ((smallFcs ushr 8) and 0xFF).toByte()
            it[8] = 0
            it[9] = 0
        }
        val ex2 = assertThrows(RtrpException::class.java) {
            RtrpZstd.decompressBounded(validWinOverCap, 1024)
        }
        assertEquals(RtrpErrorCode.DECOMPRESSED_OVERFLOW, ex2.errorCode)
    }

    @Test
    fun `zstd decodes compressed block with FSE sequences and repeat offsets plus RLE blocks`() {
        // Test RLE block encoding + decoding (>4 uniform bytes) and multi-block >128KiB
        val uniform = ByteArray(150_000) { 0x42 }
        val encoded = RtrpZstd.encodeRawFrame(uniform)
        assertTrue(encoded.size < 32, "uniform 150KB should RLE-compress to <32B, was ${encoded.size}")
        val decoded = RtrpZstd.decompressBounded(encoded, 200_000)
        assertArrayEquals(uniform, decoded)

        // Trailing bytes after zstd frame rejected
        val trailing = encoded + byteArrayOf(0x00)
        val ex = assertThrows(RtrpException::class.java) {
            RtrpZstd.decompressBounded(trailing, 200_000)
        }
        assertEquals(RtrpErrorCode.DECOMPRESSION_FAILED, ex.errorCode)

        // Checksum corruption rejected
        val badCsum = encoded.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 0xFF).toByte() }
        val ex2 = assertThrows(RtrpException::class.java) {
            RtrpZstd.decompressBounded(badCsum, 200_000)
        }
        assertEquals(RtrpErrorCode.DECOMPRESSION_FAILED, ex2.errorCode)

        // Genuine libzstd compressed-block frame A (blockType=2, raw literals + FSE sequences + XXH64)
        val expectedA = "ratata_session_replay_wireframe_node_001 ".repeat(6)
        val zstdA = RtrpHex.hexToBytes(
            "28b52ffd24f695010094027261746174615f73657373696f6e5f7265706c61795f776972656672616d655f6e6f64655f30303120010051324a9501e3ebe143",
        )
        assertEquals(expectedA, RtrpZstd.decompressBounded(zstdA, 4096).decodeToString())

        // Genuine libzstd compressed-block frame B (blockType=2, 4-stream Huffman literals + FSE sequences + repeat offsets + XXH64)
        val expectedB = (0 until 40).joinToString("\n") { i ->
            val price = String.format(java.util.Locale.US, "%.2f", i * 19.99)
            """{"id":$i,"route":"/checkout/step/${i % 5}","label":"Order Item #$i","price":$price}"""
        }
        val zstdB = RtrpHex.hexToBytes(
            "28b52ffd64ec0ad50b00d611301e60899a031e5b6bc5f58e62ff07b01ee1702712da24654819a61d008f0e0c390021002000240116ceb1839824b1501c010684641130288942193088612405040c733007e1489604c4f2681c24128304c22026591e0dc51c0e62140ba310e4b2bbe4b2b33c24c9bf5ccbbc435454e9f6a793d4ed8710badb93ed75bbdbfef6f6a3f6ec87dab327d49edda83d3b51bbec776bd2a44993cbfe92cb7e25973d350b54f63bfbecb3cf56f62b5bd94fd9ca9e94adec56b6b253d9c94e6d6a539bda0b808ea881d0b17bec6750a304853a12401220088a06d9c29f0998f09f3f6d6b84e52108216642114eaef84bdf99ff8ebff39d7909bbef3e61fdec119ebd7884ad11873036a27bfaef703fd91be68ebff3137e05fb04f5953018c80b541f8428a01f6092117effcafe7cfa313ffd7df4fa443e3a3eed7bc49e7c3d323d310f2e4f753c143c0df1ae477c27bb781db3e4bdfa00787cbdc45d578f61d7758eb416fb837823015e1d792df6796844642b2e0f40cc58c595b32a19369ef1",
        )
        assertEquals(expectedB, RtrpZstd.decompressBounded(zstdB, 8192).decodeToString())
    }

    @Test
    fun `gzip multi-member optional headers FEXTRA FNAME FCOMMENT FHCRC and trailing rejection`() {
        val m1Payload = "hello ".encodeToByteArray()
        val m2Payload = "world!".encodeToByteArray()

        // Build member 1 with FEXTRA + FNAME + FCOMMENT + FHCRC
        val headerBuf = ByteArrayOutputStream()
        headerBuf.write(byteArrayOf(0x1F, 0x8B.toByte(), 0x08, 0x1E, 0, 0, 0, 0, 0, 0xFF.toByte()))
        // FEXTRA (2 bytes len=2 + 2 bytes payload)
        headerBuf.write(byteArrayOf(0x02, 0x00, 0xAA.toByte(), 0xBB.toByte()))
        // FNAME
        headerBuf.write("test.bin\u0000".encodeToByteArray())
        // FCOMMENT
        headerBuf.write("comment\u0000".encodeToByteArray())
        val hcrc = RtrpCrc32.compute(headerBuf.toByteArray()) and 0xFFFFL
        headerBuf.write((hcrc and 0xFFL).toInt())
        headerBuf.write(((hcrc ushr 8) and 0xFFL).toInt())

        val def1 = RtrpCompression.deflateRaw(m1Payload)
        val crc1 = RtrpCrc32.compute(m1Payload)
        val m1 = ByteArrayOutputStream().apply {
            write(headerBuf.toByteArray())
            write(def1)
            write((crc1 and 0xFFL).toInt())
            write(((crc1 ushr 8) and 0xFFL).toInt())
            write(((crc1 ushr 16) and 0xFFL).toInt())
            write(((crc1 ushr 24) and 0xFFL).toInt())
            write(m1Payload.size and 0xFF)
            write(0); write(0); write(0)
        }.toByteArray()

        val m2 = RtrpCompression.gzipDeterministic(m2Payload)
        val twoMembers = m1 + m2

        val decompressed = RtrpCompression.gunzipBounded(twoMembers, 1024)
        assertEquals("hello world!", decompressed.decodeToString())

        // Shared cap overflow across member 1 + member 2
        val overflowEx = assertThrows(RtrpException::class.java) {
            RtrpCompression.gunzipBounded(twoMembers, 8)
        }
        assertEquals(RtrpErrorCode.DECOMPRESSED_OVERFLOW, overflowEx.errorCode)

        // Trailing garbage after valid gzip rejected
        val trailingEx = assertThrows(RtrpException::class.java) {
            RtrpCompression.gunzipBounded(m2 + byteArrayOf(0x01, 0x02), 1024)
        }
        assertEquals(RtrpErrorCode.DECOMPRESSION_FAILED, trailingEx.errorCode)
    }

    @Test
    fun `hard wire privacy invariants, delta flags, touch swipe, UTF-8, and NDJSON rejections`() {
        // 1. Masked node with text rejected on encode
        val badNodeChunk = RtrpChunk(
            header = baseHeader(),
            payload = RtrpPayload.Mobile(
                listOf(
                    RtrpRecord(
                        0L,
                        RecordPayload.Keyframe(
                            listOf(
                                WindowSnapshot(
                                    winId = 1L, winFlags = 0, x = 0, y = 0, w = 100, h = 100, dimAlpha = 0,
                                    nodes = listOf(
                                        WireframeNode(
                                            nodeId = 1L, parentId = 0L, kind = NodeKind.INPUT,
                                            masked = true, x = 0, y = 0, w = 50, h = 20,
                                            text = NodeText(1L, 14, 0),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals(RtrpErrorCode.PRIVACY_VIOLATION, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badNodeChunk) }.errorCode)

        // 2. Secure window with nodes rejected on encode
        val badSecureChunk = RtrpChunk(
            header = baseHeader(),
            payload = RtrpPayload.Mobile(
                listOf(
                    RtrpRecord(
                        0L,
                        RecordPayload.Keyframe(
                            listOf(
                                WindowSnapshot(
                                    winId = 1L, winFlags = RtrpConstants.WIN_FLAG_SECURE, x = 0, y = 0, w = 100, h = 100, dimAlpha = 0,
                                    nodes = listOf(WireframeNode(nodeId = 1L, parentId = 0L, kind = NodeKind.CONTAINER, x = 0, y = 0, w = 10, h = 10)),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals(RtrpErrorCode.PRIVACY_VIOLATION, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badSecureChunk) }.errorCode)

        // 3. DeltaFrame inconsistent flags rejected on encode
        val badDelta = RtrpChunk(
            header = baseHeader(),
            payload = RtrpPayload.Mobile(
                listOf(
                    RtrpRecord(
                        0L,
                        RecordPayload.DeltaFrame(
                            winId = 1L,
                            removedIds = emptyList(),
                            addedNodes = emptyList(),
                            updatedNodes = listOf(
                                NodeUpdate(nodeId = 1L, flags = RtrpConstants.NODE_FLAG_VISIBLE, bgRgba = 0xFFFFFFFFL),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals(RtrpErrorCode.INCONSISTENT_DELTA_FLAGS, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badDelta) }.errorCode)

        // 4. TouchEvent swipe mismatch rejected on encode
        val badSwipe = RtrpChunk(
            header = baseHeader(),
            payload = RtrpPayload.Mobile(
                listOf(RtrpRecord(0L, RecordPayload.TouchEvent(TouchPhase.SWIPE, 0, 10, 10, swipe = null))),
            ),
        )
        assertEquals(RtrpErrorCode.INVALID_TOUCH_SWIPE, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badSwipe) }.errorCode)

        // 5. Payload mode mismatch rejected on encode
        val badMode = RtrpChunk(
            header = baseHeader(captureMode = CaptureMode.WEB_RRWEB_NDJSON),
            payload = RtrpPayload.Mobile(emptyList()),
        )
        assertEquals(RtrpErrorCode.PAYLOAD_MODE_MISMATCH, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badMode) }.errorCode)

        // 6. Unknown record carrying known tag rejected on encode
        val badUnknown = RtrpChunk(
            header = baseHeader(),
            payload = RtrpPayload.Mobile(
                listOf(RtrpRecord(0L, RecordPayload.Unknown(RtrpConstants.RECORD_LIFECYCLE_EVENT, byteArrayOf(0, 0)))),
            ),
        )
        assertEquals(RtrpErrorCode.INVALID_ENUM_VALUE, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badUnknown) }.errorCode)

        // 7. Strict UTF-8 rejects lone surrogate on encode and invalid byte sequence on decode
        val loneSurrogateChunk = RtrpChunk(
            header = baseHeader(),
            payload = RtrpPayload.Mobile(
                listOf(RtrpRecord(0L, RecordPayload.StringTableAppend(listOf("\uD800")))),
            ),
        )
        assertEquals(RtrpErrorCode.INVALID_UTF8, assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(loneSurrogateChunk) }.errorCode)

        val invalidUtf8Ex = assertThrows(RtrpException::class.java) {
            RtrpCodec.decodePayloadRaw(CaptureMode.WEB_RRWEB_NDJSON, byteArrayOf(0xFF.toByte(), 0xFE.toByte()))
        }
        assertEquals(RtrpErrorCode.INVALID_UTF8, invalidUtf8Ex.errorCode)

        // 8. Strict Web NDJSON rejects non-object JSON (arrays, primitives) & lone surrogate escapes
        for (badJson in listOf("[1,2,3]", "\"str\"", "42", "{\"a\":1} trailing", "{\"s\":\"\\uD800\"}")) {
            val badWeb = RtrpChunk(
                header = baseHeader(captureMode = CaptureMode.WEB_RRWEB_NDJSON),
                payload = RtrpPayload.WebNdjson(listOf(badJson)),
            )
            assertEquals(
                RtrpErrorCode.INVALID_NDJSON,
                assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(badWeb) }.errorCode,
                "expected invalid_ndjson for $badJson",
            )
        }

        // 9. Trailing bytes inside a known record rejected on decode
        val rawRecWithTrailing = byteArrayOf(
            RtrpConstants.RECORD_LIFECYCLE_EVENT.toByte(),
            0x00, // delta_ts_ms = 0
            0x03, // payload_len = 3 (LifecycleEvent only consumes 2 bytes: state + dropped_count=0)
            0x00, 0x00, 0xFF.toByte(),
        )
        val trailEx = assertThrows(RtrpException::class.java) {
            RtrpCodec.decodePayloadRaw(CaptureMode.MOBILE_WIREFRAME, rawRecWithTrailing)
        }
        assertEquals(RtrpErrorCode.TRAILING_RECORD_BYTES, trailEx.errorCode)
    }

    @Test
    fun `web_rrweb_ndjson encodes and decodes raw UTF-8 supplementary Unicode emojis cleanly`() {
        val emojiLines = listOf(
            """{"type":3,"timestamp":1766289600000,"data":{"text":"Hello 🚀 world"}}""",
            """{"type":4,"timestamp":1766289600100,"data":{"emoji":"🎉👨‍👩‍👧‍👦","escaped":"\uD83D\uDE80"}}""",
        )
        for (codec in listOf(Compression.NONE, Compression.DEFLATE_RAW, Compression.GZIP, Compression.ZSTD)) {
            val chunk = RtrpChunk(
                header = baseHeader(compression = codec, captureMode = CaptureMode.WEB_RRWEB_NDJSON),
                payload = RtrpPayload.WebNdjson(emojiLines),
            )
            val wire = RtrpCodec.encodeChunk(chunk)
            val decoded = RtrpCodec.decodeChunk(wire)
            assertEquals(chunk.payload, decoded.payload, "emoji roundtrip failed for codec=$codec")
        }

        // Unpaired raw high surrogate must still be rejected
        val unpaired = RtrpChunk(
            header = baseHeader(captureMode = CaptureMode.WEB_RRWEB_NDJSON),
            payload = RtrpPayload.WebNdjson(listOf("{\"s\":\"bad \uD83D end\"}")),
        )
        assertEquals(
            RtrpErrorCode.INVALID_UTF8,
            assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(unpaired) }.errorCode,
        )
    }

    private fun wrapRawMobilePayloadInValidChunk(rawPayload: ByteArray): ByteArray {
        val base = RtrpCodec.encodeChunk(
            RtrpChunk(
                header = baseHeader(compression = Compression.NONE, captureMode = CaptureMode.MOBILE_WIREFRAME, hasCrc32 = true),
                payload = RtrpPayload.Mobile(emptyList()),
            ),
        )
        val wh = RtrpCodec.parseHeader(base)
        val bodyLen = wh.payloadOffset + rawPayload.size
        val body = ByteArray(bodyLen)
        System.arraycopy(base, 0, body, 0, wh.payloadOffset)
        // Patch uncompressed_len and compressed_len (last 8 bytes of header before extensions/payload)
        val lenOff = wh.payloadOffset - 8
        val sz = rawPayload.size.toLong()
        for (k in 0..3) {
            val b = ((sz ushr (k * 8)) and 0xFFL).toByte()
            body[lenOff + k] = b
            body[lenOff + 4 + k] = b
        }
        System.arraycopy(rawPayload, 0, body, wh.payloadOffset, rawPayload.size)
        val crc = RtrpCrc32.compute(body)
        val frame = ByteArray(body.size + 4)
        System.arraycopy(body, 0, frame, 0, body.size)
        for (k in 0..3) {
            frame[body.size + k] = ((crc ushr (k * 8)) and 0xFFL).toByte()
        }
        return frame
    }

    private fun buildSingleRecordRaw(recordType: Int, recordBody: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(recordType)
        out.write(0) // delta_ts_ms = 0
        RtrpVarint.encodeUvarint32(recordBody.size, out)
        out.write(recordBody)
        return out.toByteArray()
    }

    @Test
    fun `u32 counts and lengths in 0x7FFFFFFF to 0xFFFFFFFF reject with canonical errors and never wrap or crash`() {
        fun uvar32(v: Long): ByteArray = ByteArrayOutputStream().also { RtrpVarint.encodeUvarint32(v, it) }.toByteArray()

        // 1. Keyframe winCount = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        val kfWinCount = wrapRawMobilePayloadInValidChunk(
            buildSingleRecordRaw(RtrpConstants.RECORD_KEYFRAME, uvar32(0xFFFF_FFFFL)),
        )
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) { RtrpCodec.decodeChunk(kfWinCount) }.errorCode,
        )

        // 2. Keyframe WIN_FLAG_SECURE + nodeCount = 0x8000_0000 -> PRIVACY_VIOLATION
        val kfSecureBody = ByteArrayOutputStream().apply {
            write(1) // winCount = 1
            write(1) // winId = 1
            write(RtrpConstants.WIN_FLAG_SECURE)
            write(0); write(0); write(100); write(100); write(0) // x, y, w, h, dimAlpha
            RtrpVarint.encodeUvarint32(0x8000_0000L, this) // nodeCount
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.PRIVACY_VIOLATION,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_KEYFRAME, kfSecureBody)))
            }.errorCode,
        )

        // 3. Keyframe non-secure nodeCount = 0x8000_0000 -> COLLECTION_LIMIT_EXCEEDED
        val kfNodeCountBody = kfSecureBody.copyOf().also { it[2] = 0 }
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_KEYFRAME, kfNodeCountBody)))
            }.errorCode,
        )

        // 4. DeltaFrame removedCount = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        val dfRemoved = ByteArrayOutputStream().apply {
            write(1) // winId
            RtrpVarint.encodeUvarint32(0xFFFF_FFFFL, this)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DELTA_FRAME, dfRemoved)))
            }.errorCode,
        )

        // 5. DeltaFrame addedCount = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        val dfAdded = ByteArrayOutputStream().apply {
            write(1); write(0) // winId, removedCount=0
            RtrpVarint.encodeUvarint32(0xFFFF_FFFFL, this)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DELTA_FRAME, dfAdded)))
            }.errorCode,
        )

        // 6. DeltaFrame updatedCount = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        val dfUpdated = ByteArrayOutputStream().apply {
            write(1); write(0); write(0) // winId, removedCount=0, addedCount=0
            RtrpVarint.encodeUvarint32(0xFFFF_FFFFL, this)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DELTA_FRAME, dfUpdated)))
            }.errorCode,
        )

        // 7. MaskRegion count = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        val mrBody = ByteArrayOutputStream().apply {
            write(1) // winId
            RtrpVarint.encodeUvarint32(0xFFFF_FFFFL, this)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_MASK_REGION, mrBody)))
            }.errorCode,
        )

        // 8. DirtyTileFrame tileCount = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        val dtCount = ByteArrayOutputStream().apply {
            write(1) // winId
            write(TileFormat.PNG.wireValue)
            write(100); write(0) // scaleX100 = 100
            RtrpVarint.encodeUvarint32(0xFFFF_FFFFL, this)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DIRTY_TILE_FRAME, dtCount)))
            }.errorCode,
        )

        // 9. DirtyTileFrame dataLen = 0x7FFF_FFFF and 0x8000_0000 -> UNEXPECTED_EOF
        for (badLen in listOf(0x7FFF_FFFFL, 0x8000_0000L)) {
            val dtLen = ByteArrayOutputStream().apply {
                write(1) // winId
                write(TileFormat.PNG.wireValue)
                write(100); write(0) // scaleX100
                write(1) // tileCount = 1
                write(0); write(0); write(0); write(0); write(10); write(0); write(10); write(0) // x,y,w,h
                RtrpVarint.encodeUvarint32(badLen, this)
            }.toByteArray()
            assertEquals(
                RtrpErrorCode.UNEXPECTED_EOF,
                assertThrows(RtrpException::class.java) {
                    RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DIRTY_TILE_FRAME, dtLen)))
                }.errorCode,
                "DirtyTileFrame dataLen=$badLen",
            )
        }

        // 10. StringTableAppend count = 0xFFFF_FFFF -> COLLECTION_LIMIT_EXCEEDED
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(
                    wrapRawMobilePayloadInValidChunk(
                        buildSingleRecordRaw(RtrpConstants.RECORD_STRING_TABLE_APPEND, uvar32(0xFFFF_FFFFL)),
                    ),
                )
            }.errorCode,
        )

        // 11. StringTableAppend byteLen = 0x8000_0000 -> COLLECTION_LIMIT_EXCEEDED (not UNEXPECTED_EOF!)
        val stByteLen = ByteArrayOutputStream().apply {
            write(1) // count = 1
            RtrpVarint.encodeUvarint32(0x8000_0000L, this)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(
                    wrapRawMobilePayloadInValidChunk(
                        buildSingleRecordRaw(RtrpConstants.RECORD_STRING_TABLE_APPEND, stByteLen),
                    ),
                )
            }.errorCode,
        )

        // 12. Unknown(0x7E) payloadLen = 0x7FFF_FFFF and 0x8000_0000 -> UNEXPECTED_EOF
        for (badLen in listOf(0x7FFF_FFFFL, 0x8000_0000L)) {
            val rawUnknown = ByteArrayOutputStream().apply {
                write(0x7E) // unknown record type
                write(0) // delta_ts_ms = 0
                RtrpVarint.encodeUvarint32(badLen, this)
                write(0xAA) // only 1 byte follows
            }.toByteArray()
            assertEquals(
                RtrpErrorCode.UNEXPECTED_EOF,
                assertThrows(RtrpException::class.java) {
                    RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(rawUnknown))
                }.errorCode,
                "Unknown payloadLen=$badLen",
            )
        }
    }

    @Test
    fun `DeltaFrame checks all 9 inconsistent_delta_flags bits, reserved mask bits, and NODE_FLAG_MASKED precedence`() {
        val visibleOnly = RtrpConstants.NODE_FLAG_VISIBLE
        val nineBadUpdates = listOf(
            "bgRgba" to NodeUpdate(nodeId = 1L, flags = visibleOnly, bgRgba = 0x112233FFL),
            "fgRgba" to NodeUpdate(nodeId = 1L, flags = visibleOnly, fgRgba = 0x000000FFL),
            "border" to NodeUpdate(nodeId = 1L, flags = visibleOnly, border = NodeBorder(0xFFFFFFFFL, 1)),
            "radiusDp" to NodeUpdate(nodeId = 1L, flags = visibleOnly, radiusDp = 8),
            "opacity" to NodeUpdate(nodeId = 1L, flags = visibleOnly, opacity = 128),
            "text" to NodeUpdate(nodeId = 1L, flags = visibleOnly, text = NodeText(1L, 14, 0)),
            "scroll" to NodeUpdate(nodeId = 1L, flags = visibleOnly, scroll = NodeScroll(10, 20)),
            "testIdSid" to NodeUpdate(nodeId = 1L, flags = visibleOnly, testIdSid = 2L),
            "maskReason" to NodeUpdate(nodeId = 1L, flags = visibleOnly, maskReason = MaskReason.EXPLICIT_MASK),
        )

        for ((label, upd) in nineBadUpdates) {
            val chunk = RtrpChunk(
                header = baseHeader(),
                payload = RtrpPayload.Mobile(
                    listOf(RtrpRecord(0L, RecordPayload.DeltaFrame(1L, emptyList(), emptyList(), listOf(upd)))),
                ),
            )
            assertEquals(
                RtrpErrorCode.INCONSISTENT_DELTA_FLAGS,
                assertThrows(RtrpException::class.java) { RtrpCodec.encodeChunk(chunk) }.errorCode,
                "encode should reject inconsistent_delta_flags for $label",
            )

            // Also craft raw wire bytes and verify decode rejects with INCONSISTENT_DELTA_FLAGS
            val rawDelta = ByteArrayOutputStream().apply {
                write(1) // winId
                write(0); write(0); write(1) // 0 removed, 0 added, 1 updated
                write(1) // nodeId = 1
                val cm = upd.changedMask()
                write(cm and 0xFF); write((cm ushr 8) and 0xFF)
                // flags = visibleOnly
                write(visibleOnly and 0xFF); write((visibleOnly ushr 8) and 0xFF)
                upd.bgRgba?.let { write(0xFF); write(0x33); write(0x22); write(0x11) }
                upd.fgRgba?.let { write(0xFF); write(0x00); write(0x00); write(0x00) }
                upd.border?.let { write(0xFF); write(0xFF); write(0xFF); write(0xFF); write(1) }
                upd.radiusDp?.let { write(it) }
                upd.opacity?.let { write(it) }
                upd.text?.let { write(1); write(14); write(0) }
                upd.scroll?.let { RtrpVarint.encodeSvarint32(it.x, this); RtrpVarint.encodeSvarint32(it.y, this) }
                upd.testIdSid?.let { RtrpVarint.encodeUvarint32(it, this) }
                upd.maskReason?.let { write(it.wireValue) }
            }.toByteArray()
            assertEquals(
                RtrpErrorCode.INCONSISTENT_DELTA_FLAGS,
                assertThrows(RtrpException::class.java) {
                    RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DELTA_FRAME, rawDelta)))
                }.errorCode,
                "decode should reject inconsistent_delta_flags for $label",
            )
        }

        // Reserved changed_mask bits: 0x4000, 0x8000, 0xC000
        for (reservedMask in listOf(0x4000, 0x8000, 0xC000)) {
            val rawReserved = ByteArrayOutputStream().apply {
                write(1) // winId
                write(0); write(0); write(1) // 0 removed, 0 added, 1 updated
                write(1) // nodeId = 1
                write(reservedMask and 0xFF); write((reservedMask ushr 8) and 0xFF)
            }.toByteArray()
            assertEquals(
                RtrpErrorCode.RESERVED_DELTA_MASK_BIT_SET,
                assertThrows(RtrpException::class.java) {
                    RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DELTA_FRAME, rawReserved)))
                }.errorCode,
                "reserved changed_mask=0x${reservedMask.toString(16)}",
            )
        }

        // NODE_FLAG_MASKED privacy precedence: NODE_FLAG_MASKED (no HAS_TEXT) + CHG_TEXT -> PRIVACY_VIOLATION (NOT INCONSISTENT_DELTA_FLAGS!)
        val maskedWithTextUpd = NodeUpdate(
            nodeId = 1L,
            flags = RtrpConstants.NODE_FLAG_VISIBLE or RtrpConstants.NODE_FLAG_MASKED,
            text = NodeText(1L, 14, 0),
        )
        assertEquals(
            RtrpErrorCode.PRIVACY_VIOLATION,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.encodeChunk(
                    RtrpChunk(
                        header = baseHeader(),
                        payload = RtrpPayload.Mobile(
                            listOf(RtrpRecord(0L, RecordPayload.DeltaFrame(1L, emptyList(), emptyList(), listOf(maskedWithTextUpd)))),
                        ),
                    ),
                )
            }.errorCode,
        )
        val rawMaskedText = ByteArrayOutputStream().apply {
            write(1); write(0); write(0); write(1); write(1)
            val cm = RtrpConstants.CHG_FLAGS or RtrpConstants.CHG_TEXT
            write(cm and 0xFF); write((cm ushr 8) and 0xFF)
            val fl = RtrpConstants.NODE_FLAG_VISIBLE or RtrpConstants.NODE_FLAG_MASKED
            write(fl and 0xFF); write((fl ushr 8) and 0xFF)
            write(1); write(14); write(0)
        }.toByteArray()
        assertEquals(
            RtrpErrorCode.PRIVACY_VIOLATION,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.decodeChunk(wrapRawMobilePayloadInValidChunk(buildSingleRecordRaw(RtrpConstants.RECORD_DELTA_FRAME, rawMaskedText)))
            }.errorCode,
        )

        // NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT without CHG_TEXT -> PRIVACY_VIOLATION on encode & decode
        val maskedHasTextFlag = RtrpConstants.NODE_FLAG_MASKED or RtrpConstants.NODE_FLAG_HAS_TEXT
        assertEquals(
            RtrpErrorCode.PRIVACY_VIOLATION,
            assertThrows(RtrpException::class.java) {
                RtrpCodec.encodeChunk(
                    RtrpChunk(
                        header = baseHeader(),
                        payload = RtrpPayload.Mobile(
                            listOf(
                                RtrpRecord(
                                    0L,
                                    RecordPayload.DeltaFrame(
                                        1L,
                                        emptyList(),
                                        emptyList(),
                                        listOf(NodeUpdate(nodeId = 1L, flags = maskedHasTextFlag)),
                                    ),
                                ),
                            ),
                        ),
                    ),
                )
            }.errorCode,
        )
    }

    @Test
    fun `RtrpChunkBuilder truncates multi-byte UTF-8 sdkVer safely and clamps chunkSeq to u32`() {
        val cases = listOf(
            ("a".repeat(31) + "🚀") to "a".repeat(31),
            ("🚀".repeat(20)) to "🚀".repeat(8),
            "rn-\uD800-android" to "rn--android",
        )
        for ((inputVer, expectedVer) in cases) {
            val builder = RtrpChunkBuilder(
                sessionId = "01941234-5678-7000-8000-000000000088",
                sdkVer = inputVer,
                initialChunkSeq = -7L,
            )
            builder.addRecord(1766289600000L, RecordPayload.LifecycleEvent(LifecycleState.FOREGROUND, 0L))
            val built = builder.sealChunk(1766289600100L)!!
            val decoded = RtrpCodec.decodeChunk(built.wireBytes)
            assertEquals(expectedVer, decoded.header.sdkVer)
            assertTrue(decoded.header.sdkVer.encodeToByteArray().size <= RtrpConstants.MAX_SDK_VER_LEN)
            assertEquals(0L, decoded.header.chunkSeq, "negative initialChunkSeq must clamp to 0")
        }

        val overflowBuilder = RtrpChunkBuilder(
            sessionId = "01941234-5678-7000-8000-000000000089",
            initialChunkSeq = 5_000_000_000L,
        )
        assertEquals(RtrpVarint.U32_MAX, overflowBuilder.currentChunkSeq)
        assertEquals(RtrpVarint.U32_MAX, overflowBuilder.nextChunkSeq())

        // Seal 3 consecutive chunks starting from clamped U32_MAX -> wraps cleanly: U32_MAX, 0, 1!
        val expectedSeqs = listOf(RtrpVarint.U32_MAX, 0L, 1L)
        for ((idx, expectedSeq) in expectedSeqs.withIndex()) {
            assertEquals(expectedSeq, overflowBuilder.nextChunkSeq())
            overflowBuilder.addRecord(
                1766289600000L + idx * 100L,
                RecordPayload.LifecycleEvent(LifecycleState.FOREGROUND, idx.toLong()),
            )
            val sealed = overflowBuilder.sealChunk(1766289600050L + idx * 100L)!!
            assertEquals(expectedSeq, sealed.header.chunkSeq)
            val decoded = RtrpCodec.decodeChunk(sealed.wireBytes)
            assertEquals(expectedSeq, decoded.header.chunkSeq)
        }
        assertEquals(2L, overflowBuilder.nextChunkSeq())
        assertEquals(2L, overflowBuilder.currentChunkSeq)

        // Failed encodeChunk MUST NOT burn or advance chunkSeq!
        val failingBuilder = RtrpChunkBuilder(
            sessionId = "01941234-5678-7000-8000-000000000090",
            initialChunkSeq = 42L,
        )
        failingBuilder.addRecord(
            1766289600000L,
            RecordPayload.TouchEvent(TouchPhase.SWIPE, 0, 10, 10, swipe = null),
        )
        assertEquals(
            RtrpErrorCode.INVALID_TOUCH_SWIPE,
            assertThrows(RtrpException::class.java) { failingBuilder.sealChunk(1766289600100L) }.errorCode,
        )
        assertEquals(42L, failingBuilder.nextChunkSeq())
        assertEquals(42L, failingBuilder.currentChunkSeq)
    }
}
