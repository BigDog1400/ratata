package com.ratata.replay.core

import java.io.ByteArrayOutputStream

/**
 * Full bit-for-bit `RTRP` v1 wire encoder, decoder, O(1) header/CRC validator,
 * stream decoder, and transcoder matching `docs/protocol.md` §4, `crates/ratata-core/src/rtrp.rs`,
 * and `packages/replay-protocol/src/codec.ts`.
 */
object RtrpCodec {
    private const val MAX_JSON_DEPTH = 256

    // -----------------------------------------------------------------------
    // Strict UTF-8 & RFC 8259 JSON Object Validation (Zero External Deps)
    // -----------------------------------------------------------------------

    internal fun assertNoLoneSurrogate(s: String, errorCode: RtrpErrorCode) {
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c in '\uD800'..'\uDFFF') {
                if (c <= '\uDBFF' && i + 1 < s.length && s[i + 1] in '\uDC00'..'\uDFFF') {
                    i += 2
                    continue
                }
                throw RtrpException(errorCode, "unpaired UTF-16 surrogate")
            }
            i++
        }
    }

    internal fun encodeUtf8Strict(s: String): ByteArray {
        assertNoLoneSurrogate(s, RtrpErrorCode.INVALID_UTF8)
        return s.encodeToByteArray()
    }

    internal fun decodeUtf8Strict(bytes: ByteArray, start: Int = 0, end: Int = bytes.size): String {
        return try {
            bytes.decodeToString(startIndex = start, endIndex = end, throwOnInvalidSequence = true)
        } catch (e: CharacterCodingException) {
            throw RtrpException(RtrpErrorCode.INVALID_UTF8, "invalid UTF-8 sequence", e)
        }
    }

    /**
     * Strict RFC 8259 JSON parser/validator that guarantees the input is a single JSON Object
     * without trailing tokens, unescaped control characters, invalid numbers, or lone UTF-16 surrogates.
     * Optionally invokes [onString] with every decoded key and string value for privacy scanning.
     */
    internal fun validateJsonObjectLine(line: String, onString: ((String) -> Unit)? = null) {
        if (line.isEmpty()) {
            throw RtrpException(RtrpErrorCode.INVALID_NDJSON, "empty NDJSON line")
        }
        val parser = StrictJsonParser(line, onString)
        parser.skipWhitespace()
        if (parser.peek() != '{') {
            throw RtrpException(RtrpErrorCode.INVALID_NDJSON, "NDJSON line must be a JSON object")
        }
        parser.parseObject(0)
        parser.skipWhitespace()
        if (parser.pos != line.length) {
            throw RtrpException(RtrpErrorCode.INVALID_NDJSON, "trailing tokens in NDJSON line")
        }
    }

    private class StrictJsonParser(
        private val s: String,
        private val onString: ((String) -> Unit)?,
    ) {
        var pos: Int = 0

        fun peek(): Char? = if (pos < s.length) s[pos] else null

        fun skipWhitespace() {
            while (pos < s.length) {
                when (s[pos]) {
                    ' ', '\t', '\r', '\n' -> pos++
                    else -> return
                }
            }
        }

        private fun fail(msg: String): Nothing =
            throw RtrpException(RtrpErrorCode.INVALID_NDJSON, msg)

        fun parseObject(depth: Int) {
            if (depth > MAX_JSON_DEPTH) fail("JSON nesting too deep")
            if (peek() != '{') fail("expected '{'")
            pos++
            skipWhitespace()
            if (peek() == '}') {
                pos++
                return
            }
            while (true) {
                skipWhitespace()
                val key = parseString()
                onString?.invoke(key)
                skipWhitespace()
                if (peek() != ':') fail("expected ':' after JSON object key")
                pos++
                skipWhitespace()
                parseValue(depth + 1)
                skipWhitespace()
                when (peek()) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return
                    }
                    else -> fail("expected ',' or '}' in JSON object")
                }
            }
        }

        private fun parseArray(depth: Int) {
            if (depth > MAX_JSON_DEPTH) fail("JSON nesting too deep")
            pos++ // '['
            skipWhitespace()
            if (peek() == ']') {
                pos++
                return
            }
            while (true) {
                skipWhitespace()
                parseValue(depth + 1)
                skipWhitespace()
                when (peek()) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return
                    }
                    else -> fail("expected ',' or ']' in JSON array")
                }
            }
        }

        private fun parseValue(depth: Int) {
            val c = peek() ?: fail("unexpected EOF in JSON value")
            when (c) {
                '{' -> parseObject(depth)
                '[' -> parseArray(depth)
                '"' -> {
                    val str = parseString()
                    onString?.invoke(str)
                }
                't' -> consumeLiteral("true")
                'f' -> consumeLiteral("false")
                'n' -> consumeLiteral("null")
                '-', in '0'..'9' -> parseNumber()
                else -> fail("unexpected JSON token '$c'")
            }
        }

        private fun consumeLiteral(lit: String) {
            if (!s.startsWith(lit, pos)) fail("invalid JSON literal")
            pos += lit.length
        }

        private fun parseNumber() {
            if (peek() == '-') pos++
            val first = peek() ?: fail("truncated JSON number")
            if (first == '0') {
                pos++
                val next = peek()
                if (next != null && next in '0'..'9') fail("leading zero in JSON number")
            } else if (first in '1'..'9') {
                while (pos < s.length && s[pos] in '0'..'9') pos++
            } else {
                fail("invalid JSON number")
            }
            if (peek() == '.') {
                pos++
                if (peek()?.let { it in '0'..'9' } != true) fail("missing fraction digits in JSON number")
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            if (peek() == 'e' || peek() == 'E') {
                pos++
                if (peek() == '+' || peek() == '-') pos++
                if (peek()?.let { it in '0'..'9' } != true) fail("missing exponent digits in JSON number")
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
        }

        private fun parseString(): String {
            if (peek() != '"') fail("expected '\"'")
            pos++
            val sb = if (onString != null) StringBuilder() else null
            while (pos < s.length) {
                val c = s[pos++]
                when {
                    c == '"' -> return sb?.toString() ?: ""
                    c < '\u0020' -> fail("unescaped control character in JSON string")
                    c == '\\' -> {
                        if (pos >= s.length) fail("truncated JSON escape")
                        when (val esc = s[pos++]) {
                            '"' -> sb?.append('"')
                            '\\' -> sb?.append('\\')
                            '/' -> sb?.append('/')
                            'b' -> sb?.append('\b')
                            'f' -> sb?.append('\u000C')
                            'n' -> sb?.append('\n')
                            'r' -> sb?.append('\r')
                            't' -> sb?.append('\t')
                            'u' -> {
                                val codeUnit = parseHex4()
                                if (codeUnit in 0xD800..0xDBFF) {
                                    // Must be followed by \uDC00..\uDFFF
                                    if (pos + 6 > s.length || s[pos] != '\\' || s[pos + 1] != 'u') {
                                        fail("unpaired high UTF-16 surrogate in JSON string")
                                    }
                                    pos += 2
                                    val low = parseHex4()
                                    if (low !in 0xDC00..0xDFFF) {
                                        fail("invalid low UTF-16 surrogate in JSON string")
                                    }
                                    sb?.append(codeUnit.toChar())
                                    sb?.append(low.toChar())
                                } else if (codeUnit in 0xDC00..0xDFFF) {
                                    fail("unpaired low UTF-16 surrogate in JSON string")
                                } else {
                                    sb?.append(codeUnit.toChar())
                                }
                            }
                            else -> fail("invalid JSON escape '\\$esc'")
                        }
                    }
                    c in '\uD800'..'\uDFFF' -> {
                        if (c <= '\uDBFF' && pos < s.length && s[pos] in '\uDC00'..'\uDFFF') {
                            val low = s[pos++]
                            sb?.append(c)
                            sb?.append(low)
                        } else {
                            fail("unpaired UTF-16 surrogate in JSON string")
                        }
                    }
                    else -> sb?.append(c)
                }
            }
            fail("unterminated JSON string")
        }

        private fun parseHex4(): Int {
            if (pos + 4 > s.length) fail("truncated \\uXXXX escape")
            var acc = 0
            repeat(4) {
                val c = s[pos++]
                val d = when (c) {
                    in '0'..'9' -> c - '0'
                    in 'a'..'f' -> c - 'a' + 10
                    in 'A'..'F' -> c - 'A' + 10
                    else -> fail("invalid hex digit in \\u escape")
                }
                acc = (acc shl 4) or d
            }
            return acc
        }
    }

    // -----------------------------------------------------------------------
    // Little-Endian Primitives & ByteCursor
    // -----------------------------------------------------------------------

    private fun readU16LE(buf: ByteArray, offset: Int): Int =
        (buf[offset].toInt() and 0xFF) or ((buf[offset + 1].toInt() and 0xFF) shl 8)

    private fun readU32LE(buf: ByteArray, offset: Int): Long {
        val b0 = (buf[offset].toInt() and 0xFF).toLong()
        val b1 = (buf[offset + 1].toInt() and 0xFF).toLong()
        val b2 = (buf[offset + 2].toInt() and 0xFF).toLong()
        val b3 = (buf[offset + 3].toInt() and 0xFF).toLong()
        return b0 or (b1 shl 8) or (b2 shl 16) or (b3 shl 24)
    }

    private fun readU64LE(buf: ByteArray, offset: Int): Long {
        val lo = readU32LE(buf, offset)
        val hi = readU32LE(buf, offset + 4)
        return lo or (hi shl 32)
    }

    private fun writeU8(out: ByteArrayOutputStream, v: Int, field: String) {
        if (v !in 0..255) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "$field out of u8 range: $v")
        }
        out.write(v)
    }

    private fun writeU16LE(out: ByteArrayOutputStream, v: Int, field: String) {
        if (v !in 0..0xFFFF) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "$field out of u16 range: $v")
        }
        out.write(v and 0xFF)
        out.write((v ushr 8) and 0xFF)
    }

    private fun writeU32LE(out: ByteArrayOutputStream, v: Long, field: String) {
        if (v < 0L || v > 0xFFFF_FFFFL) {
            throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "$field out of u32 range: $v")
        }
        out.write((v and 0xFFL).toInt())
        out.write(((v ushr 8) and 0xFFL).toInt())
        out.write(((v ushr 16) and 0xFFL).toInt())
        out.write(((v ushr 24) and 0xFFL).toInt())
    }

    private fun writeU64LE(out: ByteArrayOutputStream, v: Long) {
        out.write((v and 0xFFL).toInt())
        out.write(((v ushr 8) and 0xFFL).toInt())
        out.write(((v ushr 16) and 0xFFL).toInt())
        out.write(((v ushr 24) and 0xFFL).toInt())
        out.write(((v ushr 32) and 0xFFL).toInt())
        out.write(((v ushr 40) and 0xFFL).toInt())
        out.write(((v ushr 48) and 0xFFL).toInt())
        out.write(((v ushr 56) and 0xFFL).toInt())
    }

    private class ByteCursor(
        private val buf: ByteArray,
        private val start: Int = 0,
        private val end: Int = buf.size,
    ) {
        var pos: Int = start

        fun remaining(): Int = end - pos

        private fun advance(len: Long): Int {
            if (len < 0L || len > (end - pos).toLong()) {
                throw RtrpException(RtrpErrorCode.UNEXPECTED_EOF, "unexpected EOF reading $len bytes")
            }
            val s = pos
            pos += len.toInt()
            return s
        }

        fun readU8(): Int {
            val s = advance(1L)
            return buf[s].toInt() and 0xFF
        }

        fun readU16LE(): Int {
            val s = advance(2L)
            return readU16LE(buf, s)
        }

        fun readU32LE(): Long {
            val s = advance(4L)
            return readU32LE(buf, s)
        }

        fun readExact(len: Long): ByteArray {
            val s = advance(len)
            return buf.copyOfRange(s, s + len.toInt())
        }

        fun readExactSliceBounds(len: Long): IntPair {
            val s = advance(len)
            return IntPair(s, s + len.toInt())
        }

        fun readUvarint64(): Long {
            val res = decodeUvarintBounded()
            return res.toLong()
        }

        fun readUvarint32(): Long {
            val u = decodeUvarintBounded()
            if (u > 0xFFFF_FFFFUL) {
                throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "uvarint32 exceeded u32::MAX")
            }
            return u.toLong()
        }

        fun readSvarint64(): Long {
            val u = decodeUvarintBounded()
            return RtrpVarint.zigzagDecode(u)
        }

        fun readSvarint32(): Int {
            val v = readSvarint64()
            if (v < Int.MIN_VALUE.toLong() || v > Int.MAX_VALUE.toLong()) {
                throw RtrpException(RtrpErrorCode.INTEGER_OUT_OF_RANGE, "svarint32 out of i32 range")
            }
            return v.toInt()
        }

        private fun decodeUvarintBounded(): ULong {
            var result = 0UL
            for (i in 0 until RtrpConstants.MAX_VARINT_LEN) {
                if (pos >= end) {
                    throw RtrpException(RtrpErrorCode.UNEXPECTED_EOF, "unexpected EOF while decoding varint")
                }
                val b = buf[pos++].toInt() and 0xFF
                if (i == 9 && b > 0x01) {
                    throw RtrpException(RtrpErrorCode.VARINT_OVERFLOW, "LEB128 varint overflow (> 64 bits)")
                }
                result = result or ((b and 0x7F).toULong() shl (i * 7))
                if ((b and 0x80) == 0) {
                    return result
                }
            }
            throw RtrpException(RtrpErrorCode.VARINT_OVERFLOW, "LEB128 varint overflow (> 10 bytes)")
        }
    }

    // -----------------------------------------------------------------------
    // Privacy & Consistency Validators
    // -----------------------------------------------------------------------

    fun validateNodeUpdateConsistency(upd: NodeUpdate) {
        val f = upd.flags ?: return
        // Hard privacy invariant MUST be checked BEFORE general flag consistency!
        if ((f and RtrpConstants.NODE_FLAG_MASKED) != 0 &&
            ((f and RtrpConstants.NODE_FLAG_HAS_TEXT) != 0 || upd.text != null)
        ) {
            throw RtrpException(
                RtrpErrorCode.PRIVACY_VIOLATION,
                "privacy invariant violated for node_id=${upd.nodeId}",
            )
        }
        val inconsistent =
            ((f and RtrpConstants.NODE_FLAG_HAS_BG) == 0 && upd.bgRgba != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_FG) == 0 && upd.fgRgba != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_BORDER) == 0 && upd.border != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_RADIUS) == 0 && upd.radiusDp != null) ||
                ((f and RtrpConstants.NODE_FLAG_OPACITY_LT_1) == 0 && upd.opacity != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_TEXT) == 0 && upd.text != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_SCROLL) == 0 && upd.scroll != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_TEST_ID) == 0 && upd.testIdSid != null) ||
                ((f and RtrpConstants.NODE_FLAG_HAS_MASK_REASON) == 0 && upd.maskReason != null)

        if (inconsistent) {
            throw RtrpException(
                RtrpErrorCode.INCONSISTENT_DELTA_FLAGS,
                "inconsistent DeltaFrame flags for node_id=${upd.nodeId}",
            )
        }
    }

    // -----------------------------------------------------------------------
    // WireframeNode & NodeUpdate Binary Codecs
    // -----------------------------------------------------------------------

    private fun encodeWireframeNode(node: WireframeNode, out: ByteArrayOutputStream) {
        if (node.masked && node.text != null) {
            throw RtrpException(
                RtrpErrorCode.PRIVACY_VIOLATION,
                "privacy invariant violated for node_id=${node.nodeId}",
            )
        }
        val flags = node.flagsU16()
        RtrpVarint.encodeUvarint32(node.nodeId, out)
        RtrpVarint.encodeUvarint32(node.parentId, out)
        writeU8(out, node.kind.wireValue, "node.kind")
        writeU16LE(out, flags, "node.flags")
        RtrpVarint.encodeSvarint32(node.x, out)
        RtrpVarint.encodeSvarint32(node.y, out)
        RtrpVarint.encodeUvarint32(node.w, out)
        RtrpVarint.encodeUvarint32(node.h, out)

        node.bgRgba?.let { writeU32LE(out, it, "node.bg_rgba") }
        node.fgRgba?.let { writeU32LE(out, it, "node.fg_rgba") }
        node.border?.let {
            writeU32LE(out, it.rgba, "node.border.rgba")
            writeU8(out, it.widthDp, "node.border.width_dp")
        }
        node.radiusDp?.let { writeU8(out, it, "node.radius_dp") }
        node.opacity?.let { writeU8(out, it, "node.opacity") }
        node.text?.let {
            RtrpVarint.encodeUvarint32(it.textSid, out)
            writeU8(out, it.fontSp, "node.text.font_sp")
            writeU8(out, it.style, "node.text.style")
        }
        node.scroll?.let {
            RtrpVarint.encodeSvarint32(it.x, out)
            RtrpVarint.encodeSvarint32(it.y, out)
        }
        node.testIdSid?.let { RtrpVarint.encodeUvarint32(it, out) }
        node.maskReason?.let { writeU8(out, it.wireValue, "node.mask_reason") }
    }

    private fun decodeWireframeNode(cur: ByteCursor): WireframeNode {
        val nodeId = cur.readUvarint32()
        val parentId = cur.readUvarint32()
        val kind = NodeKind.fromWire(cur.readU8())
        val flags = cur.readU16LE()

        if ((flags and RtrpConstants.NODE_FLAG_MASKED) != 0 &&
            (flags and RtrpConstants.NODE_FLAG_HAS_TEXT) != 0
        ) {
            throw RtrpException(
                RtrpErrorCode.PRIVACY_VIOLATION,
                "privacy invariant violated for node_id=$nodeId",
            )
        }

        val x = cur.readSvarint32()
        val y = cur.readSvarint32()
        val w = cur.readUvarint32()
        val h = cur.readUvarint32()

        val bgRgba = if ((flags and RtrpConstants.NODE_FLAG_HAS_BG) != 0) cur.readU32LE() else null
        val fgRgba = if ((flags and RtrpConstants.NODE_FLAG_HAS_FG) != 0) cur.readU32LE() else null
        val border = if ((flags and RtrpConstants.NODE_FLAG_HAS_BORDER) != 0) {
            NodeBorder(rgba = cur.readU32LE(), widthDp = cur.readU8())
        } else null
        val radiusDp = if ((flags and RtrpConstants.NODE_FLAG_HAS_RADIUS) != 0) cur.readU8() else null
        val opacity = if ((flags and RtrpConstants.NODE_FLAG_OPACITY_LT_1) != 0) cur.readU8() else null
        val text = if ((flags and RtrpConstants.NODE_FLAG_HAS_TEXT) != 0) {
            NodeText(
                textSid = cur.readUvarint32(),
                fontSp = cur.readU8(),
                style = cur.readU8(),
            )
        } else null
        val scroll = if ((flags and RtrpConstants.NODE_FLAG_HAS_SCROLL) != 0) {
            NodeScroll(x = cur.readSvarint32(), y = cur.readSvarint32())
        } else null
        val testIdSid = if ((flags and RtrpConstants.NODE_FLAG_HAS_TEST_ID) != 0) cur.readUvarint32() else null
        val maskReason = if ((flags and RtrpConstants.NODE_FLAG_HAS_MASK_REASON) != 0) {
            MaskReason.fromWire(cur.readU8())
        } else null

        return WireframeNode(
            nodeId = nodeId,
            parentId = parentId,
            kind = kind,
            visible = (flags and RtrpConstants.NODE_FLAG_VISIBLE) != 0,
            masked = (flags and RtrpConstants.NODE_FLAG_MASKED) != 0,
            clipped = (flags and RtrpConstants.NODE_FLAG_CLIPPED) != 0,
            clickable = (flags and RtrpConstants.NODE_FLAG_CLICKABLE) != 0,
            focused = (flags and RtrpConstants.NODE_FLAG_FOCUSED) != 0,
            checked = (flags and RtrpConstants.NODE_FLAG_CHECKED) != 0,
            disabled = (flags and RtrpConstants.NODE_FLAG_DISABLED) != 0,
            x = x,
            y = y,
            w = w,
            h = h,
            bgRgba = bgRgba,
            fgRgba = fgRgba,
            border = border,
            radiusDp = radiusDp,
            opacity = opacity,
            text = text,
            scroll = scroll,
            testIdSid = testIdSid,
            maskReason = maskReason,
        )
    }

    private fun encodeNodeUpdate(upd: NodeUpdate, out: ByteArrayOutputStream) {
        validateNodeUpdateConsistency(upd)
        val mask = upd.changedMask()
        RtrpVarint.encodeUvarint32(upd.nodeId, out)
        writeU16LE(out, mask, "upd.changed_mask")

        upd.parentId?.let { RtrpVarint.encodeUvarint32(it, out) }
        upd.kind?.let { writeU8(out, it.wireValue, "upd.kind") }
        upd.flags?.let { writeU16LE(out, it, "upd.flags") }
        upd.pos?.let {
            RtrpVarint.encodeSvarint32(it.first, out)
            RtrpVarint.encodeSvarint32(it.second, out)
        }
        upd.size?.let {
            RtrpVarint.encodeUvarint32(it.first, out)
            RtrpVarint.encodeUvarint32(it.second, out)
        }
        upd.bgRgba?.let { writeU32LE(out, it, "upd.bg_rgba") }
        upd.fgRgba?.let { writeU32LE(out, it, "upd.fg_rgba") }
        upd.border?.let {
            writeU32LE(out, it.rgba, "upd.border.rgba")
            writeU8(out, it.widthDp, "upd.border.width_dp")
        }
        upd.radiusDp?.let { writeU8(out, it, "upd.radius_dp") }
        upd.opacity?.let { writeU8(out, it, "upd.opacity") }
        upd.text?.let {
            RtrpVarint.encodeUvarint32(it.textSid, out)
            writeU8(out, it.fontSp, "upd.text.font_sp")
            writeU8(out, it.style, "upd.text.style")
        }
        upd.scroll?.let {
            RtrpVarint.encodeSvarint32(it.x, out)
            RtrpVarint.encodeSvarint32(it.y, out)
        }
        upd.testIdSid?.let { RtrpVarint.encodeUvarint32(it, out) }
        upd.maskReason?.let { writeU8(out, it.wireValue, "upd.mask_reason") }
    }

    private fun decodeNodeUpdate(cur: ByteCursor): NodeUpdate {
        val nodeId = cur.readUvarint32()
        val mask = cur.readU16LE()
        if ((mask and RtrpConstants.CHG_RESERVED_MASK) != 0) {
            throw RtrpException(RtrpErrorCode.RESERVED_DELTA_MASK_BIT_SET, "reserved DeltaFrame changed_mask bit set")
        }

        val parentId = if ((mask and RtrpConstants.CHG_PARENT) != 0) cur.readUvarint32() else null
        val kind = if ((mask and RtrpConstants.CHG_KIND) != 0) NodeKind.fromWire(cur.readU8()) else null
        val flags = if ((mask and RtrpConstants.CHG_FLAGS) != 0) cur.readU16LE() else null
        val pos = if ((mask and RtrpConstants.CHG_POS) != 0) IntPair(cur.readSvarint32(), cur.readSvarint32()) else null
        val size = if ((mask and RtrpConstants.CHG_SIZE) != 0) LongPair(cur.readUvarint32(), cur.readUvarint32()) else null
        val bgRgba = if ((mask and RtrpConstants.CHG_BG) != 0) cur.readU32LE() else null
        val fgRgba = if ((mask and RtrpConstants.CHG_FG) != 0) cur.readU32LE() else null
        val border = if ((mask and RtrpConstants.CHG_BORDER) != 0) {
            NodeBorder(rgba = cur.readU32LE(), widthDp = cur.readU8())
        } else null
        val radiusDp = if ((mask and RtrpConstants.CHG_RADIUS) != 0) cur.readU8() else null
        val opacity = if ((mask and RtrpConstants.CHG_OPACITY) != 0) cur.readU8() else null
        val text = if ((mask and RtrpConstants.CHG_TEXT) != 0) {
            NodeText(textSid = cur.readUvarint32(), fontSp = cur.readU8(), style = cur.readU8())
        } else null
        val scroll = if ((mask and RtrpConstants.CHG_SCROLL) != 0) {
            NodeScroll(x = cur.readSvarint32(), y = cur.readSvarint32())
        } else null
        val testIdSid = if ((mask and RtrpConstants.CHG_TEST_ID) != 0) cur.readUvarint32() else null
        val maskReason = if ((mask and RtrpConstants.CHG_MASK_REASON) != 0) {
            MaskReason.fromWire(cur.readU8())
        } else null

        val upd = NodeUpdate(
            nodeId = nodeId,
            parentId = parentId,
            kind = kind,
            flags = flags,
            pos = pos,
            size = size,
            bgRgba = bgRgba,
            fgRgba = fgRgba,
            border = border,
            radiusDp = radiusDp,
            opacity = opacity,
            text = text,
            scroll = scroll,
            testIdSid = testIdSid,
            maskReason = maskReason,
        )
        validateNodeUpdateConsistency(upd)
        return upd
    }

    // -----------------------------------------------------------------------
    // Record Payload Binary Codecs
    // -----------------------------------------------------------------------

    private fun encodeRecordPayload(payload: RecordPayload, out: ByteArrayOutputStream) {
        when (payload) {
            is RecordPayload.SessionMeta -> {
                RtrpVarint.encodeUvarint32(payload.osVerSid, out)
                RtrpVarint.encodeUvarint32(payload.deviceModelSid, out)
                RtrpVarint.encodeUvarint32(payload.appVerSid, out)
                RtrpVarint.encodeUvarint32(payload.totalRamMb, out)
                writeU8(out, payload.deviceFlags, "session_meta.device_flags")
                writeU8(out, payload.maskPolicy, "session_meta.mask_policy")
                RtrpVarint.encodeSvarint(payload.clockSkewHintMs, out)
            }
            is RecordPayload.Keyframe -> {
                if (payload.windows.size > RtrpConstants.MAX_WINDOWS_PER_KEYFRAME) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "windows count exceeded limit")
                }
                RtrpVarint.encodeUvarint32(payload.windows.size, out)
                for (win in payload.windows) {
                    if ((win.winFlags and RtrpConstants.WIN_FLAG_SECURE) != 0 && win.nodes.isNotEmpty()) {
                        throw RtrpException(RtrpErrorCode.PRIVACY_VIOLATION, "secure window must have zero nodes")
                    }
                    if (win.nodes.size > RtrpConstants.MAX_NODES_PER_WINDOW) {
                        throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "window nodes count exceeded limit")
                    }
                    RtrpVarint.encodeUvarint32(win.winId, out)
                    writeU8(out, win.winFlags, "window.win_flags")
                    RtrpVarint.encodeSvarint32(win.x, out)
                    RtrpVarint.encodeSvarint32(win.y, out)
                    RtrpVarint.encodeUvarint32(win.w, out)
                    RtrpVarint.encodeUvarint32(win.h, out)
                    writeU8(out, win.dimAlpha, "window.dim_alpha")
                    RtrpVarint.encodeUvarint32(win.nodes.size, out)
                    for (node in win.nodes) {
                        encodeWireframeNode(node, out)
                    }
                }
            }
            is RecordPayload.DeltaFrame -> {
                if (payload.removedIds.size > RtrpConstants.MAX_NODES_PER_WINDOW) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "removed_ids count exceeded limit")
                }
                if (payload.addedNodes.size > RtrpConstants.MAX_NODES_PER_WINDOW) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "added_nodes count exceeded limit")
                }
                if (payload.updatedNodes.size > RtrpConstants.MAX_NODES_PER_WINDOW) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "updated_nodes count exceeded limit")
                }
                RtrpVarint.encodeUvarint32(payload.winId, out)
                RtrpVarint.encodeUvarint32(payload.removedIds.size, out)
                for (id in payload.removedIds) {
                    RtrpVarint.encodeUvarint32(id, out)
                }
                RtrpVarint.encodeUvarint32(payload.addedNodes.size, out)
                for (node in payload.addedNodes) {
                    encodeWireframeNode(node, out)
                }
                RtrpVarint.encodeUvarint32(payload.updatedNodes.size, out)
                for (upd in payload.updatedNodes) {
                    encodeNodeUpdate(upd, out)
                }
            }
            is RecordPayload.TouchEvent -> {
                writeU8(out, payload.phase.wireValue, "touch.phase")
                writeU8(out, payload.pointerId, "touch.pointer_id")
                RtrpVarint.encodeSvarint32(payload.xDp, out)
                RtrpVarint.encodeSvarint32(payload.yDp, out)
                if (payload.phase == TouchPhase.SWIPE) {
                    val sw = payload.swipe
                        ?: throw RtrpException(RtrpErrorCode.INVALID_TOUCH_SWIPE, "swipe phase requires swipe details")
                    RtrpVarint.encodeSvarint32(sw.endXDp, out)
                    RtrpVarint.encodeSvarint32(sw.endYDp, out)
                    writeU8(out, sw.direction.wireValue, "touch.swipe.direction")
                } else if (payload.swipe != null) {
                    throw RtrpException(RtrpErrorCode.INVALID_TOUCH_SWIPE, "non-swipe phase must omit swipe details")
                }
                RtrpVarint.encodeUvarint32(payload.targetNodeId, out)
            }
            is RecordPayload.ScrollEvent -> {
                RtrpVarint.encodeUvarint32(payload.nodeId, out)
                RtrpVarint.encodeSvarint32(payload.scrollX, out)
                RtrpVarint.encodeSvarint32(payload.scrollY, out)
                RtrpVarint.encodeUvarint32(payload.viewportH, out)
                RtrpVarint.encodeUvarint32(payload.contentH, out)
            }
            is RecordPayload.NavigationEvent -> {
                RtrpVarint.encodeUvarint32(payload.routeSid, out)
                RtrpVarint.encodeUvarint32(payload.prevRouteSid, out)
                writeU8(out, payload.navType.wireValue, "navigation.nav_type")
            }
            is RecordPayload.ViewportEvent -> {
                writeU16LE(out, payload.wDp, "viewport.w_dp")
                writeU16LE(out, payload.hDp, "viewport.h_dp")
                writeU8(out, payload.orientation.wireValue, "viewport.orientation")
                writeU8(out, if (payload.kbVisible) 1 else 0, "viewport.kb_visible")
                writeU16LE(out, payload.kbHDp, "viewport.kb_h_dp")
                writeU8(out, payload.safeTop, "viewport.safe_top")
                writeU8(out, payload.safeBottom, "viewport.safe_bottom")
            }
            is RecordPayload.MaskRegion -> {
                if (payload.boxes.size > RtrpConstants.MAX_MASK_REGIONS_PER_RECORD) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "mask_regions count exceeded limit")
                }
                RtrpVarint.encodeUvarint32(payload.winId, out)
                RtrpVarint.encodeUvarint32(payload.boxes.size, out)
                for (box in payload.boxes) {
                    RtrpVarint.encodeSvarint32(box.x, out)
                    RtrpVarint.encodeSvarint32(box.y, out)
                    RtrpVarint.encodeUvarint32(box.w, out)
                    RtrpVarint.encodeUvarint32(box.h, out)
                    writeU8(out, box.reason.wireValue, "mask_box.reason")
                }
            }
            is RecordPayload.DirtyTileFrame -> {
                if (payload.tiles.size > RtrpConstants.MAX_TILES_PER_FRAME) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "tiles count exceeded limit")
                }
                RtrpVarint.encodeUvarint32(payload.winId, out)
                writeU8(out, payload.fmt.wireValue, "dirty_tile.fmt")
                writeU16LE(out, payload.scaleX100, "dirty_tile.scale_x100")
                RtrpVarint.encodeUvarint32(payload.tiles.size, out)
                for (tile in payload.tiles) {
                    writeU16LE(out, tile.x, "tile.x")
                    writeU16LE(out, tile.y, "tile.y")
                    writeU16LE(out, tile.w, "tile.w")
                    writeU16LE(out, tile.h, "tile.h")
                    RtrpVarint.encodeUvarint32(tile.data.size, out)
                    out.write(tile.data)
                }
            }
            is RecordPayload.LifecycleEvent -> {
                writeU8(out, payload.state.wireValue, "lifecycle.state")
                RtrpVarint.encodeUvarint32(payload.droppedCount, out)
            }
            is RecordPayload.CustomMarker -> {
                out.write(RtrpHex.uuidToBytes(payload.eventUuid))
                RtrpVarint.encodeUvarint32(payload.eventNameSid, out)
            }
            is RecordPayload.StringTableAppend -> {
                if (payload.strings.size > RtrpConstants.MAX_STRINGS_PER_APPEND) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "strings count exceeded limit")
                }
                RtrpVarint.encodeUvarint32(payload.strings.size, out)
                for (str in payload.strings) {
                    val bytes = encodeUtf8Strict(str)
                    if (bytes.size > RtrpConstants.MAX_STRING_BYTE_LEN) {
                        throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "string byte length exceeded limit")
                    }
                    RtrpVarint.encodeUvarint32(bytes.size, out)
                    out.write(bytes)
                }
            }
            is RecordPayload.Unknown -> {
                val rt = payload.recordType
                if (rt !in 0..255 || RtrpConstants.isKnownRecordType(rt)) {
                    throw RtrpException(
                        RtrpErrorCode.INVALID_ENUM_VALUE,
                        "unknown record must not use known or out-of-range record tag: $rt",
                    )
                }
                out.write(payload.rawPayload)
            }
        }
    }

    private fun decodeRecordPayload(recordType: Int, buf: ByteArray, start: Int, end: Int): RecordPayload {
        if (!RtrpConstants.isKnownRecordType(recordType)) {
            return RecordPayload.Unknown(recordType, buf.copyOfRange(start, end))
        }
        val cur = ByteCursor(buf, start, end)
        val payload: RecordPayload = when (recordType) {
            RtrpConstants.RECORD_SESSION_META -> RecordPayload.SessionMeta(
                osVerSid = cur.readUvarint32(),
                deviceModelSid = cur.readUvarint32(),
                appVerSid = cur.readUvarint32(),
                totalRamMb = cur.readUvarint32(),
                deviceFlags = cur.readU8(),
                maskPolicy = cur.readU8(),
                clockSkewHintMs = cur.readSvarint64(),
            )
            RtrpConstants.RECORD_KEYFRAME -> {
                val winCountLong = cur.readUvarint32()
                if (winCountLong > RtrpConstants.MAX_WINDOWS_PER_KEYFRAME.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "windows count exceeded limit")
                }
                val winCount = winCountLong.toInt()
                val windows = ArrayList<WindowSnapshot>(minOf(winCount, 16))
                repeat(winCount) {
                    val winId = cur.readUvarint32()
                    val winFlags = cur.readU8()
                    val x = cur.readSvarint32()
                    val y = cur.readSvarint32()
                    val w = cur.readUvarint32()
                    val h = cur.readUvarint32()
                    val dimAlpha = cur.readU8()
                    val nodeCountLong = cur.readUvarint32()
                    if ((winFlags and RtrpConstants.WIN_FLAG_SECURE) != 0 && nodeCountLong > 0L) {
                        throw RtrpException(RtrpErrorCode.PRIVACY_VIOLATION, "secure window must have zero nodes")
                    }
                    if (nodeCountLong > RtrpConstants.MAX_NODES_PER_WINDOW.toLong()) {
                        throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "window nodes count exceeded limit")
                    }
                    val nodeCount = nodeCountLong.toInt()
                    val nodes = ArrayList<WireframeNode>(minOf(nodeCount, 256))
                    repeat(nodeCount) {
                        nodes.add(decodeWireframeNode(cur))
                    }
                    windows.add(WindowSnapshot(winId, winFlags, x, y, w, h, dimAlpha, nodes))
                }
                RecordPayload.Keyframe(windows)
            }
            RtrpConstants.RECORD_DELTA_FRAME -> {
                val winId = cur.readUvarint32()
                val removedCountLong = cur.readUvarint32()
                if (removedCountLong > RtrpConstants.MAX_NODES_PER_WINDOW.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "removed_ids count exceeded limit")
                }
                val removedCount = removedCountLong.toInt()
                val removedIds = ArrayList<Long>(minOf(removedCount, 256))
                repeat(removedCount) { removedIds.add(cur.readUvarint32()) }

                val addedCountLong = cur.readUvarint32()
                if (addedCountLong > RtrpConstants.MAX_NODES_PER_WINDOW.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "added_nodes count exceeded limit")
                }
                val addedCount = addedCountLong.toInt()
                val addedNodes = ArrayList<WireframeNode>(minOf(addedCount, 256))
                repeat(addedCount) { addedNodes.add(decodeWireframeNode(cur)) }

                val updatedCountLong = cur.readUvarint32()
                if (updatedCountLong > RtrpConstants.MAX_NODES_PER_WINDOW.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "updated_nodes count exceeded limit")
                }
                val updatedCount = updatedCountLong.toInt()
                val updatedNodes = ArrayList<NodeUpdate>(minOf(updatedCount, 256))
                repeat(updatedCount) { updatedNodes.add(decodeNodeUpdate(cur)) }

                RecordPayload.DeltaFrame(winId, removedIds, addedNodes, updatedNodes)
            }
            RtrpConstants.RECORD_TOUCH_EVENT -> {
                val phase = TouchPhase.fromWire(cur.readU8())
                val pointerId = cur.readU8()
                val xDp = cur.readSvarint32()
                val yDp = cur.readSvarint32()
                val swipe = if (phase == TouchPhase.SWIPE) {
                    val endX = cur.readSvarint32()
                    val endY = cur.readSvarint32()
                    val dir = SwipeDirection.fromWire(cur.readU8())
                    SwipeDetails(endX, endY, dir)
                } else null
                val targetNodeId = cur.readUvarint32()
                RecordPayload.TouchEvent(phase, pointerId, xDp, yDp, swipe, targetNodeId)
            }
            RtrpConstants.RECORD_SCROLL_EVENT -> RecordPayload.ScrollEvent(
                nodeId = cur.readUvarint32(),
                scrollX = cur.readSvarint32(),
                scrollY = cur.readSvarint32(),
                viewportH = cur.readUvarint32(),
                contentH = cur.readUvarint32(),
            )
            RtrpConstants.RECORD_NAVIGATION_EVENT -> RecordPayload.NavigationEvent(
                routeSid = cur.readUvarint32(),
                prevRouteSid = cur.readUvarint32(),
                navType = NavType.fromWire(cur.readU8()),
            )
            RtrpConstants.RECORD_VIEWPORT_EVENT -> {
                val wDp = cur.readU16LE()
                val hDp = cur.readU16LE()
                val orientation = Orientation.fromWire(cur.readU8())
                val kbRaw = cur.readU8()
                if (kbRaw > 1) {
                    throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "invalid kb_visible: $kbRaw")
                }
                RecordPayload.ViewportEvent(
                    wDp = wDp,
                    hDp = hDp,
                    orientation = orientation,
                    kbVisible = kbRaw == 1,
                    kbHDp = cur.readU16LE(),
                    safeTop = cur.readU8(),
                    safeBottom = cur.readU8(),
                )
            }
            RtrpConstants.RECORD_MASK_REGION -> {
                val winId = cur.readUvarint32()
                val countLong = cur.readUvarint32()
                if (countLong > RtrpConstants.MAX_MASK_REGIONS_PER_RECORD.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "mask_regions count exceeded limit")
                }
                val count = countLong.toInt()
                val boxes = ArrayList<MaskBox>(minOf(count, 256))
                repeat(count) {
                    boxes.add(
                        MaskBox(
                            x = cur.readSvarint32(),
                            y = cur.readSvarint32(),
                            w = cur.readUvarint32(),
                            h = cur.readUvarint32(),
                            reason = MaskReason.fromWire(cur.readU8()),
                        ),
                    )
                }
                RecordPayload.MaskRegion(winId, boxes)
            }
            RtrpConstants.RECORD_DIRTY_TILE_FRAME -> {
                val winId = cur.readUvarint32()
                val fmt = TileFormat.fromWire(cur.readU8())
                val scaleX100 = cur.readU16LE()
                val tileCountLong = cur.readUvarint32()
                if (tileCountLong > RtrpConstants.MAX_TILES_PER_FRAME.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "tiles count exceeded limit")
                }
                val tileCount = tileCountLong.toInt()
                val tiles = ArrayList<DirtyTile>(minOf(tileCount, 64))
                repeat(tileCount) {
                    val x = cur.readU16LE()
                    val y = cur.readU16LE()
                    val w = cur.readU16LE()
                    val h = cur.readU16LE()
                    val dataLen = cur.readUvarint32()
                    val data = cur.readExact(dataLen)
                    tiles.add(DirtyTile(x, y, w, h, data))
                }
                RecordPayload.DirtyTileFrame(winId, fmt, scaleX100, tiles)
            }
            RtrpConstants.RECORD_LIFECYCLE_EVENT -> RecordPayload.LifecycleEvent(
                state = LifecycleState.fromWire(cur.readU8()),
                droppedCount = cur.readUvarint32(),
            )
            RtrpConstants.RECORD_CUSTOM_MARKER -> {
                val uuidBounds = cur.readExactSliceBounds(16L)
                val eventUuid = RtrpHex.bytesToUuid(buf, uuidBounds.first)
                val eventNameSid = cur.readUvarint32()
                RecordPayload.CustomMarker(eventUuid, eventNameSid)
            }
            RtrpConstants.RECORD_STRING_TABLE_APPEND -> {
                val countLong = cur.readUvarint32()
                if (countLong > RtrpConstants.MAX_STRINGS_PER_APPEND.toLong()) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "strings count exceeded limit")
                }
                val count = countLong.toInt()
                val strings = ArrayList<String>(minOf(count, 256))
                repeat(count) {
                    val byteLenLong = cur.readUvarint32()
                    if (byteLenLong > RtrpConstants.MAX_STRING_BYTE_LEN.toLong()) {
                        throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "string byte length exceeded limit")
                    }
                    val bounds = cur.readExactSliceBounds(byteLenLong)
                    strings.add(decodeUtf8Strict(buf, bounds.first, bounds.second))
                }
                RecordPayload.StringTableAppend(strings)
            }
            else -> throw RtrpException(RtrpErrorCode.INVALID_ENUM_VALUE, "unexpected record type: $recordType")
        }

        if (cur.remaining() > 0) {
            throw RtrpException(
                RtrpErrorCode.TRAILING_RECORD_BYTES,
                "trailing ${cur.remaining()} unconsumed bytes inside record type 0x${recordType.toString(16)}",
            )
        }
        return payload
    }

    // -----------------------------------------------------------------------
    // Logical Payload Encoding & Decoding
    // -----------------------------------------------------------------------

    fun encodePayloadRaw(payload: RtrpPayload): ByteArray {
        return when (payload) {
            is RtrpPayload.Mobile -> {
                if (payload.records.size > RtrpConstants.MAX_RECORDS_PER_CHUNK) {
                    throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "records count exceeded limit")
                }
                val out = ByteArrayOutputStream(maxOf(64, payload.records.size * 32))
                for (rec in payload.records) {
                    val recBody = ByteArrayOutputStream(64)
                    encodeRecordPayload(rec.payload, recBody)
                    val bodyBytes = recBody.toByteArray()

                    writeU8(out, rec.payload.recordType, "record_type")
                    RtrpVarint.encodeUvarint(rec.deltaTsMs.toULong(), out)
                    RtrpVarint.encodeUvarint32(bodyBytes.size, out)
                    out.write(bodyBytes)
                }
                out.toByteArray()
            }
            is RtrpPayload.WebNdjson -> {
                val out = ByteArrayOutputStream()
                for (line in payload.lines) {
                    if (line.isEmpty() || line.contains('\n') || line.contains('\r')) {
                        throw RtrpException(
                            RtrpErrorCode.INVALID_NDJSON,
                            "NDJSON line must be non-empty without embedded newlines",
                        )
                    }
                    val lineBytes = encodeUtf8Strict(line)
                    validateJsonObjectLine(line)
                    out.write(lineBytes)
                    out.write(0x0A)
                }
                out.toByteArray()
            }
        }
    }

    fun decodePayloadRaw(captureMode: CaptureMode, raw: ByteArray): RtrpPayload {
        if (captureMode == CaptureMode.WEB_RRWEB_NDJSON) {
            val text = decodeUtf8Strict(raw)
            if (text.isEmpty()) {
                return RtrpPayload.WebNdjson(emptyList())
            }
            val stripped = if (text.endsWith('\n')) text.substring(0, text.length - 1) else text
            val rawLines = stripped.split('\n')
            val lines = ArrayList<String>(rawLines.size)
            for (rl in rawLines) {
                val line = if (rl.endsWith('\r')) rl.substring(0, rl.length - 1) else rl
                validateJsonObjectLine(line)
                lines.add(line)
            }
            return RtrpPayload.WebNdjson(lines)
        }

        val cur = ByteCursor(raw)
        val records = ArrayList<RtrpRecord>()
        while (cur.remaining() > 0) {
            if (records.size >= RtrpConstants.MAX_RECORDS_PER_CHUNK) {
                throw RtrpException(RtrpErrorCode.COLLECTION_LIMIT_EXCEEDED, "records count exceeded limit")
            }
            val recordType = cur.readU8()
            val deltaTsMs = cur.readUvarint64()
            val payloadLen = cur.readUvarint32()
            val bounds = cur.readExactSliceBounds(payloadLen)
            val recPayload = decodeRecordPayload(recordType, raw, bounds.first, bounds.second)
            records.add(RtrpRecord(deltaTsMs, recPayload))
        }
        return RtrpPayload.Mobile(records)
    }

    // -----------------------------------------------------------------------
    // Envelope Encoding, O(1) Header Validation, Chunk & Stream Decoding
    // -----------------------------------------------------------------------

    private fun encodeEnvelopeWithCompressed(
        header: RtrpHeader,
        sdkVerBytes: ByteArray,
        uncompressedLen: Int,
        compressed: ByteArray,
    ): ByteArray {
        val headerLen = RtrpConstants.RTRP_MIN_HEADER_LEN + sdkVerBytes.size + header.extensions.size
        if (headerLen > 0xFFFF) {
            throw RtrpException(RtrpErrorCode.HEADER_TOO_LONG, "header length $headerLen exceeds u16::MAX")
        }

        var flags = (header.compression.wireValue and 0x03) or ((header.captureMode.wireValue and 0x03) shl 2)
        if (header.hasCrc32) flags = flags or 0x10
        if (header.isFinal) flags = flags or 0x20
        if (header.hasFullSnapshot) flags = flags or 0x40

        val totalBody = RtrpConstants.RTRP_PREFIX_LEN + RtrpConstants.RTRP_HEADER_LEN_FIELD_SIZE + headerLen + compressed.size
        val out = ByteArrayOutputStream(totalBody + if (header.hasCrc32) RtrpConstants.RTRP_CRC32_LEN else 0)
        out.write(RtrpConstants.RTRP_MAGIC)
        out.write(RtrpConstants.RTRP_VERSION)
        out.write(flags)
        writeU16LE(out, headerLen, "header_len")
        out.write(RtrpHex.uuidToBytes(header.sessionId))
        out.write(RtrpHex.uuidToBytes(header.windowId))
        writeU32LE(out, header.chunkSeq, "chunk_seq")
        writeU64LE(out, header.baseTsMs)
        writeU64LE(out, header.endTsMs)
        writeU8(out, header.platform.wireValue, "platform")
        writeU16LE(out, header.viewportW, "viewport_w")
        writeU16LE(out, header.viewportH, "viewport_h")
        writeU16LE(out, header.densityX100, "density_x100")
        writeU8(out, header.orientation.wireValue, "orientation")
        writeU8(out, sdkVerBytes.size, "sdk_ver_len")
        out.write(sdkVerBytes)
        writeU32LE(out, uncompressedLen.toLong(), "uncompressed_len")
        writeU32LE(out, compressed.size.toLong(), "compressed_len")
        out.write(header.extensions)
        out.write(compressed)

        val bodyBytes = out.toByteArray()
        if (!header.hasCrc32) {
            return bodyBytes
        }

        val frame = ByteArray(bodyBytes.size + RtrpConstants.RTRP_CRC32_LEN)
        System.arraycopy(bodyBytes, 0, frame, 0, bodyBytes.size)
        val crc = RtrpCrc32.compute(bodyBytes)
        val off = bodyBytes.size
        frame[off] = (crc and 0xFFL).toByte()
        frame[off + 1] = ((crc ushr 8) and 0xFFL).toByte()
        frame[off + 2] = ((crc ushr 16) and 0xFFL).toByte()
        frame[off + 3] = ((crc ushr 24) and 0xFFL).toByte()
        return frame
    }

    /** Encodes a complete [RtrpChunk] into canonical `RTRP` v1 wire bytes. */
    fun encodeChunk(chunk: RtrpChunk): ByteArray {
        val header = chunk.header
        val payload = chunk.payload
        val isWeb = header.captureMode == CaptureMode.WEB_RRWEB_NDJSON
        if (isWeb != (payload is RtrpPayload.WebNdjson)) {
            throw RtrpException(RtrpErrorCode.PAYLOAD_MODE_MISMATCH, "payload variant does not match header capture_mode")
        }
        if (header.endTsMs.toULong() < header.baseTsMs.toULong()) {
            throw RtrpException(RtrpErrorCode.INVALID_TIME_RANGE, "end_ts_ms < base_ts_ms")
        }
        val sdkVerBytes = encodeUtf8Strict(header.sdkVer)
        if (sdkVerBytes.size > RtrpConstants.MAX_SDK_VER_LEN) {
            throw RtrpException(RtrpErrorCode.SDK_VERSION_TOO_LONG, "sdk_ver exceeds MAX_SDK_VER_LEN")
        }

        val rawPayload = encodePayloadRaw(payload)
        if (rawPayload.size > RtrpConstants.MAX_UNCOMPRESSED_LEN) {
            throw RtrpException(RtrpErrorCode.UNCOMPRESSED_TOO_LARGE, "uncompressed payload exceeds hard cap")
        }

        val compressed = RtrpCompression.compress(rawPayload, header.compression)
        if (compressed.size > RtrpConstants.MAX_COMPRESSED_LEN) {
            throw RtrpException(RtrpErrorCode.COMPRESSED_TOO_LARGE, "compressed payload exceeds hard cap")
        }

        return encodeEnvelopeWithCompressed(header, sdkVerBytes, rawPayload.size, compressed)
    }

    /**
     * O(1) header parser enforcing magic, version, flags, field bounds, and zip-bomb caps
     * BEFORE total frame truncation checks and WITHOUT decompressing the payload.
     */
    fun parseHeader(bytes: ByteArray, offset: Int = 0, length: Int = bytes.size - offset): RtrpWireHeader {
        val minPrefixAndLen = RtrpConstants.RTRP_PREFIX_LEN + RtrpConstants.RTRP_HEADER_LEN_FIELD_SIZE
        if (length < minPrefixAndLen) {
            throw RtrpException(RtrpErrorCode.TRUNCATED, "truncated RTRP prefix")
        }

        if (bytes[offset] != RtrpConstants.RTRP_MAGIC[0] ||
            bytes[offset + 1] != RtrpConstants.RTRP_MAGIC[1] ||
            bytes[offset + 2] != RtrpConstants.RTRP_MAGIC[2] ||
            bytes[offset + 3] != RtrpConstants.RTRP_MAGIC[3]
        ) {
            throw RtrpException(RtrpErrorCode.INVALID_MAGIC, "invalid RTRP magic bytes")
        }

        val version = bytes[offset + 4].toInt() and 0xFF
        if (version != RtrpConstants.RTRP_VERSION) {
            throw RtrpException(RtrpErrorCode.UNSUPPORTED_VERSION, "unsupported RTRP version: $version")
        }

        val flags = bytes[offset + 5].toInt() and 0xFF
        if ((flags and 0x80) != 0) {
            throw RtrpException(RtrpErrorCode.RESERVED_FLAG_BIT_SET, "reserved prefix flag bit set")
        }

        val compression = Compression.fromWire(flags and 0x03)
        val captureMode = CaptureMode.fromWire((flags ushr 2) and 0x03)
        val hasCrc32 = (flags and 0x10) != 0
        val isFinal = (flags and 0x20) != 0
        val hasFullSnapshot = (flags and 0x40) != 0

        val headerLen = readU16LE(bytes, offset + 6)
        if (headerLen < RtrpConstants.RTRP_MIN_HEADER_LEN) {
            throw RtrpException(RtrpErrorCode.HEADER_TOO_SHORT, "header_len $headerLen < ${RtrpConstants.RTRP_MIN_HEADER_LEN}")
        }

        val payloadOffset = minPrefixAndLen + headerLen
        if (length < payloadOffset) {
            throw RtrpException(RtrpErrorCode.TRUNCATED, "truncated RTRP header")
        }

        val hStart = offset + minPrefixAndLen
        val sessionId = RtrpHex.bytesToUuid(bytes, hStart)
        val windowId = RtrpHex.bytesToUuid(bytes, hStart + 16)
        val chunkSeq = readU32LE(bytes, hStart + 32)
        val baseTsMs = readU64LE(bytes, hStart + 36)
        val endTsMs = readU64LE(bytes, hStart + 44)
        if (endTsMs.toULong() < baseTsMs.toULong()) {
            throw RtrpException(RtrpErrorCode.INVALID_TIME_RANGE, "end_ts_ms < base_ts_ms")
        }

        val platform = Platform.fromWire(bytes[hStart + 52].toInt() and 0xFF)
        val viewportW = readU16LE(bytes, hStart + 53)
        val viewportH = readU16LE(bytes, hStart + 55)
        val densityX100 = readU16LE(bytes, hStart + 57)
        val orientation = Orientation.fromWire(bytes[hStart + 59].toInt() and 0xFF)

        val sdkVerLen = bytes[hStart + 60].toInt() and 0xFF
        if (sdkVerLen > RtrpConstants.MAX_SDK_VER_LEN) {
            throw RtrpException(RtrpErrorCode.SDK_VERSION_TOO_LONG, "sdk_ver length $sdkVerLen exceeds max")
        }

        val minRequired = RtrpConstants.RTRP_MIN_HEADER_LEN + sdkVerLen
        if (headerLen < minRequired) {
            throw RtrpException(RtrpErrorCode.HEADER_TOO_SHORT, "header_len $headerLen < $minRequired")
        }

        val sdkVerEnd = hStart + 61 + sdkVerLen
        val sdkVer = decodeUtf8Strict(bytes, hStart + 61, sdkVerEnd)
        val uncompressedLenLong = readU32LE(bytes, sdkVerEnd)
        val compressedLenLong = readU32LE(bytes, sdkVerEnd + 4)

        // O(1) Zip-bomb caps MUST run BEFORE frame truncation check!
        if (uncompressedLenLong > RtrpConstants.MAX_UNCOMPRESSED_LEN.toLong()) {
            throw RtrpException(RtrpErrorCode.UNCOMPRESSED_TOO_LARGE, "uncompressed_len $uncompressedLenLong exceeds hard cap")
        }
        if (compressedLenLong > RtrpConstants.MAX_COMPRESSED_LEN.toLong()) {
            throw RtrpException(RtrpErrorCode.COMPRESSED_TOO_LARGE, "compressed_len $compressedLenLong exceeds hard cap")
        }
        if (compression == Compression.NONE && compressedLenLong != uncompressedLenLong) {
            throw RtrpException(RtrpErrorCode.LENGTH_MISMATCH, "none compression length mismatch")
        }

        val uncompressedLen = uncompressedLenLong.toInt()
        val compressedLen = compressedLenLong.toInt()
        val extStart = sdkVerEnd + 8
        val extEnd = offset + payloadOffset
        val extensions = if (extEnd > extStart) bytes.copyOfRange(extStart, extEnd) else ByteArray(0)

        val totalWireLen = payloadOffset + compressedLen + if (hasCrc32) RtrpConstants.RTRP_CRC32_LEN else 0
        if (length < totalWireLen) {
            throw RtrpException(RtrpErrorCode.TRUNCATED, "truncated RTRP frame: expected $totalWireLen, got $length")
        }

        return RtrpWireHeader(
            meta = RtrpHeader(
                compression = compression,
                captureMode = captureMode,
                hasCrc32 = hasCrc32,
                isFinal = isFinal,
                hasFullSnapshot = hasFullSnapshot,
                sessionId = sessionId,
                windowId = windowId,
                chunkSeq = chunkSeq,
                baseTsMs = baseTsMs,
                endTsMs = endTsMs,
                platform = platform,
                viewportW = viewportW,
                viewportH = viewportH,
                densityX100 = densityX100,
                orientation = orientation,
                sdkVer = sdkVer,
                extensions = extensions,
            ),
            headerLen = headerLen,
            uncompressedLen = uncompressedLen,
            compressedLen = compressedLen,
            payloadOffset = payloadOffset,
            totalWireLen = totalWireLen,
        )
    }

    private fun verifyCrc(bytes: ByteArray, offset: Int, wh: RtrpWireHeader) {
        if (wh.meta.hasCrc32) {
            val payloadEnd = offset + wh.payloadOffset + wh.compressedLen
            val expected = readU32LE(bytes, payloadEnd)
            val actual = RtrpCrc32.compute(bytes, offset, payloadEnd)
            if (actual != expected) {
                throw RtrpException(RtrpErrorCode.CRC_MISMATCH, "CRC-32 mismatch: expected $expected, actual $actual")
            }
        }
    }

    /** O(1) ingest validation verifying exact frame bounds, header caps, and CRC-32 BEFORE decompression. */
    fun validateHeaderAndCrc(bytes: ByteArray): RtrpWireHeader {
        val wh = parseHeader(bytes, 0, bytes.size)
        if (bytes.size > wh.totalWireLen) {
            throw RtrpException(RtrpErrorCode.TRAILING_BYTES, "unexpected trailing bytes after RTRP frame")
        }
        verifyCrc(bytes, 0, wh)
        return wh
    }

    private fun decodeValidatedFrame(bytes: ByteArray, offset: Int, wh: RtrpWireHeader): RtrpDecodedDetailed {
        val payloadStart = offset + wh.payloadOffset
        val payloadEnd = payloadStart + wh.compressedLen
        val compressed = bytes.copyOfRange(payloadStart, payloadEnd)
        val rawPayload = RtrpCompression.decompress(compressed, wh.meta.compression, wh.uncompressedLen)
        val payload = decodePayloadRaw(wh.meta.captureMode, rawPayload)
        return RtrpDecodedDetailed(
            wireHeader = wh,
            chunk = RtrpChunk(wh.meta, payload),
            rawPayload = rawPayload,
        )
    }

    /** Decodes a single exact `RTRP` v1 chunk, returning wire header, logical chunk, and raw decompressed payload. */
    fun decodeChunkDetailed(bytes: ByteArray): RtrpDecodedDetailed {
        val wh = validateHeaderAndCrc(bytes)
        return decodeValidatedFrame(bytes, 0, wh)
    }

    /** Decodes a single exact `RTRP` v1 chunk (rejecting trailing bytes). */
    fun decodeChunk(bytes: ByteArray): RtrpChunk = decodeChunkDetailed(bytes).chunk

    /** Decodes the first `RTRP` v1 chunk from a stream buffer starting at [offset]. */
    fun decodeChunkPrefix(bytes: ByteArray, offset: Int = 0): DecodedChunkPrefix {
        val wh = parseHeader(bytes, offset, bytes.size - offset)
        verifyCrc(bytes, offset, wh)
        val decoded = decodeValidatedFrame(bytes, offset, wh)
        return DecodedChunkPrefix(decoded.chunk, wh.totalWireLen)
    }

    /** Decodes zero or more back-to-back concatenated `RTRP` v1 chunks. */
    fun decodeStream(bytes: ByteArray): List<RtrpChunk> {
        val chunks = ArrayList<RtrpChunk>()
        var offset = 0
        while (offset < bytes.size) {
            val prefix = decodeChunkPrefix(bytes, offset)
            chunks.add(prefix.chunk)
            offset += prefix.bytesConsumed
        }
        return chunks
    }

    /** Re-encodes a validated `RTRP` v1 chunk under a target [Compression] codec preserving exact raw payload bytes. */
    fun transcodeCompression(bytes: ByteArray, target: Compression): ByteArray {
        val detailed = decodeChunkDetailed(bytes)
        if (detailed.wireHeader.meta.compression == target) {
            return bytes.copyOf()
        }
        val compressed = RtrpCompression.compress(detailed.rawPayload, target)
        if (compressed.size > RtrpConstants.MAX_COMPRESSED_LEN) {
            throw RtrpException(RtrpErrorCode.COMPRESSED_TOO_LARGE, "transcoded payload exceeds hard cap")
        }
        val nextHeader = detailed.wireHeader.meta.copy(compression = target)
        val sdkVerBytes = encodeUtf8Strict(nextHeader.sdkVer)
        return encodeEnvelopeWithCompressed(nextHeader, sdkVerBytes, detailed.wireHeader.uncompressedLen, compressed)
    }
}
