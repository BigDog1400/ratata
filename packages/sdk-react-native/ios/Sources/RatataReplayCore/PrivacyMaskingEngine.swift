import Foundation

// ============================================================================
// All 23+ Required iOS UITextContentType P0 Sensitive Kinds (Pure Swift)
// ============================================================================

public enum SensitiveTextContentType: String, CaseIterable, Hashable, Sendable {
    // Password P0 (maskReason = .passwordInput)
    case password
    case newPassword

    // Sensitive Input P0 (maskReason = .sensitiveInput)
    case oneTimeCode
    case creditCardNumber
    case creditCardExpiration
    case creditCardExpirationMonth
    case creditCardExpirationYear
    case creditCardSecurityCode
    case creditCardType
    case creditCardName
    case creditCardGivenName
    case creditCardMiddleName
    case creditCardFamilyName
    case username
    case emailAddress
    case telephoneNumber
    case name
    case givenName
    case middleName
    case familyName
    case fullStreetAddress
    case streetAddressLine1
    case streetAddressLine2

    // Extended iOS 17 / 17.4 P0 PII
    case postalCode
    case birthdate
    case birthdateDay
    case birthdateMonth
    case birthdateYear
    case cellularEID
    case cellularIMEI

    public var maskReason: MaskReason {
        switch self {
        case .password, .newPassword:
            return .passwordInput
        default:
            return .sensitiveInput
        }
    }
}

// ============================================================================
// Mask Policy & NativeID Directive Protocol (SCOPE.md §3)
// ============================================================================

public struct MaskPolicy: Equatable, Sendable {
    public var maskAllTextInputs: Bool
    public var maskAllText: Bool
    public var maskAllImages: Bool
    public var piiScrubber: Bool
    public var maskNativeIdPrefix: String
    public var unmaskNativeIdPrefix: String

    public static let defaultMaskPrefix = "__ratata_mask__"
    public static let defaultUnmaskPrefix = "__ratata_unmask__"

    public static func normalizePrefix(_ raw: String, defaultValue: String) -> String {
        var end = raw.endIndex
        while end > raw.startIndex {
            let prev = raw.index(before: end)
            if raw[prev] == ":" {
                end = prev
            } else {
                break
            }
        }
        return end == raw.startIndex ? defaultValue : String(raw[..<end])
    }

    public var normalizedMaskPrefix: String {
        return Self.normalizePrefix(maskNativeIdPrefix, defaultValue: Self.defaultMaskPrefix)
    }

    public var normalizedUnmaskPrefix: String {
        return Self.normalizePrefix(unmaskNativeIdPrefix, defaultValue: Self.defaultUnmaskPrefix)
    }

    public init(
        maskAllTextInputs: Bool = true,
        maskAllText: Bool = false,
        maskAllImages: Bool = false,
        piiScrubber: Bool = true,
        maskNativeIdPrefix: String = MaskPolicy.defaultMaskPrefix,
        unmaskNativeIdPrefix: String = MaskPolicy.defaultUnmaskPrefix
    ) {
        self.maskAllTextInputs = maskAllTextInputs
        self.maskAllText = maskAllText
        self.maskAllImages = maskAllImages
        self.piiScrubber = piiScrubber
        self.maskNativeIdPrefix = Self.normalizePrefix(maskNativeIdPrefix, defaultValue: Self.defaultMaskPrefix)
        self.unmaskNativeIdPrefix = Self.normalizePrefix(unmaskNativeIdPrefix, defaultValue: Self.defaultUnmaskPrefix)
    }

    public var wireMaskPolicyByte: UInt8 {
        var b: UInt8 = 0
        if maskAllTextInputs { b |= RtrpConstants.maskPolicyAllTextInputs }
        if maskAllText { b |= RtrpConstants.maskPolicyAllText }
        if maskAllImages { b |= RtrpConstants.maskPolicyAllImages }
        if piiScrubber { b |= RtrpConstants.maskPolicyPiiScrubber }
        return b
    }
}

public enum MaskDirective: Equatable, Sendable {
    case none
    case mask(MaskReason)
    case unmask
}

// ============================================================================
// Raw Extracted View Tree Types (UIKit -> Pure Swift Privacy Pipeline)
// ============================================================================

public struct RawTextPayload: Equatable, Sendable {
    public var value: String
    public var fontSp: UInt8
    public var style: UInt8

    public init(value: String, fontSp: UInt8 = 14, style: UInt8 = 0) {
        self.value = value
        self.fontSp = fontSp
        self.style = style
    }
}

public struct RawViewNode: Equatable, Sendable {
    public var nodeId: UInt32
    public var parentId: UInt32
    public var kind: NodeKind
    public var visible: Bool
    public var clipped: Bool
    public var clickable: Bool
    public var focused: Bool
    public var checked: Bool
    public var disabled: Bool
    public var x: Int32
    public var y: Int32
    public var w: UInt32
    public var h: UInt32
    public var bgRgba: UInt32?
    public var fgRgba: UInt32?
    public var border: NodeBorder?
    public var radiusDp: UInt8?
    public var opacity: UInt8?
    public var text: RawTextPayload?
    public var scroll: NodeScroll?
    public var nativeId: String?
    public var accessibilityIdentifier: String?
    public var isSecureTextEntry: Bool
    public var textContentType: SensitiveTextContentType?
    public var inspectionFailed: Bool

    public init(
        nodeId: UInt32,
        parentId: UInt32 = 0,
        kind: NodeKind = .container,
        visible: Bool = true,
        clipped: Bool = false,
        clickable: Bool = false,
        focused: Bool = false,
        checked: Bool = false,
        disabled: Bool = false,
        x: Int32 = 0,
        y: Int32 = 0,
        w: UInt32 = 0,
        h: UInt32 = 0,
        bgRgba: UInt32? = nil,
        fgRgba: UInt32? = nil,
        border: NodeBorder? = nil,
        radiusDp: UInt8? = nil,
        opacity: UInt8? = nil,
        text: RawTextPayload? = nil,
        scroll: NodeScroll? = nil,
        nativeId: String? = nil,
        accessibilityIdentifier: String? = nil,
        isSecureTextEntry: Bool = false,
        textContentType: SensitiveTextContentType? = nil,
        inspectionFailed: Bool = false
    ) {
        self.nodeId = nodeId
        self.parentId = parentId
        self.kind = kind
        self.visible = visible
        self.clipped = clipped
        self.clickable = clickable
        self.focused = focused
        self.checked = checked
        self.disabled = disabled
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.bgRgba = bgRgba
        self.fgRgba = fgRgba
        self.border = border
        self.radiusDp = radiusDp
        self.opacity = opacity
        self.text = text
        self.scroll = scroll
        self.nativeId = nativeId
        self.accessibilityIdentifier = accessibilityIdentifier
        self.isSecureTextEntry = isSecureTextEntry
        self.textContentType = textContentType
        self.inspectionFailed = inspectionFailed
    }
}

public struct RawWindow: Equatable, Sendable {
    public var winId: UInt32
    public var winFlags: UInt8
    public var isSecure: Bool
    public var x: Int32
    public var y: Int32
    public var w: UInt32
    public var h: UInt32
    public var dimAlpha: UInt8
    public var nodes: [RawViewNode]

    public init(
        winId: UInt32,
        winFlags: UInt8 = RtrpConstants.winFlagFocused,
        isSecure: Bool = false,
        x: Int32 = 0,
        y: Int32 = 0,
        w: UInt32,
        h: UInt32,
        dimAlpha: UInt8 = 0,
        nodes: [RawViewNode] = []
    ) {
        self.winId = winId
        self.winFlags = winFlags
        self.isSecure = isSecure
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.dimAlpha = dimAlpha
        self.nodes = nodes
    }
}

public struct PrivacyDecision: Equatable, Sendable {
    public let masked: Bool
    public let maskReason: MaskReason?
    public let isP0: Bool
    public let skipSubtree: Bool
    public let effectiveKind: NodeKind
    public let propagateExplicitUnmask: Bool

    public init(
        masked: Bool,
        maskReason: MaskReason?,
        isP0: Bool,
        skipSubtree: Bool,
        effectiveKind: NodeKind,
        propagateExplicitUnmask: Bool = false
    ) {
        self.masked = masked
        self.maskReason = maskReason
        self.isP0 = isP0
        self.skipSubtree = skipSubtree
        self.effectiveKind = effectiveKind
        self.propagateExplicitUnmask = propagateExplicitUnmask
    }
}

public struct SanitizedWindowResult: Equatable, Sendable {
    public let snapshot: WindowSnapshot
    public let maskBoxes: [MaskBox]
}

// ============================================================================
// PrivacyMaskingEngine (Strict P0 > P1 > P2 + Zero Password-Length Side-Channel)
// ============================================================================

public enum PrivacyMaskingEngine {
    /// Parses canonical `nativeID` / `accessibilityIdentifier` markers per `SCOPE.md §3`.
    /// Accepts:
    /// - bare `"__ratata_mask__"` -> `.mask(.explicitMask)`
    /// - `"__ratata_mask__:<reason>"` and `"__ratata_mask__:<reason>:<userNativeId>"` -> `.mask(parsedReason ?? .explicitMask)`
    /// - bare `"__ratata_unmask__"` and `"__ratata_unmask__:..."` -> `.unmask`
    /// - custom prefixes from `MaskPolicy` when configured via `setMaskRules`.
    public static func parseDirective(
        _ identifier: String?,
        policy: MaskPolicy = MaskPolicy()
    ) -> MaskDirective {
        guard let raw = identifier, !raw.isEmpty else {
            return .none
        }

        let maskPrefixes = uniquePrefixes(MaskPolicy.defaultMaskPrefix, policy.normalizedMaskPrefix)
        for prefix in maskPrefixes {
            if raw == prefix {
                return .mask(.explicitMask)
            }
            if raw.hasPrefix(prefix + ":") {
                let remainder = raw.dropFirst(prefix.count + 1)
                let reasonToken = remainder.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
                if !reasonToken.isEmpty, let parsed = try? MaskReason.fromString(reasonToken) {
                    return .mask(parsed)
                }
                return .mask(.explicitMask)
            }
        }

        let unmaskPrefixes = uniquePrefixes(MaskPolicy.defaultUnmaskPrefix, policy.normalizedUnmaskPrefix)
        for prefix in unmaskPrefixes {
            if raw == prefix || raw.hasPrefix(prefix + ":") {
                return .unmask
            }
        }

        return .none
    }

    /// Extracts optional user-supplied test ID suffix from `"__ratata_mask__:<reason>:<userNativeId>"`,
    /// `"__ratata_unmask__:explicit:<userNativeId>"`, or short-form `"__ratata_unmask__:<userNativeId>"`,
    /// returning raw identifier when no directive prefix is present.
    public static func extractUserTestId(
        _ identifier: String?,
        policy: MaskPolicy = MaskPolicy()
    ) -> String? {
        guard let raw = identifier, !raw.isEmpty else { return nil }

        let maskPrefixes = uniquePrefixes(MaskPolicy.defaultMaskPrefix, policy.normalizedMaskPrefix)
        for prefix in maskPrefixes {
            if raw == prefix { return nil }
            if raw.hasPrefix(prefix + ":") {
                let remainder = raw.dropFirst(prefix.count + 1)
                if let colonIdx = remainder.firstIndex(of: ":") {
                    let userPart = remainder[remainder.index(after: colonIdx)...]
                    return userPart.isEmpty ? nil : String(userPart)
                }
                return nil
            }
        }

        let unmaskPrefixes = uniquePrefixes(MaskPolicy.defaultUnmaskPrefix, policy.normalizedUnmaskPrefix)
        for prefix in unmaskPrefixes {
            if raw == prefix { return nil }
            if raw.hasPrefix(prefix + ":") {
                let remainder = raw.dropFirst(prefix.count + 1)
                if let colonIdx = remainder.firstIndex(of: ":") {
                    let userPart = remainder[remainder.index(after: colonIdx)...]
                    return userPart.isEmpty ? nil : String(userPart)
                }
                if remainder.isEmpty || remainder == "explicit" {
                    return nil
                }
                return String(remainder)
            }
        }

        return raw
    }

    private static func uniquePrefixes(_ values: String...) -> [String] {
        var result = [String]()
        for v in values where !v.isEmpty && !result.contains(v) {
            result.append(v)
        }
        return result
    }

    /// Evaluates P0 > Subtree Inheritance > Self Mask > WebView/Media > Explicit Unmask > P1/P2 for a single node.
    public static func evaluateNode(
        _ node: RawViewNode,
        policy: MaskPolicy,
        ancestorMasked: Bool,
        ancestorMaskReason: MaskReason? = nil,
        ancestorExplicitUnmask: Bool = false
    ) -> PrivacyDecision {
        // -----------------------------------------------------------------
        // P0: Unconditional Fail-Closed & Sensitive Inputs (NEVER disabled)
        // -----------------------------------------------------------------
        if node.inspectionFailed {
            return PrivacyDecision(
                masked: true,
                maskReason: .failClosedError,
                isP0: true,
                skipSubtree: true,
                effectiveKind: .masked,
                propagateExplicitUnmask: false
            )
        }
        if node.isSecureTextEntry {
            return PrivacyDecision(
                masked: true,
                maskReason: .passwordInput,
                isP0: true,
                skipSubtree: false,
                effectiveKind: node.kind,
                propagateExplicitUnmask: false
            )
        }
        if let contentType = node.textContentType {
            return PrivacyDecision(
                masked: true,
                maskReason: contentType.maskReason,
                isP0: true,
                skipSubtree: false,
                effectiveKind: node.kind,
                propagateExplicitUnmask: false
            )
        }

        // -----------------------------------------------------------------
        // Hard Subtree Propagation: ancestor mask ALWAYS wins (even over child unmask!)
        // -----------------------------------------------------------------
        if ancestorMasked {
            return PrivacyDecision(
                masked: true,
                maskReason: ancestorMaskReason ?? .explicitMask,
                isP0: false,
                skipSubtree: false,
                effectiveKind: node.kind,
                propagateExplicitUnmask: false
            )
        }

        // Resolve explicit directive from nativeID (preferred) or accessibilityIdentifier.
        let nativeDirective = parseDirective(node.nativeId, policy: policy)
        let accDirective = parseDirective(node.accessibilityIdentifier, policy: policy)
        let directive: MaskDirective
        switch (nativeDirective, accDirective) {
        case (.mask(let r), _): directive = .mask(r)
        case (_, .mask(let r)): directive = .mask(r)
        case (.unmask, _), (_, .unmask): directive = .unmask
        default: directive = .none
        }

        // -----------------------------------------------------------------
        // P1: Explicit Mask & Opaque WebView/Media (non-unmaskable)
        // -----------------------------------------------------------------
        if case .mask(let reason) = directive {
            return PrivacyDecision(
                masked: true,
                maskReason: reason,
                isP0: false,
                skipSubtree: false,
                effectiveKind: node.kind,
                propagateExplicitUnmask: false
            )
        }

        if node.kind == .webView || node.kind == .mediaSurface {
            return PrivacyDecision(
                masked: true,
                maskReason: .webViewOrMedia,
                isP0: false,
                skipSubtree: false,
                effectiveKind: node.kind,
                propagateExplicitUnmask: false
            )
        }

        // Effective explicit unmask applies only when neither P0, ancestor mask, self mask,
        // nor opaque WebView/Media applies.
        let effectiveExplicitUnmask = (directive == .unmask) || ancestorExplicitUnmask

        // -----------------------------------------------------------------
        // P1: Default Text Inputs (opt-out via explicit self or ancestor __ratata_unmask__)
        // -----------------------------------------------------------------
        if node.kind == .input && policy.maskAllTextInputs && !effectiveExplicitUnmask {
            return PrivacyDecision(
                masked: true,
                maskReason: .textInputDefault,
                isP0: false,
                skipSubtree: false,
                effectiveKind: node.kind,
                propagateExplicitUnmask: false
            )
        }

        // -----------------------------------------------------------------
        // P2: Configurable Policies (opt-out via explicit self or ancestor __ratata_unmask__)
        // -----------------------------------------------------------------
        if !effectiveExplicitUnmask {
            if policy.maskAllText && node.text != nil {
                return PrivacyDecision(
                    masked: true,
                    maskReason: .allTextPolicy,
                    isP0: false,
                    skipSubtree: false,
                    effectiveKind: node.kind,
                    propagateExplicitUnmask: false
                )
            }
            if policy.maskAllImages && node.kind == .image {
                return PrivacyDecision(
                    masked: true,
                    maskReason: .allImagesPolicy,
                    isP0: false,
                    skipSubtree: false,
                    effectiveKind: node.kind,
                    propagateExplicitUnmask: false
                )
            }
            if policy.piiScrubber, let text = node.text, containsPii(text.value) {
                return PrivacyDecision(
                    masked: true,
                    maskReason: .piiScrubber,
                    isP0: false,
                    skipSubtree: false,
                    effectiveKind: node.kind,
                    propagateExplicitUnmask: false
                )
            }
        }

        return PrivacyDecision(
            masked: false,
            maskReason: nil,
            isP0: false,
            skipSubtree: false,
            effectiveKind: node.kind,
            propagateExplicitUnmask: effectiveExplicitUnmask
        )
    }

    /// Sanitizes an entire `RawWindow` into a privacy-verified `WindowSnapshot` + `[MaskBox]`.
    /// - Enforces `WIN_FLAG_SECURE` zero-node invariant.
    /// - Propagates masked state down every descendant subtree (preventing `unmasked_text_in_masked_subtree`).
    /// - Skips subtrees of fail-closed error nodes.
    /// - NEVER interns masked text into `stringTable` (zero password-length side-channel!).
    public static func sanitizeWindow(
        _ rawWindow: RawWindow,
        policy: MaskPolicy,
        stringTable: StringTableBuilder
    ) -> SanitizedWindowResult {
        let isSecure = rawWindow.isSecure || (rawWindow.winFlags & RtrpConstants.winFlagSecure) != 0
        if isSecure {
            let secureFlags = rawWindow.winFlags | RtrpConstants.winFlagSecure
            let snapshot = WindowSnapshot(
                winId: rawWindow.winId,
                winFlags: secureFlags,
                x: rawWindow.x,
                y: rawWindow.y,
                w: rawWindow.w,
                h: rawWindow.h,
                dimAlpha: rawWindow.dimAlpha,
                nodes: []
            )
            let boxes = [MaskBox(x: rawWindow.x, y: rawWindow.y, w: rawWindow.w, h: rawWindow.h, reason: .flagSecure)]
            return SanitizedWindowResult(snapshot: snapshot, maskBoxes: boxes)
        }

        enum CachedMask {
            case unmasked
            case masked(MaskReason)
        }

        // Strict O(N) memoized caches for masked/unmasked states, explicit unmask propagation, and skipped subtrees.
        var resolvedMask = [UInt32: CachedMask](minimumCapacity: rawWindow.nodes.count)
        var resolvedExplicitUnmask = [UInt32: Bool](minimumCapacity: rawWindow.nodes.count)
        var resolvedSkipped = [UInt32: Bool](minimumCapacity: rawWindow.nodes.count)

        // Index nodes by id for ancestor lookup in case a child precedes its parent.
        var rawById = [UInt32: RawViewNode](minimumCapacity: rawWindow.nodes.count)
        for n in rawWindow.nodes {
            rawById[n.nodeId] = n
        }

        func isSubtreeSkipped(_ startParentId: UInt32, selfNodeId: UInt32) -> Bool {
            if startParentId == 0 { return false }
            if let cached = resolvedSkipped[startParentId] { return cached }

            var path = [UInt32]()
            var inPath = Set<UInt32>([selfNodeId])
            var curr = startParentId
            var skipped = false
            var hitSelfCycle = false

            while curr != 0 {
                if let cached = resolvedSkipped[curr] {
                    skipped = cached
                    break
                }
                if !inPath.insert(curr).inserted {
                    hitSelfCycle = (curr == selfNodeId)
                    skipped = false
                    break
                }
                guard let parent = rawById[curr] else {
                    skipped = false
                    break
                }
                path.append(curr)
                if parent.inspectionFailed {
                    skipped = true
                    break
                }
                curr = parent.parentId
            }

            if skipped || !hitSelfCycle {
                for ancestorId in path {
                    resolvedSkipped[ancestorId] = skipped
                }
            }
            return skipped
        }

        func resolveAncestorState(
            _ startParentId: UInt32,
            selfNodeId: UInt32
        ) -> (maskReason: MaskReason?, explicitUnmask: Bool) {
            if startParentId == 0 { return (nil, false) }
            if let cached = resolvedMask[startParentId] {
                switch cached {
                case .unmasked:
                    return (nil, resolvedExplicitUnmask[startParentId] ?? false)
                case .masked(let r):
                    return (r, false)
                }
            }

            var path = [UInt32]()
            var inPath = Set<UInt32>([selfNodeId])
            var curr = startParentId
            var baseMask: CachedMask = .unmasked
            var baseExplicitUnmask = false

            while curr != 0 {
                if let cached = resolvedMask[curr] {
                    baseMask = cached
                    switch cached {
                    case .unmasked:
                        baseExplicitUnmask = resolvedExplicitUnmask[curr] ?? false
                    case .masked:
                        baseExplicitUnmask = false
                    }
                    break
                }
                if !inPath.insert(curr).inserted {
                    // Corrupted cyclic parent chain: fail-closed so cyclic nodes never leak text.
                    baseMask = .masked(.failClosedError)
                    baseExplicitUnmask = false
                    break
                }
                guard let node = rawById[curr] else {
                    baseMask = .unmasked
                    baseExplicitUnmask = false
                    break
                }
                path.append(curr)
                curr = node.parentId
            }

            // Unwind from topmost unresolved ancestor down to startParentId, memoizing every node.
            var runningMask = baseMask
            var runningExplicitUnmask = baseExplicitUnmask
            for ancestorId in path.reversed() {
                guard let ancNode = rawById[ancestorId] else { continue }
                let ancReason: MaskReason?
                switch runningMask {
                case .unmasked: ancReason = nil
                case .masked(let r): ancReason = r
                }
                let dec = evaluateNode(
                    ancNode,
                    policy: policy,
                    ancestorMasked: ancReason != nil,
                    ancestorMaskReason: ancReason,
                    ancestorExplicitUnmask: ancReason == nil ? runningExplicitUnmask : false
                )
                if dec.skipSubtree {
                    resolvedSkipped[ancestorId] = true
                }
                if dec.masked {
                    runningMask = .masked(dec.maskReason ?? .explicitMask)
                    runningExplicitUnmask = false
                } else {
                    runningMask = .unmasked
                    runningExplicitUnmask = dec.propagateExplicitUnmask
                }
                resolvedMask[ancestorId] = runningMask
                resolvedExplicitUnmask[ancestorId] = runningExplicitUnmask
            }

            switch runningMask {
            case .unmasked: return (nil, runningExplicitUnmask)
            case .masked(let r): return (r, false)
            }
        }

        var outNodes = [WireframeNode]()
        outNodes.reserveCapacity(rawWindow.nodes.count)
        var maskBoxes = [MaskBox]()

        for raw in rawWindow.nodes {
            if isSubtreeSkipped(raw.parentId, selfNodeId: raw.nodeId) {
                resolvedSkipped[raw.nodeId] = true
                continue
            }

            let ancestorState = resolveAncestorState(raw.parentId, selfNodeId: raw.nodeId)
            let decision = evaluateNode(
                raw,
                policy: policy,
                ancestorMasked: ancestorState.maskReason != nil,
                ancestorMaskReason: ancestorState.maskReason,
                ancestorExplicitUnmask: ancestorState.explicitUnmask
            )

            if decision.skipSubtree {
                resolvedSkipped[raw.nodeId] = true
            } else if resolvedSkipped[raw.nodeId] == nil {
                resolvedSkipped[raw.nodeId] = false
            }
            if decision.masked {
                let reason = decision.maskReason ?? .explicitMask
                resolvedMask[raw.nodeId] = .masked(reason)
                resolvedExplicitUnmask[raw.nodeId] = false
                if raw.w > 0 && raw.h > 0 {
                    maskBoxes.append(MaskBox(x: raw.x, y: raw.y, w: raw.w, h: raw.h, reason: reason))
                }
            } else {
                resolvedMask[raw.nodeId] = .unmasked
                resolvedExplicitUnmask[raw.nodeId] = decision.propagateExplicitUnmask
            }

            // ZERO PASSWORD-LENGTH SIDE-CHANNEL:
            // Masked nodes NEVER intern raw text and emit `text = nil`.
            let wireText: NodeText?
            if !decision.masked, let rawText = raw.text {
                let sid = stringTable.intern(rawText.value)
                wireText = NodeText(textSid: sid, fontSp: rawText.fontSp, style: rawText.style)
            } else {
                wireText = nil
            }

            let userTestId = extractUserTestId(raw.nativeId, policy: policy)
                ?? extractUserTestId(raw.accessibilityIdentifier, policy: policy)
            let testIdSid: UInt32?
            if let tid = userTestId, !tid.isEmpty {
                testIdSid = stringTable.intern(tid)
            } else {
                testIdSid = nil
            }

            outNodes.append(WireframeNode(
                nodeId: raw.nodeId,
                parentId: raw.parentId,
                kind: decision.effectiveKind,
                visible: raw.visible,
                masked: decision.masked,
                clipped: raw.clipped,
                clickable: raw.clickable,
                focused: raw.focused,
                checked: raw.checked,
                disabled: raw.disabled,
                x: raw.x,
                y: raw.y,
                w: raw.w,
                h: raw.h,
                bgRgba: raw.bgRgba,
                fgRgba: raw.fgRgba,
                border: raw.border,
                radiusDp: raw.radiusDp,
                opacity: raw.opacity,
                text: wireText,
                scroll: raw.scroll,
                testIdSid: testIdSid,
                maskReason: decision.maskReason
            ))
        }

        let snapshot = WindowSnapshot(
            winId: rawWindow.winId,
            winFlags: rawWindow.winFlags & ~RtrpConstants.winFlagSecure,
            x: rawWindow.x,
            y: rawWindow.y,
            w: rawWindow.w,
            h: rawWindow.h,
            dimAlpha: rawWindow.dimAlpha,
            nodes: outNodes
        )
        return SanitizedWindowResult(snapshot: snapshot, maskBoxes: maskBoxes)
    }

    // =========================================================================
    // Pure-Swift PII Scrubber (Luhn PAN 13-19, Email, US SSN, Phone, JWT)
    // =========================================================================

    public static func containsPii(_ text: String) -> Bool {
        if text.utf8.count < 6 { return false }
        return containsEmail(text) ||
            containsSsn(text) ||
            containsLuhnCard(text) ||
            containsPhone(text) ||
            containsJwt(text)
    }

    private static func isAsciiDigit(_ b: UInt8) -> Bool {
        return b >= 0x30 && b <= 0x39
    }

    private static func isWordChar(_ b: UInt8) -> Bool {
        return isAsciiLetter(b) || isAsciiDigit(b) || b == 0x5F // '_'
    }

    private static func isBase64UrlChar(_ b: UInt8) -> Bool {
        return isAsciiLetter(b) || isAsciiDigit(b) || b == 0x2D || b == 0x5F // '-', '_'
    }

    private static func isHorizontalSpace(_ b: UInt8) -> Bool {
        return b == 0x20 || b == 0x09 // ' ', '\t'
    }

    private static func isEmailLocalChar(_ b: UInt8) -> Bool {
        return (b >= 0x30 && b <= 0x39) ||
            (b >= 0x41 && b <= 0x5A) ||
            (b >= 0x61 && b <= 0x7A) ||
            b == 0x2E || b == 0x5F || b == 0x25 || b == 0x2B || b == 0x2D
    }

    private static func isEmailDomainChar(_ b: UInt8) -> Bool {
        return (b >= 0x30 && b <= 0x39) ||
            (b >= 0x41 && b <= 0x5A) ||
            (b >= 0x61 && b <= 0x7A) ||
            b == 0x2D || b == 0x2E
    }

    private static func isAsciiLetter(_ b: UInt8) -> Bool {
        return (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
    }

    private static func isEmailTrailingPunct(_ b: UInt8) -> Bool {
        switch b {
        case 0x2E, 0x2C, 0x3B, 0x3A, 0x21, 0x3F, 0x29, 0x5D, 0x7D, 0x22, 0x27, 0x2D:
            // '.', ',', ';', ':', '!', '?', ')', ']', '}', '"', '\'', '-'
            return true
        default:
            return false
        }
    }

    private static func containsEmail(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        let n = bytes.count
        for i in 0..<n where bytes[i] == 0x40 { // '@'
            var left = i
            while left > 0 && isEmailLocalChar(bytes[left - 1]) {
                left -= 1
            }
            while left < i && bytes[left] == 0x2E {
                left += 1
            }
            guard i - left >= 1, bytes[i - 1] != 0x2E else { continue }

            var right = i + 1
            while right < n && isEmailDomainChar(bytes[right]) {
                right += 1
            }
            // Trim trailing sentence/enclosure punctuation (e.g., "alice@example.com.")
            var domainEnd = right
            while domainEnd > i + 1 && isEmailTrailingPunct(bytes[domainEnd - 1]) {
                domainEnd -= 1
            }
            let domainStart = i + 1
            guard domainEnd > domainStart else { continue }
            // Reject leading dot/hyphen in domain
            if bytes[domainStart] == 0x2E || bytes[domainStart] == 0x2D {
                continue
            }

            // Validate dot-separated domain labels (reject empty labels '..' and leading/trailing hyphens)
            var labelStart = domainStart
            var labelCount = 0
            var lastLabelStart = domainStart
            var lastLabelEnd = domainStart
            var validDomain = true
            var idx = domainStart
            while true {
                if idx == domainEnd || bytes[idx] == 0x2E {
                    let labelLen = idx - labelStart
                    if labelLen == 0 || bytes[labelStart] == 0x2D || bytes[idx - 1] == 0x2D {
                        validDomain = false
                        break
                    }
                    labelCount += 1
                    lastLabelStart = labelStart
                    lastLabelEnd = idx
                    if idx == domainEnd {
                        break
                    }
                    labelStart = idx + 1
                }
                idx += 1
            }
            guard validDomain && labelCount >= 2 else { continue }

            // TLD must be >= 2 ASCII letters
            let tldLen = lastLabelEnd - lastLabelStart
            guard tldLen >= 2 else { continue }
            var tldAllLetters = true
            for k in lastLabelStart..<lastLabelEnd {
                if !isAsciiLetter(bytes[k]) {
                    tldAllLetters = false
                    break
                }
            }
            if tldAllLetters {
                return true
            }
        }
        return false
    }

    /// Strictly O(N) US SSN scanner with word boundaries, consistent '-'/' ' separators, and SSA exclusions.
    private static func containsSsn(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        let n = bytes.count
        if n < 11 { return false }
        var i = 0
        while i <= n - 11 {
            if isAsciiDigit(bytes[i]) && (i == 0 || !isWordChar(bytes[i - 1])) {
                let tightLeftDash = i >= 2 && bytes[i - 1] == 0x2D && isAsciiDigit(bytes[i - 2])
                if !tightLeftDash && matchesSsnAt(bytes, start: i, count: n) {
                    return true
                }
            }
            i += 1
        }
        return false
    }

    private static func matchesSsnAt(_ bytes: [UInt8], start: Int, count n: Int) -> Bool {
        let sep = bytes[start + 3]
        if sep != 0x2D && sep != 0x20 { return false } // '-' or ' '
        if bytes[start + 6] != sep { return false }

        let c1 = bytes[start + 1]
        let c2 = bytes[start + 2]
        if !isAsciiDigit(c1) || !isAsciiDigit(c2) { return false }
        let area = Int(bytes[start] - 0x30) * 100 + Int(c1 - 0x30) * 10 + Int(c2 - 0x30)
        if area == 0 || area == 666 || area >= 900 { return false }

        let g0 = bytes[start + 4]
        let g1 = bytes[start + 5]
        if !isAsciiDigit(g0) || !isAsciiDigit(g1) { return false }
        let group = Int(g0 - 0x30) * 10 + Int(g1 - 0x30)
        if group == 0 { return false }

        let s0 = bytes[start + 7]
        let s1 = bytes[start + 8]
        let s2 = bytes[start + 9]
        let s3 = bytes[start + 10]
        if !isAsciiDigit(s0) || !isAsciiDigit(s1) || !isAsciiDigit(s2) || !isAsciiDigit(s3) {
            return false
        }
        let serial = Int(s0 - 0x30) * 1000 + Int(s1 - 0x30) * 100 + Int(s2 - 0x30) * 10 + Int(s3 - 0x30)
        if serial == 0 { return false }

        let end = start + 11
        if end < n {
            if isWordChar(bytes[end]) { return false }
            if end + 1 < n && bytes[end] == 0x2D && isAsciiDigit(bytes[end + 1]) { return false }
        }
        return true
    }

    public static func luhnValid(_ digits: [Int]) -> Bool {
        guard digits.count >= 13 && digits.count <= 19 else { return false }
        var sum = 0
        var doubleNext = false
        for d in digits.reversed() {
            var val = d
            if doubleNext {
                val *= 2
                if val > 9 { val -= 9 }
            }
            sum += val
            doubleNext.toggle()
        }
        return sum % 10 == 0
    }

    private static func containsLuhnCard(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        let n = bytes.count
        var i = 0
        while i < n {
            if isAsciiDigit(bytes[i]) {
                // Tokenize contiguous digit groups separated by a single space (' ') or dash ('-').
                var groups = [[Int]]()
                var j = i
                while j < n && isAsciiDigit(bytes[j]) {
                    var group = [Int]()
                    while j < n && isAsciiDigit(bytes[j]) {
                        group.append(Int(bytes[j] - 0x30))
                        j += 1
                    }
                    groups.append(group)
                    // Continue run only if followed by a single space or dash AND another digit
                    if j + 1 < n && (bytes[j] == 0x20 || bytes[j] == 0x2D) && isAsciiDigit(bytes[j + 1]) {
                        j += 1
                    } else {
                        break
                    }
                }

                // Test every contiguous sub-span of digit groups totaling 13..19 digits.
                // Inner loop breaks at > 19 digits, keeping overall runtime strictly O(N).
                var candidate = [Int]()
                candidate.reserveCapacity(19)
                for startIdx in 0..<groups.count {
                    candidate.removeAll(keepingCapacity: true)
                    for endIdx in startIdx..<groups.count {
                        let g = groups[endIdx]
                        if candidate.count + g.count > 19 {
                            break
                        }
                        candidate.append(contentsOf: g)
                        if candidate.count >= 13 && luhnValid(candidate) {
                            return true
                        }
                    }
                }
                i = j
            } else {
                i += 1
            }
        }
        return false
    }

    private static func isPhoneSeparator(_ b: UInt8) -> Bool {
        return b == 0x20 || b == 0x09 || b == 0x2E || b == 0x2D // ' ', '\t', '.', '-'
    }

    /// Strictly O(N) NANP and international E.164-like phone scanner (10-15 digits).
    private static func containsPhone(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        let n = bytes.count
        if n < 10 { return false }
        var i = 0
        while i < n {
            let b = bytes[i]
            if b == 0x2B && i + 10 < n && bytes[i + 1] >= 0x31 && bytes[i + 1] <= 0x39 {
                if matchesIntlPhoneAt(bytes, plusIdx: i, count: n) { return true }
            } else if b >= 0x32 && b <= 0x39 && i + 9 < n {
                if matchesNanpCoreAt(bytes, start: i, count: n) { return true }
            }
            i += 1
        }
        return false
    }

    private static func matchesIntlPhoneAt(_ bytes: [UInt8], plusIdx: Int, count n: Int) -> Bool {
        if plusIdx > 0 && isWordChar(bytes[plusIdx - 1]) { return false }
        let limit = min(n, plusIdx + 1 + 36)
        var j = plusIdx + 1
        var digits = 0
        var lastWasSep = false
        var inParen = false
        var parenDigits = 0
        var parenGroups = 0
        var lastEndAfterDigitOrClose = plusIdx + 1
        var validAtBoundary = false

        while j < limit {
            let b = bytes[j]
            if isAsciiDigit(b) {
                digits += 1
                if digits > 15 { return validAtBoundary }
                if inParen {
                    parenDigits += 1
                    if parenDigits > 5 { return validAtBoundary }
                }
                lastWasSep = false
                j += 1
                lastEndAfterDigitOrClose = j
            } else if b == 0x28 { // '('
                if !inParen && parenGroups == 0 && digits >= 1 && digits <= 4 &&
                    j + 1 < limit && isAsciiDigit(bytes[j + 1]) {
                    inParen = true
                    parenDigits = 0
                    lastWasSep = false
                    j += 1
                } else {
                    break
                }
            } else if b == 0x29 { // ')'
                if inParen && parenDigits >= 1 && parenDigits <= 5 {
                    inParen = false
                    parenGroups += 1
                    lastWasSep = false
                    j += 1
                    lastEndAfterDigitOrClose = j
                } else {
                    break
                }
            } else if isPhoneSeparator(b) {
                if !inParen && !lastWasSep {
                    if isHorizontalSpace(b) && digits >= 10 && digits <= 15 {
                        validAtBoundary = true
                    }
                    lastWasSep = true
                    j += 1
                } else {
                    break
                }
            } else {
                break
            }
        }

        if validAtBoundary { return true }
        if inParen || digits < 10 || digits > 15 { return false }
        let end = lastEndAfterDigitOrClose
        if end < n {
            let next = bytes[end]
            if isWordChar(next) { return false }
            if end + 1 < n && (next == 0x2D || next == 0x2E || next == 0x3A) && isAsciiDigit(bytes[end + 1]) {
                return false
            }
        }
        return true
    }

    private static func matchesNanpCoreAt(_ bytes: [UInt8], start: Int, count n: Int) -> Bool {
        if !isAsciiDigit(bytes[start + 1]) || !isAsciiDigit(bytes[start + 2]) { return false }

        let hasOpenParen = start > 0 && bytes[start - 1] == 0x28 // '('
        if hasOpenParen {
            if start >= 2 && isWordChar(bytes[start - 2]) { return false }
        } else if start > 0 {
            let prev = bytes[start - 1]
            if isAsciiDigit(prev) {
                // Allow ONLY a standalone unseparated 11-digit NANP "1" prefix (e.g. "14155552671").
                if prev != 0x31 { return false } // '1'
                if start >= 2 && isWordChar(bytes[start - 2]) { return false }
                if start >= 3 &&
                    (bytes[start - 2] == 0x2D || bytes[start - 2] == 0x2E || bytes[start - 2] == 0x3A) &&
                    isAsciiDigit(bytes[start - 3]) {
                    return false
                }
                if !isAsciiDigit(bytes[start + 3]) || !isAsciiDigit(bytes[start + 6]) { return false }
            } else if isWordChar(prev) {
                return false
            } else if start >= 2 &&
                (prev == 0x2D || prev == 0x2E || prev == 0x3A) &&
                isAsciiDigit(bytes[start - 2]) {
                // Allow ONLY a standalone NANP country code "1-" / "1." / "+1-" prefix.
                if bytes[start - 2] != 0x31 { return false } // '1'
                if start >= 3 && isWordChar(bytes[start - 3]) { return false }
                if start >= 4 &&
                    (bytes[start - 3] == 0x2D || bytes[start - 3] == 0x2E || bytes[start - 3] == 0x3A) &&
                    isAsciiDigit(bytes[start - 4]) {
                    return false
                }
            }
        }

        var p = start + 3
        if hasOpenParen {
            if p >= n || bytes[p] != 0x29 { return false } // ')'
            p += 1
            if p < n && isPhoneSeparator(bytes[p]) { p += 1 }
            if p + 7 > n { return false }
            if bytes[p] < 0x32 || bytes[p] > 0x39 || !isAsciiDigit(bytes[p + 1]) || !isAsciiDigit(bytes[p + 2]) {
                return false
            }
            p += 3
            if p < n && isPhoneSeparator(bytes[p]) { p += 1 }
            if p + 4 > n { return false }
        } else {
            let sep1: UInt8
            if p < n && isPhoneSeparator(bytes[p]) {
                sep1 = bytes[p]
                p += 1
            } else {
                sep1 = 0
            }
            if p + 7 > n { return false }
            if bytes[p] < 0x32 || bytes[p] > 0x39 || !isAsciiDigit(bytes[p + 1]) || !isAsciiDigit(bytes[p + 2]) {
                return false
            }
            p += 3
            let sep2: UInt8
            if p < n && isPhoneSeparator(bytes[p]) {
                sep2 = bytes[p]
                p += 1
            } else {
                sep2 = 0
            }
            if (sep1 == 0) != (sep2 == 0) { return false }
            if p + 4 > n { return false }
        }

        if !isAsciiDigit(bytes[p]) ||
            !isAsciiDigit(bytes[p + 1]) ||
            !isAsciiDigit(bytes[p + 2]) ||
            !isAsciiDigit(bytes[p + 3]) {
            return false
        }

        let end = p + 4
        if end < n {
            let next = bytes[end]
            if isWordChar(next) { return false }
            if end + 1 < n && (next == 0x2D || next == 0x2E || next == 0x3A) && isAsciiDigit(bytes[end + 1]) {
                return false
            }
        }
        return true
    }

    /// Strictly O(N) 3-segment base64url JWT detector anchored on `eyJ`.
    private static func containsJwt(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        let n = bytes.count
        if n < 26 { return false }
        var searchFrom = 0
        while searchFrom <= n - 26 {
            var idx = -1
            var scan = searchFrom
            let maxStart = n - 26
            while scan <= maxStart {
                if bytes[scan] == 0x65 && bytes[scan + 1] == 0x79 && bytes[scan + 2] == 0x4A { // "eyJ"
                    idx = scan
                    break
                }
                scan += 1
            }
            if idx < 0 { return false }
            if idx > 0 && isBase64UrlChar(bytes[idx - 1]) {
                searchFrom = idx + 3
                continue
            }
            var i = idx + 3
            while i < n && isBase64UrlChar(bytes[i]) { i += 1 }
            let seg1Len = i - idx
            if seg1Len >= 8 && i < n && bytes[i] == 0x2E { // '.'
                let seg2Start = i + 1
                i = seg2Start
                while i < n && isBase64UrlChar(bytes[i]) { i += 1 }
                let seg2Len = i - seg2Start
                if seg2Len >= 8 && i < n && bytes[i] == 0x2E { // '.'
                    let seg3Start = i + 1
                    i = seg3Start
                    while i < n && isBase64UrlChar(bytes[i]) { i += 1 }
                    let seg3Len = i - seg3Start
                    if seg3Len >= 8 && !(i < n && bytes[i] == 0x2E && i + 1 < n && isBase64UrlChar(bytes[i + 1])) {
                        return true
                    }
                }
            }
            searchFrom = max(idx + 3, i)
        }
        return false
    }
}
