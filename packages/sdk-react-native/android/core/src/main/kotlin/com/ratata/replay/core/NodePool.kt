package com.ratata.replay.core

/**
 * Mutable, reusable node slot allocated once inside [NodePool] to eliminate per-frame
 * heap churn during Android view traversal and wireframe tree diffing.
 */
class PooledNode {
    var nodeId: Long = 0L
    var parentId: Long = 0L
    var kind: NodeKind = NodeKind.CONTAINER
    var visible: Boolean = true
    var masked: Boolean = false
    var clipped: Boolean = false
    var clickable: Boolean = false
    var focused: Boolean = false
    var checked: Boolean = false
    var disabled: Boolean = false
    var x: Int = 0
    var y: Int = 0
    var w: Long = 0L
    var h: Long = 0L

    var hasBg: Boolean = false
    var bgRgba: Long = 0L

    var hasFg: Boolean = false
    var fgRgba: Long = 0L

    var hasBorder: Boolean = false
    var borderRgba: Long = 0L
    var borderWidthDp: Int = 0

    var hasRadius: Boolean = false
    var radiusDp: Int = 0

    var hasOpacity: Boolean = false
    var opacity: Int = 255

    var hasText: Boolean = false
    var textValue: String? = null
    var textFontSp: Int = 0
    var textStyle: Int = 0

    var hasScroll: Boolean = false
    var scrollX: Int = 0
    var scrollY: Int = 0

    var hasTestId: Boolean = false
    var testIdValue: String? = null

    var hasMaskReason: Boolean = false
    var maskReason: MaskReason = MaskReason.UNSPECIFIED

    fun reset() {
        nodeId = 0L
        parentId = 0L
        kind = NodeKind.CONTAINER
        visible = true
        masked = false
        clipped = false
        clickable = false
        focused = false
        checked = false
        disabled = false
        x = 0
        y = 0
        w = 0L
        h = 0L
        hasBg = false
        bgRgba = 0L
        hasFg = false
        fgRgba = 0L
        hasBorder = false
        borderRgba = 0L
        borderWidthDp = 0
        hasRadius = false
        radiusDp = 0
        hasOpacity = false
        opacity = 255
        hasText = false
        textValue = null
        textFontSp = 0
        textStyle = 0
        hasScroll = false
        scrollX = 0
        scrollY = 0
        hasTestId = false
        testIdValue = null
        hasMaskReason = false
        maskReason = MaskReason.UNSPECIFIED
    }

    fun flagsU16(): Int {
        var f = 0
        if (visible) f = f or RtrpConstants.NODE_FLAG_VISIBLE
        if (masked) f = f or RtrpConstants.NODE_FLAG_MASKED
        if (clipped) f = f or RtrpConstants.NODE_FLAG_CLIPPED
        if (clickable) f = f or RtrpConstants.NODE_FLAG_CLICKABLE
        if (hasBg) f = f or RtrpConstants.NODE_FLAG_HAS_BG
        if (hasFg) f = f or RtrpConstants.NODE_FLAG_HAS_FG
        if (hasBorder) f = f or RtrpConstants.NODE_FLAG_HAS_BORDER
        if (hasRadius) f = f or RtrpConstants.NODE_FLAG_HAS_RADIUS
        if (hasOpacity) f = f or RtrpConstants.NODE_FLAG_OPACITY_LT_1
        if (hasText && !masked && textValue != null) f = f or RtrpConstants.NODE_FLAG_HAS_TEXT
        if (hasScroll) f = f or RtrpConstants.NODE_FLAG_HAS_SCROLL
        if (hasTestId && testIdValue != null) f = f or RtrpConstants.NODE_FLAG_HAS_TEST_ID
        if (hasMaskReason) f = f or RtrpConstants.NODE_FLAG_HAS_MASK_REASON
        if (focused) f = f or RtrpConstants.NODE_FLAG_FOCUSED
        if (checked) f = f or RtrpConstants.NODE_FLAG_CHECKED
        if (disabled) f = f or RtrpConstants.NODE_FLAG_DISABLED
        return f
    }

    /** Enforces hard privacy invariant before materializing a [WireframeNode]. */
    fun toWireframeNode(stringTable: StringTableBuilder): WireframeNode {
        val emitText = hasText && !masked && textValue != null
        val nodeText = if (emitText) {
            val sid = stringTable.intern(textValue!!)
            NodeText(sid, textFontSp.coerceIn(0, 255), textStyle and 0xFF)
        } else {
            null
        }
        val testSid = if (hasTestId && testIdValue != null) {
            stringTable.intern(testIdValue!!)
        } else {
            null
        }
        return WireframeNode(
            nodeId = nodeId,
            parentId = parentId,
            kind = kind,
            visible = visible,
            masked = masked,
            clipped = clipped,
            clickable = clickable,
            focused = focused,
            checked = checked,
            disabled = disabled,
            x = x,
            y = y,
            w = w,
            h = h,
            bgRgba = if (hasBg) bgRgba else null,
            fgRgba = if (hasFg) fgRgba else null,
            border = if (hasBorder) NodeBorder(borderRgba, borderWidthDp.coerceIn(0, 255)) else null,
            radiusDp = if (hasRadius) radiusDp.coerceIn(0, 255) else null,
            opacity = if (hasOpacity) opacity.coerceIn(0, 255) else null,
            text = nodeText,
            scroll = if (hasScroll) NodeScroll(scrollX, scrollY) else null,
            testIdSid = testSid,
            maskReason = if (hasMaskReason) maskReason else null,
        )
    }

    fun copyFrom(other: PooledNode) {
        nodeId = other.nodeId
        parentId = other.parentId
        kind = other.kind
        visible = other.visible
        masked = other.masked
        clipped = other.clipped
        clickable = other.clickable
        focused = other.focused
        checked = other.checked
        disabled = other.disabled
        x = other.x
        y = other.y
        w = other.w
        h = other.h
        hasBg = other.hasBg
        bgRgba = other.bgRgba
        hasFg = other.hasFg
        fgRgba = other.fgRgba
        hasBorder = other.hasBorder
        borderRgba = other.borderRgba
        borderWidthDp = other.borderWidthDp
        hasRadius = other.hasRadius
        radiusDp = other.radiusDp
        hasOpacity = other.hasOpacity
        opacity = other.opacity
        hasText = other.hasText
        textValue = other.textValue
        textFontSp = other.textFontSp
        textStyle = other.textStyle
        hasScroll = other.hasScroll
        scrollX = other.scrollX
        scrollY = other.scrollY
        hasTestId = other.hasTestId
        testIdValue = other.testIdValue
        hasMaskReason = other.hasMaskReason
        maskReason = other.maskReason
    }

    fun contentEquals(other: PooledNode): Boolean {
        if (nodeId != other.nodeId ||
            parentId != other.parentId ||
            kind != other.kind ||
            flagsU16() != other.flagsU16() ||
            x != other.x ||
            y != other.y ||
            w != other.w ||
            h != other.h
        ) {
            return false
        }
        if (hasBg && bgRgba != other.bgRgba) return false
        if (hasFg && fgRgba != other.fgRgba) return false
        if (hasBorder && (borderRgba != other.borderRgba || borderWidthDp != other.borderWidthDp)) return false
        if (hasRadius && radiusDp != other.radiusDp) return false
        if (hasOpacity && opacity != other.opacity) return false
        if (hasText && !masked && textValue != null) {
            if (textValue != other.textValue || textFontSp != other.textFontSp || textStyle != other.textStyle) {
                return false
            }
        }
        if (hasScroll && (scrollX != other.scrollX || scrollY != other.scrollY)) return false
        if (hasTestId && testIdValue != null && testIdValue != other.testIdValue) return false
        if (hasMaskReason && maskReason != other.maskReason) return false
        return true
    }
}

/**
 * Pre-allocated double-buffered `NodePool` (`2 × capacity` slots, default `2 × 512`).
 * Alternates banks between capture frames for zero steady-state GC allocation.
 */
class NodePool(
    val capacity: Int = DEFAULT_CAPACITY,
) {
    companion object {
        const val DEFAULT_CAPACITY: Int = 512
        const val LOW_RAM_CAPACITY: Int = 256
    }

    private val banks: Array<Array<PooledNode>> = Array(2) {
        Array(capacity) { PooledNode() }
    }
    private val counts: IntArray = IntArray(2)
    private var writeBank: Int = 0
    private var hasPrevious: Boolean = false
    private var frameLimit: Int = capacity

    val activeBankIndex: Int get() = writeBank
    val previousBankIndex: Int get() = 1 - writeBank
    val activeCount: Int get() = counts[writeBank]
    val previousCount: Int get() = if (hasPrevious) counts[1 - writeBank] else 0
    val hasPreviousFrame: Boolean get() = hasPrevious

    /** Begins writing a new frame into the active bank with an effective node cap. */
    fun beginFrame(maxNodes: Int = capacity) {
        frameLimit = maxNodes.coerceIn(0, capacity)
        counts[writeBank] = 0
    }

    /** Acquires the next pre-allocated [PooledNode] slot in the active bank, or `null` if capped. */
    fun acquireSlot(): PooledNode? {
        val idx = counts[writeBank]
        if (idx >= frameLimit) return null
        val slot = banks[writeBank][idx]
        slot.reset()
        counts[writeBank] = idx + 1
        return slot
    }

    /** Releases the last acquired slot (for example when discarding an empty invisible branch). */
    fun releaseLastSlot() {
        val idx = counts[writeBank]
        if (idx > 0) {
            counts[writeBank] = idx - 1
            banks[writeBank][idx - 1].reset()
        }
    }

    /** Rolls back the active bank to [newCount] slots, resetting any discarded slots in place. */
    fun truncateTo(newCount: Int) {
        val current = counts[writeBank]
        val target = newCount.coerceIn(0, current)
        val arr = banks[writeBank]
        for (i in target until current) {
            arr[i].reset()
        }
        counts[writeBank] = target
    }

    fun activeNodeAt(index: Int): PooledNode = banks[writeBank][index]

    fun previousNodeAt(index: Int): PooledNode = banks[1 - writeBank][index]

    /** Commits the active bank as the new baseline and swaps to the alternate bank. */
    fun commitFrame() {
        hasPrevious = true
        writeBank = 1 - writeBank
        counts[writeBank] = 0
    }

    /** Discards the in-progress frame without disturbing the previous baseline. */
    fun abortFrame() {
        counts[writeBank] = 0
    }

    /** Resets both banks (e.g., on session/window switch or memory trim). */
    fun clearAll() {
        for (b in 0..1) {
            val arr = banks[b]
            for (i in 0 until counts[b]) {
                arr[i].reset()
            }
            counts[b] = 0
        }
        writeBank = 0
        hasPrevious = false
    }
}
