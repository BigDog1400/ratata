import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

/// Cross-platform availability metadata so `RatataReplayUIKit` builds cleanly on Linux and iOS.
public enum RatataUIKitAvailability {
    #if canImport(UIKit)
    public static let isAvailable: Bool = true
    #else
    public static let isAvailable: Bool = false
    #endif
}

#if canImport(UIKit)
import CoreGraphics
import QuartzCore
import UIKit

/// Main-thread UIKit + React Native view hierarchy extractor driven by a `.beforeWaiting` `CFRunLoopObserver`.
/// - Enforces strict walk budget (`<= 4 ms`, checked every 16 views), `maxNodes`, and `maxDepth`.
/// - Uses only public UIKit APIs, `nativeID` selector, and `accessibilityIdentifier`.
/// - Extracts React Native text ONLY after `PrivacyMaskingEngine` confirms a node is unmasked.
/// - Single-pass fail-closed on unexpected geometry or inspection anomalies.
public final class UIKitViewExtractor {
    private final class WeakBox {
        weak var value: UIKitViewExtractor?
        init(_ value: UIKitViewExtractor) { self.value = value }
    }

    private weak var engine: ReplaySessionEngine?
    private let tileCapturer: CoreGraphicsTileCapturer?
    private var observer: CFRunLoopObserver?
    private var observerContext: Unmanaged<WeakBox>?
    private var isRunning: Bool = false

    private static let nativeIdSelector = NSSelectorFromString("nativeID")
    private static let textStorageSelector = NSSelectorFromString("textStorage")
    private static let attributedTextSelector = NSSelectorFromString("attributedText")

    public init(engine: ReplaySessionEngine, tileCapturer: CoreGraphicsTileCapturer? = nil) {
        self.engine = engine
        self.tileCapturer = tileCapturer
    }

    deinit {
        stop()
    }

    public func start() {
        guard !isRunning else { return }
        isRunning = true

        let box = WeakBox(self)
        let retained = Unmanaged.passRetained(box)
        var ctx = CFRunLoopObserverContext(
            version: 0,
            info: retained.toOpaque(),
            retain: nil,
            release: nil,
            copyDescription: nil
        )

        let callback: CFRunLoopObserverCallBack = { _, _, info in
            guard let ptr = info else { return }
            let weakBox = Unmanaged<WeakBox>.fromOpaque(ptr).takeUnretainedValue()
            weakBox.value?.onRunLoopBeforeWaiting()
        }

        if let obs = CFRunLoopObserverCreate(
            kCFAllocatorDefault,
            CFRunLoopActivity.beforeWaiting.rawValue,
            true,
            CFIndex.max,
            callback,
            &ctx
        ) {
            CFRunLoopAddObserver(CFRunLoopGetMain(), obs, .commonModes)
            self.observer = obs
            self.observerContext = retained
        } else {
            retained.release()
            isRunning = false
        }
    }

    public func stop() {
        if let obs = observer {
            CFRunLoopRemoveObserver(CFRunLoopGetMain(), obs, .commonModes)
            CFRunLoopObserverInvalidate(obs)
            observer = nil
        }
        if let retained = observerContext {
            retained.release()
            observerContext = nil
        }
        isRunning = false
    }

    public func captureNow(force: Bool = false) {
        guard let engine = engine else { return }
        guard engine.canCaptureNow(force: force) else { return }
        let profile = engine.currentThrottleProfile
        if profile.isPaused && !force { return }

        let windows = discoverActiveWindows()
        guard !windows.isEmpty else { return }

        let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ profile.walkBudgetNs
        var rawWindows = [RawWindow]()
        rawWindows.reserveCapacity(windows.count)
        var droppedNodes: UInt32 = 0

        for (index, window) in windows.prefix(RtrpConstants.maxWindowsPerKeyframe).enumerated() {
            let winId = UInt32(index + 1)
            let policy = engine.currentMaskPolicy
            let isSecure = isWindowSecure(window, policy: policy)
            let bounds = window.bounds
            let safeW = Self.clampToUInt32(bounds.width)
            let safeH = Self.clampToUInt32(bounds.height)
            var winFlags: UInt8 = 0
            if window.isKeyWindow { winFlags |= RtrpConstants.winFlagFocused }
            if window.windowLevel.rawValue > UIWindow.Level.normal.rawValue { winFlags |= RtrpConstants.winFlagDialog }
            if isSecure { winFlags |= RtrpConstants.winFlagSecure }

            if isSecure {
                rawWindows.append(RawWindow(
                    winId: winId,
                    winFlags: winFlags,
                    isSecure: true,
                    x: Self.clampToInt32(window.frame.origin.x),
                    y: Self.clampToInt32(window.frame.origin.y),
                    w: safeW,
                    h: safeH,
                    dimAlpha: 0,
                    nodes: []
                ))
                continue
            }

            var nodes = [RawViewNode]()
            var nextNodeId: UInt32 = 1
            var visited = 0
            var dropped: UInt32 = 0

            walkView(
                view: window,
                inWindow: window,
                parentId: 0,
                depth: 0,
                ancestorMasked: false,
                ancestorMaskReason: nil,
                ancestorExplicitUnmask: false,
                policy: policy,
                profile: profile,
                deadlineNs: deadlineNs,
                nextNodeId: &nextNodeId,
                visited: &visited,
                dropped: &dropped,
                outNodes: &nodes
            )

            droppedNodes &+= dropped
            rawWindows.append(RawWindow(
                winId: winId,
                winFlags: winFlags,
                isSecure: false,
                x: Self.clampToInt32(window.frame.origin.x),
                y: Self.clampToInt32(window.frame.origin.y),
                w: safeW,
                h: safeH,
                dimAlpha: 0,
                nodes: nodes
            ))
        }

        // Fail-closed: if throttled, paused, stopped, or tripped, ingestRawWindows returns nil -> ZERO tile capture!
        guard let maskBoxesByWin = engine.ingestRawWindows(rawWindows, droppedNodes: droppedNodes, force: force) else {
            return
        }

        // Fail-closed: NEVER capture dirty tiles when the view walk truncated any nodes,
        // because unwalked subviews could contain sensitive inputs or masked regions.
        guard droppedNodes == 0 else { return }

        // Opt-in dirty tile mode (capture_mode = 1): strictly redact mask boxes BEFORE PNG encoding.
        let status = engine.getStatus()
        if status.active && status.captureMode == .mobileWireframeTiles, let capturer = tileCapturer {
            let postMaxNodes = engine.currentThrottleProfile.maxNodes
            let postPolicy = engine.currentMaskPolicy
            for (index, window) in windows.prefix(RtrpConstants.maxWindowsPerKeyframe).enumerated() {
                let winId = UInt32(index + 1)
                if rawWindows[index].isSecure || isWindowSecure(window, policy: postPolicy) { continue }
                if rawWindows[index].nodes.count > postMaxNodes { continue }
                if rawWindows[index].nodes.contains(where: { $0.inspectionFailed }) { continue }
                guard let boxes = maskBoxesByWin[winId] else { continue }
                let tiles = capturer.captureRedactedDirtyTiles(window: window, maskBoxes: boxes)
                if !tiles.isEmpty {
                    engine.ingestDirtyTileFrame(
                        winId: winId,
                        fmt: .png,
                        scaleX100: capturer.scaleX100,
                        tiles: tiles
                    )
                }
            }
        }
    }

    private func onRunLoopBeforeWaiting() {
        captureNow(force: false)
    }

    private func discoverActiveWindows() -> [UIWindow] {
        var windows = [UIWindow]()
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for win in windowScene.windows where !win.isHidden && win.alpha > 0.01 {
                windows.append(win)
            }
        }
        windows.sort { $0.windowLevel.rawValue < $1.windowLevel.rawValue }
        return windows
    }

    private func isWindowSecure(_ window: UIWindow, policy: MaskPolicy = MaskPolicy()) -> Bool {
        if let nid = readNativeId(window),
           case .mask(.flagSecure) = PrivacyMaskingEngine.parseDirective(nid, policy: policy) {
            return true
        }
        if let aid = window.accessibilityIdentifier,
           case .mask(.flagSecure) = PrivacyMaskingEngine.parseDirective(aid, policy: policy) {
            return true
        }
        return false
    }

    private func walkView(
        view: UIView,
        inWindow window: UIWindow,
        parentId: UInt32,
        depth: Int,
        ancestorMasked: Bool,
        ancestorMaskReason: MaskReason?,
        ancestorExplicitUnmask: Bool,
        policy: MaskPolicy,
        profile: ThrottleProfile,
        deadlineNs: UInt64,
        nextNodeId: inout UInt32,
        visited: inout Int,
        dropped: inout UInt32,
        outNodes: inout [RawViewNode]
    ) {
        if view.isHidden || view.alpha <= 0.01 {
            return
        }
        if depth > profile.maxDepth || outNodes.count >= profile.maxNodes {
            dropped &+= 1
            return
        }
        // Check walk budget every 16 visited views for minimal monotonic clock overhead.
        if (visited & 0x0F) == 0 && DispatchTime.now().uptimeNanoseconds >= deadlineNs {
            dropped &+= 1
            return
        }
        visited += 1

        let nodeId = nextNodeId
        nextNodeId &+= 1

        let frameInWindow = view.convert(view.bounds, to: window)
        let geometryValid = frameInWindow.origin.x.isFinite &&
            frameInWindow.origin.y.isFinite &&
            frameInWindow.size.width.isFinite &&
            frameInWindow.size.height.isFinite &&
            frameInWindow.size.width >= 0 &&
            frameInWindow.size.height >= 0

        if !geometryValid {
            outNodes.append(RawViewNode(
                nodeId: nodeId,
                parentId: parentId,
                kind: .masked,
                visible: true,
                x: 0,
                y: 0,
                w: 0,
                h: 0,
                inspectionFailed: true
            ))
            // Fail-closed: skip entire subtree
            return
        }

        let className = String(describing: type(of: view))
        let kind = classifyViewKind(view, className: className)
        let nativeId = readNativeId(view)
        let accId = view.accessibilityIdentifier
        let secureEntry = isSecureTextEntry(view)
        let contentType = extractSensitiveTextContentType(view)

        let bgRgba = view.backgroundColor.flatMap(colorToRgba)
        let opacity: UInt8? = view.alpha < 0.999
            ? Self.clampToUInt8(view.alpha * 255.0)
            : nil
        let border: NodeBorder? = (view.layer.borderWidth > 0.01)
            ? NodeBorder(
                rgba: view.layer.borderColor.flatMap { colorToRgba(UIColor(cgColor: $0)) } ?? 0x0000_00FF,
                widthDp: Self.clampToUInt8(view.layer.borderWidth, min: 1, max: 255)
            )
            : nil
        let radiusDp: UInt8? = (view.layer.cornerRadius > 0.5)
            ? Self.clampToUInt8(view.layer.cornerRadius)
            : nil
        let scroll: NodeScroll? = (view as? UIScrollView).map { sv in
            NodeScroll(
                x: Self.clampToInt32(sv.contentOffset.x),
                y: Self.clampToInt32(sv.contentOffset.y)
            )
        }

        // Pre-evaluate privacy BEFORE reading potentially sensitive React Native or UIKit text.
        var provisional = RawViewNode(
            nodeId: nodeId,
            parentId: parentId,
            kind: kind,
            visible: true,
            clipped: view.clipsToBounds,
            clickable: isClickable(view),
            focused: view.isFirstResponder,
            checked: (view as? UISwitch)?.isOn ?? false,
            disabled: (view as? UIControl).map { !$0.isEnabled } ?? false,
            x: Self.clampToInt32(frameInWindow.origin.x),
            y: Self.clampToInt32(frameInWindow.origin.y),
            w: Self.clampToUInt32(frameInWindow.size.width),
            h: Self.clampToUInt32(frameInWindow.size.height),
            bgRgba: bgRgba,
            fgRgba: extractForegroundColor(view),
            border: border,
            radiusDp: radiusDp,
            opacity: opacity,
            text: nil,
            scroll: scroll,
            nativeId: nativeId,
            accessibilityIdentifier: accId,
            isSecureTextEntry: secureEntry,
            textContentType: contentType,
            inspectionFailed: false
        )

        let preDecision = PrivacyMaskingEngine.evaluateNode(
            provisional,
            policy: policy,
            ancestorMasked: ancestorMasked,
            ancestorMaskReason: ancestorMaskReason,
            ancestorExplicitUnmask: ancestorExplicitUnmask
        )

        var effectiveDecision = preDecision
        if !preDecision.masked && !preDecision.skipSubtree {
            provisional.text = extractSafeText(view, className: className)
            if provisional.text != nil {
                effectiveDecision = PrivacyMaskingEngine.evaluateNode(
                    provisional,
                    policy: policy,
                    ancestorMasked: ancestorMasked,
                    ancestorMaskReason: ancestorMaskReason,
                    ancestorExplicitUnmask: ancestorExplicitUnmask
                )
            }
        }

        outNodes.append(provisional)

        if effectiveDecision.skipSubtree {
            return
        }

        let childAncestorMasked = ancestorMasked || effectiveDecision.masked
        let childAncestorMaskReason: MaskReason? = ancestorMasked
            ? (ancestorMaskReason ?? .explicitMask)
            : (effectiveDecision.masked ? (effectiveDecision.maskReason ?? .explicitMask) : nil)
        let childAncestorExplicitUnmask = !childAncestorMasked && effectiveDecision.propagateExplicitUnmask
        for subview in view.subviews {
            walkView(
                view: subview,
                inWindow: window,
                parentId: nodeId,
                depth: depth + 1,
                ancestorMasked: childAncestorMasked,
                ancestorMaskReason: childAncestorMaskReason,
                ancestorExplicitUnmask: childAncestorExplicitUnmask,
                policy: policy,
                profile: profile,
                deadlineNs: deadlineNs,
                nextNodeId: &nextNodeId,
                visited: &visited,
                dropped: &dropped,
                outNodes: &outNodes
            )
        }
    }

    private func readNativeId(_ view: UIView) -> String? {
        guard view.responds(to: Self.nativeIdSelector) else { return nil }
        return view.perform(Self.nativeIdSelector)?.takeUnretainedValue() as? String
    }

    private func classifyViewKind(_ view: UIView, className: String) -> NodeKind {
        switch className {
        case "RCTTextView", "RCTParagraphComponentView":
            return .text
        case "RCTUITextField", "RCTUITextView", "RCTSinglelineTextInputView", "RCTMultilineTextInputView":
            return .input
        case "RCTImageView", "RCTImageComponentView":
            return .image
        case "RCTScrollView", "RCTScrollViewComponentView":
            return .scroll
        case "RCTModalHostView":
            return .modal
        case "WKWebView", "SFSafariViewController":
            return .webView
        case "MTKView", "GLKView", "RCTVideo":
            return .mediaSurface
        default:
            break
        }

        let layerName = String(describing: type(of: view.layer))
        if layerName.contains("PlayerLayer") || layerName.contains("SampleBufferDisplayLayer") {
            return .mediaSurface
        }
        if view is UITextField || view is UITextView { return .input }
        if view is UIButton { return .button }
        if view is UILabel { return .text }
        if view is UIImageView { return .image }
        if view is UISwitch { return .switch }
        if view is UISlider { return .slider }
        if view is UINavigationBar { return .navBar }
        if view is UITableViewCell || view is UICollectionViewCell { return .listItem }
        if view is UIScrollView { return .scroll }
        return .container
    }

    private func isClickable(_ view: UIView) -> Bool {
        if view is UIControl { return true }
        if let recognizers = view.gestureRecognizers,
           recognizers.contains(where: { $0 is UITapGestureRecognizer && $0.isEnabled }) {
            return true
        }
        return false
    }

    private func isSecureTextEntry(_ view: UIView) -> Bool {
        if let tf = view as? UITextField { return tf.isSecureTextEntry }
        if let tv = view as? UITextView { return tv.isSecureTextEntry }
        if let traits = view as? UITextInputTraits {
            return traits.isSecureTextEntry ?? false
        }
        return false
    }

    private func extractSensitiveTextContentType(_ view: UIView) -> SensitiveTextContentType? {
        let ct: UITextContentType?
        if let tf = view as? UITextField {
            ct = tf.textContentType
        } else if let tv = view as? UITextView {
            ct = tv.textContentType
        } else if let traits = view as? UITextInputTraits {
            ct = traits.textContentType ?? nil
        } else {
            ct = nil
        }
        guard let contentType = ct else { return nil }
        return Self.mapUITextContentType(contentType)
    }

    public static func mapUITextContentType(_ contentType: UITextContentType) -> SensitiveTextContentType? {
        switch contentType {
        case .password: return .password
        case .newPassword: return .newPassword
        case .oneTimeCode: return .oneTimeCode
        case .creditCardNumber: return .creditCardNumber
        case .username: return .username
        case .emailAddress: return .emailAddress
        case .telephoneNumber: return .telephoneNumber
        case .name: return .name
        case .givenName: return .givenName
        case .middleName: return .middleName
        case .familyName: return .familyName
        case .fullStreetAddress: return .fullStreetAddress
        case .streetAddressLine1: return .streetAddressLine1
        case .streetAddressLine2: return .streetAddressLine2
        case .postalCode: return .postalCode
        default:
            break
        }

        if #available(iOS 17.0, *) {
            switch contentType {
            case .creditCardExpiration: return .creditCardExpiration
            case .creditCardExpirationMonth: return .creditCardExpirationMonth
            case .creditCardExpirationYear: return .creditCardExpirationYear
            case .creditCardSecurityCode: return .creditCardSecurityCode
            case .creditCardType: return .creditCardType
            case .creditCardName: return .creditCardName
            case .creditCardGivenName: return .creditCardGivenName
            case .creditCardMiddleName: return .creditCardMiddleName
            case .creditCardFamilyName: return .creditCardFamilyName
            case .birthdate: return .birthdate
            case .birthdateDay: return .birthdateDay
            case .birthdateMonth: return .birthdateMonth
            case .birthdateYear: return .birthdateYear
            default:
                break
            }
        }

        if #available(iOS 17.4, *) {
            switch contentType {
            case .cellularEID: return .cellularEID
            case .cellularIMEI: return .cellularIMEI
            default:
                break
            }
        }

        return nil
    }

    private func extractSafeText(_ view: UIView, className: String) -> RawTextPayload? {
        if let label = view as? UILabel, let text = label.text, !text.isEmpty {
            let fontSp = Self.clampToUInt8(label.font?.pointSize ?? 14, min: 6, max: 96)
            return RawTextPayload(value: text, fontSp: fontSp, style: textStyleByte(align: label.textAlignment, font: label.font))
        }
        if let button = view as? UIButton, let title = button.currentTitle, !title.isEmpty {
            let font = button.titleLabel?.font
            let fontSp = Self.clampToUInt8(font?.pointSize ?? 15, min: 6, max: 96)
            return RawTextPayload(value: title, fontSp: fontSp, style: textStyleByte(align: .center, font: font))
        }
        if className == "RCTTextView" && view.responds(to: Self.textStorageSelector) {
            if let storage = view.perform(Self.textStorageSelector)?.takeUnretainedValue() as? NSAttributedString,
               !storage.string.isEmpty {
                return RawTextPayload(value: storage.string, fontSp: 14, style: 0)
            }
        }
        if className == "RCTParagraphComponentView" && view.responds(to: Self.attributedTextSelector) {
            if let attr = view.perform(Self.attributedTextSelector)?.takeUnretainedValue() as? NSAttributedString,
               !attr.string.isEmpty {
                return RawTextPayload(value: attr.string, fontSp: 14, style: 0)
            }
        }
        if let tf = view as? UITextField, let text = tf.text, !text.isEmpty {
            let fontSp = Self.clampToUInt8(tf.font?.pointSize ?? 14, min: 6, max: 96)
            return RawTextPayload(value: text, fontSp: fontSp, style: textStyleByte(align: tf.textAlignment, font: tf.font))
        }
        if let tv = view as? UITextView, let text = tv.text, !text.isEmpty {
            let fontSp = Self.clampToUInt8(tv.font?.pointSize ?? 14, min: 6, max: 96)
            return RawTextPayload(value: text, fontSp: fontSp, style: textStyleByte(align: tv.textAlignment, font: tv.font))
        }
        return nil
    }

    private func extractForegroundColor(_ view: UIView) -> UInt32? {
        if let label = view as? UILabel { return label.textColor.flatMap(colorToRgba) }
        if let button = view as? UIButton { return colorToRgba(button.currentTitleColor) }
        if let tf = view as? UITextField { return tf.textColor.flatMap(colorToRgba) }
        if let tv = view as? UITextView { return tv.textColor.flatMap(colorToRgba) }
        return nil
    }

    private func textStyleByte(align: NSTextAlignment, font: UIFont?) -> UInt8 {
        var style: UInt8 = 0
        switch align {
        case .center: style |= 1
        case .right: style |= 2
        case .justified: style |= 3
        default: break
        }
        if let traits = font?.fontDescriptor.symbolicTraits {
            if traits.contains(.traitBold) { style |= 0x04 }
            if traits.contains(.traitItalic) { style |= 0x08 }
        }
        return style
    }

    private func colorToRgba(_ color: UIColor) -> UInt32? {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard color.getRed(&r, green: &g, blue: &b, alpha: &a) else { return nil }
        let rb = UInt32(Self.clampToUInt8(r * 255.0))
        let gb = UInt32(Self.clampToUInt8(g * 255.0))
        let bb = UInt32(Self.clampToUInt8(b * 255.0))
        let ab = UInt32(Self.clampToUInt8(a * 255.0))
        return (rb << 24) | (gb << 16) | (bb << 8) | ab
    }

    private static func clampToInt32(_ value: CGFloat) -> Int32 {
        guard value.isFinite else { return 0 }
        let rounded = value.rounded()
        if rounded <= CGFloat(Int32.min) { return Int32.min }
        if rounded >= CGFloat(Int32.max) { return Int32.max }
        return Int32(rounded)
    }

    private static func clampToUInt32(_ value: CGFloat) -> UInt32 {
        guard value.isFinite else { return 0 }
        let rounded = value.rounded()
        if rounded <= 0 { return 0 }
        if rounded >= CGFloat(UInt32.max) { return UInt32.max }
        return UInt32(rounded)
    }

    private static func clampToUInt8(_ value: CGFloat, min minVal: UInt8 = 0, max maxVal: UInt8 = 255) -> UInt8 {
        guard value.isFinite else { return minVal }
        let rounded = value.rounded()
        if rounded <= CGFloat(minVal) { return minVal }
        if rounded >= CGFloat(maxVal) { return maxVal }
        return UInt8(rounded)
    }
}
#endif
