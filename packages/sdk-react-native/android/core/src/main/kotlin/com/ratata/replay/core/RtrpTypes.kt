package com.ratata.replay.core

/**
 * Wire protocol constants, enums, and immutable AST data types for `RTRP` v1.
 * Bit-for-bit aligned with `docs/protocol.md` §4, `crates/ratata-core/src/rtrp.rs`,
 * and `packages/replay-protocol/src/types.ts`.
 */
object RtrpConstants {
    val RTRP_MAGIC: ByteArray = byteArrayOf(0x52, 0x54, 0x52, 0x50) // "RTRP"
    const val RTRP_VERSION: Int = 1
    const val RTRP_PREFIX_LEN: Int = 6
    const val RTRP_HEADER_LEN_FIELD_SIZE: Int = 2
    const val RTRP_MIN_HEADER_LEN: Int = 69
    const val RTRP_MIN_CHUNK_LEN: Int = 77
    const val RTRP_CRC32_LEN: Int = 4

    const val MAX_UNCOMPRESSED_LEN: Int = 2_097_152 // 2 MiB
    const val MAX_COMPRESSED_LEN: Int = 524_288 // 512 KiB
    const val MAX_DECOMPRESS_INITIAL_CAP: Int = 65_536 // 64 KiB
    const val MAX_SDK_VER_LEN: Int = 32
    const val MAX_VARINT_LEN: Int = 10
    const val ZSTD_WINDOW_LOG_MAX: Int = 22
    const val ZSTD_WINDOW_SIZE_MAX: Long = 4_194_304L // 4 MiB

    const val MAX_RECORDS_PER_CHUNK: Int = 65_536
    const val MAX_WINDOWS_PER_KEYFRAME: Int = 64
    const val MAX_NODES_PER_WINDOW: Int = 4_096
    const val MAX_MASK_REGIONS_PER_RECORD: Int = 1_024
    const val MAX_TILES_PER_FRAME: Int = 256
    const val MAX_STRINGS_PER_APPEND: Int = 4_096
    const val MAX_STRING_BYTE_LEN: Int = 4_096

    const val ZERO_UUID: String = "00000000-0000-0000-0000-000000000000"
    const val DEFAULT_SDK_VER: String = "rn-android-0.1.0"

    // WireframeNode.flags (u16 LE)
    const val NODE_FLAG_VISIBLE: Int = 0x0001
    const val NODE_FLAG_MASKED: Int = 0x0002
    const val NODE_FLAG_CLIPPED: Int = 0x0004
    const val NODE_FLAG_CLICKABLE: Int = 0x0008
    const val NODE_FLAG_HAS_BG: Int = 0x0010
    const val NODE_FLAG_HAS_FG: Int = 0x0020
    const val NODE_FLAG_HAS_BORDER: Int = 0x0040
    const val NODE_FLAG_HAS_RADIUS: Int = 0x0080
    const val NODE_FLAG_OPACITY_LT_1: Int = 0x0100
    const val NODE_FLAG_HAS_TEXT: Int = 0x0200
    const val NODE_FLAG_HAS_SCROLL: Int = 0x0400
    const val NODE_FLAG_HAS_TEST_ID: Int = 0x0800
    const val NODE_FLAG_HAS_MASK_REASON: Int = 0x1000
    const val NODE_FLAG_FOCUSED: Int = 0x2000
    const val NODE_FLAG_CHECKED: Int = 0x4000
    const val NODE_FLAG_DISABLED: Int = 0x8000

    // WindowSnapshot.win_flags (u8)
    const val WIN_FLAG_DIALOG: Int = 0x01
    const val WIN_FLAG_SECURE: Int = 0x02
    const val WIN_FLAG_HAS_DIM_BACKDROP: Int = 0x04
    const val WIN_FLAG_FOCUSED: Int = 0x08

    // SessionMeta device_flags (u8)
    const val DEVICE_FLAG_LOW_RAM: Int = 0x01
    const val DEVICE_FLAG_POWER_SAVE: Int = 0x02
    const val DEVICE_FLAG_THERMAL_THROTTLED: Int = 0x04

    // SessionMeta mask_policy (u8)
    const val MASK_POLICY_ALL_TEXT_INPUTS: Int = 0x01
    const val MASK_POLICY_ALL_TEXT: Int = 0x02
    const val MASK_POLICY_ALL_IMAGES: Int = 0x04
    const val MASK_POLICY_PII_SCRUBBER: Int = 0x08

    // DeltaFrame NodeUpdate.changed_mask (u16 LE)
    const val CHG_PARENT: Int = 0x0001
    const val CHG_KIND: Int = 0x0002
    const val CHG_FLAGS: Int = 0x0004
    const val CHG_POS: Int = 0x0008
    const val CHG_SIZE: Int = 0x0010
    const val CHG_BG: Int = 0x0020
    const val CHG_FG: Int = 0x0040
    const val CHG_BORDER: Int = 0x0080
    const val CHG_RADIUS: Int = 0x0100
    const val CHG_OPACITY: Int = 0x0200
    const val CHG_TEXT: Int = 0x0400
    const val CHG_SCROLL: Int = 0x0800
    const val CHG_TEST_ID: Int = 0x1000
    const val CHG_MASK_REASON: Int = 0x2000
    const val CHG_RESERVED_MASK: Int = 0xC000

    // Record type tags (u8)
    const val RECORD_SESSION_META: Int = 0x00
    const val RECORD_KEYFRAME: Int = 0x01
    const val RECORD_DELTA_FRAME: Int = 0x02
    const val RECORD_TOUCH_EVENT: Int = 0x03
    const val RECORD_SCROLL_EVENT: Int = 0x04
    const val RECORD_NAVIGATION_EVENT: Int = 0x05
    const val RECORD_VIEWPORT_EVENT: Int = 0x06
    const val RECORD_MASK_REGION: Int = 0x07
    const val RECORD_DIRTY_TILE_FRAME: Int = 0x08
    const val RECORD_LIFECYCLE_EVENT: Int = 0x09
    const val RECORD_CUSTOM_MARKER: Int = 0x0A
    const val RECORD_STRING_TABLE_APPEND: Int = 0x0F

    // Text style bits
    const val TEXT_ALIGN_START: Int = 0
    const val TEXT_ALIGN_CENTER: Int = 1
    const val TEXT_ALIGN_END: Int = 2
    const val TEXT_ALIGN_JUSTIFY: Int = 3
    const val TEXT_STYLE_BOLD: Int = 0x04
    const val TEXT_STYLE_ITALIC: Int = 0x08
    const val TEXT_STYLE_UNDERLINE: Int = 0x10
    const val TEXT_STYLE_STRIKETHROUGH: Int = 0x20

    fun isKnownRecordType(recordType: Int): Boolean =
        (recordType in RECORD_SESSION_META..RECORD_CUSTOM_MARKER) || recordType == RECORD_STRING_TABLE_APPEND
}

/** Converts Android `ColorInt` (`0xAARRGGBB`) to RTRP unsigned `rgba` (`0xRRGGBBAA`). */
fun argbToRgba(argb: Int): Long = (((argb shl 8) or (argb ushr 24)).toLong()) and 0xFFFF_FFFFL

/** Converts RTRP unsigned `rgba` (`0xRRGGBBAA`) to Android `ColorInt` (`0xAARRGGBB`). */
fun rgbaToArgb(rgba: Long): Int {
    val v = rgba.toInt()
    return (v ushr 8) or (v shl 24)
}

object RtrpHex {
    private val HEX_CHARS = "0123456789abcdef".toCharArray()

    fun bytesToHex(bytes: ByteArray, start: Int = 0, end: Int = bytes.size): String {
        val len = end - start
        val chars = CharArray(len * 2)
        var j = 0
        for (i in start until end) {
            val b = bytes[i].toInt() and 0xFF
            chars[j++] = HEX_CHARS[b ushr 4]
            chars[j++] = HEX_CHARS[b and 0x0F]
        }
        return String(chars)
    }

    fun hexToBytes(hex: String): ByteArray {
        if (hex.length % 2 != 0) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "invalid hex length")
        }
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            val hi = hexDigit(hex[i * 2])
            val lo = hexDigit(hex[i * 2 + 1])
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    private fun hexDigit(c: Char): Int = when (c) {
        in '0'..'9' -> c - '0'
        in 'a'..'f' -> c - 'a' + 10
        in 'A'..'F' -> c - 'A' + 10
        else -> throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "invalid hex character: $c")
    }

    fun bytesToUuid(bytes: ByteArray, offset: Int = 0): String {
        if (offset < 0 || offset + 16 > bytes.size) {
            throw RtrpException(RtrpErrorCode.UNEXPECTED_EOF, "not enough bytes for UUID")
        }
        val hex = bytesToHex(bytes, offset, offset + 16)
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20, 32)}"
    }

    fun uuidToBytes(uuid: String): ByteArray {
        if (uuid.length != 36 || uuid[8] != '-' || uuid[13] != '-' || uuid[18] != '-' || uuid[23] != '-') {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "invalid UUID format: $uuid")
        }
        val compact = buildString(32) {
            append(uuid, 0, 8)
            append(uuid, 9, 13)
            append(uuid, 14, 18)
            append(uuid, 19, 23)
            append(uuid, 24, 36)
        }
        return hexToBytes(compact)
    }

    fun isValidUuid(uuid: String): Boolean {
        if (uuid.length != 36 || uuid[8] != '-' || uuid[13] != '-' || uuid[18] != '-' || uuid[23] != '-') {
            return false
        }
        for (i in uuid.indices) {
            if (i == 8 || i == 13 || i == 18 || i == 23) continue
            val c = uuid[i]
            val ok = (c in '0'..'9') || (c in 'a'..'f') || (c in 'A'..'F')
            if (!ok) return false
        }
        return true
    }
}

enum class Compression(val wireValue: Int, val wireName: String) {
    NONE(0, "none"),
    ZSTD(1, "zstd"),
    DEFLATE_RAW(2, "deflate_raw"),
    GZIP(3, "gzip");

    companion object {
        fun fromWire(v: Int): Compression = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid compression: $v")

        fun fromWireName(name: String): Compression = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid compression name: $name")
    }
}

enum class CaptureMode(val wireValue: Int, val wireName: String) {
    MOBILE_WIREFRAME(0, "mobile_wireframe"),
    MOBILE_WIREFRAME_TILES(1, "mobile_wireframe_tiles"),
    WEB_RRWEB_NDJSON(2, "web_rrweb_ndjson");

    companion object {
        fun fromWire(v: Int): CaptureMode = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_CAPTURE_MODE, "invalid capture mode: $v")

        fun fromWireName(name: String): CaptureMode = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_CAPTURE_MODE, "invalid capture mode name: $name")
    }
}

enum class Platform(val wireValue: Int, val wireName: String) {
    ANDROID(1, "android"),
    IOS(2, "ios"),
    WEB(3, "web"),
    RN_ANDROID(4, "rn_android"),
    RN_IOS(5, "rn_ios");

    companion object {
        fun fromWire(v: Int): Platform = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_PLATFORM, "invalid platform code: $v")

        fun fromWireName(name: String): Platform = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_PLATFORM, "invalid platform name: $name")
    }
}

enum class Orientation(val wireValue: Int, val wireName: String) {
    PORTRAIT(0, "portrait"),
    LANDSCAPE_LEFT(1, "landscape_left"),
    PORTRAIT_UPSIDE_DOWN(2, "portrait_upside_down"),
    LANDSCAPE_RIGHT(3, "landscape_right");

    companion object {
        fun fromWire(v: Int): Orientation = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ORIENTATION, "invalid orientation code: $v")

        fun fromWireName(name: String): Orientation = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ORIENTATION, "invalid orientation name: $name")
    }
}

enum class KnownNodeKind(val wireValue: Int, val wireName: String) {
    CONTAINER(0, "container"),
    TEXT(1, "text"),
    INPUT(2, "input"),
    BUTTON(3, "button"),
    IMAGE(4, "image"),
    SCROLL(5, "scroll"),
    SWITCH(6, "switch"),
    CHECK_RADIO(7, "check_radio"),
    SLIDER(8, "slider"),
    WEB_VIEW(9, "web_view"),
    MODAL(10, "modal"),
    NAV_BAR(11, "nav_bar"),
    ICON(12, "icon"),
    MASKED(13, "masked"),
    MEDIA_SURFACE(14, "media_surface"),
    LIST_ITEM(15, "list_item");

    companion object {
        private val byWire = entries.associateBy { it.wireValue }
        private val byName = entries.associateBy { it.wireName }
        fun fromWire(v: Int): KnownNodeKind? = byWire[v]
        fun fromName(name: String): KnownNodeKind? = byName[name]
    }
}

/**
 * Forward-compatible NodeKind supporting known kinds `0..15` and `unknown_<N>` (`16..255`).
 */
@JvmInline
value class NodeKind(val wireValue: Int) {
    val wireName: String
        get() = KnownNodeKind.fromWire(wireValue)?.wireName ?: "unknown_$wireValue"

    companion object {
        val CONTAINER = NodeKind(0)
        val TEXT = NodeKind(1)
        val INPUT = NodeKind(2)
        val BUTTON = NodeKind(3)
        val IMAGE = NodeKind(4)
        val SCROLL = NodeKind(5)
        val SWITCH = NodeKind(6)
        val CHECK_RADIO = NodeKind(7)
        val SLIDER = NodeKind(8)
        val WEB_VIEW = NodeKind(9)
        val MODAL = NodeKind(10)
        val NAV_BAR = NodeKind(11)
        val ICON = NodeKind(12)
        val MASKED = NodeKind(13)
        val MEDIA_SURFACE = NodeKind(14)
        val LIST_ITEM = NodeKind(15)

        private val UNKNOWN_RE = Regex("^unknown_(0|[1-9]\\d*)$")

        fun fromWire(v: Int): NodeKind {
            if (v !in 0..255) {
                throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "node kind out of u8 range: $v")
            }
            return NodeKind(v)
        }

        fun fromWireName(name: String): NodeKind {
            KnownNodeKind.fromName(name)?.let { return NodeKind(it.wireValue) }
            val m = UNKNOWN_RE.matchEntire(name)
            if (m != null) {
                val n = m.groupValues[1].toIntOrNull()
                if (n != null && n in 0..255) return NodeKind(n)
            }
            throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid node_kind: $name")
        }
    }
}

enum class KnownMaskReason(val wireValue: Int, val wireName: String) {
    UNSPECIFIED(0, "unspecified"),
    PASSWORD_INPUT(1, "password_input"),
    SENSITIVE_INPUT(2, "sensitive_input"),
    TEXT_INPUT_DEFAULT(3, "text_input_default"),
    EXPLICIT_MASK(4, "explicit_mask"),
    FLAG_SECURE(5, "flag_secure"),
    WEB_VIEW_OR_MEDIA(6, "web_view_or_media"),
    ALL_TEXT_POLICY(7, "all_text_policy"),
    ALL_IMAGES_POLICY(8, "all_images_policy"),
    PII_SCRUBBER(9, "pii_scrubber"),
    FAIL_CLOSED_ERROR(10, "fail_closed_error");

    companion object {
        private val byWire = entries.associateBy { it.wireValue }
        private val byName = entries.associateBy { it.wireName }
        fun fromWire(v: Int): KnownMaskReason? = byWire[v]
        fun fromName(name: String): KnownMaskReason? = byName[name]
    }
}

/**
 * Forward-compatible MaskReason supporting known reasons `0..10` and `unknown_<N>` (`11..255`).
 */
@JvmInline
value class MaskReason(val wireValue: Int) {
    val wireName: String
        get() = KnownMaskReason.fromWire(wireValue)?.wireName ?: "unknown_$wireValue"

    companion object {
        val UNSPECIFIED = MaskReason(0)
        val PASSWORD_INPUT = MaskReason(1)
        val SENSITIVE_INPUT = MaskReason(2)
        val TEXT_INPUT_DEFAULT = MaskReason(3)
        val EXPLICIT_MASK = MaskReason(4)
        val FLAG_SECURE = MaskReason(5)
        val WEB_VIEW_OR_MEDIA = MaskReason(6)
        val ALL_TEXT_POLICY = MaskReason(7)
        val ALL_IMAGES_POLICY = MaskReason(8)
        val PII_SCRUBBER = MaskReason(9)
        val FAIL_CLOSED_ERROR = MaskReason(10)

        private val UNKNOWN_RE = Regex("^unknown_(0|[1-9]\\d*)$")

        fun fromWire(v: Int): MaskReason {
            if (v !in 0..255) {
                throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "mask_reason out of u8 range: $v")
            }
            return MaskReason(v)
        }

        fun fromWireName(name: String): MaskReason {
            KnownMaskReason.fromName(name)?.let { return MaskReason(it.wireValue) }
            val m = UNKNOWN_RE.matchEntire(name)
            if (m != null) {
                val n = m.groupValues[1].toIntOrNull()
                if (n != null && n in 0..255) return MaskReason(n)
            }
            throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid mask_reason: $name")
        }

        fun fromWireNameOrNull(name: String): MaskReason? {
            KnownMaskReason.fromName(name)?.let { return MaskReason(it.wireValue) }
            val m = UNKNOWN_RE.matchEntire(name) ?: return null
            val n = m.groupValues[1].toIntOrNull() ?: return null
            return if (n in 0..255) MaskReason(n) else null
        }
    }
}

enum class TouchPhase(val wireValue: Int, val wireName: String) {
    DOWN(0, "down"),
    MOVE(1, "move"),
    UP(2, "up"),
    CANCEL(3, "cancel"),
    TAP(4, "tap"),
    LONG_PRESS(5, "long_press"),
    SWIPE(6, "swipe");

    companion object {
        fun fromWire(v: Int): TouchPhase = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid touch_phase: $v")

        fun fromWireName(name: String): TouchPhase = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid touch_phase name: $name")
    }
}

enum class SwipeDirection(val wireValue: Int, val wireName: String) {
    UP(0, "up"),
    DOWN(1, "down"),
    LEFT(2, "left"),
    RIGHT(3, "right");

    companion object {
        fun fromWire(v: Int): SwipeDirection = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid swipe_direction: $v")

        fun fromWireName(name: String): SwipeDirection = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid swipe_direction name: $name")
    }
}

enum class NavType(val wireValue: Int, val wireName: String) {
    PUSH(0, "push"),
    POP(1, "pop"),
    REPLACE(2, "replace"),
    TAB(3, "tab"),
    MODAL(4, "modal"),
    DEEP_LINK(5, "deep_link");

    companion object {
        fun fromWire(v: Int): NavType = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid nav_type: $v")

        fun fromWireName(name: String): NavType = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid nav_type name: $name")

        fun fromWireNameOrDefault(name: String, default: NavType = PUSH): NavType =
            entries.firstOrNull { it.wireName == name } ?: default
    }
}

enum class TileFormat(val wireValue: Int, val wireName: String) {
    WEBP(1, "webp"),
    PNG(2, "png");

    companion object {
        fun fromWire(v: Int): TileFormat = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid tile_format: $v")

        fun fromWireName(name: String): TileFormat = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid tile_format name: $name")
    }
}

enum class LifecycleState(val wireValue: Int, val wireName: String) {
    FOREGROUND(0, "foreground"),
    BACKGROUND(1, "background"),
    INACTIVE(2, "inactive"),
    LOW_MEMORY_THROTTLE(3, "low_memory_throttle"),
    LOW_BATTERY_THROTTLE(4, "low_battery_throttle"),
    PAUSED(5, "paused"),
    RESUMED(6, "resumed"),
    FRAMES_DROPPED(7, "frames_dropped");

    companion object {
        fun fromWire(v: Int): LifecycleState = entries.firstOrNull { it.wireValue == v }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid lifecycle_state: $v")

        fun fromWireName(name: String): LifecycleState = entries.firstOrNull { it.wireName == name }
            ?: throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid lifecycle_state name: $name")
    }
}

data class NodeBorder(
    val rgba: Long,
    val widthDp: Int,
)

data class NodeText(
    val textSid: Long,
    val fontSp: Int,
    val style: Int,
)

data class NodeScroll(
    val x: Int,
    val y: Int,
)

data class WireframeNode(
    val nodeId: Long,
    val parentId: Long,
    val kind: NodeKind,
    val visible: Boolean = true,
    val masked: Boolean = false,
    val clipped: Boolean = false,
    val clickable: Boolean = false,
    val focused: Boolean = false,
    val checked: Boolean = false,
    val disabled: Boolean = false,
    val x: Int,
    val y: Int,
    val w: Long,
    val h: Long,
    val bgRgba: Long? = null,
    val fgRgba: Long? = null,
    val border: NodeBorder? = null,
    val radiusDp: Int? = null,
    val opacity: Int? = null,
    val text: NodeText? = null,
    val scroll: NodeScroll? = null,
    val testIdSid: Long? = null,
    val maskReason: MaskReason? = null,
) {
    fun flagsU16(): Int {
        var f = 0
        if (visible) f = f or RtrpConstants.NODE_FLAG_VISIBLE
        if (masked) f = f or RtrpConstants.NODE_FLAG_MASKED
        if (clipped) f = f or RtrpConstants.NODE_FLAG_CLIPPED
        if (clickable) f = f or RtrpConstants.NODE_FLAG_CLICKABLE
        if (bgRgba != null) f = f or RtrpConstants.NODE_FLAG_HAS_BG
        if (fgRgba != null) f = f or RtrpConstants.NODE_FLAG_HAS_FG
        if (border != null) f = f or RtrpConstants.NODE_FLAG_HAS_BORDER
        if (radiusDp != null) f = f or RtrpConstants.NODE_FLAG_HAS_RADIUS
        if (opacity != null) f = f or RtrpConstants.NODE_FLAG_OPACITY_LT_1
        if (text != null) f = f or RtrpConstants.NODE_FLAG_HAS_TEXT
        if (scroll != null) f = f or RtrpConstants.NODE_FLAG_HAS_SCROLL
        if (testIdSid != null) f = f or RtrpConstants.NODE_FLAG_HAS_TEST_ID
        if (maskReason != null) f = f or RtrpConstants.NODE_FLAG_HAS_MASK_REASON
        if (focused) f = f or RtrpConstants.NODE_FLAG_FOCUSED
        if (checked) f = f or RtrpConstants.NODE_FLAG_CHECKED
        if (disabled) f = f or RtrpConstants.NODE_FLAG_DISABLED
        return f
    }
}

data class WindowSnapshot(
    val winId: Long,
    val winFlags: Int,
    val x: Int,
    val y: Int,
    val w: Long,
    val h: Long,
    val dimAlpha: Int,
    val nodes: List<WireframeNode>,
)

data class IntPair(val first: Int, val second: Int)
data class LongPair(val first: Long, val second: Long)

data class NodeUpdate(
    val nodeId: Long,
    val parentId: Long? = null,
    val kind: NodeKind? = null,
    val flags: Int? = null,
    val pos: IntPair? = null,
    val size: LongPair? = null,
    val bgRgba: Long? = null,
    val fgRgba: Long? = null,
    val border: NodeBorder? = null,
    val radiusDp: Int? = null,
    val opacity: Int? = null,
    val text: NodeText? = null,
    val scroll: NodeScroll? = null,
    val testIdSid: Long? = null,
    val maskReason: MaskReason? = null,
) {
    fun changedMask(): Int {
        var m = 0
        if (parentId != null) m = m or RtrpConstants.CHG_PARENT
        if (kind != null) m = m or RtrpConstants.CHG_KIND
        if (flags != null) m = m or RtrpConstants.CHG_FLAGS
        if (pos != null) m = m or RtrpConstants.CHG_POS
        if (size != null) m = m or RtrpConstants.CHG_SIZE
        if (bgRgba != null) m = m or RtrpConstants.CHG_BG
        if (fgRgba != null) m = m or RtrpConstants.CHG_FG
        if (border != null) m = m or RtrpConstants.CHG_BORDER
        if (radiusDp != null) m = m or RtrpConstants.CHG_RADIUS
        if (opacity != null) m = m or RtrpConstants.CHG_OPACITY
        if (text != null) m = m or RtrpConstants.CHG_TEXT
        if (scroll != null) m = m or RtrpConstants.CHG_SCROLL
        if (testIdSid != null) m = m or RtrpConstants.CHG_TEST_ID
        if (maskReason != null) m = m or RtrpConstants.CHG_MASK_REASON
        return m
    }
}

data class SwipeDetails(
    val endXDp: Int,
    val endYDp: Int,
    val direction: SwipeDirection,
)

data class MaskBox(
    val x: Int,
    val y: Int,
    val w: Long,
    val h: Long,
    val reason: MaskReason,
)

data class DirtyTile(
    val x: Int,
    val y: Int,
    val w: Int,
    val h: Int,
    val data: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DirtyTile) return false
        return x == other.x && y == other.y && w == other.w && h == other.h && data.contentEquals(other.data)
    }

    override fun hashCode(): Int {
        var result = x
        result = 31 * result + y
        result = 31 * result + w
        result = 31 * result + h
        result = 31 * result + data.contentHashCode()
        return result
    }
}

sealed class RecordPayload {
    abstract val recordType: Int

    data class SessionMeta(
        val osVerSid: Long,
        val deviceModelSid: Long,
        val appVerSid: Long,
        val totalRamMb: Long,
        val deviceFlags: Int,
        val maskPolicy: Int,
        val clockSkewHintMs: Long,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_SESSION_META
    }

    data class Keyframe(
        val windows: List<WindowSnapshot>,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_KEYFRAME
    }

    data class DeltaFrame(
        val winId: Long,
        val removedIds: List<Long>,
        val addedNodes: List<WireframeNode>,
        val updatedNodes: List<NodeUpdate>,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_DELTA_FRAME
    }

    data class TouchEvent(
        val phase: TouchPhase,
        val pointerId: Int,
        val xDp: Int,
        val yDp: Int,
        val swipe: SwipeDetails? = null,
        val targetNodeId: Long = 0L,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_TOUCH_EVENT
    }

    data class ScrollEvent(
        val nodeId: Long,
        val scrollX: Int,
        val scrollY: Int,
        val viewportH: Long,
        val contentH: Long,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_SCROLL_EVENT
    }

    data class NavigationEvent(
        val routeSid: Long,
        val prevRouteSid: Long,
        val navType: NavType,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_NAVIGATION_EVENT
    }

    data class ViewportEvent(
        val wDp: Int,
        val hDp: Int,
        val orientation: Orientation,
        val kbVisible: Boolean,
        val kbHDp: Int,
        val safeTop: Int,
        val safeBottom: Int,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_VIEWPORT_EVENT
    }

    data class MaskRegion(
        val winId: Long,
        val boxes: List<MaskBox>,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_MASK_REGION
    }

    data class DirtyTileFrame(
        val winId: Long,
        val fmt: TileFormat,
        val scaleX100: Int,
        val tiles: List<DirtyTile>,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_DIRTY_TILE_FRAME
    }

    data class LifecycleEvent(
        val state: LifecycleState,
        val droppedCount: Long,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_LIFECYCLE_EVENT
    }

    data class CustomMarker(
        val eventUuid: String,
        val eventNameSid: Long,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_CUSTOM_MARKER
    }

    data class StringTableAppend(
        val strings: List<String>,
    ) : RecordPayload() {
        override val recordType: Int get() = RtrpConstants.RECORD_STRING_TABLE_APPEND
    }

    data class Unknown(
        override val recordType: Int,
        val rawPayload: ByteArray,
    ) : RecordPayload() {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is Unknown) return false
            return recordType == other.recordType && rawPayload.contentEquals(other.rawPayload)
        }

        override fun hashCode(): Int = 31 * recordType + rawPayload.contentHashCode()
    }
}

data class RtrpRecord(
    val deltaTsMs: Long,
    val payload: RecordPayload,
)

data class RtrpHeader(
    val compression: Compression = Compression.DEFLATE_RAW,
    val captureMode: CaptureMode = CaptureMode.MOBILE_WIREFRAME,
    val hasCrc32: Boolean = true,
    val isFinal: Boolean = false,
    val hasFullSnapshot: Boolean = false,
    val sessionId: String,
    val windowId: String = RtrpConstants.ZERO_UUID,
    val chunkSeq: Long = 0L,
    val baseTsMs: Long,
    val endTsMs: Long,
    val platform: Platform = Platform.RN_ANDROID,
    val viewportW: Int,
    val viewportH: Int,
    val densityX100: Int,
    val orientation: Orientation = Orientation.PORTRAIT,
    val sdkVer: String = RtrpConstants.DEFAULT_SDK_VER,
    val extensions: ByteArray = ByteArray(0),
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is RtrpHeader) return false
        return compression == other.compression &&
            captureMode == other.captureMode &&
            hasCrc32 == other.hasCrc32 &&
            isFinal == other.isFinal &&
            hasFullSnapshot == other.hasFullSnapshot &&
            sessionId == other.sessionId &&
            windowId == other.windowId &&
            chunkSeq == other.chunkSeq &&
            baseTsMs == other.baseTsMs &&
            endTsMs == other.endTsMs &&
            platform == other.platform &&
            viewportW == other.viewportW &&
            viewportH == other.viewportH &&
            densityX100 == other.densityX100 &&
            orientation == other.orientation &&
            sdkVer == other.sdkVer &&
            extensions.contentEquals(other.extensions)
    }

    override fun hashCode(): Int {
        var result = compression.hashCode()
        result = 31 * result + captureMode.hashCode()
        result = 31 * result + hasCrc32.hashCode()
        result = 31 * result + isFinal.hashCode()
        result = 31 * result + hasFullSnapshot.hashCode()
        result = 31 * result + sessionId.hashCode()
        result = 31 * result + windowId.hashCode()
        result = 31 * result + chunkSeq.hashCode()
        result = 31 * result + baseTsMs.hashCode()
        result = 31 * result + endTsMs.hashCode()
        result = 31 * result + platform.hashCode()
        result = 31 * result + viewportW
        result = 31 * result + viewportH
        result = 31 * result + densityX100
        result = 31 * result + orientation.hashCode()
        result = 31 * result + sdkVer.hashCode()
        result = 31 * result + extensions.contentHashCode()
        return result
    }
}

data class RtrpWireHeader(
    val meta: RtrpHeader,
    val headerLen: Int,
    val uncompressedLen: Int,
    val compressedLen: Int,
    val payloadOffset: Int,
    val totalWireLen: Int,
)

sealed class RtrpPayload {
    data class Mobile(val records: List<RtrpRecord>) : RtrpPayload()
    data class WebNdjson(val lines: List<String>) : RtrpPayload()
}

data class RtrpChunk(
    val header: RtrpHeader,
    val payload: RtrpPayload,
)

data class RtrpDecodedDetailed(
    val wireHeader: RtrpWireHeader,
    val chunk: RtrpChunk,
    val rawPayload: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is RtrpDecodedDetailed) return false
        return wireHeader == other.wireHeader && chunk == other.chunk && rawPayload.contentEquals(other.rawPayload)
    }

    override fun hashCode(): Int {
        var result = wireHeader.hashCode()
        result = 31 * result + chunk.hashCode()
        result = 31 * result + rawPayload.contentHashCode()
        return result
    }
}

data class DecodedChunkPrefix(
    val chunk: RtrpChunk,
    val bytesConsumed: Int,
)
