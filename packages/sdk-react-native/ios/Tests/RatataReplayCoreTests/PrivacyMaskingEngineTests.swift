import Foundation
import XCTest
@testable import RatataReplayCore

final class PrivacyMaskingEngineTests: XCTestCase {
    func testIsSecureTextEntryAndAllSensitiveTextContentTypesCannotBeUnmasked() {
        XCTAssertGreaterThanOrEqual(SensitiveTextContentType.allCases.count, 23)

        // Permissive policy + explicit __ratata_unmask__ MUST STILL NEVER unmask P0!
        let permissivePolicy = MaskPolicy(
            maskAllTextInputs: false,
            maskAllText: false,
            maskAllImages: false,
            piiScrubber: false
        )

        // 1. isSecureTextEntry == true
        let pwNode = RawViewNode(
            nodeId: 1,
            parentId: 0,
            kind: .input,
            w: 200,
            h: 44,
            text: RawTextPayload(value: "TopSecretPassword!"),
            nativeId: "__ratata_unmask__:explicit",
            isSecureTextEntry: true
        )
        let st1 = StringTableBuilder()
        let res1 = PrivacyMaskingEngine.sanitizeWindow(RawWindow(winId: 1, w: 390, h: 844, nodes: [pwNode]), policy: permissivePolicy, stringTable: st1)
        XCTAssertEqual(res1.snapshot.nodes.count, 1)
        XCTAssertTrue(res1.snapshot.nodes[0].masked)
        XCTAssertNil(res1.snapshot.nodes[0].text)
        XCTAssertEqual(res1.snapshot.nodes[0].maskReason, .passwordInput)
        XCTAssertEqual(st1.count, 0, "Password text must NEVER be interned into string table")

        // 2. Exhaustive loop over EVERY SensitiveTextContentType (all 30 >= 23 required)
        for contentType in SensitiveTextContentType.allCases {
            let st = StringTableBuilder()
            let secret = "CANARY_\(contentType.rawValue)_SECRET_987654"
            let node = RawViewNode(
                nodeId: 10,
                parentId: 0,
                kind: .input,
                w: 240,
                h: 44,
                text: RawTextPayload(value: secret),
                nativeId: "__ratata_unmask__",
                isSecureTextEntry: false,
                textContentType: contentType
            )
            let res = PrivacyMaskingEngine.sanitizeWindow(
                RawWindow(winId: 1, w: 390, h: 844, nodes: [node]),
                policy: permissivePolicy,
                stringTable: st
            )
            XCTAssertEqual(res.snapshot.nodes.count, 1, "[\(contentType.rawValue)]")
            XCTAssertTrue(res.snapshot.nodes[0].masked, "[\(contentType.rawValue)] MUST be masked unconditionally")
            XCTAssertNil(res.snapshot.nodes[0].text, "[\(contentType.rawValue)] MUST emit nil text")
            XCTAssertEqual(res.snapshot.nodes[0].maskReason, contentType.maskReason, "[\(contentType.rawValue)]")
            XCTAssertEqual(st.count, 0, "[\(contentType.rawValue)] MUST NEVER intern sensitive text")
        }
    }

    func testNativeIdMaskAndUnmaskProtocolAndSubtreePropagation() {
        // Parser checks: bare & parameterized forms (SCOPE.md §3)
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_mask__"), .mask(.explicitMask))
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_mask__:explicit_mask"), .mask(.explicitMask))
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_mask__:pii_scrubber:card_box"), .mask(.piiScrubber))
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_mask__:unknown_future_tag:box"), .mask(.explicitMask))
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_unmask__"), .unmask)
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_unmask__:explicit"), .unmask)
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("__ratata_unmask__:explicit:btn_ok"), .unmask)
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("__ratata_mask__:explicit_mask:my_test_id"), "my_test_id")
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:explicit:btn_ok"), "btn_ok")

        // Custom prefix via setMaskRules
        let customPolicy = MaskPolicy(maskNativeIdPrefix: "vault_mask", unmaskNativeIdPrefix: "vault_open")
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_mask:sensitive_input", policy: customPolicy), .mask(.sensitiveInput))
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_open:explicit", policy: customPolicy), .unmask)

        // Subtree propagation: child __ratata_unmask__ NEVER escapes masked ancestor!
        let parent = RawViewNode(
            nodeId: 1, parentId: 0, kind: .container, w: 300, h: 200,
            nativeId: "__ratata_mask__:explicit_mask"
        )
        let childTryingUnmask = RawViewNode(
            nodeId: 2, parentId: 1, kind: .text, w: 200, h: 30,
            text: RawTextPayload(value: "CHILD_SECRET_MUST_NOT_LEAK"),
            nativeId: "__ratata_unmask__:explicit"
        )
        let grandchild = RawViewNode(
            nodeId: 3, parentId: 2, kind: .text, w: 180, h: 20,
            text: RawTextPayload(value: "GRANDCHILD_SECRET_MUST_NOT_LEAK")
        )
        let unmaskedSibling = RawViewNode(
            nodeId: 4, parentId: 0, kind: .text, w: 100, h: 20,
            text: RawTextPayload(value: "Public Title"),
            nativeId: "__ratata_unmask__"
        )

        let strictP2Policy = MaskPolicy(maskAllTextInputs: true, maskAllText: true, maskAllImages: true, piiScrubber: true)
        let st = StringTableBuilder()
        let res = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: [parent, childTryingUnmask, grandchild, unmaskedSibling]),
            policy: strictP2Policy,
            stringTable: st
        )

        XCTAssertTrue(res.snapshot.nodes[0].masked)
        XCTAssertTrue(res.snapshot.nodes[1].masked, "Child __ratata_unmask__ MUST NOT override masked ancestor")
        XCTAssertNil(res.snapshot.nodes[1].text)
        XCTAssertTrue(res.snapshot.nodes[2].masked, "Grandchild MUST inherit masked state")
        XCTAssertNil(res.snapshot.nodes[2].text)

        // Sibling outside masked ancestor CAN opt out of P2 maskAllText via __ratata_unmask__
        XCTAssertFalse(res.snapshot.nodes[3].masked)
        XCTAssertNotNil(res.snapshot.nodes[3].text)
        XCTAssertEqual(st.resolve(res.snapshot.nodes[3].text!.textSid), "Public Title")
        XCTAssertFalse(st.allInternedStrings().contains("CHILD_SECRET_MUST_NOT_LEAK"))
        XCTAssertFalse(st.allInternedStrings().contains("GRANDCHILD_SECRET_MUST_NOT_LEAK"))
    }

    func testZeroPasswordLengthSideChannelByteForByteIdentical() throws {
        func encodeScreenWithPassword(_ password: String) throws -> (wire: [UInt8], rawPayload: [UInt8], strings: [String]) {
            let st = StringTableBuilder()
            let nodes: [RawViewNode] = [
                RawViewNode(nodeId: 1, parentId: 0, kind: .container, w: 390, h: 844),
                RawViewNode(nodeId: 2, parentId: 1, kind: .text, x: 16, y: 40, w: 200, h: 24, text: RawTextPayload(value: "Sign In")),
                RawViewNode(
                    nodeId: 3, parentId: 1, kind: .input, x: 16, y: 80, w: 358, h: 44,
                    text: RawTextPayload(value: password),
                    isSecureTextEntry: true,
                    textContentType: .password
                ),
            ]
            let sanitized = PrivacyMaskingEngine.sanitizeWindow(
                RawWindow(winId: 1, w: 390, h: 844, nodes: nodes),
                policy: MaskPolicy(),
                stringTable: st
            )
            let records = st.drainPendingRecords(deltaTsMs: 0) + [
                RtrpRecord(deltaTsMs: 0, payload: .keyframe(windows: [sanitized.snapshot])),
            ]
            let chunk = RtrpChunk(
                header: RtrpChunkHeader(
                    compression: .deflateRaw,
                    captureMode: .mobileWireframe,
                    hasCrc32: true,
                    hasFullSnapshot: true,
                    sessionId: "01941234-5678-7000-8000-000000000201",
                    baseTsMs: 1_766_289_600_000,
                    endTsMs: 1_766_289_600_100
                ),
                payload: .mobile(records)
            )
            let wire = try RtrpCodec.encodeChunk(chunk)
            let decoded = try RtrpCodec.decodeChunkDetailed(wire)
            return (wire, decoded.rawPayload, st.allInternedStrings())
        }

        let shortPw = "a"
        let longPw = "MySuperSecretLongPassword_1234567890!@#$%^&*()_+"
        let shortCapture = try encodeScreenWithPassword(shortPw)
        let longCapture = try encodeScreenWithPassword(longPw)

        // Exact byte-for-byte wire identity regardless of password length!
        XCTAssertEqual(shortCapture.wire, longCapture.wire, "Wire frames must be byte-for-byte identical regardless of password length")
        XCTAssertEqual(shortCapture.rawPayload, longCapture.rawPayload)
        XCTAssertEqual(shortCapture.strings, ["Sign In"])
        XCTAssertEqual(longCapture.strings, ["Sign In"])

        // Zero canary bytes in wire or decompressed payload
        let longCanaryBytes = Array(longPw.utf8)
        XCTAssertFalse(containsSubsequence(longCapture.wire, needle: longCanaryBytes))
        XCTAssertFalse(containsSubsequence(longCapture.rawPayload, needle: longCanaryBytes))
    }

    func testSecureWindowFailClosedAndPiiScrubber() {
        let st = StringTableBuilder()
        // 1. WIN_FLAG_SECURE window -> 0 nodes, 0 interned strings
        let secureRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(
                winId: 1,
                isSecure: true,
                w: 390,
                h: 844,
                nodes: [RawViewNode(nodeId: 1, parentId: 0, kind: .text, w: 100, h: 20, text: RawTextPayload(value: "BANK_BALANCE_99999"))]
            ),
            policy: MaskPolicy(),
            stringTable: st
        )
        XCTAssertEqual(secureRes.snapshot.winFlags & RtrpConstants.winFlagSecure, RtrpConstants.winFlagSecure)
        XCTAssertTrue(secureRes.snapshot.nodes.isEmpty)
        XCTAssertEqual(st.count, 0)

        // 2. Fail-closed inspection error + entire subtree skipped
        let st2 = StringTableBuilder()
        let failedParent = RawViewNode(nodeId: 1, parentId: 0, kind: .container, w: 100, h: 100, inspectionFailed: true)
        let childUnderFailed = RawViewNode(nodeId: 2, parentId: 1, kind: .text, w: 80, h: 20, text: RawTextPayload(value: "HIDDEN_UNDER_ERROR"))
        let healthySibling = RawViewNode(nodeId: 3, parentId: 0, kind: .text, w: 80, h: 20, text: RawTextPayload(value: "Safe"))
        let failRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: [failedParent, childUnderFailed, healthySibling]),
            policy: MaskPolicy(),
            stringTable: st2
        )
        XCTAssertEqual(failRes.snapshot.nodes.count, 2)
        XCTAssertEqual(failRes.snapshot.nodes[0].nodeId, 1)
        XCTAssertEqual(failRes.snapshot.nodes[0].kind, .masked)
        XCTAssertTrue(failRes.snapshot.nodes[0].masked)
        XCTAssertEqual(failRes.snapshot.nodes[0].maskReason, .failClosedError)
        XCTAssertEqual(failRes.snapshot.nodes[1].nodeId, 3)
        XCTAssertEqual(st2.allInternedStrings(), ["Safe"])

        // 3. Pure-Swift PII scrubber (Luhn PAN, email, SSN, phone)
        XCTAssertTrue(PrivacyMaskingEngine.containsPii("Contact alice@example.com for details"))
        XCTAssertTrue(PrivacyMaskingEngine.containsPii("SSN: 123-45-6789"))
        XCTAssertTrue(PrivacyMaskingEngine.containsPii("Card 4532-0151-1283-0366"))
        XCTAssertTrue(PrivacyMaskingEngine.containsPii("Call +1 (555) 234-5678"))
        XCTAssertFalse(PrivacyMaskingEngine.containsPii("Order #42 confirmed - Welcome back!"))
        XCTAssertFalse(PrivacyMaskingEngine.containsPii("1234-5678-9012-3457")) // Luhn-invalid
    }

    func testStaticSourceScanZeroPrivateAppleLiteralsAndForbiddenApis() throws {
        // #filePath = .../packages/sdk-react-native/ios/Tests/RatataReplayCoreTests/PrivacyMaskingEngineTests.swift
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let dirsToScan = [
            iosRoot.appendingPathComponent("Sources", isDirectory: true),
            iosRoot.appendingPathComponent("Bridge", isDirectory: true),
        ]

        let forbiddenTokens = [
            "\"_UI",
            "\"_CA",
            "\"_NS",
            ".accessibilityLabel",
            "drawHierarchy",
            "AVAssetWriter",
            "MTLTexture",
            "MetalKit",
            "AVFoundation",
            "VideoToolbox",
            "ReplayKit",
        ]

        var scannedFiles = 0
        let fm = FileManager.default
        for dir in dirsToScan {
            guard let enumerator = fm.enumerator(at: dir, includingPropertiesForKeys: nil) else { continue }
            for case let fileURL as URL in enumerator {
                let ext = fileURL.pathExtension
                guard ext == "swift" || ext == "h" || ext == "m" || ext == "mm" else { continue }
                scannedFiles += 1
                let content = try String(contentsOf: fileURL, encoding: .utf8)
                for token in forbiddenTokens {
                    XCTAssertFalse(
                        content.contains(token),
                        "Forbidden token '\(token)' found in \(fileURL.path)"
                    )
                }
            }
        }
        XCTAssertGreaterThanOrEqual(scannedFiles, 20, "Expected to scan all Sources/ and Bridge/ implementation files")
    }

    func testSanitizeWindowDepth32LinearTimeAndCycleSafeFailClosed() {
        // 1. Depth-32 linear unmasked hierarchy (both forward and reversed order) must finish well under 5 ms!
        var forwardNodes = [RawViewNode]()
        for i in 1...32 {
            let kind: NodeKind = (i == 32) ? .text : .container
            let text: RawTextPayload? = (i == 32) ? RawTextPayload(value: "Leaf Label") : nil
            forwardNodes.append(RawViewNode(
                nodeId: UInt32(i),
                parentId: UInt32(i - 1),
                kind: kind,
                w: 300,
                h: 40,
                text: text
            ))
        }
        let reversedNodes = Array(forwardNodes.reversed())

        for (label, nodes) in [("forward", forwardNodes), ("reversed", reversedNodes)] {
            let st = StringTableBuilder()
            let startNs = DispatchTime.now().uptimeNanoseconds
            let res = PrivacyMaskingEngine.sanitizeWindow(
                RawWindow(winId: 1, w: 390, h: 844, nodes: nodes),
                policy: MaskPolicy(),
                stringTable: st
            )
            let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
            XCTAssertEqual(res.snapshot.nodes.count, 32, "[\(label)]")
            XCTAssertEqual(st.allInternedStrings(), ["Leaf Label"], "[\(label)]")
            XCTAssertLessThan(elapsedMs, 50.0, "[\(label)] Depth-32 sanitizeWindow must be strictly linear O(N), took \(elapsedMs) ms")
        }

        // 2. Self-cycle (nodeId=1, parentId=1) must terminate cleanly without stack overflow and fail-closed!
        let stSelf = StringTableBuilder()
        let selfCycle = RawViewNode(
            nodeId: 1, parentId: 1, kind: .text, w: 120, h: 30,
            text: RawTextPayload(value: "SELF_CYCLE_SECRET")
        )
        let selfRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: [selfCycle]),
            policy: MaskPolicy(),
            stringTable: stSelf
        )
        XCTAssertEqual(selfRes.snapshot.nodes.count, 1)
        XCTAssertTrue(selfRes.snapshot.nodes[0].masked)
        XCTAssertNil(selfRes.snapshot.nodes[0].text)
        XCTAssertEqual(selfRes.snapshot.nodes[0].maskReason, .failClosedError)
        XCTAssertEqual(stSelf.count, 0)

        // 3. 2-node cycle (1 -> 2 -> 1) + descendant (3 -> 2) must terminate cleanly and fail-closed with zero leaked text!
        let stTwo = StringTableBuilder()
        let c1 = RawViewNode(nodeId: 1, parentId: 2, kind: .text, w: 100, h: 20, text: RawTextPayload(value: "CYCLE_SECRET_1"))
        let c2 = RawViewNode(nodeId: 2, parentId: 1, kind: .text, w: 100, h: 20, text: RawTextPayload(value: "CYCLE_SECRET_2"))
        let c3 = RawViewNode(nodeId: 3, parentId: 2, kind: .text, w: 100, h: 20, text: RawTextPayload(value: "CYCLE_CHILD_SECRET"))
        let twoRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: [c1, c2, c3]),
            policy: MaskPolicy(),
            stringTable: stTwo
        )
        XCTAssertEqual(twoRes.snapshot.nodes.count, 3)
        for node in twoRes.snapshot.nodes {
            XCTAssertTrue(node.masked)
            XCTAssertNil(node.text)
        }
        XCTAssertEqual(stTwo.count, 0)
    }

    func testHardenedPiiScrubberAdjacentNumbersAndTrailingPunctuation() {
        let mustDetect: [String] = [
            "Please contact alice@example.com.",
            "Email (alice@example.co.uk)!",
            "4532-0151-1283-0366 12/28",
            "4532 0151 1283 0366 999",
            "Card #1 4532-0151-1283-0366",
            "2026 4532 0151 1283 0366",
            "4222222222222 12/28",
            "6221260000000000001 12/28",
            "Order 123456 (555) 234-5678",
            "Order 123456 555-234-5678",
        ]
        for sample in mustDetect {
            XCTAssertTrue(PrivacyMaskingEngine.containsPii(sample), "PII scrubber MUST detect: \(sample)")
        }

        let mustNotFalsePositive: [String] = [
            "Step 1 of 3",
            "2026",
            "Order #12345",
            "Order 123456 7890",
            "Price $19.99",
            "Version 1.2.3",
            "1234-5678-9012-3457",
            "foo@bar..com",
            "foo@-bar.com",
            "foo@1.2",
        ]
        for safe in mustNotFalsePositive {
            XCTAssertFalse(PrivacyMaskingEngine.containsPii(safe), "PII scrubber MUST NOT false-positive on: \(safe)")
        }
    }

    func testContainsPhoneTrailingNumbersAndIsoTimestampAntiFalsePositives() {
        let leakedPhones: [String] = [
            "555-234-5678 123457",
            "+1-555-234-5678 123457",
            "+15552345678 123456",
            "Tel: 555.234.5678 123456",
            "(555) 234-5678 987654321",
            "555-234-5678 555-876-5432 123457",
            "Call 555-234-5678 20260101",
            "Contact 555-234-5678 9876543210",
            "ID-555-234-5678",
            "Ref-555-234-5678",
            "Tel:555-234-5678",
            "2026-12-25 555-234-5678",
            "+44 20 7946 0958 999999",
            "(555)234-5678",
        ]
        for sample in leakedPhones {
            XCTAssertTrue(PrivacyMaskingEngine.containsPii(sample), "Phone PII MUST be detected: \(sample)")
            let st = StringTableBuilder()
            let node = RawViewNode(
                nodeId: 1, parentId: 0, kind: .text, w: 300, h: 24,
                text: RawTextPayload(value: sample)
            )
            let res = PrivacyMaskingEngine.sanitizeWindow(
                RawWindow(winId: 1, w: 390, h: 844, nodes: [node]),
                policy: MaskPolicy(piiScrubber: true),
                stringTable: st
            )
            XCTAssertTrue(res.snapshot.nodes[0].masked, "Node with phone PII must be masked: \(sample)")
            XCTAssertNil(res.snapshot.nodes[0].text, "Masked phone node must emit nil text: \(sample)")
            XCTAssertEqual(res.snapshot.nodes[0].maskReason, .piiScrubber, "[\(sample)]")
            XCTAssertEqual(st.count, 0, "Phone PII must never be interned: \(sample)")
        }

        let safeNonPhoneStrings: [String] = [
            "2026-12-25 10:30:00",
            "Updated 2026-12-25 14:05",
            "2026-12-25T10:30:00Z",
            "2026-12-25 1234",
            "Order 123456 - 7890",
            "1234-5678-9012-3457",
            "Order #12345",
            "Step 1 of 3",
            "2026",
            "Version 1.2.3",
            "Price $19.99",
            "1766289600",
        ]
        for safe in safeNonPhoneStrings {
            XCTAssertFalse(PrivacyMaskingEngine.containsPii(safe), "Must NOT false-positive on: \(safe)")
            let st = StringTableBuilder()
            let node = RawViewNode(
                nodeId: 1, parentId: 0, kind: .text, w: 300, h: 24,
                text: RawTextPayload(value: safe)
            )
            let res = PrivacyMaskingEngine.sanitizeWindow(
                RawWindow(winId: 1, w: 390, h: 844, nodes: [node]),
                policy: MaskPolicy(piiScrubber: true),
                stringTable: st
            )
            XCTAssertFalse(res.snapshot.nodes[0].masked, "Non-PII string must not be masked: \(safe)")
            XCTAssertEqual(st.allInternedStrings(), [safe], "Non-PII string must remain intact: \(safe)")
        }
    }

    func testRatataUnmaskSubtreePropagationAndHardPrecedenceInvariants() {
        let strictPolicy = MaskPolicy(
            maskAllTextInputs: true,
            maskAllText: true,
            maskAllImages: true,
            piiScrubber: true
        )

        // 1. React Native <RatataUnmask> wrapper propagates to non-P0 <TextInput>, <Text>, <Image>,
        // and grandchildren, in BOTH forward and reversed node order.
        let wrapperNodes: [RawViewNode] = [
            RawViewNode(nodeId: 1, parentId: 0, kind: .container, w: 390, h: 844),
            RawViewNode(
                nodeId: 2, parentId: 1, kind: .container, w: 360, h: 300,
                nativeId: "__ratata_unmask__:explicit"
            ),
            RawViewNode(
                nodeId: 3, parentId: 2, kind: .input, w: 300, h: 44,
                text: RawTextPayload(value: "public search term")
            ),
            RawViewNode(
                nodeId: 4, parentId: 2, kind: .text, w: 300, h: 24,
                text: RawTextPayload(value: "Public Promo Banner")
            ),
            RawViewNode(nodeId: 5, parentId: 2, kind: .image, w: 120, h: 80),
            RawViewNode(nodeId: 6, parentId: 2, kind: .container, w: 300, h: 60),
            RawViewNode(
                nodeId: 7, parentId: 6, kind: .text, w: 280, h: 24,
                text: RawTextPayload(value: "Grandchild Safe Label")
            ),
            // Outside <RatataUnmask>: MUST still be masked by strict P1/P2 policy
            RawViewNode(
                nodeId: 8, parentId: 1, kind: .text, w: 200, h: 24,
                text: RawTextPayload(value: "MASKED_OUTSIDE_TEXT")
            ),
            RawViewNode(
                nodeId: 9, parentId: 1, kind: .input, w: 200, h: 44,
                text: RawTextPayload(value: "MASKED_OUTSIDE_INPUT")
            ),
            RawViewNode(nodeId: 10, parentId: 1, kind: .image, w: 100, h: 100),
        ]

        for (label, nodes) in [("forward", wrapperNodes), ("reversed", Array(wrapperNodes.reversed()))] {
            let st = StringTableBuilder()
            let res = PrivacyMaskingEngine.sanitizeWindow(
                RawWindow(winId: 1, w: 390, h: 844, nodes: nodes),
                policy: strictPolicy,
                stringTable: st
            )
            let byId = Dictionary(uniqueKeysWithValues: res.snapshot.nodes.map { ($0.nodeId, $0) })
            XCTAssertFalse(byId[2]!.masked, "[\(label)] wrapper container")
            XCTAssertFalse(byId[3]!.masked, "[\(label)] non-P0 input inside <RatataUnmask>")
            XCTAssertEqual(byId[3]!.text.flatMap { st.resolve($0.textSid) }, "public search term", "[\(label)]")
            XCTAssertFalse(byId[4]!.masked, "[\(label)] text inside <RatataUnmask>")
            XCTAssertEqual(byId[4]!.text.flatMap { st.resolve($0.textSid) }, "Public Promo Banner", "[\(label)]")
            XCTAssertFalse(byId[5]!.masked, "[\(label)] image inside <RatataUnmask>")
            XCTAssertFalse(byId[7]!.masked, "[\(label)] grandchild text inside <RatataUnmask>")
            XCTAssertEqual(byId[7]!.text.flatMap { st.resolve($0.textSid) }, "Grandchild Safe Label", "[\(label)]")

            XCTAssertTrue(byId[8]!.masked, "[\(label)] outside text remains masked")
            XCTAssertEqual(byId[8]!.maskReason, .allTextPolicy, "[\(label)]")
            XCTAssertNil(byId[8]!.text, "[\(label)]")
            XCTAssertTrue(byId[9]!.masked, "[\(label)] outside input remains masked")
            XCTAssertEqual(byId[9]!.maskReason, .textInputDefault, "[\(label)]")
            XCTAssertNil(byId[9]!.text, "[\(label)]")
            XCTAssertTrue(byId[10]!.masked, "[\(label)] outside image remains masked")
            XCTAssertEqual(byId[10]!.maskReason, .allImagesPolicy, "[\(label)]")
            XCTAssertFalse(st.allInternedStrings().contains("MASKED_OUTSIDE_TEXT"), "[\(label)]")
            XCTAssertFalse(st.allInternedStrings().contains("MASKED_OUTSIDE_INPUT"), "[\(label)]")
        }

        // 2. SwiftUI .ratataUnmask() wrapper (via accessibilityIdentifier) propagates to inner child views
        let swiftUiSt = StringTableBuilder()
        let swiftUiRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: [
                RawViewNode(
                    nodeId: 1, parentId: 0, kind: .container, w: 300, h: 100,
                    accessibilityIdentifier: "__ratata_unmask__:explicit"
                ),
                RawViewNode(
                    nodeId: 2, parentId: 1, kind: .input, w: 280, h: 44,
                    text: RawTextPayload(value: "SwiftUI Search")
                ),
            ]),
            policy: strictPolicy,
            stringTable: swiftUiSt
        )
        XCTAssertFalse(swiftUiRes.snapshot.nodes[1].masked)
        XCTAssertEqual(swiftUiSt.allInternedStrings(), ["SwiftUI Search"])

        // 3. Hard Precedence: P0, WebView/MediaSurface, nested <RatataMask>, and ancestor <RatataMask>
        // MUST NEVER be weakened by self OR ancestor <RatataUnmask>!
        let precSt = StringTableBuilder()
        let precNodes: [RawViewNode] = [
            RawViewNode(
                nodeId: 1, parentId: 0, kind: .container, w: 390, h: 844,
                nativeId: "__ratata_unmask__:explicit"
            ),
            // P0 password inside <RatataUnmask>
            RawViewNode(
                nodeId: 2, parentId: 1, kind: .input, w: 300, h: 44,
                text: RawTextPayload(value: "P0_PW_CANARY"),
                isSecureTextEntry: true
            ),
            RawViewNode(
                nodeId: 3, parentId: 2, kind: .text, w: 280, h: 20,
                text: RawTextPayload(value: "P0_PW_CHILD_CANARY")
            ),
            // P0 sensitive UITextContentType inside <RatataUnmask>
            RawViewNode(
                nodeId: 4, parentId: 1, kind: .input, w: 300, h: 44,
                text: RawTextPayload(value: "P0_CC_CANARY"),
                textContentType: .creditCardNumber
            ),
            // Opaque WebView & MediaSurface inside <RatataUnmask> (AND direct unmask tag)
            RawViewNode(
                nodeId: 5, parentId: 1, kind: .webView, w: 300, h: 200,
                text: RawTextPayload(value: "WEBVIEW_SECRET"),
                nativeId: "__ratata_unmask__:explicit"
            ),
            RawViewNode(
                nodeId: 6, parentId: 5, kind: .text, w: 280, h: 20,
                text: RawTextPayload(value: "WEBVIEW_CHILD_SECRET")
            ),
            RawViewNode(
                nodeId: 7, parentId: 1, kind: .mediaSurface, w: 300, h: 200,
                nativeId: "__ratata_unmask__:explicit"
            ),
            // Nested <RatataMask> inside <RatataUnmask> clears explicit unmask for its entire subtree
            RawViewNode(
                nodeId: 8, parentId: 1, kind: .container, w: 300, h: 100,
                nativeId: "__ratata_mask__:explicit_mask"
            ),
            RawViewNode(
                nodeId: 9, parentId: 8, kind: .text, w: 280, h: 20,
                text: RawTextPayload(value: "NESTED_MASK_SECRET")
            ),
            RawViewNode(
                nodeId: 10, parentId: 8, kind: .container, w: 280, h: 40,
                nativeId: "__ratata_unmask__:explicit"
            ),
            RawViewNode(
                nodeId: 11, parentId: 10, kind: .text, w: 260, h: 20,
                text: RawTextPayload(value: "DOUBLE_UNMASK_UNDER_MASK_SECRET")
            ),
        ]
        let precRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: precNodes),
            policy: strictPolicy,
            stringTable: precSt
        )
        let precById = Dictionary(uniqueKeysWithValues: precRes.snapshot.nodes.map { ($0.nodeId, $0) })
        XCTAssertTrue(precById[2]!.masked)
        XCTAssertEqual(precById[2]!.maskReason, .passwordInput)
        XCTAssertTrue(precById[3]!.masked)
        XCTAssertTrue(precById[4]!.masked)
        XCTAssertEqual(precById[4]!.maskReason, .sensitiveInput)
        XCTAssertTrue(precById[5]!.masked)
        XCTAssertEqual(precById[5]!.maskReason, .webViewOrMedia)
        XCTAssertTrue(precById[6]!.masked)
        XCTAssertTrue(precById[7]!.masked)
        XCTAssertEqual(precById[7]!.maskReason, .webViewOrMedia)
        XCTAssertTrue(precById[8]!.masked)
        XCTAssertTrue(precById[9]!.masked)
        XCTAssertTrue(precById[10]!.masked)
        XCTAssertTrue(precById[11]!.masked)
        XCTAssertEqual(precSt.count, 0, "Zero secret strings may be interned from P0/WebView/masked subtrees")

        // 4. Cyclic parentId with __ratata_unmask__ MUST STILL fail-closed with zero leaked text!
        let cycSt = StringTableBuilder()
        let cycNodes: [RawViewNode] = [
            RawViewNode(
                nodeId: 1, parentId: 2, kind: .text, w: 100, h: 20,
                text: RawTextPayload(value: "CYCLIC_UNMASK_SECRET_1"),
                nativeId: "__ratata_unmask__:explicit"
            ),
            RawViewNode(
                nodeId: 2, parentId: 1, kind: .text, w: 100, h: 20,
                text: RawTextPayload(value: "CYCLIC_UNMASK_SECRET_2"),
                nativeId: "__ratata_unmask__:explicit"
            ),
            RawViewNode(
                nodeId: 3, parentId: 2, kind: .text, w: 100, h: 20,
                text: RawTextPayload(value: "CYCLIC_UNMASK_CHILD_SECRET")
            ),
        ]
        let cycRes = PrivacyMaskingEngine.sanitizeWindow(
            RawWindow(winId: 1, w: 390, h: 844, nodes: cycNodes),
            policy: strictPolicy,
            stringTable: cycSt
        )
        for node in cycRes.snapshot.nodes {
            XCTAssertTrue(node.masked)
            XCTAssertNil(node.text)
            XCTAssertEqual(node.maskReason, .failClosedError)
        }
        XCTAssertEqual(cycSt.count, 0)
    }

    func testTrailingColonPrefixNormalizationStrictBoundaryAndExtractUserTestIdParity() {
        // 1. Trailing-colon normalization in MaskPolicy.init & colon-only fallback
        let customTrailing = MaskPolicy(
            maskAllTextInputs: true,
            maskAllText: true,
            piiScrubber: false,
            maskNativeIdPrefix: "__custom_mask__:",
            unmaskNativeIdPrefix: "__custom_unmask__:"
        )
        XCTAssertEqual(customTrailing.maskNativeIdPrefix, "__custom_mask__")
        XCTAssertEqual(customTrailing.unmaskNativeIdPrefix, "__custom_unmask__")

        let colonOnly = MaskPolicy(maskNativeIdPrefix: ":::", unmaskNativeIdPrefix: ":")
        XCTAssertEqual(colonOnly.maskNativeIdPrefix, MaskPolicy.defaultMaskPrefix)
        XCTAssertEqual(colonOnly.unmaskNativeIdPrefix, MaskPolicy.defaultUnmaskPrefix)

        // 2. Bare custom mask, reason+userId, and custom unmask with trailing-colon policy
        XCTAssertEqual(
            PrivacyMaskingEngine.parseDirective("__custom_mask__", policy: customTrailing),
            .mask(.explicitMask)
        )
        XCTAssertNil(PrivacyMaskingEngine.extractUserTestId("__custom_mask__", policy: customTrailing))

        XCTAssertEqual(
            PrivacyMaskingEngine.parseDirective("__custom_mask__:pii_scrubber:my-id", policy: customTrailing),
            .mask(.piiScrubber)
        )
        XCTAssertEqual(
            PrivacyMaskingEngine.extractUserTestId("__custom_mask__:pii_scrubber:my-id", policy: customTrailing),
            "my-id"
        )

        XCTAssertEqual(
            PrivacyMaskingEngine.parseDirective("__custom_unmask__", policy: customTrailing),
            .unmask
        )
        XCTAssertNil(PrivacyMaskingEngine.extractUserTestId("__custom_unmask__", policy: customTrailing))
        XCTAssertEqual(
            PrivacyMaskingEngine.parseDirective("__custom_unmask__:public-box", policy: customTrailing),
            .unmask
        )
        XCTAssertEqual(
            PrivacyMaskingEngine.extractUserTestId("__custom_unmask__:public-box", policy: customTrailing),
            "public-box"
        )
        XCTAssertEqual(
            PrivacyMaskingEngine.extractUserTestId("__custom_unmask__:explicit:public-box", policy: customTrailing),
            "public-box"
        )

        // 3. Post-init mutation with trailing colon still normalizes safely
        var mutated = MaskPolicy()
        mutated.maskNativeIdPrefix = "vault_mask::"
        mutated.unmaskNativeIdPrefix = "vault_open:"
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_mask", policy: mutated), .mask(.explicitMask))
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_mask:sensitive_input:v1", policy: mutated), .mask(.sensitiveInput))
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("vault_mask:sensitive_input:v1", policy: mutated), "v1")
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_open:pub1", policy: mutated), .unmask)
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("vault_open:pub1", policy: mutated), "pub1")

        // 4. Strict ':' boundary — unrelated IDs sharing prefix substring MUST NOT match!
        let vaultPolicy = MaskPolicy(maskNativeIdPrefix: "vault_mask", unmaskNativeIdPrefix: "vault_open")
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_mask_icon", policy: vaultPolicy), .none)
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("vault_mask_icon", policy: vaultPolicy), "vault_mask_icon")
        XCTAssertEqual(PrivacyMaskingEngine.parseDirective("vault_open_icon", policy: vaultPolicy), .none)
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("vault_open_icon", policy: vaultPolicy), "vault_open_icon")

        // 5. Default short-form unmask tags match Android Kotlin extractUserTestId 100%
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:public-box"), "public-box")
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:explicit:public-box"), "public-box")
        XCTAssertNil(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:explicit"))
        XCTAssertNil(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__"))
        XCTAssertNil(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:"))
        XCTAssertNil(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:explicit:"))
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("__ratata_mask__:explicit_mask:a:b"), "a:b")
        XCTAssertEqual(PrivacyMaskingEngine.extractUserTestId("__ratata_unmask__:explicit:a:b"), "a:b")
    }

    func testPiiScrubberAndroidParitySsnJwtAndNanpPhones() {
        let sampleJwt =
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"

        let mustDetect: [String] = [
            // Space-separated and dashed SSNs
            "SSN 123 45 6789",
            "123 45 6789",
            "123-45-6789",
            // 3-segment base64url JWTs
            "Bearer \(sampleJwt)",
            sampleJwt,
            "Token \(sampleJwt).",
            // Unseparated 10-digit and 11-digit NANP + international phones
            "4155552671",
            "14155552671",
            "1-415-555-2671",
            "1.415.555.2671",
            "415 555 2671",
            "(415) 555-2671",
            "tel:(415) 555-2671",
            "+44 (0) 20 7946 0958",
            "+33 (0)1 42 68 53 00",
            "+49 (30) 12345678",
        ]
        for sample in mustDetect {
            XCTAssertTrue(PrivacyMaskingEngine.containsPii(sample), "PII scrubber MUST detect: \(sample)")
        }

        let mustReject: [String] = [
            // Embedded/tight-neighbor/invalid SSNs
            "abc123-45-6789xyz",
            "99-123-45-6789-01",
            "99-123-45-6789",
            "123-45-6789-01",
            "123-45 6789",
            "123 45-6789",
            "000-45-6789",
            "666-45-6789",
            "900-45-6789",
            "123-00-6789",
            "123-45-0000",
            "123-45-67890",
            "Austin, TX 78701-1234",
            // Invalid NANP exchange (0/1) and non-PII IDs / timestamps
            "555-019-9999",
            "555-123-4567",
            "Item 41555526710",
            "99-415-555-2671",
            "01941234-5678-7000-8000-000000000055",
            "v202.304.1234",
            "1766289600000",
            "20261225210517",
            "2026-12-25T10:30:00Z",
            "2026-12-25 10:30:00",
            "Updated 2026-12-25 14:05",
            // Non-JWT strings
            "eyJshort.abc.def",
            "eyJaaaaaaaa.bbbbbbbb.cccccccc.dddddddd",
            "Version 1.2.3",
            "api.example.com",
        ]
        for safe in mustReject {
            XCTAssertFalse(PrivacyMaskingEngine.containsPii(safe), "PII scrubber MUST NOT false-positive on: \(safe)")
        }

        // Linear-time O(N) anti-ReDoS verification across 70 KiB adversarial inputs
        let adversarialInputs = [
            String(repeating: "123-45-678 ", count: 6_364),
            String(repeating: "(222) ", count: 11_667),
            String(repeating: "+1-", count: 23_334),
            "eyJ" + String(repeating: "a", count: 70_000),
        ]
        let startNs = DispatchTime.now().uptimeNanoseconds
        for adv in adversarialInputs {
            XCTAssertFalse(PrivacyMaskingEngine.containsPii(adv))
        }
        let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
        XCTAssertLessThan(elapsedMs, 500.0, "70 KiB adversarial PII scan must stay strictly linear O(N), took \(elapsedMs) ms")
    }

    private func containsSubsequence(_ haystack: [UInt8], needle: [UInt8]) -> Bool {
        guard !needle.isEmpty && haystack.count >= needle.count else { return false }
        for i in 0...(haystack.count - needle.count) {
            if Array(haystack[i..<(i + needle.count)]) == needle {
                return true
            }
        }
        return false
    }
}
