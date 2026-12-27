package com.ratata.replay.core

import java.io.ByteArrayOutputStream
import java.util.zip.Deflater
import java.util.zip.Inflater
import kotlin.math.ceil
import kotlin.math.floor

/**
 * Pure-Kotlin pre-encode pixel redactor over a caller-provided reusable `IntArray` tile buffer,
 * paired with a deterministic zero-dependency PNG encoder and minimal PNG decoder for pixel verification.
 *
 * Security Guarantees:
 * - `WIN_FLAG_SECURE` windows ALWAYS produce zero tiles (`null`).
 * - Every masked bounding box is expanded by `SAFETY_PADDING_PX = 1` pixel on all four sides
 *   to eliminate sub-pixel scaling bleed before pixel overwrite.
 * - Redaction executes strictly BEFORE image compression/encoding so zero masked pixels ever
 *   enter the encoded image bitstream.
 */
object DirtyTileRedactor {
    const val SAFETY_PADDING_PX: Int = 1
    const val DEFAULT_MASK_COLOR_ARGB: Int = 0xFF1F2937.toInt() // Opaque dark slate
    const val MAX_TILE_DIM_PX: Int = 256
    const val MAX_DECODE_DIM_PX: Int = 4096
    const val MAX_DECODE_PIXELS: Long = 4_194_304L
    const val MAX_DECODE_RAW_BYTES: Long = 16_781_312L
    const val MAX_DECODE_IDAT_BYTES: Long = MAX_DECODE_RAW_BYTES + 65_536L

    private val PNG_SIGNATURE = byteArrayOf(
        0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    )

    data class TileRectDp(
        val x: Int,
        val y: Int,
        val w: Int,
        val h: Int,
    )

    data class DecodedPng(
        val width: Int,
        val height: Int,
        val pixelsArgb: IntArray,
    )

    /**
     * Overwrites every pixel in [pixelsArgb] (row-major, length `>= widthPx * heightPx`)
     * intersecting any [maskedBoxes] with opaque [maskColorArgb], expanding each box by
     * [SAFETY_PADDING_PX] on all sides.
     *
     * @param tileRectDp logical dp origin and dimensions of the tile
     * @param widthPx physical pixel width of the tile buffer
     * @param heightPx physical pixel height of the tile buffer
     * @param scaleX100 logical-to-tile pixel scale × 100 (e.g. `100` = 1 px/dp, `50` = 0.5 px/dp)
     * @return number of pixels overwritten
     */
    fun redactPixels(
        pixelsArgb: IntArray,
        tileRectDp: TileRectDp,
        widthPx: Int,
        heightPx: Int,
        maskedBoxes: List<MaskBox>,
        scaleX100: Int,
        maskColorArgb: Int = DEFAULT_MASK_COLOR_ARGB,
        paddingPx: Int = SAFETY_PADDING_PX,
    ): Int {
        if (widthPx <= 0 || heightPx <= 0 || maskedBoxes.isEmpty() || scaleX100 <= 0) return 0
        val requiredPixels = widthPx.toLong() * heightPx.toLong()
        require(pixelsArgb.size.toLong() >= requiredPixels) {
            "tile pixel buffer too small: ${pixelsArgb.size} < $requiredPixels"
        }
        val opaqueMask = maskColorArgb or (0xFF shl 24)
        val scale = scaleX100.toDouble() / 100.0
        val pad = paddingPx.coerceAtLeast(0).toDouble()
        val maxW = widthPx.toDouble()
        val maxH = heightPx.toDouble()
        var overwritten = 0

        for (box in maskedBoxes) {
            if (box.w <= 0L || box.h <= 0L) continue
            val relLeftDp = box.x.toDouble() - tileRectDp.x.toDouble()
            val relTopDp = box.y.toDouble() - tileRectDp.y.toDouble()
            val relRightDp = relLeftDp + box.w.toDouble()
            val relBottomDp = relTopDp + box.h.toDouble()

            val pxLeft = (floor(relLeftDp * scale) - pad).coerceIn(0.0, maxW).toInt()
            val pxTop = (floor(relTopDp * scale) - pad).coerceIn(0.0, maxH).toInt()
            val pxRight = (ceil(relRightDp * scale) + pad).coerceIn(0.0, maxW).toInt()
            val pxBottom = (ceil(relBottomDp * scale) + pad).coerceIn(0.0, maxH).toInt()

            if (pxLeft >= pxRight || pxTop >= pxBottom) continue
            for (row in pxTop until pxBottom) {
                val rowOffset = row * widthPx
                for (col in pxLeft until pxRight) {
                    pixelsArgb[rowOffset + col] = opaqueMask
                    overwritten++
                }
            }
        }
        return overwritten
    }

    /**
     * Full pre-encode redaction + PNG encoding for a single tile, returning `null` immediately
     * if [winFlags] has `WIN_FLAG_SECURE` set.
     */
    fun redactAndEncodeTile(
        winFlags: Int,
        pixelsArgb: IntArray,
        tileRectDp: TileRectDp,
        widthPx: Int,
        heightPx: Int,
        maskedBoxes: List<MaskBox>,
        scaleX100: Int,
        maskColorArgb: Int = DEFAULT_MASK_COLOR_ARGB,
    ): DirtyTile? {
        if ((winFlags and RtrpConstants.WIN_FLAG_SECURE) != 0) {
            return null
        }
        if (widthPx <= 0 || heightPx <= 0 || widthPx > MAX_TILE_DIM_PX || heightPx > MAX_TILE_DIM_PX || scaleX100 <= 0) {
            return null
        }
        redactPixels(pixelsArgb, tileRectDp, widthPx, heightPx, maskedBoxes, scaleX100, maskColorArgb)
        val pngBytes = encodePng(pixelsArgb, widthPx, heightPx)
        return DirtyTile(
            x = tileRectDp.x.coerceIn(0, 0xFFFF),
            y = tileRectDp.y.coerceIn(0, 0xFFFF),
            w = tileRectDp.w.coerceIn(0, 0xFFFF),
            h = tileRectDp.h.coerceIn(0, 0xFFFF),
            data = pngBytes,
        )
    }

    /**
     * Deterministic pure-Kotlin 8-bit RGBA PNG encoder using zlib `Deflater` closed in `finally`.
     */
    fun encodePng(pixelsArgb: IntArray, width: Int, height: Int): ByteArray {
        require(width > 0 && height > 0) { "PNG dimensions must be positive" }
        val widthLong = width.toLong()
        val heightLong = height.toLong()
        val pixelCountLong = widthLong * heightLong
        require(
            widthLong <= MAX_DECODE_DIM_PX.toLong() &&
                heightLong <= MAX_DECODE_DIM_PX.toLong() &&
                pixelCountLong <= MAX_DECODE_PIXELS,
        ) {
            "PNG dimensions exceed cap: ${width}x${height}"
        }
        require(pixelsArgb.size.toLong() >= pixelCountLong) { "pixel buffer smaller than width * height" }
        val scanlineLenLong = heightLong * (1L + widthLong * 4L)
        require(scanlineLenLong <= MAX_DECODE_RAW_BYTES) { "PNG scanline buffer exceeds cap: $scanlineLenLong" }

        val scanlineBytes = ByteArray(scanlineLenLong.toInt())
        var dst = 0
        for (y in 0 until height) {
            scanlineBytes[dst++] = 0 // Filter type 0 (None)
            val rowStart = y * width
            for (x in 0 until width) {
                val argb = pixelsArgb[rowStart + x]
                scanlineBytes[dst++] = ((argb ushr 16) and 0xFF).toByte() // R
                scanlineBytes[dst++] = ((argb ushr 8) and 0xFF).toByte() // G
                scanlineBytes[dst++] = (argb and 0xFF).toByte() // B
                scanlineBytes[dst++] = ((argb ushr 24) and 0xFF).toByte() // A
            }
        }

        val compressedIdat = zlibCompress(scanlineBytes)

        val out = ByteArrayOutputStream(64 + compressedIdat.size)
        out.write(PNG_SIGNATURE)

        // IHDR
        val ihdr = ByteArray(13)
        putU32BE(ihdr, 0, width.toLong())
        putU32BE(ihdr, 4, height.toLong())
        ihdr[8] = 8 // bit depth
        ihdr[9] = 6 // color type RGBA
        ihdr[10] = 0 // compression method
        ihdr[11] = 0 // filter method
        ihdr[12] = 0 // interlace method
        writePngChunk(out, "IHDR", ihdr)

        // IDAT
        writePngChunk(out, "IDAT", compressedIdat)

        // IEND
        writePngChunk(out, "IEND", ByteArray(0))

        return out.toByteArray()
    }

    /**
     * Minimal pure-Kotlin PNG decoder (8-bit RGBA, non-interlaced) for pixel-level redaction verification.
     */
    fun decodePng(bytes: ByteArray): DecodedPng {
        if (bytes.size < 8) throw IllegalArgumentException("truncated PNG signature")
        for (i in 0 until 8) {
            if (bytes[i] != PNG_SIGNATURE[i]) throw IllegalArgumentException("invalid PNG signature")
        }

        var pos = 8
        var widthLong = -1L
        var heightLong = -1L
        var hasIhdr = false
        var hasIend = false
        var seenAnyChunk = false
        var seenIdat = false
        var idatEnded = false
        var totalIdatBytes = 0L
        val idatStream = ByteArrayOutputStream()

        while (bytes.size - pos >= 12) {
            val chunkLenLong = readU32BE(bytes, pos)
            if (chunkLenLong > (bytes.size - pos - 12).toLong()) {
                throw IllegalArgumentException("truncated PNG chunk")
            }
            val chunkLen = chunkLenLong.toInt()
            val typeStr = String(bytes, pos + 4, 4, Charsets.US_ASCII)
            val dataStart = pos + 8
            val dataEnd = dataStart + chunkLen
            val expectedCrc = readU32BE(bytes, dataEnd)
            val actualCrc = RtrpCrc32.compute(bytes, pos + 4, dataEnd)
            if (actualCrc != expectedCrc) {
                throw IllegalArgumentException("PNG chunk $typeStr CRC mismatch")
            }

            if (!seenAnyChunk && typeStr != "IHDR") {
                throw IllegalArgumentException("PNG must begin with IHDR chunk")
            }
            seenAnyChunk = true

            if (typeStr == "IDAT") {
                if (idatEnded) {
                    throw IllegalArgumentException("non-consecutive PNG IDAT chunks")
                }
                seenIdat = true
            } else if (seenIdat) {
                idatEnded = true
            }

            when (typeStr) {
                "IHDR" -> {
                    if (hasIhdr) throw IllegalArgumentException("duplicate PNG IHDR")
                    if (chunkLen != 13) throw IllegalArgumentException("invalid IHDR length")
                    val w = readU32BE(bytes, dataStart)
                    val h = readU32BE(bytes, dataStart + 4)
                    if (w !in 1L..MAX_DECODE_DIM_PX.toLong() || h !in 1L..MAX_DECODE_DIM_PX.toLong()) {
                        throw IllegalArgumentException("invalid PNG dimensions: ${w}x${h}")
                    }
                    val pixelCount = w * h
                    if (pixelCount > MAX_DECODE_PIXELS) {
                        throw IllegalArgumentException("PNG pixel count exceeds cap: $pixelCount > $MAX_DECODE_PIXELS")
                    }
                    val bitDepth = bytes[dataStart + 8].toInt() and 0xFF
                    val colorType = bytes[dataStart + 9].toInt() and 0xFF
                    val compression = bytes[dataStart + 10].toInt() and 0xFF
                    val filterMethod = bytes[dataStart + 11].toInt() and 0xFF
                    val interlace = bytes[dataStart + 12].toInt() and 0xFF
                    if (bitDepth != 8 || colorType != 6 || compression != 0 || filterMethod != 0 || interlace != 0) {
                        throw IllegalArgumentException(
                            "unsupported PNG format: depth=$bitDepth color=$colorType comp=$compression filter=$filterMethod interlace=$interlace",
                        )
                    }
                    widthLong = w
                    heightLong = h
                    hasIhdr = true
                }
                "IDAT" -> {
                    totalIdatBytes += chunkLenLong
                    if (totalIdatBytes > MAX_DECODE_IDAT_BYTES) {
                        throw IllegalArgumentException("PNG IDAT size exceeds cap: $totalIdatBytes > $MAX_DECODE_IDAT_BYTES")
                    }
                    idatStream.write(bytes, dataStart, chunkLen)
                }
                "IEND" -> {
                    if (chunkLen != 0) {
                        throw IllegalArgumentException("invalid non-empty PNG IEND chunk: $chunkLen")
                    }
                    hasIend = true
                    pos = dataEnd + 4
                    break
                }
            }
            pos = dataEnd + 4
        }

        if (!hasIhdr || widthLong <= 0L || heightLong <= 0L) {
            throw IllegalArgumentException("missing PNG IHDR chunk")
        }
        if (!hasIend) {
            throw IllegalArgumentException("missing PNG IEND chunk")
        }
        if (pos != bytes.size) {
            throw IllegalArgumentException("trailing bytes or truncated PNG chunk (${bytes.size - pos} bytes)")
        }
        if (!seenIdat) {
            throw IllegalArgumentException("missing PNG IDAT chunk")
        }
        val pixelCountLong = widthLong * heightLong
        if (pixelCountLong > MAX_DECODE_PIXELS) {
            throw IllegalArgumentException("PNG pixel count exceeds cap: $pixelCountLong > $MAX_DECODE_PIXELS")
        }
        val strideLong = widthLong * 4L
        val expectedRawLenLong = heightLong * (1L + strideLong)
        if (expectedRawLenLong <= 0L || expectedRawLenLong > MAX_DECODE_RAW_BYTES) {
            throw IllegalArgumentException("PNG raw scanline size exceeds cap: $expectedRawLenLong > $MAX_DECODE_RAW_BYTES")
        }
        val width = widthLong.toInt()
        val height = heightLong.toInt()
        val stride = strideLong.toInt()
        val expectedRawLen = expectedRawLenLong.toInt()

        val raw = zlibDecompress(idatStream.toByteArray(), expectedRawLen)
        if (raw.size != expectedRawLen) {
            throw IllegalArgumentException("unexpected PNG raw scanline size: ${raw.size} != $expectedRawLen")
        }

        val prevRow = ByteArray(stride)
        val currRow = ByteArray(stride)
        val pixels = IntArray(pixelCountLong.toInt())

        for (y in 0 until height) {
            val rowOffset = y * (1 + stride)
            val filter = raw[rowOffset].toInt() and 0xFF
            for (i in 0 until stride) {
                val rawByte = raw[rowOffset + 1 + i].toInt() and 0xFF
                val a = if (i >= 4) currRow[i - 4].toInt() and 0xFF else 0
                val b = prevRow[i].toInt() and 0xFF
                val c = if (i >= 4) prevRow[i - 4].toInt() and 0xFF else 0
                val recon = when (filter) {
                    0 -> rawByte
                    1 -> (rawByte + a) and 0xFF
                    2 -> (rawByte + b) and 0xFF
                    3 -> (rawByte + ((a + b) ushr 1)) and 0xFF
                    4 -> (rawByte + paethPredictor(a, b, c)) and 0xFF
                    else -> throw IllegalArgumentException("unsupported PNG filter: $filter")
                }
                currRow[i] = recon.toByte()
            }
            val dstRow = y * width
            for (x in 0 until width) {
                val r = currRow[x * 4].toInt() and 0xFF
                val g = currRow[x * 4 + 1].toInt() and 0xFF
                val b = currRow[x * 4 + 2].toInt() and 0xFF
                val a = currRow[x * 4 + 3].toInt() and 0xFF
                pixels[dstRow + x] = (a shl 24) or (r shl 16) or (g shl 8) or b
            }
            System.arraycopy(currRow, 0, prevRow, 0, stride)
        }

        return DecodedPng(width, height, pixels)
    }

    private fun paethPredictor(a: Int, b: Int, c: Int): Int {
        val p = a + b - c
        val pa = kotlin.math.abs(p - a)
        val pb = kotlin.math.abs(p - b)
        val pc = kotlin.math.abs(p - c)
        return when {
            pa <= pb && pa <= pc -> a
            pb <= pc -> b
            else -> c
        }
    }

    private fun zlibCompress(input: ByteArray): ByteArray {
        val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, false)
        try {
            deflater.setInput(input)
            deflater.finish()
            val out = ByteArrayOutputStream(maxOf(64, input.size / 2))
            val scratch = ByteArray(4096)
            while (!deflater.finished()) {
                val n = deflater.deflate(scratch)
                if (n > 0) out.write(scratch, 0, n)
            }
            return out.toByteArray()
        } finally {
            deflater.end()
        }
    }

    private fun zlibDecompress(input: ByteArray, expectedLen: Int): ByteArray {
        if (input.isEmpty()) {
            throw IllegalArgumentException("empty PNG zlib stream")
        }
        val inflater = Inflater(false)
        try {
            inflater.setInput(input)
            var out = ByteArray(minOf(expectedLen, 65_536))
            var total = 0
            val scratch = ByteArray(8_192)
            val probe = ByteArray(1)

            while (!inflater.finished()) {
                if (total < expectedLen) {
                    val toRead = minOf(scratch.size, expectedLen - total)
                    val n = inflater.inflate(scratch, 0, toRead)
                    if (n > 0) {
                        val needed = total + n
                        if (needed > out.size) {
                            val nextSize = minOf(expectedLen, maxOf(needed, maxOf(out.size * 2, 256)))
                            out = out.copyOf(nextSize)
                        }
                        System.arraycopy(scratch, 0, out, total, n)
                        total = needed
                    } else if (!inflater.finished()) {
                        if (inflater.needsDictionary()) {
                            throw IllegalArgumentException("PNG zlib stream requires preset dictionary")
                        }
                        if (inflater.needsInput()) {
                            throw IllegalArgumentException("truncated or invalid PNG zlib stream")
                        }
                    }
                } else {
                    val n = inflater.inflate(probe, 0, 1)
                    if (n > 0) {
                        throw IllegalArgumentException("PNG zlib stream expands past expected size ($expectedLen)")
                    }
                    if (!inflater.finished()) {
                        if (inflater.needsDictionary()) {
                            throw IllegalArgumentException("PNG zlib stream requires preset dictionary")
                        }
                        if (inflater.needsInput()) {
                            throw IllegalArgumentException("truncated PNG zlib trailer")
                        }
                    }
                }
            }

            if (inflater.remaining != 0) {
                throw IllegalArgumentException("trailing bytes after PNG zlib stream (${inflater.remaining} bytes)")
            }
            if (total != expectedLen) {
                throw IllegalArgumentException("unexpected PNG raw scanline size: $total != $expectedLen")
            }
            return if (out.size == total) out else out.copyOf(total)
        } catch (e: java.util.zip.DataFormatException) {
            throw IllegalArgumentException("invalid PNG zlib stream: ${e.message}", e)
        } finally {
            inflater.end()
        }
    }

    private fun writePngChunk(out: ByteArrayOutputStream, type: String, data: ByteArray) {
        val lenBuf = ByteArray(4)
        putU32BE(lenBuf, 0, data.size.toLong())
        out.write(lenBuf)

        val typeAndData = ByteArray(4 + data.size)
        for (i in 0 until 4) {
            typeAndData[i] = type[i].code.toByte()
        }
        System.arraycopy(data, 0, typeAndData, 4, data.size)
        out.write(typeAndData)

        val crc = RtrpCrc32.compute(typeAndData)
        val crcBuf = ByteArray(4)
        putU32BE(crcBuf, 0, crc)
        out.write(crcBuf)
    }

    private fun putU32BE(buf: ByteArray, offset: Int, v: Long) {
        buf[offset] = ((v ushr 24) and 0xFFL).toByte()
        buf[offset + 1] = ((v ushr 16) and 0xFFL).toByte()
        buf[offset + 2] = ((v ushr 8) and 0xFFL).toByte()
        buf[offset + 3] = (v and 0xFFL).toByte()
    }

    private fun readU32BE(buf: ByteArray, offset: Int): Long {
        val b0 = (buf[offset].toInt() and 0xFF).toLong()
        val b1 = (buf[offset + 1].toInt() and 0xFF).toLong()
        val b2 = (buf[offset + 2].toInt() and 0xFF).toLong()
        val b3 = (buf[offset + 3].toInt() and 0xFF).toLong()
        return (b0 shl 24) or (b1 shl 16) or (b2 shl 8) or b3
    }
}
