import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

/// Cross-platform availability metadata so `RatataReplaySwiftUI` builds cleanly on Linux and iOS.
public enum RatataSwiftUIAvailability {
    #if canImport(SwiftUI) && canImport(UIKit)
    public static let isAvailable: Bool = true
    #else
    public static let isAvailable: Bool = false
    #endif
}

#if canImport(SwiftUI) && canImport(UIKit)
import SwiftUI
import UIKit

private final class RatataTaggingProxyView: UIView {
    var markerIdentifier: String = "" {
        didSet { applyMarkerToSuperview() }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
        isHidden = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func didMoveToSuperview() {
        super.didMoveToSuperview()
        applyMarkerToSuperview()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applyMarkerToSuperview()
    }

    private func applyMarkerToSuperview() {
        guard !markerIdentifier.isEmpty, let target = superview else { return }
        target.accessibilityIdentifier = markerIdentifier
    }
}

private struct RatataPrivacyTagRepresentable: UIViewRepresentable {
    let markerIdentifier: String

    func makeUIView(context: Context) -> RatataTaggingProxyView {
        let view = RatataTaggingProxyView(frame: .zero)
        view.markerIdentifier = markerIdentifier
        return view
    }

    func updateUIView(_ uiView: RatataTaggingProxyView, context: Context) {
        uiView.markerIdentifier = markerIdentifier
    }
}

public extension View {
    /// Marks this SwiftUI view and its entire descendant subtree as masked during session replay.
    /// Emits canonical `"__ratata_mask__:<reason>"` matching `SCOPE.md §3`.
    func ratataMask(reason: MaskReason = .explicitMask) -> some View {
        let tag = "\(MaskPolicy.defaultMaskPrefix):\(reason.stringValue)"
        return self.background(RatataPrivacyTagRepresentable(markerIdentifier: tag))
    }

    /// Marks this SwiftUI view as explicitly unmasked for P2 policies (`maskAllText`, `maskAllImages`).
    /// Never overrides P0 protections or an ancestor mask.
    func ratataUnmask() -> some View {
        let tag = "\(MaskPolicy.defaultUnmaskPrefix):explicit"
        return self.background(RatataPrivacyTagRepresentable(markerIdentifier: tag))
    }
}
#endif
