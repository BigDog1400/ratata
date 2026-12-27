import Foundation

// ============================================================================
// Locked Cross-Platform Native Bridge Contract v1 Data Models (SCOPE.md §2)
// ============================================================================

public enum ReplayUploadMode: String, Equatable, Hashable, Sendable {
    case js = "js"
    case native = "native"
}

public enum ReplayLifecycleStateName: String, Equatable, Hashable, Sendable {
    case idle = "idle"
    case active = "active"
    case paused = "paused"
    case stopped = "stopped"
    case error = "error"
    case unavailable = "unavailable"
}

public struct NativeStartCaptureConfig: Equatable, Sendable {
    public var sessionId: String
    public var windowId: String
    public var apiKey: String
    public var host: String
    public var initialChunkSeq: UInt32
    public var captureMode: RtrpCaptureMode
    public var compression: RtrpCompression
    public var maskAllTextInputs: Bool
    public var maskAllText: Bool
    public var maskAllImages: Bool
    public var piiScrubber: Bool
    public var flushIntervalMs: Int
    public var maxNodesPerFrame: Int
    public var maxTreeDepth: Int
    public var maxWalkBudgetMs: Int
    public var throttleMs: Int
    public var maxSpoolBytes: Int
    public var sdkVersion: String
    public var uploadMode: ReplayUploadMode
    public var platform: RtrpPlatform

    public init(
        sessionId: String,
        windowId: String = RtrpConstants.zeroUuid,
        apiKey: String = "",
        host: String = "",
        initialChunkSeq: UInt32 = 0,
        captureMode: RtrpCaptureMode = .mobileWireframe,
        compression: RtrpCompression = .deflateRaw,
        maskAllTextInputs: Bool = true,
        maskAllText: Bool = false,
        maskAllImages: Bool = false,
        piiScrubber: Bool = true,
        flushIntervalMs: Int = 5_000,
        maxNodesPerFrame: Int = 512,
        maxTreeDepth: Int = 32,
        maxWalkBudgetMs: Int = 4,
        throttleMs: Int = 250,
        maxSpoolBytes: Int = AtomicDiskSpool.defaultMaxBytes,
        sdkVersion: String = "rn-ios-0.1.0",
        uploadMode: ReplayUploadMode = .js,
        platform: RtrpPlatform = .rnIos
    ) {
        self.sessionId = sessionId
        self.windowId = windowId
        self.apiKey = apiKey
        self.host = host
        self.initialChunkSeq = initialChunkSeq
        self.captureMode = captureMode
        self.compression = compression
        self.maskAllTextInputs = maskAllTextInputs
        self.maskAllText = maskAllText
        self.maskAllImages = maskAllImages
        self.piiScrubber = piiScrubber
        self.flushIntervalMs = flushIntervalMs
        self.maxNodesPerFrame = maxNodesPerFrame
        self.maxTreeDepth = maxTreeDepth
        self.maxWalkBudgetMs = maxWalkBudgetMs
        self.throttleMs = throttleMs
        self.maxSpoolBytes = maxSpoolBytes
        self.sdkVersion = sdkVersion
        self.uploadMode = uploadMode
        self.platform = platform
    }

    public static func fromDictionary(_ dict: [String: Any]) -> NativeStartCaptureConfig {
        let sessionId = (dict["sessionId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? RtrpUuid.generateV7()
        let windowId = (dict["windowId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? RtrpConstants.zeroUuid
        let apiKey = (dict["apiKey"] as? String) ?? ""
        let host = (dict["host"] as? String) ?? ""
        let initialChunkSeq = ReplayDictHelper.uint32(dict["initialChunkSeq"]) ?? 0
        let captureMode = (dict["captureMode"] as? String).flatMap(RtrpCaptureMode.init(rawValue:)) ?? .mobileWireframe
        let effectiveMode: RtrpCaptureMode = (captureMode == .webRrwebNdjson) ? .mobileWireframe : captureMode
        let compression = (dict["compression"] as? String).flatMap(RtrpCompression.init(rawValue:)) ?? .deflateRaw
        let maskAllTextInputs = ReplayDictHelper.bool(dict["maskAllTextInputs"]) ?? true
        let maskAllText = ReplayDictHelper.bool(dict["maskAllText"]) ?? false
        let maskAllImages = ReplayDictHelper.bool(dict["maskAllImages"]) ?? false
        let piiScrubber = ReplayDictHelper.bool(dict["piiScrubber"]) ?? true
        let flushIntervalMs = ReplayDictHelper.int(dict["flushIntervalMs"]) ?? 5_000
        let maxNodesPerFrame = ReplayDictHelper.int(dict["maxNodesPerFrame"]) ?? 512
        let maxTreeDepth = ReplayDictHelper.int(dict["maxTreeDepth"]) ?? 32
        let maxWalkBudgetMs = ReplayDictHelper.int(dict["maxWalkBudgetMs"]) ?? 4
        let throttleMs = ReplayDictHelper.int(dict["throttleMs"]) ?? 250
        let maxSpoolBytes = ReplayDictHelper.int(dict["maxSpoolBytes"]) ?? AtomicDiskSpool.defaultMaxBytes
        let sdkVersion = (dict["sdkVersion"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "rn-ios-0.1.0"
        let uploadMode = (dict["uploadMode"] as? String).flatMap(ReplayUploadMode.init(rawValue:)) ?? .js
        let platform = (dict["platform"] as? String).flatMap(RtrpPlatform.init(rawValue:)) ?? .rnIos

        return NativeStartCaptureConfig(
            sessionId: sessionId,
            windowId: windowId,
            apiKey: apiKey,
            host: host,
            initialChunkSeq: initialChunkSeq,
            captureMode: effectiveMode,
            compression: compression,
            maskAllTextInputs: maskAllTextInputs,
            maskAllText: maskAllText,
            maskAllImages: maskAllImages,
            piiScrubber: piiScrubber,
            flushIntervalMs: flushIntervalMs,
            maxNodesPerFrame: maxNodesPerFrame,
            maxTreeDepth: maxTreeDepth,
            maxWalkBudgetMs: maxWalkBudgetMs,
            throttleMs: throttleMs,
            maxSpoolBytes: maxSpoolBytes,
            sdkVersion: sdkVersion,
            uploadMode: uploadMode,
            platform: platform
        )
    }
}

public struct NativeSessionContext: Equatable, Sendable {
    public var sessionId: String
    public var windowId: String
    public var distinctId: String
    public var apiKey: String
    public var host: String
    public var initialChunkSeq: UInt32
    public var identityEpoch: Int

    public init(
        sessionId: String,
        windowId: String = RtrpConstants.zeroUuid,
        distinctId: String = "",
        apiKey: String = "",
        host: String = "",
        initialChunkSeq: UInt32 = 0,
        identityEpoch: Int = 0
    ) {
        self.sessionId = sessionId
        self.windowId = windowId
        self.distinctId = distinctId
        self.apiKey = apiKey
        self.host = host
        self.initialChunkSeq = initialChunkSeq
        self.identityEpoch = identityEpoch
    }

    public static func fromDictionary(_ dict: [String: Any]) -> NativeSessionContext {
        return NativeSessionContext(
            sessionId: (dict["sessionId"] as? String) ?? "",
            windowId: (dict["windowId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? RtrpConstants.zeroUuid,
            distinctId: (dict["distinctId"] as? String) ?? "",
            apiKey: (dict["apiKey"] as? String) ?? "",
            host: (dict["host"] as? String) ?? "",
            initialChunkSeq: ReplayDictHelper.uint32(dict["initialChunkSeq"]) ?? 0,
            identityEpoch: ReplayDictHelper.int(dict["identityEpoch"]) ?? 0
        )
    }
}

public struct NativeMaskRules: Equatable, Sendable {
    public var maskAllTextInputs: Bool
    public var maskAllText: Bool
    public var maskAllImages: Bool
    public var piiScrubber: Bool
    public var maskNativeIdPrefix: String
    public var unmaskNativeIdPrefix: String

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
        self.maskNativeIdPrefix = maskNativeIdPrefix
        self.unmaskNativeIdPrefix = unmaskNativeIdPrefix
    }

    public static func fromDictionary(_ dict: [String: Any], fallback: MaskPolicy = MaskPolicy()) -> NativeMaskRules {
        return NativeMaskRules(
            maskAllTextInputs: ReplayDictHelper.bool(dict["maskAllTextInputs"]) ?? fallback.maskAllTextInputs,
            maskAllText: ReplayDictHelper.bool(dict["maskAllText"]) ?? fallback.maskAllText,
            maskAllImages: ReplayDictHelper.bool(dict["maskAllImages"]) ?? fallback.maskAllImages,
            piiScrubber: ReplayDictHelper.bool(dict["piiScrubber"]) ?? fallback.piiScrubber,
            maskNativeIdPrefix: (dict["maskNativeIdPrefix"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallback.maskNativeIdPrefix,
            unmaskNativeIdPrefix: (dict["unmaskNativeIdPrefix"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallback.unmaskNativeIdPrefix
        )
    }
}

public struct NativeReplayStatusSnapshot: Equatable, Sendable {
    public let available: Bool
    public let state: ReplayLifecycleStateName
    public let active: Bool
    public let paused: Bool
    public let reason: String?
    public let sessionId: String?
    public let windowId: String?
    public let captureMode: RtrpCaptureMode
    public let platform: RtrpPlatform
    public let circuitBreakerTripped: Bool
    public let consecutiveErrors: Int
    public let bufferedRecords: Int
    public let spooledChunks: Int
    public let spooledBytes: Int
    public let lowRamMode: Bool
    public let framesDropped: Int

    public func toDictionary() -> [String: Any] {
        var dict: [String: Any] = [
            "available": available,
            "state": state.rawValue,
            "active": active,
            "paused": paused,
            "sessionId": sessionId ?? NSNull(),
            "windowId": windowId ?? NSNull(),
            "captureMode": captureMode.rawValue,
            "platform": platform.rawValue,
            "circuitBreakerTripped": circuitBreakerTripped,
            "consecutiveErrors": consecutiveErrors,
            "bufferedRecords": bufferedRecords,
            "spooledChunks": spooledChunks,
            "spooledBytes": spooledBytes,
            "lowRamMode": lowRamMode,
            "framesDropped": framesDropped,
        ]
        if let reason = reason {
            dict["reason"] = reason
        }
        return dict
    }
}

public struct NativeSpooledChunk: Equatable, Sendable {
    public let chunkId: String
    public let sessionId: String
    public let windowId: String
    public let chunkSeq: UInt32
    public let byteLength: Int
    public let hasFullSnapshot: Bool
    public let isFinal: Bool
    public let payloadBytes: [UInt8]

    public var payloadBase64: String {
        return Data(payloadBytes).base64EncodedString()
    }

    /// Flat JSON-serializable map for local RN JS bridge delivery ONLY (never sent over HTTP wire).
    public func toDictionary() -> [String: Any] {
        return [
            "chunkId": chunkId,
            "sessionId": sessionId,
            "windowId": windowId,
            "chunkSeq": Int(chunkSeq),
            "byteLength": byteLength,
            "hasFullSnapshot": hasFullSnapshot,
            "isFinal": isFinal,
            "payloadBase64": payloadBase64,
        ]
    }
}

public struct ReplayErrorPayload: Equatable, Sendable {
    public let code: String
    public let message: String
    public let fatal: Bool
    public let consecutiveErrors: Int

    public func toDictionary() -> [String: Any] {
        return [
            "code": code,
            "message": message,
            "fatal": fatal,
            "consecutiveErrors": consecutiveErrors,
        ]
    }
}

public protocol ReplayEventListener: AnyObject {
    func onReplayChunk(_ chunk: NativeSpooledChunk)
    func onReplayStatusChange(_ status: NativeReplayStatusSnapshot)
    func onReplayError(_ error: ReplayErrorPayload)
}

public enum ReplayDictHelper {
    /// Safely clamps a JS bridge `Double` to a non-negative `Int` bounded by `Int32.max`
    /// (`Double(Int32.max)` is exact in IEEE 754 `Double` and can never trap on `NaN`, `±Inf`, or `>= 2^63`).
    public static func safeNonNegativeInt(_ value: Double) -> Int {
        guard value.isFinite, value > 0.0 else { return 0 }
        if value >= Double(Int32.max) { return Int(Int32.max) }
        return Int(value)
    }

    public static func bool(_ value: Any?) -> Bool? {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.boolValue }
        return nil
    }

    public static func int(_ value: Any?) -> Int? {
        if value is Bool { return nil }
        if let i = value as? Int { return i }
        if let i64 = value as? Int64 { return Int(exactly: i64) }
        if let i32 = value as? Int32 { return Int(i32) }
        if let u = value as? UInt { return Int(exactly: u) }
        if let u64 = value as? UInt64 { return Int(exactly: u64) }
        if let u32 = value as? UInt32 { return Int(exactly: u32) }
        if let d = value as? Double {
            guard d.isFinite, d >= Double(Int.min), d < Double(Int.max) else { return nil }
            return Int(d)
        }
        if let f = value as? Float {
            let d = Double(f)
            guard d.isFinite, d >= Double(Int.min), d < Double(Int.max) else { return nil }
            return Int(d)
        }
        if let n = value as? NSNumber {
            let typeChar = n.objCType.pointee
            if typeChar == 0x64 || typeChar == 0x66 { // 'd' (Double), 'f' (Float)
                let d = n.doubleValue
                guard d.isFinite, d >= Double(Int.min), d < Double(Int.max) else { return nil }
                return Int(d)
            }
            if typeChar == 0x51 || typeChar == 0x4C || typeChar == 0x49 || typeChar == 0x53 || typeChar == 0x43 {
                // Unsigned integer encodings ('Q', 'L', 'I', 'S', 'C')
                return Int(exactly: n.uint64Value)
            }
            return Int(exactly: n.int64Value)
        }
        return nil
    }

    public static func uint32(_ value: Any?) -> UInt32? {
        if value is Bool { return nil }
        if let u32 = value as? UInt32 { return u32 }
        if let u64 = value as? UInt64 { return UInt32(exactly: u64) }
        if let u = value as? UInt { return UInt32(exactly: u) }
        guard let i = int(value), i >= 0, i <= Int(UInt32.max) else { return nil }
        return UInt32(i)
    }
}

// ============================================================================
// ReplaySessionEngine — Full Pure-Swift Orchestrator (13-Method Bridge Contract)
// ============================================================================

public final class ReplaySessionEngine {
    public typealias ClockProvider = () -> UInt64

    private let lock = NSLock()
    private let clock: ClockProvider
    private var spool: AtomicDiskSpool
    private let spoolDirectoryURL: URL
    private let uploader: RtrpHttpUploader

    public weak var eventListener: ReplayEventListener?

    private var state: ReplayLifecycleStateName = .idle
    private var pauseReason: String? = nil
    private var config: NativeStartCaptureConfig
    private var distinctId: String = ""
    private var identityEpoch: Int = 0
    private var maskPolicy: MaskPolicy
    private var throttle: ThrottleController
    private var circuitBreaker: CircuitBreaker
    private var stringTable: StringTableBuilder
    private var differ: WireframeDiffer
    private var touchTracker: TouchTracker

    private var chunkSeq: UInt32 = 0
    private var chunkBaseTsMs: UInt64? = nil
    private var chunkLastTsMs: UInt64 = 0
    private var bufferedRecords: [RtrpRecord] = []
    private var bufferedHasFullSnapshot: Bool = false
    private var forceNextKeyframe: Bool = true
    private var framesDropped: Int = 0
    private var viewportW: UInt16 = 390
    private var viewportH: UInt16 = 844
    private var densityX100: UInt16 = 300
    private var orientation: RtrpOrientation = .portrait
    private var deviceOsVersion: String = "iOS"
    private var deviceModel: String = "iPhone"
    private var appVersion: String = "0.1.0"
    private var emittedSessionMetaForCurrentSession: Bool = false

    public init(
        spoolDirectoryURL: URL,
        totalRamMb: UInt32 = 4_096,
        uploader: RtrpHttpUploader = RtrpHttpUploader(),
        clock: @escaping ClockProvider = { RtrpClock.nowEpochMs() }
    ) throws {
        self.spoolDirectoryURL = spoolDirectoryURL
        self.spool = try AtomicDiskSpool(directoryURL: spoolDirectoryURL)
        self.uploader = uploader
        self.clock = clock
        self.config = NativeStartCaptureConfig(sessionId: RtrpConstants.zeroUuid)
        self.maskPolicy = MaskPolicy()
        self.throttle = ThrottleController(totalRamMb: totalRamMb)
        self.circuitBreaker = CircuitBreaker(maxConsecutiveErrors: 5)
        self.stringTable = StringTableBuilder()
        self.differ = WireframeDiffer()
        self.touchTracker = TouchTracker()
    }

    // =========================================================================
    // Locked 13-Method Bridge Contract v1 (SCOPE.md §2)
    // =========================================================================

    /// Method 1: Sync availability probe (never throws).
    public func isAvailable() -> Bool {
        return true
    }

    /// Method 2: Returns complete status snapshot matching `NativeReplayStatusSnapshot`.
    public func getStatus() -> NativeReplayStatusSnapshot {
        lock.lock()
        let snap = buildStatusLocked()
        lock.unlock()
        return snap
    }

    /// Method 3: Starts capture with boxed `NativeStartCaptureConfig`.
    @discardableResult
    public func startCapture(_ newConfig: NativeStartCaptureConfig) -> Bool {
        var statusToEmit: NativeReplayStatusSnapshot?
        lock.lock()
        do {
            if newConfig.maxSpoolBytes != spool.maxBytes && newConfig.maxSpoolBytes > 0 {
                spool = try AtomicDiskSpool(directoryURL: spoolDirectoryURL, maxBytes: newConfig.maxSpoolBytes)
            }
        } catch {
            // Retain existing spool if re-open fails.
        }

        self.config = newConfig
        self.maskPolicy = MaskPolicy(
            maskAllTextInputs: newConfig.maskAllTextInputs,
            maskAllText: newConfig.maskAllText,
            maskAllImages: newConfig.maskAllImages,
            piiScrubber: newConfig.piiScrubber,
            maskNativeIdPrefix: self.maskPolicy.maskNativeIdPrefix,
            unmaskNativeIdPrefix: self.maskPolicy.unmaskNativeIdPrefix
        )
        self.throttle = ThrottleController(
            totalRamMb: self.throttle.totalRamMb,
            normalIntervalMs: UInt64(max(50, newConfig.throttleMs)),
            normalMaxNodes: max(16, newConfig.maxNodesPerFrame),
            normalMaxDepth: max(4, newConfig.maxTreeDepth),
            walkBudgetMs: max(1, newConfig.maxWalkBudgetMs)
        )
        self.circuitBreaker.resetForNewSession()
        self.stringTable.reset()
        self.differ.reset()
        self.touchTracker.reset()
        self.bufferedRecords.removeAll(keepingCapacity: true)
        self.bufferedHasFullSnapshot = false
        self.chunkSeq = newConfig.initialChunkSeq
        self.chunkBaseTsMs = nil
        self.chunkLastTsMs = clock()
        self.forceNextKeyframe = true
        self.emittedSessionMetaForCurrentSession = false
        self.pauseReason = nil
        self.state = .active
        statusToEmit = buildStatusLocked()
        lock.unlock()

        if let s = statusToEmit {
            eventListener?.onReplayStatusChange(s)
        }
        return true
    }

    /// Method 4: Stops capture, sealing and flushing buffered records with `isFinal` only when active/paused.
    @discardableResult
    public func stopCapture(isFinal: Bool) -> Bool {
        lock.lock()
        let shouldFlush = (state == .active || state == .paused)
        lock.unlock()

        if shouldFlush {
            _ = flushChunks(isFinal: isFinal)
        }

        lock.lock()
        state = .stopped
        pauseReason = nil
        differ.reset()
        touchTracker.reset()
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
        return true
    }

    /// Method 5: Pauses capture with reason.
    public func pauseCapture(reason: String) {
        lock.lock()
        guard state == .active || state == .paused else {
            lock.unlock()
            return
        }
        state = .paused
        pauseReason = reason
        appendRecordLocked(.lifecycleEvent(state: .paused, droppedCount: 0), nowMs: clock())
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
    }

    /// Method 6: Resumes capture when paused and neither circuit breaker nor critical thermal blocks it.
    public func resumeCapture() {
        lock.lock()
        guard state == .paused else {
            lock.unlock()
            return
        }
        if circuitBreaker.isTripped || throttle.isPausedByThermal {
            lock.unlock()
            return
        }
        state = .active
        pauseReason = nil
        appendRecordLocked(.lifecycleEvent(state: .resumed, droppedCount: 0), nowMs: clock())
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
    }

    /// Method 7: Updates session/window/identity context.
    /// On `(sessionId, windowId)` change: seals & flushes prior session (`is_final = true`),
    /// resets `chunkSeq = initialChunkSeq`, clears diff baseline, and forces a new Keyframe.
    public func setSessionContext(_ ctx: NativeSessionContext) {
        lock.lock()
        let prevSessionId = config.sessionId
        let prevWindowId = config.windowId
        let nextSessionId = ctx.sessionId.isEmpty ? prevSessionId : ctx.sessionId
        let nextWindowId = ctx.windowId.isEmpty ? prevWindowId : ctx.windowId
        let sessionOrWindowChanged = (state == .active || state == .paused) &&
            (nextSessionId != prevSessionId || nextWindowId != prevWindowId)
        lock.unlock()

        if sessionOrWindowChanged {
            _ = flushChunks(isFinal: true)
        }

        lock.lock()
        config.sessionId = nextSessionId
        config.windowId = nextWindowId
        if !ctx.apiKey.isEmpty { config.apiKey = ctx.apiKey }
        if !ctx.host.isEmpty { config.host = ctx.host }
        distinctId = ctx.distinctId
        identityEpoch = ctx.identityEpoch

        if sessionOrWindowChanged {
            chunkSeq = ctx.initialChunkSeq
            chunkBaseTsMs = nil
            chunkLastTsMs = clock()
            bufferedRecords.removeAll(keepingCapacity: true)
            bufferedHasFullSnapshot = false
            stringTable.reset()
            differ.reset()
            touchTracker.reset()
            circuitBreaker.resetForNewSession()
            forceNextKeyframe = true
            emittedSessionMetaForCurrentSession = false
        }
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
    }

    /// Method 8: Updates P1/P2 mask rules (P0 protections CANNOT be disabled).
    public func setMaskRules(_ rules: NativeMaskRules) {
        lock.lock()
        maskPolicy = MaskPolicy(
            maskAllTextInputs: rules.maskAllTextInputs,
            maskAllText: rules.maskAllText,
            maskAllImages: rules.maskAllImages,
            piiScrubber: rules.piiScrubber,
            maskNativeIdPrefix: rules.maskNativeIdPrefix,
            unmaskNativeIdPrefix: rules.unmaskNativeIdPrefix
        )
        lock.unlock()
    }

    /// Method 9: Seals buffered records into an `RTRP` v1 chunk, writes atomically to spool,
    /// emits `onReplayChunk` (JS mode) or uploads raw binary `RTRP` (native mode), and returns chunk count produced.
    @discardableResult
    public func flushChunks(isFinal: Bool) -> Int {
        return flushChunksInternal(isFinal: isFinal, onUploadComplete: nil)
    }

    @discardableResult
    private func flushChunksInternal(isFinal: Bool, onUploadComplete: (() -> Void)?) -> Int {
        var spooledChunk: NativeSpooledChunk?
        var errorToEmit: ReplayErrorPayload?
        var statusToEmit: NativeReplayStatusSnapshot?
        var nativeUploadContext: (host: String, apiKey: String, chunk: NativeSpooledChunk)?

        lock.lock()
        let now = clock()
        if (state == .idle || state == .stopped) && bufferedRecords.isEmpty && !stringTable.hasPending {
            lock.unlock()
            onUploadComplete?()
            return 0
        }
        let hasContent = !bufferedRecords.isEmpty || stringTable.hasPending || isFinal
        if !hasContent {
            lock.unlock()
            onUploadComplete?()
            return 0
        }

        let baseTs = chunkBaseTsMs ?? now
        let endTs = max(baseTs, max(chunkLastTsMs, now))

        var finalRecords = [RtrpRecord]()
        // Build pending string table records WITHOUT clearing `pendingAppend` until encode + spool succeed.
        let pendingStrings = stringTable.buildPendingRecords(deltaTsMs: 0)
        finalRecords.append(contentsOf: pendingStrings)
        finalRecords.append(contentsOf: bufferedRecords)

        let seq = chunkSeq
        let sessionId = (try? RtrpUuid.stringToBytes(config.sessionId)) != nil
            ? config.sessionId
            : RtrpConstants.zeroUuid
        let windowId = (try? RtrpUuid.stringToBytes(config.windowId)) != nil
            ? config.windowId
            : RtrpConstants.zeroUuid

        let header = RtrpChunkHeader(
            compression: config.compression,
            captureMode: config.captureMode,
            hasCrc32: true,
            isFinal: isFinal,
            hasFullSnapshot: bufferedHasFullSnapshot,
            sessionId: sessionId,
            windowId: windowId,
            chunkSeq: seq,
            baseTsMs: baseTs,
            endTsMs: endTs,
            platform: config.platform,
            viewportW: viewportW,
            viewportH: viewportH,
            densityX100: densityX100,
            orientation: orientation,
            sdkVer: StringTableBuilder.truncateUtf8(config.sdkVersion, maxBytes: RtrpConstants.maxSdkVerLen),
            extensions: []
        )
        let chunk = RtrpChunk(header: header, payload: .mobile(finalRecords))

        do {
            let wireBytes = try RtrpCodec.encodeChunk(chunk)
            let chunkId = try spool.append(bytes: wireBytes, timestampMs: endTs, chunkSeq: seq)
            let spooled = NativeSpooledChunk(
                chunkId: chunkId,
                sessionId: sessionId,
                windowId: windowId,
                chunkSeq: seq,
                byteLength: wireBytes.count,
                hasFullSnapshot: bufferedHasFullSnapshot,
                isFinal: isFinal,
                payloadBytes: wireBytes
            )
            spooledChunk = spooled
            chunkSeq &+= 1
            bufferedRecords.removeAll(keepingCapacity: true)
            bufferedHasFullSnapshot = false
            chunkBaseTsMs = nil
            chunkLastTsMs = now
            // Chunk-local string table resets per chunk; reset differ & force Keyframe so every
            // subsequent chunk is independently seekable with zero cross-chunk SID aliasing.
            stringTable.reset()
            differ.reset()
            forceNextKeyframe = true
            if config.uploadMode == .native && !config.host.isEmpty && !config.apiKey.isEmpty {
                nativeUploadContext = (config.host, config.apiKey, spooled)
            } else {
                circuitBreaker.recordSuccess()
            }
            statusToEmit = buildStatusLocked()
        } catch {
            let tripped = circuitBreaker.recordFailure()
            let cb = circuitBreaker.snapshot()
            if tripped {
                state = .error
                pauseReason = "circuit_breaker_tripped"
            }
            errorToEmit = ReplayErrorPayload(
                code: (error as? RtrpError)?.code.rawValue ?? "flush_failed",
                message: "\(error)",
                fatal: tripped,
                consecutiveErrors: cb.consecutiveErrors
            )
            statusToEmit = buildStatusLocked()
        }
        lock.unlock()

        if let err = errorToEmit {
            eventListener?.onReplayError(err)
        }
        var asyncCompletionScheduled = false
        if let chunkOut = spooledChunk {
            if let uploadCtx = nativeUploadContext {
                asyncCompletionScheduled = true
                uploader.upload(
                    host: uploadCtx.host,
                    apiKey: uploadCtx.apiKey,
                    sessionId: uploadCtx.chunk.sessionId,
                    windowId: uploadCtx.chunk.windowId,
                    chunkSeq: uploadCtx.chunk.chunkSeq,
                    rtrpBytes: uploadCtx.chunk.payloadBytes
                ) { [weak self] result in
                    defer { onUploadComplete?() }
                    guard let self = self else { return }
                    switch result {
                    case .success:
                        _ = self.ackSpoolChunk(uploadCtx.chunk.chunkId)
                        self.circuitBreaker.recordSuccess()
                    case .failure(let uploadErr):
                        self.recordExternalError(code: "upload_failed", message: "\(uploadErr)")
                    }
                }
            } else {
                eventListener?.onReplayChunk(chunkOut)
            }
        }
        if let status = statusToEmit {
            eventListener?.onReplayStatusChange(status)
        }
        if !asyncCompletionScheduled {
            onUploadComplete?()
        }
        return spooledChunk != nil ? 1 : 0
    }

    private func currentSpoolSnapshot() -> AtomicDiskSpool {
        lock.lock()
        let current = spool
        lock.unlock()
        return current
    }

    /// Method 10: Non-destructively peeks up to `maxChunks` oldest unacked spooled chunks FIFO.
    public func drainSpool(maxChunks: Int) -> [NativeSpooledChunk] {
        let currentSpool = currentSpoolSnapshot()
        let entries = currentSpool.peekOldest(maxChunks: maxChunks)
        var out = [NativeSpooledChunk]()
        out.reserveCapacity(entries.count)
        for entry in entries {
            guard let wh = try? RtrpCodec.parseHeader(entry.bytes) else {
                continue
            }
            out.append(NativeSpooledChunk(
                chunkId: entry.chunkId,
                sessionId: wh.meta.sessionId,
                windowId: wh.meta.windowId,
                chunkSeq: wh.meta.chunkSeq,
                byteLength: entry.byteLength,
                hasFullSnapshot: wh.meta.hasFullSnapshot,
                isFinal: wh.meta.isFinal,
                payloadBytes: entry.bytes
            ))
        }
        return out
    }

    /// Method 11: Atomically deletes an acked chunk from the disk spool.
    @discardableResult
    public func ackSpoolChunk(_ chunkId: String) -> Bool {
        let currentSpool = currentSpoolSnapshot()
        let deleted = currentSpool.ack(chunkId: chunkId)
        if deleted {
            let snap = getStatus()
            eventListener?.onReplayStatusChange(snap)
        }
        return deleted
    }

    /// Method 12: Records a navigation transition (`NavigationEvent 0x05`).
    public func recordNavigation(route: String, prevRoute: String, navType: String) {
        lock.lock()
        guard state == .active else {
            lock.unlock()
            return
        }
        let now = clock()
        let routeSid = stringTable.intern(route)
        let prevSid = stringTable.intern(prevRoute)
        let parsedNav = NavType(rawValue: navType) ?? .push
        flushPendingStringsLocked(nowMs: now)
        appendRecordLocked(.navigationEvent(routeSid: routeSid, prevRouteSid: prevSid, navType: parsedNav), nowMs: now)
        lock.unlock()
    }

    /// Method 13: Records a custom marker (`CustomMarker 0x0A`).
    public func recordCustomMarker(eventUuid: String, eventName: String) {
        lock.lock()
        guard state == .active else {
            lock.unlock()
            return
        }
        let now = clock()
        let validUuid = (try? RtrpUuid.stringToBytes(eventUuid)) != nil
            ? eventUuid
            : RtrpUuid.generateV7(nowMs: now)
        let nameSid = stringTable.intern(eventName)
        flushPendingStringsLocked(nowMs: now)
        appendRecordLocked(.customMarker(eventUuid: validUuid, eventNameSid: nameSid), nowMs: now)
        lock.unlock()
    }

    // =========================================================================
    // Capture Ingestion Pipeline (UIKit / Tests -> Privacy -> Diff -> Records)
    // =========================================================================

    public func updateDeviceMetadata(
        osVersion: String,
        deviceModel: String,
        appVersion: String,
        viewportW: UInt16,
        viewportH: UInt16,
        densityX100: UInt16,
        orientation: RtrpOrientation
    ) {
        lock.lock()
        self.deviceOsVersion = osVersion
        self.deviceModel = deviceModel
        self.appVersion = appVersion
        self.viewportW = viewportW
        self.viewportH = viewportH
        self.densityX100 = densityX100
        self.orientation = orientation
        lock.unlock()
    }

    /// Cheap pre-walk guard checking active state, circuit breaker, and throttle cadence
    /// without advancing throttle state or walking the view hierarchy.
    public func canCaptureNow(force: Bool = false) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard state == .active && !circuitBreaker.isTripped else {
            return false
        }
        if !force && !throttle.shouldCapture(nowMs: clock()) {
            return false
        }
        return true
    }

    /// Ingests raw extracted UI windows through `PrivacyMaskingEngine` and `WireframeDiffer`,
    /// enforcing throttle cadence, node caps, and walk-budget telemetry.
    /// Returns sanitized mask boxes per window on capture, or `nil` if inactive/paused/tripped/throttled
    /// so callers can NEVER confuse a skipped frame with a captured frame having zero masks.
    @discardableResult
    public func ingestRawWindows(
        _ rawWindows: [RawWindow],
        droppedNodes: UInt32 = 0,
        force: Bool = false
    ) -> [UInt32: [MaskBox]]? {
        lock.lock()
        guard state == .active && !circuitBreaker.isTripped else {
            lock.unlock()
            return nil
        }
        let now = clock()
        if !force && !throttle.shouldCapture(nowMs: now) {
            lock.unlock()
            return nil
        }
        throttle.markCaptured(nowMs: now)

        if !emittedSessionMetaForCurrentSession {
            emittedSessionMetaForCurrentSession = true
            let osSid = stringTable.intern(deviceOsVersion)
            let modelSid = stringTable.intern(deviceModel)
            let appSid = stringTable.intern(appVersion)
            flushPendingStringsLocked(nowMs: now)
            appendRecordLocked(
                .sessionMeta(
                    osVerSid: osSid,
                    deviceModelSid: modelSid,
                    appVerSid: appSid,
                    totalRamMb: throttle.totalRamMb,
                    deviceFlags: throttle.wireDeviceFlags,
                    maskPolicy: maskPolicy.wireMaskPolicyByte,
                    clockSkewHintMs: 0
                ),
                nowMs: now
            )
        }

        let maxNodes = throttle.currentProfile.maxNodes
        var sanitizedWindows = [WindowSnapshot]()
        var maskBoxesByWindow = [UInt32: [MaskBox]]()
        var totalDropped = droppedNodes

        for rawWin in rawWindows.prefix(RtrpConstants.maxWindowsPerKeyframe) {
            var boundedWin = rawWin
            if boundedWin.nodes.count > maxNodes {
                totalDropped &+= UInt32(boundedWin.nodes.count - maxNodes)
                boundedWin.nodes = Array(boundedWin.nodes.prefix(maxNodes))
            }
            let result = PrivacyMaskingEngine.sanitizeWindow(
                boundedWin,
                policy: maskPolicy,
                stringTable: stringTable
            )
            sanitizedWindows.append(result.snapshot)
            maskBoxesByWindow[result.snapshot.winId] = result.maskBoxes
        }

        flushPendingStringsLocked(nowMs: now)

        let base = chunkBaseTsMs ?? now
        let delta = now >= base ? (now - base) : 0
        let (diffRecords, isKeyframe) = differ.diff(
            windows: sanitizedWindows,
            timestampMs: now,
            deltaTsMs: delta,
            forceKeyframe: forceNextKeyframe,
            resolveSid: { self.stringTable.resolve($0) }
        )
        if isKeyframe {
            bufferedHasFullSnapshot = true
            forceNextKeyframe = false
        }
        for rec in diffRecords {
            appendRecordLocked(rec.payload, nowMs: now)
        }

        for (winId, boxes) in maskBoxesByWindow where !boxes.isEmpty {
            let capped = Array(boxes.prefix(RtrpConstants.maxMaskRegionsPerRecord))
            appendRecordLocked(.maskRegion(winId: winId, boxes: capped), nowMs: now)
        }

        if totalDropped > 0 {
            framesDropped += 1
            appendRecordLocked(.lifecycleEvent(state: .framesDropped, droppedCount: totalDropped), nowMs: now)
        }

        lock.unlock()
        return maskBoxesByWindow
    }

    public func ingestTouch(_ touch: ExtractedTouchData) {
        lock.lock()
        guard state == .active && !circuitBreaker.isTripped else {
            lock.unlock()
            return
        }
        let events = touchTracker.handle(touch)
        for ev in events {
            appendRecordLocked(ev, nowMs: touch.timestampMs)
        }
        lock.unlock()
    }

    public func evictOrphanedTouches() {
        lock.lock()
        guard state == .active else {
            lock.unlock()
            return
        }
        let now = clock()
        let events = touchTracker.evictOrphanedTouches(nowMs: now)
        for ev in events {
            appendRecordLocked(ev, nowMs: now)
        }
        lock.unlock()
    }

    public func ingestDirtyTileFrame(winId: UInt32, fmt: TileFormat, scaleX100: UInt16, tiles: [DirtyTile]) {
        lock.lock()
        guard state == .active && config.captureMode == .mobileWireframeTiles && !tiles.isEmpty else {
            lock.unlock()
            return
        }
        let capped = Array(tiles.prefix(RtrpConstants.maxTilesPerFrame))
        appendRecordLocked(.dirtyTileFrame(winId: winId, fmt: fmt, scaleX100: scaleX100, tiles: capped), nowMs: clock())
        lock.unlock()
    }

    public func ingestViewportEvent(
        wDp: UInt16,
        hDp: UInt16,
        orientation newOrientation: RtrpOrientation,
        kbVisible: Bool,
        kbHDp: UInt16,
        safeTop: UInt8,
        safeBottom: UInt8
    ) {
        lock.lock()
        self.viewportW = wDp
        self.viewportH = hDp
        self.orientation = newOrientation
        guard state == .active else {
            lock.unlock()
            return
        }
        appendRecordLocked(
            .viewportEvent(
                wDp: wDp,
                hDp: hDp,
                orientation: newOrientation,
                kbVisible: kbVisible,
                kbHDp: kbHDp,
                safeTop: safeTop,
                safeBottom: safeBottom
            ),
            nowMs: clock()
        )
        lock.unlock()
    }

    public func onMemoryWarning() {
        lock.lock()
        let lifecycle = throttle.onMemoryWarning()
        differ.reset()
        forceNextKeyframe = true
        if state == .active {
            appendRecordLocked(.lifecycleEvent(state: lifecycle, droppedCount: 0), nowMs: clock())
        }
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
    }

    public func onThermalStateChanged(_ level: ThermalLevel) {
        lock.lock()
        let lifecycle = throttle.setThermalLevel(level)
        if level == .critical && state == .active {
            state = .paused
            pauseReason = "thermal_critical"
        } else if level != .critical && state == .paused && pauseReason == "thermal_critical" {
            state = .active
            pauseReason = nil
        }
        if let lc = lifecycle, state == .active || state == .paused {
            appendRecordLocked(.lifecycleEvent(state: lc, droppedCount: 0), nowMs: clock())
        }
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
    }

    public func onLowPowerModeChanged(_ enabled: Bool) {
        lock.lock()
        if let lc = throttle.setLowPowerMode(enabled), state == .active {
            appendRecordLocked(.lifecycleEvent(state: lc, droppedCount: 0), nowMs: clock())
        }
        let snap = buildStatusLocked()
        lock.unlock()
        eventListener?.onReplayStatusChange(snap)
    }

    public func onAppBackgrounded(completion: (() -> Void)? = nil) {
        lock.lock()
        if state == .active {
            appendRecordLocked(.lifecycleEvent(state: .background, droppedCount: 0), nowMs: clock())
        }
        lock.unlock()
        _ = flushChunksInternal(isFinal: false, onUploadComplete: completion)
    }

    public func onAppForegrounded() {
        lock.lock()
        if state == .active {
            appendRecordLocked(.lifecycleEvent(state: .foreground, droppedCount: 0), nowMs: clock())
            forceNextKeyframe = true
        }
        lock.unlock()
    }

    public func recordExternalError(code: String, message: String) {
        lock.lock()
        let tripped = circuitBreaker.recordFailure()
        let cb = circuitBreaker.snapshot()
        if tripped {
            state = .error
            pauseReason = "circuit_breaker_tripped"
        }
        let payload = ReplayErrorPayload(
            code: code,
            message: message,
            fatal: tripped,
            consecutiveErrors: cb.consecutiveErrors
        )
        let snap = buildStatusLocked()
        lock.unlock()

        eventListener?.onReplayError(payload)
        eventListener?.onReplayStatusChange(snap)
    }

    public var currentThrottleProfile: ThrottleProfile {
        lock.lock()
        defer { lock.unlock() }
        return throttle.currentProfile
    }

    public var currentMaskPolicy: MaskPolicy {
        lock.lock()
        defer { lock.unlock() }
        return maskPolicy
    }

    // =========================================================================
    // Internal Helpers (caller holds `lock`)
    // =========================================================================

    private func flushPendingStringsLocked(nowMs: UInt64) {
        guard stringTable.hasPending else { return }
        if chunkBaseTsMs == nil { chunkBaseTsMs = nowMs }
        let base = chunkBaseTsMs ?? nowMs
        let delta = nowMs >= base ? (nowMs - base) : 0
        let recs = stringTable.drainPendingRecords(deltaTsMs: delta)
        bufferedRecords.append(contentsOf: recs)
        if nowMs > chunkLastTsMs { chunkLastTsMs = nowMs }
    }

    private func appendRecordLocked(_ payload: RecordPayload, nowMs: UInt64) {
        if chunkBaseTsMs == nil { chunkBaseTsMs = nowMs }
        let base = chunkBaseTsMs ?? nowMs
        let delta = nowMs >= base ? (nowMs - base) : 0
        bufferedRecords.append(RtrpRecord(deltaTsMs: delta, payload: payload))
        if nowMs > chunkLastTsMs { chunkLastTsMs = nowMs }
    }

    private func buildStatusLocked() -> NativeReplayStatusSnapshot {
        let spoolStats = spool.stats()
        let cb = circuitBreaker.snapshot()
        let activeSession: String? = (state == .idle) ? nil : config.sessionId
        let activeWindow: String? = (state == .idle) ? nil : config.windowId
        return NativeReplayStatusSnapshot(
            available: true,
            state: state,
            active: state == .active,
            paused: state == .paused,
            reason: pauseReason,
            sessionId: activeSession,
            windowId: activeWindow,
            captureMode: config.captureMode,
            platform: config.platform,
            circuitBreakerTripped: cb.tripped,
            consecutiveErrors: cb.consecutiveErrors,
            bufferedRecords: bufferedRecords.count,
            spooledChunks: spoolStats.chunks,
            spooledBytes: spoolStats.bytes,
            lowRamMode: throttle.isDegraded,
            framesDropped: framesDropped
        )
    }
}
