package com.ratata.reactnative

import android.app.Activity
import android.graphics.Color
import android.os.Build
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.ratata.replay.core.Compression
import com.ratata.replay.core.MaskPolicyConfig
import com.ratata.replay.core.MaskReason
import com.ratata.replay.core.NodeKind
import com.ratata.replay.core.NodePool
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.RtrpChunkBuilder
import com.ratata.replay.core.RtrpCodec
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.RtrpPrivacyVerifier
import com.ratata.replay.core.StringTableBuilder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AndroidViewExtractorRobolectricTest {

    private fun layoutView(view: View, w: Int, h: Int) {
        view.measure(
            View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY),
        )
        view.layout(0, 0, w, h)
    }

    @Test
    fun masksPasswordsSensitiveInputsWebViewAndDisambiguatesUriVsNumberPassword() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        val textPwd = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText("CANARY_TEXT_PWD")
        }
        val numPwd = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            setText("998877")
        }
        // 0x10 bitmask collision check: TYPE_TEXT_VARIATION_URI == 0x10 == TYPE_NUMBER_VARIATION_PASSWORD!
        val uriField = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText("https://ratata.dev")
        }
        val emailField = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
            setText("CANARY_EMAIL@example.com")
        }
        val phoneField = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_PHONE
            setText("555-0199")
        }
        val defaultInput = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT
            setText("CANARY_DEFAULT_INPUT")
        }
        val transformPwd = TextView(activity).apply {
            transformationMethod = PasswordTransformationMethod.getInstance()
            text = "CANARY_TRANSFORM_PWD"
        }
        val webView = WebView(activity)
        val publicLabel = TextView(activity).apply {
            text = "Welcome to Ratata"
            setTextColor(Color.BLACK)
        }

        listOf(textPwd, numPwd, uriField, emailField, phoneField, defaultInput, transformPwd, webView, publicLabel)
            .forEach { root.addView(it, LinearLayout.LayoutParams(300, 48)) }

        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        // Test with maskAllTextInputs = false specifically to verify URI is NOT misclassified as password!
        val res = extractor.extractActivity(
            activity = activity,
            pool = pool,
            policy = MaskPolicyConfig(maskAllTextInputs = false, piiScrubber = true),
        )
        assertFalse(res.budgetExceeded)

        val nodes = (0 until pool.activeCount).map {
            val st = StringTableBuilder()
            val slot = pool.activeNodeAt(it)
            Pair(slot.toWireframeNode(st), slot.textValue)
        }

        // Verify URI field was NOT classified as password!
        val uriNode = nodes.find { it.second == "https://ratata.dev" }
        assertNotNull("TYPE_TEXT_VARIATION_URI must NOT collide with TYPE_NUMBER_VARIATION_PASSWORD", uriNode)
        assertFalse(uriNode!!.first.masked)

        // Verify P0 passwords & sensitive inputs are masked with ZERO text!
        val allTexts = nodes.mapNotNull { it.second }
        assertFalse(allTexts.any { it.contains("CANARY_TEXT_PWD") })
        assertFalse(allTexts.any { it.contains("998877") })
        assertFalse(allTexts.any { it.contains("CANARY_EMAIL") })
        assertFalse(allTexts.any { it.contains("555-0199") })
        assertFalse(allTexts.any { it.contains("CANARY_TRANSFORM_PWD") })

        // Verify WebView masked by P1
        val webNode = nodes.find { it.first.kind == NodeKind.WEB_VIEW }
        assertNotNull(webNode)
        assertTrue(webNode!!.first.masked)
        assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, webNode.first.maskReason)

        // Verify public label captured cleanly
        assertTrue(allTexts.contains("Welcome to Ratata"))

        // Now test default policy (maskAllTextInputs = true): defaultInput & URI both masked as TEXT_INPUT_DEFAULT
        val resDefault = extractor.extractActivity(activity = activity, pool = pool, policy = MaskPolicyConfig())
        assertFalse(resDefault.budgetExceeded)
        val defaultTexts = (0 until pool.activeCount).mapNotNull { pool.activeNodeAt(it).textValue }
        assertFalse(defaultTexts.any { it.contains("CANARY_DEFAULT_INPUT") })
        assertFalse(defaultTexts.any { it.contains("https://ratata.dev") })
    }

    @Test
    fun ratataMaskPropagatesToSubtreeDefeatingNestedUnmaskAndP0NeverUnmasks() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        val maskedGroup = FrameLayout(activity).apply {
            setTag(R.id.ratata_mask_tag, "__ratata_mask__:explicit_mask:billing_box")
        }
        val nestedUnmaskAttempt = TextView(activity).apply {
            tag = "__ratata_unmask__:explicit"
            text = "CANARY_SUBTREE_SECRET"
        }
        maskedGroup.addView(nestedUnmaskAttempt)

        val p0UnmaskAttempt = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            tag = "__ratata_unmask__:explicit"
            setText("CANARY_P0_SECRET")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            p0UnmaskAttempt.setAutofillHints(View.AUTOFILL_HINT_PASSWORD)
        }

        val publicUnmaskedUnderAllText = TextView(activity).apply {
            tag = "__ratata_unmask__:explicit:banner"
            text = "Public Banner"
        }

        root.addView(maskedGroup)
        root.addView(p0UnmaskAttempt)
        root.addView(publicUnmaskedUnderAllText)
        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        extractor.extractActivity(
            activity = activity,
            pool = pool,
            policy = MaskPolicyConfig(maskAllText = true),
        )

        val texts = (0 until pool.activeCount).mapNotNull { pool.activeNodeAt(it).textValue }
        assertFalse("ancestor <RatataMask> must defeat descendant <RatataUnmask>", texts.contains("CANARY_SUBTREE_SECRET"))
        assertFalse("P0 password must defeat <RatataUnmask>", texts.contains("CANARY_P0_SECRET"))
        assertTrue("<RatataUnmask> should allow unmasked public label under P2 maskAllText", texts.contains("Public Banner"))

        // Verify contentDescription was NEVER touched
        assertNull(maskedGroup.contentDescription)
        assertNull(nestedUnmaskAttempt.contentDescription)
    }

    @Test
    fun flagSecureWindowEmitsZeroNodes() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val root = LinearLayout(activity)
        root.addView(TextView(activity).apply { text = "SECRET_BANK_BALANCE" })
        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val res = extractor.extractActivity(activity, pool)

        assertEquals(1, res.windows.size)
        assertTrue(res.windows[0].isSecure)
        assertEquals(0, res.windows[0].nodeCount)
        assertEquals(0, pool.activeCount)
    }

    @Test
    fun passwordLengthInvarianceProofAcrossTwoRealRobolectricActivities() {
        fun captureScreenWithPassword(secretPassword: String): ByteArray {
            val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
            val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            val title = TextView(activity).apply { text = "Sign In" }
            val pwd = EditText(activity).apply {
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                setText(secretPassword)
            }
            root.addView(title, LinearLayout.LayoutParams(300, 48))
            root.addView(pwd, LinearLayout.LayoutParams(300, 48))
            activity.setContentView(root)
            layoutView(activity.window.decorView, 360, 800)

            val extractor = AndroidViewExtractor(nanoClock = { 0L })
            val pool = NodePool()
            val extracted = extractor.extractActivity(activity, pool)
            val builder = RtrpChunkBuilder(
                sessionId = "01941234-5678-7000-8000-000000000111",
                windowId = RtrpConstants.ZERO_UUID,
                compression = Compression.DEFLATE_RAW,
            )
            builder.setViewport(extracted.viewportW, extracted.viewportH, extracted.densityX100, extracted.orientation)
            val st = builder.stringTableBuilder
            val nodes = (0 until pool.activeCount).map { pool.activeNodeAt(it).toWireframeNode(st) }
            val win = extracted.windows.single()
            builder.addRecord(
                1766289600000L,
                RecordPayload.Keyframe(
                    listOf(
                        com.ratata.replay.core.WindowSnapshot(
                            win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, nodes,
                        ),
                    ),
                ),
            )
            return builder.sealChunk(1766289600100L)!!.wireBytes
        }

        val shortCanary = "abc"
        val longCanary = "a_very_long_64_char_secret_password_canary_0123456789_ABCDEFGHIJ"
        val shortWire = captureScreenWithPassword(shortCanary)
        val longWire = captureScreenWithPassword(longCanary)

        val proof = RtrpPrivacyVerifier.verifyPasswordLengthInvariance(shortWire, longWire, shortCanary, longCanary)
        assertTrue("password-length invariance failed: short=${proof.shortPrivacy.violations} long=${proof.longPrivacy.violations}", proof.ok)
        assertTrue("two wire chunks must be byte-identical", proof.bytesIdentical)
        assertEquals(proof.shortWireLen, proof.longWireLen)
        assertEquals(proof.shortUncompressedLen, proof.longUncompressedLen)
    }

    @Test
    fun adjustPanLocationInWindowTracksOffsetAndFailClosedMasksThrowingView() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = FrameLayout(activity)
        val pannedChild = TextView(activity).apply { text = "Panned Input Label" }
        val failingContainer = FrameLayout(activity).apply {
            addView(TextView(activity).apply { text = "CANARY_INSIDE_FAILING_SUBTREE" })
        }
        root.addView(pannedChild, FrameLayout.LayoutParams(200, 40).apply { topMargin = 120; leftMargin = 24 })
        root.addView(failingContainer, FrameLayout.LayoutParams(200, 80).apply { topMargin = 200 })
        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        // Simulate adjustPan vertical shift via translation
        pannedChild.translationY = -40f

        val extractor = AndroidViewExtractor(
            nanoClock = { 0L },
            viewInspectorHook = { v ->
                if (v === failingContainer) {
                    throw RuntimeException("simulated OEM view failure")
                }
            },
        )
        val pool = NodePool()
        val res = extractor.extractActivity(activity, pool)
        assertFalse(res.budgetExceeded)

        val nodes = (0 until pool.activeCount).map { pool.activeNodeAt(it) }
        val pannedNode = nodes.find { it.textValue == "Panned Input Label" }
        assertNotNull(pannedNode)
        // getLocationInWindow includes translationY = -40 on topMargin 120 -> y should reflect shifted window pos
        val loc = IntArray(2)
        pannedChild.getLocationInWindow(loc)
        val density = activity.resources.displayMetrics.density
        assertEquals(Math.round(loc[1] / density), pannedNode!!.y)

        // Failing container emitted fail-closed MASKED node and skipped subtree!
        val failNode = nodes.find { it.maskReason == MaskReason.FAIL_CLOSED_ERROR }
        assertNotNull("throwing view must emit FAIL_CLOSED_ERROR masked node", failNode)
        assertEquals(NodeKind.MASKED, failNode!!.kind)
        assertTrue(failNode.masked)
        assertNull(failNode.textValue)
        assertFalse(nodes.any { it.textValue == "CANARY_INSIDE_FAILING_SUBTREE" })

        // Verify resulting chunk passes full RTRP decode + privacy verifier
        val builder = RtrpChunkBuilder(sessionId = "01941234-5678-7000-8000-000000000112")
        val st = builder.stringTableBuilder
        val wireNodes = nodes.map { it.toWireframeNode(st) }
        val win = res.windows.single()
        builder.addRecord(
            1766289600000L,
            RecordPayload.Keyframe(
                listOf(com.ratata.replay.core.WindowSnapshot(win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, wireNodes)),
            ),
        )
        val bytes = builder.sealChunk(1766289600100L)!!.wireBytes
        val decoded = RtrpCodec.decodeChunk(bytes)
        assertNotNull(decoded)
        assertTrue(RtrpPrivacyVerifier.verifyWirePrivacy(bytes, listOf("CANARY_INSIDE_FAILING_SUBTREE")).ok)
    }

    @Test
    fun enforcesFourMillisecondWalkBudgetEverySixteenNodes() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        repeat(24) { idx ->
            root.addView(TextView(activity).apply { text = "Item $idx" })
        }
        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        var fakeNs = 0L
        var calls = 0
        val extractor = AndroidViewExtractor(
            nanoClock = {
                calls++
                // startNs = 0, first 16-node check jumps to 5_000_000 ns (> 4 ms budget)
                if (calls >= 2) fakeNs = 5_000_000L
                fakeNs
            },
        )
        val pool = NodePool()
        val res = extractor.extractActivity(activity, pool)
        assertTrue("walk exceeding 4ms budget must abort cleanly", res.budgetExceeded)
        assertEquals(0, pool.activeCount)
        assertTrue(res.windows.isEmpty())
    }

    @Test
    fun failClosedRollsBackChildrenAndMasksViewGroupWhenChildCountOrGetChildAtThrows() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        var armThrows = false

        val throwingChildCountGroup = object : FrameLayout(activity) {
            override fun getChildCount(): Int {
                if (armThrows) throw RuntimeException("simulated OEM getChildCount crash")
                return super.getChildCount()
            }
        }.apply {
            addView(TextView(activity).apply { text = "CANARY_CHILD_COUNT_THROW" })
        }

        val throwingFirstChildGroup = object : FrameLayout(activity) {
            override fun getChildAt(index: Int): View? {
                if (armThrows && index == 0) throw AssertionError("simulated getChildAt(0) crash")
                return super.getChildAt(index)
            }
        }.apply {
            addView(TextView(activity).apply { text = "CANARY_GET_CHILD_0_THROW" })
        }

        val throwingSecondChildGroup = object : LinearLayout(activity) {
            override fun getChildAt(index: Int): View? {
                if (armThrows && index == 1) throw RuntimeException("simulated getChildAt(1) crash")
                return super.getChildAt(index)
            }
        }.apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(activity).apply { text = "CANARY_CHILD_0_MUST_ROLLBACK" })
            addView(TextView(activity).apply { text = "CANARY_CHILD_1_THROWS" })
            addView(TextView(activity).apply { text = "CANARY_CHILD_2_MUST_SKIP" })
        }

        root.addView(throwingChildCountGroup, LinearLayout.LayoutParams(280, 60))
        root.addView(throwingFirstChildGroup, LinearLayout.LayoutParams(280, 60))
        root.addView(throwingSecondChildGroup, LinearLayout.LayoutParams(280, 120))
        root.addView(TextView(activity).apply { text = "Safe Sibling Label" }, LinearLayout.LayoutParams(280, 40))

        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        armThrows = true
        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val res = extractor.extractActivity(activity, pool)
        assertFalse(res.budgetExceeded)

        val nodes = (0 until pool.activeCount).map { pool.activeNodeAt(it) }
        val texts = nodes.mapNotNull { it.textValue }

        val failClosedNodes = nodes.filter { it.maskReason == MaskReason.FAIL_CLOSED_ERROR }
        assertEquals("all 3 throwing ViewGroups must emit FAIL_CLOSED_ERROR masked nodes", 3, failClosedNodes.size)
        for (fc in failClosedNodes) {
            assertEquals(NodeKind.MASKED, fc.kind)
            assertTrue(fc.masked)
            assertNull(fc.textValue)
        }
        assertEquals(
            "all 3 throwing ViewGroups must record FAIL_CLOSED_ERROR MaskBoxes for tile redaction",
            3,
            res.maskedBoxes.count { it.reason == MaskReason.FAIL_CLOSED_ERROR },
        )

        // Child 0 of throwingSecondChildGroup MUST be rolled back; child 2 MUST be skipped!
        val canaries = listOf(
            "CANARY_CHILD_COUNT_THROW",
            "CANARY_GET_CHILD_0_THROW",
            "CANARY_CHILD_0_MUST_ROLLBACK",
            "CANARY_CHILD_1_THROWS",
            "CANARY_CHILD_2_MUST_SKIP",
        )
        for (c in canaries) {
            assertFalse("canary leaked into wireframe: $c", texts.contains(c))
        }
        assertTrue("safe sibling after throwing groups must still be captured", texts.contains("Safe Sibling Label"))

        // Encode into wire chunk and prove RtrpPrivacyVerifier (including checkMaskedSubtreePropagation) passes!
        val builder = RtrpChunkBuilder(sessionId = "01941234-5678-7000-8000-000000000115")
        val st = builder.stringTableBuilder
        val wireNodes = nodes.map { it.toWireframeNode(st) }
        val win = res.windows.single()
        builder.addRecord(
            1766289600000L,
            RecordPayload.Keyframe(
                listOf(com.ratata.replay.core.WindowSnapshot(win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, wireNodes)),
            ),
        )
        val wireBytes = builder.sealChunk(1766289600100L)!!.wireBytes
        val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(wireBytes, canaries)
        assertTrue("privacy violation: ${privacyRes.violations}", privacyRes.ok)
    }

    @Test
    fun scrolledPasswordEditTextSuppressesScrollOffsetPreservingByteIdenticalWireChunks() {
        fun capturePasswordWithScroll(secret: String, scrollX: Int): ByteArray {
            val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
            val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            val pwd = EditText(activity).apply {
                isSingleLine = true
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                setText(secret)
            }
            root.addView(pwd, LinearLayout.LayoutParams(300, 48))
            activity.setContentView(root)
            layoutView(activity.window.decorView, 360, 800)
            pwd.scrollTo(scrollX, 0)

            val extractor = AndroidViewExtractor(nanoClock = { 0L })
            val pool = NodePool()
            val extracted = extractor.extractActivity(activity, pool)
            val builder = RtrpChunkBuilder(
                sessionId = "01941234-5678-7000-8000-000000000116",
                windowId = RtrpConstants.ZERO_UUID,
                compression = Compression.DEFLATE_RAW,
            )
            builder.setViewport(extracted.viewportW, extracted.viewportH, extracted.densityX100, extracted.orientation)
            val st = builder.stringTableBuilder
            val nodes = (0 until pool.activeCount).map { pool.activeNodeAt(it).toWireframeNode(st) }
            // Masked password input MUST NEVER emit scroll offset!
            val pwdNode = nodes.find { it.kind == NodeKind.INPUT }
            assertNotNull(pwdNode)
            assertTrue(pwdNode!!.masked)
            assertNull("masked node must suppress scrollX/scrollY to eliminate password-length side-channel", pwdNode.scroll)

            val win = extracted.windows.single()
            builder.addRecord(
                1766289600000L,
                RecordPayload.Keyframe(
                    listOf(com.ratata.replay.core.WindowSnapshot(win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, nodes)),
                ),
            )
            return builder.sealChunk(1766289600100L)!!.wireBytes
        }

        val shortPwd = "z9Q"
        val longPwd = "Q9z_scrolled_password_canary_".repeat(6)
        val shortWire = capturePasswordWithScroll(shortPwd, scrollX = 0)
        val longWire = capturePasswordWithScroll(longPwd, scrollX = 420)

        val proof = RtrpPrivacyVerifier.verifyPasswordLengthInvariance(shortWire, longWire, shortPwd, longPwd)
        assertTrue("invariance failed: short=${proof.shortPrivacy.violations} long=${proof.longPrivacy.violations}", proof.ok)
        assertTrue("horizontally scrolled password EditText must remain byte-identical", proof.bytesIdentical)
        assertEquals(proof.shortWireLen, proof.longWireLen)
        assertEquals(proof.shortUncompressedLen, proof.longUncompressedLen)

        // Also assert 1-char ("a", scrollX = 0) vs 150-char ("x".repeat(150), scrollX = 420) are byte-identical!
        val oneCharWire = capturePasswordWithScroll("a", scrollX = 0)
        val long150Wire = capturePasswordWithScroll("x".repeat(150), scrollX = 420)
        assertTrue("1-char vs 150-char scrolled password chunks must be byte-identical", oneCharWire.contentEquals(long150Wire))
        assertTrue("all password lengths must produce byte-identical wire chunks", shortWire.contentEquals(oneCharWire))
    }

    @Test
    fun api26AutofillHintsProtectNonTextViewContainersAndOfficialNameConstantUnderPermissivePolicy() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        val ccContainer = FrameLayout(activity).apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setAutofillHints(View.AUTOFILL_HINT_CREDIT_CARD_NUMBER)
            }
            addView(
                TextView(activity).apply {
                    tag = "__ratata_unmask__:explicit"
                    text = "CANARY_CONTAINER_CC_LABEL"
                },
            )
        }
        val otpContainer = FrameLayout(activity).apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setAutofillHints("smsOTPCode")
            }
            addView(TextView(activity).apply { text = "CANARY_CONTAINER_OTP_LABEL" })
        }
        val nameInput = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setAutofillHints(View.AUTOFILL_HINT_NAME)
            }
            setText("CANARY_FULL_NAME_JOHN_DOE")
        }
        val safeLabel = TextView(activity).apply { text = "Safe Non-Sensitive Header" }

        root.addView(ccContainer, LinearLayout.LayoutParams(300, 48))
        root.addView(otpContainer, LinearLayout.LayoutParams(300, 48))
        root.addView(nameInput, LinearLayout.LayoutParams(300, 48))
        root.addView(safeLabel, LinearLayout.LayoutParams(300, 48))
        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val permissivePolicy = MaskPolicyConfig(
            maskAllTextInputs = false,
            maskAllText = false,
            maskAllImages = false,
            piiScrubber = false,
        )
        val res = extractor.extractActivity(activity, pool, policy = permissivePolicy)
        assertFalse(res.budgetExceeded)

        val nodes = (0 until pool.activeCount).map { pool.activeNodeAt(it) }
        val texts = nodes.mapNotNull { it.textValue }
        val canaries = listOf("CANARY_CONTAINER_CC_LABEL", "CANARY_CONTAINER_OTP_LABEL", "CANARY_FULL_NAME_JOHN_DOE")
        for (c in canaries) {
            assertFalse("P0 autofillHints canary leaked: $c", texts.contains(c))
        }
        assertTrue(texts.contains("Safe Non-Sensitive Header"))
        assertTrue(
            "expected at least 5 SENSITIVE_INPUT nodes (2 containers + 2 children + 1 name input)",
            nodes.count { it.masked && it.maskReason == MaskReason.SENSITIVE_INPUT } >= 5,
        )

        val builder = RtrpChunkBuilder(sessionId = "01941234-5678-7000-8000-000000000117")
        val st = builder.stringTableBuilder
        val wireNodes = nodes.map { it.toWireframeNode(st) }
        val win = res.windows.single()
        builder.addRecord(
            1766289600000L,
            RecordPayload.Keyframe(
                listOf(com.ratata.replay.core.WindowSnapshot(win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, wireNodes)),
            ),
        )
        val wireBytes = builder.sealChunk(1766289600100L)!!.wireBytes
        val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(wireBytes, canaries)
        assertTrue("privacy violation: ${privacyRes.violations}", privacyRes.ok)
    }

    @Test
    fun ratataUnmaskCannotUnmaskWebViewOrMediaSurfaceDirectOrViaAncestorWhileUnmaskingNonP0Siblings() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        // Ancestor <RatataUnmask> wrapper containing WebView, MediaSurface views, and normal non-P0 siblings
        val unmaskWrapper = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            tag = "__ratata_unmask__:explicit"
        }
        val wrappedWebView = WebView(activity)
        val wrappedSurface = SurfaceView(activity)
        val wrappedTexture = TextureView(activity)
        val wrappedInput = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT
            setText("public search term")
        }
        val wrappedText = TextView(activity).apply {
            text = "Public Promo Banner"
        }
        val wrappedImage = ImageView(activity)

        listOf(wrappedWebView, wrappedSurface, wrappedTexture, wrappedInput, wrappedText, wrappedImage)
            .forEach { unmaskWrapper.addView(it, LinearLayout.LayoutParams(300, 48)) }

        // Direct <RatataUnmask> on leaf WebView and SurfaceView outside wrapper
        val directWebView = WebView(activity).apply {
            setTag(R.id.ratata_mask_tag, "__ratata_unmask__:explicit:direct_webview")
        }
        val directSurface = SurfaceView(activity).apply {
            setTag(R.id.ratata_mask_tag, "__ratata_unmask__:explicit:direct_surface")
        }

        root.addView(unmaskWrapper, LinearLayout.LayoutParams(320, 400))
        root.addView(directWebView, LinearLayout.LayoutParams(300, 48))
        root.addView(directSurface, LinearLayout.LayoutParams(300, 48))
        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 800)

        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val strictPolicy = MaskPolicyConfig(
            maskAllTextInputs = true,
            maskAllText = true,
            maskAllImages = true,
            piiScrubber = true,
        )
        val res = extractor.extractActivity(activity, pool, policy = strictPolicy)
        assertFalse(res.budgetExceeded)

        val nodes = (0 until pool.activeCount).map { pool.activeNodeAt(it) }

        val webViewNodes = nodes.filter { it.kind == NodeKind.WEB_VIEW }
        assertEquals("expected both wrapped and directly tagged WebViews", 2, webViewNodes.size)
        for (wv in webViewNodes) {
            assertTrue("WebView must remain masked even under <RatataUnmask>", wv.masked)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, wv.maskReason)
            assertNull(wv.textValue)
        }
        assertTrue(
            "direct WebView should preserve user testId without leaking directive prefix",
            webViewNodes.any { it.testIdValue == "direct_webview" },
        )

        val mediaNodes = nodes.filter { it.kind == NodeKind.MEDIA_SURFACE }
        assertEquals("expected wrapped SurfaceView + TextureView + direct SurfaceView", 3, mediaNodes.size)
        for (ms in mediaNodes) {
            assertTrue("MediaSurface must remain masked even under <RatataUnmask>", ms.masked)
            assertEquals(MaskReason.WEB_VIEW_OR_MEDIA, ms.maskReason)
            assertNull(ms.textValue)
        }
        assertTrue(
            "direct SurfaceView should preserve user testId without leaking directive prefix",
            mediaNodes.any { it.testIdValue == "direct_surface" },
        )

        assertEquals(
            "all 5 WebView/MediaSurface views must emit WEB_VIEW_OR_MEDIA MaskBoxes for tile redaction",
            5,
            res.maskedBoxes.count { it.reason == MaskReason.WEB_VIEW_OR_MEDIA },
        )

        // Normal non-P0 TEXT, INPUT, and IMAGE siblings inside <RatataUnmask> MUST still unmask!
        val inputNode = nodes.find { it.kind == NodeKind.INPUT }
        assertNotNull(inputNode)
        assertFalse("non-P0 EditText inside <RatataUnmask> must unmask", inputNode!!.masked)
        assertEquals("public search term", inputNode.textValue)

        val textNode = nodes.find { it.kind == NodeKind.TEXT && it.textValue == "Public Promo Banner" }
        assertNotNull("non-P0 TextView inside <RatataUnmask> must unmask", textNode)
        assertFalse(textNode!!.masked)

        val imageNode = nodes.find { it.kind == NodeKind.IMAGE }
        assertNotNull(imageNode)
        assertFalse("non-P0 ImageView inside <RatataUnmask> must unmask", imageNode!!.masked)
    }

    @Test
    fun customPrefixesPreserveDefaultDirectivesAndEmailEllipsisAndP2SubtreePassPrivacyVerifier() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        // 1. Default <RatataMask> via view.tag fallback AND via R.id.ratata_mask_tag under custom prefix policy
        val defaultMaskFallbackGroup = FrameLayout(activity).apply {
            tag = "__ratata_mask__:explicit_mask"
            addView(TextView(activity).apply { text = "CANARY_DEFAULT_MASK_FALLBACK" })
        }
        val defaultMaskTagGroup = FrameLayout(activity).apply {
            setTag(R.id.ratata_mask_tag, "__ratata_mask__:pii_scrubber:default_masked_box")
            addView(TextView(activity).apply { text = "CANARY_DEFAULT_MASK_TAG" })
        }
        // 2. Custom mask prefix via BOTH view.tag fallback and R.id.ratata_mask_tag
        val customMaskFallbackGroup = FrameLayout(activity).apply {
            tag = "vault_mask:explicit_mask"
            addView(TextView(activity).apply { text = "CANARY_CUSTOM_MASK_FALLBACK" })
        }
        val customMaskTagGroup = FrameLayout(activity).apply {
            setTag(R.id.ratata_mask_tag, "vault_mask:pii_scrubber:vault_box")
            addView(TextView(activity).apply { text = "CANARY_CUSTOM_MASK_TAG" })
        }

        // 3. Default <RatataUnmask> and custom vault_open unmasking text under strict maskAllText policy
        val defaultUnmaskFallback = TextView(activity).apply {
            tag = "__ratata_unmask__:explicit"
            text = "Visible Default Unmask Fallback"
        }
        val customUnmaskFallback = TextView(activity).apply {
            tag = "vault_open:explicit"
            text = "Visible Custom Unmask Fallback"
        }
        val customUnmaskWithUserId = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "vault_open:explicit:public_id")
            text = "Visible Custom Unmask With ID"
        }

        // 4. Strict ':' boundary: "vault_mask_icon" MUST NOT be treated as a mask directive
        val prefixCollisionLabel = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "vault_mask_icon")
            text = "Vault Icon Caption"
        }
        val prefixCollisionFallback = TextView(activity).apply {
            tag = "vault_mask_icon"
            text = "Vault Fallback Caption"
        }

        // 5. Ellipsis & trailing-hyphen emails MUST be scrubbed by P2 PII scrubber; interior invalid labels NOT over-masked
        val ellipsisEmail = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "email_ellipsis_1")
            text = "Reach me at alice@example.com..."
        }
        val doubleDotEmail = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "email_ellipsis_2")
            text = "alice@example.com.."
        }
        val trailingHyphenEmail = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "email_ellipsis_3")
            text = "alice@example.com-"
        }
        val doubleHyphenEmail = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "email_ellipsis_4")
            text = "alice@example.com--"
        }
        val nonEmailInteriorDots = TextView(activity).apply { text = "Invalid ref a@sub.co..com" }
        val nonEmailHyphenTld = TextView(activity).apply { text = "Note bob@example.com-thanks" }

        // 6. P2 masked image under maskAllImages = true
        val maskedImage = ImageView(activity)

        listOf(
            defaultMaskFallbackGroup,
            defaultMaskTagGroup,
            customMaskFallbackGroup,
            customMaskTagGroup,
            defaultUnmaskFallback,
            customUnmaskFallback,
            customUnmaskWithUserId,
            prefixCollisionLabel,
            prefixCollisionFallback,
            ellipsisEmail,
            doubleDotEmail,
            trailingHyphenEmail,
            doubleHyphenEmail,
            nonEmailInteriorDots,
            nonEmailHyphenTld,
            maskedImage,
        ).forEach { root.addView(it, LinearLayout.LayoutParams(300, 40)) }

        activity.setContentView(root)
        layoutView(activity.window.decorView, 360, 1000)

        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()

        // Pass A: strict maskAllText=true with custom prefixes — verifies BOTH default & custom mask/unmask work together
        val strictCustomPolicy = MaskPolicyConfig(
            maskAllTextInputs = true,
            maskAllText = true,
            maskAllImages = true,
            piiScrubber = true,
            maskNativeIdPrefix = "vault_mask",
            unmaskNativeIdPrefix = "vault_open",
        )
        val resStrict = extractor.extractActivity(activity, pool, policy = strictCustomPolicy)
        assertFalse(resStrict.budgetExceeded)

        val strictNodes = (0 until pool.activeCount).map { pool.activeNodeAt(it) }
        val strictTexts = strictNodes.mapNotNull { it.textValue }
        val maskCanaries = listOf(
            "CANARY_DEFAULT_MASK_FALLBACK",
            "CANARY_DEFAULT_MASK_TAG",
            "CANARY_CUSTOM_MASK_FALLBACK",
            "CANARY_CUSTOM_MASK_TAG",
            "alice@example.com",
        )
        for (c in maskCanaries) {
            assertFalse("strict custom-prefix policy leaked canary: $c", strictTexts.any { it.contains(c) })
        }
        assertTrue("default __ratata_unmask__:explicit must still unmask under custom prefix", strictTexts.contains("Visible Default Unmask Fallback"))
        assertTrue("custom vault_open:explicit must unmask under custom prefix", strictTexts.contains("Visible Custom Unmask Fallback"))
        assertTrue("custom vault_open:explicit:public_id must unmask and keep user testId", strictTexts.contains("Visible Custom Unmask With ID"))

        // Directive strings must NOT leak into testIdValue; user testIds ARE preserved
        val strictTestIds = strictNodes.mapNotNull { it.testIdValue }
        assertFalse(strictTestIds.any { it.startsWith("__ratata_mask__") || it.startsWith("__ratata_unmask__") })
        assertFalse(strictTestIds.any { it.startsWith("vault_mask:") || it.startsWith("vault_open:") })
        assertTrue(strictTestIds.contains("default_masked_box"))
        assertTrue(strictTestIds.contains("vault_box"))
        assertTrue(strictTestIds.contains("public_id"))
        assertTrue("vault_mask_icon must remain a plain user testId", strictTestIds.contains("vault_mask_icon"))

        // Pass B: maskAllText=false, maskAllImages=true, piiScrubber=true with custom prefixes —
        // verifies default/custom masks STILL mask, vault_mask_icon does NOT mask, and ellipsis/trailing-hyphen emails scrub!
        val piiCustomPolicy = MaskPolicyConfig(
            maskAllTextInputs = false,
            maskAllText = false,
            maskAllImages = true,
            piiScrubber = true,
            maskNativeIdPrefix = "vault_mask",
            unmaskNativeIdPrefix = "vault_open",
        )
        val resPii = extractor.extractActivity(activity, pool, policy = piiCustomPolicy)
        assertFalse(resPii.budgetExceeded)

        val piiNodes = (0 until pool.activeCount).map { pool.activeNodeAt(it) }
        val piiTexts = piiNodes.mapNotNull { it.textValue }
        for (c in maskCanaries) {
            assertFalse("PII custom-prefix policy leaked canary: $c", piiTexts.any { it.contains(c) })
        }
        assertTrue("vault_mask_icon via ratata_mask_tag must NOT trigger masking", piiTexts.contains("Vault Icon Caption"))
        assertTrue("vault_mask_icon via view.tag fallback must NOT trigger masking", piiTexts.contains("Vault Fallback Caption"))
        assertTrue("interior double-dot non-email must NOT over-mask", piiTexts.contains("Invalid ref a@sub.co..com"))
        assertTrue("hyphenated TLD non-email must NOT over-mask", piiTexts.contains("Note bob@example.com-thanks"))
        for (emailTid in listOf("email_ellipsis_1", "email_ellipsis_2", "email_ellipsis_3", "email_ellipsis_4")) {
            val node = piiNodes.find { it.testIdValue == emailTid }
            assertNotNull("missing email node $emailTid", node)
            assertTrue("$emailTid must be masked by PII scrubber", node!!.masked)
            assertEquals(MaskReason.PII_SCRUBBER, node.maskReason)
            assertNull("$emailTid must not emit text", node.textValue)
        }
        assertEquals(
            "expected 6 PII_SCRUBBER TextViews (4 email TextViews + 2 children of pii_scrubber masked groups)",
            6,
            piiNodes.count { it.kind == NodeKind.TEXT && it.masked && it.maskReason == MaskReason.PII_SCRUBBER },
        )
        assertTrue(
            "masked ImageView must carry ALL_IMAGES_POLICY",
            piiNodes.any { it.kind == NodeKind.IMAGE && it.masked && it.maskReason == MaskReason.ALL_IMAGES_POLICY },
        )

        // Seal into an RTRP wire chunk (also appending a synthetic P2 child node evaluated via PrivacyMaskingEngine)
        // and prove RtrpPrivacyVerifier.verifyChunkPrivacy + verifyWirePrivacy pass with 0 violations!
        val builder = RtrpChunkBuilder(sessionId = "01941234-5678-7000-8000-000000000118")
        val st = builder.stringTableBuilder
        val wireNodes = piiNodes.map { it.toWireframeNode(st) }.toMutableList()
        val p2ImageNode = wireNodes.first { it.kind == NodeKind.IMAGE && it.masked }
        val p2ParentDecision = com.ratata.replay.core.PrivacyMaskingEngine.evaluate(
            com.ratata.replay.core.ViewPrivacySignals(isImage = true),
            piiCustomPolicy,
        )
        val p2ChildDecision = com.ratata.replay.core.PrivacyMaskingEngine.evaluate(
            com.ratata.replay.core.ViewPrivacySignals(
                hasText = true,
                rawText = "CANARY_P2_OVERLAY_CHILD",
                ancestorMasked = p2ParentDecision.propagateMaskToChildren,
                ancestorMaskReason = p2ParentDecision.propagateMaskReason,
            ),
            piiCustomPolicy,
        )
        assertTrue(p2ChildDecision.masked)
        assertEquals(MaskReason.ALL_IMAGES_POLICY, p2ChildDecision.maskReason)
        assertNull(p2ChildDecision.sanitizedText)
        wireNodes.add(
            com.ratata.replay.core.WireframeNode(
                nodeId = 99_999L,
                parentId = p2ImageNode.nodeId,
                kind = NodeKind.TEXT,
                masked = p2ChildDecision.masked,
                x = p2ImageNode.x,
                y = p2ImageNode.y,
                w = p2ImageNode.w,
                h = p2ImageNode.h,
                text = p2ChildDecision.sanitizedText?.let { com.ratata.replay.core.NodeText(st.intern(it), 14, 0) },
                maskReason = p2ChildDecision.maskReason,
            ),
        )

        val win = resPii.windows.single()
        builder.addRecord(
            1766289600000L,
            RecordPayload.Keyframe(
                listOf(
                    com.ratata.replay.core.WindowSnapshot(
                        win.winId, win.winFlags, win.x, win.y, win.w, win.h, win.dimAlpha, wireNodes,
                    ),
                ),
            ),
        )
        val wireBytes = builder.sealChunk(1766289600100L)!!.wireBytes
        val allCanaries = maskCanaries + listOf("CANARY_P2_OVERLAY_CHILD")
        val decoded = RtrpCodec.decodeChunk(wireBytes)
        val chunkPrivacy = RtrpPrivacyVerifier.verifyChunkPrivacy(decoded, allCanaries)
        assertTrue("verifyChunkPrivacy failed: ${chunkPrivacy.violations}", chunkPrivacy.ok)
        assertEquals(0, chunkPrivacy.violations.size)

        val wirePrivacy = RtrpPrivacyVerifier.verifyWirePrivacy(wireBytes, allCanaries)
        assertTrue("verifyWirePrivacy failed: ${wirePrivacy.violations}", wirePrivacy.ok)
        assertEquals(0, wirePrivacy.violations.size)
    }
}
