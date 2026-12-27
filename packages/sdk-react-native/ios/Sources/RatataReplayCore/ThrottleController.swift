import Foundation

public enum ThermalLevel: Int, Equatable, Hashable, Sendable {
    case nominal = 0
    case fair = 1
    case serious = 2
    case critical = 3
}

public struct ThrottleProfile: Equatable, Sendable {
    public let minIntervalMs: UInt64
    public let maxNodes: Int
    public let maxDepth: Int
    public let walkBudgetNs: UInt64
    public let maxChunkUncompressedBytes: Int
    public let isDegraded: Bool
    public let isPaused: Bool

    public init(
        minIntervalMs: UInt64,
        maxNodes: Int,
        maxDepth: Int,
        walkBudgetNs: UInt64,
        maxChunkUncompressedBytes: Int,
        isDegraded: Bool,
        isPaused: Bool
    ) {
        self.minIntervalMs = minIntervalMs
        self.maxNodes = maxNodes
        self.maxDepth = maxDepth
        self.walkBudgetNs = walkBudgetNs
        self.maxChunkUncompressedBytes = maxChunkUncompressedBytes
        self.isDegraded = isDegraded
        self.isPaused = isPaused
    }
}

/// Adaptive capture throttle controller protecting UI responsiveness, battery, and RAM budget.
/// - Normal: `250 ms` cadence, `512` nodes, `32` depth, `4 ms` walk budget, `131_072 B` chunk cap.
/// - Degraded (memory warning, thermal `.serious`, low-power mode, or `< 2048 MB` RAM):
///   `1000 ms` cadence, `256` nodes, `16` depth, `4 ms` walk budget, `32_768 B` chunk cap.
/// - Thermal `.critical`: pauses capture (`isPaused = true`).
public final class ThrottleController {
    public static let lowRamThresholdMb: UInt32 = 2_048

    private let normalIntervalMs: UInt64
    private let normalMaxNodes: Int
    private let normalMaxDepth: Int
    private let walkBudgetNs: UInt64

    public private(set) var totalRamMb: UInt32
    public private(set) var lowMemoryWarningActive: Bool = false
    public private(set) var lowPowerModeEnabled: Bool = false
    public private(set) var thermalLevel: ThermalLevel = .nominal
    private var lastCaptureTsMs: UInt64? = nil

    public init(
        totalRamMb: UInt32 = 4_096,
        normalIntervalMs: UInt64 = 250,
        normalMaxNodes: Int = 512,
        normalMaxDepth: Int = 32,
        walkBudgetMs: Int = 4
    ) {
        self.totalRamMb = totalRamMb
        self.normalIntervalMs = max(50, normalIntervalMs)
        self.normalMaxNodes = max(16, min(normalMaxNodes, RtrpConstants.maxNodesPerWindow))
        self.normalMaxDepth = max(4, normalMaxDepth)
        let (ns, overflow) = UInt64(max(1, walkBudgetMs)).multipliedReportingOverflow(by: 1_000_000)
        self.walkBudgetNs = overflow ? UInt64.max : ns
    }

    public var isLowRamDevice: Bool {
        return totalRamMb < Self.lowRamThresholdMb
    }

    public var isDegraded: Bool {
        return isLowRamDevice || lowMemoryWarningActive || lowPowerModeEnabled || thermalLevel == .serious || thermalLevel == .critical
    }

    public var isPausedByThermal: Bool {
        return thermalLevel == .critical
    }

    public var currentProfile: ThrottleProfile {
        if thermalLevel == .critical {
            return ThrottleProfile(
                minIntervalMs: max(1_000, normalIntervalMs),
                maxNodes: min(256, normalMaxNodes),
                maxDepth: min(16, normalMaxDepth),
                walkBudgetNs: walkBudgetNs,
                maxChunkUncompressedBytes: 32_768,
                isDegraded: true,
                isPaused: true
            )
        }
        if isDegraded {
            return ThrottleProfile(
                minIntervalMs: max(1_000, normalIntervalMs),
                maxNodes: min(256, normalMaxNodes),
                maxDepth: min(16, normalMaxDepth),
                walkBudgetNs: walkBudgetNs,
                maxChunkUncompressedBytes: 32_768,
                isDegraded: true,
                isPaused: false
            )
        }
        return ThrottleProfile(
            minIntervalMs: normalIntervalMs,
            maxNodes: normalMaxNodes,
            maxDepth: normalMaxDepth,
            walkBudgetNs: walkBudgetNs,
            maxChunkUncompressedBytes: 131_072,
            isDegraded: false,
            isPaused: false
        )
    }

    public var wireDeviceFlags: UInt8 {
        var flags: UInt8 = 0
        if isLowRamDevice || lowMemoryWarningActive { flags |= RtrpConstants.deviceFlagLowRam }
        if lowPowerModeEnabled { flags |= RtrpConstants.deviceFlagPowerSave }
        if thermalLevel == .serious || thermalLevel == .critical { flags |= RtrpConstants.deviceFlagThermalThrottled }
        return flags
    }

    /// Returns `true` if a new frame capture is permitted at `nowMs`.
    public func shouldCapture(nowMs: UInt64) -> Bool {
        let profile = currentProfile
        if profile.isPaused {
            return false
        }
        guard let last = lastCaptureTsMs else {
            return true
        }
        if nowMs < last {
            return true
        }
        return (nowMs - last) >= profile.minIntervalMs
    }

    public func markCaptured(nowMs: UInt64) {
        lastCaptureTsMs = nowMs
    }

    public func onMemoryWarning() -> LifecycleState {
        lowMemoryWarningActive = true
        return .lowMemoryThrottle
    }

    public func clearMemoryWarning() {
        lowMemoryWarningActive = false
    }

    public func setLowPowerMode(_ enabled: Bool) -> LifecycleState? {
        let changed = (lowPowerModeEnabled != enabled)
        lowPowerModeEnabled = enabled
        return (changed && enabled) ? .lowBatteryThrottle : nil
    }

    public func setThermalLevel(_ level: ThermalLevel) -> LifecycleState? {
        let prev = thermalLevel
        thermalLevel = level
        if level == .critical && prev != .critical {
            return .paused
        }
        if prev == .critical && level != .critical {
            return .resumed
        }
        if level == .serious && prev != .serious {
            return .lowBatteryThrottle
        }
        return nil
    }

    public func resetCaptureClock() {
        lastCaptureTsMs = nil
    }
}
