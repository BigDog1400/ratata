package com.ratata.replay.core

/**
 * Chunk-local 1-based string table builder (`sid = 0` is ALWAYS `""`).
 * Deduplicates strings within a chunk, truncates strings cleanly at UTF-8 character boundaries
 * `<= MAX_STRING_BYTE_LEN` (4,096 bytes), and emits `StringTableAppend (0x0F)` batches
 * of `<= MAX_STRINGS_PER_APPEND` (4,096) strings. Reset on every chunk boundary.
 */
class StringTableBuilder {
    private val map = HashMap<String, Long>()
    private val pending = ArrayList<String>()
    private var nextSid: Long = 1L

    val size: Int get() = (nextSid - 1L).toInt()

    fun intern(raw: String): Long {
        if (raw.isEmpty()) return 0L
        val sanitized = truncateUtf8Safe(raw, RtrpConstants.MAX_STRING_BYTE_LEN)
        if (sanitized.isEmpty()) return 0L
        val existing = map[sanitized]
        if (existing != null) return existing
        val sid = nextSid++
        map[sanitized] = sid
        pending.add(sanitized)
        return sid
    }

    fun hasPending(): Boolean = pending.isNotEmpty()

    /**
     * Drains all strings interned since the last drain into one or more valid
     * [RecordPayload.StringTableAppend] records (`<= 4,096` strings each).
     */
    fun drainPendingAppends(): List<RecordPayload.StringTableAppend> {
        if (pending.isEmpty()) return emptyList()
        val result = ArrayList<RecordPayload.StringTableAppend>()
        var offset = 0
        while (offset < pending.size) {
            val end = minOf(offset + RtrpConstants.MAX_STRINGS_PER_APPEND, pending.size)
            result.add(RecordPayload.StringTableAppend(ArrayList(pending.subList(offset, end))))
            offset = end
        }
        pending.clear()
        return result
    }

    fun reset() {
        map.clear()
        pending.clear()
        nextSid = 1L
    }

    companion object {
        /**
         * Strips unpaired UTF-16 surrogates and truncates [s] so its UTF-8 encoding
         * never exceeds [maxBytes] without splitting multi-byte sequences.
         */
        fun truncateUtf8Safe(s: String, maxBytes: Int): String {
            if (s.isEmpty() || maxBytes <= 0) return ""
            val sb = StringBuilder(minOf(s.length, maxBytes))
            var usedBytes = 0
            var i = 0
            while (i < s.length) {
                val c = s[i]
                val codePoint: Int
                val charStep: Int
                if (c in '\uD800'..'\uDBFF') {
                    if (i + 1 < s.length && s[i + 1] in '\uDC00'..'\uDFFF') {
                        codePoint = Character.toCodePoint(c, s[i + 1])
                        charStep = 2
                    } else {
                        i++
                        continue
                    }
                } else if (c in '\uDC00'..'\uDFFF') {
                    i++
                    continue
                } else {
                    codePoint = c.code
                    charStep = 1
                }
                val cpBytes = when {
                    codePoint <= 0x7F -> 1
                    codePoint <= 0x7FF -> 2
                    codePoint <= 0xFFFF -> 3
                    else -> 4
                }
                if (usedBytes + cpBytes > maxBytes) break
                if (charStep == 2) {
                    sb.append(c)
                    sb.append(s[i + 1])
                } else {
                    sb.append(c)
                }
                usedBytes += cpBytes
                i += charStep
            }
            return sb.toString()
        }
    }
}

/**
 * Window-level capture metadata paired with a range of nodes in [NodePool] or a list of [PooledNode]s.
 */
data class CapturedWindowMeta(
    val winId: Long,
    val winFlags: Int,
    val x: Int,
    val y: Int,
    val w: Long,
    val h: Long,
    val dimAlpha: Int,
    val nodeStart: Int,
    val nodeCount: Int,
) {
    val isSecure: Boolean get() = (winFlags and RtrpConstants.WIN_FLAG_SECURE) != 0
}

sealed class FrameDiffResult {
    object NoChange : FrameDiffResult()
    data class KeyframeEmitted(
        val keyframe: RecordPayload.Keyframe,
        val maskRegions: List<RecordPayload.MaskRegion>,
    ) : FrameDiffResult()

    data class DeltaEmitted(
        val deltas: List<RecordPayload.DeltaFrame>,
        val maskRegions: List<RecordPayload.MaskRegion>,
    ) : FrameDiffResult()

    data class BudgetExceeded(
        val lifecycleEvent: RecordPayload.LifecycleEvent,
        val elapsedNs: Long,
    ) : FrameDiffResult()
}

/**
 * Computes minimal `Keyframe (0x01)` and `DeltaFrame (0x02)` records (`remove -> add -> update`)
 * over double-buffered [NodePool] frames while enforcing:
 * - `<= 4 ms` walk/diff budget via injectable [nanoClock] (checked every 16 nodes)
 * - Max 512 (256 low-RAM) nodes per window, max depth 32
 * - Strict privacy invariants (`FLAG_SECURE` -> 0 nodes, `masked` -> `text = null`)
 * - Periodic keyframe cadence & >=50% churn keyframe promotion.
 */
class WireframeTreeDiffer(
    private val keyframeInterval: Int = DEFAULT_KEYFRAME_INTERVAL,
    private val maxWalkBudgetNs: Long = DEFAULT_MAX_WALK_BUDGET_NS,
    private val nanoClock: () -> Long = System::nanoTime,
) {
    companion object {
        const val DEFAULT_KEYFRAME_INTERVAL: Int = 20
        const val DEFAULT_MAX_WALK_BUDGET_NS: Long = 4_000_000L // 4 ms
        const val DEFAULT_MAX_NODES: Int = 512
        const val LOW_RAM_MAX_NODES: Int = 256
        const val DEFAULT_MAX_DEPTH: Int = 32
    }

    private class WindowBaselineState {
        var winId: Long = 0L
        var winFlags: Int = 0
        var x: Int = 0
        var y: Int = 0
        var w: Long = 0L
        var h: Long = 0L
        var dimAlpha: Int = 0
        val nodesById: LinkedHashMap<Long, PooledNode> = LinkedHashMap(64)

        fun resetFrom(win: CapturedWindowMeta) {
            winId = win.winId
            winFlags = win.winFlags
            x = win.x
            y = win.y
            w = win.w
            h = win.h
            dimAlpha = win.dimAlpha
            nodesById.clear()
        }
    }

    // Two reusable window-baseline banks swapped on commitFrame() so steady-state diffing
    // allocates zero PooledNode copies and zero baseline LinkedHashMaps!
    private var activeBaseline = ArrayList<WindowBaselineState>(2)
    private var activeBaselineCount: Int = 0
    private var scratchBaseline = ArrayList<WindowBaselineState>(2)
    private var framesSinceKeyframe: Int = 0
    private var forceNextKeyframe: Boolean = true
    private var totalFramesDropped: Long = 0L

    val droppedFramesTotal: Long get() = totalFramesDropped

    fun forceKeyframe() {
        forceNextKeyframe = true
    }

    fun reset() {
        for (w in activeBaseline) w.nodesById.clear()
        for (w in scratchBaseline) w.nodesById.clear()
        activeBaselineCount = 0
        framesSinceKeyframe = 0
        forceNextKeyframe = true
    }

    private fun acquireScratchWindow(index: Int, win: CapturedWindowMeta): WindowBaselineState {
        while (scratchBaseline.size <= index) {
            scratchBaseline.add(WindowBaselineState())
        }
        return scratchBaseline[index].also { it.resetFrom(win) }
    }

    private fun commitScratchAsBaseline(windowCount: Int) {
        for (i in windowCount until scratchBaseline.size) {
            scratchBaseline[i].nodesById.clear()
        }
        val prev = activeBaseline
        activeBaseline = scratchBaseline
        scratchBaseline = prev
        activeBaselineCount = windowCount
    }

    /**
     * Records a dropped frame (e.g. when view traversal exceeded the 4 ms wall-clock budget)
     * and returns the corresponding `LifecycleEvent(FRAMES_DROPPED, droppedCount)` payload.
     */
    fun recordBudgetAbort(droppedDelta: Long = 1L): RecordPayload.LifecycleEvent {
        totalFramesDropped += droppedDelta
        return RecordPayload.LifecycleEvent(
            state = LifecycleState.FRAMES_DROPPED,
            droppedCount = droppedDelta,
        )
    }

    /**
     * Diffs the active bank of [pool] described by [windows] against the stored baseline
     * held directly in [pool]'s committed previous bank, interning strings into [stringTable].
     */
    fun diffActivePool(
        pool: NodePool,
        windows: List<CapturedWindowMeta>,
        stringTable: StringTableBuilder,
        budgetNs: Long = maxWalkBudgetNs,
        startNs: Long = nanoClock(),
    ): FrameDiffResult {
        val emitKeyframe = shouldEmitKeyframe(windows, pool)

        if (emitKeyframe) {
            val snapshots = ArrayList<WindowSnapshot>(windows.size)
            val maskRegions = ArrayList<RecordPayload.MaskRegion>()
            var visited = 0

            for (wIdx in windows.indices) {
                val win = windows[wIdx]
                val nextWin = acquireScratchWindow(wIdx, win)
                if (win.isSecure) {
                    snapshots.add(WindowSnapshot(win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, emptyList()))
                    continue
                }
                val wireNodes = ArrayList<WireframeNode>(win.nodeCount)
                val boxes = ArrayList<MaskBox>()
                val baseMap = nextWin.nodesById

                for (i in 0 until win.nodeCount) {
                    visited++
                    if ((visited and 15) == 0 && (nanoClock() - startNs) >= budgetNs) {
                        val elapsed = nanoClock() - startNs
                        pool.abortFrame()
                        return FrameDiffResult.BudgetExceeded(recordBudgetAbort(1L), elapsed)
                    }
                    val slot = pool.activeNodeAt(win.nodeStart + i)
                    val node = slot.toWireframeNode(stringTable)
                    wireNodes.add(node)
                    if (node.masked) {
                        boxes.add(MaskBox(node.x, node.y, node.w, node.h, node.maskReason ?: MaskReason.EXPLICIT_MASK))
                    }
                    // Hold direct reference to pooled slot (untouched after commitFrame() flips banks)
                    baseMap[slot.nodeId] = slot
                }

                snapshots.add(WindowSnapshot(win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, wireNodes))
                if (boxes.isNotEmpty()) {
                    maskRegions.add(RecordPayload.MaskRegion(win.winId, boxes))
                }
            }

            commitScratchAsBaseline(windows.size)
            framesSinceKeyframe = 0
            forceNextKeyframe = false
            pool.commitFrame()
            return FrameDiffResult.KeyframeEmitted(RecordPayload.Keyframe(snapshots), maskRegions)
        }

        // Compute per-window deltas directly against pooled slots in the committed previous bank
        val deltas = ArrayList<RecordPayload.DeltaFrame>()
        val maskRegions = ArrayList<RecordPayload.MaskRegion>()
        var visited = 0
        var totalPrevNodes = 0
        var totalChurn = 0

        for (wIdx in windows.indices) {
            val win = windows[wIdx]
            val prevWin = activeBaseline[wIdx]
            val nextWin = acquireScratchWindow(wIdx, win)
            if (win.isSecure) {
                continue
            }

            val prevMap = prevWin.nodesById
            totalPrevNodes += prevMap.size
            val currMap = nextWin.nodesById
            val addedNodes = ArrayList<WireframeNode>()
            val updatedNodes = ArrayList<NodeUpdate>()
            val boxes = ArrayList<MaskBox>()

            for (i in 0 until win.nodeCount) {
                visited++
                if ((visited and 15) == 0 && (nanoClock() - startNs) >= budgetNs) {
                    val elapsed = nanoClock() - startNs
                    pool.abortFrame()
                    return FrameDiffResult.BudgetExceeded(recordBudgetAbort(1L), elapsed)
                }
                val slot = pool.activeNodeAt(win.nodeStart + i)
                currMap[slot.nodeId] = slot

                if (slot.masked) {
                    boxes.add(MaskBox(slot.x, slot.y, slot.w, slot.h, if (slot.hasMaskReason) slot.maskReason else MaskReason.EXPLICIT_MASK))
                }

                val prev = prevMap[slot.nodeId]
                if (prev == null) {
                    addedNodes.add(slot.toWireframeNode(stringTable))
                } else if (!slot.contentEquals(prev)) {
                    val upd = computeNodeUpdate(prev, slot, stringTable)
                    if (upd != null) {
                        updatedNodes.add(upd)
                    }
                }
            }

            val removedIds = ArrayList<Long>()
            for (prevId in prevMap.keys) {
                if (!currMap.containsKey(prevId)) {
                    removedIds.add(prevId)
                }
            }

            totalChurn += removedIds.size + addedNodes.size + updatedNodes.size
            if (removedIds.isNotEmpty() || addedNodes.isNotEmpty() || updatedNodes.isNotEmpty()) {
                deltas.add(RecordPayload.DeltaFrame(win.winId, removedIds, addedNodes, updatedNodes))
                if (boxes.isNotEmpty()) {
                    maskRegions.add(RecordPayload.MaskRegion(win.winId, boxes))
                }
            }
        }

        if (deltas.isEmpty()) {
            // Abort the active bank so the committed baseline bank is NOT rotated and overwritten!
            pool.abortFrame()
            return FrameDiffResult.NoChange
        }

        // If churn >= 50% of previous nodes (and previous tree had >= 4 nodes), promote to Keyframe
        if (totalPrevNodes >= 4 && totalChurn * 2 >= totalPrevNodes) {
            forceNextKeyframe = true
            return diffActivePool(pool, windows, stringTable, budgetNs, startNs)
        }

        commitScratchAsBaseline(windows.size)
        framesSinceKeyframe++
        pool.commitFrame()
        return FrameDiffResult.DeltaEmitted(deltas, maskRegions)
    }

    private fun shouldEmitKeyframe(windows: List<CapturedWindowMeta>, pool: NodePool): Boolean {
        if (forceNextKeyframe || activeBaselineCount == 0 || !pool.hasPreviousFrame || framesSinceKeyframe >= keyframeInterval) {
            return true
        }
        if (windows.size != activeBaselineCount) return true
        for (i in windows.indices) {
            val w = windows[i]
            val p = activeBaseline[i]
            if (w.winId != p.winId ||
                w.winFlags != p.winFlags ||
                w.x != p.x ||
                w.y != p.y ||
                w.w != p.w ||
                w.h != p.h ||
                w.dimAlpha != p.dimAlpha
            ) {
                return true
            }
        }
        return false
    }

    private fun computeNodeUpdate(
        prev: PooledNode,
        curr: PooledNode,
        stringTable: StringTableBuilder,
    ): NodeUpdate? {
        val prevFlags = prev.flagsU16()
        val currFlags = curr.flagsU16()
        val flagsChanged = prevFlags != currFlags

        val parentChanged = if (prev.parentId != curr.parentId) curr.parentId else null
        val kindChanged = if (prev.kind != curr.kind) curr.kind else null
        val posChanged = if (prev.x != curr.x || prev.y != curr.y) IntPair(curr.x, curr.y) else null
        val sizeChanged = if (prev.w != curr.w || prev.h != curr.h) LongPair(curr.w, curr.h) else null

        val bgChanged = if (curr.hasBg && (!prev.hasBg || prev.bgRgba != curr.bgRgba)) curr.bgRgba else null
        val fgChanged = if (curr.hasFg && (!prev.hasFg || prev.fgRgba != curr.fgRgba)) curr.fgRgba else null
        val borderChanged = if (curr.hasBorder && (!prev.hasBorder || prev.borderRgba != curr.borderRgba || prev.borderWidthDp != curr.borderWidthDp)) {
            NodeBorder(curr.borderRgba, curr.borderWidthDp.coerceIn(0, 255))
        } else null
        val radiusChanged = if (curr.hasRadius && (!prev.hasRadius || prev.radiusDp != curr.radiusDp)) {
            curr.radiusDp.coerceIn(0, 255)
        } else null
        val opacityChanged = if (curr.hasOpacity && (!prev.hasOpacity || prev.opacity != curr.opacity)) {
            curr.opacity.coerceIn(0, 255)
        } else null

        val currHasText = curr.hasText && !curr.masked && curr.textValue != null
        val prevHasText = prev.hasText && !prev.masked && prev.textValue != null
        val textChanged = if (currHasText && (!prevHasText || prev.textValue != curr.textValue || prev.textFontSp != curr.textFontSp || prev.textStyle != curr.textStyle)) {
            NodeText(stringTable.intern(curr.textValue!!), curr.textFontSp.coerceIn(0, 255), curr.textStyle and 0xFF)
        } else null

        val scrollChanged = if (curr.hasScroll && (!prev.hasScroll || prev.scrollX != curr.scrollX || prev.scrollY != curr.scrollY)) {
            NodeScroll(curr.scrollX, curr.scrollY)
        } else null

        val currHasTestId = curr.hasTestId && curr.testIdValue != null
        val prevHasTestId = prev.hasTestId && prev.testIdValue != null
        val testIdChanged = if (currHasTestId && (!prevHasTestId || prev.testIdValue != curr.testIdValue)) {
            stringTable.intern(curr.testIdValue!!)
        } else null

        val maskReasonChanged = if (curr.hasMaskReason && (!prev.hasMaskReason || prev.maskReason != curr.maskReason)) {
            curr.maskReason
        } else null

        val upd = NodeUpdate(
            nodeId = curr.nodeId,
            parentId = parentChanged,
            kind = kindChanged,
            flags = if (flagsChanged) currFlags else null,
            pos = posChanged,
            size = sizeChanged,
            bgRgba = bgChanged,
            fgRgba = fgChanged,
            border = borderChanged,
            radiusDp = radiusChanged,
            opacity = opacityChanged,
            text = textChanged,
            scroll = scrollChanged,
            testIdSid = testIdChanged,
            maskReason = maskReasonChanged,
        )

        return if (upd.changedMask() == 0) null else upd
    }
}
