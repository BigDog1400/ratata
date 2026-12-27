package com.ratata.replay.core

import java.io.ByteArrayOutputStream
import java.util.zip.DataFormatException
import java.util.zip.Deflater
import java.util.zip.Inflater

/**
 * Strict, zip-bomb-safe RTRP v1 compression and decompression for all 4 wire codecs:
 * `none`, `zstd` (pure-Kotlin RFC 8878), `deflate_raw` (RFC 1951), and `gzip` (strict
 * multi-member RFC 1952 over `Inflater(true)`).
 *
 * Every `Inflater` and `Deflater` is unconditionally closed via `.end()` in `finally`.
 */
object RtrpCompression {
    private const val SCRATCH_SIZE = 8_192

    data class InflateResult(
        val data: ByteArray,
        val bytesConsumed: Int,
    )

    private fun readU16LE(buf: ByteArray, offset: Int): Int =
        (buf[offset].toInt() and 0xFF) or ((buf[offset + 1].toInt() and 0xFF) shl 8)

    private fun readU32LE(buf: ByteArray, offset: Int): Long {
        val b0 = (buf[offset].toInt() and 0xFF).toLong()
        val b1 = (buf[offset + 1].toInt() and 0xFF).toLong()
        val b2 = (buf[offset + 2].toInt() and 0xFF).toLong()
        val b3 = (buf[offset + 3].toInt() and 0xFF).toLong()
        return b0 or (b1 shl 8) or (b2 shl 16) or (b3 shl 24)
    }

    /** Compresses raw bytes via RFC 1951 DeflateRaw (`nowrap = true`). */
    fun deflateRaw(raw: ByteArray, level: Int = Deflater.DEFAULT_COMPRESSION): ByteArray {
        val deflater = Deflater(level, true)
        try {
            deflater.setInput(raw)
            deflater.finish()
            val out = ByteArrayOutputStream(maxOf(64, raw.size / 2))
            val scratch = ByteArray(SCRATCH_SIZE)
            while (!deflater.finished()) {
                val n = deflater.deflate(scratch)
                if (n > 0) {
                    out.write(scratch, 0, n)
                } else if (!deflater.finished()) {
                    throw RtrpException(RtrpErrorCode.COMPRESSION_FAILED, "deflater stalled")
                }
            }
            return out.toByteArray()
        } catch (e: RtrpException) {
            throw e
        } catch (e: Throwable) {
            throw RtrpException(RtrpErrorCode.COMPRESSION_FAILED, "deflate_raw failed: ${e.message}", e)
        } finally {
            deflater.end()
        }
    }

    /**
     * Deterministic RFC 1952 Gzip encoder (`mtime = 0`, `os = 0xFF`, IEEE CRC-32 + ISIZE).
     */
    fun gzipDeterministic(raw: ByteArray, level: Int = Deflater.DEFAULT_COMPRESSION): ByteArray {
        val deflated = deflateRaw(raw, level)
        val crc = RtrpCrc32.compute(raw)
        val isize = raw.size.toLong() and 0xFFFF_FFFFL
        val out = ByteArray(10 + deflated.size + 8)
        // 10-byte RFC 1952 header: ID1=0x1f, ID2=0x8b, CM=8, FLG=0, MTIME=0, XFL=0, OS=0xFF
        out[0] = 0x1F
        out[1] = 0x8B.toByte()
        out[2] = 0x08
        out[3] = 0x00
        out[4] = 0x00
        out[5] = 0x00
        out[6] = 0x00
        out[7] = 0x00
        out[8] = 0x00
        out[9] = 0xFF.toByte()
        System.arraycopy(deflated, 0, out, 10, deflated.size)
        val trailer = 10 + deflated.size
        out[trailer] = (crc and 0xFFL).toByte()
        out[trailer + 1] = ((crc ushr 8) and 0xFFL).toByte()
        out[trailer + 2] = ((crc ushr 16) and 0xFFL).toByte()
        out[trailer + 3] = ((crc ushr 24) and 0xFFL).toByte()
        out[trailer + 4] = (isize and 0xFFL).toByte()
        out[trailer + 5] = ((isize ushr 8) and 0xFFL).toByte()
        out[trailer + 6] = ((isize ushr 16) and 0xFFL).toByte()
        out[trailer + 7] = ((isize ushr 24) and 0xFFL).toByte()
        return out
    }

    /**
     * Strictly bounded RFC 1951 DeflateRaw inflater (`Inflater(true)`), never allocating
     * more than [cap] bytes, probing 1 sentinel byte at `outLen == cap` to catch zip bombs.
     */
    fun inflateRawBounded(
        compressed: ByteArray,
        offset: Int = 0,
        length: Int = compressed.size - offset,
        cap: Int,
    ): InflateResult {
        if (length <= 0 || offset < 0 || offset + length > compressed.size) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "empty or invalid deflate stream")
        }
        val inflater = Inflater(true)
        try {
            inflater.setInput(compressed, offset, length)
            var out = ByteArray(minOf(cap, RtrpConstants.MAX_DECOMPRESS_INITIAL_CAP))
            var outLen = 0
            val scratch = ByteArray(SCRATCH_SIZE)
            val probe = ByteArray(1)

            while (!inflater.finished()) {
                if (outLen < cap) {
                    val toRead = minOf(scratch.size, cap - outLen)
                    val n = inflater.inflate(scratch, 0, toRead)
                    if (n > 0) {
                        val needed = outLen + n
                        if (needed > out.size) {
                            val nextSize = minOf(cap, maxOf(needed, maxOf(out.size * 2, 256)))
                            out = out.copyOf(nextSize)
                        }
                        System.arraycopy(scratch, 0, out, outLen, n)
                        outLen = needed
                    } else if (!inflater.finished()) {
                        if (inflater.needsInput() || inflater.needsDictionary()) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated or invalid deflate stream")
                        }
                    }
                } else {
                    val n = inflater.inflate(probe, 0, 1)
                    if (n > 0) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSED_OVERFLOW, "deflate payload exceeded uncompressed cap")
                    }
                    if (!inflater.finished() && (inflater.needsInput() || inflater.needsDictionary())) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated deflate stream at cap boundary")
                    }
                }
            }

            val consumed = length - inflater.remaining
            val result = if (out.size == outLen) out else out.copyOf(outLen)
            return InflateResult(result, consumed)
        } catch (e: DataFormatException) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "corrupt deflate stream: ${e.message}", e)
        } finally {
            inflater.end()
        }
    }

    private fun skipGzipCString(buf: ByteArray, pos: Int): Int {
        var i = pos
        val maxIdx = minOf(buf.size, pos + 65_536)
        while (i < maxIdx) {
            if (buf[i].toInt() == 0) {
                return i + 1
            }
            i++
        }
        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "unterminated or overly long gzip header string")
    }

    /**
     * Strict RFC 1952 multi-member gzip decoder sharing [cap] across all members,
     * verifying magic/CM/reserved FLG bits, optional FEXTRA/FNAME/FCOMMENT/FHCRC,
     * per-member CRC-32 & ISIZE, and rejecting trailing bytes.
     */
    fun gunzipBounded(compressed: ByteArray, cap: Int): ByteArray {
        if (compressed.isEmpty()) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "empty gzip stream")
        }

        val members = ArrayList<ByteArray>(2)
        var totalOut = 0
        var offset = 0

        while (offset < compressed.size) {
            if (offset + 20 > compressed.size ||
                (compressed[offset].toInt() and 0xFF) != 0x1F ||
                (compressed[offset + 1].toInt() and 0xFF) != 0x8B ||
                (compressed[offset + 2].toInt() and 0xFF) != 0x08
            ) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid gzip member header")
            }

            val flg = compressed[offset + 3].toInt() and 0xFF
            if ((flg and 0xE0) != 0) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "reserved gzip flag bits set")
            }

            var pos = offset + 10

            // FEXTRA (0x04)
            if ((flg and 0x04) != 0) {
                if (pos + 2 > compressed.size) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated gzip FEXTRA length")
                }
                val xlen = readU16LE(compressed, pos)
                pos += 2 + xlen
                if (pos + 10 > compressed.size) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated gzip FEXTRA data")
                }
            }

            // FNAME (0x08)
            if ((flg and 0x08) != 0) {
                pos = skipGzipCString(compressed, pos)
            }

            // FCOMMENT (0x10)
            if ((flg and 0x10) != 0) {
                pos = skipGzipCString(compressed, pos)
            }

            // FHCRC (0x02)
            if ((flg and 0x02) != 0) {
                if (pos + 12 > compressed.size) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated gzip FHCRC")
                }
                val expectedHcrc = readU16LE(compressed, pos).toLong()
                val actualHcrc = RtrpCrc32.compute(compressed, offset, pos) and 0xFFFFL
                if (actualHcrc != expectedHcrc) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "gzip header CRC-16 mismatch")
                }
                pos += 2
            }

            if (pos + 8 >= compressed.size) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated gzip member body")
            }

            val inflated = inflateRawBounded(
                compressed = compressed,
                offset = pos,
                length = compressed.size - pos,
                cap = cap - totalOut,
            )

            val trailerPos = pos + inflated.bytesConsumed
            if (trailerPos + 8 > compressed.size) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated gzip trailer")
            }

            val expectedCrc = readU32LE(compressed, trailerPos)
            val expectedIsize = readU32LE(compressed, trailerPos + 4)

            val actualCrc = RtrpCrc32.compute(inflated.data)
            if (actualCrc != expectedCrc) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "gzip member CRC-32 mismatch")
            }
            if ((inflated.data.size.toLong() and 0xFFFF_FFFFL) != expectedIsize) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "gzip member ISIZE mismatch")
            }

            members.add(inflated.data)
            totalOut += inflated.data.size
            offset = trailerPos + 8
        }

        if (members.size == 1) {
            return members[0]
        }
        val combined = ByteArray(totalOut)
        var dst = 0
        for (m in members) {
            System.arraycopy(m, 0, combined, dst, m.size)
            dst += m.size
        }
        return combined
    }

    /** Compresses raw payload bytes using the specified RTRP v1 [Compression] codec. */
    fun compress(raw: ByteArray, compression: Compression): ByteArray = when (compression) {
        Compression.NONE -> raw.copyOf()
        Compression.ZSTD -> RtrpZstd.encodeRawFrame(raw)
        Compression.DEFLATE_RAW -> deflateRaw(raw)
        Compression.GZIP -> gzipDeterministic(raw)
    }

    /**
     * Decompresses payload bytes under strict zip-bomb caps matching Rust `decompress_bounded`
     * and TS `decompressPayload`.
     */
    fun decompress(
        compressed: ByteArray,
        compression: Compression,
        declaredUncompressedLen: Int,
    ): ByteArray {
        val cap = minOf(declaredUncompressedLen, RtrpConstants.MAX_UNCOMPRESSED_LEN)

        val out: ByteArray = when (compression) {
            Compression.NONE -> {
                if (compressed.size != declaredUncompressedLen) {
                    throw RtrpException(RtrpErrorCode.LENGTH_MISMATCH, "uncompressed compression mode length mismatch")
                }
                if (declaredUncompressedLen > RtrpConstants.MAX_UNCOMPRESSED_LEN) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSED_OVERFLOW, "uncompressed payload exceeds hard cap")
                }
                return compressed.copyOf()
            }
            Compression.DEFLATE_RAW -> {
                val res = inflateRawBounded(compressed, 0, compressed.size, cap)
                if (res.bytesConsumed != compressed.size) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "trailing bytes after deflate stream")
                }
                res.data
            }
            Compression.GZIP -> gunzipBounded(compressed, cap)
            Compression.ZSTD -> RtrpZstd.decompressBounded(compressed, cap)
        }

        if (out.size < declaredUncompressedLen) {
            throw RtrpException(
                RtrpErrorCode.DECOMPRESSED_LENGTH_MISMATCH,
                "decompressed output shorter than declared (${out.size} < $declaredUncompressedLen)",
            )
        }
        return out
    }
}
