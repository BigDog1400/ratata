package com.ratata.replay.core

import java.io.ByteArrayOutputStream

/**
 * Unsigned LEB128 (`uvarint`) and ZigZag signed LEB128 (`svarint`) primitives
 * matching `docs/protocol.md` §4.2, `crates/ratata-core/src/rtrp.rs`, and `varint.ts`.
 */
object RtrpVarint {
    const val U32_MAX: Long = 0xFFFF_FFFFL

    data class UVarint64Result(val value: ULong, val bytesRead: Int)
    data class UVarint32Result(val value: Long, val bytesRead: Int)
    data class SVarint64Result(val value: Long, val bytesRead: Int)
    data class SVarint32Result(val value: Int, val bytesRead: Int)

    /** Encodes unsigned 64-bit integer as canonical minimal LEB128 (1..10 bytes). */
    fun encodeUvarint(value: ULong, out: ByteArrayOutputStream) {
        var v = value
        while (true) {
            var b = (v and 0x7FUL).toInt()
            v = v shr 7
            if (v != 0UL) {
                b = b or 0x80
            }
            out.write(b)
            if (v == 0UL) break
        }
    }

    /** Encodes a non-negative u32 value stored in [Long] as LEB128. */
    fun encodeUvarint32(value: Long, out: ByteArrayOutputStream) {
        if (value < 0L || value > U32_MAX) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "uvarint32 value out of u32 range: $value")
        }
        encodeUvarint(value.toULong(), out)
    }

    /** Encodes a non-negative Int as u32 LEB128. */
    fun encodeUvarint32(value: Int, out: ByteArrayOutputStream) {
        if (value < 0) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "uvarint32 value negative: $value")
        }
        encodeUvarint(value.toULong(), out)
    }

    /** Decodes unsigned 64-bit LEB128 integer starting at [offset]. */
    fun decodeUvarint(buf: ByteArray, offset: Int = 0): UVarint64Result {
        var result = 0UL
        for (i in 0 until RtrpConstants.MAX_VARINT_LEN) {
            val idx = offset + i
            if (idx >= buf.size) {
                throw RtrpException(RtrpErrorCode.UNEXPECTED_EOF, "unexpected EOF while decoding LEB128 varint")
            }
            val b = buf[idx].toInt() and 0xFF
            if (i == 9 && b > 0x01) {
                throw RtrpException(RtrpErrorCode.VARINT_OVERFLOW, "LEB128 varint overflow (> 64 bits)")
            }
            result = result or ((b and 0x7F).toULong() shl (i * 7))
            if ((b and 0x80) == 0) {
                return UVarint64Result(result, i + 1)
            }
        }
        throw RtrpException(RtrpErrorCode.VARINT_OVERFLOW, "LEB128 varint overflow (> 10 bytes)")
    }

    /** Decodes unsigned 32-bit LEB128 integer, rejecting values > u32::MAX. */
    fun decodeUvarint32(buf: ByteArray, offset: Int = 0): UVarint32Result {
        val (v, read) = decodeUvarint(buf, offset)
        if (v > 0xFFFF_FFFFUL) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "uvarint32 exceeded u32::MAX")
        }
        return UVarint32Result(v.toLong(), read)
    }

    /** ZigZag-encodes signed 64-bit integer into unsigned 64-bit integer (`0->0, -1->1, 1->2, -2->3`). */
    fun zigzagEncode(value: Long): ULong = ((value shl 1) xor (value shr 63)).toULong()

    /** ZigZag-decodes unsigned 64-bit integer back into signed 64-bit integer. */
    fun zigzagDecode(u: ULong): Long = (u shr 1).toLong() xor -(u and 1UL).toLong()

    /** Encodes signed 64-bit integer via ZigZag + LEB128. */
    fun encodeSvarint(value: Long, out: ByteArrayOutputStream) {
        encodeUvarint(zigzagEncode(value), out)
    }

    /** Encodes signed 32-bit integer via ZigZag + LEB128. */
    fun encodeSvarint32(value: Int, out: ByteArrayOutputStream) {
        encodeSvarint(value.toLong(), out)
    }

    /** Decodes signed 64-bit ZigZag + LEB128 starting at [offset]. */
    fun decodeSvarint(buf: ByteArray, offset: Int = 0): SVarint64Result {
        val (u, read) = decodeUvarint(buf, offset)
        return SVarint64Result(zigzagDecode(u), read)
    }

    /** Decodes signed 32-bit ZigZag + LEB128, rejecting values outside [Int.MIN_VALUE]..[Int.MAX_VALUE]. */
    fun decodeSvarint32(buf: ByteArray, offset: Int = 0): SVarint32Result {
        val (v, read) = decodeSvarint(buf, offset)
        if (v < Int.MIN_VALUE.toLong() || v > Int.MAX_VALUE.toLong()) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "svarint32 out of i32 range: $v")
        }
        return SVarint32Result(v.toInt(), read)
    }
}
