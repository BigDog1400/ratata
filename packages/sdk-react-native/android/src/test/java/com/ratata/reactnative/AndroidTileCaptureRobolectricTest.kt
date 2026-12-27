package com.ratata.reactnative

import android.app.Activity
import android.graphics.Color
import android.text.InputType
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.widget.EditText
import android.widget.FrameLayout
import com.ratata.replay.core.CaptureMode
import com.ratata.replay.core.DirtyTileRedactor
import com.ratata.replay.core.MaskReason
import com.ratata.replay.core.NodePool
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.RtrpCodec
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.RtrpPayload
import com.ratata.replay.core.RtrpPrivacyVerifier
import com.ratata.replay.core.TileFormat
import java.io.File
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
class AndroidTileCaptureRobolectricTest {

    @Test
    fun redactsSecretViewPixelsBeforePngEncodeReusesSingleSurfaceAndRespectsFlagSecure() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val secretColor = Color.RED // 0xFFFF0000
        val safeColor = Color.GREEN // 0xFF00FF00
        val maskColor = 0xFF223344.toInt()

        val root = FrameLayout(activity).apply {
            setBackgroundColor(safeColor)
        }
        val secretBox = View(activity).apply {
            setBackgroundColor(secretColor)
            setTag(R.id.ratata_mask_tag, "__ratata_mask__:password_input")
        }
        val lp = FrameLayout.LayoutParams(40, 40, Gravity.TOP or Gravity.LEFT).apply {
            setMargins(20, 20, 0, 0)
        }
        root.addView(secretBox, lp)
        activity.setContentView(root)

        // Lay out at full 240x240 so both Activity title chrome and the entire 40x40 secretBox sit inside the tile!
        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 240, 240)

        // Extract real MaskBox coordinates via AndroidViewExtractor (proving 1:1 coordinate alignment!)
        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val extracted = extractor.extractActivity(activity, pool)
        assertTrue("extractor must produce masked box for <RatataMask> view", extracted.maskedBoxes.isNotEmpty())
        val maskBoxes = extracted.maskedBoxes
        val density = activity.resources.displayMetrics.density.let { if (it > 0f) it else 1f }

        val tileCapture = AndroidTileCapture(maxTileSizePx = 256, scaleX100 = 100)
        val tileRect = DirtyTileRedactor.TileRectDp(x = 0, y = 0, w = 240, h = 240)

        // 1. FLAG_SECURE window -> MUST return null (0 tiles) and NEVER allocate a surface!
        val secureResult = tileCapture.captureDirtyTileFrame(
            rootView = decor,
            winId = 1L,
            winFlags = RtrpConstants.WIN_FLAG_SECURE,
            density = density,
            maskedBoxes = maskBoxes,
            tileRectsDp = listOf(tileRect),
            maskColorArgb = maskColor,
        )
        assertNull("FLAG_SECURE window must produce zero tiles", secureResult)
        assertEquals(0, tileCapture.surfaceAllocationCount)

        // 2. Capture 5 consecutive frames -> MUST allocate at most ONE reusable offscreen surface!
        var lastFrame: com.ratata.replay.core.RecordPayload.DirtyTileFrame? = null
        repeat(5) {
            lastFrame = tileCapture.captureDirtyTileFrame(
                rootView = decor,
                winId = 1L,
                winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
                density = density,
                maskedBoxes = maskBoxes,
                tileRectsDp = listOf(tileRect),
                maskColorArgb = maskColor,
            )
        }
        assertEquals("zero per-frame bitmap allocations allowed", 1, tileCapture.surfaceAllocationCount)
        assertNotNull(lastFrame)
        assertEquals(TileFormat.PNG, lastFrame!!.fmt)
        assertEquals(1, lastFrame!!.tiles.size)

        // 3. Decode the actual emitted PNG and prove 0% secret red pixels survive!
        val decoded = DirtyTileRedactor.decodePng(lastFrame!!.tiles[0].data)
        assertEquals(240, decoded.width)
        assertEquals(240, decoded.height)

        var secretPixelsRemaining = 0
        var maskedPixelsCount = 0
        var safePixelsPreserved = 0
        for (y in 0 until decoded.height) {
            for (x in 0 until decoded.width) {
                val px = decoded.pixelsArgb[y * decoded.width + x]
                if (px == secretColor) secretPixelsRemaining++
                if (px == maskColor) maskedPixelsCount++
                if (px == safeColor) safePixelsPreserved++
            }
        }
        assertEquals("ZERO secret red pixels may survive into emitted PNG", 0, secretPixelsRemaining)
        assertTrue(
            "masked region + 1px safety border must be painted with opaque maskColor (was $maskedPixelsCount)",
            maskedPixelsCount >= 42 * 42,
        )
        assertTrue("unmasked safe background pixels must survive", safePixelsPreserved > 0)

        // 4. release() recycles reusable surface cleanly
        tileCapture.release()
        assertFalse(tileCapture.isSurfaceAllocated)
    }

    @Test
    fun throwingGetChildAtInMobileWireframeTilesModeRedactsAllSecretPixelsFailClosed() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val secretColor = Color.RED // 0xFFFF0000
        val safeColor = Color.GREEN // 0xFF00FF00

        var armThrow = false
        val root = FrameLayout(activity).apply {
            setBackgroundColor(safeColor)
        }
        val throwingContainer = object : FrameLayout(activity) {
            override fun getChildAt(index: Int): View? {
                if (armThrow) throw AssertionError("simulated getChildAt failure during tile capture")
                return super.getChildAt(index)
            }
        }
        val secretChild = View(activity).apply {
            setBackgroundColor(secretColor)
        }
        throwingContainer.addView(secretChild, FrameLayout.LayoutParams(48, 40, Gravity.TOP or Gravity.LEFT))
        root.addView(
            throwingContainer,
            FrameLayout.LayoutParams(48, 40, Gravity.TOP or Gravity.LEFT).apply {
                setMargins(20, 20, 0, 0)
            },
        )
        activity.setContentView(root)

        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 240, 240)

        armThrow = true
        val spoolDir = File(activity.cacheDir, "ratata_tile_failclosed_${System.nanoTime()}")
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = null,
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000222",
                        captureMode = CaptureMode.MOBILE_WIREFRAME_TILES,
                    ),
                    initialActivity = activity,
                ),
            )
            assertTrue(engine.captureFrameNow(activity))
            assertEquals(1, engine.flushChunks(isFinal = true))
            val chunk = engine.drainSpool(5).single()
            val decodedChunk = RtrpCodec.decodeChunk(chunk.payload)
            val records = (decodedChunk.payload as RtrpPayload.Mobile).records
            val tileFrame = records.mapNotNull { it.payload as? RecordPayload.DirtyTileFrame }.singleOrNull()
            assertNotNull("MOBILE_WIREFRAME_TILES must emit a DirtyTileFrame record", tileFrame)
            assertTrue(tileFrame!!.tiles.isNotEmpty())

            val decodedPng = DirtyTileRedactor.decodePng(tileFrame.tiles[0].data)
            var leakedSecretPixels = 0
            var safePixels = 0
            for (px in decodedPng.pixelsArgb) {
                if (px == secretColor) leakedSecretPixels++
                if (px == safeColor) safePixels++
            }
            assertEquals("ZERO raw secret red pixels may survive when getChildAt() throws", 0, leakedSecretPixels)
            assertTrue("safe background pixels must survive outside the fail-closed box", safePixels > 0)
            engine.stopCapture(isFinal = false)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun throwingGetLocationInWindowMarksTilesUnsafeEmitsFullViewportMaskBoxAndSkipsDirtyTiles() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val secretColor = Color.RED // 0xFFFF0000
        val safeColor = Color.GREEN // 0xFF00FF00

        var armThrow = false
        val root = FrameLayout(activity).apply {
            setBackgroundColor(safeColor)
        }
        val throwingSecretView = object : View(activity) {
            override fun getLocationInWindow(outLocation: IntArray) {
                if (armThrow) throw RuntimeException("simulated getLocationInWindow crash")
                super.getLocationInWindow(outLocation)
            }
        }.apply {
            setBackgroundColor(secretColor)
        }
        root.addView(
            throwingSecretView,
            FrameLayout.LayoutParams(60, 60, Gravity.TOP or Gravity.LEFT).apply {
                setMargins(20, 20, 0, 0)
            },
        )
        activity.setContentView(root)

        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 240, 240)

        armThrow = true

        // 1. Direct extractor verification: failClosedBoundsMissing + tilesUnsafeToCapture + full-viewport MaskBox
        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val extracted = extractor.extractActivity(activity, pool)
        assertTrue("missing fail-closed bounds must flag failClosedBoundsMissing", extracted.failClosedBoundsMissing)
        assertTrue("missing fail-closed bounds must flag tilesUnsafeToCapture", extracted.tilesUnsafeToCapture)
        assertTrue(
            "defense-in-depth full-viewport FAIL_CLOSED_ERROR MaskBox must cover entire viewport",
            extracted.maskedBoxes.any {
                it.reason == MaskReason.FAIL_CLOSED_ERROR &&
                    it.x == 0 && it.y == 0 &&
                    it.w == extracted.viewportW.toLong() && it.h == extracted.viewportH.toLong()
            },
        )

        // Defense-in-depth check: even direct AndroidTileCapture using extracted.maskedBoxes leaks 0 red pixels!
        val density = activity.resources.displayMetrics.density.let { if (it > 0f) it else 1f }
        val directTile = AndroidTileCapture(maxTileSizePx = 256, scaleX100 = 100).captureDirtyTileFrame(
            rootView = decor,
            winId = 1L,
            winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
            density = density,
            maskedBoxes = extracted.maskedBoxes,
            tileRectsDp = listOf(DirtyTileRedactor.TileRectDp(0, 0, 240, 240)),
        )
        assertNotNull(directTile)
        val directPng = DirtyTileRedactor.decodePng(directTile!!.tiles[0].data)
        assertEquals(
            "defense-in-depth full-viewport MaskBox must leak ZERO red pixels",
            0,
            directPng.pixelsArgb.count { it == secretColor },
        )

        // 2. End-to-end engine in MOBILE_WIREFRAME_TILES mode: skips DirtyTileFrame cleanly (0 tiles, 0 leaked red pixels)
        val spoolDir = File(activity.cacheDir, "ratata_tile_loc_throw_${System.nanoTime()}")
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = null,
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000223",
                        captureMode = CaptureMode.MOBILE_WIREFRAME_TILES,
                    ),
                    initialActivity = activity,
                ),
            )
            assertTrue(engine.captureFrameNow(activity))
            assertEquals(1, engine.flushChunks(isFinal = true))
            val chunk = engine.drainSpool(5).single()
            val records = (RtrpCodec.decodeChunk(chunk.payload).payload as RtrpPayload.Mobile).records
            assertTrue("wireframe Keyframe must still be emitted safely", records.any { it.payload is RecordPayload.Keyframe })
            assertEquals(
                "0 DirtyTileFrame records may be emitted when fail-closed bounds are missing",
                0,
                records.count { it.payload is RecordPayload.DirtyTileFrame },
            )
            engine.stopCapture(isFinal = false)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun maxNodesPerFrameTruncationSkipsDirtyTileCaptureSoUninspectedPasswordPixelsNeverLeak() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val secretColor = Color.RED // 0xFFFF0000
        val safeColor = Color.GREEN // 0xFF00FF00

        val root = FrameLayout(activity).apply {
            setBackgroundColor(safeColor)
        }
        repeat(20) {
            root.addView(View(activity), FrameLayout.LayoutParams(10, 10))
        }
        val secretPassword = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText("TRUNCATED_PWD_CANARY_888")
            setBackgroundColor(secretColor)
        }
        root.addView(
            secretPassword,
            FrameLayout.LayoutParams(60, 60, Gravity.TOP or Gravity.LEFT).apply {
                setMargins(20, 20, 0, 0)
            },
        )
        activity.setContentView(root)

        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 240, 240)

        // Direct extractor assertion
        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val extracted = extractor.extractActivity(activity, pool, maxNodes = 10)
        assertTrue("exceeding maxNodesPerFrame must flag treeTruncated", extracted.treeTruncated)
        assertTrue("exceeding maxNodesPerFrame must flag tilesUnsafeToCapture", extracted.tilesUnsafeToCapture)

        // End-to-end engine assertion in MOBILE_WIREFRAME_TILES mode
        val spoolDir = File(activity.cacheDir, "ratata_tile_maxnodes_${System.nanoTime()}")
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = null,
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000224",
                        captureMode = CaptureMode.MOBILE_WIREFRAME_TILES,
                        maxNodesPerFrame = 10,
                    ),
                    initialActivity = activity,
                ),
            )
            assertTrue(engine.captureFrameNow(activity))
            assertEquals(1, engine.flushChunks(isFinal = true))
            val chunk = engine.drainSpool(5).single()
            val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(chunk.payload, listOf("TRUNCATED_PWD_CANARY_888"))
            assertTrue("privacy violation: ${privacyRes.violations}", privacyRes.ok)

            val records = (RtrpCodec.decodeChunk(chunk.payload).payload as RtrpPayload.Mobile).records
            assertTrue("safe wireframe Keyframe must be emitted", records.any { it.payload is RecordPayload.Keyframe })
            assertEquals(
                "0 DirtyTileFrame records may be emitted when view tree is truncated by maxNodesPerFrame",
                0,
                records.count { it.payload is RecordPayload.DirtyTileFrame },
            )
            engine.stopCapture(isFinal = false)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun maxDepthTruncationSkipsDirtyTileCaptureSoDeepPasswordPixelsNeverLeak() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val secretColor = Color.RED // 0xFFFF0000
        val safeColor = Color.GREEN // 0xFF00FF00

        val root = FrameLayout(activity).apply {
            setBackgroundColor(safeColor)
        }
        var current: FrameLayout = root
        repeat(8) {
            val next = FrameLayout(activity)
            current.addView(next, FrameLayout.LayoutParams(200, 200))
            current = next
        }
        val deepPassword = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText("DEEP_PWD_CANARY_777")
            setBackgroundColor(secretColor)
        }
        current.addView(
            deepPassword,
            FrameLayout.LayoutParams(60, 60, Gravity.TOP or Gravity.LEFT).apply {
                setMargins(20, 20, 0, 0)
            },
        )
        activity.setContentView(root)

        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(240, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 240, 240)

        // Direct extractor assertion (decor + content hierarchy + 8 nested containers > maxDepth = 5)
        val extractor = AndroidViewExtractor(nanoClock = { 0L })
        val pool = NodePool()
        val extracted = extractor.extractActivity(activity, pool, maxDepth = 5)
        assertTrue("exceeding maxDepth must flag treeTruncated", extracted.treeTruncated)
        assertTrue("exceeding maxDepth must flag tilesUnsafeToCapture", extracted.tilesUnsafeToCapture)

        // End-to-end engine assertion in MOBILE_WIREFRAME_TILES mode
        val spoolDir = File(activity.cacheDir, "ratata_tile_maxdepth_${System.nanoTime()}")
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = null,
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000225",
                        captureMode = CaptureMode.MOBILE_WIREFRAME_TILES,
                        maxTreeDepth = 5,
                    ),
                    initialActivity = activity,
                ),
            )
            assertTrue(engine.captureFrameNow(activity))
            assertEquals(1, engine.flushChunks(isFinal = true))
            val chunk = engine.drainSpool(5).single()
            val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(chunk.payload, listOf("DEEP_PWD_CANARY_777"))
            assertTrue("privacy violation: ${privacyRes.violations}", privacyRes.ok)

            val records = (RtrpCodec.decodeChunk(chunk.payload).payload as RtrpPayload.Mobile).records
            assertTrue("safe wireframe Keyframe must be emitted", records.any { it.payload is RecordPayload.Keyframe })
            assertEquals(
                "0 DirtyTileFrame records may be emitted when view tree is truncated by maxTreeDepth",
                0,
                records.count { it.payload is RecordPayload.DirtyTileFrame },
            )
            engine.stopCapture(isFinal = false)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun nonPositiveScaleX100FailsClosedWithZeroSurfaceAllocations() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = FrameLayout(activity).apply {
            setBackgroundColor(Color.RED)
        }
        activity.setContentView(root)
        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(120, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(120, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 120, 120)

        val tileRect = DirtyTileRedactor.TileRectDp(0, 0, 120, 120)
        val maskedBoxes = listOf(com.ratata.replay.core.MaskBox(0, 0, 120L, 120L, MaskReason.PASSWORD_INPUT))

        for (badScale in listOf(0, -1, -50)) {
            val capture = AndroidTileCapture(maxTileSizePx = 128, scaleX100 = badScale)
            val result = capture.captureDirtyTileFrame(
                rootView = decor,
                winId = 1L,
                winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
                density = 1f,
                maskedBoxes = maskedBoxes,
                tileRectsDp = listOf(tileRect),
            )
            assertNull("captureDirtyTileFrame(scaleX100=$badScale) must fail closed with null", result)
            assertEquals("no tile surface may be allocated for scaleX100=$badScale", 0, capture.surfaceAllocationCount)
            assertFalse("surface must remain unallocated for scaleX100=$badScale", capture.isSurfaceAllocated)
        }
    }

    @Test
    fun nonFiniteAndNonPositiveDensityFailsClosedWithZeroSurfaceAllocations() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = FrameLayout(activity).apply {
            setBackgroundColor(Color.RED)
        }
        activity.setContentView(root)
        val decor = activity.window.decorView
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(120, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(120, View.MeasureSpec.EXACTLY),
        )
        decor.layout(0, 0, 120, 120)

        val tileRect = DirtyTileRedactor.TileRectDp(0, 0, 120, 120)
        val maskedBoxes = listOf(com.ratata.replay.core.MaskBox(0, 0, 120L, 120L, MaskReason.PASSWORD_INPUT))

        val badDensities = listOf(
            Float.NaN,
            Float.POSITIVE_INFINITY,
            Float.NEGATIVE_INFINITY,
            0f,
            -2f,
            Float.MIN_VALUE,
        )
        for (badDensity in badDensities) {
            val capture = AndroidTileCapture(maxTileSizePx = 128, scaleX100 = 50)
            val result = capture.captureDirtyTileFrame(
                rootView = decor,
                winId = 1L,
                winFlags = RtrpConstants.WIN_FLAG_FOCUSED,
                density = badDensity,
                maskedBoxes = maskedBoxes,
                tileRectsDp = listOf(tileRect),
            )
            assertNull("captureDirtyTileFrame(density=$badDensity) must fail closed with null", result)
            assertEquals("no tile surface may be allocated for density=$badDensity", 0, capture.surfaceAllocationCount)
            assertFalse("surface must remain unallocated for density=$badDensity", capture.isSurfaceAllocated)
        }

        // Defense-in-depth: FixedWindowCallback falls back cleanly to 1f density on NaN / +Infinity
        for (badDensity in listOf(Float.NaN, Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY, 0f)) {
            val captured = ArrayList<RecordPayload.TouchEvent>()
            val cb = FixedWindowCallback(
                delegate = activity.window.callback,
                densityProvider = { badDensity },
                clockMs = { 1000L },
                onTouch = { _, ev -> captured.add(ev) },
            )
            val down = MotionEvent.obtain(1000L, 1000L, MotionEvent.ACTION_DOWN, 75f, 125f, 0)
            cb.dispatchTouchEvent(down)
            down.recycle()
            assertEquals("FixedWindowCallback must still capture valid touch for density=$badDensity", 1, captured.size)
            assertEquals(75, captured[0].xDp)
            assertEquals(125, captured[0].yDp)
        }
    }
}
