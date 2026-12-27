import Foundation

/// Canonical minimal LEB128 (`uvarint`) and ZigZag (`svarint`) codecs matching `docs/protocol.md §4.2`.
/// Strictly uses wrapping operators (`&+`, `&-`, `&<<`, `&>>`) to eliminate Swift overflow traps.
public enum RtrpVarint {
    /// Encodes an unsigned 64-bit integer as canonical minimal LEB128 (1..10 bytes).
    public static func encodeUvarint(_ value: UInt64, into out: inout [UInt8]) {
        var v = value
        while true {
            var byte = UInt8(v & 0x7F)
            v &>>= 7
            if v != 0 {
                byte |= 0x80
            }
            out.append(byte)
            if v == 0 {
                break
            }
        }
    }

    /// Decodes an unsigned 64-bit LEB128 integer starting at `offset`.
    public static func decodeUvarint(_ buf: [UInt8], offset: Int = 0) throws -> (value: UInt64, bytesRead: Int) {
        guard offset >= 0 && offset <= buf.count else {
            throw RtrpError(.unexpectedEof, "invalid varint offset")
        }
        var val: UInt64 = 0
        for i in 0..<RtrpConstants.maxVarintLen {
            let idx = offset + i
            if idx >= buf.count {
                throw RtrpError(.unexpectedEof, "unexpected EOF while decoding LEB128 varint")
            }
            let byte = buf[idx]
            if i == 9 && byte > 0x01 {
                throw RtrpError(.varintOverflow, "LEB128 varint overflow (> 64 bits)")
            }
            val |= UInt64(byte & 0x7F) &<< UInt64(i * 7)
            if (byte & 0x80) == 0 {
                return (val, i + 1)
            }
        }
        throw RtrpError(.varintOverflow, "LEB128 varint overflow (> 64 bits)")
    }

    /// Encodes a 32-bit unsigned integer as LEB128.
    @inline(__always)
    public static func encodeUvarint32(_ value: UInt32, into out: inout [UInt8]) {
        encodeUvarint(UInt64(value), into: &out)
    }

    /// Decodes a 32-bit unsigned LEB128 integer, rejecting values > UInt32.max.
    public static func decodeUvarint32(_ buf: [UInt8], offset: Int = 0) throws -> (value: UInt32, bytesRead: Int) {
        let (v, read) = try decodeUvarint(buf, offset: offset)
        if v > UInt64(UInt32.max) {
            throw RtrpError(.integerOutOfRange, "uvarint32 exceeded UInt32.max")
        }
        return (UInt32(v), read)
    }

    /// ZigZag-encodes signed `Int64` into unsigned `UInt64` (`0->0, -1->1, 1->2, -2->3, ...`).
    @inline(__always)
    public static func zigzagEncode(_ value: Int64) -> UInt64 {
        return UInt64(bitPattern: (value &<< 1) ^ (value &>> 63))
    }

    /// ZigZag-decodes unsigned `UInt64` back into signed `Int64`.
    @inline(__always)
    public static func zigzagDecode(_ value: UInt64) -> Int64 {
        return Int64(bitPattern: (value &>> 1) ^ (0 &- (value & 1)))
    }

    /// Encodes signed `Int64` via ZigZag + LEB128.
    @inline(__always)
    public static func encodeSvarint(_ value: Int64, into out: inout [UInt8]) {
        encodeUvarint(zigzagEncode(value), into: &out)
    }

    /// Decodes signed `Int64` via ZigZag + LEB128.
    public static func decodeSvarint(_ buf: [UInt8], offset: Int = 0) throws -> (value: Int64, bytesRead: Int) {
        let (u, read) = try decodeUvarint(buf, offset: offset)
        return (zigzagDecode(u), read)
    }

    /// Encodes signed `Int32` via ZigZag + LEB128.
    @inline(__always)
    public static func encodeSvarint32(_ value: Int32, into out: inout [UInt8]) {
        encodeSvarint(Int64(value), into: &out)
    }

    /// Decodes signed `Int32` via ZigZag + LEB128, rejecting values outside Int32 range.
    public static func decodeSvarint32(_ buf: [UInt8], offset: Int = 0) throws -> (value: Int32, bytesRead: Int) {
        let (v, read) = try decodeSvarint(buf, offset: offset)
        if v < Int64(Int32.min) || v > Int64(Int32.max) {
            throw RtrpError(.integerOutOfRange, "svarint32 out of Int32 range")
        }
        return (Int32(v), read)
    }
}
