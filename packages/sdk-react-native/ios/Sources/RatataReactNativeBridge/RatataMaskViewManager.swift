import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

#if canImport(UIKit)
import UIKit
#if canImport(React)
import React
#endif

/// Lightweight native container helper tagged with canonical `"__ratata_mask__:<reason>"` identifier.
/// React Native `<RatataMask>` uses standard `<View collapsable={false} nativeID="__ratata_mask__:...">`
/// for zero-overhead Fabric compatibility, while this view manager provides an optional native fallback.
public final class RatataMaskContainerView: UIView {
    @objc public var maskReason: NSString = "explicit_mask" {
        didSet { updateIdentifier() }
    }

    @objc public var unmask: Bool = false {
        didSet { updateIdentifier() }
    }

    public override init(frame: CGRect) {
        super.init(frame: frame)
        updateIdentifier()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func updateIdentifier() {
        if unmask {
            accessibilityIdentifier = "\(MaskPolicy.defaultUnmaskPrefix):explicit"
        } else {
            let reason = (maskReason as String).isEmpty ? "explicit_mask" : (maskReason as String)
            accessibilityIdentifier = "\(MaskPolicy.defaultMaskPrefix):\(reason)"
        }
    }
}

#if canImport(React)
@objc(RatataMaskViewManager)
public final class RatataMaskViewManager: RCTViewManager {
    @objc public override static func requiresMainQueueSetup() -> Bool {
        return false
    }

    public override func view() -> UIView! {
        return RatataMaskContainerView(frame: .zero)
    }
}
#else
@objc(RatataMaskViewManager)
public final class RatataMaskViewManager: NSObject {
    @objc public static func requiresMainQueueSetup() -> Bool {
        return false
    }

    @objc public func view() -> UIView {
        return RatataMaskContainerView(frame: .zero)
    }
}
#endif
#endif
