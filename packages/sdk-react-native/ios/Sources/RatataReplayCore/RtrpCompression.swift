import Foundation

/// Pure-Swift RFC 1951 (deflate_raw), RFC 1952 (multi-member gzip), and RFC 8878 (zstd)
/// bounded compression and decompression codecs. Zero external C/SwiftPM dependencies.
public enum RtrpCompressionCodec {
    private static let zstdMaxBlockSize = 131_072

    // =========================================================================
    // XXH64 (RFC 8878 §3.1.1.4 content checksum)
    // =========================================================================

    private static let xxhP1: UInt64 = 0x9e37_79b1_85eb_ca87
    private static let xxhP2: UInt64 = 0xc2b2_ae3d_27d4_eb4f
    private static let xxhP3: UInt64 = 0x1656_67b1_9e37_79f9
    private static let xxhP4: UInt64 = 0x85eb_ca77_c2b2_ae63
    private static let xxhP5: UInt64 = 0x27d4_eb2f_1656_67c5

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
    private static func rotl64(_ x: UInt64, _ r: UInt64) -> UInt64 {
        return (x &<< r) | (x &>> (64 &- r))
    }

    @inline(__always)
    private static func xxhRound(_ acc: UInt64, _ input: UInt64) -> UInt64 {
        return rotl64(acc &+ (input &* xxhP2), 31) &* xxhP1
    }

    @inline(__always)
    private static func xxhMergeRound(_ acc: UInt64, _ val: UInt64) -> UInt64 {
        return ((acc ^ xxhRound(0, val)) &* xxhP1) &+ xxhP4
    }

    /// Computes the low 32 bits of XXH64(data, seed = 0) per RFC 8878 §3.1.1.4.
    public static func xxh64Low32(_ data: [UInt8]) -> UInt32 {
        let len = data.count
        var pos = 0
        var h64: UInt64

        if len >= 32 {
            var v1 = xxhP1 &+ xxhP2
            var v2 = xxhP2
            var v3: UInt64 = 0
            var v4 = 0 &- xxhP1
            let limit = len - 32
            while pos <= limit {
                v1 = xxhRound(v1, readU64LE(data, pos))
                v2 = xxhRound(v2, readU64LE(data, pos + 8))
                v3 = xxhRound(v3, readU64LE(data, pos + 16))
                v4 = xxhRound(v4, readU64LE(data, pos + 24))
                pos += 32
            }
            h64 = rotl64(v1, 1) &+ rotl64(v2, 7) &+ rotl64(v3, 12) &+ rotl64(v4, 18)
            h64 = xxhMergeRound(h64, v1)
            h64 = xxhMergeRound(h64, v2)
            h64 = xxhMergeRound(h64, v3)
            h64 = xxhMergeRound(h64, v4)
        } else {
            h64 = xxhP5
        }

        h64 = h64 &+ UInt64(len)

        while pos + 8 <= len {
            let k1 = xxhRound(0, readU64LE(data, pos))
            h64 = (rotl64(h64 ^ k1, 27) &* xxhP1) &+ xxhP4
            pos += 8
        }

        if pos + 4 <= len {
            let k1 = UInt64(readU32LE(data, pos)) &* xxhP1
            h64 = (rotl64(h64 ^ k1, 23) &* xxhP2) &+ xxhP3
            pos += 4
        }

        while pos < len {
            let k1 = UInt64(data[pos]) &* xxhP5
            h64 = rotl64(h64 ^ k1, 11) &* xxhP1
            pos += 1
        }

        h64 ^= h64 &>> 33
        h64 = h64 &* xxhP2
        h64 ^= h64 &>> 29
        h64 = h64 &* xxhP3
        h64 ^= h64 &>> 32
        return UInt32(truncatingIfNeeded: h64)
    }

    // =========================================================================
    // RFC 8878 Single-Segment Zstd Encoder (Raw + RLE blocks + XXH64 checksum)
    // =========================================================================

    public static func encodeZstdRawFrame(_ raw: [UInt8]) -> [UInt8] {
        let len = raw.count
        var out = [UInt8]()
        out.reserveCapacity(len + 32)

        // Frame magic
        out.append(contentsOf: [0x28, 0xB5, 0x2F, 0xFD])
        if len <= 255 {
            out.append(0x24)
            out.append(UInt8(len))
        } else if len <= 65_791 {
            let v = len - 256
            out.append(0x64)
            out.append(UInt8(v & 0xFF))
            out.append(UInt8((v >> 8) & 0xFF))
        } else {
            out.append(0xA4)
            out.append(UInt8(len & 0xFF))
            out.append(UInt8((len >> 8) & 0xFF))
            out.append(UInt8((len >> 16) & 0xFF))
            out.append(UInt8((len >> 24) & 0xFF))
        }

        if len == 0 {
            out.append(contentsOf: [0x01, 0x00, 0x00])
        } else {
            var offset = 0
            while offset < len {
                let chunkLen = min(zstdMaxBlockSize, len - offset)
                let lastBit: UInt32 = (offset + chunkLen == len) ? 1 : 0
                var uniform = false
                if chunkLen >= 4 {
                    uniform = true
                    let first = raw[offset]
                    for i in 1..<chunkLen {
                        if raw[offset + i] != first {
                            uniform = false
                            break
                        }
                    }
                }
                if uniform {
                    let blkHdr: UInt32 = lastBit | (1 << 1) | (UInt32(chunkLen) << 3)
                    out.append(UInt8(blkHdr & 0xFF))
                    out.append(UInt8((blkHdr >> 8) & 0xFF))
                    out.append(UInt8((blkHdr >> 16) & 0xFF))
                    out.append(raw[offset])
                } else {
                    let blkHdr: UInt32 = lastBit | (UInt32(chunkLen) << 3)
                    out.append(UInt8(blkHdr & 0xFF))
                    out.append(UInt8((blkHdr >> 8) & 0xFF))
                    out.append(UInt8((blkHdr >> 16) & 0xFF))
                    out.append(contentsOf: raw[offset..<(offset + chunkLen)])
                }
                offset += chunkLen
            }
        }

        let checksum = xxh64Low32(raw)
        out.append(UInt8(checksum & 0xFF))
        out.append(UInt8((checksum >> 8) & 0xFF))
        out.append(UInt8((checksum >> 16) & 0xFF))
        out.append(UInt8((checksum >> 24) & 0xFF))
        return out
    }

    // =========================================================================
    // Strict Bounded Pure-Swift RFC 8878 Single-Frame Zstd Decoder
    // =========================================================================

    public struct ZstdFrameInfo: Sendable {
        public let frameContentSize: UInt64?
        public let windowSize: UInt64
        public let expectedChecksum: UInt32?
        public let headerEnd: Int
        public let blockEnd: Int
    }

    private struct FseTable {
        let bits: Int
        let sym: [UInt8]
        let nbits: [UInt8]
        let base: [UInt16]
    }

    private struct HuffmanTable {
        let maxBits: Int
        let sym: [UInt8]
        let nbits: [UInt8]
    }

    @inline(__always)
    private static func highBit(_ v: Int) -> Int {
        guard v > 0 else { return 0 }
        return 31 - Int(UInt32(truncatingIfNeeded: v).leadingZeroBitCount)
    }

    @inline(__always)
    private static func byteOrZero(_ buf: [UInt8], _ idx: Int) -> UInt32 {
        return (idx >= 0 && idx < buf.count) ? UInt32(buf[idx]) : 0
    }

    @inline(__always)
    private static func readZstdBits(_ buf: [UInt8], _ bitPos: Int, _ n: Int) -> Int {
        if n <= 0 || bitPos < 0 { return 0 }
        let b = bitPos >> 3
        let shift = UInt64(bitPos & 7)
        let raw: UInt64 =
            UInt64(byteOrZero(buf, b)) |
            (UInt64(byteOrZero(buf, b + 1)) &<< 8) |
            (UInt64(byteOrZero(buf, b + 2)) &<< 16) |
            (UInt64(byteOrZero(buf, b + 3)) &<< 24) |
            (UInt64(byteOrZero(buf, b + 4)) &<< 32)
        let shifted = raw &>> shift
        let mask: UInt64 = n >= 64 ? UInt64.max : ((UInt64(1) &<< UInt64(n)) &- 1)
        return Int(shifted & mask)
    }

    private static func buildBaselines(_ bits: [UInt8], start: Int) -> [Int] {
        var bl = [Int](repeating: 0, count: bits.count)
        var s = start
        for i in 0..<bits.count {
            bl[i] = s
            s += 1 << Int(bits[i])
        }
        return bl
    }

    private static let zstdLlBits: [UInt8] = [
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]
    private static let zstdLlBase: [Int] = buildBaselines(zstdLlBits, start: 0)

    private static let zstdMlBits: [UInt8] = [
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]
    private static let zstdMlBase: [Int] = buildBaselines(zstdMlBits, start: 3)

    private static func buildFseTable(_ freq: [Int16], symCount: Int, al: Int) -> FseTable {
        let sz = 1 << al
        var sym = [UInt8](repeating: 0, count: sz)
        var nbits = [UInt8](repeating: 0, count: sz)
        var base = [UInt16](repeating: 0, count: sz)
        var dstate = [UInt16](repeating: 0, count: symCount)
        var highThreshold = sz

        for s in 0..<symCount {
            let f = freq[s]
            if f == -1 {
                highThreshold -= 1
                sym[highThreshold] = UInt8(s)
                dstate[s] = 1
            } else {
                dstate[s] = UInt16(max(0, Int(f)))
            }
        }

        let step = (sz >> 1) + (sz >> 3) + 3
        let mask = sz - 1
        var pos = 0
        for s in 0..<symCount {
            let f = Int(freq[s])
            if f > 0 {
                for _ in 0..<f {
                    sym[pos] = UInt8(s)
                    repeat {
                        pos = (pos + step) & mask
                    } while pos >= highThreshold
                }
            }
        }

        for i in 0..<sz {
            let s = Int(sym[i])
            let ns = Int(dstate[s])
            dstate[s] = UInt16(ns + 1)
            let nb = al - highBit(ns)
            nbits[i] = UInt8(nb)
            base[i] = UInt16((ns << nb) - sz)
        }

        return FseTable(bits: al, sym: sym, nbits: nbits, base: base)
    }

    private static func makeRleFseTable(_ symbol: UInt8) -> FseTable {
        return FseTable(bits: 0, sym: [symbol], nbits: [0], base: [0])
    }

    private static let zstdDefaultLl: FseTable = buildFseTable(
        [
            4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
            2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
            -1, -1, -1, -1,
        ],
        symCount: 36,
        al: 6
    )

    private static let zstdDefaultOf: FseTable = buildFseTable(
        [
            1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
            1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
        ],
        symCount: 29,
        al: 5
    )

    private static let zstdDefaultMl: FseTable = buildFseTable(
        [
            1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            -1, -1, -1, -1, -1, -1, -1,
        ],
        symCount: 53,
        al: 6
    )

    private static func readFseTable(
        _ buf: [UInt8],
        start: Int,
        end: Int,
        maxAl: Int,
        maxSym: Int
    ) throws -> (Int, FseTable) {
        if start >= end {
            throw RtrpError(.decompressionFailed, "truncated zstd FSE header")
        }
        let al = Int(buf[start] & 0x0F) + 5
        if al > maxAl {
            throw RtrpError(.decompressionFailed, "zstd FSE accuracy log exceeds maximum")
        }
        let sz = 1 << al
        var freq = [Int16](repeating: 0, count: maxSym + 1)
        let endBits = end << 3
        var bitPos = (start << 3) + 4
        var probs = sz
        var sym = 0

        while probs != 0 {
            if sym > maxSym {
                throw RtrpError(.decompressionFailed, "zstd FSE symbol exceeds maximum")
            }
            let bits = highBit(probs + 1)
            let msk = (1 << (bits + 1)) - 1
            let msk1 = (1 << bits) - 1
            let msv = msk - probs - 1
            let byteIdx = bitPos >> 3
            let raw32 = byteOrZero(buf, byteIdx) |
                (byteOrZero(buf, byteIdx + 1) &<< 8) |
                (byteOrZero(buf, byteIdx + 2) &<< 16)
            let raw = Int((raw32 &>> UInt32(bitPos & 7))) & msk
            let sval = raw & msk1
            let val: Int
            if sval < msv {
                bitPos += bits
                val = sval
            } else {
                bitPos += bits + 1
                val = raw > msk1 ? raw - msv : raw
            }
            if bitPos > endBits {
                throw RtrpError(.decompressionFailed, "truncated zstd FSE distribution")
            }
            let count = val - 1
            freq[sym] = Int16(count)
            sym += 1
            probs -= (count == -1) ? 1 : count
            if probs < 0 {
                throw RtrpError(.decompressionFailed, "zstd FSE probability sum overflow")
            }
            if count == 0 {
                var rep = 3
                while rep == 3 {
                    let rIdx = bitPos >> 3
                    let rraw = byteOrZero(buf, rIdx) | (byteOrZero(buf, rIdx + 1) &<< 8)
                    rep = Int((rraw &>> UInt32(bitPos & 7)) & 3)
                    bitPos += 2
                    if bitPos > endBits {
                        throw RtrpError(.decompressionFailed, "truncated zstd FSE zero repeat")
                    }
                    sym += rep
                    if sym > maxSym && probs != 0 {
                        throw RtrpError(.decompressionFailed, "zstd FSE zero repeat exceeds maximum symbol")
                    }
                    if sym > maxSym + 1 {
                        throw RtrpError(.decompressionFailed, "zstd FSE zero repeat exceeds maximum symbol")
                    }
                }
            }
        }

        return ((bitPos + 7) >> 3, buildFseTable(freq, symCount: sym, al: al))
    }

    private static func readHuffmanTable(
        _ buf: [UInt8],
        start: Int,
        end: Int
    ) throws -> (Int, HuffmanTable) {
        if start >= end {
            throw RtrpError(.decompressionFailed, "truncated zstd huffman header")
        }
        let hb = Int(buf[start])
        var hw = [UInt8](repeating: 0, count: 256)
        var wc = 0
        let pos: Int

        if hb < 128 {
            let fseStart = start + 1
            let fseEnd = fseStart + hb
            if fseEnd >= end {
                throw RtrpError(.decompressionFailed, "invalid zstd huffman FSE header size")
            }
            let (streamStart, fdt) = try readFseTable(buf, start: fseStart, end: fseEnd, maxAl: 6, maxSym: 11)
            if streamStart > fseEnd {
                throw RtrpError(.decompressionFailed, "invalid zstd huffman FSE stream start")
            }
            let lb = buf[fseEnd - 1]
            if lb == 0 {
                throw RtrpError(.decompressionFailed, "missing zstd huffman FSE sentinel")
            }
            let epos = streamStart << 3
            var fpos = (fseEnd << 3) - 8 + highBit(Int(lb))
            var st1 = 0
            var st2 = 0
            var btr1 = fdt.bits
            var btr2 = fdt.bits
            if fpos < epos + btr1 * 2 {
                throw RtrpError(.decompressionFailed, "truncated zstd huffman FSE initial states")
            }
            while wc <= 255 {
                fpos -= btr1
                if fpos < epos { break }
                st1 += readZstdBits(buf, fpos, btr1)
                if st1 >= fdt.sym.count {
                    throw RtrpError(.decompressionFailed, "zstd huffman FSE state out of range")
                }
                hw[wc] = fdt.sym[st1]
                wc += 1
                let nextBtr = Int(fdt.nbits[st1])
                let nextSt = Int(fdt.base[st1])
                btr1 = btr2
                st1 = st2
                btr2 = nextBtr
                st2 = nextSt
            }
            if wc > 255 {
                throw RtrpError(.decompressionFailed, "zstd huffman weight count exceeds 255")
            }
            pos = fseEnd
        } else {
            wc = hb - 127
            let byteCount = (wc + 1) >> 1
            pos = start + 1 + byteCount
            if pos >= end {
                throw RtrpError(.decompressionFailed, "truncated zstd direct huffman weights")
            }
            for i in 0..<byteCount {
                let byte = buf[start + 1 + i]
                hw[i << 1] = byte >> 4
                hw[(i << 1) | 1] = byte & 0x0F
            }
        }

        var wes = 0
        for i in 0..<wc {
            let wt = Int(hw[i])
            if wt != 0 {
                if wt > 11 {
                    throw RtrpError(.decompressionFailed, "zstd huffman weight exceeds 11")
                }
                wes += 1 << (wt - 1)
            }
        }
        if wes == 0 {
            throw RtrpError(.decompressionFailed, "empty zstd huffman weight sum")
        }
        let maxBits = highBit(wes) + 1
        if maxBits > 11 {
            throw RtrpError(.decompressionFailed, "zstd huffman max bits exceeds 11")
        }
        let ts = 1 << maxBits
        let rem = ts - wes
        if rem <= 0 || (rem & (rem - 1)) != 0 {
            throw RtrpError(.decompressionFailed, "invalid zstd huffman weight sum")
        }
        hw[wc] = UInt8(highBit(rem) + 1)
        wc += 1

        var rankCount = [UInt16](repeating: 0, count: 12)
        for i in 0..<wc {
            let wt = Int(hw[i])
            let bits = (wt == 0) ? 0 : (maxBits + 1 - wt)
            hw[i] = UInt8(bits)
            rankCount[bits] += 1
        }
        if rankCount[maxBits] == 0 {
            throw RtrpError(.decompressionFailed, "invalid zstd huffman table missing max-length symbol")
        }

        var rankIdx = [Int](repeating: 0, count: 12)
        var sym = [UInt8](repeating: 0, count: ts)
        var nbits = [UInt8](repeating: 0, count: ts)
        var idx = 0
        var b = maxBits
        while b != 0 {
            rankIdx[b] = idx
            let next = idx + Int(rankCount[b]) * (1 << (maxBits - b))
            if next > ts {
                throw RtrpError(.decompressionFailed, "zstd huffman table overflow")
            }
            for j in idx..<next {
                nbits[j] = UInt8(b)
            }
            idx = next
            b -= 1
        }
        for s in 0..<wc {
            let bits = Int(hw[s])
            if bits != 0 {
                let startIdx = rankIdx[bits]
                let span = 1 << (maxBits - bits)
                for j in startIdx..<(startIdx + span) {
                    sym[j] = UInt8(s)
                }
                rankIdx[bits] = startIdx + span
            }
        }

        return (pos, HuffmanTable(maxBits: maxBits, sym: sym, nbits: nbits))
    }

    private static func decodeHuffman1(
        _ buf: [UInt8],
        start: Int,
        end: Int,
        out: inout [UInt8],
        outStart: Int,
        outLen: Int,
        hu: HuffmanTable
    ) throws {
        if start >= end {
            throw RtrpError(.decompressionFailed, "empty zstd huffman stream")
        }
        let lb = buf[end - 1]
        if lb == 0 {
            throw RtrpError(.decompressionFailed, "missing zstd huffman stream sentinel")
        }
        let startBit = start << 3
        var bitPos = (end << 3) - 8 + highBit(Int(lb))
        let maxBits = hu.maxBits

        for i in 0..<outLen {
            let avail = bitPos - startBit
            if avail <= 0 {
                throw RtrpError(.decompressionFailed, "truncated zstd huffman stream")
            }
            let take = min(avail, maxBits)
            let idx = readZstdBits(buf, bitPos - take, take) << (maxBits - take)
            if idx >= hu.nbits.count {
                throw RtrpError(.decompressionFailed, "zstd huffman index out of range")
            }
            let nb = Int(hu.nbits[idx])
            bitPos -= nb
            if bitPos < startBit {
                throw RtrpError(.decompressionFailed, "truncated zstd huffman stream")
            }
            out[outStart + i] = hu.sym[idx]
        }
        if bitPos != startBit {
            throw RtrpError(.decompressionFailed, "zstd huffman stream bit count mismatch")
        }
    }

    private static func decodeHuffman4(
        _ buf: [UInt8],
        start: Int,
        end: Int,
        out: inout [UInt8],
        outLen: Int,
        hu: HuffmanTable
    ) throws {
        if outLen < 6 || start + 6 > end {
            throw RtrpError(.decompressionFailed, "invalid zstd 4-stream huffman regen size")
        }
        let s1 = Int(buf[start]) | (Int(buf[start + 1]) << 8)
        let s2 = Int(buf[start + 2]) | (Int(buf[start + 3]) << 8)
        let s3 = Int(buf[start + 4]) | (Int(buf[start + 5]) << 8)
        let p1 = start + 6
        let p2 = p1 + s1
        let p3 = p2 + s2
        let p4 = p3 + s3
        if p4 >= end {
            throw RtrpError(.decompressionFailed, "zstd 4-stream jump table exceeds literals size")
        }
        let q = (outLen + 3) >> 2
        try decodeHuffman1(buf, start: p1, end: p2, out: &out, outStart: 0, outLen: q, hu: hu)
        try decodeHuffman1(buf, start: p2, end: p3, out: &out, outStart: q, outLen: q, hu: hu)
        try decodeHuffman1(buf, start: p3, end: p4, out: &out, outStart: q * 2, outLen: q, hu: hu)
        try decodeHuffman1(buf, start: p4, end: end, out: &out, outStart: q * 3, outLen: outLen - q * 3, hu: hu)
    }

    private static func readSeqTable(
        _ buf: [UInt8],
        pos: Int,
        end: Int,
        mode: Int,
        predefined: FseTable,
        prev: FseTable?,
        maxAl: Int,
        maxSym: Int
    ) throws -> (Int, FseTable) {
        if mode == 0 {
            return (pos, predefined)
        }
        if mode == 1 {
            if pos >= end {
                throw RtrpError(.decompressionFailed, "truncated zstd RLE sequence symbol")
            }
            let sym = buf[pos]
            if Int(sym) > maxSym {
                throw RtrpError(.decompressionFailed, "zstd RLE sequence symbol out of range")
            }
            return (pos + 1, makeRleFseTable(sym))
        }
        if mode == 2 {
            return try readFseTable(buf, start: pos, end: end - 1, maxAl: maxAl, maxSym: maxSym)
        }
        guard let previous = prev else {
            throw RtrpError(.decompressionFailed, "zstd repeat sequence table without previous table")
        }
        return (pos, previous)
    }

    @inline(__always)
    private static func checkZstdOutLimit(_ need: Int, outCap: Int, hasFcs: Bool) throws {
        if need > outCap {
            throw RtrpError(
                hasFcs ? .decompressionFailed : .decompressedOverflow,
                "zstd output exceeds limit"
            )
        }
    }

    /// O(1) RFC 8878 single-frame header inspector enforcing `windowSize <= 4 MiB`
    /// strictly BEFORE `frameContentSize > cap`.
    public static func inspectZstdSingleFrame(_ compressed: [UInt8], cap: Int) throws -> ZstdFrameInfo {
        guard cap >= 0 else {
            throw RtrpError(.decompressedOverflow, "negative zstd decompression cap")
        }
        if compressed.count < 9 ||
            compressed[0] != 0x28 ||
            compressed[1] != 0xB5 ||
            compressed[2] != 0x2F ||
            compressed[3] != 0xFD {
            throw RtrpError(.decompressionFailed, "invalid or non-standard zstd frame header")
        }

        let fhd = compressed[4]
        if (fhd & 0x08) != 0 {
            throw RtrpError(.decompressionFailed, "zstd reserved frame header bit set")
        }

        let fcsFlag = Int((fhd >> 6) & 0x03)
        let singleSegment = ((fhd >> 5) & 0x01) != 0
        let hasContentChecksum = ((fhd >> 2) & 0x01) != 0
        let dictIdFlag = fhd & 0x03

        if dictIdFlag != 0 {
            throw RtrpError(.decompressionFailed, "external zstd dictionary not supported")
        }

        let blockEnd = hasContentChecksum ? (compressed.count - 4) : compressed.count
        var pos = 5
        var windowSize: UInt64 = 0

        if !singleSegment {
            if pos >= blockEnd {
                throw RtrpError(.decompressionFailed, "truncated zstd window descriptor")
            }
            let wd = compressed[pos]
            pos += 1
            let exponent = UInt64(wd >> 3)
            let mantissa = UInt64(wd & 0x07)
            let windowBase: UInt64 = UInt64(1) &<< (10 &+ exponent)
            windowSize = windowBase &+ ((windowBase &>> 3) &* mantissa)
        }

        let fcsSize = (fcsFlag == 0) ? (singleSegment ? 1 : 0) : (1 << fcsFlag)
        if pos + fcsSize + 3 > blockEnd {
            throw RtrpError(.decompressionFailed, "truncated zstd frame header")
        }

        var frameContentSize: UInt64? = nil
        if fcsSize == 1 {
            frameContentSize = UInt64(compressed[pos])
        } else if fcsSize == 2 {
            let v = UInt64(compressed[pos]) | (UInt64(compressed[pos + 1]) << 8)
            frameContentSize = v + 256
        } else if fcsSize == 4 {
            frameContentSize = UInt64(readU32LE(compressed, pos))
        } else if fcsSize == 8 {
            frameContentSize = readU64LE(compressed, pos)
        }
        pos += fcsSize

        if singleSegment, let fcs = frameContentSize {
            windowSize = fcs
        }
        if windowSize > RtrpConstants.zstdWindowSizeMax {
            throw RtrpError(.decompressionFailed, "zstd window size exceeds ZSTD_WINDOW_LOG_MAX")
        }
        if let fcs = frameContentSize, fcs > UInt64(cap) {
            throw RtrpError(.decompressedOverflow, "zstd frame content size exceeds cap")
        }

        let expectedChecksum: UInt32? = hasContentChecksum ? readU32LE(compressed, blockEnd) : nil
        return ZstdFrameInfo(
            frameContentSize: frameContentSize,
            windowSize: windowSize,
            expectedChecksum: expectedChecksum,
            headerEnd: pos,
            blockEnd: blockEnd
        )
    }

    public static func decompressZstdBounded(_ compressed: [UInt8], cap: Int) throws -> [UInt8] {
        guard cap >= 0 else {
            throw RtrpError(.decompressedOverflow, "negative zstd decompression cap")
        }
        let info = try inspectZstdSingleFrame(compressed, cap: cap)
        let windowSizeNum = Int(info.windowSize)
        let maxBlockSize = min(windowSizeNum, zstdMaxBlockSize)
        let hasFcs = info.frameContentSize != nil
        let outCap = hasFcs ? Int(info.frameContentSize!) : cap
        var out = [UInt8](repeating: 0, count: outCap)

        var huffTable: HuffmanTable? = nil
        var llTable: FseTable? = nil
        var ofTable: FseTable? = nil
        var mlTable: FseTable? = nil
        var rep0 = 1
        var rep1 = 4
        var rep2 = 8
        var totalOut = 0
        var pos = info.headerEnd
        var lastBlock = false

        while pos + 3 <= info.blockEnd {
            if lastBlock {
                throw RtrpError(.decompressionFailed, "trailing bytes after zstd last block")
            }
            let b0 = Int(compressed[pos])
            let b1 = Int(compressed[pos + 1])
            let b2 = Int(compressed[pos + 2])
            pos += 3

            lastBlock = (b0 & 0x01) != 0
            let blockType = (b0 >> 1) & 0x03
            let blockSize = (b0 >> 3) | (b1 << 5) | (b2 << 13)

            if blockType == 3 || blockSize > maxBlockSize {
                throw RtrpError(.decompressionFailed, "invalid zstd block header")
            }

            if blockType == 0 {
                if pos + blockSize > info.blockEnd {
                    throw RtrpError(.decompressionFailed, "truncated zstd raw block")
                }
                try checkZstdOutLimit(totalOut + blockSize, outCap: outCap, hasFcs: hasFcs)
                for i in 0..<blockSize {
                    out[totalOut + i] = compressed[pos + i]
                }
                totalOut += blockSize
                pos += blockSize
            } else if blockType == 1 {
                if pos >= info.blockEnd {
                    throw RtrpError(.decompressionFailed, "truncated zstd RLE block")
                }
                try checkZstdOutLimit(totalOut + blockSize, outCap: outCap, hasFcs: hasFcs)
                let fillByte = compressed[pos]
                for i in 0..<blockSize {
                    out[totalOut + i] = fillByte
                }
                totalOut += blockSize
                pos += 1
            } else {
                let blockStart = pos
                let blockEndPos = blockStart + blockSize
                if blockEndPos > info.blockEnd {
                    throw RtrpError(.decompressionFailed, "truncated zstd compressed block")
                }
                if blockSize < 2 {
                    throw RtrpError(.decompressionFailed, "invalid zstd compressed block size")
                }

                let lh0 = Int(compressed[blockStart])
                let lbt = lh0 & 0x03
                let sf = (lh0 >> 2) & 0x03
                let regenSize: Int
                let litDataStart: Int
                let litEnd: Int

                if lbt < 2 {
                    if (sf & 1) == 0 {
                        litDataStart = blockStart + 1
                        regenSize = lh0 >> 3
                    } else if sf == 1 {
                        if blockStart + 2 > blockEndPos {
                            throw RtrpError(.decompressionFailed, "truncated zstd literals header")
                        }
                        litDataStart = blockStart + 2
                        regenSize = (lh0 >> 4) | (Int(compressed[blockStart + 1]) << 4)
                    } else {
                        if blockStart + 3 > blockEndPos {
                            throw RtrpError(.decompressionFailed, "truncated zstd literals header")
                        }
                        litDataStart = blockStart + 3
                        regenSize = (lh0 >> 4) |
                            (Int(compressed[blockStart + 1]) << 4) |
                            (Int(compressed[blockStart + 2]) << 12)
                    }
                    litEnd = litDataStart + (lbt == 0 ? regenSize : 1)
                } else {
                    let compSize: Int
                    if sf < 2 {
                        if blockStart + 3 > blockEndPos {
                            throw RtrpError(.decompressionFailed, "truncated zstd huffman literals header")
                        }
                        litDataStart = blockStart + 3
                        let v = (lh0 >> 4) |
                            (Int(compressed[blockStart + 1]) << 4) |
                            (Int(compressed[blockStart + 2]) << 12)
                        regenSize = v & 0x3FF
                        compSize = v >> 10
                    } else if sf == 2 {
                        if blockStart + 4 > blockEndPos {
                            throw RtrpError(.decompressionFailed, "truncated zstd huffman literals header")
                        }
                        litDataStart = blockStart + 4
                        let v: UInt32 = UInt32(lh0 >> 4) |
                            (UInt32(compressed[blockStart + 1]) &<< 4) |
                            (UInt32(compressed[blockStart + 2]) &<< 12) |
                            (UInt32(compressed[blockStart + 3]) &<< 20)
                        regenSize = Int(v & 0x3FFF)
                        compSize = Int(v &>> 14)
                    } else {
                        if blockStart + 5 > blockEndPos {
                            throw RtrpError(.decompressionFailed, "truncated zstd huffman literals header")
                        }
                        litDataStart = blockStart + 5
                        let lo = (lh0 >> 4) |
                            (Int(compressed[blockStart + 1]) << 4) |
                            (Int(compressed[blockStart + 2]) << 12)
                        regenSize = lo & 0x3FFFF
                        compSize = (Int(compressed[blockStart + 2]) >> 6) |
                            (Int(compressed[blockStart + 3]) << 2) |
                            (Int(compressed[blockStart + 4]) << 10)
                    }
                    litEnd = litDataStart + compSize
                }

                if regenSize > maxBlockSize || litEnd >= blockEndPos {
                    throw RtrpError(.decompressionFailed, "invalid zstd literals section")
                }

                var literals: [UInt8]
                if lbt == 0 {
                    literals = Array(compressed[litDataStart..<litEnd])
                } else if lbt == 1 {
                    literals = [UInt8](repeating: compressed[litDataStart], count: regenSize)
                } else {
                    var streamStart = litDataStart
                    if lbt == 2 {
                        let (nextStart, table) = try readHuffmanTable(compressed, start: litDataStart, end: litEnd)
                        streamStart = nextStart
                        huffTable = table
                    } else if huffTable == nil {
                        throw RtrpError(.decompressionFailed, "zstd treeless literals without prior huffman table")
                    }
                    literals = [UInt8](repeating: 0, count: regenSize)
                    if sf != 0 {
                        try decodeHuffman4(compressed, start: streamStart, end: litEnd, out: &literals, outLen: regenSize, hu: huffTable!)
                    } else {
                        try decodeHuffman1(compressed, start: streamStart, end: litEnd, out: &literals, outStart: 0, outLen: regenSize, hu: huffTable!)
                    }
                }

                var seqPos = litEnd
                var ns = Int(compressed[seqPos])
                seqPos += 1
                if ns == 255 {
                    if seqPos + 2 > blockEndPos {
                        throw RtrpError(.decompressionFailed, "truncated zstd sequence count")
                    }
                    ns = (Int(compressed[seqPos]) | (Int(compressed[seqPos + 1]) << 8)) + 0x7F00
                    seqPos += 2
                } else if ns > 127 {
                    if seqPos >= blockEndPos {
                        throw RtrpError(.decompressionFailed, "truncated zstd sequence count")
                    }
                    ns = ((ns - 128) << 8) + Int(compressed[seqPos])
                    seqPos += 1
                }

                if ns == 0 {
                    if seqPos != blockEndPos {
                        throw RtrpError(.decompressionFailed, "trailing bytes in zstd zero-sequence block")
                    }
                    try checkZstdOutLimit(totalOut + regenSize, outCap: outCap, hasFcs: hasFcs)
                    for i in 0..<regenSize {
                        out[totalOut + i] = literals[i]
                    }
                    totalOut += regenSize
                } else {
                    if seqPos >= blockEndPos {
                        throw RtrpError(.decompressionFailed, "truncated zstd sequence mode byte")
                    }
                    let scm = Int(compressed[seqPos])
                    seqPos += 1
                    if (scm & 0x03) != 0 {
                        throw RtrpError(.decompressionFailed, "reserved zstd sequence mode bits set")
                    }

                    let (p1, tLl) = try readSeqTable(
                        compressed, pos: seqPos, end: blockEndPos, mode: (scm >> 6) & 3,
                        predefined: zstdDefaultLl, prev: llTable, maxAl: 9, maxSym: 35
                    )
                    seqPos = p1
                    llTable = tLl

                    let (p2, tOf) = try readSeqTable(
                        compressed, pos: seqPos, end: blockEndPos, mode: (scm >> 4) & 3,
                        predefined: zstdDefaultOf, prev: ofTable, maxAl: 8, maxSym: 31
                    )
                    seqPos = p2
                    ofTable = tOf

                    let (p3, tMl) = try readSeqTable(
                        compressed, pos: seqPos, end: blockEndPos, mode: (scm >> 2) & 3,
                        predefined: zstdDefaultMl, prev: mlTable, maxAl: 9, maxSym: 52
                    )
                    seqPos = p3
                    mlTable = tMl

                    if seqPos >= blockEndPos {
                        throw RtrpError(.decompressionFailed, "truncated zstd sequence bitstream")
                    }
                    let lb = compressed[blockEndPos - 1]
                    if lb == 0 {
                        throw RtrpError(.decompressionFailed, "missing zstd sequence bitstream sentinel")
                    }
                    let startBit = seqPos << 3
                    var bitPos = (blockEndPos << 3) - 8 + highBit(Int(lb))

                    bitPos -= tLl.bits
                    var llState = readZstdBits(compressed, bitPos, tLl.bits)
                    bitPos -= tOf.bits
                    var ofState = readZstdBits(compressed, bitPos, tOf.bits)
                    bitPos -= tMl.bits
                    var mlState = readZstdBits(compressed, bitPos, tMl.bits)
                    if bitPos < startBit {
                        throw RtrpError(.decompressionFailed, "truncated zstd sequence initial states")
                    }

                    var litPos = 0
                    var blockOut = 0

                    for i in 0..<ns {
                        if ofState >= tOf.sym.count || mlState >= tMl.sym.count || llState >= tLl.sym.count {
                            throw RtrpError(.decompressionFailed, "zstd FSE sequence state out of range")
                        }
                        let ofc = Int(tOf.sym[ofState])
                        let mlc = Int(tMl.sym[mlState])
                        let llc = Int(tLl.sym[llState])
                        if ofc > 31 || mlc >= zstdMlBits.count || llc >= zstdLlBits.count {
                            throw RtrpError(.decompressionFailed, "zstd sequence symbol out of range")
                        }

                        bitPos -= ofc
                        let offBaseU64: UInt64 = (UInt64(1) &<< UInt64(ofc)) &+ UInt64(readZstdBits(compressed, bitPos, ofc))
                        let mlBits = Int(zstdMlBits[mlc])
                        bitPos -= mlBits
                        let ml = zstdMlBase[mlc] + readZstdBits(compressed, bitPos, mlBits)
                        let llBits = Int(zstdLlBits[llc])
                        bitPos -= llBits
                        let ll = zstdLlBase[llc] + readZstdBits(compressed, bitPos, llBits)

                        if bitPos < startBit {
                            throw RtrpError(.decompressionFailed, "truncated zstd sequence bitstream")
                        }

                        if i + 1 != ns {
                            let llNb = Int(tLl.nbits[llState])
                            bitPos -= llNb
                            llState = Int(tLl.base[llState]) + readZstdBits(compressed, bitPos, llNb)
                            let mlNb = Int(tMl.nbits[mlState])
                            bitPos -= mlNb
                            mlState = Int(tMl.base[mlState]) + readZstdBits(compressed, bitPos, mlNb)
                            let ofNb = Int(tOf.nbits[ofState])
                            bitPos -= ofNb
                            ofState = Int(tOf.base[ofState]) + readZstdBits(compressed, bitPos, ofNb)
                        }

                        let offset: Int
                        if offBaseU64 > 3 {
                            if offBaseU64 - 3 > UInt64(Int.max) {
                                throw RtrpError(.decompressionFailed, "zstd match offset overflow")
                            }
                            offset = Int(offBaseU64 - 3)
                            rep2 = rep1
                            rep1 = rep0
                            rep0 = offset
                        } else {
                            let repIdx = Int(offBaseU64) - 1 + (ll == 0 ? 1 : 0)
                            if repIdx == 0 {
                                offset = rep0
                            } else if repIdx == 1 {
                                offset = rep1
                                rep1 = rep0
                                rep0 = offset
                            } else if repIdx == 2 {
                                offset = rep2
                                rep2 = rep1
                                rep1 = rep0
                                rep0 = offset
                            } else {
                                offset = rep0 - 1
                                rep2 = rep1
                                rep1 = rep0
                                rep0 = offset
                            }
                        }

                        if litPos + ll > regenSize || blockOut + ll + ml > maxBlockSize {
                            throw RtrpError(.decompressionFailed, "zstd sequence exceeds literals or block maximum")
                        }
                        let maxDist = min(totalOut + ll, windowSizeNum)
                        if offset <= 0 || offset > maxDist {
                            throw RtrpError(.decompressionFailed, "zstd match offset out of range")
                        }
                        try checkZstdOutLimit(totalOut + ll + ml, outCap: outCap, hasFcs: hasFcs)

                        for j in 0..<ll {
                            out[totalOut + j] = literals[litPos + j]
                        }
                        litPos += ll
                        totalOut += ll
                        var src = totalOut - offset
                        for _ in 0..<ml {
                            out[totalOut] = out[src]
                            totalOut += 1
                            src += 1
                        }
                        blockOut += ll + ml
                    }

                    if bitPos != startBit {
                        throw RtrpError(.decompressionFailed, "zstd sequence bitstream bit count mismatch")
                    }

                    let remLit = regenSize - litPos
                    if blockOut + remLit > maxBlockSize {
                        throw RtrpError(.decompressionFailed, "zstd trailing literals exceed block maximum")
                    }
                    try checkZstdOutLimit(totalOut + remLit, outCap: outCap, hasFcs: hasFcs)
                    for j in 0..<remLit {
                        out[totalOut + j] = literals[litPos + j]
                    }
                    totalOut += remLit
                }

                pos = blockEndPos
            }
        }

        if !lastBlock || pos != info.blockEnd {
            throw RtrpError(.decompressionFailed, "incomplete or trailing zstd frame data")
        }

        let result = (totalOut == out.count) ? out : Array(out[0..<totalOut])
        if hasFcs && totalOut != outCap {
            throw RtrpError(.decompressionFailed, "zstd output size mismatch with frame content size")
        }
        if let expected = info.expectedChecksum, xxh64Low32(result) != expected {
            throw RtrpError(.decompressionFailed, "zstd content checksum mismatch")
        }
        return result
    }

    // =========================================================================
    // Strict Bounded Pure-Swift RFC 1951 DeflateRaw & Multi-Member RFC 1952 Gzip
    // =========================================================================

    private static let deflateClOrder: [Int] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ]
    private static let deflateLenBase: [Int] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
        35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
    ]
    private static let deflateLenExtra: [Int] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
        3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ]
    private static let deflateDistBase: [Int] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
        257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ]
    private static let deflateDistExtra: [Int] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
        7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
    ]

    private struct DeflateHuffTable {
        let counts: [Int]
        let symbols: [UInt16]
        let maxLen: Int
    }

    private static func buildDeflateHuffman(_ lens: [UInt8], offset: Int, count: Int) throws -> DeflateHuffTable {
        var counts = [Int](repeating: 0, count: 16)
        for i in 0..<count {
            let len = Int(lens[offset + i])
            if len > 15 {
                throw RtrpError(.decompressionFailed, "invalid deflate huffman code length")
            }
            counts[len] += 1
        }
        var left = 1
        var maxLen = 0
        for bits in 1...15 {
            let c = counts[bits]
            if c != 0 {
                maxLen = bits
            }
            left = (left << 1) - c
        }
        if left < 0 || (left != 0 && maxLen > 1) {
            throw RtrpError(.decompressionFailed, "invalid deflate huffman tree")
        }
        var offsets = [Int](repeating: 0, count: 16)
        for bits in 1..<15 {
            offsets[bits + 1] = offsets[bits] + counts[bits]
        }
        var symbols = [UInt16](repeating: 0, count: count)
        for sym in 0..<count {
            let len = Int(lens[offset + sym])
            if len != 0 {
                let idx = offsets[len]
                offsets[len] = idx + 1
                symbols[idx] = UInt16(sym)
            }
        }
        return DeflateHuffTable(counts: counts, symbols: symbols, maxLen: maxLen)
    }

    private static let fixedLitTable: DeflateHuffTable = {
        var symbols = [UInt16](repeating: 0, count: 288)
        var idx = 0
        for s in 256..<280 { symbols[idx] = UInt16(s); idx += 1 }
        for s in 0..<144 { symbols[idx] = UInt16(s); idx += 1 }
        for s in 280..<288 { symbols[idx] = UInt16(s); idx += 1 }
        for s in 144..<256 { symbols[idx] = UInt16(s); idx += 1 }
        return DeflateHuffTable(counts: [0, 0, 0, 0, 0, 0, 0, 24, 152, 112], symbols: symbols, maxLen: 9)
    }()

    private static let fixedDistTable: DeflateHuffTable = {
        let symbols = (0..<32).map { UInt16($0) }
        return DeflateHuffTable(counts: [0, 0, 0, 0, 0, 32], symbols: symbols, maxLen: 5)
    }()

    public static func inflateRawBounded(
        _ compressed: [UInt8],
        startOffset: Int = 0,
        cap: Int
    ) throws -> (data: [UInt8], bytesConsumed: Int) {
        guard cap >= 0 else {
            throw RtrpError(.decompressedOverflow, "negative deflate decompression cap")
        }
        let inLen = compressed.count
        if startOffset < 0 || startOffset >= inLen {
            throw RtrpError(.decompressionFailed, "empty deflate stream")
        }
        var out = [UInt8]()
        out.reserveCapacity(min(cap, RtrpConstants.maxDecompressInitialCap))
        var bytePos = startOffset
        var bitBuf: UInt32 = 0
        var bitCount = 0

        @inline(__always)
        func readBits(_ n: Int) throws -> Int {
            if n == 0 { return 0 }
            while bitCount < n {
                if bytePos >= inLen {
                    throw RtrpError(.decompressionFailed, "unexpected end of deflate stream")
                }
                bitBuf |= UInt32(compressed[bytePos]) &<< UInt32(bitCount)
                bytePos += 1
                bitCount += 8
            }
            let mask: UInt32 = (UInt32(1) &<< UInt32(n)) &- 1
            let val = Int(bitBuf & mask)
            bitBuf &>>= UInt32(n)
            bitCount -= n
            return val
        }

        @inline(__always)
        func decodeSym(_ table: DeflateHuffTable) throws -> Int {
            guard table.maxLen >= 1 else {
                throw RtrpError(.decompressionFailed, "invalid deflate huffman code")
            }
            var code = 0
            var first = 0
            var index = 0
            for len in 1...table.maxLen {
                code |= try readBits(1)
                let c = table.counts[len]
                if code - c < first {
                    let symIdx = index + (code - first)
                    if symIdx < 0 || symIdx >= table.symbols.count {
                        throw RtrpError(.decompressionFailed, "invalid deflate huffman symbol index")
                    }
                    return Int(table.symbols[symIdx])
                }
                index += c
                first = (first + c) << 1
                code <<= 1
            }
            throw RtrpError(.decompressionFailed, "invalid deflate huffman code")
        }

        var bfinal = 0
        while bfinal == 0 {
            bfinal = try readBits(1)
            let btype = try readBits(2)
            if btype == 0 {
                bitBuf = 0
                bitCount = 0
                let len = try readBits(16)
                let nlen = try readBits(16)
                if (len ^ nlen) != 0xFFFF {
                    throw RtrpError(.decompressionFailed, "invalid deflate stored block NLEN")
                }
                if bytePos + len > inLen {
                    throw RtrpError(.decompressionFailed, "truncated deflate stored block payload")
                }
                if out.count + len > cap {
                    throw RtrpError(.decompressedOverflow, "deflate payload exceeded uncompressed cap")
                }
                if len > 0 {
                    out.append(contentsOf: compressed[bytePos..<(bytePos + len)])
                    bytePos += len
                }
            } else if btype == 3 {
                throw RtrpError(.decompressionFailed, "invalid deflate block type 3")
            } else {
                let litTable: DeflateHuffTable
                let distTable: DeflateHuffTable
                if btype == 1 {
                    litTable = fixedLitTable
                    distTable = fixedDistTable
                } else {
                    let hlit = (try readBits(5)) + 257
                    let hdist = (try readBits(5)) + 1
                    let hclen = (try readBits(4)) + 4
                    if hlit > 286 || hdist > 30 {
                        throw RtrpError(.decompressionFailed, "invalid deflate dynamic table lengths")
                    }
                    var codeLens = [UInt8](repeating: 0, count: 19)
                    for i in 0..<hclen {
                        codeLens[deflateClOrder[i]] = UInt8(try readBits(3))
                    }
                    let codeTable = try buildDeflateHuffman(codeLens, offset: 0, count: 19)
                    let totalLens = hlit + hdist
                    var allLens = [UInt8](repeating: 0, count: totalLens)
                    var idx = 0
                    while idx < totalLens {
                        let sym = try decodeSym(codeTable)
                        if sym < 16 {
                            allLens[idx] = UInt8(sym)
                            idx += 1
                        } else {
                            let repeatCount: Int
                            var val: UInt8 = 0
                            if sym == 16 {
                                if idx == 0 {
                                    throw RtrpError(.decompressionFailed, "invalid deflate RLE code 16 at start")
                                }
                                val = allLens[idx - 1]
                                repeatCount = 3 + (try readBits(2))
                            } else if sym == 17 {
                                repeatCount = 3 + (try readBits(3))
                            } else {
                                repeatCount = 11 + (try readBits(7))
                            }
                            if idx + repeatCount > totalLens {
                                throw RtrpError(.decompressionFailed, "deflate code length repeat overflow")
                            }
                            for j in 0..<repeatCount {
                                allLens[idx + j] = val
                            }
                            idx += repeatCount
                        }
                    }
                    if allLens[256] == 0 {
                        throw RtrpError(.decompressionFailed, "deflate dynamic block missing EOB symbol")
                    }
                    litTable = try buildDeflateHuffman(allLens, offset: 0, count: hlit)
                    distTable = try buildDeflateHuffman(allLens, offset: hlit, count: hdist)
                }

                while true {
                    let sym = try decodeSym(litTable)
                    if sym < 256 {
                        if out.count >= cap {
                            throw RtrpError(.decompressedOverflow, "deflate payload exceeded uncompressed cap")
                        }
                        out.append(UInt8(sym))
                    } else if sym == 256 {
                        break
                    } else {
                        if sym > 285 {
                            throw RtrpError(.decompressionFailed, "invalid deflate length symbol")
                        }
                        let lenIdx = sym - 257
                        let matchLen = deflateLenBase[lenIdx] + (try readBits(deflateLenExtra[lenIdx]))
                        let distSym = try decodeSym(distTable)
                        if distSym > 29 {
                            throw RtrpError(.decompressionFailed, "invalid deflate distance symbol")
                        }
                        let dist = deflateDistBase[distSym] + (try readBits(deflateDistExtra[distSym]))
                        if dist > out.count {
                            throw RtrpError(.decompressionFailed, "deflate match distance exceeds output")
                        }
                        if out.count + matchLen > cap {
                            throw RtrpError(.decompressedOverflow, "deflate payload exceeded uncompressed cap")
                        }
                        var src = out.count - dist
                        for _ in 0..<matchLen {
                            out.append(out[src])
                            src += 1
                        }
                    }
                }
            }
        }

        return (out, bytePos - startOffset)
    }

    // =========================================================================
    // Pure-Swift RFC 1951 DeflateRaw Encoder (LZ77 Hash Chain + Fixed Huffman / Stored fallback)
    // =========================================================================

    private static func reverseBits(_ value: UInt32, bitLen: Int) -> UInt32 {
        var v = value
        var r: UInt32 = 0
        for _ in 0..<bitLen {
            r = (r << 1) | (v & 1)
            v >>= 1
        }
        return r
    }

    private static let fixedLitCodes: [(code: UInt32, bits: Int)] = {
        var table = [(code: UInt32, bits: Int)](repeating: (0, 0), count: 288)
        for s in 0...143 {
            table[s] = (reverseBits(UInt32(0x30 + s), bitLen: 8), 8)
        }
        for s in 144...255 {
            table[s] = (reverseBits(UInt32(0x190 + (s - 144)), bitLen: 9), 9)
        }
        for s in 256...279 {
            table[s] = (reverseBits(UInt32(s - 256), bitLen: 7), 7)
        }
        for s in 280...287 {
            table[s] = (reverseBits(UInt32(0xC0 + (s - 280)), bitLen: 8), 8)
        }
        return table
    }()

    private static let fixedDistCodes: [UInt32] = {
        return (0..<32).map { reverseBits(UInt32($0), bitLen: 5) }
    }()

    private struct BitWriter {
        var out = [UInt8]()
        var bitBuf: UInt32 = 0
        var bitCount: Int = 0

        mutating func writeBits(_ val: UInt32, count: Int) {
            if count == 0 { return }
            bitBuf |= val &<< UInt32(bitCount)
            bitCount += count
            while bitCount >= 8 {
                out.append(UInt8(bitBuf & 0xFF))
                bitBuf &>>= 8
                bitCount -= 8
            }
        }

        mutating func flush() {
            if bitCount > 0 {
                out.append(UInt8(bitBuf & 0xFF))
                bitBuf = 0
                bitCount = 0
            }
        }
    }

    private static func deflateStored(_ raw: [UInt8]) -> [UInt8] {
        if raw.isEmpty {
            return [0x01, 0x00, 0x00, 0xFF, 0xFF]
        }
        var out = [UInt8]()
        let maxBlock = 65_535
        let blockCount = (raw.count + maxBlock - 1) / maxBlock
        out.reserveCapacity(raw.count + blockCount * 5)
        var offset = 0
        while offset < raw.count {
            let chunkLen = min(maxBlock, raw.count - offset)
            let isFinal: UInt8 = (offset + chunkLen == raw.count) ? 0x01 : 0x00
            out.append(isFinal)
            let len16 = UInt16(chunkLen)
            let nlen16 = ~len16
            out.append(UInt8(len16 & 0xFF))
            out.append(UInt8((len16 >> 8) & 0xFF))
            out.append(UInt8(nlen16 & 0xFF))
            out.append(UInt8((nlen16 >> 8) & 0xFF))
            out.append(contentsOf: raw[offset..<(offset + chunkLen)])
            offset += chunkLen
        }
        return out
    }

    private static func lengthToCode(_ length: Int) -> (sym: Int, extraBits: Int, extraVal: UInt32) {
        if length == 258 {
            return (285, 0, 0)
        }
        for i in 0..<28 {
            let base = deflateLenBase[i]
            let nextBase = deflateLenBase[i + 1]
            if length >= base && length < nextBase {
                return (257 + i, deflateLenExtra[i], UInt32(length - base))
            }
        }
        return (285, 0, 0)
    }

    private static func distanceToCode(_ dist: Int) -> (sym: Int, extraBits: Int, extraVal: UInt32) {
        var lo = 0
        var hi = 29
        while lo < hi {
            let mid = (lo + hi + 1) >> 1
            if deflateDistBase[mid] <= dist {
                lo = mid
            } else {
                hi = mid - 1
            }
        }
        return (lo, deflateDistExtra[lo], UInt32(dist - deflateDistBase[lo]))
    }

    public static func deflateRawCompress(_ raw: [UInt8]) -> [UInt8] {
        let len = raw.count
        if len == 0 {
            return [0x03, 0x00]
        }

        var writer = BitWriter()
        writer.out.reserveCapacity(len)
        // BFINAL = 1, BTYPE = 01 (Fixed Huffman)
        writer.writeBits(1, count: 1)
        writer.writeBits(1, count: 2)

        let hashSize = 4096
        let hashMask = hashSize - 1
        let windowSize = 32_768
        let maxChain = 16
        let minMatch = 3
        let maxMatch = 258

        var head = [Int](repeating: -1, count: hashSize)
        var prev = [Int](repeating: -1, count: windowSize)

        @inline(__always)
        func hash3(_ pos: Int) -> Int {
            let h = (Int(raw[pos]) << 8) ^ (Int(raw[pos + 1]) << 4) ^ Int(raw[pos + 2])
            return (h &* 2654435761 &>> 16) & hashMask
        }

        @inline(__always)
        func insertHash(_ pos: Int) -> Int {
            let h = hash3(pos)
            let previous = head[h]
            prev[pos & (windowSize - 1)] = previous
            head[h] = pos
            return previous
        }

        var pos = 0
        while pos < len {
            var bestLen = 0
            var bestDist = 0

            if pos + minMatch <= len {
                var candidate = insertHash(pos)
                var chain = 0
                let limit = max(0, pos - windowSize)
                let maxAllowed = min(maxMatch, len - pos)

                while candidate >= limit && chain < maxChain {
                    if raw[candidate + bestLen] == raw[pos + bestLen] &&
                        raw[candidate] == raw[pos] &&
                        raw[candidate + 1] == raw[pos + 1] &&
                        raw[candidate + 2] == raw[pos + 2] {
                        var matchLen = 3
                        while matchLen < maxAllowed && raw[candidate + matchLen] == raw[pos + matchLen] {
                            matchLen += 1
                        }
                        if matchLen > bestLen {
                            bestLen = matchLen
                            bestDist = pos - candidate
                            if bestLen >= maxAllowed {
                                break
                            }
                        }
                    }
                    let next = prev[candidate & (windowSize - 1)]
                    if next >= candidate { break }
                    candidate = next
                    chain += 1
                }
            }

            if bestLen >= minMatch {
                let (sym, lExtraBits, lExtraVal) = lengthToCode(bestLen)
                let lc = fixedLitCodes[sym]
                writer.writeBits(lc.code, count: lc.bits)
                writer.writeBits(lExtraVal, count: lExtraBits)

                let (dSym, dExtraBits, dExtraVal) = distanceToCode(bestDist)
                writer.writeBits(fixedDistCodes[dSym], count: 5)
                writer.writeBits(dExtraVal, count: dExtraBits)

                // Insert intermediate positions into hash chain for stronger compression
                let endPos = pos + bestLen
                var p = pos + 1
                while p < endPos && p + minMatch <= len {
                    _ = insertHash(p)
                    p += 1
                }
                pos = endPos
            } else {
                let lc = fixedLitCodes[Int(raw[pos])]
                writer.writeBits(lc.code, count: lc.bits)
                pos += 1
            }
        }

        // EOB symbol 256
        let eob = fixedLitCodes[256]
        writer.writeBits(eob.code, count: eob.bits)
        writer.flush()

        let stored = deflateStored(raw)
        return writer.out.count <= stored.count ? writer.out : stored
    }

    // =========================================================================
    // Multi-Member RFC 1952 Gzip Decoder & Deterministic Encoder
    // =========================================================================

    private static func skipGzipCString(_ buf: [UInt8], from pos: Int) throws -> Int {
        var i = pos
        let limit = min(buf.count, pos + 65_536)
        while i < limit {
            if buf[i] == 0 {
                return i + 1
            }
            i += 1
        }
        throw RtrpError(.decompressionFailed, "invalid gzip header string")
    }

    public static func gunzipBounded(_ compressed: [UInt8], cap: Int) throws -> [UInt8] {
        guard cap >= 0 else {
            throw RtrpError(.decompressedOverflow, "negative gzip decompression cap")
        }
        if compressed.isEmpty {
            throw RtrpError(.decompressionFailed, "empty gzip stream")
        }

        var result = [UInt8]()
        result.reserveCapacity(min(cap, RtrpConstants.maxDecompressInitialCap))
        var offset = 0

        while offset < compressed.count {
            if offset + 20 > compressed.count ||
                compressed[offset] != 0x1F ||
                compressed[offset + 1] != 0x8B ||
                compressed[offset + 2] != 0x08 {
                throw RtrpError(.decompressionFailed, "invalid gzip header")
            }

            let flg = compressed[offset + 3]
            if (flg & 0xE0) != 0 {
                throw RtrpError(.decompressionFailed, "reserved gzip flag bits set")
            }

            var pos = offset + 10

            if (flg & 0x04) != 0 {
                if pos + 2 > compressed.count {
                    throw RtrpError(.decompressionFailed, "truncated gzip FEXTRA length")
                }
                let xlen = Int(compressed[pos]) | (Int(compressed[pos + 1]) << 8)
                pos += 2 + xlen
                if pos + 10 > compressed.count {
                    throw RtrpError(.decompressionFailed, "truncated gzip FEXTRA data")
                }
            }

            if (flg & 0x08) != 0 {
                pos = try skipGzipCString(compressed, from: pos)
            }

            if (flg & 0x10) != 0 {
                pos = try skipGzipCString(compressed, from: pos)
            }

            if (flg & 0x02) != 0 {
                if pos + 12 > compressed.count {
                    throw RtrpError(.decompressionFailed, "truncated gzip FHCRC")
                }
                let expectedHcrc = UInt32(compressed[pos]) | (UInt32(compressed[pos + 1]) << 8)
                if (RtrpCrc32.hash(compressed, start: offset, end: pos) & 0xFFFF) != expectedHcrc {
                    throw RtrpError(.decompressionFailed, "gzip header CRC-16 mismatch")
                }
                pos += 2
            }

            let (memberOut, bytesConsumed) = try inflateRawBounded(
                compressed,
                startOffset: pos,
                cap: cap - result.count
            )

            let trailerPos = pos + bytesConsumed
            if trailerPos + 8 > compressed.count {
                throw RtrpError(.decompressionFailed, "truncated gzip trailer")
            }

            let expectedCrc = readU32LE(compressed, trailerPos)
            let expectedIsize = readU32LE(compressed, trailerPos + 4)

            if RtrpCrc32.hash(memberOut) != expectedCrc {
                throw RtrpError(.decompressionFailed, "gzip member CRC-32 mismatch")
            }
            if UInt32(truncatingIfNeeded: memberOut.count) != expectedIsize {
                throw RtrpError(.decompressionFailed, "gzip member ISIZE mismatch")
            }

            result.append(contentsOf: memberOut)
            offset = trailerPos + 8
        }

        return result
    }

    public static func gzipCompress(_ raw: [UInt8]) -> [UInt8] {
        let deflated = deflateRawCompress(raw)
        var out = [UInt8]()
        out.reserveCapacity(10 + deflated.count + 8)
        // Deterministic RFC 1952 header: mtime = 0, os = 255
        out.append(contentsOf: [0x1F, 0x8B, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF])
        out.append(contentsOf: deflated)
        let crc = RtrpCrc32.hash(raw)
        let isize = UInt32(truncatingIfNeeded: raw.count)
        out.append(UInt8(crc & 0xFF))
        out.append(UInt8((crc >> 8) & 0xFF))
        out.append(UInt8((crc >> 16) & 0xFF))
        out.append(UInt8((crc >> 24) & 0xFF))
        out.append(UInt8(isize & 0xFF))
        out.append(UInt8((isize >> 8) & 0xFF))
        out.append(UInt8((isize >> 16) & 0xFF))
        out.append(UInt8((isize >> 24) & 0xFF))
        return out
    }

    // =========================================================================
    // Unified RTRP v1 Entry Points
    // =========================================================================

    public static func compressPayload(_ raw: [UInt8], compression: RtrpCompression) -> [UInt8] {
        switch compression {
        case .none:
            return raw
        case .zstd:
            return encodeZstdRawFrame(raw)
        case .deflateRaw:
            return deflateRawCompress(raw)
        case .gzip:
            return gzipCompress(raw)
        }
    }

    public static func decompressPayload(
        _ compressed: [UInt8],
        compression: RtrpCompression,
        declaredUncompressedLen: Int
    ) throws -> [UInt8] {
        let cap = min(declaredUncompressedLen, RtrpConstants.maxUncompressedLen)
        guard cap >= 0 else {
            throw RtrpError(.decompressedOverflow, "negative decompression cap")
        }
        let out: [UInt8]

        switch compression {
        case .none:
            if compressed.count != declaredUncompressedLen {
                throw RtrpError(.lengthMismatch, "uncompressed compression mode length mismatch")
            }
            if declaredUncompressedLen > RtrpConstants.maxUncompressedLen {
                throw RtrpError(.decompressedOverflow, "uncompressed payload exceeds hard cap")
            }
            return compressed
        case .deflateRaw:
            let (data, consumed) = try inflateRawBounded(compressed, cap: cap)
            if consumed != compressed.count {
                throw RtrpError(.decompressionFailed, "trailing bytes after deflate stream")
            }
            out = data
        case .gzip:
            out = try gunzipBounded(compressed, cap: cap)
        case .zstd:
            out = try decompressZstdBounded(compressed, cap: cap)
        }

        if out.count < declaredUncompressedLen {
            throw RtrpError(.decompressedLengthMismatch, "decompressed output shorter than declared")
        }
        return out
    }
}
