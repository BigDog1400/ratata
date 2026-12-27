import Foundation

/// Complete RTRP v1 binary encoder, O(1) header/CRC validator, decoder, stream decoder, and transcoder.
/// Bit-for-bit aligned with `docs/protocol.md §4`, `crates/ratata-core/src/rtrp.rs`,
/// and `packages/replay-protocol/src/codec.ts`.
public enum RtrpCodec {
    // =========================================================================
    // Strict RFC 3629 Pure-Swift UTF-8 Validator & Decoder
    // =========================================================================

    /// Strictly validates RFC 3629 UTF-8 bytes (rejecting overlong sequences, UTF-16 surrogates,
    /// codepoints > U+10FFFF, stray continuations, and truncated multi-byte sequences) before decoding.
    public static func decodeUtf8Strict(_ slice: ArraySlice<UInt8>) throws -> String {
        var i = slice.startIndex
        let end = slice.endIndex
        while i < end {
            let b0 = slice[i]
            if b0 <= 0x7F {
                i += 1
            } else if b0 >= 0xC2 && b0 <= 0xDF {
                guard i + 1 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 2-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                guard (b1 & 0xC0) == 0x80 else {
                    throw RtrpError(.invalidUtf8, "invalid UTF-8 continuation byte")
                }
                i += 2
            } else if b0 == 0xE0 {
                guard i + 2 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 3-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                let b2 = slice[i + 2]
                guard (b1 >= 0xA0 && b1 <= 0xBF) && ((b2 & 0xC0) == 0x80) else {
                    throw RtrpError(.invalidUtf8, "overlong or invalid 3-byte UTF-8 sequence")
                }
                i += 3
            } else if (b0 >= 0xE1 && b0 <= 0xEC) || (b0 >= 0xEE && b0 <= 0xEF) {
                guard i + 2 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 3-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                let b2 = slice[i + 2]
                guard ((b1 & 0xC0) == 0x80) && ((b2 & 0xC0) == 0x80) else {
                    throw RtrpError(.invalidUtf8, "invalid 3-byte UTF-8 continuation byte")
                }
                i += 3
            } else if b0 == 0xED {
                guard i + 2 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 3-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                let b2 = slice[i + 2]
                guard (b1 >= 0x80 && b1 <= 0x9F) && ((b2 & 0xC0) == 0x80) else {
                    throw RtrpError(.invalidUtf8, "UTF-16 surrogate codepoint forbidden in UTF-8")
                }
                i += 3
            } else if b0 == 0xF0 {
                guard i + 3 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 4-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                let b2 = slice[i + 2]
                let b3 = slice[i + 3]
                guard (b1 >= 0x90 && b1 <= 0xBF) && ((b2 & 0xC0) == 0x80) && ((b3 & 0xC0) == 0x80) else {
                    throw RtrpError(.invalidUtf8, "overlong or invalid 4-byte UTF-8 sequence")
                }
                i += 4
            } else if b0 >= 0xF1 && b0 <= 0xF3 {
                guard i + 3 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 4-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                let b2 = slice[i + 2]
                let b3 = slice[i + 3]
                guard ((b1 & 0xC0) == 0x80) && ((b2 & 0xC0) == 0x80) && ((b3 & 0xC0) == 0x80) else {
                    throw RtrpError(.invalidUtf8, "invalid 4-byte UTF-8 continuation byte")
                }
                i += 4
            } else if b0 == 0xF4 {
                guard i + 3 < end else {
                    throw RtrpError(.invalidUtf8, "truncated 4-byte UTF-8 sequence")
                }
                let b1 = slice[i + 1]
                let b2 = slice[i + 2]
                let b3 = slice[i + 3]
                guard (b1 >= 0x80 && b1 <= 0x8F) && ((b2 & 0xC0) == 0x80) && ((b3 & 0xC0) == 0x80) else {
                    throw RtrpError(.invalidUtf8, "UTF-8 codepoint exceeds U+10FFFF")
                }
                i += 4
            } else {
                throw RtrpError(.invalidUtf8, "invalid UTF-8 leading byte 0x\(String(b0, radix: 16))")
            }
        }
        return String(decoding: slice, as: UTF8.self)
    }

    public static func decodeUtf8Strict(_ bytes: [UInt8]) throws -> String {
        return try decodeUtf8Strict(bytes[...])
    }

    // =========================================================================
    // Little-Endian Integer Helpers & ByteCursor
    // =========================================================================

    @inline(__always)
    private static func readU16LE(_ buf: [UInt8], _ offset: Int) -> UInt16 {
        return UInt16(buf[offset]) | (UInt16(buf[offset + 1]) &<< 8)
    }

    @inline(__always)
    private static func readU32LE(_ buf: [UInt8], _ offset: Int) -> UInt32 {
        return UInt32(buf[offset]) |
            (UInt32(buf[offset + 1]) &<< 8) |
            (UInt32(buf[offset + 2]) &<< 16) |
            (UInt32(buf[offset + 3]) &<< 24)
    }

    @inline(__always)
    private static func readU64LE(_ buf: [UInt8], _ offset: Int) -> UInt64 {
        let lo = UInt64(readU32LE(buf, offset))
        let hi = UInt64(readU32LE(buf, offset + 4))
        return lo | (hi &<< 32)
    }

    @inline(__always)
    private static func pushU16LE(_ out: inout [UInt8], _ v: UInt16) {
        out.append(UInt8(v & 0xFF))
        out.append(UInt8((v &>> 8) & 0xFF))
    }

    @inline(__always)
    private static func pushU32LE(_ out: inout [UInt8], _ v: UInt32) {
        out.append(UInt8(v & 0xFF))
        out.append(UInt8((v &>> 8) & 0xFF))
        out.append(UInt8((v &>> 16) & 0xFF))
        out.append(UInt8((v &>> 24) & 0xFF))
    }

    @inline(__always)
    private static func pushU64LE(_ out: inout [UInt8], _ v: UInt64) {
        pushU32LE(&out, UInt32(truncatingIfNeeded: v))
        pushU32LE(&out, UInt32(truncatingIfNeeded: v &>> 32))
    }

    private struct ByteCursor {
        let buf: [UInt8]
        var pos: Int
        let end: Int

        init(_ buf: [UInt8], start: Int = 0, end: Int? = nil) {
            self.buf = buf
            self.pos = start
            self.end = end ?? buf.count
        }

        var remaining: Int { max(0, end - pos) }

        mutating func readU8() throws -> UInt8 {
            guard pos < end else {
                throw RtrpError(.unexpectedEof, "unexpected EOF reading UInt8")
            }
            let v = buf[pos]
            pos += 1
            return v
        }

        mutating func readU16LE() throws -> UInt16 {
            let s = try advance(2)
            return RtrpCodec.readU16LE(buf, s)
        }

        mutating func readU32LE() throws -> UInt32 {
            let s = try advance(4)
            return RtrpCodec.readU32LE(buf, s)
        }

        mutating func readExactSlice(_ len: Int) throws -> ArraySlice<UInt8> {
            let s = try advance(len)
            return buf[s..<(s + len)]
        }

        mutating func readUvarint64() throws -> UInt64 {
            let sliceEnd = end
            var val: UInt64 = 0
            for i in 0..<RtrpConstants.maxVarintLen {
                let idx = pos + i
                if idx >= sliceEnd {
                    throw RtrpError(.unexpectedEof, "unexpected EOF decoding uvarint")
                }
                let byte = buf[idx]
                if i == 9 && byte > 0x01 {
                    throw RtrpError(.varintOverflow, "LEB128 varint overflow (> 64 bits)")
                }
                val |= UInt64(byte & 0x7F) &<< UInt64(i * 7)
                if (byte & 0x80) == 0 {
                    pos = idx + 1
                    return val
                }
            }
            throw RtrpError(.varintOverflow, "LEB128 varint overflow (> 64 bits)")
        }

        mutating func readUvarint32() throws -> UInt32 {
            let v = try readUvarint64()
            if v > UInt64(UInt32.max) {
                throw RtrpError(.integerOutOfRange, "uvarint32 exceeded UInt32.max")
            }
            return UInt32(v)
        }

        mutating func readSvarint64() throws -> Int64 {
            let u = try readUvarint64()
            return RtrpVarint.zigzagDecode(u)
        }

        mutating func readSvarint32() throws -> Int32 {
            let v = try readSvarint64()
            if v < Int64(Int32.min) || v > Int64(Int32.max) {
                throw RtrpError(.integerOutOfRange, "svarint32 out of Int32 range")
            }
            return Int32(v)
        }

        private mutating func advance(_ len: Int) throws -> Int {
            guard len >= 0 && pos <= end - len else {
                throw RtrpError(.unexpectedEof, "unexpected EOF reading \(len) bytes")
            }
            let start = pos
            pos += len
            return start
        }
    }

    // =========================================================================
    // WireframeNode & NodeUpdate Codecs
    // =========================================================================

    private static func encodeWireframeNode(_ node: WireframeNode, into out: inout [UInt8]) throws {
        if node.masked && node.text != nil {
            throw RtrpError(.privacyViolation, "privacy invariant violated for node_id=\(node.nodeId)")
        }
        let flags = node.flagsU16()
        RtrpVarint.encodeUvarint32(node.nodeId, into: &out)
        RtrpVarint.encodeUvarint32(node.parentId, into: &out)
        out.append(node.kind.wireValue)
        pushU16LE(&out, flags)
        RtrpVarint.encodeSvarint32(node.x, into: &out)
        RtrpVarint.encodeSvarint32(node.y, into: &out)
        RtrpVarint.encodeUvarint32(node.w, into: &out)
        RtrpVarint.encodeUvarint32(node.h, into: &out)

        if let bg = node.bgRgba { pushU32LE(&out, bg) }
        if let fg = node.fgRgba { pushU32LE(&out, fg) }
        if let border = node.border {
            pushU32LE(&out, border.rgba)
            out.append(border.widthDp)
        }
        if let radius = node.radiusDp { out.append(radius) }
        if let opacity = node.opacity { out.append(opacity) }
        if let text = node.text {
            RtrpVarint.encodeUvarint32(text.textSid, into: &out)
            out.append(text.fontSp)
            out.append(text.style)
        }
        if let scroll = node.scroll {
            RtrpVarint.encodeSvarint32(scroll.x, into: &out)
            RtrpVarint.encodeSvarint32(scroll.y, into: &out)
        }
        if let testIdSid = node.testIdSid {
            RtrpVarint.encodeUvarint32(testIdSid, into: &out)
        }
        if let reason = node.maskReason {
            out.append(reason.wireValue)
        }
    }

    private static func decodeWireframeNode(_ cur: inout ByteCursor) throws -> WireframeNode {
        let nodeId = try cur.readUvarint32()
        let parentId = try cur.readUvarint32()
        let kind = NodeKind.fromWire(try cur.readU8())
        let flags = try cur.readU16LE()

        if (flags & RtrpConstants.nodeFlagMasked) != 0 && (flags & RtrpConstants.nodeFlagHasText) != 0 {
            throw RtrpError(.privacyViolation, "privacy invariant violated for node_id=\(nodeId)")
        }

        let x = try cur.readSvarint32()
        let y = try cur.readSvarint32()
        let w = try cur.readUvarint32()
        let h = try cur.readUvarint32()

        let bgRgba: UInt32? = (flags & RtrpConstants.nodeFlagHasBg) != 0 ? try cur.readU32LE() : nil
        let fgRgba: UInt32? = (flags & RtrpConstants.nodeFlagHasFg) != 0 ? try cur.readU32LE() : nil
        let border: NodeBorder? = (flags & RtrpConstants.nodeFlagHasBorder) != 0
            ? NodeBorder(rgba: try cur.readU32LE(), widthDp: try cur.readU8())
            : nil
        let radiusDp: UInt8? = (flags & RtrpConstants.nodeFlagHasRadius) != 0 ? try cur.readU8() : nil
        let opacity: UInt8? = (flags & RtrpConstants.nodeFlagOpacityLt1) != 0 ? try cur.readU8() : nil
        let text: NodeText? = (flags & RtrpConstants.nodeFlagHasText) != 0
            ? NodeText(textSid: try cur.readUvarint32(), fontSp: try cur.readU8(), style: try cur.readU8())
            : nil
        let scroll: NodeScroll? = (flags & RtrpConstants.nodeFlagHasScroll) != 0
            ? NodeScroll(x: try cur.readSvarint32(), y: try cur.readSvarint32())
            : nil
        let testIdSid: UInt32? = (flags & RtrpConstants.nodeFlagHasTestId) != 0 ? try cur.readUvarint32() : nil
        let maskReason: MaskReason? = (flags & RtrpConstants.nodeFlagHasMaskReason) != 0
            ? MaskReason.fromWire(try cur.readU8())
            : nil

        return WireframeNode(
            nodeId: nodeId,
            parentId: parentId,
            kind: kind,
            visible: (flags & RtrpConstants.nodeFlagVisible) != 0,
            masked: (flags & RtrpConstants.nodeFlagMasked) != 0,
            clipped: (flags & RtrpConstants.nodeFlagClipped) != 0,
            clickable: (flags & RtrpConstants.nodeFlagClickable) != 0,
            focused: (flags & RtrpConstants.nodeFlagFocused) != 0,
            checked: (flags & RtrpConstants.nodeFlagChecked) != 0,
            disabled: (flags & RtrpConstants.nodeFlagDisabled) != 0,
            x: x,
            y: y,
            w: w,
            h: h,
            bgRgba: bgRgba,
            fgRgba: fgRgba,
            border: border,
            radiusDp: radiusDp,
            opacity: opacity,
            text: text,
            scroll: scroll,
            testIdSid: testIdSid,
            maskReason: maskReason
        )
    }

    private static func encodeNodeUpdate(_ upd: NodeUpdate, into out: inout [UInt8]) throws {
        try upd.validateConsistency()
        let mask = upd.changedMask()
        RtrpVarint.encodeUvarint32(upd.nodeId, into: &out)
        pushU16LE(&out, mask)

        if let parentId = upd.parentId { RtrpVarint.encodeUvarint32(parentId, into: &out) }
        if let kind = upd.kind { out.append(kind.wireValue) }
        if let flags = upd.flags { pushU16LE(&out, flags) }
        if let pos = upd.pos {
            RtrpVarint.encodeSvarint32(pos.x, into: &out)
            RtrpVarint.encodeSvarint32(pos.y, into: &out)
        }
        if let size = upd.size {
            RtrpVarint.encodeUvarint32(size.w, into: &out)
            RtrpVarint.encodeUvarint32(size.h, into: &out)
        }
        if let bg = upd.bgRgba { pushU32LE(&out, bg) }
        if let fg = upd.fgRgba { pushU32LE(&out, fg) }
        if let border = upd.border {
            pushU32LE(&out, border.rgba)
            out.append(border.widthDp)
        }
        if let radius = upd.radiusDp { out.append(radius) }
        if let opacity = upd.opacity { out.append(opacity) }
        if let text = upd.text {
            RtrpVarint.encodeUvarint32(text.textSid, into: &out)
            out.append(text.fontSp)
            out.append(text.style)
        }
        if let scroll = upd.scroll {
            RtrpVarint.encodeSvarint32(scroll.x, into: &out)
            RtrpVarint.encodeSvarint32(scroll.y, into: &out)
        }
        if let testIdSid = upd.testIdSid { RtrpVarint.encodeUvarint32(testIdSid, into: &out) }
        if let reason = upd.maskReason { out.append(reason.wireValue) }
    }

    private static func decodeNodeUpdate(_ cur: inout ByteCursor) throws -> NodeUpdate {
        let nodeId = try cur.readUvarint32()
        let mask = try cur.readU16LE()
        if (mask & RtrpConstants.chgReservedMask) != 0 {
            throw RtrpError(.reservedDeltaMaskBitSet, "reserved DeltaFrame changed_mask bit set")
        }

        let parentId: UInt32? = (mask & RtrpConstants.chgParent) != 0 ? try cur.readUvarint32() : nil
        let kind: NodeKind? = (mask & RtrpConstants.chgKind) != 0 ? NodeKind.fromWire(try cur.readU8()) : nil
        let flags: UInt16? = (mask & RtrpConstants.chgFlags) != 0 ? try cur.readU16LE() : nil
        let pos: NodePos? = (mask & RtrpConstants.chgPos) != 0
            ? NodePos(x: try cur.readSvarint32(), y: try cur.readSvarint32())
            : nil
        let size: NodeSize? = (mask & RtrpConstants.chgSize) != 0
            ? NodeSize(w: try cur.readUvarint32(), h: try cur.readUvarint32())
            : nil
        let bgRgba: UInt32? = (mask & RtrpConstants.chgBg) != 0 ? try cur.readU32LE() : nil
        let fgRgba: UInt32? = (mask & RtrpConstants.chgFg) != 0 ? try cur.readU32LE() : nil
        let border: NodeBorder? = (mask & RtrpConstants.chgBorder) != 0
            ? NodeBorder(rgba: try cur.readU32LE(), widthDp: try cur.readU8())
            : nil
        let radiusDp: UInt8? = (mask & RtrpConstants.chgRadius) != 0 ? try cur.readU8() : nil
        let opacity: UInt8? = (mask & RtrpConstants.chgOpacity) != 0 ? try cur.readU8() : nil
        let text: NodeText? = (mask & RtrpConstants.chgText) != 0
            ? NodeText(textSid: try cur.readUvarint32(), fontSp: try cur.readU8(), style: try cur.readU8())
            : nil
        let scroll: NodeScroll? = (mask & RtrpConstants.chgScroll) != 0
            ? NodeScroll(x: try cur.readSvarint32(), y: try cur.readSvarint32())
            : nil
        let testIdSid: UInt32? = (mask & RtrpConstants.chgTestId) != 0 ? try cur.readUvarint32() : nil
        let maskReason: MaskReason? = (mask & RtrpConstants.chgMaskReason) != 0
            ? MaskReason.fromWire(try cur.readU8())
            : nil

        let upd = NodeUpdate(
            nodeId: nodeId,
            parentId: parentId,
            kind: kind,
            flags: flags,
            pos: pos,
            size: size,
            bgRgba: bgRgba,
            fgRgba: fgRgba,
            border: border,
            radiusDp: radiusDp,
            opacity: opacity,
            text: text,
            scroll: scroll,
            testIdSid: testIdSid,
            maskReason: maskReason
        )
        try upd.validateConsistency()
        return upd
    }

    // =========================================================================
    // Record Payload Codecs
    // =========================================================================

    private static func encodeRecordPayload(_ payload: RecordPayload, into out: inout [UInt8]) throws {
        switch payload {
        case .sessionMeta(let os, let dev, let app, let ram, let df, let mp, let skew):
            RtrpVarint.encodeUvarint32(os, into: &out)
            RtrpVarint.encodeUvarint32(dev, into: &out)
            RtrpVarint.encodeUvarint32(app, into: &out)
            RtrpVarint.encodeUvarint32(ram, into: &out)
            out.append(df)
            out.append(mp)
            RtrpVarint.encodeSvarint(skew, into: &out)

        case .keyframe(let windows):
            if windows.count > RtrpConstants.maxWindowsPerKeyframe {
                throw RtrpError(.collectionLimitExceeded, "windows count exceeded limit")
            }
            RtrpVarint.encodeUvarint32(UInt32(windows.count), into: &out)
            for win in windows {
                if (win.winFlags & RtrpConstants.winFlagSecure) != 0 && !win.nodes.isEmpty {
                    throw RtrpError(.privacyViolation, "secure window must have zero nodes")
                }
                if win.nodes.count > RtrpConstants.maxNodesPerWindow {
                    throw RtrpError(.collectionLimitExceeded, "window nodes count exceeded limit")
                }
                RtrpVarint.encodeUvarint32(win.winId, into: &out)
                out.append(win.winFlags)
                RtrpVarint.encodeSvarint32(win.x, into: &out)
                RtrpVarint.encodeSvarint32(win.y, into: &out)
                RtrpVarint.encodeUvarint32(win.w, into: &out)
                RtrpVarint.encodeUvarint32(win.h, into: &out)
                out.append(win.dimAlpha)
                RtrpVarint.encodeUvarint32(UInt32(win.nodes.count), into: &out)
                for node in win.nodes {
                    try encodeWireframeNode(node, into: &out)
                }
            }

        case .deltaFrame(let winId, let removedIds, let addedNodes, let updatedNodes):
            if removedIds.count > RtrpConstants.maxNodesPerWindow {
                throw RtrpError(.collectionLimitExceeded, "removed_ids count exceeded limit")
            }
            if addedNodes.count > RtrpConstants.maxNodesPerWindow {
                throw RtrpError(.collectionLimitExceeded, "added_nodes count exceeded limit")
            }
            if updatedNodes.count > RtrpConstants.maxNodesPerWindow {
                throw RtrpError(.collectionLimitExceeded, "updated_nodes count exceeded limit")
            }
            RtrpVarint.encodeUvarint32(winId, into: &out)
            RtrpVarint.encodeUvarint32(UInt32(removedIds.count), into: &out)
            for id in removedIds { RtrpVarint.encodeUvarint32(id, into: &out) }
            RtrpVarint.encodeUvarint32(UInt32(addedNodes.count), into: &out)
            for node in addedNodes { try encodeWireframeNode(node, into: &out) }
            RtrpVarint.encodeUvarint32(UInt32(updatedNodes.count), into: &out)
            for upd in updatedNodes { try encodeNodeUpdate(upd, into: &out) }

        case .touchEvent(let phase, let ptr, let x, let y, let swipe, let target):
            out.append(phase.wireValue)
            out.append(ptr)
            RtrpVarint.encodeSvarint32(x, into: &out)
            RtrpVarint.encodeSvarint32(y, into: &out)
            if phase == .swipe {
                guard let sw = swipe else {
                    throw RtrpError(.invalidTouchSwipe, "swipe phase requires swipe details")
                }
                RtrpVarint.encodeSvarint32(sw.endXDp, into: &out)
                RtrpVarint.encodeSvarint32(sw.endYDp, into: &out)
                out.append(sw.direction.wireValue)
            } else if swipe != nil {
                throw RtrpError(.invalidTouchSwipe, "non-swipe phase must omit swipe details")
            }
            RtrpVarint.encodeUvarint32(target, into: &out)

        case .scrollEvent(let nodeId, let sx, let sy, let vh, let ch):
            RtrpVarint.encodeUvarint32(nodeId, into: &out)
            RtrpVarint.encodeSvarint32(sx, into: &out)
            RtrpVarint.encodeSvarint32(sy, into: &out)
            RtrpVarint.encodeUvarint32(vh, into: &out)
            RtrpVarint.encodeUvarint32(ch, into: &out)

        case .navigationEvent(let route, let prev, let navType):
            RtrpVarint.encodeUvarint32(route, into: &out)
            RtrpVarint.encodeUvarint32(prev, into: &out)
            out.append(navType.wireValue)

        case .viewportEvent(let w, let h, let ori, let kbv, let kbh, let st, let sb):
            pushU16LE(&out, w)
            pushU16LE(&out, h)
            out.append(ori.wireValue)
            out.append(kbv ? 1 : 0)
            pushU16LE(&out, kbh)
            out.append(st)
            out.append(sb)

        case .maskRegion(let winId, let boxes):
            if boxes.count > RtrpConstants.maxMaskRegionsPerRecord {
                throw RtrpError(.collectionLimitExceeded, "mask_regions count exceeded limit")
            }
            RtrpVarint.encodeUvarint32(winId, into: &out)
            RtrpVarint.encodeUvarint32(UInt32(boxes.count), into: &out)
            for box in boxes {
                RtrpVarint.encodeSvarint32(box.x, into: &out)
                RtrpVarint.encodeSvarint32(box.y, into: &out)
                RtrpVarint.encodeUvarint32(box.w, into: &out)
                RtrpVarint.encodeUvarint32(box.h, into: &out)
                out.append(box.reason.wireValue)
            }

        case .dirtyTileFrame(let winId, let fmt, let scale, let tiles):
            if tiles.count > RtrpConstants.maxTilesPerFrame {
                throw RtrpError(.collectionLimitExceeded, "tiles count exceeded limit")
            }
            RtrpVarint.encodeUvarint32(winId, into: &out)
            out.append(fmt.wireValue)
            pushU16LE(&out, scale)
            RtrpVarint.encodeUvarint32(UInt32(tiles.count), into: &out)
            for tile in tiles {
                pushU16LE(&out, tile.x)
                pushU16LE(&out, tile.y)
                pushU16LE(&out, tile.w)
                pushU16LE(&out, tile.h)
                RtrpVarint.encodeUvarint32(UInt32(tile.data.count), into: &out)
                out.append(contentsOf: tile.data)
            }

        case .lifecycleEvent(let state, let dropped):
            out.append(state.wireValue)
            RtrpVarint.encodeUvarint32(dropped, into: &out)

        case .customMarker(let uuid, let nameSid):
            let uuidBytes = try RtrpUuid.stringToBytes(uuid)
            out.append(contentsOf: uuidBytes)
            RtrpVarint.encodeUvarint32(nameSid, into: &out)

        case .stringTableAppend(let strings):
            if strings.count > RtrpConstants.maxStringsPerAppend {
                throw RtrpError(.collectionLimitExceeded, "strings count exceeded limit")
            }
            RtrpVarint.encodeUvarint32(UInt32(strings.count), into: &out)
            for str in strings {
                let bytes = Array(str.utf8)
                if bytes.count > RtrpConstants.maxStringByteLen {
                    throw RtrpError(.collectionLimitExceeded, "string byte length exceeded limit")
                }
                RtrpVarint.encodeUvarint32(UInt32(bytes.count), into: &out)
                out.append(contentsOf: bytes)
            }

        case .unknown(let rt, let raw):
            if RtrpConstants.isKnownRecordType(rt) {
                throw RtrpError(.invalidEnumValue, "unknown record must not use known record tag 0x\(String(rt, radix: 16))")
            }
            out.append(contentsOf: raw)
        }
    }

    private static func decodeRecordPayload(recordType: UInt8, buf: [UInt8], start: Int, end: Int) throws -> RecordPayload {
        var cur = ByteCursor(buf, start: start, end: end)
        let payload: RecordPayload

        switch recordType {
        case RtrpConstants.recordSessionMeta:
            payload = .sessionMeta(
                osVerSid: try cur.readUvarint32(),
                deviceModelSid: try cur.readUvarint32(),
                appVerSid: try cur.readUvarint32(),
                totalRamMb: try cur.readUvarint32(),
                deviceFlags: try cur.readU8(),
                maskPolicy: try cur.readU8(),
                clockSkewHintMs: try cur.readSvarint64()
            )

        case RtrpConstants.recordKeyframe:
            let winCount = Int(try cur.readUvarint32())
            if winCount > RtrpConstants.maxWindowsPerKeyframe {
                throw RtrpError(.collectionLimitExceeded, "windows count exceeded limit")
            }
            var windows = [WindowSnapshot]()
            windows.reserveCapacity(min(winCount, 16))
            for _ in 0..<winCount {
                let winId = try cur.readUvarint32()
                let winFlags = try cur.readU8()
                let x = try cur.readSvarint32()
                let y = try cur.readSvarint32()
                let w = try cur.readUvarint32()
                let h = try cur.readUvarint32()
                let dimAlpha = try cur.readU8()
                let nodeCount = Int(try cur.readUvarint32())
                if (winFlags & RtrpConstants.winFlagSecure) != 0 && nodeCount > 0 {
                    throw RtrpError(.privacyViolation, "secure window must have zero nodes")
                }
                if nodeCount > RtrpConstants.maxNodesPerWindow {
                    throw RtrpError(.collectionLimitExceeded, "window nodes count exceeded limit")
                }
                var nodes = [WireframeNode]()
                nodes.reserveCapacity(min(nodeCount, 256))
                for _ in 0..<nodeCount {
                    nodes.append(try decodeWireframeNode(&cur))
                }
                windows.append(WindowSnapshot(
                    winId: winId, winFlags: winFlags, x: x, y: y, w: w, h: h, dimAlpha: dimAlpha, nodes: nodes
                ))
            }
            payload = .keyframe(windows: windows)

        case RtrpConstants.recordDeltaFrame:
            let winId = try cur.readUvarint32()
            let removedCount = Int(try cur.readUvarint32())
            if removedCount > RtrpConstants.maxNodesPerWindow {
                throw RtrpError(.collectionLimitExceeded, "removed_ids count exceeded limit")
            }
            var removedIds = [UInt32]()
            removedIds.reserveCapacity(min(removedCount, 256))
            for _ in 0..<removedCount { removedIds.append(try cur.readUvarint32()) }

            let addedCount = Int(try cur.readUvarint32())
            if addedCount > RtrpConstants.maxNodesPerWindow {
                throw RtrpError(.collectionLimitExceeded, "added_nodes count exceeded limit")
            }
            var addedNodes = [WireframeNode]()
            addedNodes.reserveCapacity(min(addedCount, 256))
            for _ in 0..<addedCount { addedNodes.append(try decodeWireframeNode(&cur)) }

            let updatedCount = Int(try cur.readUvarint32())
            if updatedCount > RtrpConstants.maxNodesPerWindow {
                throw RtrpError(.collectionLimitExceeded, "updated_nodes count exceeded limit")
            }
            var updatedNodes = [NodeUpdate]()
            updatedNodes.reserveCapacity(min(updatedCount, 256))
            for _ in 0..<updatedCount { updatedNodes.append(try decodeNodeUpdate(&cur)) }

            payload = .deltaFrame(
                winId: winId,
                removedIds: removedIds,
                addedNodes: addedNodes,
                updatedNodes: updatedNodes
            )

        case RtrpConstants.recordTouchEvent:
            let phase = try TouchPhase.fromWire(try cur.readU8())
            let pointerId = try cur.readU8()
            let xDp = try cur.readSvarint32()
            let yDp = try cur.readSvarint32()
            var swipe: SwipeDetails? = nil
            if phase == .swipe {
                let ex = try cur.readSvarint32()
                let ey = try cur.readSvarint32()
                let dir = try SwipeDirection.fromWire(try cur.readU8())
                swipe = SwipeDetails(endXDp: ex, endYDp: ey, direction: dir)
            }
            let targetNodeId = try cur.readUvarint32()
            payload = .touchEvent(
                phase: phase, pointerId: pointerId, xDp: xDp, yDp: yDp, swipe: swipe, targetNodeId: targetNodeId
            )

        case RtrpConstants.recordScrollEvent:
            payload = .scrollEvent(
                nodeId: try cur.readUvarint32(),
                scrollX: try cur.readSvarint32(),
                scrollY: try cur.readSvarint32(),
                viewportH: try cur.readUvarint32(),
                contentH: try cur.readUvarint32()
            )

        case RtrpConstants.recordNavigationEvent:
            let routeSid = try cur.readUvarint32()
            let prevRouteSid = try cur.readUvarint32()
            let navType = try NavType.fromWire(try cur.readU8())
            payload = .navigationEvent(routeSid: routeSid, prevRouteSid: prevRouteSid, navType: navType)

        case RtrpConstants.recordViewportEvent:
            let wDp = try cur.readU16LE()
            let hDp = try cur.readU16LE()
            let orientation = try RtrpOrientation.fromWire(try cur.readU8())
            let kbRaw = try cur.readU8()
            if kbRaw > 1 {
                throw RtrpError(.invalidEnumValue, "invalid kb_visible: \(kbRaw)")
            }
            let kbHDp = try cur.readU16LE()
            let safeTop = try cur.readU8()
            let safeBottom = try cur.readU8()
            payload = .viewportEvent(
                wDp: wDp, hDp: hDp, orientation: orientation,
                kbVisible: kbRaw == 1, kbHDp: kbHDp, safeTop: safeTop, safeBottom: safeBottom
            )

        case RtrpConstants.recordMaskRegion:
            let winId = try cur.readUvarint32()
            let count = Int(try cur.readUvarint32())
            if count > RtrpConstants.maxMaskRegionsPerRecord {
                throw RtrpError(.collectionLimitExceeded, "mask_regions count exceeded limit")
            }
            var boxes = [MaskBox]()
            boxes.reserveCapacity(min(count, 64))
            for _ in 0..<count {
                boxes.append(MaskBox(
                    x: try cur.readSvarint32(),
                    y: try cur.readSvarint32(),
                    w: try cur.readUvarint32(),
                    h: try cur.readUvarint32(),
                    reason: MaskReason.fromWire(try cur.readU8())
                ))
            }
            payload = .maskRegion(winId: winId, boxes: boxes)

        case RtrpConstants.recordDirtyTileFrame:
            let winId = try cur.readUvarint32()
            let fmt = try TileFormat.fromWire(try cur.readU8())
            let scaleX100 = try cur.readU16LE()
            let tileCount = Int(try cur.readUvarint32())
            if tileCount > RtrpConstants.maxTilesPerFrame {
                throw RtrpError(.collectionLimitExceeded, "tiles count exceeded limit")
            }
            var tiles = [DirtyTile]()
            tiles.reserveCapacity(min(tileCount, 32))
            for _ in 0..<tileCount {
                let x = try cur.readU16LE()
                let y = try cur.readU16LE()
                let w = try cur.readU16LE()
                let h = try cur.readU16LE()
                let dataLen = Int(try cur.readUvarint32())
                let slice = try cur.readExactSlice(dataLen)
                tiles.append(DirtyTile(x: x, y: y, w: w, h: h, data: Array(slice)))
            }
            payload = .dirtyTileFrame(winId: winId, fmt: fmt, scaleX100: scaleX100, tiles: tiles)

        case RtrpConstants.recordLifecycleEvent:
            let state = try LifecycleState.fromWire(try cur.readU8())
            let droppedCount = try cur.readUvarint32()
            payload = .lifecycleEvent(state: state, droppedCount: droppedCount)

        case RtrpConstants.recordCustomMarker:
            let uuidSlice = try cur.readExactSlice(16)
            let eventUuid = RtrpUuid.bytesToString(Array(uuidSlice))
            let nameSid = try cur.readUvarint32()
            payload = .customMarker(eventUuid: eventUuid, eventNameSid: nameSid)

        case RtrpConstants.recordStringTableAppend:
            let count = Int(try cur.readUvarint32())
            if count > RtrpConstants.maxStringsPerAppend {
                throw RtrpError(.collectionLimitExceeded, "strings count exceeded limit")
            }
            var strings = [String]()
            strings.reserveCapacity(min(count, 128))
            for _ in 0..<count {
                let byteLen = Int(try cur.readUvarint32())
                if byteLen > RtrpConstants.maxStringByteLen {
                    throw RtrpError(.collectionLimitExceeded, "string byte length exceeded limit")
                }
                let slice = try cur.readExactSlice(byteLen)
                strings.append(try decodeUtf8Strict(slice))
            }
            payload = .stringTableAppend(strings: strings)

        default:
            return .unknown(recordType: recordType, rawPayload: Array(buf[start..<end]))
        }

        if cur.remaining > 0 {
            throw RtrpError(.trailingRecordBytes, "trailing unconsumed bytes inside record type 0x\(String(recordType, radix: 16))")
        }
        return payload
    }

    // =========================================================================
    // NDJSON Object Line Validation
    // =========================================================================

    private static func validateJsonObjectLine(_ line: String) throws {
        let utf8 = line.utf8
        if utf8.isEmpty || utf8.contains(0x0A) || utf8.contains(0x0D) {
            throw RtrpError(.invalidNdjson, "NDJSON line must be non-empty without embedded newlines")
        }
        if line.unicodeScalars.first == "\u{FEFF}" {
            throw RtrpError(.invalidNdjson, "NDJSON line must not begin with UTF-8 BOM")
        }
        let data = Data(utf8)
        let parsed: Any
        do {
            parsed = try JSONSerialization.jsonObject(with: data, options: [])
        } catch {
            throw RtrpError(.invalidNdjson, "malformed JSON in web rrweb NDJSON line")
        }
        guard parsed is [String: Any] else {
            throw RtrpError(.invalidNdjson, "NDJSON line must be a JSON object")
        }
    }

    // =========================================================================
    // Logical Payload Encode / Decode
    // =========================================================================

    public static func encodePayloadRaw(_ payload: RtrpPayload) throws -> [UInt8] {
        switch payload {
        case .mobile(let records):
            if records.count > RtrpConstants.maxRecordsPerChunk {
                throw RtrpError(.collectionLimitExceeded, "records count exceeded limit")
            }
            var out = [UInt8]()
            var bodyBuf = [UInt8]()
            for rec in records {
                if case .unknown(let rt, _) = rec.payload, RtrpConstants.isKnownRecordType(rt) {
                    throw RtrpError(.invalidEnumValue, "unknown record must not use known record tag")
                }
                bodyBuf.removeAll(keepingCapacity: true)
                try encodeRecordPayload(rec.payload, into: &bodyBuf)
                if bodyBuf.count > Int(UInt32.max) {
                    throw RtrpError(.integerOutOfRange, "record payload length exceeds UInt32.max")
                }
                out.append(rec.payload.recordType)
                RtrpVarint.encodeUvarint(rec.deltaTsMs, into: &out)
                RtrpVarint.encodeUvarint32(UInt32(bodyBuf.count), into: &out)
                out.append(contentsOf: bodyBuf)
            }
            return out

        case .webRrwebNdjson(let lines):
            var out = [UInt8]()
            for line in lines {
                try validateJsonObjectLine(line)
                out.append(contentsOf: line.utf8)
                out.append(0x0A)
            }
            return out
        }
    }

    public static func decodePayloadRaw(captureMode: RtrpCaptureMode, raw: [UInt8]) throws -> RtrpPayload {
        if captureMode == .webRrwebNdjson {
            // Validate strict RFC 3629 UTF-8 over the full payload first.
            _ = try decodeUtf8Strict(raw)
            if raw.isEmpty {
                return .webRrwebNdjson([])
            }
            // Strip at most one trailing LF (0x0A) byte and split on raw UTF-8 0x0A bytes
            // so "\r\n" is never treated as a single Swift extended grapheme cluster.
            let endIdx = raw.last == 0x0A ? (raw.count - 1) : raw.count
            var lines = [String]()
            var lineStart = 0
            var idx = 0
            while true {
                if idx == endIdx || raw[idx] == 0x0A {
                    var lineEnd = idx
                    if lineEnd > lineStart && raw[lineEnd - 1] == 0x0D {
                        lineEnd -= 1
                    }
                    let line = String(decoding: raw[lineStart..<lineEnd], as: UTF8.self)
                    try validateJsonObjectLine(line)
                    lines.append(line)
                    if idx == endIdx {
                        break
                    }
                    lineStart = idx + 1
                }
                idx += 1
            }
            return .webRrwebNdjson(lines)
        }

        var cur = ByteCursor(raw)
        var records = [RtrpRecord]()
        while cur.remaining > 0 {
            if records.count >= RtrpConstants.maxRecordsPerChunk {
                throw RtrpError(.collectionLimitExceeded, "records count exceeded limit")
            }
            let recordType = try cur.readU8()
            let deltaTsMs = try cur.readUvarint64()
            let payloadLen = Int(try cur.readUvarint32())
            let recStart = cur.pos
            _ = try cur.readExactSlice(payloadLen)
            let payload = try decodeRecordPayload(
                recordType: recordType,
                buf: raw,
                start: recStart,
                end: recStart + payloadLen
            )
            records.append(RtrpRecord(deltaTsMs: deltaTsMs, payload: payload))
        }
        return .mobile(records)
    }

    // =========================================================================
    // Envelope Encode / O(1) Header Parse / CRC / Decode / Stream / Transcode
    // =========================================================================

    private static func encodeEnvelopeWithCompressed(
        header: RtrpChunkHeader,
        uncompressedLen: Int,
        compressed: [UInt8]
    ) throws -> [UInt8] {
        let sdkVerBytes = Array(header.sdkVer.utf8)
        let headerLenInt = RtrpConstants.minHeaderLen + sdkVerBytes.count + header.extensions.count
        if headerLenInt > Int(UInt16.max) {
            throw RtrpError(.headerTooLong, "header length exceeds UInt16.max")
        }

        var flags: UInt8 = (header.compression.wireValue & 0x03) | ((header.captureMode.wireValue & 0x03) << 2)
        if header.hasCrc32 { flags |= 0x10 }
        if header.isFinal { flags |= 0x20 }
        if header.hasFullSnapshot { flags |= 0x40 }

        var frame = [UInt8]()
        frame.reserveCapacity(8 + headerLenInt + compressed.count + (header.hasCrc32 ? 4 : 0))
        frame.append(contentsOf: RtrpConstants.magic)
        frame.append(RtrpConstants.version)
        frame.append(flags)
        pushU16LE(&frame, UInt16(headerLenInt))
        frame.append(contentsOf: try RtrpUuid.stringToBytes(header.sessionId))
        frame.append(contentsOf: try RtrpUuid.stringToBytes(header.windowId))
        pushU32LE(&frame, header.chunkSeq)
        pushU64LE(&frame, header.baseTsMs)
        pushU64LE(&frame, header.endTsMs)
        frame.append(header.platform.wireValue)
        pushU16LE(&frame, header.viewportW)
        pushU16LE(&frame, header.viewportH)
        pushU16LE(&frame, header.densityX100)
        frame.append(header.orientation.wireValue)
        frame.append(UInt8(sdkVerBytes.count))
        frame.append(contentsOf: sdkVerBytes)
        pushU32LE(&frame, UInt32(uncompressedLen))
        pushU32LE(&frame, UInt32(compressed.count))
        frame.append(contentsOf: header.extensions)
        frame.append(contentsOf: compressed)

        if header.hasCrc32 {
            let crc = RtrpCrc32.hash(frame)
            pushU32LE(&frame, crc)
        }
        return frame
    }

    public static func encodeChunk(_ chunk: RtrpChunk) throws -> [UInt8] {
        let header = chunk.header
        let isWebHeader = header.captureMode == .webRrwebNdjson
        let isWebPayload: Bool
        switch chunk.payload {
        case .webRrwebNdjson: isWebPayload = true
        case .mobile: isWebPayload = false
        }
        if isWebHeader != isWebPayload {
            throw RtrpError(.payloadModeMismatch, "payload variant does not match header capture_mode")
        }
        if header.endTsMs < header.baseTsMs {
            throw RtrpError(.invalidTimeRange, "end_ts_ms must be >= base_ts_ms")
        }
        let sdkVerBytes = Array(header.sdkVer.utf8)
        if sdkVerBytes.count > RtrpConstants.maxSdkVerLen {
            throw RtrpError(.sdkVersionTooLong, "sdk_ver exceeds MAX_SDK_VER_LEN")
        }

        let rawPayload = try encodePayloadRaw(chunk.payload)
        if rawPayload.count > RtrpConstants.maxUncompressedLen {
            throw RtrpError(.uncompressedTooLarge, "uncompressed payload exceeds hard cap")
        }

        let compressed = RtrpCompressionCodec.compressPayload(rawPayload, compression: header.compression)
        if compressed.count > RtrpConstants.maxCompressedLen {
            throw RtrpError(.compressedTooLarge, "compressed payload exceeds hard cap")
        }

        return try encodeEnvelopeWithCompressed(
            header: header,
            uncompressedLen: rawPayload.count,
            compressed: compressed
        )
    }

    /// O(1) header parser enforcing magic, version, flags, field bounds, and hard caps
    /// BEFORE truncation checks and WITHOUT touching or decompressing the payload.
    public static func parseHeader(_ bytes: [UInt8], offset: Int = 0) throws -> RtrpWireHeader {
        guard offset >= 0 && offset <= bytes.count else {
            throw RtrpError(.truncated, "invalid RTRP header offset")
        }
        let available = bytes.count - offset
        let minPrefixAndLen = RtrpConstants.prefixLen + RtrpConstants.headerLenFieldSize
        if available < minPrefixAndLen {
            throw RtrpError(.truncated, "truncated RTRP prefix")
        }

        if bytes[offset] != RtrpConstants.magic[0] ||
            bytes[offset + 1] != RtrpConstants.magic[1] ||
            bytes[offset + 2] != RtrpConstants.magic[2] ||
            bytes[offset + 3] != RtrpConstants.magic[3] {
            throw RtrpError(.invalidMagic, "invalid RTRP magic bytes")
        }

        if bytes[offset + 4] != RtrpConstants.version {
            throw RtrpError(.unsupportedVersion, "unsupported RTRP version \(bytes[offset + 4])")
        }

        let flags = bytes[offset + 5]
        if (flags & 0x80) != 0 {
            throw RtrpError(.reservedFlagBitSet, "reserved prefix flag bit set")
        }

        let compression = try RtrpCompression.fromWire(flags & 0x03)
        let captureMode = try RtrpCaptureMode.fromWire((flags >> 2) & 0x03)
        let hasCrc32 = (flags & 0x10) != 0
        let isFinal = (flags & 0x20) != 0
        let hasFullSnapshot = (flags & 0x40) != 0

        let headerLen = readU16LE(bytes, offset + 6)
        if Int(headerLen) < RtrpConstants.minHeaderLen {
            throw RtrpError(.headerTooShort, "header_len smaller than minimum required")
        }

        let payloadOffset = minPrefixAndLen + Int(headerLen)
        if available < payloadOffset {
            throw RtrpError(.truncated, "truncated RTRP header")
        }

        let hBase = offset + minPrefixAndLen
        let sessionId = RtrpUuid.bytesToString(bytes, offset: hBase)
        let windowId = RtrpUuid.bytesToString(bytes, offset: hBase + 16)
        let chunkSeq = readU32LE(bytes, hBase + 32)
        let baseTsMs = readU64LE(bytes, hBase + 36)
        let endTsMs = readU64LE(bytes, hBase + 44)
        if endTsMs < baseTsMs {
            throw RtrpError(.invalidTimeRange, "end_ts_ms < base_ts_ms")
        }

        let platform = try RtrpPlatform.fromWire(bytes[hBase + 52])
        let viewportW = readU16LE(bytes, hBase + 53)
        let viewportH = readU16LE(bytes, hBase + 55)
        let densityX100 = readU16LE(bytes, hBase + 57)
        let orientation = try RtrpOrientation.fromWire(bytes[hBase + 59])

        let sdkVerLen = Int(bytes[hBase + 60])
        if sdkVerLen > RtrpConstants.maxSdkVerLen {
            throw RtrpError(.sdkVersionTooLong, "sdk_ver exceeds MAX_SDK_VER_LEN")
        }
        let minRequired = RtrpConstants.minHeaderLen + sdkVerLen
        if Int(headerLen) < minRequired {
            throw RtrpError(.headerTooShort, "header_len smaller than minimum required for sdk_ver")
        }

        let sdkVerStart = hBase + 61
        let sdkVerEnd = sdkVerStart + sdkVerLen
        let sdkVer = try decodeUtf8Strict(bytes[sdkVerStart..<sdkVerEnd])
        let uncompressedLen = readU32LE(bytes, sdkVerEnd)
        let compressedLen = readU32LE(bytes, sdkVerEnd + 4)

        // O(1) caps checked BEFORE truncation!
        if Int(uncompressedLen) > RtrpConstants.maxUncompressedLen {
            throw RtrpError(.uncompressedTooLarge, "uncompressed_len exceeds hard cap")
        }
        if Int(compressedLen) > RtrpConstants.maxCompressedLen {
            throw RtrpError(.compressedTooLarge, "compressed_len exceeds hard cap")
        }
        if compression == .none && compressedLen != uncompressedLen {
            throw RtrpError(.lengthMismatch, "uncompressed mode compressed_len != uncompressed_len")
        }

        let extStart = sdkVerEnd + 8
        let extEnd = offset + payloadOffset
        let extensions = Array(bytes[extStart..<extEnd])

        let totalWireLen = payloadOffset + Int(compressedLen) + (hasCrc32 ? RtrpConstants.crc32Len : 0)
        if available < totalWireLen {
            throw RtrpError(.truncated, "truncated RTRP frame")
        }

        let meta = RtrpChunkHeader(
            compression: compression,
            captureMode: captureMode,
            hasCrc32: hasCrc32,
            isFinal: isFinal,
            hasFullSnapshot: hasFullSnapshot,
            sessionId: sessionId,
            windowId: windowId,
            chunkSeq: chunkSeq,
            baseTsMs: baseTsMs,
            endTsMs: endTsMs,
            platform: platform,
            viewportW: viewportW,
            viewportH: viewportH,
            densityX100: densityX100,
            orientation: orientation,
            sdkVer: sdkVer,
            extensions: extensions
        )
        return RtrpWireHeader(
            meta: meta,
            headerLen: headerLen,
            uncompressedLen: uncompressedLen,
            compressedLen: compressedLen,
            payloadOffset: payloadOffset,
            totalWireLen: totalWireLen
        )
    }

    private static func verifyCrc(_ bytes: [UInt8], offset: Int, wh: RtrpWireHeader) throws {
        if wh.meta.hasCrc32 {
            let payloadEnd = offset + wh.payloadOffset + Int(wh.compressedLen)
            let expected = readU32LE(bytes, payloadEnd)
            let actual = RtrpCrc32.hash(bytes, start: offset, end: payloadEnd)
            if actual != expected {
                throw RtrpError(.crcMismatch, "CRC-32 mismatch")
            }
        }
    }

    /// O(1) ingest validation verifying exact frame bounds, header caps, and CRC-32 before decompression.
    public static func validateHeaderAndCrc(_ bytes: [UInt8]) throws -> RtrpWireHeader {
        let wh = try parseHeader(bytes, offset: 0)
        if bytes.count > wh.totalWireLen {
            throw RtrpError(.trailingBytes, "unexpected trailing bytes after RTRP frame")
        }
        try verifyCrc(bytes, offset: 0, wh: wh)
        return wh
    }

    private static func decodeValidatedFrame(_ bytes: [UInt8], offset: Int, wh: RtrpWireHeader) throws -> RtrpDecodedDetailed {
        let payloadStart = offset + wh.payloadOffset
        let payloadEnd = payloadStart + Int(wh.compressedLen)
        let compressed = Array(bytes[payloadStart..<payloadEnd])
        let rawPayload = try RtrpCompressionCodec.decompressPayload(
            compressed,
            compression: wh.meta.compression,
            declaredUncompressedLen: Int(wh.uncompressedLen)
        )
        let payload = try decodePayloadRaw(captureMode: wh.meta.captureMode, raw: rawPayload)
        return RtrpDecodedDetailed(
            wireHeader: wh,
            chunk: RtrpChunk(header: wh.meta, payload: payload),
            rawPayload: rawPayload
        )
    }

    public static func decodeChunkDetailed(_ bytes: [UInt8]) throws -> RtrpDecodedDetailed {
        let wh = try validateHeaderAndCrc(bytes)
        return try decodeValidatedFrame(bytes, offset: 0, wh: wh)
    }

    public static func decodeChunk(_ bytes: [UInt8]) throws -> RtrpChunk {
        return try decodeChunkDetailed(bytes).chunk
    }

    public static func decodeChunkPrefix(_ bytes: [UInt8], offset: Int = 0) throws -> (chunk: RtrpChunk, bytesConsumed: Int) {
        let wh = try parseHeader(bytes, offset: offset)
        try verifyCrc(bytes, offset: offset, wh: wh)
        let decoded = try decodeValidatedFrame(bytes, offset: offset, wh: wh)
        return (decoded.chunk, wh.totalWireLen)
    }

    public static func decodeStream(_ bytes: [UInt8]) throws -> [RtrpChunk] {
        var chunks = [RtrpChunk]()
        var offset = 0
        while offset < bytes.count {
            let (chunk, consumed) = try decodeChunkPrefix(bytes, offset: offset)
            chunks.append(chunk)
            offset += consumed
        }
        return chunks
    }

    public static func transcodeCompression(_ bytes: [UInt8], to target: RtrpCompression) throws -> [UInt8] {
        let detailed = try decodeChunkDetailed(bytes)
        if detailed.wireHeader.meta.compression == target {
            return bytes
        }
        let compressed = RtrpCompressionCodec.compressPayload(detailed.rawPayload, compression: target)
        if compressed.count > RtrpConstants.maxCompressedLen {
            throw RtrpError(.compressedTooLarge, "transcoded payload exceeds hard cap")
        }
        var newMeta = detailed.wireHeader.meta
        newMeta.compression = target
        return try encodeEnvelopeWithCompressed(
            header: newMeta,
            uncompressedLen: Int(detailed.wireHeader.uncompressedLen),
            compressed: compressed
        )
    }
}
