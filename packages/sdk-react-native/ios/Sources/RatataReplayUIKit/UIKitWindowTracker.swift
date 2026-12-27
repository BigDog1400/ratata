import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

#if canImport(UIKit)
import UIKit

/// Converts UIKit touch events into pure-value `ExtractedTouchData` (zero `UITouch` retention, zero view text)
/// and observes keyboard/orientation/safe-area viewport changes.
public final class UIKitWindowTracker {
    private weak var engine: ReplaySessionEngine?
    private var tokens: [NSObjectProtocol] = []

    public init(engine: ReplaySessionEngine) {
        self.engine = engine
    }

    deinit {
        stop()
    }

    /// Processes a UIEvent by immediately extracting value-only coordinates + `ObjectIdentifier` touch IDs.
    public func handleEvent(_ event: UIEvent, in window: UIWindow) {
        guard let engine = engine, event.type == .touches, let allTouches = event.allTouches else {
            return
        }
        let nowMs = RtrpClock.nowEpochMs()
        for touch in allTouches {
            let phase: RawTouchPhase
            switch touch.phase {
            case .began: phase = .began
            case .moved: phase = .moved
            case .ended: phase = .ended
            case .cancelled: phase = .cancelled
            default: continue
            }
            let loc = touch.location(in: window)
            let touchId = UInt64(UInt(bitPattern: ObjectIdentifier(touch)))
            let sample = ExtractedTouchData(
                touchId: touchId,
                phase: phase,
                xDp: Self.clampToInt32(loc.x),
                yDp: Self.clampToInt32(loc.y),
                timestampMs: nowMs,
                targetNodeId: 0
            )
            engine.ingestTouch(sample)
        }
    }

    public func startObservingViewport() {
        stop()
        let center = NotificationCenter.default

        tokens.append(center.addObserver(
            forName: UIResponder.keyboardWillShowNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let kbFrame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
            self?.emitViewport(kbVisible: true, kbHeight: kbFrame.height)
        })

        tokens.append(center.addObserver(
            forName: UIResponder.keyboardWillHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.emitViewport(kbVisible: false, kbHeight: 0)
        })

        tokens.append(center.addObserver(
            forName: UIDevice.orientationDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.emitViewport(kbVisible: false, kbHeight: 0)
        })
    }

    public func stop() {
        let center = NotificationCenter.default
        for token in tokens {
            center.removeObserver(token)
        }
        tokens.removeAll()
    }

    private func emitViewport(kbVisible: Bool, kbHeight: CGFloat) {
        guard let engine = engine else { return }
        let screenBounds = UIScreen.main.bounds
        let safeInsets: UIEdgeInsets = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap { $0.windows }
            .first(where: { $0.isKeyWindow })?.safeAreaInsets ?? .zero

        let orientation: RtrpOrientation
        switch UIDevice.current.orientation {
        case .landscapeLeft: orientation = .landscapeLeft
        case .landscapeRight: orientation = .landscapeRight
        case .portraitUpsideDown: orientation = .portraitUpsideDown
        default: orientation = .portrait
        }

        engine.ingestViewportEvent(
            wDp: Self.clampToUInt16(screenBounds.width),
            hDp: Self.clampToUInt16(screenBounds.height),
            orientation: orientation,
            kbVisible: kbVisible,
            kbHDp: Self.clampToUInt16(kbHeight),
            safeTop: Self.clampToUInt8(safeInsets.top),
            safeBottom: Self.clampToUInt8(safeInsets.bottom)
        )
    }

    private static func clampToInt32(_ value: CGFloat) -> Int32 {
        guard value.isFinite else { return 0 }
        let rounded = value.rounded()
        if rounded <= CGFloat(Int32.min) { return Int32.min }
        if rounded >= CGFloat(Int32.max) { return Int32.max }
        return Int32(rounded)
    }

    private static func clampToUInt16(_ value: CGFloat) -> UInt16 {
        guard value.isFinite else { return 0 }
        let rounded = value.rounded()
        if rounded <= 0 { return 0 }
        if rounded >= CGFloat(UInt16.max) { return UInt16.max }
        return UInt16(rounded)
    }

    private static func clampToUInt8(_ value: CGFloat) -> UInt8 {
        guard value.isFinite else { return 0 }
        let rounded = value.rounded()
        if rounded <= 0 { return 0 }
        if rounded >= 255 { return 255 }
        return UInt8(rounded)
    }
}
#endif
