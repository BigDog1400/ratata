package com.ratata.replay.core

import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

class AtomicDiskSpoolTest {

    private fun makeChunkBytes(seq: Long, payloadSize: Int = 200): ByteArray {
        val builder = RtrpChunkBuilder(
            sessionId = "01941234-5678-7000-8000-000000000077",
            windowId = RtrpConstants.ZERO_UUID,
            initialChunkSeq = seq,
            compression = Compression.NONE,
        )
        builder.addRecord(
            1766289600000L + seq * 1000L,
            RecordPayload.StringTableAppend(listOf("x".repeat(payloadSize))),
        )
        return builder.sealChunk(1766289600500L + seq * 1000L, isFinal = seq == 99L)!!.wireBytes
    }

    @Test
    fun `atomic write leaves zero tmp files, preserves FIFO order, and ack deletes cleanly`(@TempDir dir: File) {
        val spool = AtomicDiskSpool(dir, maxBytes = AtomicDiskSpool.DEFAULT_MAX_BYTES)
        val c0 = makeChunkBytes(0L, 100)
        val c1 = makeChunkBytes(1L, 120)

        val e0 = spool.enqueue(c0)
        val e1 = spool.enqueue(c1)
        assertNotNull(e0)
        assertNotNull(e1)

        // Zero .tmp files remaining
        val tmpFiles = dir.listFiles()?.filter { it.name.endsWith(".tmp") } ?: emptyList()
        assertTrue(tmpFiles.isEmpty(), "atomic rename must leave zero .tmp files")

        // Peek does NOT delete
        val batch = spool.peekBatch(10)
        assertEquals(2, batch.size)
        assertEquals(0L, batch[0].chunkSeq)
        assertEquals(1L, batch[1].chunkSeq)
        assertArrayEquals(c0, batch[0].payload)
        assertArrayEquals(c1, batch[1].payload)
        assertEquals(2, spool.stats().chunkCount)

        // Ack deletes oldest only
        assertTrue(spool.ack(batch[0].chunkId))
        assertFalse(spool.ack("nonexistent"))
        assertEquals(1, spool.stats().chunkCount)
        assertEquals(c1.size.toLong(), spool.stats().totalBytes)
        assertEquals(1L, spool.peekBatch(10).single().chunkSeq)
    }

    @Test
    fun `FIFO eviction strictly enforces bounded cap without losing newest chunks`(@TempDir dir: File) {
        val sample = makeChunkBytes(0L, 200)
        // Allow room for exactly ~3 chunks
        val cap = sample.size * 3 + 10
        val spool = AtomicDiskSpool(dir, maxBytes = cap)

        for (seq in 0L..5L) {
            assertNotNull(spool.enqueue(makeChunkBytes(seq, 200)))
            assertTrue(spool.stats().totalBytes <= cap.toLong(), "spool exceeded cap at seq=$seq")
        }

        val remaining = spool.peekBatch(10)
        assertEquals(3, remaining.size)
        assertEquals(listOf(3L, 4L, 5L), remaining.map { it.chunkSeq })
        assertEquals(3L, spool.stats().evictedCount)

        // Oversized single chunk rejected without destroying existing chunks
        val huge = makeChunkBytes(99L, 3000)
        assertNull(spool.enqueue(huge))
        assertEquals(3, spool.stats().chunkCount)
    }

    @Test
    fun `startup recovery sweeps orphan tmp and corrupt rtrp files while restoring valid chunks`(@TempDir dir: File) {
        val valid0 = makeChunkBytes(10L, 80)
        val valid1 = makeChunkBytes(11L, 80)
        val initial = AtomicDiskSpool(dir, maxBytes = 64_000)
        initial.enqueue(valid0)
        initial.enqueue(valid1)

        // Simulate crash artifacts: orphan .tmp and corrupt .rtrp
        File(dir, "99999999999999999999_orphan.tmp").writeBytes(byteArrayOf(1, 2, 3))
        File(dir, "00000000000000000099_corrupt.rtrp").writeBytes("NOT_RTRP".encodeToByteArray())

        val recovered = AtomicDiskSpool(dir, maxBytes = 64_000)
        val stats = recovered.stats()
        assertEquals(1, stats.orphanTmpCleaned)
        assertEquals(2, stats.chunkCount)
        assertEquals(listOf(10L, 11L), recovered.peekBatch(10).map { it.chunkSeq })
        assertTrue(dir.listFiles()!!.none { it.name.endsWith(".tmp") })
    }
}
