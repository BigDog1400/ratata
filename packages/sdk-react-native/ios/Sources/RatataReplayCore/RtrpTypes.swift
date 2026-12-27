import Foundation

// ============================================================================
// Wire Constants & Hard Anti-OOM Caps (Bit-exact with docs/protocol.md §4)
// ============================================================================

public enum RtrpConstants {
    public static let magic: [UInt8] = [0x52, 0x54, 0x52, 0x50] // "RTRP"
    public static let version: UInt8 = 1
    public static let prefixLen: Int = 6
    public static let headerLenFieldSize: Int = 2
    public static let minHeaderLen: Int = 69
    public static let minChunkLen: Int = prefixLen + headerLenFieldSize + minHeaderLen // 77
    public static let crc32Len: Int = 4

    public static let maxUncompressedLen: Int = 2_097_152 // 2 MiB
    public static let maxCompressedLen: Int = 524_288     // 512 KiB
    public static let maxSdkVerLen: Int = 32
    public static let maxVarintLen: Int = 10
    public static let zstdDefaultLevel: Int = 3
    public static let zstdWindowLogMax: UInt32 = 22
    public static let zstdWindowSizeMax: UInt64 = 4_194_304 // 1 << 22

    public static let maxDecompressInitialCap: Int = 65_536
    public static let maxRecordsPerChunk: Int = 65_536
    public static let maxWindowsPerKeyframe: Int = 64
    public static let maxNodesPerWindow: Int = 4_096
    public static let maxMaskRegionsPerRecord: Int = 1_024
    public static let maxTilesPerFrame: Int = 256
    public static let maxStringsPerAppend: Int = 4_096
    public static let maxStringByteLen: Int = 4_096
    public static let zeroUuid: String = "00000000-0000-0000-0000-000000000000"

    // WireframeNode.flags (UInt16 LE)
    public static let nodeFlagVisible: UInt16 = 0x0001
    public static let nodeFlagMasked: UInt16 = 0x0002
    public static let nodeFlagClipped: UInt16 = 0x0004
    public static let nodeFlagClickable: UInt16 = 0x0008
    public static let nodeFlagHasBg: UInt16 = 0x0010
    public static let nodeFlagHasFg: UInt16 = 0x0020
    public static let nodeFlagHasBorder: UInt16 = 0x0040
    public static let nodeFlagHasRadius: UInt16 = 0x0080
    public static let nodeFlagOpacityLt1: UInt16 = 0x0100
    public static let nodeFlagHasText: UInt16 = 0x0200
    public static let nodeFlagHasScroll: UInt16 = 0x0400
    public static let nodeFlagHasTestId: UInt16 = 0x0800
    public static let nodeFlagHasMaskReason: UInt16 = 0x1000
    public static let nodeFlagFocused: UInt16 = 0x2000
    public static let nodeFlagChecked: UInt16 = 0x4000
    public static let nodeFlagDisabled: UInt16 = 0x8000

    // WindowSnapshot.win_flags (UInt8)
    public static let winFlagDialog: UInt8 = 0x01
    public static let winFlagSecure: UInt8 = 0x02
    public static let winFlagHasDimBackdrop: UInt8 = 0x04
    public static let winFlagFocused: UInt8 = 0x08

    // SessionMeta flags
    public static let deviceFlagLowRam: UInt8 = 0x01
    public static let deviceFlagPowerSave: UInt8 = 0x02
    public static let deviceFlagThermalThrottled: UInt8 = 0x04

    public static let maskPolicyAllTextInputs: UInt8 = 0x01
    public static let maskPolicyAllText: UInt8 = 0x02
    public static let maskPolicyAllImages: UInt8 = 0x04
    public static let maskPolicyPiiScrubber: UInt8 = 0x08

    // DeltaFrame NodeUpdate.changed_mask (UInt16 LE)
    public static let chgParent: UInt16 = 0x0001
    public static let chgKind: UInt16 = 0x0002
    public static let chgFlags: UInt16 = 0x0004
    public static let chgPos: UInt16 = 0x0008
    public static let chgSize: UInt16 = 0x0010
    public static let chgBg: UInt16 = 0x0020
    public static let chgFg: UInt16 = 0x0040
    public static let chgBorder: UInt16 = 0x0080
    public static let chgRadius: UInt16 = 0x0100
    public static let chgOpacity: UInt16 = 0x0200
    public static let chgText: UInt16 = 0x0400
    public static let chgScroll: UInt16 = 0x0800
    public static let chgTestId: UInt16 = 0x1000
    public static let chgMaskReason: UInt16 = 0x2000
    public static let chgReservedMask: UInt16 = 0xC000

    // Record type tags (UInt8)
    public static let recordSessionMeta: UInt8 = 0x00
    public static let recordKeyframe: UInt8 = 0x01
    public static let recordDeltaFrame: UInt8 = 0x02
    public static let recordTouchEvent: UInt8 = 0x03
    public static let recordScrollEvent: UInt8 = 0x04
    public static let recordNavigationEvent: UInt8 = 0x05
    public static let recordViewportEvent: UInt8 = 0x06
    public static let recordMaskRegion: UInt8 = 0x07
    public static let recordDirtyTileFrame: UInt8 = 0x08
    public static let recordLifecycleEvent: UInt8 = 0x09
    public static let recordCustomMarker: UInt8 = 0x0A
    public static let recordStringTableAppend: UInt8 = 0x0F

    public static func isKnownRecordType(_ tag: UInt8) -> Bool {
        return (tag >= recordSessionMeta && tag <= recordCustomMarker) || tag == recordStringTableAppend
    }
}

// ============================================================================
// Canonical 33 RtrpErrorCode Cases (docs/protocol.md §4.6)
// ============================================================================

public enum RtrpErrorCode: String, CaseIterable, Codable, Hashable, Sendable {
    case invalidMagic = "invalid_magic"
    case unsupportedVersion = "unsupported_version"
    case reservedFlagBitSet = "reserved_flag_bit_set"
    case invalidCaptureMode = "invalid_capture_mode"
    case headerTooShort = "header_too_short"
    case headerTooLong = "header_too_long"
    case invalidTimeRange = "invalid_time_range"
    case invalidPlatform = "invalid_platform"
    case invalidOrientation = "invalid_orientation"
    case sdkVersionTooLong = "sdk_version_too_long"
    case invalidUtf8 = "invalid_utf8"
    case uncompressedTooLarge = "uncompressed_too_large"
    case compressedTooLarge = "compressed_too_large"
    case lengthMismatch = "length_mismatch"
    case truncated = "truncated"
    case trailingBytes = "trailing_bytes"
    case crcMismatch = "crc_mismatch"
    case decompressedOverflow = "decompressed_overflow"
    case decompressedLengthMismatch = "decompressed_length_mismatch"
    case decompressionFailed = "decompression_failed"
    case compressionFailed = "compression_failed"
    case varintOverflow = "varint_overflow"
    case unexpectedEof = "unexpected_eof"
    case integerOutOfRange = "integer_out_of_range"
    case invalidEnumValue = "invalid_enum_value"
    case collectionLimitExceeded = "collection_limit_exceeded"
    case trailingRecordBytes = "trailing_record_bytes"
    case privacyViolation = "privacy_violation"
    case reservedDeltaMaskBitSet = "reserved_delta_mask_bit_set"
    case inconsistentDeltaFlags = "inconsistent_delta_flags"
    case invalidTouchSwipe = "invalid_touch_swipe"
    case invalidNdjson = "invalid_ndjson"
    case payloadModeMismatch = "payload_mode_mismatch"
}

public struct RtrpError: Error, Equatable, CustomStringConvertible, Sendable {
    public let code: RtrpErrorCode
    public let message: String

    public init(_ code: RtrpErrorCode, _ message: String) {
        self.code = code
        self.message = message
    }

    public var description: String {
        return "RtrpError(\(code.rawValue)): \(message)"
    }
}

// ============================================================================
// Hex & UUID Helpers
// ============================================================================

public enum RtrpHex {
    private static let hexChars: [UInt8] = Array("0123456789abcdef".utf8)

    public static func encode(_ bytes: [UInt8]) -> String {
        guard !bytes.isEmpty else { return "" }
        var out = [UInt8]()
        out.reserveCapacity(bytes.count * 2)
        for b in bytes {
            out.append(hexChars[Int(b >> 4)])
            out.append(hexChars[Int(b & 0x0F)])
        }
        return String(bytes: out, encoding: .ascii) ?? ""
    }

    public static func encode(_ slice: ArraySlice<UInt8>) -> String {
        guard !slice.isEmpty else { return "" }
        var out = [UInt8]()
        out.reserveCapacity(slice.count * 2)
        for b in slice {
            out.append(hexChars[Int(b >> 4)])
            out.append(hexChars[Int(b & 0x0F)])
        }
        return String(bytes: out, encoding: .ascii) ?? ""
    }

    @inline(__always)
    private static func nibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30
        case 0x61...0x66: return byte - 0x61 + 10
        case 0x41...0x46: return byte - 0x41 + 10
        default: return nil
        }
    }

    public static func decode(_ hex: String) throws -> [UInt8] {
        let utf8 = Array(hex.utf8)
        guard utf8.count % 2 == 0 else {
            throw RtrpError(.integerOutOfRange, "odd hex string length")
        }
        var out = [UInt8]()
        out.reserveCapacity(utf8.count / 2)
        var i = 0
        while i < utf8.count {
            guard let hi = nibble(utf8[i]), let lo = nibble(utf8[i + 1]) else {
                throw RtrpError(.integerOutOfRange, "invalid hex character")
            }
            out.append((hi << 4) | lo)
            i += 2
        }
        return out
    }
}

public enum RtrpClock {
    /// Safely converts a Unix epoch `TimeInterval` (seconds since 1970) into non-negative milliseconds.
    /// Clamps pre-1970 skewed device clocks, NaN, and out-of-range values to `0` (never traps).
    public static func safeEpochMs(from timeIntervalSince1970: TimeInterval) -> UInt64 {
        let ms = timeIntervalSince1970 * 1000.0
        guard ms.isFinite, ms > 0.0, ms < Double(UInt64.max) else { return 0 }
        return UInt64(ms)
    }

    /// Returns current Unix epoch milliseconds, safely clamped for skewed pre-1970 client clocks.
    public static func nowEpochMs() -> UInt64 {
        return safeEpochMs(from: Date().timeIntervalSince1970)
    }
}

public enum RtrpUuid {
    public static func bytesToString(_ bytes: [UInt8], offset: Int = 0) -> String {
        guard offset >= 0, bytes.count >= 16, offset <= bytes.count - 16 else {
            return RtrpConstants.zeroUuid
        }
        let s = bytes[offset..<(offset + 16)]
        let hex = RtrpHex.encode(s)
        let chars = Array(hex)
        return String(chars[0..<8]) + "-" +
            String(chars[8..<12]) + "-" +
            String(chars[12..<16]) + "-" +
            String(chars[16..<20]) + "-" +
            String(chars[20..<32])
    }

    public static func stringToBytes(_ uuid: String) throws -> [UInt8] {
        let utf8 = Array(uuid.utf8)
        guard utf8.count == 36,
              utf8[8] == 0x2D,
              utf8[13] == 0x2D,
              utf8[18] == 0x2D,
              utf8[23] == 0x2D
        else {
            throw RtrpError(.integerOutOfRange, "invalid UUID format: \(uuid)")
        }
        var hexBytes = [UInt8]()
        hexBytes.reserveCapacity(32)
        for idx in 0..<36 {
            if idx == 8 || idx == 13 || idx == 18 || idx == 23 {
                continue
            }
            hexBytes.append(utf8[idx])
        }
        guard let hexStr = String(bytes: hexBytes, encoding: .ascii) else {
            throw RtrpError(.integerOutOfRange, "invalid UUID ASCII characters")
        }
        return try RtrpHex.decode(hexStr)
    }

    /// Generates a deterministic-structure RFC 9562 UUIDv7 string using timestamp ms + random bits.
    public static func generateV7(nowMs: UInt64 = RtrpClock.nowEpochMs()) -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        bytes[0] = UInt8((nowMs >> 40) & 0xFF)
        bytes[1] = UInt8((nowMs >> 32) & 0xFF)
        bytes[2] = UInt8((nowMs >> 24) & 0xFF)
        bytes[3] = UInt8((nowMs >> 16) & 0xFF)
        bytes[4] = UInt8((nowMs >> 8) & 0xFF)
        bytes[5] = UInt8(nowMs & 0xFF)
        for i in 6..<16 {
            bytes[i] = UInt8.random(in: 0...255)
        }
        bytes[6] = (bytes[6] & 0x0F) | 0x70 // version 7
        bytes[8] = (bytes[8] & 0x3F) | 0x80 // variant 10xx
        return bytesToString(bytes)
    }
}

// ============================================================================
// Wire Enumerations
// ============================================================================

public enum RtrpCompression: String, CaseIterable, Codable, Hashable, Sendable {
    case none = "none"
    case zstd = "zstd"
    case deflateRaw = "deflate_raw"
    case gzip = "gzip"

    public var wireValue: UInt8 {
        switch self {
        case .none: return 0
        case .zstd: return 1
        case .deflateRaw: return 2
        case .gzip: return 3
        }
    }

    public static func fromWire(_ v: UInt8) throws -> RtrpCompression {
        switch v {
        case 0: return .none
        case 1: return .zstd
        case 2: return .deflateRaw
        case 3: return .gzip
        default: throw RtrpError(.invalidEnumValue, "invalid compression code: \(v)")
        }
    }
}

public enum RtrpCaptureMode: String, CaseIterable, Codable, Hashable, Sendable {
    case mobileWireframe = "mobile_wireframe"
    case mobileWireframeTiles = "mobile_wireframe_tiles"
    case webRrwebNdjson = "web_rrweb_ndjson"

    public var wireValue: UInt8 {
        switch self {
        case .mobileWireframe: return 0
        case .mobileWireframeTiles: return 1
        case .webRrwebNdjson: return 2
        }
    }

    public static func fromWire(_ v: UInt8) throws -> RtrpCaptureMode {
        switch v {
        case 0: return .mobileWireframe
        case 1: return .mobileWireframeTiles
        case 2: return .webRrwebNdjson
        default: throw RtrpError(.invalidCaptureMode, "invalid capture mode: \(v)")
        }
    }
}

public enum RtrpPlatform: String, CaseIterable, Codable, Hashable, Sendable {
    case android = "android"
    case ios = "ios"
    case web = "web"
    case rnAndroid = "rn_android"
    case rnIos = "rn_ios"

    public var wireValue: UInt8 {
        switch self {
        case .android: return 1
        case .ios: return 2
        case .web: return 3
        case .rnAndroid: return 4
        case .rnIos: return 5
        }
    }

    public static func fromWire(_ v: UInt8) throws -> RtrpPlatform {
        switch v {
        case 1: return .android
        case 2: return .ios
        case 3: return .web
        case 4: return .rnAndroid
        case 5: return .rnIos
        default: throw RtrpError(.invalidPlatform, "invalid platform code: \(v)")
        }
    }
}

public enum RtrpOrientation: String, CaseIterable, Codable, Hashable, Sendable {
    case portrait = "portrait"
    case landscapeLeft = "landscape_left"
    case portraitUpsideDown = "portrait_upside_down"
    case landscapeRight = "landscape_right"

    public var wireValue: UInt8 {
        switch self {
        case .portrait: return 0
        case .landscapeLeft: return 1
        case .portraitUpsideDown: return 2
        case .landscapeRight: return 3
        }
    }

    public static func fromWire(_ v: UInt8) throws -> RtrpOrientation {
        switch v {
        case 0: return .portrait
        case 1: return .landscapeLeft
        case 2: return .portraitUpsideDown
        case 3: return .landscapeRight
        default: throw RtrpError(.invalidOrientation, "invalid orientation code: \(v)")
        }
    }
}

public enum NodeKind: Hashable, Sendable {
    case container
    case text
    case input
    case button
    case image
    case scroll
    case `switch`
    case checkRadio
    case slider
    case webView
    case modal
    case navBar
    case icon
    case masked
    case mediaSurface
    case listItem
    case unknown(UInt8)

    public var wireValue: UInt8 {
        switch self {
        case .container: return 0
        case .text: return 1
        case .input: return 2
        case .button: return 3
        case .image: return 4
        case .scroll: return 5
        case .switch: return 6
        case .checkRadio: return 7
        case .slider: return 8
        case .webView: return 9
        case .modal: return 10
        case .navBar: return 11
        case .icon: return 12
        case .masked: return 13
        case .mediaSurface: return 14
        case .listItem: return 15
        case .unknown(let v): return v
        }
    }

    public static func fromWire(_ v: UInt8) -> NodeKind {
        switch v {
        case 0: return .container
        case 1: return .text
        case 2: return .input
        case 3: return .button
        case 4: return .image
        case 5: return .scroll
        case 6: return .switch
        case 7: return .checkRadio
        case 8: return .slider
        case 9: return .webView
        case 10: return .modal
        case 11: return .navBar
        case 12: return .icon
        case 13: return .masked
        case 14: return .mediaSurface
        case 15: return .listItem
        default: return .unknown(v)
        }
    }

    public var stringValue: String {
        switch self {
        case .container: return "container"
        case .text: return "text"
        case .input: return "input"
        case .button: return "button"
        case .image: return "image"
        case .scroll: return "scroll"
        case .switch: return "switch"
        case .checkRadio: return "check_radio"
        case .slider: return "slider"
        case .webView: return "web_view"
        case .modal: return "modal"
        case .navBar: return "nav_bar"
        case .icon: return "icon"
        case .masked: return "masked"
        case .mediaSurface: return "media_surface"
        case .listItem: return "list_item"
        case .unknown(let v): return "unknown_\(v)"
        }
    }

    public static func fromString(_ s: String) throws -> NodeKind {
        switch s {
        case "container": return .container
        case "text": return .text
        case "input": return .input
        case "button": return .button
        case "image": return .image
        case "scroll": return .scroll
        case "switch": return .switch
        case "check_radio": return .checkRadio
        case "slider": return .slider
        case "web_view": return .webView
        case "modal": return .modal
        case "nav_bar": return .navBar
        case "icon": return .icon
        case "masked": return .masked
        case "media_surface": return .mediaSurface
        case "list_item": return .listItem
        default:
            if s.hasPrefix("unknown_") {
                let suffix = String(s.dropFirst("unknown_".count))
                if let v = UInt8(suffix), String(v) == suffix {
                    return .fromWire(v)
                }
            }
            throw RtrpError(.invalidEnumValue, "invalid node_kind: \(s)")
        }
    }
}

extension NodeKind: Codable {
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        let s = try c.decode(String.self)
        self = try NodeKind.fromString(s)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(stringValue)
    }
}

public enum MaskReason: Hashable, Sendable {
    case unspecified
    case passwordInput
    case sensitiveInput
    case textInputDefault
    case explicitMask
    case flagSecure
    case webViewOrMedia
    case allTextPolicy
    case allImagesPolicy
    case piiScrubber
    case failClosedError
    case unknown(UInt8)

    public var wireValue: UInt8 {
        switch self {
        case .unspecified: return 0
        case .passwordInput: return 1
        case .sensitiveInput: return 2
        case .textInputDefault: return 3
        case .explicitMask: return 4
        case .flagSecure: return 5
        case .webViewOrMedia: return 6
        case .allTextPolicy: return 7
        case .allImagesPolicy: return 8
        case .piiScrubber: return 9
        case .failClosedError: return 10
        case .unknown(let v): return v
        }
    }

    public static func fromWire(_ v: UInt8) -> MaskReason {
        switch v {
        case 0: return .unspecified
        case 1: return .passwordInput
        case 2: return .sensitiveInput
        case 3: return .textInputDefault
        case 4: return .explicitMask
        case 5: return .flagSecure
        case 6: return .webViewOrMedia
        case 7: return .allTextPolicy
        case 8: return .allImagesPolicy
        case 9: return .piiScrubber
        case 10: return .failClosedError
        default: return .unknown(v)
        }
    }

    public var stringValue: String {
        switch self {
        case .unspecified: return "unspecified"
        case .passwordInput: return "password_input"
        case .sensitiveInput: return "sensitive_input"
        case .textInputDefault: return "text_input_default"
        case .explicitMask: return "explicit_mask"
        case .flagSecure: return "flag_secure"
        case .webViewOrMedia: return "web_view_or_media"
        case .allTextPolicy: return "all_text_policy"
        case .allImagesPolicy: return "all_images_policy"
        case .piiScrubber: return "pii_scrubber"
        case .failClosedError: return "fail_closed_error"
        case .unknown(let v): return "unknown_\(v)"
        }
    }

    public static func fromString(_ s: String) throws -> MaskReason {
        switch s {
        case "unspecified": return .unspecified
        case "password_input": return .passwordInput
        case "sensitive_input": return .sensitiveInput
        case "text_input_default": return .textInputDefault
        case "explicit_mask": return .explicitMask
        case "flag_secure": return .flagSecure
        case "web_view_or_media": return .webViewOrMedia
        case "all_text_policy": return .allTextPolicy
        case "all_images_policy": return .allImagesPolicy
        case "pii_scrubber": return .piiScrubber
        case "fail_closed_error": return .failClosedError
        default:
            if s.hasPrefix("unknown_") {
                let suffix = String(s.dropFirst("unknown_".count))
                if let v = UInt8(suffix), String(v) == suffix {
                    return .fromWire(v)
                }
            }
            throw RtrpError(.invalidEnumValue, "invalid mask_reason: \(s)")
        }
    }
}

extension MaskReason: Codable {
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        let s = try c.decode(String.self)
        self = try MaskReason.fromString(s)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(stringValue)
    }
}

public enum TouchPhase: String, CaseIterable, Codable, Hashable, Sendable {
    case down = "down"
    case move = "move"
    case up = "up"
    case cancel = "cancel"
    case tap = "tap"
    case longPress = "long_press"
    case swipe = "swipe"

    public var wireValue: UInt8 {
        switch self {
        case .down: return 0
        case .move: return 1
        case .up: return 2
        case .cancel: return 3
        case .tap: return 4
        case .longPress: return 5
        case .swipe: return 6
        }
    }

    public static func fromWire(_ v: UInt8) throws -> TouchPhase {
        switch v {
        case 0: return .down
        case 1: return .move
        case 2: return .up
        case 3: return .cancel
        case 4: return .tap
        case 5: return .longPress
        case 6: return .swipe
        default: throw RtrpError(.invalidEnumValue, "invalid touch_phase: \(v)")
        }
    }
}

public enum SwipeDirection: String, CaseIterable, Codable, Hashable, Sendable {
    case up = "up"
    case down = "down"
    case left = "left"
    case right = "right"

    public var wireValue: UInt8 {
        switch self {
        case .up: return 0
        case .down: return 1
        case .left: return 2
        case .right: return 3
        }
    }

    public static func fromWire(_ v: UInt8) throws -> SwipeDirection {
        switch v {
        case 0: return .up
        case 1: return .down
        case 2: return .left
        case 3: return .right
        default: throw RtrpError(.invalidEnumValue, "invalid swipe_direction: \(v)")
        }
    }
}

public enum NavType: String, CaseIterable, Codable, Hashable, Sendable {
    case push = "push"
    case pop = "pop"
    case replace = "replace"
    case tab = "tab"
    case modal = "modal"
    case deepLink = "deep_link"

    public var wireValue: UInt8 {
        switch self {
        case .push: return 0
        case .pop: return 1
        case .replace: return 2
        case .tab: return 3
        case .modal: return 4
        case .deepLink: return 5
        }
    }

    public static func fromWire(_ v: UInt8) throws -> NavType {
        switch v {
        case 0: return .push
        case 1: return .pop
        case 2: return .replace
        case 3: return .tab
        case 4: return .modal
        case 5: return .deepLink
        default: throw RtrpError(.invalidEnumValue, "invalid nav_type: \(v)")
        }
    }
}

public enum TileFormat: String, CaseIterable, Codable, Hashable, Sendable {
    case webp = "webp"
    case png = "png"

    public var wireValue: UInt8 {
        switch self {
        case .webp: return 1
        case .png: return 2
        }
    }

    public static func fromWire(_ v: UInt8) throws -> TileFormat {
        switch v {
        case 1: return .webp
        case 2: return .png
        default: throw RtrpError(.invalidEnumValue, "invalid tile_format: \(v)")
        }
    }
}

public enum LifecycleState: String, CaseIterable, Codable, Hashable, Sendable {
    case foreground = "foreground"
    case background = "background"
    case inactive = "inactive"
    case lowMemoryThrottle = "low_memory_throttle"
    case lowBatteryThrottle = "low_battery_throttle"
    case paused = "paused"
    case resumed = "resumed"
    case framesDropped = "frames_dropped"

    public var wireValue: UInt8 {
        switch self {
        case .foreground: return 0
        case .background: return 1
        case .inactive: return 2
        case .lowMemoryThrottle: return 3
        case .lowBatteryThrottle: return 4
        case .paused: return 5
        case .resumed: return 6
        case .framesDropped: return 7
        }
    }

    public static func fromWire(_ v: UInt8) throws -> LifecycleState {
        switch v {
        case 0: return .foreground
        case 1: return .background
        case 2: return .inactive
        case 3: return .lowMemoryThrottle
        case 4: return .lowBatteryThrottle
        case 5: return .paused
        case 6: return .resumed
        case 7: return .framesDropped
        default: throw RtrpError(.invalidEnumValue, "invalid lifecycle_state: \(v)")
        }
    }
}

// ============================================================================
// Wireframe & Record AST Structs
// ============================================================================

public struct NodeBorder: Equatable, Hashable, Codable, Sendable {
    public var rgba: UInt32
    public var widthDp: UInt8

    public init(rgba: UInt32, widthDp: UInt8) {
        self.rgba = rgba
        self.widthDp = widthDp
    }

    enum CodingKeys: String, CodingKey {
        case rgba
        case widthDp = "width_dp"
    }
}

public struct NodeText: Equatable, Hashable, Codable, Sendable {
    public var textSid: UInt32
    public var fontSp: UInt8
    public var style: UInt8

    public init(textSid: UInt32, fontSp: UInt8, style: UInt8) {
        self.textSid = textSid
        self.fontSp = fontSp
        self.style = style
    }

    enum CodingKeys: String, CodingKey {
        case textSid = "text_sid"
        case fontSp = "font_sp"
        case style
    }
}

public struct NodeScroll: Equatable, Hashable, Codable, Sendable {
    public var x: Int32
    public var y: Int32

    public init(x: Int32, y: Int32) {
        self.x = x
        self.y = y
    }
}

public struct WireframeNode: Equatable, Hashable, Codable, Sendable {
    public var nodeId: UInt32
    public var parentId: UInt32
    public var kind: NodeKind
    public var visible: Bool
    public var masked: Bool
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
    public var text: NodeText?
    public var scroll: NodeScroll?
    public var testIdSid: UInt32?
    public var maskReason: MaskReason?

    public init(
        nodeId: UInt32,
        parentId: UInt32,
        kind: NodeKind,
        visible: Bool = true,
        masked: Bool = false,
        clipped: Bool = false,
        clickable: Bool = false,
        focused: Bool = false,
        checked: Bool = false,
        disabled: Bool = false,
        x: Int32,
        y: Int32,
        w: UInt32,
        h: UInt32,
        bgRgba: UInt32? = nil,
        fgRgba: UInt32? = nil,
        border: NodeBorder? = nil,
        radiusDp: UInt8? = nil,
        opacity: UInt8? = nil,
        text: NodeText? = nil,
        scroll: NodeScroll? = nil,
        testIdSid: UInt32? = nil,
        maskReason: MaskReason? = nil
    ) {
        self.nodeId = nodeId
        self.parentId = parentId
        self.kind = kind
        self.visible = visible
        self.masked = masked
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
        self.testIdSid = testIdSid
        self.maskReason = maskReason
    }

    public func flagsU16() -> UInt16 {
        var f: UInt16 = 0
        if visible { f |= RtrpConstants.nodeFlagVisible }
        if masked { f |= RtrpConstants.nodeFlagMasked }
        if clipped { f |= RtrpConstants.nodeFlagClipped }
        if clickable { f |= RtrpConstants.nodeFlagClickable }
        if bgRgba != nil { f |= RtrpConstants.nodeFlagHasBg }
        if fgRgba != nil { f |= RtrpConstants.nodeFlagHasFg }
        if border != nil { f |= RtrpConstants.nodeFlagHasBorder }
        if radiusDp != nil { f |= RtrpConstants.nodeFlagHasRadius }
        if opacity != nil { f |= RtrpConstants.nodeFlagOpacityLt1 }
        if text != nil { f |= RtrpConstants.nodeFlagHasText }
        if scroll != nil { f |= RtrpConstants.nodeFlagHasScroll }
        if testIdSid != nil { f |= RtrpConstants.nodeFlagHasTestId }
        if maskReason != nil { f |= RtrpConstants.nodeFlagHasMaskReason }
        if focused { f |= RtrpConstants.nodeFlagFocused }
        if checked { f |= RtrpConstants.nodeFlagChecked }
        if disabled { f |= RtrpConstants.nodeFlagDisabled }
        return f
    }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case parentId = "parent_id"
        case kind, visible, masked, clipped, clickable, focused, checked, disabled
        case x, y, w, h
        case bgRgba = "bg_rgba"
        case fgRgba = "fg_rgba"
        case border
        case radiusDp = "radius_dp"
        case opacity, text, scroll
        case testIdSid = "test_id_sid"
        case maskReason = "mask_reason"
    }
}

public struct WindowSnapshot: Equatable, Hashable, Codable, Sendable {
    public var winId: UInt32
    public var winFlags: UInt8
    public var x: Int32
    public var y: Int32
    public var w: UInt32
    public var h: UInt32
    public var dimAlpha: UInt8
    public var nodes: [WireframeNode]

    public init(
        winId: UInt32,
        winFlags: UInt8 = 0,
        x: Int32 = 0,
        y: Int32 = 0,
        w: UInt32,
        h: UInt32,
        dimAlpha: UInt8 = 0,
        nodes: [WireframeNode] = []
    ) {
        self.winId = winId
        self.winFlags = winFlags
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.dimAlpha = dimAlpha
        self.nodes = nodes
    }

    enum CodingKeys: String, CodingKey {
        case winId = "win_id"
        case winFlags = "win_flags"
        case x, y, w, h
        case dimAlpha = "dim_alpha"
        case nodes
    }
}

public struct NodePos: Equatable, Hashable, Sendable {
    public var x: Int32
    public var y: Int32

    public init(x: Int32, y: Int32) {
        self.x = x
        self.y = y
    }
}

extension NodePos: Codable {
    public init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        let x = try c.decode(Int32.self)
        let y = try c.decode(Int32.self)
        self.init(x: x, y: y)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.unkeyedContainer()
        try c.encode(x)
        try c.encode(y)
    }
}

public struct NodeSize: Equatable, Hashable, Sendable {
    public var w: UInt32
    public var h: UInt32

    public init(w: UInt32, h: UInt32) {
        self.w = w
        self.h = h
    }
}

extension NodeSize: Codable {
    public init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        let w = try c.decode(UInt32.self)
        let h = try c.decode(UInt32.self)
        self.init(w: w, h: h)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.unkeyedContainer()
        try c.encode(w)
        try c.encode(h)
    }
}

public struct NodeUpdate: Equatable, Hashable, Codable, Sendable {
    public var nodeId: UInt32
    public var parentId: UInt32?
    public var kind: NodeKind?
    public var flags: UInt16?
    public var pos: NodePos?
    public var size: NodeSize?
    public var bgRgba: UInt32?
    public var fgRgba: UInt32?
    public var border: NodeBorder?
    public var radiusDp: UInt8?
    public var opacity: UInt8?
    public var text: NodeText?
    public var scroll: NodeScroll?
    public var testIdSid: UInt32?
    public var maskReason: MaskReason?

    public init(
        nodeId: UInt32,
        parentId: UInt32? = nil,
        kind: NodeKind? = nil,
        flags: UInt16? = nil,
        pos: NodePos? = nil,
        size: NodeSize? = nil,
        bgRgba: UInt32? = nil,
        fgRgba: UInt32? = nil,
        border: NodeBorder? = nil,
        radiusDp: UInt8? = nil,
        opacity: UInt8? = nil,
        text: NodeText? = nil,
        scroll: NodeScroll? = nil,
        testIdSid: UInt32? = nil,
        maskReason: MaskReason? = nil
    ) {
        self.nodeId = nodeId
        self.parentId = parentId
        self.kind = kind
        self.flags = flags
        self.pos = pos
        self.size = size
        self.bgRgba = bgRgba
        self.fgRgba = fgRgba
        self.border = border
        self.radiusDp = radiusDp
        self.opacity = opacity
        self.text = text
        self.scroll = scroll
        self.testIdSid = testIdSid
        self.maskReason = maskReason
    }

    public func changedMask() -> UInt16 {
        var m: UInt16 = 0
        if parentId != nil { m |= RtrpConstants.chgParent }
        if kind != nil { m |= RtrpConstants.chgKind }
        if flags != nil { m |= RtrpConstants.chgFlags }
        if pos != nil { m |= RtrpConstants.chgPos }
        if size != nil { m |= RtrpConstants.chgSize }
        if bgRgba != nil { m |= RtrpConstants.chgBg }
        if fgRgba != nil { m |= RtrpConstants.chgFg }
        if border != nil { m |= RtrpConstants.chgBorder }
        if radiusDp != nil { m |= RtrpConstants.chgRadius }
        if opacity != nil { m |= RtrpConstants.chgOpacity }
        if text != nil { m |= RtrpConstants.chgText }
        if scroll != nil { m |= RtrpConstants.chgScroll }
        if testIdSid != nil { m |= RtrpConstants.chgTestId }
        if maskReason != nil { m |= RtrpConstants.chgMaskReason }
        return m
    }

    public func validateConsistency() throws {
        guard let f = flags else { return }
        // Hard privacy invariant MUST be checked BEFORE general consistency errors.
        if (f & RtrpConstants.nodeFlagMasked) != 0 &&
            ((f & RtrpConstants.nodeFlagHasText) != 0 || text != nil) {
            throw RtrpError(.privacyViolation, "privacy invariant violated for node_id=\(nodeId)")
        }
        let inconsistent =
            ((f & RtrpConstants.nodeFlagHasBg) == 0 && bgRgba != nil) ||
            ((f & RtrpConstants.nodeFlagHasFg) == 0 && fgRgba != nil) ||
            ((f & RtrpConstants.nodeFlagHasBorder) == 0 && border != nil) ||
            ((f & RtrpConstants.nodeFlagHasRadius) == 0 && radiusDp != nil) ||
            ((f & RtrpConstants.nodeFlagOpacityLt1) == 0 && opacity != nil) ||
            ((f & RtrpConstants.nodeFlagHasText) == 0 && text != nil) ||
            ((f & RtrpConstants.nodeFlagHasScroll) == 0 && scroll != nil) ||
            ((f & RtrpConstants.nodeFlagHasTestId) == 0 && testIdSid != nil) ||
            ((f & RtrpConstants.nodeFlagHasMaskReason) == 0 && maskReason != nil)
        if inconsistent {
            throw RtrpError(.inconsistentDeltaFlags, "inconsistent DeltaFrame flags for node_id=\(nodeId)")
        }
    }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case parentId = "parent_id"
        case kind, flags, pos, size
        case bgRgba = "bg_rgba"
        case fgRgba = "fg_rgba"
        case border
        case radiusDp = "radius_dp"
        case opacity, text, scroll
        case testIdSid = "test_id_sid"
        case maskReason = "mask_reason"
    }
}

public struct SwipeDetails: Equatable, Hashable, Codable, Sendable {
    public var endXDp: Int32
    public var endYDp: Int32
    public var direction: SwipeDirection

    public init(endXDp: Int32, endYDp: Int32, direction: SwipeDirection) {
        self.endXDp = endXDp
        self.endYDp = endYDp
        self.direction = direction
    }

    enum CodingKeys: String, CodingKey {
        case endXDp = "end_x_dp"
        case endYDp = "end_y_dp"
        case direction
    }
}

public struct MaskBox: Equatable, Hashable, Codable, Sendable {
    public var x: Int32
    public var y: Int32
    public var w: UInt32
    public var h: UInt32
    public var reason: MaskReason

    public init(x: Int32, y: Int32, w: UInt32, h: UInt32, reason: MaskReason) {
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.reason = reason
    }
}

public struct DirtyTile: Equatable, Hashable, Sendable {
    public var x: UInt16
    public var y: UInt16
    public var w: UInt16
    public var h: UInt16
    public var data: [UInt8]

    public init(x: UInt16, y: UInt16, w: UInt16, h: UInt16, data: [UInt8]) {
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.data = data
    }
}

extension DirtyTile: Codable {
    enum CodingKeys: String, CodingKey {
        case x, y, w, h, data
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let x = try c.decode(UInt16.self, forKey: .x)
        let y = try c.decode(UInt16.self, forKey: .y)
        let w = try c.decode(UInt16.self, forKey: .w)
        let h = try c.decode(UInt16.self, forKey: .h)
        let hex = try c.decode(String.self, forKey: .data)
        let data = try RtrpHex.decode(hex)
        self.init(x: x, y: y, w: w, h: h, data: data)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(x, forKey: .x)
        try c.encode(y, forKey: .y)
        try c.encode(w, forKey: .w)
        try c.encode(h, forKey: .h)
        try c.encode(RtrpHex.encode(data), forKey: .data)
    }
}

public enum RecordPayload: Equatable, Hashable, Sendable {
    case sessionMeta(
        osVerSid: UInt32,
        deviceModelSid: UInt32,
        appVerSid: UInt32,
        totalRamMb: UInt32,
        deviceFlags: UInt8,
        maskPolicy: UInt8,
        clockSkewHintMs: Int64
    )
    case keyframe(windows: [WindowSnapshot])
    case deltaFrame(
        winId: UInt32,
        removedIds: [UInt32],
        addedNodes: [WireframeNode],
        updatedNodes: [NodeUpdate]
    )
    case touchEvent(
        phase: TouchPhase,
        pointerId: UInt8,
        xDp: Int32,
        yDp: Int32,
        swipe: SwipeDetails?,
        targetNodeId: UInt32
    )
    case scrollEvent(
        nodeId: UInt32,
        scrollX: Int32,
        scrollY: Int32,
        viewportH: UInt32,
        contentH: UInt32
    )
    case navigationEvent(
        routeSid: UInt32,
        prevRouteSid: UInt32,
        navType: NavType
    )
    case viewportEvent(
        wDp: UInt16,
        hDp: UInt16,
        orientation: RtrpOrientation,
        kbVisible: Bool,
        kbHDp: UInt16,
        safeTop: UInt8,
        safeBottom: UInt8
    )
    case maskRegion(winId: UInt32, boxes: [MaskBox])
    case dirtyTileFrame(
        winId: UInt32,
        fmt: TileFormat,
        scaleX100: UInt16,
        tiles: [DirtyTile]
    )
    case lifecycleEvent(state: LifecycleState, droppedCount: UInt32)
    case customMarker(eventUuid: String, eventNameSid: UInt32)
    case stringTableAppend(strings: [String])
    case unknown(recordType: UInt8, rawPayload: [UInt8])

    public var recordType: UInt8 {
        switch self {
        case .sessionMeta: return RtrpConstants.recordSessionMeta
        case .keyframe: return RtrpConstants.recordKeyframe
        case .deltaFrame: return RtrpConstants.recordDeltaFrame
        case .touchEvent: return RtrpConstants.recordTouchEvent
        case .scrollEvent: return RtrpConstants.recordScrollEvent
        case .navigationEvent: return RtrpConstants.recordNavigationEvent
        case .viewportEvent: return RtrpConstants.recordViewportEvent
        case .maskRegion: return RtrpConstants.recordMaskRegion
        case .dirtyTileFrame: return RtrpConstants.recordDirtyTileFrame
        case .lifecycleEvent: return RtrpConstants.recordLifecycleEvent
        case .customMarker: return RtrpConstants.recordCustomMarker
        case .stringTableAppend: return RtrpConstants.recordStringTableAppend
        case .unknown(let rt, _): return rt
        }
    }
}

extension RecordPayload: Codable {
    enum CodingKeys: String, CodingKey {
        case type
        case osVerSid = "os_ver_sid"
        case deviceModelSid = "device_model_sid"
        case appVerSid = "app_ver_sid"
        case totalRamMb = "total_ram_mb"
        case deviceFlags = "device_flags"
        case maskPolicy = "mask_policy"
        case clockSkewHintMs = "clock_skew_hint_ms"
        case windows
        case winId = "win_id"
        case removedIds = "removed_ids"
        case addedNodes = "added_nodes"
        case updatedNodes = "updated_nodes"
        case phase
        case pointerId = "pointer_id"
        case xDp = "x_dp"
        case yDp = "y_dp"
        case swipe
        case targetNodeId = "target_node_id"
        case nodeId = "node_id"
        case scrollX = "scroll_x"
        case scrollY = "scroll_y"
        case viewportH = "viewport_h"
        case contentH = "content_h"
        case routeSid = "route_sid"
        case prevRouteSid = "prev_route_sid"
        case navType = "nav_type"
        case wDp = "w_dp"
        case hDp = "h_dp"
        case orientation
        case kbVisible = "kb_visible"
        case kbHDp = "kb_h_dp"
        case safeTop = "safe_top"
        case safeBottom = "safe_bottom"
        case boxes
        case fmt
        case scaleX100 = "scale_x100"
        case tiles
        case state
        case droppedCount = "dropped_count"
        case eventUuid = "event_uuid"
        case eventNameSid = "event_name_sid"
        case strings
        case recordType = "record_type"
        case rawPayload = "raw_payload"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "session_meta":
            self = .sessionMeta(
                osVerSid: try c.decode(UInt32.self, forKey: .osVerSid),
                deviceModelSid: try c.decode(UInt32.self, forKey: .deviceModelSid),
                appVerSid: try c.decode(UInt32.self, forKey: .appVerSid),
                totalRamMb: try c.decode(UInt32.self, forKey: .totalRamMb),
                deviceFlags: try c.decode(UInt8.self, forKey: .deviceFlags),
                maskPolicy: try c.decode(UInt8.self, forKey: .maskPolicy),
                clockSkewHintMs: try c.decode(Int64.self, forKey: .clockSkewHintMs)
            )
        case "keyframe":
            self = .keyframe(windows: try c.decode([WindowSnapshot].self, forKey: .windows))
        case "delta_frame":
            self = .deltaFrame(
                winId: try c.decode(UInt32.self, forKey: .winId),
                removedIds: try c.decode([UInt32].self, forKey: .removedIds),
                addedNodes: try c.decode([WireframeNode].self, forKey: .addedNodes),
                updatedNodes: try c.decode([NodeUpdate].self, forKey: .updatedNodes)
            )
        case "touch_event":
            self = .touchEvent(
                phase: try c.decode(TouchPhase.self, forKey: .phase),
                pointerId: try c.decode(UInt8.self, forKey: .pointerId),
                xDp: try c.decode(Int32.self, forKey: .xDp),
                yDp: try c.decode(Int32.self, forKey: .yDp),
                swipe: try c.decodeIfPresent(SwipeDetails.self, forKey: .swipe),
                targetNodeId: try c.decode(UInt32.self, forKey: .targetNodeId)
            )
        case "scroll_event":
            self = .scrollEvent(
                nodeId: try c.decode(UInt32.self, forKey: .nodeId),
                scrollX: try c.decode(Int32.self, forKey: .scrollX),
                scrollY: try c.decode(Int32.self, forKey: .scrollY),
                viewportH: try c.decode(UInt32.self, forKey: .viewportH),
                contentH: try c.decode(UInt32.self, forKey: .contentH)
            )
        case "navigation_event":
            self = .navigationEvent(
                routeSid: try c.decode(UInt32.self, forKey: .routeSid),
                prevRouteSid: try c.decode(UInt32.self, forKey: .prevRouteSid),
                navType: try c.decode(NavType.self, forKey: .navType)
            )
        case "viewport_event":
            self = .viewportEvent(
                wDp: try c.decode(UInt16.self, forKey: .wDp),
                hDp: try c.decode(UInt16.self, forKey: .hDp),
                orientation: try c.decode(RtrpOrientation.self, forKey: .orientation),
                kbVisible: try c.decode(Bool.self, forKey: .kbVisible),
                kbHDp: try c.decode(UInt16.self, forKey: .kbHDp),
                safeTop: try c.decode(UInt8.self, forKey: .safeTop),
                safeBottom: try c.decode(UInt8.self, forKey: .safeBottom)
            )
        case "mask_region":
            self = .maskRegion(
                winId: try c.decode(UInt32.self, forKey: .winId),
                boxes: try c.decode([MaskBox].self, forKey: .boxes)
            )
        case "dirty_tile_frame":
            self = .dirtyTileFrame(
                winId: try c.decode(UInt32.self, forKey: .winId),
                fmt: try c.decode(TileFormat.self, forKey: .fmt),
                scaleX100: try c.decode(UInt16.self, forKey: .scaleX100),
                tiles: try c.decode([DirtyTile].self, forKey: .tiles)
            )
        case "lifecycle_event":
            self = .lifecycleEvent(
                state: try c.decode(LifecycleState.self, forKey: .state),
                droppedCount: try c.decode(UInt32.self, forKey: .droppedCount)
            )
        case "custom_marker":
            self = .customMarker(
                eventUuid: try c.decode(String.self, forKey: .eventUuid),
                eventNameSid: try c.decode(UInt32.self, forKey: .eventNameSid)
            )
        case "string_table_append":
            self = .stringTableAppend(strings: try c.decode([String].self, forKey: .strings))
        case "unknown":
            let rt = try c.decode(UInt8.self, forKey: .recordType)
            let hex = try c.decode(String.self, forKey: .rawPayload)
            self = .unknown(recordType: rt, rawPayload: try RtrpHex.decode(hex))
        default:
            throw RtrpError(.invalidEnumValue, "unknown RecordPayload type: \(type)")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .sessionMeta(let os, let dev, let app, let ram, let df, let mp, let skew):
            try c.encode("session_meta", forKey: .type)
            try c.encode(os, forKey: .osVerSid)
            try c.encode(dev, forKey: .deviceModelSid)
            try c.encode(app, forKey: .appVerSid)
            try c.encode(ram, forKey: .totalRamMb)
            try c.encode(df, forKey: .deviceFlags)
            try c.encode(mp, forKey: .maskPolicy)
            try c.encode(skew, forKey: .clockSkewHintMs)
        case .keyframe(let windows):
            try c.encode("keyframe", forKey: .type)
            try c.encode(windows, forKey: .windows)
        case .deltaFrame(let winId, let removed, let added, let updated):
            try c.encode("delta_frame", forKey: .type)
            try c.encode(winId, forKey: .winId)
            try c.encode(removed, forKey: .removedIds)
            try c.encode(added, forKey: .addedNodes)
            try c.encode(updated, forKey: .updatedNodes)
        case .touchEvent(let phase, let ptr, let x, let y, let swipe, let target):
            try c.encode("touch_event", forKey: .type)
            try c.encode(phase, forKey: .phase)
            try c.encode(ptr, forKey: .pointerId)
            try c.encode(x, forKey: .xDp)
            try c.encode(y, forKey: .yDp)
            try c.encodeIfPresent(swipe, forKey: .swipe)
            try c.encode(target, forKey: .targetNodeId)
        case .scrollEvent(let nodeId, let sx, let sy, let vh, let ch):
            try c.encode("scroll_event", forKey: .type)
            try c.encode(nodeId, forKey: .nodeId)
            try c.encode(sx, forKey: .scrollX)
            try c.encode(sy, forKey: .scrollY)
            try c.encode(vh, forKey: .viewportH)
            try c.encode(ch, forKey: .contentH)
        case .navigationEvent(let route, let prev, let navType):
            try c.encode("navigation_event", forKey: .type)
            try c.encode(route, forKey: .routeSid)
            try c.encode(prev, forKey: .prevRouteSid)
            try c.encode(navType, forKey: .navType)
        case .viewportEvent(let w, let h, let ori, let kbv, let kbh, let st, let sb):
            try c.encode("viewport_event", forKey: .type)
            try c.encode(w, forKey: .wDp)
            try c.encode(h, forKey: .hDp)
            try c.encode(ori, forKey: .orientation)
            try c.encode(kbv, forKey: .kbVisible)
            try c.encode(kbh, forKey: .kbHDp)
            try c.encode(st, forKey: .safeTop)
            try c.encode(sb, forKey: .safeBottom)
        case .maskRegion(let winId, let boxes):
            try c.encode("mask_region", forKey: .type)
            try c.encode(winId, forKey: .winId)
            try c.encode(boxes, forKey: .boxes)
        case .dirtyTileFrame(let winId, let fmt, let scale, let tiles):
            try c.encode("dirty_tile_frame", forKey: .type)
            try c.encode(winId, forKey: .winId)
            try c.encode(fmt, forKey: .fmt)
            try c.encode(scale, forKey: .scaleX100)
            try c.encode(tiles, forKey: .tiles)
        case .lifecycleEvent(let state, let dropped):
            try c.encode("lifecycle_event", forKey: .type)
            try c.encode(state, forKey: .state)
            try c.encode(dropped, forKey: .droppedCount)
        case .customMarker(let uuid, let nameSid):
            try c.encode("custom_marker", forKey: .type)
            try c.encode(uuid, forKey: .eventUuid)
            try c.encode(nameSid, forKey: .eventNameSid)
        case .stringTableAppend(let strings):
            try c.encode("string_table_append", forKey: .type)
            try c.encode(strings, forKey: .strings)
        case .unknown(let rt, let raw):
            try c.encode("unknown", forKey: .type)
            try c.encode(rt, forKey: .recordType)
            try c.encode(RtrpHex.encode(raw), forKey: .rawPayload)
        }
    }
}

public struct RtrpRecord: Equatable, Hashable, Codable, Sendable {
    public var deltaTsMs: UInt64
    public var payload: RecordPayload

    public init(deltaTsMs: UInt64, payload: RecordPayload) {
        self.deltaTsMs = deltaTsMs
        self.payload = payload
    }

    enum CodingKeys: String, CodingKey {
        case deltaTsMs = "delta_ts_ms"
        case payload
    }
}

public struct RtrpChunkHeader: Equatable, Hashable, Sendable {
    public var compression: RtrpCompression
    public var captureMode: RtrpCaptureMode
    public var hasCrc32: Bool
    public var isFinal: Bool
    public var hasFullSnapshot: Bool
    public var sessionId: String
    public var windowId: String
    public var chunkSeq: UInt32
    public var baseTsMs: UInt64
    public var endTsMs: UInt64
    public var platform: RtrpPlatform
    public var viewportW: UInt16
    public var viewportH: UInt16
    public var densityX100: UInt16
    public var orientation: RtrpOrientation
    public var sdkVer: String
    public var extensions: [UInt8]

    public init(
        compression: RtrpCompression = .deflateRaw,
        captureMode: RtrpCaptureMode = .mobileWireframe,
        hasCrc32: Bool = true,
        isFinal: Bool = false,
        hasFullSnapshot: Bool = false,
        sessionId: String,
        windowId: String = RtrpConstants.zeroUuid,
        chunkSeq: UInt32 = 0,
        baseTsMs: UInt64,
        endTsMs: UInt64,
        platform: RtrpPlatform = .rnIos,
        viewportW: UInt16 = 390,
        viewportH: UInt16 = 844,
        densityX100: UInt16 = 300,
        orientation: RtrpOrientation = .portrait,
        sdkVer: String = "rn-ios-0.1.0",
        extensions: [UInt8] = []
    ) {
        self.compression = compression
        self.captureMode = captureMode
        self.hasCrc32 = hasCrc32
        self.isFinal = isFinal
        self.hasFullSnapshot = hasFullSnapshot
        self.sessionId = sessionId
        self.windowId = windowId
        self.chunkSeq = chunkSeq
        self.baseTsMs = baseTsMs
        self.endTsMs = endTsMs
        self.platform = platform
        self.viewportW = viewportW
        self.viewportH = viewportH
        self.densityX100 = densityX100
        self.orientation = orientation
        self.sdkVer = sdkVer
        self.extensions = extensions
    }
}

extension RtrpChunkHeader: Codable {
    enum CodingKeys: String, CodingKey {
        case compression
        case captureMode = "capture_mode"
        case hasCrc32 = "has_crc32"
        case isFinal = "is_final"
        case hasFullSnapshot = "has_full_snapshot"
        case sessionId = "session_id"
        case windowId = "window_id"
        case chunkSeq = "chunk_seq"
        case baseTsMs = "base_ts_ms"
        case endTsMs = "end_ts_ms"
        case platform
        case viewportW = "viewport_w"
        case viewportH = "viewport_h"
        case densityX100 = "density_x100"
        case orientation
        case sdkVer = "sdk_ver"
        case extensions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let extHex = try c.decodeIfPresent(String.self, forKey: .extensions) ?? ""
        self.init(
            compression: try c.decode(RtrpCompression.self, forKey: .compression),
            captureMode: try c.decode(RtrpCaptureMode.self, forKey: .captureMode),
            hasCrc32: try c.decode(Bool.self, forKey: .hasCrc32),
            isFinal: try c.decode(Bool.self, forKey: .isFinal),
            hasFullSnapshot: try c.decode(Bool.self, forKey: .hasFullSnapshot),
            sessionId: try c.decode(String.self, forKey: .sessionId),
            windowId: try c.decode(String.self, forKey: .windowId),
            chunkSeq: try c.decode(UInt32.self, forKey: .chunkSeq),
            baseTsMs: try c.decode(UInt64.self, forKey: .baseTsMs),
            endTsMs: try c.decode(UInt64.self, forKey: .endTsMs),
            platform: try c.decode(RtrpPlatform.self, forKey: .platform),
            viewportW: try c.decode(UInt16.self, forKey: .viewportW),
            viewportH: try c.decode(UInt16.self, forKey: .viewportH),
            densityX100: try c.decode(UInt16.self, forKey: .densityX100),
            orientation: try c.decode(RtrpOrientation.self, forKey: .orientation),
            sdkVer: try c.decode(String.self, forKey: .sdkVer),
            extensions: try RtrpHex.decode(extHex)
        )
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(compression, forKey: .compression)
        try c.encode(captureMode, forKey: .captureMode)
        try c.encode(hasCrc32, forKey: .hasCrc32)
        try c.encode(isFinal, forKey: .isFinal)
        try c.encode(hasFullSnapshot, forKey: .hasFullSnapshot)
        try c.encode(sessionId, forKey: .sessionId)
        try c.encode(windowId, forKey: .windowId)
        try c.encode(chunkSeq, forKey: .chunkSeq)
        try c.encode(baseTsMs, forKey: .baseTsMs)
        try c.encode(endTsMs, forKey: .endTsMs)
        try c.encode(platform, forKey: .platform)
        try c.encode(viewportW, forKey: .viewportW)
        try c.encode(viewportH, forKey: .viewportH)
        try c.encode(densityX100, forKey: .densityX100)
        try c.encode(orientation, forKey: .orientation)
        try c.encode(sdkVer, forKey: .sdkVer)
        try c.encode(RtrpHex.encode(extensions), forKey: .extensions)
    }
}

public struct RtrpWireHeader: Equatable, Hashable, Sendable {
    public let meta: RtrpChunkHeader
    public let headerLen: UInt16
    public let uncompressedLen: UInt32
    public let compressedLen: UInt32
    public let payloadOffset: Int
    public let totalWireLen: Int

    public init(
        meta: RtrpChunkHeader,
        headerLen: UInt16,
        uncompressedLen: UInt32,
        compressedLen: UInt32,
        payloadOffset: Int,
        totalWireLen: Int
    ) {
        self.meta = meta
        self.headerLen = headerLen
        self.uncompressedLen = uncompressedLen
        self.compressedLen = compressedLen
        self.payloadOffset = payloadOffset
        self.totalWireLen = totalWireLen
    }
}

public enum RtrpPayload: Equatable, Hashable, Sendable {
    case mobile([RtrpRecord])
    case webRrwebNdjson([String])
}

extension RtrpPayload: Codable {
    enum CodingKeys: String, CodingKey {
        case kind, data
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "mobile":
            self = .mobile(try c.decode([RtrpRecord].self, forKey: .data))
        case "web_rrweb_ndjson":
            self = .webRrwebNdjson(try c.decode([String].self, forKey: .data))
        default:
            throw RtrpError(.invalidEnumValue, "unknown RtrpPayload kind: \(kind)")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .mobile(let records):
            try c.encode("mobile", forKey: .kind)
            try c.encode(records, forKey: .data)
        case .webRrwebNdjson(let lines):
            try c.encode("web_rrweb_ndjson", forKey: .kind)
            try c.encode(lines, forKey: .data)
        }
    }
}

public struct RtrpChunk: Equatable, Hashable, Codable, Sendable {
    public var header: RtrpChunkHeader
    public var payload: RtrpPayload

    public init(header: RtrpChunkHeader, payload: RtrpPayload) {
        self.header = header
        self.payload = payload
    }
}

public struct RtrpDecodedDetailed: Equatable, Sendable {
    public let wireHeader: RtrpWireHeader
    public let chunk: RtrpChunk
    public let rawPayload: [UInt8]

    public init(wireHeader: RtrpWireHeader, chunk: RtrpChunk, rawPayload: [UInt8]) {
        self.wireHeader = wireHeader
        self.chunk = chunk
        self.rawPayload = rawPayload
    }
}
