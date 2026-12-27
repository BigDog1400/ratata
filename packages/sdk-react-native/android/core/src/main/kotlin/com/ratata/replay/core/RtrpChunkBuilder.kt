package com.ratata.replay.core

/**
 * Assembles buffered mobile replay records (`0x00`..`0x0A`, `0x0F`) and chunk-local string table
 * entries into canonical `RTRP` v1 binary chunks.
 *
 * Defaults match `SCOPE.md` §4:
 * - `platform = Platform.RN_ANDROID` (`4`)
 * - `captureMode = CaptureMode.MOBILE_WIREFRAME` (`0`)
 * - `compression = Compression.DEFLATE_RAW` (`2`)
 * - `hasCrc32 = true`
 * - `sdkVer = "rn-android-0.1.0"`
 */
class RtrpChunkBuilder(
    var sessionId: String = RtrpConstants.ZERO_UUID,
    var windowId: String = RtrpConstants.ZERO_UUID,
    initialChunkSeq: Long = 0L,
    var platform: Platform = Platform.RN_ANDROID,
    var captureMode: CaptureMode = CaptureMode.MOBILE_WIREFRAME,
    var compression: Compression = Compression.DEFLATE_RAW,
    var hasCrc32: Boolean = true,
    var sdkVer: String = RtrpConstants.DEFAULT_SDK_VER,
    var viewportW: Int = 360,
    var viewportH: Int = 800,
    var densityX100: Int = 200,
    var orientation: Orientation = Orientation.PORTRAIT,
) {
    private val stringTable = StringTableBuilder()
    private val records = ArrayList<RtrpRecord>()
    private var baseTsMs: Long? = null
    private var endTsMs: Long = 0L
    private var chunkSeq: Long = initialChunkSeq.coerceIn(0L, RtrpVarint.U32_MAX)
    private var hasFullSnapshot: Boolean = false

    val currentChunkSeq: Long
        @Synchronized get() = chunkSeq and RtrpVarint.U32_MAX

    @Synchronized
    fun nextChunkSeq(): Long = chunkSeq and RtrpVarint.U32_MAX

    val bufferedRecordCount: Int get() = records.size
    val stringTableBuilder: StringTableBuilder get() = stringTable

    @Synchronized
    fun internString(value: String): Long = stringTable.intern(value)

    @Synchronized
    fun setViewport(wDp: Int, hDp: Int, densityX100: Int, orientation: Orientation) {
        this.viewportW = wDp.coerceIn(0, 0xFFFF)
        this.viewportH = hDp.coerceIn(0, 0xFFFF)
        this.densityX100 = densityX100.coerceIn(0, 0xFFFF)
        this.orientation = orientation
    }

    @Synchronized
    fun addRecord(tsMs: Long, payload: RecordPayload) {
        val safeTs = maxOf(0L, tsMs)
        val base = baseTsMs ?: safeTs.also { baseTsMs = it; endTsMs = it }
        val delta = if (safeTs >= base) safeTs - base else 0L
        if (safeTs > endTsMs) endTsMs = safeTs

        // Flush any newly interned strings BEFORE the record that references them!
        if (payload !is RecordPayload.StringTableAppend && stringTable.hasPending()) {
            for (appendRec in stringTable.drainPendingAppends()) {
                records.add(RtrpRecord(delta, appendRec))
            }
        }

        if (payload is RecordPayload.Keyframe) {
            hasFullSnapshot = true
        }
        records.add(RtrpRecord(delta, payload))
    }

    @Synchronized
    fun flushStringAppends(tsMs: Long) {
        if (!stringTable.hasPending()) return
        val safeTs = maxOf(0L, tsMs)
        val base = baseTsMs ?: safeTs.also { baseTsMs = it; endTsMs = it }
        val delta = if (safeTs >= base) safeTs - base else 0L
        if (safeTs > endTsMs) endTsMs = safeTs
        for (appendRec in stringTable.drainPendingAppends()) {
            records.add(RtrpRecord(delta, appendRec))
        }
    }

    /**
     * Seals all buffered records into a single encoded `RTRP` v1 binary chunk,
     * advances `chunkSeq` modulo 2^32 ONLY after encoding succeeds, and resets
     * the chunk-local string table & record buffer.
     *
     * Returns `null` if no records are buffered and [emitIfEmpty] is `false`.
     */
    @Synchronized
    fun sealChunk(
        nowMs: Long,
        isFinal: Boolean = false,
        emitIfEmpty: Boolean = false,
    ): BuiltChunk? {
        flushStringAppends(nowMs)
        if (records.isEmpty() && !emitIfEmpty) {
            return null
        }

        val safeNow = maxOf(0L, nowMs)
        val base = baseTsMs ?: safeNow
        val end = maxOf(base, if (records.isEmpty()) safeNow else endTsMs)
        val seq = chunkSeq and RtrpVarint.U32_MAX

        val header = RtrpHeader(
            compression = compression,
            captureMode = captureMode,
            hasCrc32 = hasCrc32,
            isFinal = isFinal,
            hasFullSnapshot = hasFullSnapshot,
            sessionId = if (RtrpHex.isValidUuid(sessionId)) sessionId else RtrpConstants.ZERO_UUID,
            windowId = if (RtrpHex.isValidUuid(windowId)) windowId else RtrpConstants.ZERO_UUID,
            chunkSeq = seq,
            baseTsMs = base,
            endTsMs = end,
            platform = platform,
            viewportW = viewportW,
            viewportH = viewportH,
            densityX100 = densityX100,
            orientation = orientation,
            sdkVer = StringTableBuilder.truncateUtf8Safe(sdkVer, RtrpConstants.MAX_SDK_VER_LEN),
        )

        val chunk = RtrpChunk(header, RtrpPayload.Mobile(ArrayList(records)))
        val encoded = RtrpCodec.encodeChunk(chunk)

        // Advance u32 chunkSeq (wrapping cleanly past U32_MAX -> 0) and reset chunk-local state
        // ONLY after RtrpCodec.encodeChunk succeeds so failed encodes never burn a sequence number.
        chunkSeq = (seq + 1L) and RtrpVarint.U32_MAX
        records.clear()
        stringTable.reset()
        baseTsMs = null
        endTsMs = 0L
        hasFullSnapshot = false

        return BuiltChunk(
            header = header,
            chunk = chunk,
            wireBytes = encoded,
        )
    }

    @Synchronized
    fun resetForNewSession(
        newSessionId: String,
        newWindowId: String = RtrpConstants.ZERO_UUID,
        initialChunkSeq: Long = 0L,
    ) {
        sessionId = newSessionId
        windowId = newWindowId
        chunkSeq = initialChunkSeq.coerceIn(0L, RtrpVarint.U32_MAX)
        records.clear()
        stringTable.reset()
        baseTsMs = null
        endTsMs = 0L
        hasFullSnapshot = false
    }

    data class BuiltChunk(
        val header: RtrpHeader,
        val chunk: RtrpChunk,
        val wireBytes: ByteArray,
    ) {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is BuiltChunk) return false
            return header == other.header && chunk == other.chunk && wireBytes.contentEquals(other.wireBytes)
        }

        override fun hashCode(): Int {
            var result = header.hashCode()
            result = 31 * result + chunk.hashCode()
            result = 31 * result + wireBytes.contentHashCode()
            return result
        }
    }
}

/**
 * Minimal pure-Kotlin RFC 4648 byte-to-ASCII encoder for local React Native bridge handoff only
 * (API 24+ safe without platform codecs; NEVER used on HTTP network transport).
 */
object Rfc4648Encoder {
    private val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray()

    fun encodeBytesToString(data: ByteArray): String {
        if (data.isEmpty()) return ""
        val outLen = ((data.size + 2) / 3) * 4
        val out = CharArray(outLen)
        var i = 0
        var j = 0
        while (i < data.size) {
            val b0 = data[i++].toInt() and 0xFF
            val hasB1 = i < data.size
            val b1 = if (hasB1) data[i++].toInt() and 0xFF else 0
            val hasB2 = i < data.size
            val b2 = if (hasB2) data[i++].toInt() and 0xFF else 0

            val triple = (b0 shl 16) or (b1 shl 8) or b2
            out[j++] = ALPHABET[(triple ushr 18) and 0x3F]
            out[j++] = ALPHABET[(triple ushr 12) and 0x3F]
            out[j++] = if (hasB1) ALPHABET[(triple ushr 6) and 0x3F] else '='
            out[j++] = if (hasB2) ALPHABET[triple and 0x3F] else '='
        }
        return String(out)
    }
}
