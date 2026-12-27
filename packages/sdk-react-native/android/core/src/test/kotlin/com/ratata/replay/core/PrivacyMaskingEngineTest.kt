package com.ratata.replay.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PrivacyMaskingEngineTest {

    @Test
    fun `P0 password and sensitive inputs cannot be overridden by config or RatataUnmask`() {
        val permissiveConfig = MaskPolicyConfig(
            maskAllTextInputs = false,
            maskAllText = false,
            maskAllImages = false,
            piiScrubber = false,
        )

        val pwd = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(
                isPasswordInput = true,
                isTextInput = true,
                hasText = true,
                rawText = "MySecretPwd123!",
                nativeIdTag = "__ratata_unmask__:explicit",
                ancestorExplicitUnmask = true,
            ),
            permissiveConfig,
        )
        assertTrue(pwd.masked)
        assertEquals(MaskReason.PASSWORD_INPUT, pwd.maskReason)
        assertNull(pwd.sanitizedText)
        assertTrue(pwd.propagateMaskToChildren)

        val sens = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(
                isSensitiveInput = true,
                isTextInput = true,
                hasText = true,
                rawText = "alice@example.com",
                nativeIdTag = "__ratata_unmask__",
            ),
            permissiveConfig,
        )
        assertTrue(sens.masked)
        assertEquals(MaskReason.SENSITIVE_INPUT, sens.maskReason)
        assertNull(sens.sanitizedText)
    }

    @Test
    fun `RatataMask nativeID parser accepts bare, reason, reason+userNativeId, and unknown reason fallback`() {
        assertEquals(
            NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__"),
        )
        assertEquals(
            NativeIdDirective.Mask(MaskReason.PII_SCRUBBER, null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:pii_scrubber"),
        )
        assertEquals(
            NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, "card_container"),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:explicit_mask:card_container"),
        )
        assertEquals(
            NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, "custom_id"),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:nonexistent_reason:custom_id"),
        )
        assertEquals(
            NativeIdDirective.Unmask(null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__"),
        )
        assertEquals(
            NativeIdDirective.Unmask(null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__:explicit"),
        )
        assertEquals(
            NativeIdDirective.Unmask("public_label"),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__:explicit:public_label"),
        )
    }

    @Test
    fun `trailing-colon setMaskRules prefixes normalize cleanly across all mask and unmask directive formats`() {
        val tsBridgeConfig = MaskPolicyConfig(
            maskAllTextInputs = false,
            maskAllText = true,
            piiScrubber = false,
            maskNativeIdPrefix = "__ratata_mask__:",
            unmaskNativeIdPrefix = "__ratata_unmask__:",
        )
        assertEquals("__ratata_mask__", tsBridgeConfig.normalizedMaskPrefix())
        assertEquals("__ratata_unmask__", tsBridgeConfig.normalizedUnmaskPrefix())

        assertEquals(
            NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__", tsBridgeConfig),
        )
        assertEquals(
            NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:explicit_mask", tsBridgeConfig),
        )
        assertEquals(
            NativeIdDirective.Mask(MaskReason.PII_SCRUBBER, "myId"),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:pii_scrubber:myId", tsBridgeConfig),
        )
        assertEquals(
            NativeIdDirective.Unmask(null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__", tsBridgeConfig),
        )
        assertEquals(
            NativeIdDirective.Unmask(null),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__:explicit", tsBridgeConfig),
        )
        assertEquals(
            NativeIdDirective.Unmask("myId"),
            PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__:explicit:myId", tsBridgeConfig),
        )

        // Full evaluate() check confirms <RatataMask> masks and <RatataUnmask> unmasks under trailing-colon config
        val maskedEval = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "Private card balance", nativeIdTag = "__ratata_mask__:pii_scrubber:myId"),
            tsBridgeConfig.copy(maskAllText = false),
        )
        assertTrue(maskedEval.masked)
        assertEquals(MaskReason.PII_SCRUBBER, maskedEval.maskReason)
        assertNull(maskedEval.sanitizedText)
        assertEquals("myId", maskedEval.cleanedTestId)

        val unmaskedEval = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "Public tagline", nativeIdTag = "__ratata_unmask__:explicit:myId"),
            tsBridgeConfig,
        )
        assertFalse(unmaskedEval.masked)
        assertEquals("Public tagline", unmaskedEval.sanitizedText)
        assertEquals("myId", unmaskedEval.cleanedTestId)

        // Colon-only prefix falls back safely to defaults
        val colonOnly = MaskPolicyConfig(maskNativeIdPrefix = ":::", unmaskNativeIdPrefix = ":")
        assertEquals(MaskPolicyConfig.DEFAULT_MASK_PREFIX, colonOnly.normalizedMaskPrefix())
        assertEquals(MaskPolicyConfig.DEFAULT_UNMASK_PREFIX, colonOnly.normalizedUnmaskPrefix())
    }

    @Test
    fun `ancestor RatataMask unconditionally defeats descendant RatataUnmask`() {
        val childUnderMask = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(
                hasText = true,
                rawText = "Secret inside masked container",
                nativeIdTag = "__ratata_unmask__:explicit:child_id",
                ancestorMasked = true,
                ancestorMaskReason = MaskReason.EXPLICIT_MASK,
            ),
            MaskPolicyConfig(maskAllTextInputs = false, piiScrubber = false),
        )
        assertTrue(childUnderMask.masked)
        assertEquals(MaskReason.EXPLICIT_MASK, childUnderMask.maskReason)
        assertNull(childUnderMask.sanitizedText)
        assertTrue(childUnderMask.propagateMaskToChildren)
        assertEquals("child_id", childUnderMask.cleanedTestId)
    }

    @Test
    fun `RatataUnmask overrides P2 policies when no ancestor mask or P0 applies`() {
        val strictPolicy = MaskPolicyConfig(maskAllText = true, maskAllImages = true, piiScrubber = true)
        val unmaskedText = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(
                hasText = true,
                rawText = "Safe public banner",
                nativeIdTag = "__ratata_unmask__:explicit",
            ),
            strictPolicy,
        )
        assertFalse(unmaskedText.masked)
        assertEquals("Safe public banner", unmaskedText.sanitizedText)
    }

    @Test
    fun `P1 WebView and MediaSurface remain masked under direct and ancestor RatataUnmask while non-P0 text input and image unmask`() {
        val strictPolicy = MaskPolicyConfig(
            maskAllTextInputs = true,
            maskAllText = true,
            maskAllImages = true,
            piiScrubber = true,
        )
        val permissivePolicy = MaskPolicyConfig(
            maskAllTextInputs = false,
            maskAllText = false,
            maskAllImages = false,
            piiScrubber = false,
        )

        for (policy in listOf(strictPolicy, permissivePolicy)) {
            // Direct <RatataUnmask> on WebView / MediaSurface MUST remain masked
            val directExplicit = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    isWebViewOrMedia = true,
                    nativeIdTag = "__ratata_unmask__:explicit:embedded_web",
                ),
                policy,
            )
            assertTrue(directExplicit.masked)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, directExplicit.maskReason)
            assertNull(directExplicit.sanitizedText)
            assertTrue(directExplicit.propagateMaskToChildren)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, directExplicit.propagateMaskReason)
            assertFalse(directExplicit.propagateExplicitUnmask)
            assertEquals("embedded_web", directExplicit.cleanedTestId)

            val directBare = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    isWebViewOrMedia = true,
                    nativeIdTag = "__ratata_unmask__",
                ),
                policy,
            )
            assertTrue(directBare.masked)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, directBare.maskReason)
            assertNull(directBare.sanitizedText)
            assertFalse(directBare.propagateExplicitUnmask)

            // Ancestor <RatataUnmask> wrapper MUST NOT unmask WebView / MediaSurface
            val ancestorWrapped = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    isWebViewOrMedia = true,
                    ancestorExplicitUnmask = true,
                ),
                policy,
            )
            assertTrue(ancestorWrapped.masked)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, ancestorWrapped.maskReason)
            assertNull(ancestorWrapped.sanitizedText)
            assertTrue(ancestorWrapped.propagateMaskToChildren)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, ancestorWrapped.propagateMaskReason)
            assertFalse(ancestorWrapped.propagateExplicitUnmask)

            // Both direct and ancestor <RatataUnmask> combined MUST STILL remain masked
            val bothUnmask = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    isWebViewOrMedia = true,
                    nativeIdTag = "__ratata_unmask__:explicit",
                    ancestorExplicitUnmask = true,
                ),
                policy,
            )
            assertTrue(bothUnmask.masked)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, bothUnmask.maskReason)
            assertNull(bothUnmask.sanitizedText)
            assertFalse(bothUnmask.propagateExplicitUnmask)
        }

        // Verify <RatataUnmask> (both direct and ancestor wrapper) STILL unmasks normal non-P0 TEXT, INPUT, and IMAGE
        for (useAncestor in listOf(false, true)) {
            val tag = if (useAncestor) null else "__ratata_unmask__:explicit"
            val textDecision = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    hasText = true,
                    rawText = "Public Promo Banner",
                    nativeIdTag = tag,
                    ancestorExplicitUnmask = useAncestor,
                ),
                strictPolicy,
            )
            assertFalse(textDecision.masked)
            assertNull(textDecision.maskReason)
            assertEquals("Public Promo Banner", textDecision.sanitizedText)
            assertTrue(textDecision.propagateExplicitUnmask)

            val inputDecision = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    isTextInput = true,
                    hasText = true,
                    rawText = "public search term",
                    nativeIdTag = tag,
                    ancestorExplicitUnmask = useAncestor,
                ),
                strictPolicy,
            )
            assertFalse(inputDecision.masked)
            assertNull(inputDecision.maskReason)
            assertEquals("public search term", inputDecision.sanitizedText)
            assertTrue(inputDecision.propagateExplicitUnmask)

            val imageDecision = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(
                    isImage = true,
                    nativeIdTag = tag,
                    ancestorExplicitUnmask = useAncestor,
                ),
                strictPolicy,
            )
            assertFalse(imageDecision.masked)
            assertNull(imageDecision.maskReason)
            assertTrue(imageDecision.propagateExplicitUnmask)
        }
    }

    @Test
    fun `PII scrubber catches Luhn-valid cards, emails, SSNs, and phones without false-positiving non-Luhn IDs`() {
        // Luhn-valid Visa test number (4111-1111-1111-1111)
        assertTrue(PiiScrubber.containsCreditCard("Card 4111 1111 1111 1111"))
        // Non-Luhn 16-digit order number
        assertFalse(PiiScrubber.containsCreditCard("Order 4111 1111 1111 1112"))
        assertTrue(PiiScrubber.containsEmail("Contact jane.doe+1@acme.co.uk today"))
        assertTrue(PiiScrubber.containsSsn("SSN 123-45-6789"))
        assertTrue(PiiScrubber.containsPhone("Call (415) 555-2671 now"))
        assertFalse(PiiScrubber.containsPii("Checkout total: $49.99"))

        val decision = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "user@secret.io"),
            MaskPolicyConfig(piiScrubber = true),
        )
        assertTrue(decision.masked)
        assertEquals(MaskReason.PII_SCRUBBER, decision.maskReason)
        assertNull(decision.sanitizedText)
    }

    @Test
    fun `password-length invariance proof confirms identical wire bytes and zero canary leaks`() {
        fun buildChunkForPassword(password: String): ByteArray {
            val builder = RtrpChunkBuilder(
                sessionId = "01941234-5678-7000-8000-000000000055",
                compression = Compression.DEFLATE_RAW,
            )
            val decision = PrivacyMaskingEngine.evaluate(
                ViewPrivacySignals(isPasswordInput = true, isTextInput = true, hasText = true, rawText = password),
            )
            val node = WireframeNode(
                nodeId = 1L,
                parentId = 0L,
                kind = NodeKind.INPUT,
                masked = decision.masked,
                x = 16,
                y = 100,
                w = 320,
                h = 44,
                text = decision.sanitizedText?.let { NodeText(builder.internString(it), 16, 0) },
                maskReason = decision.maskReason,
            )
            builder.addRecord(
                1766289600000L,
                RecordPayload.Keyframe(listOf(WindowSnapshot(1L, 0, 0, 0, 360, 800, 0, listOf(node)))),
            )
            return builder.sealChunk(1766289600100L)!!.wireBytes
        }

        val shortPwd = "abc"
        val longPwd = "super_long_64_char_secret_password_canary_0123456789_ABCDEFGHIJK"
        val shortWire = buildChunkForPassword(shortPwd)
        val longWire = buildChunkForPassword(longPwd)

        val proof = RtrpPrivacyVerifier.verifyPasswordLengthInvariance(shortWire, longWire, shortPwd, longPwd)
        assertTrue(proof.ok, "invariance failed: short=${proof.shortPrivacy.violations} long=${proof.longPrivacy.violations}")
        assertTrue(proof.bytesIdentical)
        assertEquals(proof.shortWireLen, proof.longWireLen)
        assertEquals(proof.shortUncompressedLen, proof.longUncompressedLen)
    }

    @Test
    fun `RtrpPrivacyVerifier detects unmasked text inside masked ancestor subtree`() {
        val builder = RtrpChunkBuilder(sessionId = "01941234-5678-7000-8000-000000000066")
        val secretSid = builder.internString("LEAKED_SUBTREE_SECRET")
        builder.addRecord(
            1766289600000L,
            RecordPayload.Keyframe(
                listOf(
                    WindowSnapshot(
                        winId = 1L,
                        winFlags = 0,
                        x = 0, y = 0, w = 360, h = 800, dimAlpha = 0,
                        nodes = listOf(
                            WireframeNode(nodeId = 10L, parentId = 0L, kind = NodeKind.CONTAINER, masked = true, x = 0, y = 0, w = 300, h = 100, maskReason = MaskReason.EXPLICIT_MASK),
                            WireframeNode(nodeId = 11L, parentId = 10L, kind = NodeKind.TEXT, masked = false, x = 10, y = 10, w = 200, h = 30, text = NodeText(secretSid, 14, 0)),
                        ),
                    ),
                ),
            ),
        )
        val bytes = builder.sealChunk(1766289600100L)!!.wireBytes
        val res = RtrpPrivacyVerifier.verifyWirePrivacy(bytes, listOf("LEAKED_SUBTREE_SECRET"))
        assertFalse(res.ok)
        assertTrue(res.violations.any { it.code == RtrpPrivacyVerifier.PrivacyViolationCode.UNMASKED_TEXT_IN_MASKED_SUBTREE })
        assertTrue(res.violations.any { it.code == RtrpPrivacyVerifier.PrivacyViolationCode.CANARY_IN_STRING_TABLE })
    }

    @Test
    fun `PiiScrubber runs in linear time without ReDoS on 4KB and 70KB adversarial inputs and handles edge cases`() {
        // Warm up HotSpot JIT on tiny strings so we measure linear algorithm runtime rather than Tier-0 bytecode startup
        val warmupEmail = "a".repeat(32) + "@" + "b.".repeat(16)
        val warmupCard = "1 ".repeat(32)
        val warmupSsn = "123-45-678 ".repeat(4)
        val warmupPhone = "(222) +1-".repeat(8)
        val warmupJwt = "eyJ" + "a".repeat(64)
        repeat(200) {
            PiiScrubber.containsPii(warmupEmail)
            PiiScrubber.containsPii(warmupCard)
            PiiScrubber.containsPii(warmupSsn)
            PiiScrubber.containsPii(warmupPhone)
            PiiScrubber.containsPii(warmupJwt)
        }

        val email4kb = "a".repeat(2_000) + "@" + "b.".repeat(1_000)
        val email70kb = "1-".repeat(25_000) + "a@" + "b.".repeat(10_000)
        val repeatedAt70kb = "a@".repeat(35_000)
        val card70kb = "1 ".repeat(35_000)
        val ssn70kb = "123-45-678 ".repeat(6_364)
        val phone70kb = "(222) ".repeat(11_667)
        val intlPhone70kb = "+1-".repeat(23_334)
        val jwt70kb = "eyJ" + "a".repeat(70_000)

        // One additional warmup pass over email4kb so C2 compiles long-loop paths before timing
        assertFalse(PiiScrubber.containsPii(email4kb))

        // 1. Original 4,001-byte email ReDoS vector (previously 344–579 ms) must complete well under 100 ms
        val email4kbStartNs = System.nanoTime()
        assertFalse(PiiScrubber.containsEmail(email4kb))
        assertFalse(PiiScrubber.containsPii(email4kb))
        val email4kbMs = (System.nanoTime() - email4kbStartNs) / 1_000_000L
        assertTrue(email4kbMs < 100L, "4KB email ReDoS input must complete in < 100ms (got ${email4kbMs}ms)")

        // 2. Original 70KB email ReDoS vector (previously > 96,000 ms hang!) must complete well under 400 ms
        val email70kbStartNs = System.nanoTime()
        assertFalse(PiiScrubber.containsEmail(email70kb))
        assertFalse(PiiScrubber.containsPii(email70kb))
        val email70kbMs = (System.nanoTime() - email70kbStartNs) / 1_000_000L
        assertTrue(email70kbMs < 400L, "70KB email ReDoS input must complete in < 400ms (got ${email70kbMs}ms)")

        val trailingDots70kb = "a@" + ".".repeat(70_000)
        val trailingDotDash70kb = "a@" + ".-".repeat(35_000)

        // 3. Full adversarial battery across all 5 detectors (containsPii runs email, card, ssn, phone, jwt)
        val adversarialInputs = listOf(
            email4kb,
            email70kb,
            repeatedAt70kb,
            trailingDots70kb,
            trailingDotDash70kb,
            card70kb,
            ssn70kb,
            phone70kb,
            intlPhone70kb,
            jwt70kb,
        )

        val startNs = System.nanoTime()
        for (input in adversarialInputs) {
            assertFalse(PiiScrubber.containsPii(input), "adversarial input must not false-positive containsPii")
        }
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertTrue(
            elapsedMs < 1_000L,
            "All 10 adversarial 4KB–70KB full containsPii scans must complete in < 1000ms total (got ${elapsedMs}ms)",
        )

        // Email positive & negative edge cases
        assertTrue(PiiScrubber.containsEmail("a@b.co"))
        assertTrue(PiiScrubber.containsEmail("a@b.c.de"))
        assertTrue(PiiScrubber.containsEmail("user.name+tag@sub-domain.org"))
        assertTrue(PiiScrubber.containsEmail("Email alice@acme.co."))
        assertTrue(PiiScrubber.containsEmail("a@b.c@d.co"))
        assertFalse(PiiScrubber.containsEmail("a@.com"))
        assertFalse(PiiScrubber.containsEmail("a@b.."))
        assertFalse(PiiScrubber.containsEmail("a@b..com"))
        assertFalse(PiiScrubber.containsEmail("a@b.12"))
        assertFalse(PiiScrubber.containsEmail("a@b.c"))
        assertFalse(PiiScrubber.containsEmail("@acme.com"))
        assertFalse(PiiScrubber.containsEmail("foo @acme.com"))

        // SSN & Phone & JWT positive & negative checks
        assertTrue(PiiScrubber.containsSsn("123-45-6789"))
        assertTrue(PiiScrubber.containsSsn("123 45 6789"))
        assertFalse(PiiScrubber.containsSsn("000-45-6789"))
        assertFalse(PiiScrubber.containsSsn("666-45-6789"))
        assertFalse(PiiScrubber.containsSsn("900-45-6789"))
        assertFalse(PiiScrubber.containsSsn("123-00-6789"))
        assertFalse(PiiScrubber.containsSsn("123-45-0000"))
        assertFalse(PiiScrubber.containsSsn("123-45-67890"))

        assertTrue(PiiScrubber.containsPhone("+44 20 7946 0958"))
        assertTrue(PiiScrubber.containsPhone("+1 (415) 555-2671"))
        assertFalse(PiiScrubber.containsPhone("Order 4111 1111 1111 1112"))

        val sampleJwt =
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
        assertTrue(PiiScrubber.containsJwt(sampleJwt))
        assertTrue(PiiScrubber.containsPii("Bearer $sampleJwt"))
        assertFalse(PiiScrubber.containsJwt("eyJshort.abc.def"))
    }

    @Test
    fun `PiiScrubber containsCreditCard catches Luhn cards preceded by space-separated numbers without false positives`() {
        val bypassVectors = listOf(
            "ZIP 94107 4111-1111-1111-1111",
            "Qty 1 4111 1111 1111 1111",
            "2026 4111-1111-1111-1111",
            "Order 9876543210 4111 1111 1111 1111",
            "41111111111111110000 4111 1111 1111 1111",
            "4111 1111 1111 1111 94107",
            "Amex 3782-822463-10005",
            "4111111111111111",
        )
        for (sample in bypassVectors) {
            assertTrue(PiiScrubber.containsCreditCard(sample), "containsCreditCard must detect card in: $sample")
            assertTrue(PiiScrubber.containsPii(sample), "containsPii must detect card in: $sample")
        }

        // End-to-end PrivacyMaskingEngine evaluation masks bypass string
        val eval = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "ZIP 94107 4111-1111-1111-1111"),
            MaskPolicyConfig(piiScrubber = true),
        )
        assertTrue(eval.masked)
        assertEquals(MaskReason.PII_SCRUBBER, eval.maskReason)
        assertNull(eval.sanitizedText)

        // Negative cases: non-Luhn, <13 digits, 20+ contiguous unseparated digits
        assertFalse(PiiScrubber.containsCreditCard("Order 4111 1111 1111 1112"))
        assertFalse(PiiScrubber.containsCreditCard("123456789012"))
        assertFalse(PiiScrubber.containsCreditCard("41111111111111110000"))
        assertFalse(PiiScrubber.containsCreditCard("1234567890123456789012345"))
    }

    @Test
    fun `PiiScrubber containsPhone detects parenthesized international phones and valid NANP formats without over-masking non-PII IDs`() {
        val validInternationalPhones = listOf(
            "+44 (20) 7946 0958",
            "+44 (0) 20 7946 0958",
            "+49 (30) 1234 5678",
            "+49 (30) 12345678",
            "+33 (1) 42 68 53 00",
            "+33 (0)1 42 68 53 00",
            "+52 (55) 1234 5678",
            "+55 (11) 91234-5678",
            "+81 (3) 1234-5678",
            "+44 20 7946 0958 2026",
            "+1 (415) 555-2671",
            "+1-415-555-2671",
            "+14155552671",
            "Call +44 (0) 20 7946 0958 today.",
            "tel:+33 (0)1 42 68 53 00",
        )
        for (phone in validInternationalPhones) {
            assertTrue(PiiScrubber.containsPhone(phone), "international phone must be detected: $phone")
            assertTrue(PiiScrubber.containsPii(phone), "containsPii must detect international phone: $phone")
        }

        val validNanpPhones = listOf(
            "(415) 555-2671",
            "tel:(415) 555-2671",
            "415-555-2671",
            "415.555.2671",
            "415 555 2671",
            "415 555-2671",
            "4155552671",
            "14155552671",
            "1-415-555-2671",
            "1.415.555.2671",
        )
        for (phone in validNanpPhones) {
            assertTrue(PiiScrubber.containsPhone(phone), "NANP phone must be detected: $phone")
            assertTrue(PiiScrubber.containsPii(phone), "containsPii must detect NANP phone: $phone")
        }

        // End-to-end PrivacyMaskingEngine evaluation masks parenthesized international phone
        val maskedIntl = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "Support: +44 (0) 20 7946 0958"),
            MaskPolicyConfig(piiScrubber = true),
        )
        assertTrue(maskedIntl.masked)
        assertEquals(MaskReason.PII_SCRUBBER, maskedIntl.maskReason)
        assertNull(maskedIntl.sanitizedText)

        val nonPiiStrings = listOf(
            "123456789012",
            "1234567890123456789012345",
            "Order 9876543210123456",
            "Order 4222222222222223",
            "1766289600000",
            "20261225210517",
            "20261225143000",
            "Order #202612250001",
            "SKU-987654321012",
            "Tracking 9400111899223456789012",
            "TXN 849201736452819",
            "Item 41555526710",
            "234-567-890123",
            "1234-567-8901",
            "+1234567890123456",
            "+12345678901234567890",
            "+1-234-567-890-123-4567",
            "+1 (415",
            "+12345",
            "(415-555-2671",
            "415) 555-2671",
            "99-415-555-2671",
            "941234-5678",
            "01941234-5678-7000-8000-000000000055",
            "v202.304.1234",
            "Qty 200\n300\n4000",
        )
        for (sample in nonPiiStrings) {
            assertFalse(PiiScrubber.containsPhone(sample), "non-PII string must NOT match containsPhone: $sample")
            assertFalse(PiiScrubber.containsPii(sample), "non-PII string must NOT match containsPii: $sample")
        }
    }

    @Test
    fun `PiiScrubber containsEmail validates full domains and containsSsn rejects ZIP plus 4 and mixed separators`() {
        val invalidEmails = listOf(
            "a@b..",
            "a@b..com",
            "a@sub.co..com",
            "a@sub.domain.12",
            "a@b.co.1",
            "a@-b.com",
            "foo@-bar.com",
            "a@b-.com",
            "a@-.com",
            ".@b.com",
            "user.@b.com",
            "a@sub.domain.12.",
            "foo@1.2",
            "a@b.c",
            "alice@example.com-thanks",
        )
        for (bad in invalidEmails) {
            assertFalse(PiiScrubber.containsEmail(bad), "invalid email must return false: $bad")
            assertFalse(PiiScrubber.containsPii(bad), "invalid email must not trigger containsPii: $bad")
        }

        val validEmails = listOf(
            "alice@acme.co.",
            "Email alice@acme.co.",
            "Reach me at alice@example.com...",
            "alice@example.com..",
            "alice@example.com-",
            "alice@example.com--",
            "alice@example.com.-.",
            "a@b.co..",
            "user+tag@sub-domain.co.uk",
            "a@b.123.com",
        )
        for (good in validEmails) {
            assertTrue(PiiScrubber.containsEmail(good), "valid email must return true: $good")
            assertTrue(PiiScrubber.containsPii(good), "valid email must trigger containsPii: $good")
        }

        val nonSsns = listOf(
            "Austin, TX 78701-1234",
            "Chicago, IL 60601-1234",
            "Boston, MA 02138-1234",
            "123-45 6789",
            "123 45-6789",
            "99-123-45-6789",
            "123-45-6789-01",
            "123456789",
        )
        for (nonSsn in nonSsns) {
            assertFalse(PiiScrubber.containsSsn(nonSsn), "non-SSN must NOT match containsSsn: $nonSsn")
            assertFalse(PiiScrubber.containsPii(nonSsn), "non-SSN must NOT match containsPii: $nonSsn")
        }

        assertTrue(PiiScrubber.containsSsn("123-45-6789"))
        assertTrue(PiiScrubber.containsSsn("123 45 6789"))
    }

    @Test
    fun `custom setMaskRules prefixes preserve canonical default RatataMask and RatataUnmask with strict colon boundary`() {
        val customConfigs = listOf(
            MaskPolicyConfig(
                maskAllTextInputs = true,
                maskAllText = true,
                maskAllImages = true,
                piiScrubber = true,
                maskNativeIdPrefix = "vault_mask",
                unmaskNativeIdPrefix = "vault_open",
            ),
            MaskPolicyConfig(
                maskAllTextInputs = true,
                maskAllText = true,
                maskAllImages = true,
                piiScrubber = true,
                maskNativeIdPrefix = "vault_mask:",
                unmaskNativeIdPrefix = "vault_open::",
            ),
        )

        for (config in customConfigs) {
            // Canonical default <RatataMask> MUST STILL mask cleanly under custom prefixes!
            assertEquals(
                NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
                PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__", config),
            )
            assertEquals(
                NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
                PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:explicit_mask", config),
            )
            assertEquals(
                NativeIdDirective.Mask(MaskReason.PII_SCRUBBER, "card_box"),
                PrivacyMaskingEngine.parseNativeIdDirective("__ratata_mask__:pii_scrubber:card_box", config),
            )
            assertTrue(PrivacyMaskingEngine.isDirectiveTag("__ratata_mask__:explicit_mask", config))

            // Custom mask prefix ALSO masks cleanly!
            assertEquals(
                NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_mask", config),
            )
            assertEquals(
                NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_mask:explicit_mask", config),
            )
            assertEquals(
                NativeIdDirective.Mask(MaskReason.PII_SCRUBBER, "vault_card"),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_mask:pii_scrubber:vault_card", config),
            )
            assertTrue(PrivacyMaskingEngine.isDirectiveTag("vault_mask:explicit_mask", config))

            // Canonical default <RatataUnmask> MUST STILL unmask cleanly under custom prefixes!
            assertEquals(
                NativeIdDirective.Unmask(null),
                PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__", config),
            )
            assertEquals(
                NativeIdDirective.Unmask(null),
                PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__:explicit", config),
            )
            assertEquals(
                NativeIdDirective.Unmask("public_box"),
                PrivacyMaskingEngine.parseNativeIdDirective("__ratata_unmask__:explicit:public_box", config),
            )
            assertTrue(PrivacyMaskingEngine.isDirectiveTag("__ratata_unmask__:explicit", config))

            // Custom unmask prefix ALSO unmasks cleanly!
            assertEquals(
                NativeIdDirective.Unmask(null),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_open", config),
            )
            assertEquals(
                NativeIdDirective.Unmask(null),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_open:explicit", config),
            )
            assertEquals(
                NativeIdDirective.Unmask("open_box"),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_open:open_box", config),
            )
            assertEquals(
                NativeIdDirective.Unmask("open_box"),
                PrivacyMaskingEngine.parseNativeIdDirective("vault_open:explicit:open_box", config),
            )
            assertTrue(PrivacyMaskingEngine.isDirectiveTag("vault_open:explicit", config))

            // Strict ':' delimiter boundary rejects prefix-like user testIDs!
            for (nonDirective in listOf("vault_mask_icon", "vault_open_icon", "__ratata_mask__extra", "__ratata_unmask__extra")) {
                assertEquals(
                    NativeIdDirective.None,
                    PrivacyMaskingEngine.parseNativeIdDirective(nonDirective, config),
                )
                assertFalse(PrivacyMaskingEngine.isDirectiveTag(nonDirective, config))
                val evalNonDir = PrivacyMaskingEngine.evaluate(
                    ViewPrivacySignals(hasText = true, rawText = "Icon Label", nativeIdTag = nonDirective),
                    config.copy(maskAllText = false, piiScrubber = false),
                )
                assertFalse(evalNonDir.masked)
                assertEquals("Icon Label", evalNonDir.sanitizedText)
                assertEquals(nonDirective, evalNonDir.cleanedTestId)
            }

            // End-to-end evaluate() check: default <RatataMask> & custom vault_mask mask even under permissive policy
            val permissiveCustom = config.copy(
                maskAllTextInputs = false,
                maskAllText = false,
                maskAllImages = false,
                piiScrubber = false,
            )
            for (maskTag in listOf("__ratata_mask__:explicit_mask", "vault_mask:explicit_mask")) {
                val res = PrivacyMaskingEngine.evaluate(
                    ViewPrivacySignals(hasText = true, rawText = "SECRET_ACCOUNT_NUM", nativeIdTag = maskTag),
                    permissiveCustom,
                )
                assertTrue(res.masked)
                assertEquals(MaskReason.EXPLICIT_MASK, res.maskReason)
                assertNull(res.sanitizedText)
                assertNull(res.cleanedTestId)
                assertTrue(res.propagateMaskToChildren)
            }

            // End-to-end evaluate() check: default <RatataUnmask> & custom vault_open unmask under strict policy
            for (unmaskTag in listOf("__ratata_unmask__:explicit", "vault_open:explicit")) {
                val res = PrivacyMaskingEngine.evaluate(
                    ViewPrivacySignals(hasText = true, rawText = "Public Header", nativeIdTag = unmaskTag),
                    config,
                )
                assertFalse(res.masked)
                assertNull(res.maskReason)
                assertEquals("Public Header", res.sanitizedText)
                assertNull(res.cleanedTestId)
                assertTrue(res.propagateExplicitUnmask)
            }
        }
    }

    @Test
    fun `P2 masked policies propagate mask to children and pass RtrpPrivacyVerifier with zero violations`() {
        val imgPolicy = MaskPolicyConfig(maskAllImages = true, maskAllText = false, piiScrubber = true)
        val imgDecision = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(isImage = true),
            imgPolicy,
        )
        assertTrue(imgDecision.masked)
        assertEquals(MaskReason.ALL_IMAGES_POLICY, imgDecision.maskReason)
        assertTrue(imgDecision.propagateMaskToChildren)
        assertEquals(MaskReason.ALL_IMAGES_POLICY, imgDecision.propagateMaskReason)
        assertFalse(imgDecision.propagateExplicitUnmask)

        val allTextPolicy = MaskPolicyConfig(maskAllImages = false, maskAllText = true, piiScrubber = false)
        val allTextDecision = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "Sensitive Label"),
            allTextPolicy,
        )
        assertTrue(allTextDecision.masked)
        assertEquals(MaskReason.ALL_TEXT_POLICY, allTextDecision.maskReason)
        assertTrue(allTextDecision.propagateMaskToChildren)
        assertEquals(MaskReason.ALL_TEXT_POLICY, allTextDecision.propagateMaskReason)
        assertFalse(allTextDecision.propagateExplicitUnmask)

        val piiDecision = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(hasText = true, rawText = "Reach me at alice@example.com..."),
            imgPolicy,
        )
        assertTrue(piiDecision.masked)
        assertEquals(MaskReason.PII_SCRUBBER, piiDecision.maskReason)
        assertNull(piiDecision.sanitizedText)
        assertTrue(piiDecision.propagateMaskToChildren)
        assertEquals(MaskReason.PII_SCRUBBER, piiDecision.propagateMaskReason)
        assertFalse(piiDecision.propagateExplicitUnmask)

        // Child text nodes under P2-masked IMAGE and PII_SCRUBBER parents MUST inherit mask & reason
        // even if a child carries <RatataUnmask> (matching iOS Swift & RtrpPrivacyVerifier invariant).
        val overlayUnderImage = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(
                hasText = true,
                rawText = "Overlay label inside masked image",
                ancestorMasked = imgDecision.propagateMaskToChildren,
                ancestorMaskReason = imgDecision.propagateMaskReason,
            ),
            imgPolicy,
        )
        assertTrue(overlayUnderImage.masked)
        assertEquals(MaskReason.ALL_IMAGES_POLICY, overlayUnderImage.maskReason)
        assertNull(overlayUnderImage.sanitizedText)
        assertTrue(overlayUnderImage.propagateMaskToChildren)
        assertEquals(MaskReason.ALL_IMAGES_POLICY, overlayUnderImage.propagateMaskReason)

        val childUnderPii = PrivacyMaskingEngine.evaluate(
            ViewPrivacySignals(
                hasText = true,
                rawText = "Child text under PII node",
                nativeIdTag = "__ratata_unmask__:explicit",
                ancestorMasked = piiDecision.propagateMaskToChildren,
                ancestorMaskReason = piiDecision.propagateMaskReason,
            ),
            imgPolicy,
        )
        assertTrue(childUnderPii.masked)
        assertEquals(MaskReason.PII_SCRUBBER, childUnderPii.maskReason)
        assertNull(childUnderPii.sanitizedText)
        assertTrue(childUnderPii.propagateMaskToChildren)
        assertEquals(MaskReason.PII_SCRUBBER, childUnderPii.propagateMaskReason)

        // Seal the full tree into an RTRP wire chunk and verify RtrpPrivacyVerifier passes with 0 violations!
        val builder = RtrpChunkBuilder(sessionId = "01941234-5678-7000-8000-000000000077")
        val nodes = listOf(
            WireframeNode(nodeId = 1L, parentId = 0L, kind = NodeKind.CONTAINER, masked = false, x = 0, y = 0, w = 360, h = 800),
            WireframeNode(
                nodeId = 2L,
                parentId = 1L,
                kind = NodeKind.IMAGE,
                masked = imgDecision.masked,
                x = 10, y = 10, w = 200, h = 100,
                maskReason = imgDecision.maskReason,
            ),
            WireframeNode(
                nodeId = 3L,
                parentId = 2L,
                kind = NodeKind.TEXT,
                masked = overlayUnderImage.masked,
                x = 20, y = 20, w = 150, h = 30,
                text = overlayUnderImage.sanitizedText?.let { NodeText(builder.internString(it), 14, 0) },
                maskReason = overlayUnderImage.maskReason,
            ),
            WireframeNode(
                nodeId = 4L,
                parentId = 1L,
                kind = NodeKind.TEXT,
                masked = piiDecision.masked,
                x = 10, y = 120, w = 240, h = 40,
                text = piiDecision.sanitizedText?.let { NodeText(builder.internString(it), 14, 0) },
                maskReason = piiDecision.maskReason,
            ),
            WireframeNode(
                nodeId = 5L,
                parentId = 4L,
                kind = NodeKind.TEXT,
                masked = childUnderPii.masked,
                x = 20, y = 130, w = 200, h = 24,
                text = childUnderPii.sanitizedText?.let { NodeText(builder.internString(it), 14, 0) },
                maskReason = childUnderPii.maskReason,
            ),
        )
        builder.addRecord(
            1766289600000L,
            RecordPayload.Keyframe(
                listOf(WindowSnapshot(winId = 1L, winFlags = RtrpConstants.WIN_FLAG_FOCUSED, x = 0, y = 0, w = 360, h = 800, dimAlpha = 0, nodes = nodes)),
            ),
        )
        val wireBytes = builder.sealChunk(1766289600100L)!!.wireBytes
        val canaries = listOf(
            "Overlay label inside masked image",
            "Reach me at alice@example.com...",
            "alice@example.com",
            "Child text under PII node",
        )
        val decoded = RtrpCodec.decodeChunk(wireBytes)
        val chunkPrivacy = RtrpPrivacyVerifier.verifyChunkPrivacy(decoded, canaries)
        assertTrue(chunkPrivacy.ok, "verifyChunkPrivacy failed: ${chunkPrivacy.violations}")
        assertEquals(0, chunkPrivacy.violations.size)

        val wirePrivacy = RtrpPrivacyVerifier.verifyWirePrivacy(wireBytes, canaries)
        assertTrue(wirePrivacy.ok, "verifyWirePrivacy failed: ${wirePrivacy.violations}")
        assertEquals(0, wirePrivacy.violations.size)
    }
}
