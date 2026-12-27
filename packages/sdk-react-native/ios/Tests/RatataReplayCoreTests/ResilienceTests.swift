import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import RatataReplayCore

private final class RecordingListener: ReplayEventListener {
    var chunks: [NativeSpooledChunk] = []
    var statuses: [NativeReplayStatusSnapshot] = []
    var errors: [ReplayErrorPayload] = []

    func onReplayChunk(_ chunk: NativeSpooledChunk) { chunks.append(chunk) }
    func onReplayStatusChange(_ status: NativeReplayStatusSnapshot) { statuses.append(status) }
    func onReplayError(_ error: ReplayErrorPayload) { errors.append(error) }
}

final class ResilienceTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("ratata_resilience_test_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func testCircuitBreakerTripsOn5thConsecutiveErrorAndResetsOnSuccessOrNewSession() {
        let cb = CircuitBreaker(maxConsecutiveErrors: 5)
        for i in 1...4 {
            XCTAssertFalse(cb.recordFailure(), "Must not trip on failure \(i)")
        }
        cb.recordSuccess()
        XCTAssertEqual(cb.consecutiveErrors, 0)
        XCTAssertFalse(cb.isTripped)

        for _ in 1...4 {
            XCTAssertFalse(cb.recordFailure())
        }
        XCTAssertTrue(cb.recordFailure(), "Must trip on 5th consecutive error")
        XCTAssertTrue(cb.isTripped)
        XCTAssertEqual(cb.consecutiveErrors, 5)

        cb.resetForNewSession()
        XCTAssertFalse(cb.isTripped)
        XCTAssertEqual(cb.consecutiveErrors, 0)
    }

    func testThrottleControllerNormalDegradedAndCriticalThermalTransitions() {
        // Normal device (4 GB RAM)
        let tc = ThrottleController(totalRamMb: 4_096)
        XCTAssertEqual(tc.currentProfile.minIntervalMs, 250)
        XCTAssertEqual(tc.currentProfile.maxNodes, 512)
        XCTAssertEqual(tc.currentProfile.maxDepth, 32)
        XCTAssertEqual(tc.currentProfile.walkBudgetNs, 4_000_000)
        XCTAssertEqual(tc.currentProfile.maxChunkUncompressedBytes, 131_072)
        XCTAssertFalse(tc.currentProfile.isDegraded)
        XCTAssertFalse(tc.currentProfile.isPaused)

        // Cadence enforcement
        XCTAssertTrue(tc.shouldCapture(nowMs: 1_000))
        tc.markCaptured(nowMs: 1_000)
        XCTAssertFalse(tc.shouldCapture(nowMs: 1_249))
        XCTAssertTrue(tc.shouldCapture(nowMs: 1_250))

        // Memory warning -> degraded profile
        XCTAssertEqual(tc.onMemoryWarning(), .lowMemoryThrottle)
        XCTAssertEqual(tc.currentProfile.minIntervalMs, 1_000)
        XCTAssertEqual(tc.currentProfile.maxNodes, 256)
        XCTAssertEqual(tc.currentProfile.maxDepth, 16)
        XCTAssertEqual(tc.currentProfile.maxChunkUncompressedBytes, 32_768)
        XCTAssertTrue(tc.currentProfile.isDegraded)
        tc.clearMemoryWarning()

        // Low-power mode -> degraded profile
        XCTAssertEqual(tc.setLowPowerMode(true), .lowBatteryThrottle)
        XCTAssertTrue(tc.currentProfile.isDegraded)
        _ = tc.setLowPowerMode(false)
        XCTAssertFalse(tc.currentProfile.isDegraded)

        // Thermal .serious -> degraded; Thermal .critical -> paused
        XCTAssertEqual(tc.setThermalLevel(.serious), .lowBatteryThrottle)
        XCTAssertTrue(tc.currentProfile.isDegraded)
        XCTAssertFalse(tc.currentProfile.isPaused)

        XCTAssertEqual(tc.setThermalLevel(.critical), .paused)
        XCTAssertTrue(tc.currentProfile.isPaused)
        XCTAssertFalse(tc.shouldCapture(nowMs: 99_999))

        XCTAssertEqual(tc.setThermalLevel(.nominal), .resumed)
        XCTAssertFalse(tc.currentProfile.isPaused)
        XCTAssertFalse(tc.currentProfile.isDegraded)

        // Low-RAM device (< 2048 MB) starts degraded automatically
        let lowRam = ThrottleController(totalRamMb: 1_536)
        XCTAssertTrue(lowRam.isLowRamDevice)
        XCTAssertTrue(lowRam.currentProfile.isDegraded)
        XCTAssertEqual(lowRam.currentProfile.maxNodes, 256)
    }

    func testLocked13MethodBridgeContractAndSessionSwitchAutoSeal() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        var nowMs: UInt64 = 1_766_289_600_000
        let engine = try ReplaySessionEngine(spoolDirectoryURL: dir, totalRamMb: 4_096, clock: { nowMs })
        let listener = RecordingListener()
        engine.eventListener = listener

        // 1. isAvailable()
        XCTAssertTrue(engine.isAvailable())

        // 2. getStatus() idle snapshot keys match SCOPE.md §2
        let idleDict = engine.getStatus().toDictionary()
        let requiredStatusKeys = [
            "available", "state", "active", "paused", "sessionId", "windowId",
            "captureMode", "platform", "circuitBreakerTripped", "consecutiveErrors",
            "bufferedRecords", "spooledChunks", "spooledBytes", "lowRamMode", "framesDropped",
        ]
        for key in requiredStatusKeys {
            XCTAssertNotNil(idleDict[key], "Missing required NativeReplayStatusSnapshot key '\(key)'")
        }
        XCTAssertEqual(idleDict["available"] as? Bool, true)
        XCTAssertEqual(idleDict["state"] as? String, "idle")

        // 3. startCapture(config) via flat dictionary matching NativeStartCaptureConfig
        let sessionA = "01941234-5678-7000-8000-00000000000a"
        let windowA = "01941234-5678-7000-8000-0000000000aa"
        let startCfg = NativeStartCaptureConfig.fromDictionary([
            "sessionId": sessionA,
            "windowId": windowA,
            "apiKey": "rat_pk_0123456789abcdef0123456789abcdef",
            "host": "https://replay.example.com",
            "initialChunkSeq": 10,
            "captureMode": "mobile_wireframe",
            "compression": "deflate_raw",
            "maskAllTextInputs": true,
            "maskAllText": false,
            "maskAllImages": false,
            "piiScrubber": true,
            "flushIntervalMs": 5_000,
            "maxNodesPerFrame": 20, // Low node cap to test truncation telemetry
            "maxTreeDepth": 16,
            "maxWalkBudgetMs": 4,
            "throttleMs": 250,
            "maxSpoolBytes": 4_194_304,
            "sdkVersion": "rn-ios-0.1.0",
            "uploadMode": "js",
        ])
        XCTAssertTrue(engine.startCapture(startCfg))
        XCTAssertEqual(engine.getStatus().state, .active)
        XCTAssertTrue(engine.getStatus().active)

        // 4. Ingest oversized window (30 nodes > maxNodesPerFrame 20) -> truncates & records framesDropped
        let manyNodes = (1...30).map { i in
            RawViewNode(nodeId: UInt32(i), parentId: i == 1 ? 0 : 1, kind: .text, w: 50, h: 20, text: RawTextPayload(value: "Row \(i)"))
        }
        engine.ingestRawWindows([RawWindow(winId: 1, w: 390, h: 844, nodes: manyNodes)], force: true)
        XCTAssertEqual(engine.getStatus().framesDropped, 1)

        // 5 & 6. pauseCapture & resumeCapture
        nowMs += 100
        engine.pauseCapture(reason: "manual_test")
        XCTAssertEqual(engine.getStatus().state, .paused)
        XCTAssertTrue(engine.getStatus().paused)
        XCTAssertEqual(engine.getStatus().reason, "manual_test")

        nowMs += 100
        engine.resumeCapture()
        XCTAssertEqual(engine.getStatus().state, .active)
        XCTAssertFalse(engine.getStatus().paused)

        // 7. setMaskRules (updates P1/P2; P0 still immutable)
        engine.setMaskRules(NativeMaskRules.fromDictionary([
            "maskAllTextInputs": false,
            "maskAllText": false,
            "maskAllImages": true,
            "piiScrubber": true,
            "maskNativeIdPrefix": "__ratata_mask__",
            "unmaskNativeIdPrefix": "__ratata_unmask__",
        ]))

        // 8 & 9. recordNavigation & recordCustomMarker
        nowMs += 100
        engine.recordNavigation(route: "/checkout", prevRoute: "/cart", navType: "push")
        engine.recordCustomMarker(eventUuid: "01941234-5678-7000-8000-0000000000f1", eventName: "checkout_tap")

        // 10. flushChunks(isFinal: false)
        nowMs += 100
        let produced = engine.flushChunks(isFinal: false)
        XCTAssertEqual(produced, 1)
        XCTAssertEqual(listener.chunks.count, 1)
        XCTAssertEqual(listener.chunks[0].chunkSeq, 10)
        XCTAssertFalse(listener.chunks[0].isFinal)
        XCTAssertTrue(listener.chunks[0].hasFullSnapshot)

        // 11. setSessionContext with NEW sessionId -> MUST auto-seal prior session with isFinal = true,
        // reset chunkSeq = initialChunkSeq (0), clear diff baseline, and force Keyframe on next capture!
        nowMs += 500
        let sessionB = "01941234-5678-7000-8000-00000000000b"
        let windowB = "01941234-5678-7000-8000-0000000000bb"
        engine.setSessionContext(NativeSessionContext.fromDictionary([
            "sessionId": sessionB,
            "windowId": windowB,
            "distinctId": "user_42",
            "apiKey": "rat_pk_0123456789abcdef0123456789abcdef",
            "host": "https://replay.example.com",
            "initialChunkSeq": 0,
            "identityEpoch": 2,
        ]))

        // Auto-sealed final chunk for sessionA at seq 11
        XCTAssertEqual(listener.chunks.count, 2)
        XCTAssertEqual(listener.chunks[1].sessionId, sessionA)
        XCTAssertEqual(listener.chunks[1].chunkSeq, 11)
        XCTAssertTrue(listener.chunks[1].isFinal, "Session switch must auto-seal prior session with is_final = true")

        // Capture same window under sessionB -> MUST emit a fresh Keyframe at chunkSeq 0!
        nowMs += 500
        engine.ingestRawWindows([RawWindow(winId: 1, w: 390, h: 844, nodes: Array(manyNodes.prefix(5)))], force: true)
        XCTAssertEqual(engine.flushChunks(isFinal: false), 1)
        XCTAssertEqual(listener.chunks.count, 3)
        XCTAssertEqual(listener.chunks[2].sessionId, sessionB)
        XCTAssertEqual(listener.chunks[2].windowId, windowB)
        XCTAssertEqual(listener.chunks[2].chunkSeq, 0, "chunkSeq must reset to initialChunkSeq on session switch")
        XCTAssertTrue(listener.chunks[2].hasFullSnapshot, "Session switch must force a fresh Keyframe")

        // 12 & 13. drainSpool (non-destructive FIFO) + ackSpoolChunk + stopCapture(isFinal: true)
        let drained = engine.drainSpool(maxChunks: 10)
        XCTAssertEqual(drained.count, 3)
        XCTAssertEqual(drained[0].chunkSeq, 10)
        XCTAssertEqual(drained[1].chunkSeq, 11)
        XCTAssertEqual(drained[2].chunkSeq, 0)
        // Verify every drained chunk is valid wire RTRP v1
        for spooled in drained {
            let decoded = try RtrpCodec.decodeChunk(spooled.payloadBytes)
            XCTAssertEqual(decoded.header.sessionId, spooled.sessionId)
            XCTAssertEqual(decoded.header.chunkSeq, spooled.chunkSeq)
        }

        XCTAssertTrue(engine.ackSpoolChunk(drained[0].chunkId))
        XCTAssertEqual(engine.drainSpool(maxChunks: 10).count, 2)

        XCTAssertTrue(engine.stopCapture(isFinal: true))
        XCTAssertEqual(engine.getStatus().state, .stopped)
    }

    func testRtrpHttpUploaderRawBinaryWireNoBase64AndCircuitBreakerOnFailures() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        var capturedRequests = [URLRequest]()
        var nextStatusCode = 202

        let uploader = RtrpHttpUploader { request, completion in
            capturedRequests.append(request)
            completion(nextStatusCode, nil)
        }

        let engine = try ReplaySessionEngine(
            spoolDirectoryURL: dir,
            totalRamMb: 4_096,
            uploader: uploader,
            clock: { 1_766_289_600_000 }
        )

        let sessionId = "01941234-5678-7000-8000-000000000505"
        let windowId = "01941234-5678-7000-8000-000000000506"
        let apiKey = "rat_pk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

        engine.startCapture(NativeStartCaptureConfig(
            sessionId: sessionId,
            windowId: windowId,
            apiKey: apiKey,
            host: "https://ingest.ratata.dev/",
            initialChunkSeq: 0,
            uploadMode: .native
        ))

        engine.ingestRawWindows([
            RawWindow(winId: 1, w: 390, h: 844, nodes: [
                RawViewNode(nodeId: 1, parentId: 0, kind: .text, w: 120, h: 24, text: RawTextPayload(value: "Hello Binary Wire")),
            ]),
        ], force: true)

        // Flush triggers native binary HTTP POST + auto-ack on HTTP 202
        XCTAssertEqual(engine.flushChunks(isFinal: false), 1)
        XCTAssertEqual(capturedRequests.count, 1)

        let req = capturedRequests[0]
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.absoluteString, "https://ingest.ratata.dev/api/v1/replay/ingest")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/vnd.ratata.rtrp+bin")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Ratata-Api-Key"), apiKey)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Idempotency-Key"), "\(sessionId):\(windowId):0")

        // Verify body is RAW binary RTRP v1 bytes (starts with "RTRP" magic, NOT JSON/Base64!)
        let bodyBytes = [UInt8](try XCTUnwrap(req.httpBody))
        XCTAssertEqual(Array(bodyBytes.prefix(4)), RtrpConstants.magic)
        XCTAssertNotEqual(bodyBytes.first, UInt8(ascii: "{"), "Network wire body MUST NEVER be JSON/Base64")
        let decoded = try RtrpCodec.decodeChunk(bodyBytes)
        XCTAssertEqual(decoded.header.sessionId, sessionId)
        XCTAssertEqual(engine.drainSpool(maxChunks: 10).count, 0, "HTTP 202 must auto-ack spooled chunk")

        // Simulate 5 consecutive HTTP 503 failures -> circuit breaker trips!
        nextStatusCode = 503
        for seq in 1...5 {
            engine.recordCustomMarker(eventUuid: "01941234-5678-7000-8000-00000000060\(seq)", eventName: "fail_\(seq)")
            _ = engine.flushChunks(isFinal: false)
        }
        let statusAfterFailures = engine.getStatus()
        XCTAssertTrue(statusAfterFailures.circuitBreakerTripped)
        XCTAssertEqual(statusAfterFailures.consecutiveErrors, 5)
        XCTAssertEqual(statusAfterFailures.state, .error)
        XCTAssertEqual(engine.drainSpool(maxChunks: 10).count, 5, "Failed uploads must remain safely in disk spool")
    }

    func testCanCaptureNowAndThrottledIngestReturnsNil() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        var nowMs: UInt64 = 1_766_289_600_000
        let engine = try ReplaySessionEngine(spoolDirectoryURL: dir, totalRamMb: 4_096, clock: { nowMs })

        let pwWindow = RawWindow(
            winId: 1,
            w: 390,
            h: 844,
            nodes: [
                RawViewNode(
                    nodeId: 1, parentId: 0, kind: .input, x: 16, y: 80, w: 358, h: 44,
                    text: RawTextPayload(value: "SuperSecret123"),
                    isSecureTextEntry: true
                ),
            ]
        )

        // Idle -> cannot capture, ingest returns nil (never [:])
        XCTAssertFalse(engine.canCaptureNow(force: false))
        XCTAssertFalse(engine.canCaptureNow(force: true))
        XCTAssertNil(engine.ingestRawWindows([pwWindow], force: false))
        XCTAssertNil(engine.ingestRawWindows([pwWindow], force: true))

        engine.startCapture(NativeStartCaptureConfig(
            sessionId: "01941234-5678-7000-8000-000000000701",
            captureMode: .mobileWireframeTiles,
            throttleMs: 250
        ))

        // First frame permitted
        XCTAssertTrue(engine.canCaptureNow(force: false))
        let firstBoxes = engine.ingestRawWindows([pwWindow], force: false)
        XCTAssertNotNil(firstBoxes)
        XCTAssertEqual(firstBoxes?[1]?.count, 1)

        // 16ms later (within 250ms throttle window) -> must return false & nil (NEVER [:])!
        nowMs += 16
        XCTAssertFalse(engine.canCaptureNow(force: false))
        XCTAssertTrue(engine.canCaptureNow(force: true))
        XCTAssertNil(engine.ingestRawWindows([pwWindow], force: false), "Throttled ingestRawWindows MUST return nil, not [:]")

        // Still throttled after canCaptureNow probes (canCaptureNow must NOT mutate throttle clock)
        nowMs += 200
        XCTAssertFalse(engine.canCaptureNow(force: false))
        XCTAssertNil(engine.ingestRawWindows([pwWindow], force: false))

        // After 250ms elapsed -> permitted again with verified password MaskBox
        nowMs += 34
        XCTAssertTrue(engine.canCaptureNow(force: false))
        let nextBoxes = engine.ingestRawWindows([pwWindow], force: false)
        XCTAssertNotNil(nextBoxes)
        XCTAssertEqual(nextBoxes?[1]?.count, 1)

        // Paused -> nil
        engine.pauseCapture(reason: "bg")
        XCTAssertFalse(engine.canCaptureNow(force: false))
        XCTAssertFalse(engine.canCaptureNow(force: true))
        XCTAssertNil(engine.ingestRawWindows([pwWindow], force: true))
    }

    func testStopCaptureAndFlushWhileIdleOrStoppedDoNotSpoolZeroUuidChunk() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let engine = try ReplaySessionEngine(spoolDirectoryURL: dir, totalRamMb: 4_096, clock: { 1_766_289_600_000 })
        let listener = RecordingListener()
        engine.eventListener = listener

        XCTAssertEqual(engine.flushChunks(isFinal: true), 0)
        XCTAssertTrue(engine.stopCapture(isFinal: true))
        XCTAssertEqual(engine.getStatus().state, .stopped)
        XCTAssertEqual(engine.getStatus().spooledChunks, 0, "stopCapture(isFinal: true) while idle must NOT spool a zero-UUID chunk")
        XCTAssertTrue(engine.drainSpool(maxChunks: 10).isEmpty)
        XCTAssertTrue(listener.chunks.isEmpty)

        // Repeated flush while stopped also produces 0 chunks
        XCTAssertEqual(engine.flushChunks(isFinal: true), 0)
        XCTAssertEqual(engine.getStatus().spooledChunks, 0)
    }

    func testMultiChunkTextUpdatesAcrossStringTableResetPreserveLatestText() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        var nowMs: UInt64 = 1_766_289_600_000
        let engine = try ReplaySessionEngine(spoolDirectoryURL: dir, totalRamMb: 4_096, clock: { nowMs })
        let listener = RecordingListener()
        engine.eventListener = listener

        engine.startCapture(NativeStartCaptureConfig(
            sessionId: "01941234-5678-7000-8000-000000000801",
            compression: .none
        ))

        func makeStepWindow(_ text: String) -> RawWindow {
            return RawWindow(
                winId: 1,
                w: 390,
                h: 844,
                nodes: [
                    RawViewNode(nodeId: 1, parentId: 0, kind: .container, w: 390, h: 844),
                    RawViewNode(nodeId: 2, parentId: 1, kind: .text, x: 16, y: 40, w: 200, h: 24, text: RawTextPayload(value: text)),
                ]
            )
        }

        // Chunk 0 -> "Step 0"
        _ = engine.ingestRawWindows([makeStepWindow("Step 0")], force: true)
        XCTAssertEqual(engine.flushChunks(isFinal: false), 1)

        // Chunk 1 -> "Step 1"
        nowMs += 1_000
        _ = engine.ingestRawWindows([makeStepWindow("Step 1")], force: true)
        XCTAssertEqual(engine.flushChunks(isFinal: false), 1)

        // Chunk 2 -> "Step 2" (previously aliased textSid == 1 and dropped frame!)
        nowMs += 1_000
        _ = engine.ingestRawWindows([makeStepWindow("Step 2")], force: true)
        XCTAssertEqual(engine.flushChunks(isFinal: true), 1)

        XCTAssertEqual(listener.chunks.count, 3)

        // Decode all 3 chunks and reconstruct with chunk-local string tables
        var windowState = [UInt32: WindowSnapshot]()
        var resolvedNode2TextByChunk = [String]()

        for spooled in listener.chunks {
            let decoded = try RtrpCodec.decodeChunk(spooled.payloadBytes)
            guard case .mobile(let records) = decoded.payload else {
                return XCTFail("Expected mobile payload")
            }
            var chunkStrings = [""]
            var sawFrame = false
            for rec in records {
                switch rec.payload {
                case .stringTableAppend(let strs):
                    chunkStrings.append(contentsOf: strs)
                case .keyframe, .deltaFrame:
                    sawFrame = true
                    WireframeDiffer.apply(payload: rec.payload, to: &windowState)
                default:
                    break
                }
            }
            XCTAssertTrue(sawFrame, "Chunk \(spooled.chunkSeq) must contain wireframe frame")
            let node2 = try XCTUnwrap(windowState[1]?.nodes.first(where: { $0.nodeId == 2 }))
            let sid = try XCTUnwrap(node2.text?.textSid)
            resolvedNode2TextByChunk.append(chunkStrings[Int(sid)])
        }

        XCTAssertEqual(resolvedNode2TextByChunk, ["Step 0", "Step 1", "Step 2"])
    }

    func testOnAppBackgroundedInvokesCompletionHookAfterUploadFinishes() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        var pendingUploadCompletion: ((Int?, Error?) -> Void)?
        let uploader = RtrpHttpUploader { _, completion in
            pendingUploadCompletion = completion
        }

        let engine = try ReplaySessionEngine(
            spoolDirectoryURL: dir,
            totalRamMb: 4_096,
            uploader: uploader,
            clock: { 1_766_289_600_000 }
        )
        engine.startCapture(NativeStartCaptureConfig(
            sessionId: "01941234-5678-7000-8000-000000000901",
            apiKey: "rat_pk_test",
            host: "https://ingest.example.com",
            uploadMode: .native
        ))
        engine.recordCustomMarker(eventUuid: "01941234-5678-7000-8000-000000000902", eventName: "bg_event")

        var bgCompleted = false
        engine.onAppBackgrounded {
            bgCompleted = true
        }
        XCTAssertFalse(bgCompleted, "Background completion must wait for async native upload to finish")
        XCTAssertNotNil(pendingUploadCompletion)

        pendingUploadCompletion?(202, nil)
        XCTAssertTrue(bgCompleted, "Background completion must fire once native upload finishes")
    }

    func testSafeBridgeNumericConversionsNeverTrapOnAdversarialDoubles() {
        // 1. safeNonNegativeInt (used by drainSpool & removeListeners across bridge)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(Double.nan), 0)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(Double.infinity), 0)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(-Double.infinity), 0)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(-42.5), 0)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(0.0), 0)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(12.9), 12)
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(Double(Int32.max)), Int(Int32.max))
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(Double(Int.max)), Int(Int32.max))
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(1e30), Int(Int32.max))
        XCTAssertEqual(ReplayDictHelper.safeNonNegativeInt(Double.greatestFiniteMagnitude), Int(Int32.max))

        // 2. Adversarial Doubles / Floats / NSNumbers in NativeStartCaptureConfig.fromDictionary & NativeSessionContext.fromDictionary
        let hostileValues: [Any] = [
            Double.nan,
            Double.infinity,
            -Double.infinity,
            1e30,
            -1e30,
            Double.greatestFiniteMagnitude,
            -Double.greatestFiniteMagnitude,
            Double(Int.max),
            Float.nan,
            Float.infinity,
            NSNumber(value: Double.nan),
            NSNumber(value: Double.infinity),
            NSNumber(value: -Double.infinity),
            NSNumber(value: 1e30),
        ]

        for bad in hostileValues {
            XCTAssertNil(ReplayDictHelper.int(bad), "Hostile numeric \(bad) must safely return nil")
            XCTAssertNil(ReplayDictHelper.uint32(bad), "Hostile uint32 \(bad) must safely return nil")

            let cfg = NativeStartCaptureConfig.fromDictionary([
                "sessionId": "01941234-5678-7000-8000-000000000950",
                "initialChunkSeq": bad,
                "flushIntervalMs": bad,
                "maxNodesPerFrame": bad,
                "maxTreeDepth": bad,
                "maxWalkBudgetMs": bad,
                "throttleMs": bad,
                "maxSpoolBytes": bad,
            ])
            XCTAssertEqual(cfg.initialChunkSeq, 0)
            XCTAssertEqual(cfg.flushIntervalMs, 5_000)
            XCTAssertEqual(cfg.maxNodesPerFrame, 512)
            XCTAssertEqual(cfg.maxTreeDepth, 32)
            XCTAssertEqual(cfg.maxWalkBudgetMs, 4)
            XCTAssertEqual(cfg.throttleMs, 250)
            XCTAssertEqual(cfg.maxSpoolBytes, AtomicDiskSpool.defaultMaxBytes)

            let ctx = NativeSessionContext.fromDictionary([
                "sessionId": "01941234-5678-7000-8000-000000000951",
                "initialChunkSeq": bad,
                "identityEpoch": bad,
            ])
            XCTAssertEqual(ctx.initialChunkSeq, 0)
            XCTAssertEqual(ctx.identityEpoch, 0)
        }

        // 3. UInt32 upper bound check (no silent truncatingIfNeeded wraparound)
        XCTAssertEqual(ReplayDictHelper.uint32(Double(UInt32.max)), UInt32.max)
        XCTAssertNil(ReplayDictHelper.uint32(Double(UInt32.max) + 1.0))
        XCTAssertNil(ReplayDictHelper.uint32(Int(UInt32.max) + 1))
        XCTAssertNil(ReplayDictHelper.uint32(-1))
        XCTAssertEqual(ReplayDictHelper.int(NSNumber(value: 42)), 42)
        XCTAssertEqual(ReplayDictHelper.int(NSNumber(value: Int.max)), Int.max)
        XCTAssertNil(ReplayDictHelper.int(true))

        // 4. ThrottleController saturating walkBudgetNs (never overflows UInt64)
        let tc = ThrottleController(walkBudgetMs: Int.max)
        XCTAssertEqual(tc.currentProfile.walkBudgetNs, UInt64.max)
    }

    func testConcurrentStartCaptureSpoolReplacementWithDrainAndAckIsThreadSafe() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let engine = try ReplaySessionEngine(spoolDirectoryURL: dir, totalRamMb: 4_096)
        engine.startCapture(NativeStartCaptureConfig(
            sessionId: "01941234-5678-7000-8000-000000000960",
            maxSpoolBytes: 2 * 1024 * 1024
        ))

        let group = DispatchGroup()
        let queue = DispatchQueue(label: "com.ratata.test.concurrent.spool", attributes: .concurrent)

        // Worker 1: repeatedly replaces self.spool by toggling maxSpoolBytes in startCapture + flushing
        group.enter()
        queue.async {
            for i in 0..<40 {
                let cap = (i % 2 == 0) ? (1 * 1024 * 1024) : (2 * 1024 * 1024)
                engine.startCapture(NativeStartCaptureConfig(
                    sessionId: "01941234-5678-7000-8000-000000000960",
                    initialChunkSeq: UInt32(i),
                    maxSpoolBytes: cap
                ))
                engine.recordCustomMarker(
                    eventUuid: "01941234-5678-7000-8000-000000000961",
                    eventName: "m_\(i)"
                )
                _ = engine.flushChunks(isFinal: false)
            }
            group.leave()
        }

        // Worker 2: concurrently drains and acks spooled chunks
        group.enter()
        queue.async {
            for _ in 0..<80 {
                let drained = engine.drainSpool(maxChunks: 5)
                for c in drained {
                    _ = engine.ackSpoolChunk(c.chunkId)
                }
            }
            group.leave()
        }

        // Worker 3: concurrently inspects status & drains
        group.enter()
        queue.async {
            for _ in 0..<80 {
                _ = engine.getStatus()
                _ = engine.drainSpool(maxChunks: 3)
            }
            group.leave()
        }

        XCTAssertEqual(group.wait(timeout: .now() + 15.0), .success)
    }

    func testSkewedPre1970ClockClampingAndDefensiveCodecGuards() throws {
        // 1. Pre-1970 / NaN / infinite / overflow timestamps clamp cleanly to 0 without trapping
        XCTAssertEqual(RtrpClock.safeEpochMs(from: -86_400.0), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: -1e12), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: 0.0), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: Double.nan), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: Double.infinity), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: -Double.infinity), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: Double(UInt64.max)), 0)
        XCTAssertEqual(RtrpClock.safeEpochMs(from: 1_766_289_600.123), 1_766_289_600_123)

        // Engine operating with a pre-1970 clamped clock (0 ms) works cleanly
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let skewedEngine = try ReplaySessionEngine(
            spoolDirectoryURL: dir,
            totalRamMb: 4_096,
            clock: { RtrpClock.safeEpochMs(from: -3_600.0) }
        )
        skewedEngine.startCapture(NativeStartCaptureConfig(sessionId: "01941234-5678-7000-8000-000000000970"))
        skewedEngine.recordCustomMarker(eventUuid: "01941234-5678-7000-8000-000000000971", eventName: "skewed")
        XCTAssertEqual(skewedEngine.flushChunks(isFinal: true), 1)
        let drained = skewedEngine.drainSpool(maxChunks: 1)
        XCTAssertEqual(drained.count, 1)
        let decoded = try RtrpCodec.decodeChunk(drained[0].payloadBytes)
        XCTAssertEqual(decoded.header.baseTsMs, 0)

        // 2. Defensive negative decompression cap guards never trap
        let samplePayload = Array("hello".utf8)
        let zstdBytes = RtrpCompressionCodec.compressPayload(samplePayload, compression: .zstd)
        let deflateBytes = RtrpCompressionCodec.compressPayload(samplePayload, compression: .deflateRaw)
        let gzipBytes = RtrpCompressionCodec.compressPayload(samplePayload, compression: .gzip)

        XCTAssertThrowsError(try RtrpCompressionCodec.decompressZstdBounded(zstdBytes, cap: -1)) { err in
            XCTAssertEqual((err as? RtrpError)?.code, .decompressedOverflow)
        }
        XCTAssertThrowsError(try RtrpCompressionCodec.inflateRawBounded(deflateBytes, cap: -1)) { err in
            XCTAssertEqual((err as? RtrpError)?.code, .decompressedOverflow)
        }
        XCTAssertThrowsError(try RtrpCompressionCodec.gunzipBounded(gzipBytes, cap: -1)) { err in
            XCTAssertEqual((err as? RtrpError)?.code, .decompressedOverflow)
        }
        XCTAssertThrowsError(try RtrpCompressionCodec.decompressPayload(zstdBytes, compression: .zstd, declaredUncompressedLen: -1)) { err in
            XCTAssertEqual((err as? RtrpError)?.code, .decompressedOverflow)
        }

        // 3. RtrpUuid.bytesToString guards Int.max offset without trapping on offset + 16 overflow
        let uuidBytes = [UInt8](repeating: 0xAA, count: 16)
        XCTAssertEqual(RtrpUuid.bytesToString(uuidBytes, offset: Int.max), RtrpConstants.zeroUuid)
        XCTAssertEqual(RtrpUuid.bytesToString(uuidBytes, offset: -1), RtrpConstants.zeroUuid)
        XCTAssertEqual(RtrpUuid.bytesToString([], offset: 0), RtrpConstants.zeroUuid)
    }
}
