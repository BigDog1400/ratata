package com.ratata.replay.core

import java.io.ByteArrayOutputStream
import java.util.zip.Deflater
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DirtyTileRedactorTest {

    @Test
    fun `masked pixels and 1px safety border are 100 percent overwritten BEFORE PNG encode while unmasked pixels remain intact`() {
        val width = 64
        val height = 64
        val secretSentinel = 0xFFFF0000.toInt() // Pure red (secret)
        val safeSentinel = 0xFF00FF00.toInt() // Pure green (safe)
        val maskColor = 0xFF112233.toInt()

        val pixels = IntArray(width * height) { safeSentinel }
        // Fill secret region [16..32, 20..40) in logical dp (scale = 100 => 1px/dp)
        for (y in 20 until 40) {
            for (x in 16 until 32) {
                pixels[y * width + x] = secretSentinel
            }
        }

        val tile = DirtyTileRedactor.redactAndEncodeTile(
            winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
            pixelsArgb = pixels,
            tileRectDp = DirtyTileRedactor.TileRectDp(0, 0, 64, 64),
            widthPx = width,
            heightPx = height,
            maskedBoxes = listOf(MaskBox(x = 16, y = 20, w = 16, h = 20, reason = MaskReason.PASSWORD_INPUT)),
            scaleX100 = 100,
            maskColorArgb = maskColor,
        )
        assertNotNull(tile)

        val decoded = DirtyTileRedactor.decodePng(tile!!.data)
        assertEquals(width, decoded.width)
        assertEquals(height, decoded.height)

        var secretSurvivors = 0
        var maskedPixels = 0
        var preservedSafePixels = 0

        for (y in 0 until height) {
            for (x in 0 until width) {
                val px = decoded.pixelsArgb[y * width + x]
                if (px == secretSentinel) secretSurvivors++
                val insidePaddedMask = (x in 15 until 33) && (y in 19 until 41)
                if (insidePaddedMask) {
                    assertEquals(maskColor, px, "pixel ($x,$y) inside masked+1px border must equal maskColor")
                    maskedPixels++
                } else {
                    assertEquals(safeSentinel, px, "pixel ($x,$y) outside mask must remain safeSentinel")
                    preservedSafePixels++
                }
            }
        }

        assertEquals(0, secretSurvivors, "ZERO secret sentinel pixels may survive PNG encode")
        assertEquals(18 * 22, maskedPixels)
        assertTrue(preservedSafePixels > 0)
    }

    @Test
    fun `WIN_FLAG_SECURE always returns null (zero tiles)`() {
        val pixels = IntArray(32 * 32) { 0xFFFF0000.toInt() }
        val tile = DirtyTileRedactor.redactAndEncodeTile(
            winFlags = RtrpConstants.WIN_FLAG_SECURE,
            pixelsArgb = pixels,
            tileRectDp = DirtyTileRedactor.TileRectDp(0, 0, 32, 32),
            widthPx = 32,
            heightPx = 32,
            maskedBoxes = emptyList(),
            scaleX100 = 100,
        )
        assertNull(tile, "FLAG_SECURE window must NEVER produce any tile")
    }

    @Test
    fun `sub-pixel fractional scale redaction covers boundary pixels via 1px safety padding`() {
        val width = 32
        val height = 32
        val secretSentinel = 0xFFFF00FF.toInt()
        val maskColor = DirtyTileRedactor.DEFAULT_MASK_COLOR_ARGB
        val pixels = IntArray(width * height) { secretSentinel }

        // Tile covers dp [0..64, 0..64) at scaleX100 = 50 (0.5 px/dp => 32x32 px).
        // Mask box at dp [11..31, 11..31) -> scaled [5.5..15.5], floor=5 ceil=16, +1px padding => [4..17)
        DirtyTileRedactor.redactPixels(
            pixelsArgb = pixels,
            tileRectDp = DirtyTileRedactor.TileRectDp(0, 0, 64, 64),
            widthPx = width,
            heightPx = height,
            maskedBoxes = listOf(MaskBox(11, 11, 20, 20, MaskReason.EXPLICIT_MASK)),
            scaleX100 = 50,
            maskColorArgb = maskColor,
        )

        for (y in 4 until 17) {
            for (x in 4 until 17) {
                assertEquals(maskColor, pixels[y * width + x], "sub-pixel boundary ($x,$y) must be masked")
            }
        }
    }

    @Test
    fun `extreme u32 and Int_MIN_VALUE MaskBox coordinates never overflow or bypass pixel redaction`() {
        val width = 8
        val height = 8
        val totalPixels = width * height
        val secretSentinel = 0xFFFF0000.toInt()
        val maskColor = 0xFF112233.toInt()

        val coveringCases = listOf(
            "w=u32::MAX h=u32::MAX at origin" to Pair(
                DirtyTileRedactor.TileRectDp(0, 0, width, height),
                MaskBox(x = 0, y = 0, w = 0xFFFF_FFFFL, h = 0xFFFF_FFFFL, reason = MaskReason.EXPLICIT_MASK),
            ),
            "x=Int.MIN_VALUE w=u32::MAX at tile x=0" to Pair(
                DirtyTileRedactor.TileRectDp(0, 0, width, height),
                MaskBox(x = Int.MIN_VALUE, y = 0, w = 0xFFFF_FFFFL, h = 64L, reason = MaskReason.EXPLICIT_MASK),
            ),
            "x=Int.MIN_VALUE w=u32::MAX at non-zero tile x=1000" to Pair(
                DirtyTileRedactor.TileRectDp(1000, 0, width, height),
                MaskBox(x = Int.MIN_VALUE, y = 0, w = 0xFFFF_FFFFL, h = 64L, reason = MaskReason.EXPLICIT_MASK),
            ),
            "y=Int.MIN_VALUE h=u32::MAX at non-zero tile y=1000" to Pair(
                DirtyTileRedactor.TileRectDp(0, 1000, width, height),
                MaskBox(x = 0, y = Int.MIN_VALUE, w = 64L, h = 0xFFFF_FFFFL, reason = MaskReason.EXPLICIT_MASK),
            ),
        )

        for ((label, pair) in coveringCases) {
            val (tileRect, box) = pair
            val pixels = IntArray(totalPixels) { secretSentinel }
            val overwritten = DirtyTileRedactor.redactPixels(
                pixelsArgb = pixels,
                tileRectDp = tileRect,
                widthPx = width,
                heightPx = height,
                maskedBoxes = listOf(box),
                scaleX100 = 100,
                maskColorArgb = maskColor,
            )
            assertEquals(totalPixels, overwritten, "$label must overwrite 100% of covered tile pixels")
            assertEquals(0, pixels.count { it == secretSentinel }, "$label must leave 0 secret pixels")

            // Full PNG encode + decode verification
            val pngPixels = IntArray(totalPixels) { secretSentinel }
            val tile = DirtyTileRedactor.redactAndEncodeTile(
                winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
                pixelsArgb = pngPixels,
                tileRectDp = tileRect,
                widthPx = width,
                heightPx = height,
                maskedBoxes = listOf(box),
                scaleX100 = 100,
                maskColorArgb = maskColor,
            )
            assertNotNull(tile, "$label must produce redacted tile")
            val decoded = DirtyTileRedactor.decodePng(tile!!.data)
            assertEquals(0, decoded.pixelsArgb.count { it == secretSentinel }, "$label decoded PNG must leak 0 secret pixels")
        }

        // Far off-tile box at x=Int.MAX_VALUE must NOT overflow into tile (0 pixels overwritten)
        val offTilePixels = IntArray(totalPixels) { secretSentinel }
        val offTileOverwritten = DirtyTileRedactor.redactPixels(
            pixelsArgb = offTilePixels,
            tileRectDp = DirtyTileRedactor.TileRectDp(0, 0, width, height),
            widthPx = width,
            heightPx = height,
            maskedBoxes = listOf(MaskBox(x = Int.MAX_VALUE, y = 0, w = 10L, h = 10L, reason = MaskReason.EXPLICIT_MASK)),
            scaleX100 = 100,
            maskColorArgb = maskColor,
        )
        assertEquals(0, offTileOverwritten, "far right off-tile MaskBox must overwrite 0 pixels")

        // Huge paddingPx = Int.MAX_VALUE on in-tile box must saturate cleanly to entire tile without wraparound
        val hugePadPixels = IntArray(totalPixels) { secretSentinel }
        val hugePadOverwritten = DirtyTileRedactor.redactPixels(
            pixelsArgb = hugePadPixels,
            tileRectDp = DirtyTileRedactor.TileRectDp(0, 0, width, height),
            widthPx = width,
            heightPx = height,
            maskedBoxes = listOf(MaskBox(x = 2, y = 2, w = 2L, h = 2L, reason = MaskReason.EXPLICIT_MASK)),
            scaleX100 = 100,
            maskColorArgb = maskColor,
            paddingPx = Int.MAX_VALUE,
        )
        assertEquals(totalPixels, hugePadOverwritten, "huge paddingPx must saturate to full tile without Int wrap")
    }

    @Test
    fun `redactAndEncodeTile fails closed on non-positive scaleX100 and decodePng rejects overflowing chunk lengths`() {
        val secretSentinel = 0xFFFF0000.toInt()
        val maskBoxes = listOf(MaskBox(x = 0, y = 0, w = 16L, h = 16L, reason = MaskReason.PASSWORD_INPUT))

        for (badScale in listOf(0, -1, -50, Int.MIN_VALUE)) {
            val pixels = IntArray(16 * 16) { secretSentinel }
            val tile = DirtyTileRedactor.redactAndEncodeTile(
                winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
                pixelsArgb = pixels,
                tileRectDp = DirtyTileRedactor.TileRectDp(0, 0, 16, 16),
                widthPx = 16,
                heightPx = 16,
                maskedBoxes = maskBoxes,
                scaleX100 = badScale,
            )
            assertNull(tile, "redactAndEncodeTile with scaleX100=$badScale must fail closed with null")
        }

        // Malformed PNG with chunkLen = 0x7FFF_FFF8 (previously overflowed pos + 12 + chunkLen!)
        val pngHeader = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        val overflowChunk1 = pngHeader + byteArrayOf(
            0x7F, 0xFF.toByte(), 0xFF.toByte(), 0xF8.toByte(), // chunkLen = 0x7FFF_FFF8
            0x49, 0x48, 0x44, 0x52, // "IHDR"
            0x00, 0x00, 0x00, 0x00, // dummy CRC
        )
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(overflowChunk1)
        }

        val overflowChunk2 = pngHeader + byteArrayOf(
            0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte(), // chunkLen = 0xFFFF_FFFF
            0x49, 0x48, 0x44, 0x52,
            0x00, 0x00, 0x00, 0x00,
        )
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(overflowChunk2)
        }
    }

    @Test
    fun `decodePng rejects crafted 77-byte overflowing IHDR dimensions with IllegalArgumentException and zero OOM`() {
        fun putU32BE(buf: ByteArray, offset: Int, v: Long) {
            buf[offset] = ((v ushr 24) and 0xFFL).toByte()
            buf[offset + 1] = ((v ushr 16) and 0xFFL).toByte()
            buf[offset + 2] = ((v ushr 8) and 0xFFL).toByte()
            buf[offset + 3] = (v and 0xFFL).toByte()
        }

        fun writeChunk(out: ByteArrayOutputStream, type: String, data: ByteArray) {
            val lenBuf = ByteArray(4)
            putU32BE(lenBuf, 0, data.size.toLong())
            out.write(lenBuf)
            val body = ByteArray(4 + data.size)
            for (i in 0 until 4) body[i] = type[i].code.toByte()
            System.arraycopy(data, 0, body, 4, data.size)
            out.write(body)
            val crcBuf = ByteArray(4)
            putU32BE(crcBuf, 0, RtrpCrc32.compute(body))
            out.write(crcBuf)
        }

        fun zlibSingleZeroByte(): ByteArray {
            val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, false)
            return try {
                deflater.setInput(byteArrayOf(0))
                deflater.finish()
                val buf = ByteArray(64)
                val n = deflater.deflate(buf)
                buf.copyOf(n)
            } finally {
                deflater.end()
            }
        }

        fun craftMaliciousPng(widthU32: Long, heightU32: Long): ByteArray {
            val out = ByteArrayOutputStream(80)
            out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
            val ihdr = ByteArray(13)
            putU32BE(ihdr, 0, widthU32)
            putU32BE(ihdr, 4, heightU32)
            ihdr[8] = 8 // bit depth
            ihdr[9] = 6 // RGBA
            ihdr[10] = 0 // compression
            ihdr[11] = 0 // filter
            ihdr[12] = 0 // interlace
            writeChunk(out, "IHDR", ihdr)
            writeChunk(out, "IDAT", zlibSingleZeroByte())
            writeChunk(out, "IEND", ByteArray(0))
            return out.toByteArray()
        }

        val craftedDimensionCases = listOf(
            "0x40000000 x 1 (4 GiB IntArray OOM attack)" to (0x4000_0000L to 1L),
            "0x20000001 x 1 (NegativeArraySizeException attack)" to (0x2000_0001L to 1L),
            "0xFFFFFFFF x 0xFFFFFFFF (u32 max overflow)" to (0xFFFF_FFFFL to 0xFFFF_FFFFL),
            "0 x 1 (zero width)" to (0L to 1L),
            "1 x 0 (zero height)" to (1L to 0L),
            "4097 x 1 (exceeds MAX_DECODE_DIM_PX)" to (4097L to 1L),
            "1 x 4097 (exceeds MAX_DECODE_DIM_PX)" to (1L to 4097L),
            "4096 x 4096 (exceeds MAX_DECODE_PIXELS)" to (4096L to 4096L),
        )

        for ((label, dims) in craftedDimensionCases) {
            val png = craftMaliciousPng(dims.first, dims.second)
            assertTrue(png.size <= 80, "$label payload should stay tiny (was ${png.size} bytes)")
            assertThrows(
                IllegalArgumentException::class.java,
                { DirtyTileRedactor.decodePng(png) },
                "$label must throw IllegalArgumentException cleanly (never OOM / NegativeArraySizeException)",
            )
        }

        // encodePng also rejects oversized dimensions cleanly via IllegalArgumentException
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.encodePng(IntArray(1), 0x4000_0000, 1)
        }
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.encodePng(IntArray(1), 4097, 1)
        }
    }

    private fun testPutU32BE(buf: ByteArray, offset: Int, v: Long) {
        buf[offset] = ((v ushr 24) and 0xFFL).toByte()
        buf[offset + 1] = ((v ushr 16) and 0xFFL).toByte()
        buf[offset + 2] = ((v ushr 8) and 0xFFL).toByte()
        buf[offset + 3] = (v and 0xFFL).toByte()
    }

    private fun testWriteChunk(out: ByteArrayOutputStream, type: String, data: ByteArray) {
        val lenBuf = ByteArray(4)
        testPutU32BE(lenBuf, 0, data.size.toLong())
        out.write(lenBuf)
        val body = ByteArray(4 + data.size)
        for (i in 0 until 4) body[i] = type[i].code.toByte()
        System.arraycopy(data, 0, body, 4, data.size)
        out.write(body)
        val crcBuf = ByteArray(4)
        testPutU32BE(crcBuf, 0, RtrpCrc32.compute(body))
        out.write(crcBuf)
    }

    private fun testMakeIhdr(width: Long, height: Long): ByteArray {
        val ihdr = ByteArray(13)
        testPutU32BE(ihdr, 0, width)
        testPutU32BE(ihdr, 4, height)
        ihdr[8] = 8 // bit depth
        ihdr[9] = 6 // RGBA
        ihdr[10] = 0 // compression
        ihdr[11] = 0 // filter
        ihdr[12] = 0 // interlace
        return ihdr
    }

    private fun testZlibCompress(raw: ByteArray, level: Int = Deflater.DEFAULT_COMPRESSION): ByteArray {
        val deflater = Deflater(level, false)
        return try {
            deflater.setInput(raw)
            deflater.finish()
            val out = ByteArrayOutputStream(maxOf(64, raw.size / 4))
            val buf = ByteArray(4096)
            while (!deflater.finished()) {
                val n = deflater.deflate(buf)
                if (n > 0) out.write(buf, 0, n)
            }
            out.toByteArray()
        } finally {
            deflater.end()
        }
    }

    private fun testBuildPng(chunks: List<Pair<String, ByteArray>>): ByteArray {
        val out = ByteArrayOutputStream(128)
        out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
        for ((type, data) in chunks) {
            testWriteChunk(out, type, data)
        }
        return out.toByteArray()
    }

    @Test
    fun `decodePng rejects zlib zip bombs, truncated Adler-32 trailers, trailing IDAT bytes, and preset dictionaries`() {
        val ihdr1x1 = testMakeIhdr(1L, 1L) // expectedRawLen = 5
        val validRaw5 = byteArrayOf(0, 0x11, 0x22, 0x33, 0xFF.toByte())
        val validZlib5 = testZlibCompress(validRaw5)

        // Baseline valid 1x1 PNG decodes cleanly
        val ok = DirtyTileRedactor.decodePng(
            testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to validZlib5, "IEND" to ByteArray(0))),
        )
        assertEquals(1, ok.width)
        assertEquals(1, ok.height)
        assertEquals(0xFF112233.toInt(), ok.pixelsArgb[0])

        // Consecutive split IDAT chunks decode bit-exactly
        val splitMid = validZlib5.size / 2
        val multiIdatOk = DirtyTileRedactor.decodePng(
            testBuildPng(
                listOf(
                    "IHDR" to ihdr1x1,
                    "IDAT" to validZlib5.copyOfRange(0, splitMid),
                    "IDAT" to validZlib5.copyOfRange(splitMid, validZlib5.size),
                    "IEND" to ByteArray(0),
                ),
            ),
        )
        assertEquals(0xFF112233.toInt(), multiIdatOk.pixelsArgb[0])

        // 1. Zlib zip bombs expanding past expectedRawLen (expectedRawLen + 1, 1024 B, 10 MiB)
        val bombPlusOne = testZlibCompress(ByteArray(6))
        val bomb1KiB = testZlibCompress(ByteArray(1_024))
        val bomb10MiB = testZlibCompress(ByteArray(10 * 1024 * 1024), Deflater.BEST_COMPRESSION)

        val zipBombCases = listOf(
            "zlib expands to expectedRawLen + 1 (6 > 5)" to bombPlusOne,
            "zlib expands to 1024 bytes (> 5)" to bomb1KiB,
            "zlib 10 MiB zip bomb (> 5)" to bomb10MiB,
        )
        for ((label, payload) in zipBombCases) {
            val png = testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to payload, "IEND" to ByteArray(0)))
            assertThrows(
                IllegalArgumentException::class.java,
                { DirtyTileRedactor.decodePng(png) },
                "$label must throw IllegalArgumentException",
            )
        }

        // 2. Truncated zlib Adler-32 trailer (-1 B, -2 B, -4 B) & corrupted Adler-32 checksum
        for (stripBytes in listOf(1, 2, 4)) {
            val truncTrailer = validZlib5.copyOf(validZlib5.size - stripBytes)
            val png = testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to truncTrailer, "IEND" to ByteArray(0)))
            assertThrows(
                IllegalArgumentException::class.java,
                { DirtyTileRedactor.decodePng(png) },
                "truncated zlib Adler-32 trailer (-$stripBytes B) must throw IllegalArgumentException",
            )
        }
        val corruptAdler = validZlib5.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 0x01).toByte() }
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to corruptAdler, "IEND" to ByteArray(0))),
            )
        }

        // 3. Trailing junk bytes inside IDAT after valid zlib stream
        val trailingJunkIdat = validZlib5 + byteArrayOf(0xDE.toByte(), 0xAD.toByte(), 0xBE.toByte(), 0xEF.toByte())
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to trailingJunkIdat, "IEND" to ByteArray(0))),
            )
        }

        // 4. Preset dictionary (FDICT = 1: CMF=0x78, FLG=0xBB -> valid FCHECK, plus 4-byte DICTID)
        val fdictZlib = byteArrayOf(0x78, 0xBB.toByte(), 0x01, 0x02, 0x03, 0x04, 0x03, 0x00)
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to fdictZlib, "IEND" to ByteArray(0))),
            )
        }

        // 5. Empty IDAT and large valid-range IHDR (1024x4096) with tiny corrupt IDAT (no 16 MiB upfront spike)
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to ByteArray(0), "IEND" to ByteArray(0))),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IHDR" to testMakeIhdr(1024L, 4096L), "IDAT" to byteArrayOf(0x78), "IEND" to ByteArray(0))),
            )
        }
    }

    @Test
    fun `decodePng enforces strict PNG framing on missing or truncated IEND, non-empty IEND, trailing bytes, IHDR order, and non-consecutive IDAT`() {
        val valid4x4 = DirtyTileRedactor.encodePng(IntArray(16) { 0xFF336699.toInt() }, 4, 4)

        // 1. Exhaustive truncation of EVERY prefix 0 until valid4x4.size (including last 12 bytes through IEND)
        for (len in 0 until valid4x4.size) {
            assertThrows(
                IllegalArgumentException::class.java,
                { DirtyTileRedactor.decodePng(valid4x4.copyOf(len)) },
                "truncated PNG prefix len=$len/${valid4x4.size} must throw IllegalArgumentException",
            )
        }

        val ihdr1x1 = testMakeIhdr(1L, 1L)
        val validZlib5 = testZlibCompress(byteArrayOf(0, 1, 2, 3, 4))

        // 2. Missing IEND chunk
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to validZlib5)))
        }

        // 3. Non-empty IEND chunk (4 bytes with valid CRC)
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IHDR" to ihdr1x1, "IDAT" to validZlib5, "IEND" to byteArrayOf(1, 2, 3, 4))),
            )
        }

        // 4. Trailing bytes after valid IEND
        for (trailing in listOf(byteArrayOf(0), byteArrayOf(1, 2, 3, 4), ByteArray(16))) {
            assertThrows(IllegalArgumentException::class.java) {
                DirtyTileRedactor.decodePng(valid4x4 + trailing)
            }
        }

        // 5. IDAT before IHDR (and ancillary chunk before IHDR)
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(listOf("IDAT" to validZlib5, "IHDR" to ihdr1x1, "IEND" to ByteArray(0))),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(
                    listOf(
                        "tEXt" to "key\u0000val".encodeToByteArray(),
                        "IHDR" to ihdr1x1,
                        "IDAT" to validZlib5,
                        "IEND" to ByteArray(0),
                    ),
                ),
            )
        }

        // 6. Non-consecutive IDAT chunks (interleaved tEXt between two IDAT chunks)
        val mid = validZlib5.size / 2
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(
                testBuildPng(
                    listOf(
                        "IHDR" to ihdr1x1,
                        "IDAT" to validZlib5.copyOfRange(0, mid),
                        "tEXt" to "a\u0000b".encodeToByteArray(),
                        "IDAT" to validZlib5.copyOfRange(mid, validZlib5.size),
                        "IEND" to ByteArray(0),
                    ),
                ),
            )
        }

        // 7. Missing IDAT chunk
        assertThrows(IllegalArgumentException::class.java) {
            DirtyTileRedactor.decodePng(testBuildPng(listOf("IHDR" to ihdr1x1, "IEND" to ByteArray(0))))
        }
    }
}
