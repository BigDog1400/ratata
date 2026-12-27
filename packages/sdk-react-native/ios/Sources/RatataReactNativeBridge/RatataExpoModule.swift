import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

#if canImport(ExpoModulesCore) && canImport(UIKit)
import ExpoModulesCore
import UIKit

/// Expo Modules API adapter (`Name("RatataReplay")`) exposing all 13 locked methods and 3 events,
/// delegating directly to the shared `RatataReplayRuntime` engine.
public final class RatataReplayExpoModule: Module, ReplayEventListener {
    private let runtime = RatataReplayRuntime.shared

    public func definition() -> ModuleDefinition {
        Name("RatataReplay")

        Events("onReplayChunk", "onReplayStatusChange", "onReplayError")

        OnStartObserving { [weak self] in
            guard let self = self else { return }
            self.runtime.engine?.eventListener = self
        }

        Function("isAvailable") { [weak self] () -> Bool in
            return self?.runtime.engine?.isAvailable() ?? false
        }

        AsyncFunction("getStatus") { [weak self] () -> [String: Any] in
            guard let engine = self?.runtime.engine else {
                return [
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
                ]
            }
            return engine.getStatus().toDictionary()
        }

        AsyncFunction("startCapture") { [weak self] (config: [String: Any]) -> Bool in
            guard let self = self, let engine = self.runtime.engine else { return false }
            engine.eventListener = self
            let started = engine.startCapture(NativeStartCaptureConfig.fromDictionary(config))
            if started {
                self.runtime.startPlatformMonitors()
            }
            return started
        }

        AsyncFunction("stopCapture") { [weak self] (isFinal: Bool) -> Bool in
            guard let self = self else { return false }
            self.runtime.stopPlatformMonitors()
            return self.runtime.engine?.stopCapture(isFinal: isFinal) ?? false
        }

        AsyncFunction("pauseCapture") { [weak self] (reason: String) in
            self?.runtime.engine?.pauseCapture(reason: reason)
        }

        AsyncFunction("resumeCapture") { [weak self] in
            self?.runtime.engine?.resumeCapture()
        }

        AsyncFunction("setSessionContext") { [weak self] (ctx: [String: Any]) in
            self?.runtime.engine?.setSessionContext(NativeSessionContext.fromDictionary(ctx))
        }

        AsyncFunction("setMaskRules") { [weak self] (rules: [String: Any]) in
            let fallback = self?.runtime.engine?.currentMaskPolicy ?? MaskPolicy()
            self?.runtime.engine?.setMaskRules(NativeMaskRules.fromDictionary(rules, fallback: fallback))
        }

        AsyncFunction("flushChunks") { [weak self] (isFinal: Bool) -> Int in
            return self?.runtime.engine?.flushChunks(isFinal: isFinal) ?? 0
        }

        AsyncFunction("drainSpool") { [weak self] (maxChunks: Int) -> [[String: Any]] in
            let chunks = self?.runtime.engine?.drainSpool(maxChunks: maxChunks) ?? []
            return chunks.map { $0.toDictionary() }
        }

        AsyncFunction("ackSpoolChunk") { [weak self] (chunkId: String) -> Bool in
            return self?.runtime.engine?.ackSpoolChunk(chunkId) ?? false
        }

        Function("recordNavigation") { [weak self] (route: String, prevRoute: String, navType: String) in
            self?.runtime.engine?.recordNavigation(route: route, prevRoute: prevRoute, navType: navType)
        }

        Function("recordCustomMarker") { [weak self] (eventUuid: String, eventName: String) in
            self?.runtime.engine?.recordCustomMarker(eventUuid: eventUuid, eventName: eventName)
        }
    }

    public func onReplayChunk(_ chunk: NativeSpooledChunk) {
        sendEvent("onReplayChunk", chunk.toDictionary())
    }

    public func onReplayStatusChange(_ status: NativeReplayStatusSnapshot) {
        sendEvent("onReplayStatusChange", status.toDictionary())
    }

    public func onReplayError(_ error: ReplayErrorPayload) {
        sendEvent("onReplayError", error.toDictionary())
    }
}
#endif
