import Foundation

public enum RawTouchPhase: Equatable, Hashable, Sendable {
    case began
    case moved
    case ended
    case cancelled
}

/// Pure value struct extracted from UIKit touches — ZERO UITouch retention and ZERO view text.
public struct ExtractedTouchData: Equatable, Hashable, Sendable {
    public let touchId: UInt64
    public let phase: RawTouchPhase
    public let xDp: Int32
    public let yDp: Int32
    public let timestampMs: UInt64
    public let targetNodeId: UInt32

    public init(
        touchId: UInt64,
        phase: RawTouchPhase,
        xDp: Int32,
        yDp: Int32,
        timestampMs: UInt64,
        targetNodeId: UInt32 = 0
    ) {
        self.touchId = touchId
        self.phase = phase
        self.xDp = xDp
        self.yDp = yDp
        self.timestampMs = timestampMs
        self.targetNodeId = targetNodeId
    }
}

public enum OrphanTouchReason: String, Equatable, Hashable, Sendable {
    case pointerReused = "pointer_reused"
    case ttlExpired = "ttl_expired"
    case capacityEvicted = "capacity_evicted"
}

public struct OrphanedTouchRecord: Equatable, Hashable, Sendable {
    public let touchId: UInt64
    public let pointerId: UInt8
    public let lastXDp: Int32
    public let lastYDp: Int32
    public let startedAtMs: UInt64
    public let evictedAtMs: UInt64
    public let reason: OrphanTouchReason
}

/// Bounded pure-Swift touch gesture synthesizer with `ObjectIdentifier` pointer-reuse `orphanedTouches` safety
/// and TTL eviction. Never retains UIKit touch objects and never captures view text.
public final class TouchTracker {
    private struct ActiveTouch {
        let touchId: UInt64
        let pointerId: UInt8
        let startXDp: Int32
        let startYDp: Int32
        var lastXDp: Int32
        var lastYDp: Int32
        let startTsMs: UInt64
        var lastSeenMs: UInt64
        var lastMoveEmitMs: UInt64
        var targetNodeId: UInt32
    }

    public let maxActivePointers: Int
    public let orphanTimeoutMs: UInt64
    public let moveThrottleMs: UInt64
    public let longPressThresholdMs: UInt64
    public let tapMaxDistanceDp: Int32
    public let swipeMinDistanceDp: Int32

    private var active: [UInt64: ActiveTouch] = [:]
    private var usedPointerIds = Set<UInt8>()
    public private(set) var orphanedTouches: [OrphanedTouchRecord] = []

    public init(
        maxActivePointers: Int = 16,
        orphanTimeoutMs: UInt64 = 10_000,
        moveThrottleMs: UInt64 = 50,
        longPressThresholdMs: UInt64 = 500,
        tapMaxDistanceDp: Int32 = 12,
        swipeMinDistanceDp: Int32 = 24
    ) {
        self.maxActivePointers = max(1, min(maxActivePointers, 255))
        self.orphanTimeoutMs = orphanTimeoutMs
        self.moveThrottleMs = moveThrottleMs
        self.longPressThresholdMs = longPressThresholdMs
        self.tapMaxDistanceDp = tapMaxDistanceDp
        self.swipeMinDistanceDp = swipeMinDistanceDp
    }

    public var activeCount: Int {
        return active.count
    }

    private func allocatePointerId() -> UInt8 {
        for slot in 0..<maxActivePointers {
            let pid = UInt8(slot)
            if !usedPointerIds.contains(pid) {
                usedPointerIds.insert(pid)
                return pid
            }
        }
        return 0
    }

    private func releasePointer(_ entry: ActiveTouch) {
        active.removeValue(forKey: entry.touchId)
        usedPointerIds.remove(entry.pointerId)
    }

    private func recordOrphan(_ entry: ActiveTouch, nowMs: UInt64, reason: OrphanTouchReason) -> RecordPayload {
        releasePointer(entry)
        orphanedTouches.append(OrphanedTouchRecord(
            touchId: entry.touchId,
            pointerId: entry.pointerId,
            lastXDp: entry.lastXDp,
            lastYDp: entry.lastYDp,
            startedAtMs: entry.startTsMs,
            evictedAtMs: nowMs,
            reason: reason
        ))
        return .touchEvent(
            phase: .cancel,
            pointerId: entry.pointerId,
            xDp: entry.lastXDp,
            yDp: entry.lastYDp,
            swipe: nil,
            targetNodeId: entry.targetNodeId
        )
    }

    /// Processes an extracted touch sample and returns zero or more synthesized RTRP `TouchEvent` payloads.
    public func handle(_ data: ExtractedTouchData) -> [RecordPayload] {
        var emitted = [RecordPayload]()

        switch data.phase {
        case .began:
            // Pointer-reuse safety: if UIKit recycled a UITouch address without delivering .ended/.cancelled,
            // close the orphaned touch with .cancel FIRST before recording the new gesture.
            if let existing = active[data.touchId] {
                emitted.append(recordOrphan(existing, nowMs: data.timestampMs, reason: .pointerReused))
            }

            if active.count >= maxActivePointers,
               let oldest = active.values.min(by: { $0.lastSeenMs < $1.lastSeenMs }) {
                emitted.append(recordOrphan(oldest, nowMs: data.timestampMs, reason: .capacityEvicted))
            }

            let pid = allocatePointerId()
            let entry = ActiveTouch(
                touchId: data.touchId,
                pointerId: pid,
                startXDp: data.xDp,
                startYDp: data.yDp,
                lastXDp: data.xDp,
                lastYDp: data.yDp,
                startTsMs: data.timestampMs,
                lastSeenMs: data.timestampMs,
                lastMoveEmitMs: data.timestampMs,
                targetNodeId: data.targetNodeId
            )
            active[data.touchId] = entry
            emitted.append(.touchEvent(
                phase: .down,
                pointerId: pid,
                xDp: data.xDp,
                yDp: data.yDp,
                swipe: nil,
                targetNodeId: data.targetNodeId
            ))

        case .moved:
            guard var entry = active[data.touchId] else { return [] }
            entry.lastXDp = data.xDp
            entry.lastYDp = data.yDp
            entry.lastSeenMs = data.timestampMs
            if data.targetNodeId != 0 {
                entry.targetNodeId = data.targetNodeId
            }
            let elapsed = data.timestampMs >= entry.lastMoveEmitMs
                ? (data.timestampMs - entry.lastMoveEmitMs)
                : 0
            if elapsed >= moveThrottleMs {
                entry.lastMoveEmitMs = data.timestampMs
                emitted.append(.touchEvent(
                    phase: .move,
                    pointerId: entry.pointerId,
                    xDp: data.xDp,
                    yDp: data.yDp,
                    swipe: nil,
                    targetNodeId: entry.targetNodeId
                ))
            }
            active[data.touchId] = entry

        case .ended:
            guard let entry = active[data.touchId] else { return [] }
            releasePointer(entry)
            let dx = Int64(data.xDp) - Int64(entry.startXDp)
            let dy = Int64(data.yDp) - Int64(entry.startYDp)
            let absDx = dx.magnitude
            let absDy = dy.magnitude
            let (dxSq, dxOv) = absDx.multipliedReportingOverflow(by: absDx)
            let (dySq, dyOv) = absDy.multipliedReportingOverflow(by: absDy)
            let distSq: UInt64
            if dxOv || dyOv {
                distSq = UInt64.max
            } else {
                let (sum, sumOv) = dxSq.addingReportingOverflow(dySq)
                distSq = sumOv ? UInt64.max : sum
            }
            let swipeMag = UInt64(max(0, Int64(swipeMinDistanceDp)))
            let tapMag = UInt64(max(0, Int64(tapMaxDistanceDp)))
            let (swipeSq, swipeOv) = swipeMag.multipliedReportingOverflow(by: swipeMag)
            let swipeThresh = swipeOv ? UInt64.max : swipeSq
            let (tapSq, tapOv) = tapMag.multipliedReportingOverflow(by: tapMag)
            let tapThresh = tapOv ? UInt64.max : tapSq
            let dt = data.timestampMs >= entry.startTsMs ? (data.timestampMs - entry.startTsMs) : 0
            let target = data.targetNodeId != 0 ? data.targetNodeId : entry.targetNodeId

            if distSq >= swipeThresh {
                let dir: SwipeDirection
                if absDx >= absDy {
                    dir = dx >= 0 ? .right : .left
                } else {
                    dir = dy >= 0 ? .down : .up
                }
                emitted.append(.touchEvent(
                    phase: .swipe,
                    pointerId: entry.pointerId,
                    xDp: entry.startXDp,
                    yDp: entry.startYDp,
                    swipe: SwipeDetails(endXDp: data.xDp, endYDp: data.yDp, direction: dir),
                    targetNodeId: target
                ))
            } else if distSq < tapThresh {
                let phase: TouchPhase = dt >= longPressThresholdMs ? .longPress : .tap
                emitted.append(.touchEvent(
                    phase: phase,
                    pointerId: entry.pointerId,
                    xDp: data.xDp,
                    yDp: data.yDp,
                    swipe: nil,
                    targetNodeId: target
                ))
            } else {
                emitted.append(.touchEvent(
                    phase: .up,
                    pointerId: entry.pointerId,
                    xDp: data.xDp,
                    yDp: data.yDp,
                    swipe: nil,
                    targetNodeId: target
                ))
            }

        case .cancelled:
            guard let entry = active[data.touchId] else { return [] }
            releasePointer(entry)
            let target = data.targetNodeId != 0 ? data.targetNodeId : entry.targetNodeId
            emitted.append(.touchEvent(
                phase: .cancel,
                pointerId: entry.pointerId,
                xDp: data.xDp,
                yDp: data.yDp,
                swipe: nil,
                targetNodeId: target
            ))
        }

        return emitted
    }

    /// Sweeps any active pointer idle longer than `orphanTimeoutMs` (> 10,000 ms), emitting `.cancel` events.
    public func evictOrphanedTouches(nowMs: UInt64) -> [RecordPayload] {
        let expired = active.values
            .filter { nowMs > $0.lastSeenMs && (nowMs - $0.lastSeenMs) > orphanTimeoutMs }
            .sorted { $0.lastSeenMs < $1.lastSeenMs }
        var emitted = [RecordPayload]()
        for entry in expired {
            emitted.append(recordOrphan(entry, nowMs: nowMs, reason: .ttlExpired))
        }
        return emitted
    }

    public func reset() {
        active.removeAll()
        usedPointerIds.removeAll()
        orphanedTouches.removeAll()
    }
}
