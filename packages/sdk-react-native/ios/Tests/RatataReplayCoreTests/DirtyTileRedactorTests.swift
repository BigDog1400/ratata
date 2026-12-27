import Foundation
import XCTest
@testable import RatataReplayCore

final class DirtyTileRedactorTests: XCTestCase {
    func testPreEncodeRgbaRedactionObliteratesCanaryAndPreservesUnmaskedPixels() {
        let width = 32
        let height = 32
        var rgba = [UInt8](repeating: 0, count: width * height * 4)

        // Fill entire buffer with distinctive canary pixel bytes 0xDE, 0xAD, 0xBE, 0xEF
        for i in 0..<(width * height) {
            rgba[i * 4 + 0] = 0xDE
            rgba[i * 4 + 1] = 0xAD
            rgba[i * 4 + 2] = 0xBE
            rgba[i * 4 + 3] = 0xEF
        }

        // Mask boxes including:
        // - scaled rect (scaleX100 = 50 -> logical [8..24, 10..26] becomes pixel [4..12, 5..13])
        // - negative/out-of-bounds rect clamped conservatively to [0..3, 0..3]
        // - right/bottom out-of-bounds rect clamped to [28..32, 28..32]
        let boxes = [
            MaskBox(x: 8, y: 10, w: 16, h: 16, reason: .passwordInput),
            MaskBox(x: -10, y: -10, w: 16, h: 16, reason: .explicitMask),
            MaskBox(x: 56, y: 56, w: 40, h: 40, reason: .sensitiveInput),
        ]
        let fill: UInt32 = 0x1E1E_24FF
        DirtyTileRedactor.redactRGBA(
            buffer: &rgba,
            width: width,
            height: height,
            scaleX100: 50,
            maskBoxes: boxes,
            fillRgba: fill
        )

        func isPixelMasked(_ x: Int, _ y: Int) -> Bool {
            let inBox1 = (x >= 4 && x < 12 && y >= 5 && y < 13)
            let inBox2 = (x >= 0 && x < 3 && y >= 0 && y < 3)
            let inBox3 = (x >= 28 && x < 32 && y >= 28 && y < 32)
            return inBox1 || inBox2 || inBox3
        }

        for y in 0..<height {
            for x in 0..<width {
                let off = (y * width + x) * 4
                let pixel = Array(rgba[off..<(off + 4)])
                if isPixelMasked(x, y) {
                    XCTAssertEqual(pixel, [0x1E, 0x1E, 0x24, 0xFF], "Masked pixel (\(x),\(y)) must equal fillRgba")
                } else {
                    XCTAssertEqual(pixel, [0xDE, 0xAD, 0xBE, 0xEF], "Unmasked pixel (\(x),\(y)) must remain intact")
                }
            }
        }
    }

    func testGridTileDifferCapAndDirtyTileFrameRtrpRoundtrip() throws {
        let width = 128
        let height = 128
        let prev = [UInt8](repeating: 0x10, count: width * height * 4)
        var curr = prev

        // Modify only tile (0,0) and tile (64,64) with sensitive canary bytes inside a masked sub-rect
        for y in 0..<16 {
            for x in 0..<16 {
                let off = (y * width + x) * 4
                curr[off + 0] = 0xCA
                curr[off + 1] = 0xFE
                curr[off + 2] = 0xBA
                curr[off + 3] = 0xBE
            }
        }
        curr[(64 * width + 64) * 4] = 0x99

        // Redact sensitive region BEFORE encoding!
        DirtyTileRedactor.redactRGBA(
            buffer: &curr,
            width: width,
            height: height,
            scaleX100: 100,
            maskBoxes: [MaskBox(x: 0, y: 0, w: 16, h: 16, reason: .passwordInput)]
        )

        let dirtyRects = DirtyTileRedactor.computeDirtyTiles(
            previous: prev,
            current: curr,
            width: width,
            height: height,
            tileSize: 64,
            maxTiles: 16
        )
        XCTAssertEqual(dirtyRects.count, 2)
        XCTAssertEqual(dirtyRects[0], TileRect(x: 0, y: 0, w: 64, h: 64))
        XCTAssertEqual(dirtyRects[1], TileRect(x: 64, y: 64, w: 64, h: 64))

        // Verify maxTiles cap strictly respected (<= 256)
        let cappedRects = DirtyTileRedactor.computeDirtyTiles(
            previous: nil,
            current: curr,
            width: width,
            height: height,
            tileSize: 4,
            maxTiles: 999
        )
        XCTAssertEqual(cappedRects.count, RtrpConstants.maxTilesPerFrame)

        // Encode dirty tiles to PNG and roundtrip through RTRP capture_mode = 1
        let tiles: [DirtyTile] = dirtyRects.map { rect in
            let sub = DirtyTileRedactor.extractSubRectRGBA(from: curr, frameWidth: width, frameHeight: height, rect: rect)
            let png = DirtyTileRedactor.encodeRgbaToPng(rgba: sub, width: rect.w, height: rect.h)
            // Valid PNG signature
            XCTAssertEqual(Array(png.prefix(8)), [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
            return DirtyTile(
                x: UInt16(rect.x), y: UInt16(rect.y), w: UInt16(rect.w), h: UInt16(rect.h), data: png
            )
        }

        let chunk = RtrpChunk(
            header: RtrpChunkHeader(
                compression: .deflateRaw,
                captureMode: .mobileWireframeTiles,
                hasCrc32: true,
                sessionId: "01941234-5678-7000-8000-000000000301",
                baseTsMs: 2_000,
                endTsMs: 2_100
            ),
            payload: .mobile([
                RtrpRecord(deltaTsMs: 0, payload: .dirtyTileFrame(winId: 1, fmt: .png, scaleX100: 100, tiles: tiles)),
            ])
        )
        let wire = try RtrpCodec.encodeChunk(chunk)
        let decoded = try RtrpCodec.decodeChunk(wire)
        XCTAssertEqual(decoded, chunk)

        // Confirm zero canary bytes survive in raw tile bytes or wire frame
        let canary: [UInt8] = [0xCA, 0xFE, 0xBA, 0xBE]
        XCTAssertFalse(containsBytes(wire, needle: canary))
        for tile in tiles {
            XCTAssertFalse(containsBytes(tile.data, needle: canary))
        }
    }

    private func containsBytes(_ buf: [UInt8], needle: [UInt8]) -> Bool {
        guard buf.count >= needle.count else { return false }
        for i in 0...(buf.count - needle.count) {
            if Array(buf[i..<(i + needle.count)]) == needle { return true }
        }
        return false
    }
}
