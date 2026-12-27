import Foundation
#if canImport(RatataReplayCore)
import RatataReplayCore
#endif

#if canImport(UIKit)
import UIKit

/// Monitors iOS foreground/background transitions, memory warnings, thermal state, and low-power mode.
/// Wraps background flushes in `beginBackgroundTask(withName: "com.ratata.replay.flush")` with guaranteed `endBackgroundTask`.
public final class UIKitLifecycleMonitor {
    public static let backgroundTaskName = "com.ratata.replay.flush"

    private weak var engine: ReplaySessionEngine?
    private var tokens: [NSObjectProtocol] = []
    private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    private let bgLock = NSLock()

    public init(engine: ReplaySessionEngine) {
        self.engine = engine
    }

    deinit {
        stop()
    }

    public func start() {
        stop()
        let center = NotificationCenter.default

        tokens.append(center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.handleDidEnterBackground()
        })

        tokens.append(center.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.engine?.onAppForegrounded()
        })

        tokens.append(center.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.engine?.onMemoryWarning()
        })

        tokens.append(center.addObserver(
            forName: ProcessInfo.thermalStateDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.syncThermalState()
        })

        tokens.append(center.addObserver(
            forName: NSNotification.Name.NSProcessInfoPowerStateDidChange,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.engine?.onLowPowerModeChanged(ProcessInfo.processInfo.isLowPowerModeEnabled)
        })

        syncThermalState()
        engine?.onLowPowerModeChanged(ProcessInfo.processInfo.isLowPowerModeEnabled)
    }

    public func stop() {
        let center = NotificationCenter.default
        for token in tokens {
            center.removeObserver(token)
        }
        tokens.removeAll()
        endBackgroundTaskIfNeeded()
    }

    private func handleDidEnterBackground() {
        guard let engine = engine else { return }

        var taskId: UIBackgroundTaskIdentifier = .invalid
        taskId = UIApplication.shared.beginBackgroundTask(withName: Self.backgroundTaskName) { [weak self] in
            self?.endBackgroundTaskIfNeeded(matching: taskId)
        }
        let capturedTaskId = taskId

        bgLock.lock()
        let previousId = backgroundTaskId
        backgroundTaskId = capturedTaskId
        bgLock.unlock()

        if previousId != .invalid {
            UIApplication.shared.endBackgroundTask(previousId)
        }

        engine.onAppBackgrounded { [weak self] in
            self?.endBackgroundTaskIfNeeded(matching: capturedTaskId)
        }
    }

    private func endBackgroundTaskIfNeeded(matching expectedId: UIBackgroundTaskIdentifier? = nil) {
        bgLock.lock()
        let idToEnd: UIBackgroundTaskIdentifier
        if let expectedId = expectedId {
            if expectedId != .invalid && backgroundTaskId == expectedId {
                idToEnd = backgroundTaskId
                backgroundTaskId = .invalid
            } else {
                idToEnd = .invalid
            }
        } else {
            idToEnd = backgroundTaskId
            backgroundTaskId = .invalid
        }
        bgLock.unlock()

        if idToEnd != .invalid {
            UIApplication.shared.endBackgroundTask(idToEnd)
        }
    }

    private func syncThermalState() {
        let level: ThermalLevel
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: level = .nominal
        case .fair: level = .fair
        case .serious: level = .serious
        case .critical: level = .critical
        @unknown default: level = .nominal
        }
        engine?.onThermalStateChanged(level)
    }
}
#endif
