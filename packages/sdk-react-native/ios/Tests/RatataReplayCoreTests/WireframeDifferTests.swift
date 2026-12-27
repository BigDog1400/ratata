import Foundation
import XCTest
@testable import RatataReplayCore

final class WireframeDifferTests: XCTestCase {
    func testKeyframeMinimalDeltaAndClearingOptionalFlagsRoundtrip() throws {
        let differ = WireframeDiffer(periodicKeyframeIntervalMs: 60_000)

        let n1 = WireframeNode(
            nodeId: 1, parentId: 0, kind: .container, visible: true, x: 0, y: 0, w: 390, h: 844,
            bgRgba: 0xFFFF_FFFF
        )
        let n2 = WireframeNode(
            nodeId: 2, parentId: 1, kind: .text, visible: true, clickable: true, x: 16, y: 40, w: 200, h: 24,
            bgRgba: 0xEEEE_EEFF,
            fgRgba: 0x1111_11FF,
            border: NodeBorder(rgba: 0x3333_33FF, widthDp: 1),
            radiusDp: 8,
            opacity: 200,
            text: NodeText(textSid: 1, fontSp: 16, style: 4),
            scroll: NodeScroll(x: 0, y: -120)
        )
        let n3 = WireframeNode(
            nodeId: 3, parentId: 1, kind: .button, visible: true, clickable: true, x: 16, y: 100, w: 120, h: 44
        )
        let n4 = WireframeNode(
            nodeId: 4, parentId: 1, kind: .container, visible: true, x: 16, y: 160, w: 120, h: 44
        )
        let n5 = WireframeNode(
            nodeId: 5, parentId: 1, kind: .container, visible: true, x: 16, y: 220, w: 120, h: 44
        )
        let win1 = WindowSnapshot(winId: 1, winFlags: RtrpConstants.winFlagFocused, x: 0, y: 0, w: 390, h: 844, nodes: [n1, n2, n3, n4, n5])

        // Frame 1 -> Keyframe
        let (kfRecords, isKf1) = differ.diff(windows: [win1], timestampMs: 1_000, deltaTsMs: 0)
        XCTAssertTrue(isKf1)
        XCTAssertEqual(kfRecords.count, 1)

        // Frame 2 identical -> zero records emitted
        let (noopRecords, isKfNoop) = differ.diff(windows: [win1], timestampMs: 1_250, deltaTsMs: 250)
        XCTAssertFalse(isKfNoop)
        XCTAssertTrue(noopRecords.isEmpty)

        // Frame 3: remove n3, add n6, update n2 clearing bgRgba/border/radiusDp/opacity/scroll while updating pos & text!
        var n2Updated = n2
        n2Updated.x = 24
        n2Updated.y = 48
        n2Updated.bgRgba = nil
        n2Updated.border = nil
        n2Updated.radiusDp = nil
        n2Updated.opacity = nil
        n2Updated.scroll = nil
        n2Updated.text = NodeText(textSid: 2, fontSp: 18, style: 0)

        let n6Added = WireframeNode(
            nodeId: 6, parentId: 1, kind: .icon, visible: true, x: 300, y: 48, w: 24, h: 24
        )
        let win1Frame3 = WindowSnapshot(
            winId: 1, winFlags: RtrpConstants.winFlagFocused, x: 0, y: 0, w: 390, h: 844,
            nodes: [n1, n2Updated, n4, n5, n6Added]
        )

        let (deltaRecords, isKf3) = differ.diff(windows: [win1Frame3], timestampMs: 1_500, deltaTsMs: 500)
        XCTAssertFalse(isKf3)
        XCTAssertEqual(deltaRecords.count, 1)

        if case .deltaFrame(let winId, let removedIds, let addedNodes, let updatedNodes) = deltaRecords[0].payload {
            XCTAssertEqual(winId, 1)
            XCTAssertEqual(removedIds, [3])
            XCTAssertEqual(addedNodes, [n6Added])
            XCTAssertEqual(updatedNodes.count, 1)
            let upd = updatedNodes[0]
            XCTAssertEqual(upd.nodeId, 2)
            XCTAssertNotNil(upd.flags, "Clearing optional fields must set CHG_FLAGS")
            XCTAssertEqual(upd.pos, NodePos(x: 24, y: 48))
            XCTAssertNil(upd.bgRgba)
            XCTAssertNil(upd.border)
            XCTAssertNil(upd.scroll)
            XCTAssertEqual(upd.text, NodeText(textSid: 2, fontSp: 18, style: 0))
            try upd.validateConsistency()
        } else {
            XCTFail("Expected DeltaFrame")
        }

        // Encode -> Decode via RTRP wire codec -> Reconstruct and assert EXACT equality with win1Frame3!
        let chunk = RtrpChunk(
            header: RtrpChunkHeader(
                compression: .deflateRaw,
                captureMode: .mobileWireframe,
                hasFullSnapshot: true,
                sessionId: "01941234-5678-7000-8000-000000000101",
                baseTsMs: 1_000,
                endTsMs: 1_500
            ),
            payload: .mobile(kfRecords + deltaRecords)
        )
        let wire = try RtrpCodec.encodeChunk(chunk)
        let decoded = try RtrpCodec.decodeChunk(wire)
        guard case .mobile(let decodedRecords) = decoded.payload else {
            return XCTFail("Expected mobile payload")
        }

        var state = [UInt32: WindowSnapshot]()
        for rec in decodedRecords {
            WireframeDiffer.apply(payload: rec.payload, to: &state)
        }
        XCTAssertEqual(state[1]?.nodes, win1Frame3.nodes.sorted { $0.nodeId < $1.nodeId })
    }

    func testSecureWindowAlwaysEmitsZeroNodes() throws {
        let differ = WireframeDiffer()
        let leakAttemptNode = WireframeNode(
            nodeId: 1, parentId: 0, kind: .text, visible: true, x: 0, y: 0, w: 100, h: 20,
            text: NodeText(textSid: 1, fontSp: 14, style: 0)
        )
        let secureWin = WindowSnapshot(
            winId: 9,
            winFlags: RtrpConstants.winFlagSecure,
            w: 390,
            h: 844,
            nodes: [leakAttemptNode]
        )

        let (records, isKf) = differ.diff(windows: [secureWin], timestampMs: 1_000, deltaTsMs: 0)
        XCTAssertTrue(isKf)
        guard case .keyframe(let wins) = records.first?.payload else {
            return XCTFail("Expected Keyframe")
        }
        XCTAssertEqual(wins.count, 1)
        XCTAssertEqual(wins[0].winFlags & RtrpConstants.winFlagSecure, RtrpConstants.winFlagSecure)
        XCTAssertTrue(wins[0].nodes.isEmpty, "WIN_FLAG_SECURE window must emit zero nodes")

        // Must encode cleanly without throwing privacy_violation
        let chunk = RtrpChunk(
            header: RtrpChunkHeader(
                compression: .none,
                sessionId: "01941234-5678-7000-8000-000000000102",
                baseTsMs: 1_000,
                endTsMs: 1_000
            ),
            payload: .mobile(records)
        )
        let wire = try RtrpCodec.encodeChunk(chunk)
        let decoded = try RtrpCodec.decodeChunk(wire)
        XCTAssertEqual(decoded.payload, chunk.payload)
    }

    func testCrossChunkResolvedStringTrackingPreventsSidAliasing() throws {
        let differ = WireframeDiffer(periodicKeyframeIntervalMs: 60_000)
        let st = StringTableBuilder()

        // Chunk 1: intern "Step 1" -> sid = 1
        let sid1 = st.intern("Step 1")
        XCTAssertEqual(sid1, 1)
        let win1 = WindowSnapshot(
            winId: 1,
            winFlags: RtrpConstants.winFlagFocused,
            w: 390,
            h: 844,
            nodes: [
                WireframeNode(nodeId: 1, parentId: 0, kind: .container, x: 0, y: 0, w: 390, h: 844),
                WireframeNode(nodeId: 2, parentId: 1, kind: .text, x: 10, y: 20, w: 120, h: 24, text: NodeText(textSid: sid1, fontSp: 14, style: 0)),
                WireframeNode(nodeId: 3, parentId: 1, kind: .container, x: 10, y: 50, w: 120, h: 24),
                WireframeNode(nodeId: 4, parentId: 1, kind: .container, x: 10, y: 80, w: 120, h: 24),
            ]
        )
        let (_, isKf1) = differ.diff(windows: [win1], timestampMs: 1_000, deltaTsMs: 0, resolveSid: { st.resolve($0) })
        XCTAssertTrue(isKf1)

        // Reset chunk-local string table WITHOUT resetting differ: intern "Step 2" -> ALSO sid = 1!
        st.reset()
        let sid2 = st.intern("Step 2")
        XCTAssertEqual(sid2, 1)
        let win2 = WindowSnapshot(
            winId: 1,
            winFlags: RtrpConstants.winFlagFocused,
            w: 390,
            h: 844,
            nodes: [
                WireframeNode(nodeId: 1, parentId: 0, kind: .container, x: 0, y: 0, w: 390, h: 844),
                WireframeNode(nodeId: 2, parentId: 1, kind: .text, x: 10, y: 20, w: 120, h: 24, text: NodeText(textSid: sid2, fontSp: 14, style: 0)),
                WireframeNode(nodeId: 3, parentId: 1, kind: .container, x: 10, y: 50, w: 120, h: 24),
                WireframeNode(nodeId: 4, parentId: 1, kind: .container, x: 10, y: 80, w: 120, h: 24),
            ]
        )
        let (deltaRecords, isKf2) = differ.diff(windows: [win2], timestampMs: 1_500, deltaTsMs: 500, resolveSid: { st.resolve($0) })
        XCTAssertFalse(isKf2)
        XCTAssertEqual(deltaRecords.count, 1, "Must emit DeltaFrame when resolved text changed despite identical chunk-local sid == 1")
        if case .deltaFrame(_, _, _, let updatedNodes) = deltaRecords[0].payload {
            XCTAssertEqual(updatedNodes.count, 1)
            XCTAssertEqual(updatedNodes[0].nodeId, 2)
            XCTAssertEqual(updatedNodes[0].text, NodeText(textSid: 1, fontSp: 14, style: 0))
        } else {
            XCTFail("Expected DeltaFrame")
        }
    }
}
