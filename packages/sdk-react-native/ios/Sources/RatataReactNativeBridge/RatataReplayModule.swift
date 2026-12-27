import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif
#if canImport(RatataReplayUIKit)
import RatataReplayUIKit
#endif

/// Cross-platform availability metadata so `RatataReactNativeBridge` compiles cleanly on Linux and iOS.
public enum RatataReactNativeBridgeAvailability {
    #if canImport(UIKit)
    public static let isAvailable: Bool = true
    #else
    public static let isAvailable: Bool = false
    #endif

    public static let canonicalModuleName: String = "RatataReplay"
    public static let supportedEventNames: [String] = [
        "onReplayChunk",
        "onReplayStatusChange",
        "onReplayError",
    ]
}

#if canImport(UIKit)
import UIKit
#if canImport(React)
import React
#endif

public typealias RatataPromiseResolveBlock = (Any?) -> Void
public typealias RatataPromiseRejectBlock = (String?, String?, Error?) -> Void

/// Shared iOS runtime binding `ReplaySessionEngine` with UIKit view extraction, touch/viewport tracking,
/// lifecycle monitoring, and optional pre-redacted dirty-tile capture.
public final class RatataReplayRuntime {
    public static let shared = RatataReplayRuntime()

    public let engine: ReplaySessionEngine?
    private let extractor: UIKitViewExtractor?
    private let windowTracker: UIKitWindowTracker?
    private let lifecycleMonitor: UIKitLifecycleMonitor?
    private let tileCapturer: CoreGraphicsTileCapturer?

    private init() {
        let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let spoolDir = cachesDir.appendingPathComponent("ratata_replay_spool", isDirectory: true)
        let ramMb64 = max(UInt64(512), ProcessInfo.processInfo.physicalMemory / (1024 * 1024))
        let totalRamMb = UInt32(min(UInt64(UInt32.max), ramMb64))

        if let eng = try? ReplaySessionEngine(spoolDirectoryURL: spoolDir, totalRamMb: totalRamMb) {
            let capturer = CoreGraphicsTileCapturer(scaleX100: 50, tileSize: 64, maxTilesPerFrame: 32)
            self.engine = eng
            self.tileCapturer = capturer
            self.extractor = UIKitViewExtractor(engine: eng, tileCapturer: capturer)
            self.windowTracker = UIKitWindowTracker(engine: eng)
            self.lifecycleMonitor = UIKitLifecycleMonitor(engine: eng)
        } else {
            self.engine = nil
            self.tileCapturer = nil
            self.extractor = nil
            self.windowTracker = nil
            self.lifecycleMonitor = nil
        }
    }

    public func startPlatformMonitors() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let engine = self.engine else { return }
            let screen = UIScreen.main
            let bounds = screen.bounds
            let osVer = "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)"
            let model = UIDevice.current.model
            let appVer = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
            let safeW: UInt16 = bounds.width.isFinite
                ? UInt16(max(1.0, min(Double(UInt16.max), Double(bounds.width.rounded()))))
                : 390
            let safeH: UInt16 = bounds.height.isFinite
                ? UInt16(max(1.0, min(Double(UInt16.max), Double(bounds.height.rounded()))))
                : 844
            let safeScale: UInt16 = screen.scale.isFinite
                ? UInt16(max(100.0, min(Double(UInt16.max), Double((screen.scale * 100.0).rounded()))))
                : 200
            engine.updateDeviceMetadata(
                osVersion: osVer,
                deviceModel: model,
                appVersion: appVer,
                viewportW: safeW,
                viewportH: safeH,
                densityX100: safeScale,
                orientation: .portrait
            )
            self.lifecycleMonitor?.start()
            self.windowTracker?.startObservingViewport()
            self.extractor?.start()
            self.extractor?.captureNow(force: true)
        }
    }

    public func stopPlatformMonitors() {
        DispatchQueue.main.async { [weak self] in
            self?.extractor?.stop()
            self?.windowTracker?.stop()
            self?.lifecycleMonitor?.stop()
            self?.tileCapturer?.reset()
        }
    }
}

#if canImport(React)
@objc(RatataReplayModule)
public final class RatataReplayModule: RCTEventEmitter, ReplayEventListener {
    private let listenerLock = NSLock()
    private var listenerCount: Int = 0
    private let runtime: RatataReplayRuntime

    public override init() {
        self.runtime = RatataReplayRuntime.shared
        super.init()
        self.runtime.engine?.eventListener = self
    }

    @objc public override static func requiresMainQueueSetup() -> Bool {
        return false
    }

    @objc public override func supportedEvents() -> [String]! {
        return RatataReactNativeBridgeAvailability.supportedEventNames
    }

    private static func safeNonNegativeInt(_ value: Double) -> Int {
        return ReplayDictHelper.safeNonNegativeInt(value)
    }

    private func emitToJS(name: String, body: [String: Any]) {
        listenerLock.lock()
        let hasListeners = listenerCount > 0
        listenerLock.unlock()
        guard hasListeners else { return }
        sendEvent(withName: name, body: body)
    }

    // MARK: - Locked 13-Method Bridge Contract v1

    @objc public func isAvailable() -> NSNumber {
        return NSNumber(value: runtime.engine?.isAvailable() ?? false)
    }

    @objc public func getStatus(
        _ resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        guard let engine = runtime.engine else {
            resolve([
                "available": false,
                "state": "unavailable",
                "active": false,
                "paused": false,
                "captureMode": "mobile_wireframe",
                "platform": "rn_ios",
                "circuitBreakerTripped": false,
                "consecutiveErrors": 0,
                "bufferedRecords": 0,
                "spooledChunks": 0,
                "spooledBytes": 0,
                "lowRamMode": false,
                "framesDropped": 0,
            ])
            return
        }
        resolve(engine.getStatus().toDictionary())
    }

    @objc public func startCapture(
        _ config: NSDictionary,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        guard let engine = runtime.engine else {
            resolve(false)
            return
        }
        let dict = (config as? [String: Any]) ?? [:]
        let parsed = NativeStartCaptureConfig.fromDictionary(dict)
        let started = engine.startCapture(parsed)
        if started {
            runtime.startPlatformMonitors()
        }
        resolve(started)
    }

    @objc public func stopCapture(
        _ isFinal: Bool,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        runtime.stopPlatformMonitors()
        let stopped = runtime.engine?.stopCapture(isFinal: isFinal) ?? false
        resolve(stopped)
    }

    @objc public func pauseCapture(
        _ reason: String,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        runtime.engine?.pauseCapture(reason: reason)
        resolve(nil)
    }

    @objc public func resumeCapture(
        _ resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        runtime.engine?.resumeCapture()
        resolve(nil)
    }

    @objc public func setSessionContext(
        _ ctx: NSDictionary,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let dict = (ctx as? [String: Any]) ?? [:]
        runtime.engine?.setSessionContext(NativeSessionContext.fromDictionary(dict))
        resolve(nil)
    }

    @objc public func setMaskRules(
        _ rules: NSDictionary,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let dict = (rules as? [String: Any]) ?? [:]
        let fallback = runtime.engine?.currentMaskPolicy ?? MaskPolicy()
        runtime.engine?.setMaskRules(NativeMaskRules.fromDictionary(dict, fallback: fallback))
        resolve(nil)
    }

    @objc public func flushChunks(
        _ isFinal: Bool,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let produced = runtime.engine?.flushChunks(isFinal: isFinal) ?? 0
        resolve(produced)
    }

    @objc public func drainSpool(
        _ maxChunks: Double,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let limit = Self.safeNonNegativeInt(maxChunks)
        let chunks = runtime.engine?.drainSpool(maxChunks: limit) ?? []
        resolve(chunks.map { $0.toDictionary() })
    }

    @objc public func ackSpoolChunk(
        _ chunkId: String,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let acked = runtime.engine?.ackSpoolChunk(chunkId) ?? false
        resolve(acked)
    }

    @objc public func recordNavigation(_ route: String, prevRoute: String, navType: String) {
        runtime.engine?.recordNavigation(route: route, prevRoute: prevRoute, navType: navType)
    }

    @objc public func recordCustomMarker(_ eventUuid: String, eventName: String) {
        runtime.engine?.recordCustomMarker(eventUuid: eventUuid, eventName: eventName)
    }

    @objc public override func addListener(_ eventName: String!) {
        listenerLock.lock()
        listenerCount += 1
        listenerLock.unlock()
        super.addListener(eventName)
    }

    @objc public override func removeListeners(_ count: Double) {
        let delta = Self.safeNonNegativeInt(count)
        listenerLock.lock()
        listenerCount = max(0, listenerCount - delta)
        listenerLock.unlock()
        super.removeListeners(count)
    }

    // MARK: - ReplayEventListener

    public func onReplayChunk(_ chunk: NativeSpooledChunk) {
        emitToJS(name: "onReplayChunk", body: chunk.toDictionary())
    }

    public func onReplayStatusChange(_ status: NativeReplayStatusSnapshot) {
        emitToJS(name: "onReplayStatusChange", body: status.toDictionary())
    }

    public func onReplayError(_ error: ReplayErrorPayload) {
        emitToJS(name: "onReplayError", body: error.toDictionary())
    }
}
#else
@objc(RatataReplayModule)
public final class RatataReplayModule: NSObject, ReplayEventListener {
    private let listenerLock = NSLock()
    private var listenerCount: Int = 0
    private let runtime: RatataReplayRuntime
    public var onEventDispatch: ((String, [String: Any]) -> Void)?

    public override init() {
        self.runtime = RatataReplayRuntime.shared
        super.init()
        self.runtime.engine?.eventListener = self
    }

    @objc public static func moduleName() -> String {
        return RatataReactNativeBridgeAvailability.canonicalModuleName
    }

    @objc public static func requiresMainQueueSetup() -> Bool {
        return false
    }

    @objc public func supportedEvents() -> [String] {
        return RatataReactNativeBridgeAvailability.supportedEventNames
    }

    private static func safeNonNegativeInt(_ value: Double) -> Int {
        return ReplayDictHelper.safeNonNegativeInt(value)
    }

    private func emitToJS(name: String, body: [String: Any]) {
        listenerLock.lock()
        let hasListeners = listenerCount > 0
        listenerLock.unlock()
        guard hasListeners else { return }
        onEventDispatch?(name, body)
    }

    @objc public func isAvailable() -> NSNumber {
        return NSNumber(value: runtime.engine?.isAvailable() ?? false)
    }

    @objc public func getStatus(
        _ resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        guard let engine = runtime.engine else {
            resolve([
                "available": false,
                "state": "unavailable",
                "active": false,
                "paused": false,
                "captureMode": "mobile_wireframe",
                "platform": "rn_ios",
                "circuitBreakerTripped": false,
                "consecutiveErrors": 0,
                "bufferedRecords": 0,
                "spooledChunks": 0,
                "spooledBytes": 0,
                "lowRamMode": false,
                "framesDropped": 0,
            ])
            return
        }
        resolve(engine.getStatus().toDictionary())
    }

    @objc public func startCapture(
        _ config: NSDictionary,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        guard let engine = runtime.engine else {
            resolve(false)
            return
        }
        let dict = (config as? [String: Any]) ?? [:]
        let parsed = NativeStartCaptureConfig.fromDictionary(dict)
        let started = engine.startCapture(parsed)
        if started {
            runtime.startPlatformMonitors()
        }
        resolve(started)
    }

    @objc public func stopCapture(
        _ isFinal: Bool,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        runtime.stopPlatformMonitors()
        let stopped = runtime.engine?.stopCapture(isFinal: isFinal) ?? false
        resolve(stopped)
    }

    @objc public func pauseCapture(
        _ reason: String,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        runtime.engine?.pauseCapture(reason: reason)
        resolve(nil)
    }

    @objc public func resumeCapture(
        _ resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        runtime.engine?.resumeCapture()
        resolve(nil)
    }

    @objc public func setSessionContext(
        _ ctx: NSDictionary,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let dict = (ctx as? [String: Any]) ?? [:]
        runtime.engine?.setSessionContext(NativeSessionContext.fromDictionary(dict))
        resolve(nil)
    }

    @objc public func setMaskRules(
        _ rules: NSDictionary,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let dict = (rules as? [String: Any]) ?? [:]
        let fallback = runtime.engine?.currentMaskPolicy ?? MaskPolicy()
        runtime.engine?.setMaskRules(NativeMaskRules.fromDictionary(dict, fallback: fallback))
        resolve(nil)
    }

    @objc public func flushChunks(
        _ isFinal: Bool,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let produced = runtime.engine?.flushChunks(isFinal: isFinal) ?? 0
        resolve(produced)
    }

    @objc public func drainSpool(
        _ maxChunks: Double,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let limit = Self.safeNonNegativeInt(maxChunks)
        let chunks = runtime.engine?.drainSpool(maxChunks: limit) ?? []
        resolve(chunks.map { $0.toDictionary() })
    }

    @objc public func ackSpoolChunk(
        _ chunkId: String,
        resolve: @escaping RatataPromiseResolveBlock,
        reject: @escaping RatataPromiseRejectBlock
    ) {
        let acked = runtime.engine?.ackSpoolChunk(chunkId) ?? false
        resolve(acked)
    }

    @objc public func recordNavigation(_ route: String, prevRoute: String, navType: String) {
        runtime.engine?.recordNavigation(route: route, prevRoute: prevRoute, navType: navType)
    }

    @objc public func recordCustomMarker(_ eventUuid: String, eventName: String) {
        runtime.engine?.recordCustomMarker(eventUuid: eventUuid, eventName: eventName)
    }

    @objc public func addListener(_ eventName: String) {
        listenerLock.lock()
        listenerCount += 1
        listenerLock.unlock()
    }

    @objc public func removeListeners(_ count: Double) {
        let delta = Self.safeNonNegativeInt(count)
        listenerLock.lock()
        listenerCount = max(0, listenerCount - delta)
        listenerLock.unlock()
    }

    public func onReplayChunk(_ chunk: NativeSpooledChunk) {
        emitToJS(name: "onReplayChunk", body: chunk.toDictionary())
    }

    public func onReplayStatusChange(_ status: NativeReplayStatusSnapshot) {
        emitToJS(name: "onReplayStatusChange", body: status.toDictionary())
    }

    public func onReplayError(_ error: ReplayErrorPayload) {
        emitToJS(name: "onReplayError", body: error.toDictionary())
    }
}
#endif
#endif
