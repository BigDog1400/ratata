package com.ratata.replay.core

/**
 * Pure-Kotlin IEEE 802.3 / ISO 3309 CRC-32 (`0xEDB88320`) matching Rust `crc32fast`
 * and `packages/replay-protocol/src/crc32.ts`.
 */
object RtrpCrc32 {
    private val TABLE: IntArray = IntArray(256) { i ->
        var c = i
        repeat(8) {
            c = if ((c and 1) != 0) {
                (0xEDB88320.toInt()) xor (c ushr 1)
            } else {
                c ushr 1
            }
        }
        c
    }

    /** Computes unsigned 32-bit IEEE CRC-32 returned as a non-negative [Long] (`0..0xFFFF_FFFFL`). */
    fun compute(data: ByteArray, start: Int = 0, end: Int = data.size): Long {
        var crc = -1 // 0xFFFFFFFF
        for (i in start until end) {
            val idx = (crc xor (data[i].toInt() and 0xFF)) and 0xFF
            crc = TABLE[idx] xor (crc ushr 8)
        }
        return (crc xor -1).toLong() and 0xFFFF_FFFFL
    }
}
