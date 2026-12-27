import Foundation
import XCTest
@testable import RatataReplayCore

final class TouchTrackerTests: XCTestCase {
    func testTapLongPressAllFourSwipesThrottledMoveAndCancel() throws {
        let tracker = TouchTracker()

        // 1. Tap (< 500 ms, dist < 12 dp)
        let downTap = tracker.handle(ExtractedTouchData(touchId: 1, phase: .began, xDp: 100, yDp: 200, timestampMs: 1_000, targetNodeId: 7))
        XCTAssertEqual(downTap, [.touchEvent(phase: .down, pointerId: 0, xDp: 100, yDp: 200, swipe: nil, targetNodeId: 7)])
        let endTap = tracker.handle(ExtractedTouchData(touchId: 1, phase: .ended, xDp: 103, yDp: 202, timestampMs: 1_120, targetNodeId: 7))
        XCTAssertEqual(endTap, [.touchEvent(phase: .tap, pointerId: 0, xDp: 103, yDp: 202, swipe: nil, targetNodeId: 7)])

        // 2. Long Press (>= 500 ms, dist < 12 dp)
        _ = tracker.handle(ExtractedTouchData(touchId: 2, phase: .began, xDp: 50, yDp: 50, timestampMs: 2_000, targetNodeId: 9))
        let endLong = tracker.handle(ExtractedTouchData(touchId: 2, phase: .ended, xDp: 52, yDp: 51, timestampMs: 2_650, targetNodeId: 9))
        XCTAssertEqual(endLong, [.touchEvent(phase: .longPress, pointerId: 0, xDp: 52, yDp: 51, swipe: nil, targetNodeId: 9)])

        // 3. Throttled move (>= 50 ms)
        _ = tracker.handle(ExtractedTouchData(touchId: 3, phase: .began, xDp: 10, yDp: 10, timestampMs: 3_000, targetNodeId: 1))
        XCTAssertTrue(tracker.handle(ExtractedTouchData(touchId: 3, phase: .moved, xDp: 12, yDp: 10, timestampMs: 3_020, targetNodeId: 1)).isEmpty)
        let moveEmit = tracker.handle(ExtractedTouchData(touchId: 3, phase: .moved, xDp: 15, yDp: 10, timestampMs: 3_060, targetNodeId: 1))
        XCTAssertEqual(moveEmit, [.touchEvent(phase: .move, pointerId: 0, xDp: 15, yDp: 10, swipe: nil, targetNodeId: 1)])
        let cancelEmit = tracker.handle(ExtractedTouchData(touchId: 3, phase: .cancelled, xDp: 15, yDp: 10, timestampMs: 3_080, targetNodeId: 1))
        XCTAssertEqual(cancelEmit, [.touchEvent(phase: .cancel, pointerId: 0, xDp: 15, yDp: 10, swipe: nil, targetNodeId: 1)])

        // 4. All 4 swipe directions (up, down, left, right)
        let swipeCases: [(sx: Int32, sy: Int32, ex: Int32, ey: Int32, dir: SwipeDirection)] = [
            (100, 300, 100, 100, .up),
            (100, 100, 100, 300, .down),
            (300, 200, 100, 200, .left),
            (100, 200, 300, 200, .right),
        ]
        var recordedPayloads = [RecordPayload]()
        for (idx, sc) in swipeCases.enumerated() {
            let tid = UInt64(100 + idx)
            _ = tracker.handle(ExtractedTouchData(touchId: tid, phase: .began, xDp: sc.sx, yDp: sc.sy, timestampMs: UInt64(4_000 + idx * 100), targetNodeId: 5))
            let res = tracker.handle(ExtractedTouchData(touchId: tid, phase: .ended, xDp: sc.ex, yDp: sc.ey, timestampMs: UInt64(4_080 + idx * 100), targetNodeId: 5))
            XCTAssertEqual(res, [
                .touchEvent(
                    phase: .swipe,
                    pointerId: 0,
                    xDp: sc.sx,
                    yDp: sc.sy,
                    swipe: SwipeDetails(endXDp: sc.ex, endYDp: sc.ey, direction: sc.dir),
                    targetNodeId: 5
                ),
            ])
            recordedPayloads.append(contentsOf: res)
        }

        // Verify TouchEvent wire roundtrip carries zero text strings
        let chunk = RtrpChunk(
            header: RtrpChunkHeader(
                compression: .none,
                sessionId: "01941234-5678-7000-8000-000000000401",
                baseTsMs: 4_000,
                endTsMs: 5_000
            ),
            payload: .mobile(recordedPayloads.enumerated().map { RtrpRecord(deltaTsMs: UInt64($0.offset * 10), payload: $0.element) })
        )
        let wire = try RtrpCodec.encodeChunk(chunk)
        let decoded = try RtrpCodec.decodeChunk(wire)
        XCTAssertEqual(decoded, chunk)
    }

    func testPointerReuseOrphanedTouchesSafetyAndTtlEviction() {
        let tracker = TouchTracker(maxActivePointers: 16, orphanTimeoutMs: 10_000)

        // Start touch at touchId = 0x1000, omit .ended, then reuse 0x1000 on next .began
        let first = tracker.handle(ExtractedTouchData(touchId: 0x1000, phase: .began, xDp: 20, yDp: 30, timestampMs: 1_000, targetNodeId: 11))
        XCTAssertEqual(first.count, 1)
        XCTAssertEqual(tracker.activeCount, 1)

        let reused = tracker.handle(ExtractedTouchData(touchId: 0x1000, phase: .began, xDp: 80, yDp: 90, timestampMs: 2_000, targetNodeId: 12))
        XCTAssertEqual(reused.count, 2, "Pointer reuse must emit .cancel for orphan BEFORE new .down")
        XCTAssertEqual(reused[0], .touchEvent(phase: .cancel, pointerId: 0, xDp: 20, yDp: 30, swipe: nil, targetNodeId: 11))
        XCTAssertEqual(reused[1], .touchEvent(phase: .down, pointerId: 0, xDp: 80, yDp: 90, swipe: nil, targetNodeId: 12))
        XCTAssertEqual(tracker.orphanedTouches.count, 1)
        XCTAssertEqual(tracker.orphanedTouches[0].touchId, 0x1000)
        XCTAssertEqual(tracker.orphanedTouches[0].reason, .pointerReused)

        // TTL eviction (> 10_000 ms idle)
        XCTAssertTrue(tracker.evictOrphanedTouches(nowMs: 12_000).isEmpty, "Exactly 10_000 ms is not > orphanTimeoutMs")
        let evicted = tracker.evictOrphanedTouches(nowMs: 12_001)
        XCTAssertEqual(evicted, [.touchEvent(phase: .cancel, pointerId: 0, xDp: 80, yDp: 90, swipe: nil, targetNodeId: 12)])
        XCTAssertEqual(tracker.activeCount, 0)
        XCTAssertEqual(tracker.orphanedTouches.count, 2)
        XCTAssertEqual(tracker.orphanedTouches[1].reason, .ttlExpired)
    }

    func testExtremeInt32CoordinatesDoNotOverflowTrap() {
        let tracker = TouchTracker()

        // Int32.min -> Int32.max on both X and Y previously caused signed Int64 dx * dx + dy * dy SIGILL trap
        _ = tracker.handle(ExtractedTouchData(touchId: 0x2001, phase: .began, xDp: Int32.min, yDp: Int32.min, timestampMs: 1_000, targetNodeId: 1))
        let res1 = tracker.handle(ExtractedTouchData(touchId: 0x2001, phase: .ended, xDp: Int32.max, yDp: Int32.max, timestampMs: 1_100, targetNodeId: 1))
        XCTAssertEqual(res1, [
            .touchEvent(
                phase: .swipe,
                pointerId: 0,
                xDp: Int32.min,
                yDp: Int32.min,
                swipe: SwipeDetails(endXDp: Int32.max, endYDp: Int32.max, direction: .right),
                targetNodeId: 1
            ),
        ])

        // Reverse direction Int32.max -> Int32.min
        _ = tracker.handle(ExtractedTouchData(touchId: 0x2002, phase: .began, xDp: Int32.max, yDp: 0, timestampMs: 2_000, targetNodeId: 2))
        let res2 = tracker.handle(ExtractedTouchData(touchId: 0x2002, phase: .ended, xDp: Int32.min, yDp: 0, timestampMs: 2_050, targetNodeId: 2))
        XCTAssertEqual(res2, [
            .touchEvent(
                phase: .swipe,
                pointerId: 0,
                xDp: Int32.max,
                yDp: 0,
                swipe: SwipeDetails(endXDp: Int32.min, endYDp: 0, direction: .left),
                targetNodeId: 2
            ),
        ])
    }
}
