import Foundation

public struct TileRect: Equatable, Hashable, Sendable {
    public let x: Int
    public let y: Int
    public let w: Int
    public let h: Int

    public init(x: Int, y: Int, w: Int, h: Int) {
        self.x = x
        self.y = y
        self.w = w
        self.h = h
    }
}

/// Pre-encode RGBA8 pixel redaction and bounded grid-tile differ for opt-in `capture_mode = 1` (`mobile_wireframe_tiles`).
/// Redaction ALWAYS overwrites sensitive RGBA8 pixel bytes strictly BEFORE PNG/WebP encoding.
public enum DirtyTileRedactor {
    /// Default solid opaque charcoal fill (`0x1E1E24FF`).
    public static let defaultFillRgba: UInt32 = 0x1E1E_24FF

    /// Overwrites every RGBA8 pixel intersecting any `MaskBox` with `fillRgba` strictly before encoding.
    /// Uses conservative outward pixel clamping (`floor` on min, `ceil` on max) to guarantee zero edge pixel leakage.
    public static func redactRGBA(
        buffer: inout [UInt8],
        width: Int,
        height: Int,
        scaleX100: UInt16,
        maskBoxes: [MaskBox],
        fillRgba: UInt32 = DirtyTileRedactor.defaultFillRgba
    ) {
        guard width > 0, height > 0, buffer.count >= width * height * 4, !maskBoxes.isEmpty else {
            return
        }
        let scale = Double(scaleX100) / 100.0
        guard scale > 0 else { return }

        let r = UInt8((fillRgba >> 24) & 0xFF)
        let g = UInt8((fillRgba >> 16) & 0xFF)
        let b = UInt8((fillRgba >> 8) & 0xFF)
        let a = UInt8(fillRgba & 0xFF)

        for box in maskBoxes {
            guard box.w > 0 && box.h > 0 else { continue }
            let rawMinX = Double(box.x) * scale
            let rawMinY = Double(box.y) * scale
            let rawMaxX = Double(Int64(box.x) + Int64(box.w)) * scale
            let rawMaxY = Double(Int64(box.y) + Int64(box.h)) * scale

            let x0 = max(0, min(width, Int(floor(rawMinX))))
            let y0 = max(0, min(height, Int(floor(rawMinY))))
            let x1 = max(0, min(width, Int(ceil(rawMaxX))))
            let y1 = max(0, min(height, Int(ceil(rawMaxY))))
            guard x1 > x0 && y1 > y0 else { continue }

            for y in y0..<y1 {
                var offset = (y * width + x0) * 4
                for _ in x0..<x1 {
                    buffer[offset] = r
                    buffer[offset + 1] = g
                    buffer[offset + 2] = b
                    buffer[offset + 3] = a
                    offset += 4
                }
            }
        }
    }

    /// Computes dirty grid tiles comparing `previous` and `current` RGBA8 buffers, bounded to `<= MAX_TILES_PER_FRAME (256)`.
    public static func computeDirtyTiles(
        previous: [UInt8]?,
        current: [UInt8],
        width: Int,
        height: Int,
        tileSize: Int = 64,
        maxTiles: Int = 32
    ) -> [TileRect] {
        guard width > 0, height > 0, tileSize > 0, current.count >= width * height * 4 else {
            return []
        }
        let effectiveMax = min(max(1, maxTiles), RtrpConstants.maxTilesPerFrame)
        let hasPrev = previous != nil && previous!.count >= width * height * 4
        var dirty = [TileRect]()

        var ty = 0
        while ty < height {
            let th = min(tileSize, height - ty)
            var tx = 0
            while tx < width {
                let tw = min(tileSize, width - tx)
                var changed = !hasPrev
                if let prev = previous, hasPrev {
                    outer: for row in ty..<(ty + th) {
                        let start = (row * width + tx) * 4
                        let end = start + tw * 4
                        var idx = start
                        while idx < end {
                            if prev[idx] != current[idx] {
                                changed = true
                                break outer
                            }
                            idx += 1
                        }
                    }
                }
                if changed {
                    dirty.append(TileRect(x: tx, y: ty, w: tw, h: th))
                    if dirty.count >= effectiveMax {
                        return dirty
                    }
                }
                tx += tileSize
            }
            ty += tileSize
        }
        return dirty
    }

    /// Extracts a sub-rectangle RGBA8 slice from a full frame buffer.
    public static func extractSubRectRGBA(
        from buffer: [UInt8],
        frameWidth: Int,
        frameHeight: Int,
        rect: TileRect
    ) -> [UInt8] {
        guard rect.x >= 0, rect.y >= 0,
              rect.w > 0, rect.h > 0,
              rect.x + rect.w <= frameWidth,
              rect.y + rect.h <= frameHeight,
              buffer.count >= frameWidth * frameHeight * 4
        else {
            return []
        }
        var out = [UInt8]()
        out.reserveCapacity(rect.w * rect.h * 4)
        for row in rect.y..<(rect.y + rect.h) {
            let start = (row * frameWidth + rect.x) * 4
            out.append(contentsOf: buffer[start..<(start + rect.w * 4)])
        }
        return out
    }

    /// Pure-Swift valid PNG (RGBA8, color type 6) encoder using our pure-Swift RFC 1951 deflate + zlib framing.
    /// Guarantees cross-platform pre-redacted tile encoding with zero ImageIO/UIKit dependency.
    public static func encodeRgbaToPng(rgba: [UInt8], width: Int, height: Int) -> [UInt8] {
        guard width > 0, height > 0, rgba.count >= width * height * 4 else { return [] }

        var rawScanlines = [UInt8]()
        let stride = width * 4
        rawScanlines.reserveCapacity((stride + 1) * height)
        for y in 0..<height {
            rawScanlines.append(0x00) // filter type 0 (None)
            let start = y * stride
            rawScanlines.append(contentsOf: rgba[start..<(start + stride)])
        }

        // Zlib wrapper around pure-Swift RFC 1951 deflate_raw: CMF=0x78, FLG=0x01 + deflated + Adler32 BE
        let deflated = RtrpCompressionCodec.deflateRawCompress(rawScanlines)
        var zlibStream = [UInt8]()
        zlibStream.reserveCapacity(2 + deflated.count + 4)
        zlibStream.append(0x78)
        zlibStream.append(0x01)
        zlibStream.append(contentsOf: deflated)
        let adler = adler32(rawScanlines)
        appendU32BE(&zlibStream, adler)

        var png = [UInt8]()
        png.append(contentsOf: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

        var ihdr = [UInt8]()
        appendU32BE(&ihdr, UInt32(width))
        appendU32BE(&ihdr, UInt32(height))
        ihdr.append(8) // bit depth
        ihdr.append(6) // color type RGBA
        ihdr.append(0) // compression
        ihdr.append(0) // filter
        ihdr.append(0) // interlace
        appendPngChunk(&png, type: [0x49, 0x48, 0x44, 0x52], data: ihdr) // IHDR
        appendPngChunk(&png, type: [0x49, 0x44, 0x41, 0x54], data: zlibStream) // IDAT
        appendPngChunk(&png, type: [0x49, 0x45, 0x4E, 0x44], data: []) // IEND
        return png
    }

    private static func adler32(_ bytes: [UInt8]) -> UInt32 {
        var s1: UInt32 = 1
        var s2: UInt32 = 0
        for b in bytes {
            s1 = (s1 &+ UInt32(b)) % 65_521
            s2 = (s2 &+ s1) % 65_521
        }
        return (s2 &<< 16) | s1
    }

    private static func appendU32BE(_ out: inout [UInt8], _ v: UInt32) {
        out.append(UInt8((v >> 24) & 0xFF))
        out.append(UInt8((v >> 16) & 0xFF))
        out.append(UInt8((v >> 8) & 0xFF))
        out.append(UInt8(v & 0xFF))
    }

    private static func appendPngChunk(_ out: inout [UInt8], type: [UInt8], data: [UInt8]) {
        appendU32BE(&out, UInt32(data.count))
        let crcStart = out.count
        out.append(contentsOf: type)
        out.append(contentsOf: data)
        let crc = RtrpCrc32.hash(out, start: crcStart, end: out.count)
        appendU32BE(&out, crc)
    }
}
