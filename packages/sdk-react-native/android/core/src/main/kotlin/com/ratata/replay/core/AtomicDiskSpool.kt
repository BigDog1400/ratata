package com.ratata.replay.core

import java.io.File
import java.io.FileOutputStream
import java.util.Locale

/**
 * Bounded persistent disk spool (`4,194,304 B` = 4 MiB default) storing validated binary `RTRP` v1 chunks.
 *
 * Guarantees:
 * - Atomic `.tmp -> .rtrp` rename on write so crashes never leave partial chunks.
 * - Automatic startup sweep of orphan `.tmp` files and corrupt entries.
 * - Strict oldest-first FIFO eviction enforcing `totalBytes <= maxBytes`.
 * - O(1) header-backed metadata (`sessionId`, `windowId`, `chunkSeq`, `hasFullSnapshot`, `isFinal`).
 */
class AtomicDiskSpool(
    private val spoolDir: File,
    val maxBytes: Int = DEFAULT_MAX_BYTES,
) {
    companion object {
        const val DEFAULT_MAX_BYTES: Int = 4_194_304 // 4 MiB
        private const val EXT_FINAL = ".rtrp"
        private const val EXT_TMP = ".tmp"
    }

    data class SpooledChunk(
        val chunkId: String,
        val sessionId: String,
        val windowId: String,
        val chunkSeq: Long,
        val byteLength: Int,
        val hasFullSnapshot: Boolean,
        val isFinal: Boolean,
        val payload: ByteArray,
    ) {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is SpooledChunk) return false
            return chunkId == other.chunkId &&
                sessionId == other.sessionId &&
                windowId == other.windowId &&
                chunkSeq == other.chunkSeq &&
                byteLength == other.byteLength &&
                hasFullSnapshot == other.hasFullSnapshot &&
                isFinal == other.isFinal &&
                payload.contentEquals(other.payload)
        }

        override fun hashCode(): Int {
            var result = chunkId.hashCode()
            result = 31 * result + sessionId.hashCode()
            result = 31 * result + windowId.hashCode()
            result = 31 * result + chunkSeq.hashCode()
            result = 31 * result + byteLength
            result = 31 * result + hasFullSnapshot.hashCode()
            result = 31 * result + isFinal.hashCode()
            result = 31 * result + payload.contentHashCode()
            return result
        }
    }

    data class SpoolStats(
        val chunkCount: Int,
        val totalBytes: Long,
        val evictedCount: Long,
        val orphanTmpCleaned: Int,
    )

    private data class IndexEntry(
        val orderSeq: Long,
        val chunkId: String,
        val file: File,
        val sessionId: String,
        val windowId: String,
        val chunkSeq: Long,
        val byteLength: Int,
        val hasFullSnapshot: Boolean,
        val isFinal: Boolean,
    )

    private val entries = LinkedHashMap<String, IndexEntry>()
    private var totalBytes: Long = 0L
    private var nextOrderSeq: Long = 1L
    private var evictedCount: Long = 0L
    private var orphanTmpCleaned: Int = 0

    init {
        require(maxBytes > 0) { "maxBytes must be positive" }
        recoverOnStartup()
    }

    @Synchronized
    private fun recoverOnStartup() {
        if (!spoolDir.exists()) {
            spoolDir.mkdirs()
            return
        }
        val files = spoolDir.listFiles() ?: return
        val validFiles = ArrayList<File>()
        for (f in files) {
            if (!f.isFile) continue
            if (f.name.endsWith(EXT_TMP)) {
                if (f.delete()) orphanTmpCleaned++
            } else if (f.name.endsWith(EXT_FINAL)) {
                validFiles.add(f)
            }
        }
        validFiles.sortBy { it.name }

        for (f in validFiles) {
            val bytes = try {
                f.readBytes()
            } catch (_: Throwable) {
                f.delete()
                continue
            }
            val wh = try {
                RtrpCodec.validateHeaderAndCrc(bytes)
            } catch (_: Throwable) {
                f.delete()
                continue
            }
            val parsedOrder = parseOrderPrefix(f.name) ?: nextOrderSeq
            if (parsedOrder >= nextOrderSeq) {
                nextOrderSeq = parsedOrder + 1L
            }
            val chunkId = f.name.removeSuffix(EXT_FINAL)
            val entry = IndexEntry(
                orderSeq = parsedOrder,
                chunkId = chunkId,
                file = f,
                sessionId = wh.meta.sessionId,
                windowId = wh.meta.windowId,
                chunkSeq = wh.meta.chunkSeq,
                byteLength = bytes.size,
                hasFullSnapshot = wh.meta.hasFullSnapshot,
                isFinal = wh.meta.isFinal,
            )
            entries[chunkId] = entry
            totalBytes += bytes.size.toLong()
        }

        evictOldestUntilUnder(maxBytes.toLong())
    }

    private fun parseOrderPrefix(filename: String): Long? {
        val underscore = filename.indexOf('_')
        if (underscore <= 0) return null
        return filename.substring(0, underscore).toLongOrNull()
    }

    /**
     * Atomically writes a valid `RTRP` v1 chunk to the spool via `.tmp -> .rtrp` rename,
     * evicting oldest chunks FIFO as needed to stay strictly within [maxBytes].
     *
     * Returns `null` if the single chunk exceeds [maxBytes] or fails O(1) RTRP header/CRC validation.
     */
    @Synchronized
    fun enqueue(bytes: ByteArray): SpooledChunk? {
        if (bytes.size > maxBytes) return null
        val wh = try {
            RtrpCodec.validateHeaderAndCrc(bytes)
        } catch (_: Throwable) {
            return null
        }

        if (!spoolDir.exists()) {
            spoolDir.mkdirs()
        }

        evictOldestUntilUnder(maxBytes.toLong() - bytes.size.toLong())

        val order = nextOrderSeq++
        val prefix = String.format(Locale.US, "%020d", order)
        val chunkId = "${prefix}_${wh.meta.sessionId}_${wh.meta.chunkSeq}"
        val finalFile = File(spoolDir, "$chunkId$EXT_FINAL")
        val tmpFile = File(spoolDir, "$chunkId$EXT_TMP")

        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(bytes)
                fos.flush()
                try {
                    fos.fd.sync()
                } catch (_: Throwable) {
                    // Best-effort fsync (virtual/tmp filesystems may decline fd.sync)
                }
            }
            atomicRename(tmpFile, finalFile)
        } catch (_: Throwable) {
            tmpFile.delete()
            return null
        }

        val entry = IndexEntry(
            orderSeq = order,
            chunkId = chunkId,
            file = finalFile,
            sessionId = wh.meta.sessionId,
            windowId = wh.meta.windowId,
            chunkSeq = wh.meta.chunkSeq,
            byteLength = bytes.size,
            hasFullSnapshot = wh.meta.hasFullSnapshot,
            isFinal = wh.meta.isFinal,
        )
        entries[chunkId] = entry
        totalBytes += bytes.size.toLong()

        return SpooledChunk(
            chunkId = chunkId,
            sessionId = entry.sessionId,
            windowId = entry.windowId,
            chunkSeq = entry.chunkSeq,
            byteLength = entry.byteLength,
            hasFullSnapshot = entry.hasFullSnapshot,
            isFinal = entry.isFinal,
            payload = bytes.copyOf(),
        )
    }

    /** Returns up to [maxChunks] oldest unacknowledged chunks in FIFO order WITHOUT deleting them. */
    @Synchronized
    fun peekBatch(maxChunks: Int): List<SpooledChunk> {
        if (maxChunks <= 0 || entries.isEmpty()) return emptyList()
        val out = ArrayList<SpooledChunk>(minOf(maxChunks, entries.size))
        val deadKeys = ArrayList<String>()

        for ((id, entry) in entries) {
            if (out.size >= maxChunks) break
            val bytes = try {
                if (!entry.file.exists()) {
                    deadKeys.add(id)
                    continue
                }
                entry.file.readBytes()
            } catch (_: Throwable) {
                deadKeys.add(id)
                continue
            }
            out.add(
                SpooledChunk(
                    chunkId = entry.chunkId,
                    sessionId = entry.sessionId,
                    windowId = entry.windowId,
                    chunkSeq = entry.chunkSeq,
                    byteLength = bytes.size,
                    hasFullSnapshot = entry.hasFullSnapshot,
                    isFinal = entry.isFinal,
                    payload = bytes,
                ),
            )
        }

        for (k in deadKeys) {
            val removed = entries.remove(k)
            if (removed != null) {
                totalBytes = maxOf(0L, totalBytes - removed.byteLength.toLong())
            }
        }
        return out
    }

    /** Atomically removes and deletes an acknowledged chunk from the spool. */
    @Synchronized
    fun ack(chunkId: String): Boolean {
        val entry = entries.remove(chunkId) ?: return false
        totalBytes = maxOf(0L, totalBytes - entry.byteLength.toLong())
        entry.file.delete()
        return true
    }

    @Synchronized
    fun stats(): SpoolStats = SpoolStats(
        chunkCount = entries.size,
        totalBytes = totalBytes,
        evictedCount = evictedCount,
        orphanTmpCleaned = orphanTmpCleaned,
    )

    @Synchronized
    fun clear() {
        for (entry in entries.values) {
            entry.file.delete()
        }
        entries.clear()
        totalBytes = 0L
        spoolDir.listFiles()?.forEach { f ->
            if (f.isFile && (f.name.endsWith(EXT_FINAL) || f.name.endsWith(EXT_TMP))) {
                f.delete()
            }
        }
    }

    private fun evictOldestUntilUnder(targetMaxBytes: Long) {
        val iter = entries.entries.iterator()
        while (totalBytes > targetMaxBytes && iter.hasNext()) {
            val oldest = iter.next().value
            iter.remove()
            oldest.file.delete()
            totalBytes = maxOf(0L, totalBytes - oldest.byteLength.toLong())
            evictedCount++
        }
    }

    private fun atomicRename(tmpFile: File, finalFile: File) {
        if (tmpFile.renameTo(finalFile)) return
        if (finalFile.exists()) {
            finalFile.delete()
            if (tmpFile.renameTo(finalFile)) return
        }
        throw IllegalStateException("failed to rename ${tmpFile.name} to ${finalFile.name}")
    }
}
