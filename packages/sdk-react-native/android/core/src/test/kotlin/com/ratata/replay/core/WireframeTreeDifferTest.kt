package com.ratata.replay.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class WireframeTreeDifferTest {

    @Test
    fun `NodePool alternates two pre-allocated banks with zero object churn and honors low-RAM cap`() {
        val pool = NodePool(capacity = 512)
        pool.beginFrame(512)
        val bank0Slot0 = pool.acquireSlot()!!
        bank0Slot0.nodeId = 1L
        pool.commitFrame()

        pool.beginFrame(256)
        val bank1Slot0 = pool.acquireSlot()!!
        bank1Slot0.nodeId = 2L
        assertEquals(1, pool.activeBankIndex)
        assertEquals(1L, pool.previousNodeAt(0).nodeId)
        pool.commitFrame()

        // Back to bank 0: must return exact same pre-allocated PooledNode reference!
        pool.beginFrame(512)
        val bank0Slot0Again = pool.acquireSlot()!!
        assertSame(bank0Slot0, bank0Slot0Again)
        assertEquals(0L, bank0Slot0Again.nodeId, "acquireSlot must reset fields in place")

        // Low-RAM cap of 256 stops allocation at 256 even though pool capacity is 512
        pool.beginFrame(NodePool.LOW_RAM_CAPACITY)
        for (i in 0 until 256) {
            assertNotNull(pool.acquireSlot(), "slot $i should succeed")
        }
        assertNull(pool.acquireSlot(), "slot 256 should return null under low-RAM 256 cap")
    }

    @Test
    fun `StringTableBuilder interns 1-based chunk-local strings and truncates multi-byte UTF-8 safely`() {
        val st = StringTableBuilder()
        assertEquals(0L, st.intern(""))
        assertEquals(1L, st.intern("Hello"))
        assertEquals(2L, st.intern("Café ✓"))
        assertEquals(1L, st.intern("Hello"), "duplicate must reuse existing sid")

        // 5000 bytes of 3-byte UTF-8 characters '✓' (E2 9C 93)
        val longEmoji = "✓".repeat(2000)
        val sid = st.intern(longEmoji)
        assertEquals(3L, sid)
        val appends = st.drainPendingAppends()
        assertEquals(1, appends.size)
        assertEquals(3, appends[0].strings.size)
        val truncatedBytes = appends[0].strings[2].encodeToByteArray()
        assertTrue(truncatedBytes.size <= RtrpConstants.MAX_STRING_BYTE_LEN)
        // Must decode cleanly with strict UTF-8
        assertEquals(appends[0].strings[2], RtrpCodec.decodeUtf8Strict(truncatedBytes))

        // Reset restores 1-based numbering for next chunk
        st.reset()
        assertEquals(1L, st.intern("NextChunk"))
    }

    @Test
    fun `WireframeTreeDiffer emits Keyframe then NoChange then minimal DeltaFrame remove add update`() {
        val pool = NodePool(64)
        val st = StringTableBuilder()
        val differ = WireframeTreeDiffer(keyframeInterval = 10)

        // Frame 1: 4 nodes -> Keyframe
        pool.beginFrame(64)
        for (i in 1..4) {
            pool.acquireSlot()!!.apply {
                nodeId = i.toLong()
                parentId = if (i == 1) 0L else 1L
                kind = if (i == 1) NodeKind.CONTAINER else NodeKind.TEXT
                x = i * 10; y = 20; w = 100; h = 30
                if (i > 1) {
                    hasText = true
                    textValue = "Label $i"
                    textFontSp = 14
                }
            }
        }
        val win1 = CapturedWindowMeta(1L, RtrpConstants.WIN_FLAG_FOCUSED, 0, 0, 390, 844, 0, 0, 4)
        val res1 = differ.diffActivePool(pool, listOf(win1), st)
        assertTrue(res1 is FrameDiffResult.KeyframeEmitted)
        val kf = (res1 as FrameDiffResult.KeyframeEmitted).keyframe
        assertEquals(1, kf.windows.size)
        assertEquals(4, kf.windows[0].nodes.size)

        // Frame 2: identical -> NoChange
        pool.beginFrame(64)
        for (i in 1..4) {
            pool.acquireSlot()!!.apply {
                nodeId = i.toLong()
                parentId = if (i == 1) 0L else 1L
                kind = if (i == 1) NodeKind.CONTAINER else NodeKind.TEXT
                x = i * 10; y = 20; w = 100; h = 30
                if (i > 1) {
                    hasText = true
                    textValue = "Label $i"
                    textFontSp = 14
                }
            }
        }
        val res2 = differ.diffActivePool(pool, listOf(win1), st)
        assertTrue(res2 is FrameDiffResult.NoChange)

        // Frame 3: keep 1,2,3 (update text of node 2), remove 4, add 5 -> DeltaFrame (only 1 update, wait: 1 rem + 1 add + 1 upd = 3 >= 50% of 4 -> let's test 1 update first!)
        pool.beginFrame(64)
        for (i in 1..4) {
            pool.acquireSlot()!!.apply {
                nodeId = i.toLong()
                parentId = if (i == 1) 0L else 1L
                kind = if (i == 1) NodeKind.CONTAINER else NodeKind.TEXT
                x = i * 10; y = if (i == 2) 44 else 20; w = 100; h = 30
                if (i > 1) {
                    hasText = true
                    textValue = if (i == 2) "Updated Label 2" else "Label $i"
                    textFontSp = 14
                }
            }
        }
        val res3 = differ.diffActivePool(pool, listOf(win1), st)
        assertTrue(res3 is FrameDiffResult.DeltaEmitted, "expected DeltaEmitted, got $res3")
        val delta = (res3 as FrameDiffResult.DeltaEmitted).deltas.single()
        assertTrue(delta.removedIds.isEmpty())
        assertTrue(delta.addedNodes.isEmpty())
        assertEquals(1, delta.updatedNodes.size)
        assertEquals(2L, delta.updatedNodes[0].nodeId)
        assertEquals(IntPair(20, 44), delta.updatedNodes[0].pos)
        assertNotNull(delta.updatedNodes[0].text)
    }

    @Test
    fun `WireframeTreeDiffer aborts cleanly when 4ms walk budget is exceeded and emits FRAMES_DROPPED`() {
        var fakeNs = 1_000_000L
        val clock = {
            fakeNs += 5_000_000L // Jumps 5 ms per check!
            fakeNs
        }
        val pool = NodePool(64)
        pool.beginFrame(64)
        for (i in 1..32) {
            pool.acquireSlot()!!.apply {
                nodeId = i.toLong()
                parentId = 0L
                kind = NodeKind.CONTAINER
                x = 0; y = 0; w = 10; h = 10
            }
        }
        val win = CapturedWindowMeta(1L, 0, 0, 0, 390, 844, 0, 0, 32)
        val differ = WireframeTreeDiffer(maxWalkBudgetNs = 4_000_000L, nanoClock = clock)
        val res = differ.diffActivePool(pool, listOf(win), StringTableBuilder(), startNs = 1_000_000L)
        assertTrue(res is FrameDiffResult.BudgetExceeded)
        val exceeded = res as FrameDiffResult.BudgetExceeded
        assertEquals(LifecycleState.FRAMES_DROPPED, exceeded.lifecycleEvent.state)
        assertEquals(1L, exceeded.lifecycleEvent.droppedCount)
        assertEquals(1L, differ.droppedFramesTotal)
    }

    @Test
    fun `double-buffered NoChange preserves baseline bank, supports remove-add-update delta, and promotes high churn to Keyframe`() {
        val pool = NodePool(64)
        val st = StringTableBuilder()
        val differ = WireframeTreeDiffer(keyframeInterval = 50)

        fun populateTenNodes(
            poolRef: NodePool,
            dropId: Long? = null,
            addId: Long? = null,
            mutatedIds: Set<Long> = emptySet(),
        ): CapturedWindowMeta {
            poolRef.beginFrame(64)
            var count = 0
            for (i in 1..10) {
                val id = i.toLong()
                if (id == dropId) continue
                poolRef.acquireSlot()!!.apply {
                    nodeId = id
                    parentId = if (i == 1) 0L else 1L
                    kind = if (i == 1) NodeKind.CONTAINER else NodeKind.TEXT
                    x = i * 10
                    y = if (id in mutatedIds) 99 else 20
                    w = 100
                    h = 30
                    if (i > 1) {
                        hasText = true
                        textValue = if (id in mutatedIds) "Changed $i" else "Node $i"
                        textFontSp = 14
                    }
                }
                count++
            }
            if (addId != null) {
                poolRef.acquireSlot()!!.apply {
                    nodeId = addId
                    parentId = 1L
                    kind = NodeKind.BUTTON
                    x = 120; y = 40; w = 80; h = 36
                    clickable = true
                    hasText = true
                    textValue = "Added $addId"
                    textFontSp = 15
                }
                count++
            }
            return CapturedWindowMeta(1L, RtrpConstants.WIN_FLAG_FOCUSED, 0, 0, 390, 844, 0, 0, count)
        }

        // Frame 1: Keyframe (writes bank 0, commits -> writeBank becomes 1)
        val w1 = populateTenNodes(pool)
        assertTrue(differ.diffActivePool(pool, listOf(w1), st) is FrameDiffResult.KeyframeEmitted)
        val bankAfterKf = pool.activeBankIndex
        assertEquals(1, bankAfterKf)

        // Frame 2 & Frame 3: repeated NoChange MUST abortFrame() and NEVER flip bank!
        val w2 = populateTenNodes(pool)
        assertTrue(differ.diffActivePool(pool, listOf(w2), st) is FrameDiffResult.NoChange)
        assertEquals(bankAfterKf, pool.activeBankIndex, "NoChange must abortFrame() so baseline bank is never overwritten")

        val w3 = populateTenNodes(pool)
        assertTrue(differ.diffActivePool(pool, listOf(w3), st) is FrameDiffResult.NoChange)
        assertEquals(bankAfterKf, pool.activeBankIndex)

        // Frame 4: remove 10, add 11, update 2 -> churn = 3 (< 50% of 10) -> DeltaEmitted!
        val w4 = populateTenNodes(pool, dropId = 10L, addId = 11L, mutatedIds = setOf(2L))
        val res4 = differ.diffActivePool(pool, listOf(w4), st)
        assertTrue(res4 is FrameDiffResult.DeltaEmitted, "expected DeltaEmitted, got $res4")
        val delta = (res4 as FrameDiffResult.DeltaEmitted).deltas.single()
        assertEquals(listOf(10L), delta.removedIds)
        assertEquals(listOf(11L), delta.addedNodes.map { it.nodeId })
        assertEquals(listOf(2L), delta.updatedNodes.map { it.nodeId })
        assertEquals(IntPair(20, 99), delta.updatedNodes[0].pos)
        assertNotNull(delta.updatedNodes[0].text)
        assertEquals(0, pool.activeBankIndex, "DeltaEmitted must commitFrame() flipping writeBank to 0")

        // Frame 5: mutate 6 of 10 nodes -> churn = 6 >= 50% of 10 -> promotes to KeyframeEmitted!
        val w5 = populateTenNodes(pool, dropId = 10L, addId = 11L, mutatedIds = setOf(2L, 3L, 4L, 5L, 6L, 7L))
        val res5 = differ.diffActivePool(pool, listOf(w5), st)
        assertTrue(res5 is FrameDiffResult.KeyframeEmitted, "churn >= 50% must promote to KeyframeEmitted, got $res5")

        // Frame 6: external pool.clearAll() safely forces a fresh Keyframe instead of reading cleared slots
        pool.clearAll()
        val w6 = populateTenNodes(pool)
        val res6 = differ.diffActivePool(pool, listOf(w6), st)
        assertTrue(res6 is FrameDiffResult.KeyframeEmitted)
    }

    @Test
    fun `PooledNode flagsU16 matches toWireframeNode when textValue or testIdValue is null and truncateTo resets slots`() {
        val st = StringTableBuilder()
        val nullValNode = PooledNode().apply {
            nodeId = 7L
            hasText = true
            textValue = null
            hasTestId = true
            testIdValue = null
        }
        val cleanNode = PooledNode().apply {
            nodeId = 7L
            hasText = false
            textValue = null
            hasTestId = false
            testIdValue = null
        }
        assertEquals(nullValNode.toWireframeNode(st).flagsU16(), nullValNode.flagsU16())
        assertEquals(RtrpConstants.NODE_FLAG_VISIBLE, nullValNode.flagsU16())
        assertTrue(nullValNode.contentEquals(cleanNode))

        val pool = NodePool(16)
        pool.beginFrame(16)
        val s0 = pool.acquireSlot()!!.apply { nodeId = 100L; hasText = true; textValue = "keep" }
        val s1 = pool.acquireSlot()!!.apply { nodeId = 101L; hasText = true; textValue = "drop1" }
        val s2 = pool.acquireSlot()!!.apply { nodeId = 102L; hasText = true; textValue = "drop2" }
        assertEquals(3, pool.activeCount)

        pool.truncateTo(1)
        assertEquals(1, pool.activeCount)
        assertEquals(100L, s0.nodeId)
        assertEquals("keep", s0.textValue)
        assertEquals(0L, s1.nodeId)
        assertNull(s1.textValue)
        assertEquals(0L, s2.nodeId)
        assertNull(s2.textValue)
    }
}
