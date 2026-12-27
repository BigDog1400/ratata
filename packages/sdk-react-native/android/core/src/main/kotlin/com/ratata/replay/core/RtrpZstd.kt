package com.ratata.replay.core

import java.io.ByteArrayOutputStream

/**
 * Pure-Kotlin RFC 8878 single-frame Zstd decompressor (Raw, RLE, and Compressed blocks
 * with full FSE + Huffman 1-stream & 4-stream + repeat offsets + optional 32-bit XXH64
 * content checksum) and Raw/RLE single-segment frame encoder.
 *
 * Strictly bounded: enforces `ZSTD_WINDOW_LOG_MAX = 22` (4 MiB) BEFORE `frameContentSize > cap`,
 * rejects skippable/multi-frame/trailing bytes, and has ZERO native library dependencies.
 */
object RtrpZstd {
    private const val ZSTD_MAX_BLOCK_SIZE = 131_072
    private val ZSTD_WINDOW_SIZE_MAX: ULong = 4_194_304UL

    private val XXH_P1: ULong = 0x9e3779b185ebca87UL
    private val XXH_P2: ULong = 0xc2b2ae3d27d4eb4fUL
    private val XXH_P3: ULong = 0x165667b19e3779f9UL
    private val XXH_P4: ULong = 0x85ebca77c2b2ae63UL
    private val XXH_P5: ULong = 0x27d4eb2f165667c5UL

    data class ZstdFrameInfo(
        val frameContentSize: ULong?,
        val windowSize: ULong,
        val expectedChecksum: Long?,
        val headerEnd: Int,
        val blockEnd: Int,
    )

    private class FseTable(
        val bits: Int,
        val sym: IntArray,
        val nbits: IntArray,
        val base: IntArray,
    )

    private class HuffmanTable(
        val maxBits: Int,
        val sym: IntArray,
        val nbits: IntArray,
    )

    private fun byteAt(buf: ByteArray, idx: Int): Int =
        if (idx in buf.indices) buf[idx].toInt() and 0xFF else 0

    private fun readU32LE(buf: ByteArray, offset: Int): Long {
        val b0 = (buf[offset].toInt() and 0xFF).toLong()
        val b1 = (buf[offset + 1].toInt() and 0xFF).toLong()
        val b2 = (buf[offset + 2].toInt() and 0xFF).toLong()
        val b3 = (buf[offset + 3].toInt() and 0xFF).toLong()
        return b0 or (b1 shl 8) or (b2 shl 16) or (b3 shl 24)
    }

    private fun readU64LE(buf: ByteArray, offset: Int): ULong {
        val lo = readU32LE(buf, offset).toULong()
        val hi = readU32LE(buf, offset + 4).toULong()
        return lo or (hi shl 32)
    }

    private fun highBit(v: Int): Int = 31 - Integer.numberOfLeadingZeros(v)

    private fun readZstdBits(buf: ByteArray, bitPos: Int, n: Int): Int {
        if (n == 0) return 0
        if (bitPos < 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "negative zstd bit position")
        }
        val b = bitPos ushr 3
        val shift = bitPos and 7
        val v = (byteAt(buf, b).toLong()) or
            (byteAt(buf, b + 1).toLong() shl 8) or
            (byteAt(buf, b + 2).toLong() shl 16) or
            (byteAt(buf, b + 3).toLong() shl 24) or
            (byteAt(buf, b + 4).toLong() shl 32)
        val mask = (1L shl n) - 1L
        return ((v ushr shift) and mask).toInt()
    }

    private fun xxhRound(acc: ULong, input: ULong): ULong =
        (acc + input * XXH_P2).rotateLeft(31) * XXH_P1

    private fun xxhMergeRound(acc: ULong, value: ULong): ULong =
        (acc xor xxhRound(0UL, value)) * XXH_P1 + XXH_P4

    /** Computes low 32 bits of XXH64(data, seed = 0) per RFC 8878 §3.1.1.4. */
    fun xxh64Low32(data: ByteArray, len: Int = data.size): Long {
        var pos = 0
        var h64: ULong

        if (len >= 32) {
            var v1 = XXH_P1 + XXH_P2
            var v2 = XXH_P2
            var v3 = 0UL
            var v4 = 0UL - XXH_P1
            val limit = len - 32
            while (pos <= limit) {
                v1 = xxhRound(v1, readU64LE(data, pos))
                v2 = xxhRound(v2, readU64LE(data, pos + 8))
                v3 = xxhRound(v3, readU64LE(data, pos + 16))
                v4 = xxhRound(v4, readU64LE(data, pos + 24))
                pos += 32
            }
            h64 = v1.rotateLeft(1) + v2.rotateLeft(7) + v3.rotateLeft(12) + v4.rotateLeft(18)
            h64 = xxhMergeRound(h64, v1)
            h64 = xxhMergeRound(h64, v2)
            h64 = xxhMergeRound(h64, v3)
            h64 = xxhMergeRound(h64, v4)
        } else {
            h64 = XXH_P5
        }

        h64 += len.toULong()

        while (pos + 8 <= len) {
            val k1 = xxhRound(0UL, readU64LE(data, pos))
            h64 = (h64 xor k1).rotateLeft(27) * XXH_P1 + XXH_P4
            pos += 8
        }

        if (pos + 4 <= len) {
            val k1 = readU32LE(data, pos).toULong() * XXH_P1
            h64 = (h64 xor k1).rotateLeft(23) * XXH_P2 + XXH_P3
            pos += 4
        }

        while (pos < len) {
            val k1 = (data[pos].toInt() and 0xFF).toULong() * XXH_P5
            h64 = (h64 xor k1).rotateLeft(11) * XXH_P1
            pos += 1
        }

        h64 = h64 xor (h64 shr 33)
        h64 *= XXH_P2
        h64 = h64 xor (h64 shr 29)
        h64 *= XXH_P3
        h64 = h64 xor (h64 shr 32)
        return (h64 and 0xFFFF_FFFFUL).toLong()
    }

    /**
     * Pure-Kotlin RFC 8878 single-segment Zstd frame encoder using Raw and RLE blocks
     * plus a 32-bit XXH64 content checksum.
     */
    fun encodeRawFrame(raw: ByteArray): ByteArray {
        val len = raw.size
        val out = ByteArrayOutputStream(len + 32)

        // Frame magic
        out.write(0x28)
        out.write(0xB5)
        out.write(0x2F)
        out.write(0xFD)

        // Frame header descriptor (singleSegment=1, checksum=1) + FCS
        when {
            len <= 255 -> {
                out.write(0x24)
                out.write(len and 0xFF)
            }
            len <= 65_791 -> {
                val v = len - 256
                out.write(0x64)
                out.write(v and 0xFF)
                out.write((v ushr 8) and 0xFF)
            }
            else -> {
                out.write(0xA4)
                out.write(len and 0xFF)
                out.write((len ushr 8) and 0xFF)
                out.write((len ushr 16) and 0xFF)
                out.write((len ushr 24) and 0xFF)
            }
        }

        if (len == 0) {
            out.write(0x01)
            out.write(0x00)
            out.write(0x00)
        } else {
            var offset = 0
            while (offset < len) {
                val chunkLen = minOf(ZSTD_MAX_BLOCK_SIZE, len - offset)
                val lastBit = if (offset + chunkLen == len) 1 else 0
                var uniform = false
                if (chunkLen >= 4) {
                    uniform = true
                    val first = raw[offset]
                    for (i in 1 until chunkLen) {
                        if (raw[offset + i] != first) {
                            uniform = false
                            break
                        }
                    }
                }
                if (uniform) {
                    val blkHdr = lastBit or (1 shl 1) or (chunkLen shl 3)
                    out.write(blkHdr and 0xFF)
                    out.write((blkHdr ushr 8) and 0xFF)
                    out.write((blkHdr ushr 16) and 0xFF)
                    out.write(raw[offset].toInt() and 0xFF)
                } else {
                    val blkHdr = lastBit or (chunkLen shl 3)
                    out.write(blkHdr and 0xFF)
                    out.write((blkHdr ushr 8) and 0xFF)
                    out.write((blkHdr ushr 16) and 0xFF)
                    out.write(raw, offset, chunkLen)
                }
                offset += chunkLen
            }
        }

        val checksum = xxh64Low32(raw)
        out.write((checksum and 0xFFL).toInt())
        out.write(((checksum ushr 8) and 0xFFL).toInt())
        out.write(((checksum ushr 16) and 0xFFL).toInt())
        out.write(((checksum ushr 24) and 0xFFL).toInt())

        return out.toByteArray()
    }

    private fun buildBaselines(bits: IntArray, start: Int): IntArray {
        val bl = IntArray(bits.size)
        var s = start
        for (i in bits.indices) {
            bl[i] = s
            s += 1 shl bits[i]
        }
        return bl
    }

    // RFC 8878 §3.1.1.3.2.1.1 (36 LL symbols: 0..35)
    private val ZSTD_LL_BITS = intArrayOf(
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    )
    private val ZSTD_LL_BASE = buildBaselines(ZSTD_LL_BITS, 0)

    // RFC 8878 §3.1.1.3.2.1.2 (53 ML symbols: 0..52)
    private val ZSTD_ML_BITS = intArrayOf(
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    )
    private val ZSTD_ML_BASE = buildBaselines(ZSTD_ML_BITS, 3)

    private fun buildFseTable(freq: IntArray, symCount: Int, al: Int): FseTable {
        val sz = 1 shl al
        val sym = IntArray(sz)
        val nbits = IntArray(sz)
        val base = IntArray(sz)
        val dstate = IntArray(symCount)
        var highThreshold = sz

        for (s in 0 until symCount) {
            val f = freq[s]
            if (f == -1) {
                sym[--highThreshold] = s
                dstate[s] = 1
            } else {
                dstate[s] = f
            }
        }

        val step = (sz ushr 1) + (sz ushr 3) + 3
        val mask = sz - 1
        var pos = 0
        for (s in 0 until symCount) {
            val f = freq[s]
            for (i in 0 until f) {
                sym[pos] = s
                do {
                    pos = (pos + step) and mask
                } while (pos >= highThreshold)
            }
        }

        for (i in 0 until sz) {
            val s = sym[i]
            val ns = dstate[s]
            dstate[s] = ns + 1
            val nb = al - highBit(ns)
            nbits[i] = nb
            base[i] = (ns shl nb) - sz
        }

        return FseTable(al, sym, nbits, base)
    }

    private fun makeRleFseTable(symbol: Int): FseTable =
        FseTable(0, intArrayOf(symbol), intArrayOf(0), intArrayOf(0))

    // RFC 8878 §3.1.1.3.2.2 predefined FSE normalized distributions
    private val ZSTD_DEFAULT_LL = buildFseTable(
        intArrayOf(
            4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
            2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
            -1, -1, -1, -1,
        ),
        36,
        6,
    )
    private val ZSTD_DEFAULT_OF = buildFseTable(
        intArrayOf(
            1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
            1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
        ),
        29,
        5,
    )
    private val ZSTD_DEFAULT_ML = buildFseTable(
        intArrayOf(
            1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            -1, -1, -1, -1, -1, -1, -1,
        ),
        53,
        6,
    )

    private fun readFseTable(
        buf: ByteArray,
        start: Int,
        end: Int,
        maxAl: Int,
        maxSym: Int,
    ): Pair<Int, FseTable> {
        if (start >= end) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd FSE table")
        }
        val al = (buf[start].toInt() and 0x0F) + 5
        if (al > maxAl) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd FSE accuracy log exceeds maximum")
        }
        val sz = 1 shl al
        val freq = IntArray(maxSym + 1)
        val endBits = end shl 3
        var bitPos = (start shl 3) + 4
        var probs = sz
        var sym = 0

        while (probs > 0) {
            if (sym > maxSym) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd FSE symbol exceeds maximum")
            }
            val bits = highBit(probs + 1)
            val msk = (1 shl (bits + 1)) - 1
            val msk1 = (1 shl bits) - 1
            val msv = msk - probs - 1
            val byteIdx = bitPos ushr 3
            val raw = ((byteAt(buf, byteIdx) or (byteAt(buf, byteIdx + 1) shl 8) or (byteAt(buf, byteIdx + 2) shl 16)) ushr (bitPos and 7)) and msk
            val sval = raw and msk1
            val value: Int
            if (sval < msv) {
                bitPos += bits
                value = sval
            } else {
                bitPos += bits + 1
                value = if (raw > msk1) raw - msv else raw
            }
            if (bitPos > endBits) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd FSE distribution")
            }
            val count = value - 1
            val used = if (count == -1) 1 else count
            if (count < -1 || used > probs) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd FSE frequency")
            }
            freq[sym++] = count
            probs -= used
            if (count == 0) {
                var rep = 3
                while (rep == 3) {
                    val rIdx = bitPos ushr 3
                    rep = ((byteAt(buf, rIdx) or (byteAt(buf, rIdx + 1) shl 8)) ushr (bitPos and 7)) and 3
                    bitPos += 2
                    if (bitPos > endBits) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd FSE zero repeat")
                    }
                    sym += rep
                    if (sym > maxSym + 1 || (probs > 0 && sym > maxSym)) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd FSE zero repeat exceeds maximum symbol")
                    }
                }
            }
        }

        if (probs != 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd FSE probability sum mismatch")
        }

        return Pair((bitPos + 7) ushr 3, buildFseTable(freq, sym, al))
    }

    private fun readHuffmanTable(buf: ByteArray, start: Int, end: Int): Pair<Int, HuffmanTable> {
        if (start >= end) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman table")
        }
        val hb = buf[start].toInt() and 0xFF
        val hw = IntArray(256)
        var wc = 0
        val pos: Int

        if (hb < 128) {
            val fseStart = start + 1
            val fseEnd = fseStart + hb
            if (hb == 0 || fseEnd >= end) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd huffman FSE header size")
            }
            val (streamStart, fdt) = readFseTable(buf, fseStart, fseEnd, 6, 11)
            val lb = buf[fseEnd - 1].toInt() and 0xFF
            if (lb == 0) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "missing zstd huffman FSE sentinel")
            }
            val epos = streamStart shl 3
            var fpos = (fseEnd shl 3) - 8 + highBit(lb)
            var st1 = 0
            var st2 = 0
            var btr1 = fdt.bits
            var btr2 = fdt.bits
            if (fpos < epos + btr1 * 2) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman FSE initial states")
            }
            while (wc <= 255) {
                fpos -= btr1
                if (fpos < epos) break
                st1 += readZstdBits(buf, fpos, btr1)
                if (st1 !in fdt.sym.indices) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd huffman FSE state out of range")
                }
                hw[wc++] = fdt.sym[st1]
                val nextBtr = fdt.nbits[st1]
                val nextSt = fdt.base[st1]
                btr1 = btr2
                st1 = st2
                btr2 = nextBtr
                st2 = nextSt
            }
            if (wc > 255) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd huffman weight count exceeds 255")
            }
            pos = fseEnd
        } else {
            wc = hb - 127
            val byteCount = (wc + 1) ushr 1
            pos = start + 1 + byteCount
            if (pos >= end) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd direct huffman weights")
            }
            for (i in 0 until byteCount) {
                val b = buf[start + 1 + i].toInt() and 0xFF
                hw[i shl 1] = b ushr 4
                hw[(i shl 1) or 1] = b and 0x0F
            }
        }

        var wes = 0
        for (i in 0 until wc) {
            val wt = hw[i]
            if (wt != 0) {
                if (wt > 11) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd huffman weight exceeds 11")
                }
                wes += 1 shl (wt - 1)
            }
        }
        if (wes == 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "empty zstd huffman weight sum")
        }
        val maxBits = highBit(wes) + 1
        if (maxBits > 11) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd huffman max bits exceeds 11")
        }
        val ts = 1 shl maxBits
        val rem = ts - wes
        if (rem <= 0 || (rem and (rem - 1)) != 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd huffman weight sum")
        }
        hw[wc++] = highBit(rem) + 1

        val rankCount = IntArray(12)
        for (i in 0 until wc) {
            val wt = hw[i]
            val bits = if (wt == 0) 0 else maxBits + 1 - wt
            hw[i] = bits
            rankCount[bits]++
        }
        if (rankCount[maxBits] == 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd huffman table missing max-length symbol")
        }

        val rankIdx = IntArray(12)
        val sym = IntArray(ts)
        val nbits = IntArray(ts)
        var idx = 0
        for (b in maxBits downTo 1) {
            rankIdx[b] = idx
            val next = idx + rankCount[b] * (1 shl (maxBits - b))
            for (k in idx until next) {
                nbits[k] = b
            }
            idx = next
        }
        for (s in 0 until wc) {
            val b = hw[s]
            if (b != 0) {
                val startIdx = rankIdx[b]
                val span = 1 shl (maxBits - b)
                for (k in startIdx until startIdx + span) {
                    sym[k] = s
                }
                rankIdx[b] = startIdx + span
            }
        }

        return Pair(pos, HuffmanTable(maxBits, sym, nbits))
    }

    private fun decodeHuffman1(
        buf: ByteArray,
        start: Int,
        end: Int,
        out: ByteArray,
        outStart: Int,
        outLen: Int,
        hu: HuffmanTable,
    ) {
        if (start >= end) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "empty zstd huffman stream")
        }
        val lb = buf[end - 1].toInt() and 0xFF
        if (lb == 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "missing zstd huffman stream sentinel")
        }
        val startBit = start shl 3
        var bitPos = (end shl 3) - 8 + highBit(lb)
        val maxBits = hu.maxBits
        val sym = hu.sym
        val nbits = hu.nbits

        for (i in 0 until outLen) {
            val avail = bitPos - startBit
            if (avail <= 0) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman stream")
            }
            val take = minOf(avail, maxBits)
            val idx = readZstdBits(buf, bitPos - take, take) shl (maxBits - take)
            val nb = nbits[idx]
            bitPos -= nb
            if (bitPos < startBit) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman stream")
            }
            out[outStart + i] = sym[idx].toByte()
        }
        if (bitPos != startBit) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd huffman stream bit count mismatch")
        }
    }

    private fun decodeHuffman4(
        buf: ByteArray,
        start: Int,
        end: Int,
        out: ByteArray,
        outLen: Int,
        hu: HuffmanTable,
    ) {
        if (outLen < 6 || start + 6 > end) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd 4-stream huffman regen size")
        }
        val s1 = (buf[start].toInt() and 0xFF) or ((buf[start + 1].toInt() and 0xFF) shl 8)
        val s2 = (buf[start + 2].toInt() and 0xFF) or ((buf[start + 3].toInt() and 0xFF) shl 8)
        val s3 = (buf[start + 4].toInt() and 0xFF) or ((buf[start + 5].toInt() and 0xFF) shl 8)
        val p1 = start + 6
        val p2 = p1 + s1
        val p3 = p2 + s2
        val p4 = p3 + s3
        if (p4 >= end) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd 4-stream jump table exceeds literals size")
        }
        val q = (outLen + 3) ushr 2
        decodeHuffman1(buf, p1, p2, out, 0, q, hu)
        decodeHuffman1(buf, p2, p3, out, q, q, hu)
        decodeHuffman1(buf, p3, p4, out, q * 2, q, hu)
        decodeHuffman1(buf, p4, end, out, q * 3, outLen - q * 3, hu)
    }

    private fun readSeqTable(
        buf: ByteArray,
        pos: Int,
        end: Int,
        mode: Int,
        predefined: FseTable,
        prev: FseTable?,
        maxAl: Int,
        maxSym: Int,
    ): Pair<Int, FseTable> {
        return when (mode) {
            0 -> Pair(pos, predefined)
            1 -> {
                if (pos >= end) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd RLE sequence table")
                }
                val sym = buf[pos].toInt() and 0xFF
                if (sym > maxSym) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd RLE sequence symbol out of range")
                }
                Pair(pos + 1, makeRleFseTable(sym))
            }
            2 -> readFseTable(buf, pos, end - 1, maxAl, maxSym)
            else -> {
                if (prev == null) {
                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd repeat sequence table without previous table")
                }
                Pair(pos, prev)
            }
        }
    }

    private fun checkOutLimit(need: Int, outCap: Int, hasFcs: Boolean) {
        if (need > outCap) {
            throw RtrpException(
                if (hasFcs) RtrpErrorCode.DECOMPRESSION_FAILED else RtrpErrorCode.DECOMPRESSED_OVERFLOW,
                "zstd output exceeds limit ($need > $outCap)",
            )
        }
    }

    /**
     * O(1) RFC 8878 single-frame header inspector: validates magic, reserved bit,
     * dictionary exclusion, `windowSize <= 4 MiB` (`ZSTD_WINDOW_LOG_MAX = 22`) strictly BEFORE
     * `frameContentSize > cap`, and checksum trailer layout.
     */
    fun inspectSingleFrame(compressed: ByteArray, cap: Int): ZstdFrameInfo {
        if (compressed.size < 9 ||
            (compressed[0].toInt() and 0xFF) != 0x28 ||
            (compressed[1].toInt() and 0xFF) != 0xB5 ||
            (compressed[2].toInt() and 0xFF) != 0x2F ||
            (compressed[3].toInt() and 0xFF) != 0xFD
        ) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid or non-standard zstd frame header")
        }

        val fhd = compressed[4].toInt() and 0xFF
        if ((fhd and 0x08) != 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd reserved frame header bit set")
        }

        val fcsFlag = (fhd ushr 6) and 0x03
        val singleSegment = ((fhd ushr 5) and 0x01) != 0
        val hasContentChecksum = ((fhd ushr 2) and 0x01) != 0
        val dictIdFlag = fhd and 0x03

        if (dictIdFlag != 0) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "external zstd dictionary not supported")
        }

        val blockEnd = if (hasContentChecksum) compressed.size - 4 else compressed.size
        var pos = 5
        var windowSize: ULong = 0UL

        if (!singleSegment) {
            if (pos >= blockEnd) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd window descriptor")
            }
            val wd = compressed[pos++].toInt() and 0xFF
            val exponent = wd ushr 3
            val mantissa = wd and 0x07
            val windowBase = 1UL shl (10 + exponent)
            windowSize = windowBase + (windowBase shr 3) * mantissa.toULong()
        }

        val fcsSize = if (fcsFlag == 0) {
            if (singleSegment) 1 else 0
        } else {
            1 shl fcsFlag
        }
        if (pos + fcsSize + 3 > blockEnd) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd frame header")
        }

        val frameContentSize: ULong? = when (fcsSize) {
            0 -> null
            1 -> (compressed[pos].toInt() and 0xFF).toULong()
            2 -> (((compressed[pos].toInt() and 0xFF) or ((compressed[pos + 1].toInt() and 0xFF) shl 8)) + 256).toULong()
            4 -> readU32LE(compressed, pos).toULong()
            8 -> readU64LE(compressed, pos)
            else -> throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd FCS size")
        }
        pos += fcsSize

        if (singleSegment) {
            windowSize = frameContentSize!!
        }
        // Strictly check ZSTD_WINDOW_LOG_MAX BEFORE frameContentSize > cap
        if (windowSize > ZSTD_WINDOW_SIZE_MAX) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd window size exceeds ZSTD_WINDOW_LOG_MAX")
        }
        if (frameContentSize != null && frameContentSize > cap.toULong()) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSED_OVERFLOW, "zstd frame content size exceeds cap")
        }

        val expectedChecksum = if (hasContentChecksum) readU32LE(compressed, blockEnd) else null
        return ZstdFrameInfo(frameContentSize, windowSize, expectedChecksum, pos, blockEnd)
    }

    /**
     * Strict bounded single-frame RFC 8878 Zstd decompressor.
     */
    fun decompressBounded(compressed: ByteArray, cap: Int): ByteArray {
        val info = inspectSingleFrame(compressed, cap)
        val windowSizeNum = info.windowSize.toInt()
        val maxBlockSize = minOf(windowSizeNum, ZSTD_MAX_BLOCK_SIZE)
        val hasFcs = info.frameContentSize != null
        val outCap = if (hasFcs) info.frameContentSize!!.toInt() else cap

        var out = ByteArray(minOf(outCap, RtrpConstants.MAX_DECOMPRESS_INITIAL_CAP))
        fun ensureCap(need: Int) {
            if (need <= out.size) return
            val nextSize = minOf(outCap, maxOf(need, maxOf(out.size * 2, 256)))
            out = out.copyOf(nextSize)
        }

        var huffTable: HuffmanTable? = null
        var llTable: FseTable? = null
        var ofTable: FseTable? = null
        var mlTable: FseTable? = null
        var rep0 = 1L
        var rep1 = 4L
        var rep2 = 8L
        var totalOut = 0
        var pos = info.headerEnd
        var lastBlock = false

        while (pos + 3 <= info.blockEnd) {
            if (lastBlock) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "trailing bytes after zstd last block")
            }
            val b0 = compressed[pos].toInt() and 0xFF
            val b1 = compressed[pos + 1].toInt() and 0xFF
            val b2 = compressed[pos + 2].toInt() and 0xFF
            pos += 3

            lastBlock = (b0 and 0x01) != 0
            val blockType = (b0 ushr 1) and 0x03
            val blockSize = (b0 ushr 3) or (b1 shl 5) or (b2 shl 13)

            if (blockType == 3 || blockSize > maxBlockSize) {
                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd block header")
            }

            when (blockType) {
                0 -> { // Raw block
                    if (pos + blockSize > info.blockEnd) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd raw block")
                    }
                    checkOutLimit(totalOut + blockSize, outCap, hasFcs)
                    ensureCap(totalOut + blockSize)
                    System.arraycopy(compressed, pos, out, totalOut, blockSize)
                    totalOut += blockSize
                    pos += blockSize
                }
                1 -> { // RLE block
                    if (pos >= info.blockEnd) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd RLE block")
                    }
                    checkOutLimit(totalOut + blockSize, outCap, hasFcs)
                    ensureCap(totalOut + blockSize)
                    out.fill(compressed[pos], totalOut, totalOut + blockSize)
                    totalOut += blockSize
                    pos += 1
                }
                else -> { // Compressed block (blockType == 2)
                    val blockStart = pos
                    val blockEndPos = blockStart + blockSize
                    if (blockEndPos > info.blockEnd) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd compressed block")
                    }
                    if (blockSize < 2) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd compressed block size")
                    }

                    val lh0 = compressed[blockStart].toInt() and 0xFF
                    val lbt = lh0 and 0x03
                    val sf = (lh0 ushr 2) and 0x03
                    val regenSize: Int
                    val litDataStart: Int
                    val litEnd: Int

                    if (lbt < 2) {
                        if ((sf and 1) == 0) {
                            litDataStart = blockStart + 1
                            regenSize = lh0 ushr 3
                        } else if (sf == 1) {
                            litDataStart = blockStart + 2
                            if (litDataStart > blockEndPos) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd literals header")
                            }
                            regenSize = (lh0 ushr 4) or ((compressed[blockStart + 1].toInt() and 0xFF) shl 4)
                        } else {
                            litDataStart = blockStart + 3
                            if (litDataStart > blockEndPos) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd literals header")
                            }
                            regenSize = (lh0 ushr 4) or
                                ((compressed[blockStart + 1].toInt() and 0xFF) shl 4) or
                                ((compressed[blockStart + 2].toInt() and 0xFF) shl 12)
                        }
                        litEnd = litDataStart + if (lbt == 0) regenSize else 1
                    } else {
                        val compSize: Int
                        if (sf < 2) {
                            litDataStart = blockStart + 3
                            if (litDataStart > blockEndPos) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman literals header")
                            }
                            val v = (lh0 ushr 4) or
                                ((compressed[blockStart + 1].toInt() and 0xFF) shl 4) or
                                ((compressed[blockStart + 2].toInt() and 0xFF) shl 12)
                            regenSize = v and 0x3FF
                            compSize = v ushr 10
                        } else if (sf == 2) {
                            litDataStart = blockStart + 4
                            if (litDataStart > blockEndPos) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman literals header")
                            }
                            val v = (lh0 ushr 4) or
                                ((compressed[blockStart + 1].toInt() and 0xFF) shl 4) or
                                ((compressed[blockStart + 2].toInt() and 0xFF) shl 12) or
                                ((compressed[blockStart + 3].toInt() and 0xFF) shl 20)
                            regenSize = v and 0x3FFF
                            compSize = v ushr 14
                        } else {
                            litDataStart = blockStart + 5
                            if (litDataStart > blockEndPos) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd huffman literals header")
                            }
                            val lo = (lh0 ushr 4) or
                                ((compressed[blockStart + 1].toInt() and 0xFF) shl 4) or
                                ((compressed[blockStart + 2].toInt() and 0xFF) shl 12)
                            regenSize = lo and 0x3FFFF
                            compSize = ((compressed[blockStart + 2].toInt() and 0xFF) ushr 6) or
                                ((compressed[blockStart + 3].toInt() and 0xFF) shl 2) or
                                ((compressed[blockStart + 4].toInt() and 0xFF) shl 10)
                        }
                        litEnd = litDataStart + compSize
                    }

                    if (regenSize > maxBlockSize || litEnd >= blockEndPos) {
                        throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "invalid zstd literals section")
                    }

                    val literals: ByteArray = when (lbt) {
                        0 -> compressed.copyOfRange(litDataStart, litEnd)
                        1 -> ByteArray(regenSize) { compressed[litDataStart] }
                        else -> {
                            val streamStart: Int
                            if (lbt == 2) {
                                val (ss, ht) = readHuffmanTable(compressed, litDataStart, litEnd)
                                streamStart = ss
                                huffTable = ht
                            } else {
                                if (huffTable == null) {
                                    throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd treeless literals without prior huffman table")
                                }
                                streamStart = litDataStart
                            }
                            val dec = ByteArray(regenSize)
                            if (sf != 0) {
                                decodeHuffman4(compressed, streamStart, litEnd, dec, regenSize, huffTable!!)
                            } else {
                                decodeHuffman1(compressed, streamStart, litEnd, dec, 0, regenSize, huffTable!!)
                            }
                            dec
                        }
                    }

                    var seqPos = litEnd
                    var ns = compressed[seqPos++].toInt() and 0xFF
                    if (ns == 255) {
                        if (seqPos + 4 > blockEndPos) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd sequence count")
                        }
                        ns = ((compressed[seqPos].toInt() and 0xFF) or ((compressed[seqPos + 1].toInt() and 0xFF) shl 8)) + 0x7F00
                        seqPos += 2
                    } else if (ns > 127) {
                        if (seqPos >= blockEndPos) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd sequence count")
                        }
                        ns = ((ns - 128) shl 8) + (compressed[seqPos++].toInt() and 0xFF)
                    }

                    if (ns == 0) {
                        if (seqPos != blockEndPos) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "trailing bytes in zstd zero-sequence block")
                        }
                        checkOutLimit(totalOut + regenSize, outCap, hasFcs)
                        ensureCap(totalOut + regenSize)
                        System.arraycopy(literals, 0, out, totalOut, regenSize)
                        totalOut += regenSize
                    } else {
                        if (seqPos >= blockEndPos) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "missing zstd sequence compression modes")
                        }
                        val scm = compressed[seqPos++].toInt() and 0xFF
                        if ((scm and 0x03) != 0) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "reserved zstd sequence mode bits set")
                        }

                        val (p1, llt) = readSeqTable(compressed, seqPos, blockEndPos, (scm ushr 6) and 3, ZSTD_DEFAULT_LL, llTable, 9, 35)
                        llTable = llt
                        val (p2, oft) = readSeqTable(compressed, p1, blockEndPos, (scm ushr 4) and 3, ZSTD_DEFAULT_OF, ofTable, 8, 31)
                        ofTable = oft
                        val (p3, mlt) = readSeqTable(compressed, p2, blockEndPos, (scm ushr 2) and 3, ZSTD_DEFAULT_ML, mlTable, 9, 52)
                        mlTable = mlt
                        seqPos = p3

                        if (seqPos >= blockEndPos) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "empty zstd sequence bitstream")
                        }
                        val lb = compressed[blockEndPos - 1].toInt() and 0xFF
                        if (lb == 0) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "missing zstd sequence bitstream sentinel")
                        }
                        val startBit = seqPos shl 3
                        var bitPos = (blockEndPos shl 3) - 8 + highBit(lb)

                        bitPos -= llt.bits
                        var llState = readZstdBits(compressed, bitPos, llt.bits)
                        bitPos -= oft.bits
                        var ofState = readZstdBits(compressed, bitPos, oft.bits)
                        bitPos -= mlt.bits
                        var mlState = readZstdBits(compressed, bitPos, mlt.bits)
                        if (bitPos < startBit) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd sequence initial states")
                        }

                        var litPos = 0
                        var blockOut = 0

                        for (i in 0 until ns) {
                            if (ofState !in oft.sym.indices || mlState !in mlt.sym.indices || llState !in llt.sym.indices) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd sequence FSE state out of bounds")
                            }
                            val ofc = oft.sym[ofState]
                            val mlc = mlt.sym[mlState]
                            val llc = llt.sym[llState]
                            if (ofc > 31 || mlc > 52 || llc > 35) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd sequence symbol out of range")
                            }

                            bitPos -= ofc
                            val offBase: Long = (1L shl ofc) + readZstdBits(compressed, bitPos, ofc).toLong()
                            val mlBits = ZSTD_ML_BITS[mlc]
                            bitPos -= mlBits
                            val ml = ZSTD_ML_BASE[mlc] + readZstdBits(compressed, bitPos, mlBits)
                            val llBits = ZSTD_LL_BITS[llc]
                            bitPos -= llBits
                            val ll = ZSTD_LL_BASE[llc] + readZstdBits(compressed, bitPos, llBits)

                            if (bitPos < startBit) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "truncated zstd sequence bitstream")
                            }

                            if (i + 1 != ns) {
                                val llNb = llt.nbits[llState]
                                bitPos -= llNb
                                llState = llt.base[llState] + readZstdBits(compressed, bitPos, llNb)
                                val mlNb = mlt.nbits[mlState]
                                bitPos -= mlNb
                                mlState = mlt.base[mlState] + readZstdBits(compressed, bitPos, mlNb)
                                val ofNb = oft.nbits[ofState]
                                bitPos -= ofNb
                                ofState = oft.base[ofState] + readZstdBits(compressed, bitPos, ofNb)
                            }

                            val offset: Long
                            if (offBase > 3L) {
                                offset = offBase - 3L
                                rep2 = rep1
                                rep1 = rep0
                                rep0 = offset
                            } else {
                                val repIdx = (offBase - 1L + if (ll == 0) 1L else 0L).toInt()
                                when (repIdx) {
                                    0 -> offset = rep0
                                    1 -> {
                                        offset = rep1
                                        rep1 = rep0
                                        rep0 = offset
                                    }
                                    2 -> {
                                        offset = rep2
                                        rep2 = rep1
                                        rep1 = rep0
                                        rep0 = offset
                                    }
                                    else -> {
                                        offset = rep0 - 1L
                                        rep2 = rep1
                                        rep1 = rep0
                                        rep0 = offset
                                    }
                                }
                            }

                            if (litPos + ll > regenSize || blockOut + ll + ml > maxBlockSize) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd sequence exceeds literals or block maximum")
                            }
                            val maxDist = minOf(totalOut + ll, windowSizeNum).toLong()
                            if (offset <= 0L || offset > maxDist) {
                                throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd match offset out of range")
                            }
                            checkOutLimit(totalOut + ll + ml, outCap, hasFcs)
                            ensureCap(totalOut + ll + ml)

                            System.arraycopy(literals, litPos, out, totalOut, ll)
                            litPos += ll
                            totalOut += ll
                            var src = totalOut - offset.toInt()
                            for (j in 0 until ml) {
                                out[totalOut++] = out[src++]
                            }
                            blockOut += ll + ml
                        }

                        if (bitPos != startBit) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd sequence bitstream bit count mismatch")
                        }

                        val remLit = regenSize - litPos
                        if (blockOut + remLit > maxBlockSize) {
                            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd trailing literals exceed block maximum")
                        }
                        checkOutLimit(totalOut + remLit, outCap, hasFcs)
                        ensureCap(totalOut + remLit)
                        System.arraycopy(literals, litPos, out, totalOut, remLit)
                        totalOut += remLit
                    }

                    pos = blockEndPos
                }
            }
        }

        if (!lastBlock || pos != info.blockEnd) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "incomplete or trailing zstd frame data")
        }

        val result = if (out.size == totalOut) out else out.copyOf(totalOut)
        if (hasFcs && totalOut != outCap) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd output size mismatch with frame content size")
        }
        if (info.expectedChecksum != null && xxh64Low32(result) != info.expectedChecksum) {
            throw RtrpException(RtrpErrorCode.DECOMPRESSION_FAILED, "zstd content checksum mismatch")
        }

        return result
    }
}
