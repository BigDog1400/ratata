import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

#if canImport(UIKit)
import CoreGraphics
import QuartzCore
import UIKit

/// Opt-in bounded CPU `CGContext` dirty-tile capturer for `capture_mode = 1` (`mobile_wireframe_tiles`).
/// Strictly invokes `DirtyTileRedactor.redactRGBA(...)` on the raw RGBA8 pixel buffer BEFORE PNG encoding.
public final class CoreGraphicsTileCapturer {
    public let scaleX100: UInt16
    public let tileSize: Int
    public let maxTilesPerFrame: Int

    private var previousFrameByWindow: [ObjectIdentifier: (width: Int, height: Int, rgba: [UInt8])] = [:]

    public init(scaleX100: UInt16 = 50, tileSize: Int = 64, maxTilesPerFrame: Int = 32) {
        self.scaleX100 = max(10, min(scaleX100, 100))
        self.tileSize = max(16, tileSize)
        self.maxTilesPerFrame = max(1, min(maxTilesPerFrame, RtrpConstants.maxTilesPerFrame))
    }

    public func reset() {
        previousFrameByWindow.removeAll()
    }

    /// Renders the window into a bounded downscaled CPU RGBA8 `CGContext`, redacts every `MaskBox`
    /// BEFORE encoding, computes dirty tiles, and encodes only dirty tiles to PNG.
    public func captureRedactedDirtyTiles(window: UIWindow, maskBoxes: [MaskBox]) -> [DirtyTile] {
        let scale = CGFloat(scaleX100) / 100.0
        guard window.bounds.width.isFinite, window.bounds.height.isFinite,
              window.bounds.width > 0, window.bounds.height > 0
        else {
            return []
        }
        let scaledW = (window.bounds.width * scale).rounded(.down)
        let scaledH = (window.bounds.height * scale).rounded(.down)
        // Hard CPU/RAM safety cap: at most 720p downscaled canvas
        guard scaledW >= 1 && scaledH >= 1 && scaledW <= 720 && scaledH <= 1280 else { return [] }
        let pixelW = Int(scaledW)
        let pixelH = Int(scaledH)

        let bytesPerRow = pixelW * 4
        var rgba = [UInt8](repeating: 0, count: bytesPerRow * pixelH)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue

        let rendered: Bool = rgba.withUnsafeMutableBytes { rawPtr in
            guard let baseAddr = rawPtr.baseAddress,
                  let ctx = CGContext(
                    data: baseAddr,
                    width: pixelW,
                    height: pixelH,
                    bitsPerComponent: 8,
                    bytesPerRow: bytesPerRow,
                    space: colorSpace,
                    bitmapInfo: bitmapInfo
                  )
            else {
                return false
            }
            // Flip coordinate space to UIKit top-left origin and scale down
            ctx.translateBy(x: 0, y: CGFloat(pixelH))
            ctx.scaleBy(x: scale, y: -scale)
            window.layer.render(in: ctx)
            return true
        }
        guard rendered else { return [] }

        // HARD PRIVACY INVARIANT: redact raw RGBA8 pixels STRICTLY BEFORE diffing or PNG encoding!
        DirtyTileRedactor.redactRGBA(
            buffer: &rgba,
            width: pixelW,
            height: pixelH,
            scaleX100: scaleX100,
            maskBoxes: maskBoxes
        )

        let key = ObjectIdentifier(window)
        let prev = previousFrameByWindow[key]
        let prevBytes: [UInt8]? = (prev?.width == pixelW && prev?.height == pixelH) ? prev?.rgba : nil
        let dirtyRects = DirtyTileRedactor.computeDirtyTiles(
            previous: prevBytes,
            current: rgba,
            width: pixelW,
            height: pixelH,
            tileSize: tileSize,
            maxTiles: maxTilesPerFrame
        )
        previousFrameByWindow[key] = (pixelW, pixelH, rgba)

        var outTiles = [DirtyTile]()
        outTiles.reserveCapacity(dirtyRects.count)
        for rect in dirtyRects {
            let subRgba = DirtyTileRedactor.extractSubRectRGBA(
                from: rgba,
                frameWidth: pixelW,
                frameHeight: pixelH,
                rect: rect
            )
            let png = DirtyTileRedactor.encodeRgbaToPng(rgba: subRgba, width: rect.w, height: rect.h)
            if !png.isEmpty {
                outTiles.append(DirtyTile(
                    x: UInt16(truncatingIfNeeded: rect.x),
                    y: UInt16(truncatingIfNeeded: rect.y),
                    w: UInt16(truncatingIfNeeded: rect.w),
                    h: UInt16(truncatingIfNeeded: rect.h),
                    data: png
                ))
            }
        }
        return outTiles
    }
}
#endif
